import type { PoolClient } from 'pg';
import { pool } from '../database/pool';
import { withTransaction } from '../database/transaction';
import { AppError } from '../errors/AppError';
import { adminActor, versionConflict, writeAudit } from './adminAudit';

// Applications queue (design "Account lifecycle": approve, reject).
// An owner or courier signs up, activates the email (→ pending_approval), and waits here.

type ApplicationView = {
    id: string;
    role: 'restaurant_owner' | 'courier';
    status: 'pending' | 'approved' | 'rejected';
    version: number;
    attemptNo: number;
    details: Record<string, unknown>;   // owner: { openingHours }, courier: { vehicleType }
    rejectReason: string | null;
    createdAt: Date;
    decidedAt: Date | null;
    user: { id: string; fullName: string; email: string; phone: string | null; status: string };
    restaurant: { id: string; name: string; address: string | null; ownerId: string | null } | null;
};

const VIEW_SQL = `
    SELECT a.id::text AS id, a.role, a.status, a.version, a.attempt_no AS "attemptNo", a.details,
           a.reject_reason AS "rejectReason", a.created_at AS "createdAt", a.decided_at AS "decidedAt",
           json_build_object('id', u.id::text, 'fullName', u.full_name, 'email', u.email, 'phone', u.phone, 'status', u.status) AS user,
           CASE WHEN r.id IS NULL THEN NULL
                ELSE json_build_object('id', r.id::text, 'name', r.name, 'address', r.address, 'ownerId', r.owner_id::text) END AS restaurant
      FROM applications a
      JOIN users u ON u.id = a.user_id
      LEFT JOIN restaurants r ON r.id = a.restaurant_id`;

async function listApplications(status: ApplicationView['status'], limit: number): Promise<ApplicationView[]> {
    // The oldest pending first (a queue); decided ones newest first
    const order = status === 'pending' ? 'a.created_at, a.id' : 'a.decided_at DESC, a.id DESC';
    const { rows } = await pool.query<ApplicationView>(`${VIEW_SQL} WHERE a.status = $1 ORDER BY ${order} LIMIT $2`, [status, limit]);
    return rows;
}

async function getApplication(applicationId: string): Promise<ApplicationView> {
    const { rows } = await pool.query<ApplicationView>(`${VIEW_SQL} WHERE a.id = $1`, [applicationId]);
    if (!rows[0]) throw new AppError(404, 'APPLICATION_NOT_FOUND', 'Application not found');
    return rows[0];
}

type LockedApplication = {
    id: string;
    userId: string;
    role: 'restaurant_owner' | 'courier';
    status: string;
    version: number;
    details: { openingHours?: unknown; vehicleType?: string };
    restaurantId: string | null;
    userStatus: string;
};

// The application and its user, locked. Two admins deciding at once: the second one sees a new version (409).
async function lockPending(client: PoolClient, applicationId: string, seenVersion: number): Promise<LockedApplication> {
    const { rows } = await client.query<LockedApplication>(
        `SELECT a.id::text AS id, a.user_id::text AS "userId", a.role, a.status, a.version, a.details,
                a.restaurant_id::text AS "restaurantId", u.status AS "userStatus"
           FROM applications a
           JOIN users u ON u.id = a.user_id
          WHERE a.id = $1
          FOR UPDATE OF a, u`,
        [applicationId],
    );
    const app = rows[0];
    if (!app) throw new AppError(404, 'APPLICATION_NOT_FOUND', 'Application not found');
    if (app.version !== seenVersion) throw versionConflict({ status: app.status, version: app.version });
    if (app.status !== 'pending') {
        throw new AppError(409, 'APPLICATION_CLOSED', 'This application was already decided', { status: app.status });
    }
    return app;
}

// Application approved, user active, and what the role needs to work:
// - owner: the restaurant gets owner_id and the opening hours from the application (the "Parked" note);
// - courier: a courier profile, offline, with the vehicle from the application.
async function approveApplication(adminId: string, applicationId: string, seenVersion: number): Promise<ApplicationView> {
    await withTransaction(async (client) => {
        const app = await lockPending(client, applicationId, seenVersion);
        if (app.userStatus !== 'pending_approval') {
            // e.g. pending_activation: the email was never confirmed, so it is not a real address yet
            throw new AppError(409, 'USER_NOT_READY', 'The applicant has not activated the account yet', { userStatus: app.userStatus });
        }

        if (app.role === 'restaurant_owner') {
            const { rows } = await client.query<{ ownerId: string | null }>(
                `SELECT owner_id::text AS "ownerId" FROM restaurants WHERE id = $1 FOR UPDATE`,
                [app.restaurantId],
            );
            const owner = rows[0]?.ownerId ?? null;
            if (owner !== null && owner !== app.userId) {
                throw new AppError(409, 'RESTAURANT_ALREADY_CLAIMED', 'This restaurant already has an owner');
            }
            // restaurants_owned_have_hours: an owned restaurant needs opening hours; keep the existing ones if
            // the application has none
            await client.query(
                `UPDATE restaurants
                    SET owner_id = $2,
                        opening_hours = COALESCE($3::jsonb, opening_hours),
                        version = version + 1
                  WHERE id = $1`,
                [app.restaurantId, app.userId, app.details.openingHours ? JSON.stringify(app.details.openingHours) : null],
            );
        } else {
            await client.query(
                `INSERT INTO courier_profiles (user_id, vehicle_type, availability, offline_reason)
                 VALUES ($1, $2::vehicle_type, 'offline', 'manual')
                 ON CONFLICT (user_id) DO NOTHING`,
                [app.userId, app.details.vehicleType ?? 'bike'],
            );
        }

        await client.query(
            `UPDATE applications SET status = 'approved', decided_by = $2, decided_at = now(), version = version + 1 WHERE id = $1`,
            [applicationId, adminId],
        );
        await client.query(
            `UPDATE users SET status = 'active', status_reason = NULL, version = version + 1 WHERE id = $1`,
            [app.userId],
        );
        await writeAudit(client, adminId, 'application.approve', 'application', applicationId, { userId: app.userId, role: app.role });
    }, adminActor(adminId), 'application approved');
    return getApplication(applicationId);
}

// Application rejected with a reason, the user rejected (they may reapply later, max 3 attempts)
async function rejectApplication(adminId: string, applicationId: string, seenVersion: number, reason: string): Promise<ApplicationView> {
    await withTransaction(async (client) => {
        const app = await lockPending(client, applicationId, seenVersion);
        await client.query(
            `UPDATE applications
                SET status = 'rejected', reject_reason = $3, decided_by = $2, decided_at = now(), version = version + 1
              WHERE id = $1`,
            [applicationId, adminId, reason],
        );
        await client.query(
            `UPDATE users SET status = 'rejected', status_reason = $2, version = version + 1
              WHERE id = $1 AND status IN ('pending_approval', 'pending_activation')`,
            [app.userId, reason],
        );
        await writeAudit(client, adminId, 'application.reject', 'application', applicationId, { userId: app.userId, reason });
    }, adminActor(adminId), `application rejected: ${reason}`);
    return getApplication(applicationId);
}

export { listApplications, getApplication, approveApplication, rejectApplication };
export type { ApplicationView };
