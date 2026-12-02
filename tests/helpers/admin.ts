import { pool } from './db';
import { api } from './http';
import { createUser, type TestUser, type UserStatus } from './users';
import { ALWAYS_OPEN, createRestaurant } from './catalog';
import type { Admin } from './unhappy';

// Admin tooling helpers. Admins come from tests/helpers/unhappy.ts createAdmin (a real login: live session).

type Headers = { Authorization: string };

// An owner or courier who signed up and confirmed the email: user pending_approval + a pending application.
// Straight in the database (the signup itself is tested in tests/integration/auth).
async function pendingCourierApplication(options: { vehicleType?: string; userStatus?: UserStatus } = {}) {
    const user = await createUser({ role: 'courier', status: options.userStatus ?? 'pending_approval' });
    const { rows } = await pool.query(
        `INSERT INTO applications (user_id, role, details) VALUES ($1, 'courier', $2::jsonb) RETURNING id::text AS id`,
        [user.id, JSON.stringify({ vehicleType: options.vehicleType ?? 'scooter' })],
    );
    return { user, applicationId: rows[0].id as string };
}

async function pendingOwnerApplication(options: { openingHours?: object | null; restaurantOwnerId?: string } = {}) {
    const user = await createUser({ role: 'restaurant_owner', status: 'pending_approval' });
    // Default: an unclaimed restaurant (as imported from OSM): no owner, no opening hours yet
    const restaurant = await createRestaurant(options.restaurantOwnerId ? { ownerId: options.restaurantOwnerId } : {});
    const details = options.openingHours === null ? {} : { openingHours: options.openingHours ?? ALWAYS_OPEN };
    const { rows } = await pool.query(
        `INSERT INTO applications (user_id, role, details, restaurant_id)
         VALUES ($1, 'restaurant_owner', $2::jsonb, $3) RETURNING id::text AS id`,
        [user.id, JSON.stringify(details), restaurant.id],
    );
    return { user, applicationId: rows[0].id as string, restaurantId: restaurant.id };
}

async function applicationVersion(applicationId: string): Promise<number> {
    return (await pool.query(`SELECT version FROM applications WHERE id = $1`, [applicationId])).rows[0].version;
}

async function userRow(userId: string) {
    const { rows } = await pool.query(
        `SELECT email, full_name, phone, status, status_reason, version, deleted_at, password_hash FROM users WHERE id = $1`,
        [userId],
    );
    return rows[0];
}

async function auditRows(action?: string) {
    const { rows } = await pool.query(
        `SELECT admin_id::text AS admin_id, action, target_type, target_id::text AS target_id, details
           FROM admin_audit_log ${action ? 'WHERE action = $1' : ''} ORDER BY id`,
        action ? [action] : [],
    );
    return rows;
}

function adminGet(admin: Admin | Headers | undefined, path: string) {
    const req = api().get(`/admin${path}`);
    if (!admin) return req;
    return req.set('headers' in admin ? admin.headers : admin);
}

function adminPost(admin: Admin | Headers | undefined, path: string, body: object = {}) {
    const req = api().post(`/admin${path}`);
    if (admin) req.set('headers' in admin ? admin.headers : admin);
    return req.send(body);
}

function adminPut(admin: Admin, path: string, body: object) {
    return api().put(`/admin${path}`).set(admin.headers).send(body);
}

export {
    pendingCourierApplication, pendingOwnerApplication, applicationVersion, userRow, auditRows,
    adminGet, adminPost, adminPut,
};
export type { TestUser };
