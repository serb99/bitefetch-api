import { pool } from '../../helpers/db';
import { api, login } from '../../helpers/http';
import { createUser } from '../../helpers/users';
import { ALWAYS_OPEN } from '../../helpers/catalog';
import { addAddress, checkout, createCustomer, getCart, mockRoute, readyCart } from '../../helpers/customer';
import { placedOrder } from '../../helpers/restaurantOrders';
import { createCourier, offersOf, pendingOfferOf, profileRow, readyOrder } from '../../helpers/dispatch';
import { dispatchDueOrders } from '../../../src/services/dispatchService';
import { createAdmin } from '../../helpers/unhappy';
import { adminGet, adminPost, applicationVersion, pendingCourierApplication, pendingOwnerApplication, userRow } from '../../helpers/admin';

// Reapply (POST /application-resubmissions) and self-delete (DELETE /me, POST /account-deletions).

beforeEach(() => {
    mockRoute(3001);
});

// An application the admin rejected, straight in the database: application rejected with a reason,
// the user rejected with the same reason as status_reason (what adminApplicationService.rejectApplication does).
async function reject(applicationId: string, userId: string, reason = 'Photo of the ID is unreadable') {
    await pool.query(
        `UPDATE applications SET status = 'rejected', reject_reason = $2, decided_at = now(), version = version + 1 WHERE id = $1`,
        [applicationId, reason],
    );
    await pool.query(`UPDATE users SET status = 'rejected', status_reason = $2 WHERE id = $1`, [userId, reason]);
}

async function rejectedCourier(vehicleType = 'scooter') {
    const app = await pendingCourierApplication({ vehicleType });
    await reject(app.applicationId, app.user.id);
    return app;
}

async function rejectedOwner() {
    const app = await pendingOwnerApplication();
    await reject(app.applicationId, app.user.id);
    return app;
}

function reapply(body: object) {
    return api().post('/application-resubmissions').send(body);
}

async function applicationsOf(userId: string) {
    const { rows } = await pool.query(
        `SELECT status, attempt_no, details, restaurant_id::text AS restaurant_id, reject_reason
           FROM applications WHERE user_id = $1 ORDER BY attempt_no, id`,
        [userId],
    );
    return rows;
}

// ----------------------------------------------------------------

describe('A7 reapply', () => {
    it('the login of a rejected account shows the admin\'s reason', async () => {
        const { user } = await rejectedCourier();
        const res = await api().post('/sessions').send({ email: user.email, password: user.password });
        expect(res.status).toBe(403);
        expect(res.body.error.details).toEqual({ status: 'rejected', reason: 'Photo of the ID is unreadable' });
    });

    it('a rejected courier sends it again with only the password: attempt 2, same vehicle, user back to pending_approval', async () => {
        const { user } = await rejectedCourier('scooter');

        const res = await reapply({ email: user.email, password: user.password });

        expect(res.status).toBe(201);
        expect(res.body.application).toMatchObject({ role: 'courier', status: 'pending', attemptNo: 2, maxAttempts: 3 });
        const apps = await applicationsOf(user.id);
        expect(apps.map((a) => [a.status, a.attempt_no])).toEqual([['rejected', 1], ['pending', 2]]);
        expect(apps[1].details).toEqual({ vehicleType: 'scooter' });
        const row = await userRow(user.id);
        expect(row).toMatchObject({ status: 'pending_approval', status_reason: null });
        // The login now says "waiting for approval"
        expect((await api().post('/sessions').send({ email: user.email, password: user.password })).body.error.details).toEqual({ status: 'pending_approval' });
    });

    it('a courier can change the vehicle; the email is matched case-insensitively', async () => {
        const { user } = await rejectedCourier('bike');
        const res = await reapply({ email: user.email.toUpperCase(), password: user.password, vehicleType: 'car' });
        expect(res.status).toBe(201);
        expect((await applicationsOf(user.id))[1].details).toEqual({ vehicleType: 'car' });
    });

    it('an owner keeps the restaurant and the hours, or sends new hours', async () => {
        const kept = await rejectedOwner();
        expect((await reapply({ email: kept.user.email, password: kept.user.password })).status).toBe(201);
        const keptApps = await applicationsOf(kept.user.id);
        expect(keptApps[1]).toMatchObject({ restaurant_id: kept.restaurantId, details: { openingHours: ALWAYS_OPEN } });

        const changed = await rejectedOwner();
        const hours = { mon: [['09:00', '17:00']] };
        expect((await reapply({ email: changed.user.email, password: changed.user.password, openingHours: hours })).status).toBe(201);
        expect((await applicationsOf(changed.user.id))[1].details).toEqual({ openingHours: hours });
    });

    it('the whole loop: rejected → reapplied → the admin approves the new application', async () => {
        const admin = await createAdmin();
        const { user } = await rejectedCourier('bike');
        const res = await reapply({ email: user.email, password: user.password });
        const newId = res.body.application.id;

        expect((await adminGet(admin, '/applications?status=pending')).body.map((a: { id: string }) => a.id)).toContain(newId);
        const approved = await adminPost(admin, `/applications/${newId}/approve`, { version: await applicationVersion(newId) });
        expect(approved.status).toBe(200);
        expect((await userRow(user.id)).status).toBe('active');
        const { rows } = await pool.query(`SELECT vehicle_type, availability FROM courier_profiles WHERE user_id = $1`, [user.id]);
        expect(rows[0]).toEqual({ vehicle_type: 'bike', availability: 'offline' });
    });

    it('at most 3 applications: after the third is rejected → 409 APPLICATION_LIMIT, nothing changes', async () => {
        const { user, applicationId } = await rejectedCourier();
        await reapply({ email: user.email, password: user.password });
        const second = (await applicationsOf(user.id)).length;
        expect(second).toBe(2);
        const { rows } = await pool.query(`SELECT id::text AS id FROM applications WHERE user_id = $1 AND status = 'pending'`, [user.id]);
        await reject(rows[0].id, user.id);
        await reapply({ email: user.email, password: user.password });
        const { rows: third } = await pool.query(`SELECT id::text AS id FROM applications WHERE user_id = $1 AND status = 'pending'`, [user.id]);
        await reject(third[0].id, user.id);

        const res = await reapply({ email: user.email, password: user.password });

        expect(res.status).toBe(409);
        expect(res.body.error).toMatchObject({ code: 'APPLICATION_LIMIT', details: { maxAttempts: 3 } });
        expect(await applicationsOf(user.id)).toHaveLength(3);
        expect((await userRow(user.id)).status).toBe('rejected');
        expect(applicationId).toBeDefined();
    });

    it('409 CANNOT_REAPPLY unless rejected; 401 for a wrong password or an unknown email (same answer)', async () => {
        const waiting = await pendingCourierApplication();
        const res = await reapply({ email: waiting.user.email, password: waiting.user.password });
        expect(res.status).toBe(409);
        expect(res.body.error).toMatchObject({ code: 'CANNOT_REAPPLY', details: { status: 'pending_approval' } });

        const active = await createUser();
        expect((await reapply({ email: active.email, password: active.password })).body.error.code).toBe('CANNOT_REAPPLY');

        const { user } = await rejectedCourier();
        const wrong = await reapply({ email: user.email, password: 'Wr0ngPassword' });
        const unknown = await reapply({ email: 'nobody@example.com', password: 'Wr0ngPassword' });
        expect(wrong.status).toBe(401);
        expect(unknown.body).toEqual(wrong.body);
        expect(await applicationsOf(user.id)).toHaveLength(1);
    });

    it('400 for the other role\'s fields and unknown fields', async () => {
        const courier = await rejectedCourier();
        const withHours = await reapply({ email: courier.user.email, password: courier.user.password, openingHours: ALWAYS_OPEN });
        expect(withHours.status).toBe(400);

        const owner = await rejectedOwner();
        const withVehicle = await reapply({ email: owner.user.email, password: owner.user.password, vehicleType: 'car' });
        expect(withVehicle.status).toBe(400);

        expect((await reapply({ email: owner.user.email, password: owner.user.password, role: 'admin' })).status).toBe(400);
        expect(await applicationsOf(owner.user.id)).toHaveLength(1);
    });

    it('an owner whose restaurant was claimed meanwhile (owned, or someone else waiting) → 409 RESTAURANT_ALREADY_CLAIMED', async () => {
        const owned = await rejectedOwner();
        const other = await createUser({ role: 'restaurant_owner' });
        await pool.query(`UPDATE restaurants SET owner_id = $2, opening_hours = $3::jsonb WHERE id = $1`, [owned.restaurantId, other.id, JSON.stringify(ALWAYS_OPEN)]);
        const res = await reapply({ email: owned.user.email, password: owned.user.password });
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('RESTAURANT_ALREADY_CLAIMED');

        const waited = await rejectedOwner();
        const rival = await createUser({ role: 'restaurant_owner', status: 'pending_approval' });
        await pool.query(
            `INSERT INTO applications (user_id, role, details, restaurant_id) VALUES ($1, 'restaurant_owner', '{}'::jsonb, $2)`,
            [rival.id, waited.restaurantId],
        );
        const res2 = await reapply({ email: waited.user.email, password: waited.user.password });
        expect(res2.status).toBe(409);
        expect(res2.body.error.code).toBe('RESTAURANT_ALREADY_CLAIMED');
        expect((await userRow(waited.user.id)).status).toBe('rejected');
    });

    it('two resubmissions at once: one 201, the other 409 CANNOT_REAPPLY (the users row lock)', async () => {
        const { user } = await rejectedCourier();
        const results = await Promise.all([
            reapply({ email: user.email, password: user.password }),
            reapply({ email: user.email, password: user.password }),
        ]);
        expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
        expect((await applicationsOf(user.id)).filter((a) => a.status === 'pending')).toHaveLength(1);
    });
});

// ----------------------------------------------------------------

function deleteMe(headers: { Authorization: string }, password: string) {
    return api().delete('/me').set(headers).send({ password });
}

describe('A10 delete my account', () => {
    it('a logged-in customer: 204, anonymized, addresses and cart gone, the session ends, no login any more', async () => {
        const customer = await createCustomer();
        await addAddress(customer);
        const session = await login(customer.user.email, customer.user.password);
        const headers = { Authorization: `Bearer ${session.accessToken}` };

        const res = await deleteMe(headers, customer.user.password);

        expect(res.status).toBe(204);
        const row = await userRow(customer.user.id);
        expect(row).toMatchObject({
            email: `deleted-${customer.user.id}@deleted.invalid`, full_name: 'Deleted user', phone: null,
            status: 'deleted', status_reason: 'Deleted by the user', password_hash: '!deleted',
        });
        expect((await pool.query(`SELECT 1 FROM delivery_addresses WHERE user_id = $1`, [customer.user.id])).rowCount).toBe(0);
        expect((await api().post('/sessions/refresh').set('Cookie', `refreshToken=${session.refreshToken}`)).status).toBe(401);
        expect((await api().post('/sessions').send({ email: customer.user.email, password: customer.user.password })).status).toBe(401);
        // The history says who did it
        const { rows } = await pool.query(
            `SELECT actor, to_status FROM account_status_history WHERE user_id = $1 ORDER BY id DESC LIMIT 1`, [customer.user.id]);
        expect(rows[0]).toEqual({ actor: `user:${customer.user.id}`, to_status: 'deleted' });
    });

    it('a wrong password → 403 WRONG_PASSWORD (not 401: the session is fine), nothing changes', async () => {
        const customer = await createCustomer();
        const res = await deleteMe(customer.headers, 'Wr0ngPassword');
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('WRONG_PASSWORD');
        expect((await userRow(customer.user.id)).status).toBe('active');
        expect((await deleteMe(customer.headers, '')).status).toBe(400);
    });

    it('409 USER_HAS_ACTIVE_ORDERS while an order is in progress: the customer\'s, and the owner\'s restaurant\'s', async () => {
        const placed = await placedOrder();
        const asCustomer = await deleteMe(placed.customer.headers, placed.customer.user.password);
        expect(asCustomer.status).toBe(409);
        expect(asCustomer.body.error.code).toBe('USER_HAS_ACTIVE_ORDERS');
        const asOwner = await deleteMe(placed.owner, placed.shop.owner.password);
        expect(asOwner.body.error.code).toBe('USER_HAS_ACTIVE_ORDERS');
        expect((await userRow(placed.customer.user.id)).status).toBe('active');
    });

    it('someone who cannot log in (pending_approval) deletes with email + password; the application leaves the queue', async () => {
        const admin = await createAdmin();
        const { user, applicationId } = await pendingOwnerApplication();

        const res = await api().post('/account-deletions').send({ email: user.email, password: user.password });

        expect(res.status).toBe(204);
        expect((await userRow(user.id)).status).toBe('deleted');
        expect((await applicationsOf(user.id))[0]).toMatchObject({ status: 'rejected', reject_reason: 'Withdrawn: account deleted' });
        const queue = (await adminGet(admin, '/applications?status=pending')).body.map((a: { id: string }) => a.id);
        expect(queue).not.toContain(applicationId);
    });

    it('a rejected courier can delete too; suspended → 403 ACCOUNT_NOT_ACTIVE (the admin decides); wrong password → 401', async () => {
        const { user } = await rejectedCourier();
        expect((await api().post('/account-deletions').send({ email: user.email, password: 'Wr0ngPassword' })).status).toBe(401);
        expect((await api().post('/account-deletions').send({ email: user.email, password: user.password })).status).toBe(204);

        const suspended = await createUser({ status: 'suspended' });
        const res = await api().post('/account-deletions').send({ email: suspended.email, password: suspended.password });
        expect(res.status).toBe(403);
        expect(res.body.error).toMatchObject({ code: 'ACCOUNT_NOT_ACTIVE', details: { status: 'suspended' } });
        expect((await userRow(suspended.id)).status).toBe('suspended');
    });

    it('an admin account cannot delete itself (403)', async () => {
        const admin = await createAdmin();
        const res = await deleteMe(admin.headers, admin.user.password);
        expect(res.status).toBe(403);
        expect((await userRow(admin.id)).status).toBe('active');
    });

    it('an online courier with a pending offer: offline, the offer declined, the next courier asked at once', async () => {
        const first = await createCourier({ wentOnlineAgoS: 600 });   // older online time wins the tie: gets the offer
        const second = await createCourier({ wentOnlineAgoS: 60 });
        await readyOrder();
        await dispatchDueOrders();
        expect(await pendingOfferOf(first.id)).toBeDefined();

        const res = await deleteMe(first.headers, first.user.password);

        expect(res.status).toBe(204);
        expect(await profileRow(first.id)).toMatchObject({ availability: 'offline' });
        expect((await offersOf(first.id)).map((o) => o.status)).toEqual(['declined']);
        expect(await pendingOfferOf(second.id)).toBeDefined();
    });

    it('delete vs checkout at the same moment: never a deleted customer with a new order (×5)', async () => {
        for (let i = 0; i < 5; i++) {
            const { customer } = await readyCart();
            const total = (await getCart(customer)).body.totalMinor;

            const [order, deletion] = await Promise.all([
                checkout(customer, total, `race-${i}`),
                deleteMe(customer.headers, customer.user.password),
            ]);

            const status = (await userRow(customer.user.id)).status;
            const { rowCount } = await pool.query(`SELECT 1 FROM orders WHERE customer_id = $1`, [customer.user.id]);
            if (deletion.status === 204) {
                expect(status).toBe('deleted');
                expect(rowCount).toBe(0);
                expect(order.status).not.toBe(201);
            } else {
                expect(deletion.status).toBe(409);
                expect(order.status).toBe(201);
                expect(status).toBe('active');
            }
        }
    });
});
