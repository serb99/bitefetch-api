import type { PoolClient } from 'pg';
import { pool } from '../database/pool';
import { withTransaction } from '../database/transaction';
import { AppError } from '../errors/AppError';
import { adminActor, versionConflict, writeAudit } from './adminAudit';
import { anonymizeUser, hasActiveOrders, revokeSessions, setCourierOffline } from './accountDeletion';
import { dispatchOrderNow } from './dispatchService';

// Users (design "Account lifecycle": suspend, reactivate, admin deletes).
// Leaving 'active' revokes every refresh token (no new access token after the current one expires) and, through
// the users trigger and the event relay, disconnects the user's sockets at once on every API instance.
// A courier is also set offline. A courier on a delivery is refused (reassign the order first).

type AdminUserView = {
    id: string;
    email: string;
    fullName: string;
    phone: string | null;
    role: string;
    status: string;
    statusReason: string | null;
    version: number;
    createdAt: Date;
    lastLoginAt: Date | null;
    deletedAt: Date | null;
    courier: { vehicleType: string; availability: string; isRobot: boolean } | null;
    restaurants: { id: string; name: string }[];
};

const VIEW_SQL = `
    SELECT u.id::text AS id, u.email, u.full_name AS "fullName", u.phone, u.role, u.status,
           u.status_reason AS "statusReason", u.version, u.created_at AS "createdAt",
           u.last_login_at AS "lastLoginAt", u.deleted_at AS "deletedAt",
           CASE WHEN cp.user_id IS NULL THEN NULL
                ELSE json_build_object('vehicleType', cp.vehicle_type, 'availability', cp.availability, 'isRobot', cp.is_robot) END AS courier,
           COALESCE((SELECT json_agg(json_build_object('id', r.id::text, 'name', r.name) ORDER BY r.id)
                       FROM restaurants r WHERE r.owner_id = u.id), '[]'::json) AS restaurants
      FROM users u
      LEFT JOIN courier_profiles cp ON cp.user_id = u.id`;

async function listUsers(filter: { role?: string; status?: string; q?: string; limit: number }): Promise<AdminUserView[]> {
    const where: string[] = [];
    const values: unknown[] = [];
    if (filter.role) {
        values.push(filter.role);
        where.push(`u.role = $${values.length}`);
    }
    if (filter.status) {
        values.push(filter.status);
        where.push(`u.status = $${values.length}`);
    }
    if (filter.q) {
        // A plain substring search; the % and _ the admin may type are taken literally
        values.push(`%${filter.q.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
        where.push(`(lower(u.email) LIKE $${values.length} OR lower(u.full_name) LIKE $${values.length})`);
    }
    values.push(filter.limit);
    const { rows } = await pool.query<AdminUserView>(
        `${VIEW_SQL} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY u.id DESC LIMIT $${values.length}`,
        values,
    );
    return rows;
}

async function getUser(userId: string): Promise<AdminUserView> {
    const { rows } = await pool.query<AdminUserView>(`${VIEW_SQL} WHERE u.id = $1`, [userId]);
    if (!rows[0]) throw new AppError(404, 'USER_NOT_FOUND', 'User not found');
    return rows[0];
}

type LockedUser = { id: string; role: string; status: string; version: number };

async function lockUser(client: PoolClient, adminId: string, userId: string, seenVersion: number): Promise<LockedUser> {
    const { rows } = await client.query<LockedUser>(
        `SELECT id::text AS id, role, status, version FROM users WHERE id = $1 FOR NO KEY UPDATE`,   // not FOR UPDATE: see accountLifecycleService.lockAccount (checkout deadlock)
        [userId],
    );
    const user = rows[0];
    if (!user) throw new AppError(404, 'USER_NOT_FOUND', 'User not found');
    if (user.id === adminId || user.role === 'admin') {
        // Admin accounts are managed outside the app (seeded): no admin can lock another admin (or themselves) out
        throw new AppError(403, 'FORBIDDEN', 'Admin accounts cannot be changed here');
    }
    if (user.version !== seenVersion) throw versionConflict({ status: user.status, version: user.version });
    return user;
}

function wrongStatus(user: LockedUser, message: string): AppError {
    return new AppError(409, 'USER_STATUS_CHANGED', message, { status: user.status, version: user.version });
}

async function suspendUser(adminId: string, userId: string, seenVersion: number, reason: string): Promise<AdminUserView> {
    const releasedOrderId = await withTransaction(async (client) => {
        const user = await lockUser(client, adminId, userId, seenVersion);
        if (user.status !== 'active') throw wrongStatus(user, 'Only an active account can be suspended');
        if (user.role === 'courier' && (await hasActiveOrders(client, userId, true))) {
            throw new AppError(409, 'COURIER_ON_DELIVERY', 'This courier is on a delivery: reassign the order first');
        }
        await client.query(
            `UPDATE users SET status = 'suspended', status_reason = $2, version = version + 1 WHERE id = $1`,
            [userId, reason],
        );
        await revokeSessions(client, userId);
        const released = user.role === 'courier' ? await setCourierOffline(client, userId) : null;
        await writeAudit(client, adminId, 'user.suspend', 'user', userId, { reason });
        return released;
    }, adminActor(adminId), `suspended: ${reason}`);

    // The given-back offer goes to the next courier now (after the commit, like going offline)
    if (releasedOrderId) await dispatchOrderNow(releasedOrderId);
    return getUser(userId);
}

async function reactivateUser(adminId: string, userId: string, seenVersion: number): Promise<AdminUserView> {
    await withTransaction(async (client) => {
        const user = await lockUser(client, adminId, userId, seenVersion);
        if (user.status !== 'suspended') throw wrongStatus(user, 'Only a suspended account can be reactivated');
        await client.query(`UPDATE users SET status = 'active', status_reason = NULL, version = version + 1 WHERE id = $1`, [userId]);
        await writeAudit(client, adminId, 'user.reactivate', 'user', userId);
    }, adminActor(adminId), 'reactivated');
    return getUser(userId);
}

// The admin deletes an account (soft delete + anonymize, keep orders; see accountDeletion.ts).
// Refused while an order still needs the person.
async function deleteUser(adminId: string, userId: string, seenVersion: number, reason: string): Promise<AdminUserView> {
    const releasedOrderId = await withTransaction(async (client) => {
        const user = await lockUser(client, adminId, userId, seenVersion);
        if (user.status === 'deleted') throw wrongStatus(user, 'This account is already deleted');
        if (await hasActiveOrders(client, userId)) {
            throw new AppError(409, 'USER_HAS_ACTIVE_ORDERS', 'This person still has an order in progress');
        }
        const released = await anonymizeUser(client, user, reason);
        await writeAudit(client, adminId, 'user.delete', 'user', userId, { reason });
        return released;
    }, adminActor(adminId), `deleted: ${reason}`);

    // A pending offer given back by a deleted courier goes to the next courier (as in a suspend)
    if (releasedOrderId) await dispatchOrderNow(releasedOrderId);
    return getUser(userId);
}

export { listUsers, getUser, suspendUser, reactivateUser, deleteUser };
export type { AdminUserView };
