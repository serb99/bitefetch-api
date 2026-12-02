import bcrypt from 'bcrypt';
import type { PoolClient } from 'pg';
import { pool } from '../database/pool';
import { withTransaction } from '../database/transaction';
import { AppError } from '../errors/AppError';
import type { ReapplyInput } from '../schemas/accountLifecycleSchema';
import { checkCredentials } from './authService';
import { anonymizeUser, hasActiveOrders } from './accountDeletion';
import { createManualRestaurant, importOsmPlace } from './restaurantImportService';
import { dispatchOrderNow } from './dispatchService';

// The person's own account actions that are not a login (design "Account lifecycle"):
// - reapply: a rejected owner or courier sends a new application (edit and resubmit, one pending, at most 3);
// - delete: the person deletes their own account (anonymized like an admin delete, orders kept).

const MAX_APPLICATIONS = 3;   // the CHECK applications_attempts (attempt_no BETWEEN 1 AND 3)

type LockedAccount = { id: string; role: string; status: string };

// FOR NO KEY UPDATE, not FOR UPDATE (the courier lesson): a checkout running at the same moment holds the cart
// lock and then inserts the order, whose foreign key takes KEY SHARE on this users row. FOR UPDATE blocks KEY SHARE,
// so delete (users → waits for the cart) and checkout (cart → waits for users) deadlocked. NO KEY UPDATE still blocks
// every other writer of the row; our UPDATEs change no key column (the email index is an expression index).
async function lockAccount(client: PoolClient, userId: string): Promise<LockedAccount> {
    const { rows } = await client.query<LockedAccount>(
        `SELECT id::text AS id, role, status FROM users WHERE id = $1 FOR NO KEY UPDATE`,
        [userId],
    );
    if (!rows[0]) throw new AppError(404, 'USER_NOT_FOUND', 'User not found');
    return rows[0];
}

function invalid(field: string, message: string): AppError {
    return new AppError(400, 'VALIDATION_ERROR', 'Invalid request data', [{ field, message }]);
}

// ---------------------------------------------------------------- reapply

type ResubmittedApplication = { id: string; role: string; status: 'pending'; attemptNo: number; maxAttempts: number };

type PreviousApplication = {
    attemptNo: number;
    details: { openingHours?: unknown; vehicleType?: string };
    restaurantId: string | null;
};

// The owner's restaurant for the new application: the one picked now, or the previous one.
// Someone else owning it or waiting for it → 409 RESTAURANT_ALREADY_CLAIMED (as at signup).
async function restaurantFor(client: PoolClient, userId: string, input: ReapplyInput, previous: PreviousApplication | null): Promise<string> {
    let restaurantId: string | null;
    if (input.osmId) {
        restaurantId = (await importOsmPlace(client, input.osmId)).id;   // refuses an owned one itself
    } else if (input.manualRestaurant) {
        restaurantId = (await createManualRestaurant(client, input.manualRestaurant)).id;
    } else {
        restaurantId = previous?.restaurantId ?? null;
        if (!restaurantId) throw invalid('osmId', 'Pick your restaurant');
        const { rows } = await client.query<{ ownerId: string | null }>(
            `SELECT owner_id::text AS "ownerId" FROM restaurants WHERE id = $1 FOR UPDATE`,
            [restaurantId],
        );
        if (rows[0]?.ownerId) {
            throw new AppError(409, 'RESTAURANT_ALREADY_CLAIMED', 'This restaurant already has an owner');
        }
    }
    const pending = await client.query(
        `SELECT 1 FROM applications WHERE restaurant_id = $1 AND status = 'pending' AND user_id <> $2`,
        [restaurantId, userId],
    );
    if (pending.rows[0]) {
        throw new AppError(409, 'RESTAURANT_ALREADY_CLAIMED', 'Another owner has already applied for this restaurant');
    }
    return restaurantId;
}

async function reapply(input: ReapplyInput): Promise<ResubmittedApplication> {
    // bcrypt before the transaction: no row lock is held during the ~100 ms hash
    const checked = await checkCredentials(input.email, input.password);

    return withTransaction(async (client) => {
        const user = await lockAccount(client, checked.id);   // the status may have changed since the check
        if (user.status !== 'rejected' || (user.role !== 'courier' && user.role !== 'restaurant_owner')) {
            throw new AppError(409, 'CANNOT_REAPPLY', 'Only a rejected application can be sent again', { status: user.status });
        }

        const { rows } = await client.query<PreviousApplication>(
            `SELECT attempt_no AS "attemptNo", details, restaurant_id::text AS "restaurantId"
               FROM applications WHERE user_id = $1
              ORDER BY attempt_no DESC, id DESC LIMIT 1`,
            [user.id],
        );
        const previous = rows[0] ?? null;
        const attemptNo = (previous?.attemptNo ?? 0) + 1;
        if (attemptNo > MAX_APPLICATIONS) {
            throw new AppError(409, 'APPLICATION_LIMIT', `You can apply at most ${MAX_APPLICATIONS} times`, { maxAttempts: MAX_APPLICATIONS });
        }

        let details: Record<string, unknown>;
        let restaurantId: string | null = null;
        if (user.role === 'courier') {
            if (input.osmId || input.manualRestaurant || input.openingHours) throw invalid('osmId', 'Only restaurant owners pick a restaurant');
            const vehicleType = input.vehicleType ?? previous?.details.vehicleType;
            if (!vehicleType) throw invalid('vehicleType', 'Pick your vehicle');
            details = { vehicleType };
        } else {
            if (input.vehicleType) throw invalid('vehicleType', 'Only couriers have a vehicle');
            const openingHours = input.openingHours ?? previous?.details.openingHours;
            if (!openingHours) throw invalid('openingHours', 'Opening hours are required');
            restaurantId = await restaurantFor(client, user.id, input, previous);
            details = { openingHours };
        }

        const inserted = await client.query<{ id: string }>(
            `INSERT INTO applications (user_id, role, details, restaurant_id, attempt_no)
             VALUES ($1, $2, $3::jsonb, $4, $5) RETURNING id::text AS id`,
            [user.id, user.role, JSON.stringify(details), restaurantId, attemptNo],
        );
        await client.query(
            `UPDATE users SET status = 'pending_approval', status_reason = NULL, version = version + 1 WHERE id = $1`,
            [user.id],
        );
        return { id: inserted.rows[0].id, role: user.role, status: 'pending' as const, attemptNo, maxAttempts: MAX_APPLICATIONS };
    }, `user:${checked.id}`, 'reapplied (A7)');
}

// ---------------------------------------------------------------- delete my account

// Who may delete themselves: the design's ACTIVE, PENDING_APPROVAL, REJECTED. A suspended account is the
// admin's to decide; a never-activated one is purged after 7 days.
const SELF_DELETABLE = ['active', 'pending_approval', 'rejected'];

async function passwordMatches(userId: string, password: string): Promise<boolean> {
    const { rows } = await pool.query<{ hash: string }>(`SELECT password_hash AS hash FROM users WHERE id = $1`, [userId]);
    return rows[0] ? bcrypt.compare(password, rows[0].hash) : false;
}

// `who`: the logged-in user (DELETE /me) or the credentials (POST /account-deletions). 204 on success.
async function deleteOwnAccount(who: { userId: string; password: string } | { email: string; password: string }): Promise<void> {
    let userId: string;
    if ('userId' in who) {
        if (!(await passwordMatches(who.userId, who.password))) {
            // Not 401: the session is fine, only the confirmation was wrong (the web must not try a token refresh)
            throw new AppError(403, 'WRONG_PASSWORD', 'The password is not correct');
        }
        userId = who.userId;
    } else {
        userId = (await checkCredentials(who.email, who.password)).id;
    }

    const releasedOrderId = await withTransaction(async (client) => {
        const user = await lockAccount(client, userId);
        if (user.role === 'admin') {
            throw new AppError(403, 'FORBIDDEN', 'Admin accounts cannot be deleted here');
        }
        if (!SELF_DELETABLE.includes(user.status)) {
            throw new AppError(403, 'ACCOUNT_NOT_ACTIVE', 'This account cannot be deleted by its owner', { status: user.status });
        }
        if (await hasActiveOrders(client, user.id)) {
            throw new AppError(409, 'USER_HAS_ACTIVE_ORDERS', 'You still have an order in progress: wait until it is finished');
        }
        return anonymizeUser(client, user, 'Deleted by the user');
    }, `user:${userId}`, 'deleted by the user (A10)');

    if (releasedOrderId) await dispatchOrderNow(releasedOrderId);
}

export { reapply, deleteOwnAccount, MAX_APPLICATIONS };
export type { ResubmittedApplication };
