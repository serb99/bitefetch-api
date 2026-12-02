import { pool } from '../../helpers/db';
import { api } from '../../helpers/http';
import { mockRoute, createCustomer, addAddress, checkout, getCart, readyCart } from '../../helpers/customer';
import { createOwnerWithRestaurant } from '../../helpers/catalog';
import { createUser } from '../../helpers/users';
import { createAdmin } from '../../helpers/unhappy';
import { placedOrder } from '../../helpers/restaurantOrders';
import { assignedOrder, createCourier, offersOf, pendingOfferOf, readyOrder } from '../../helpers/dispatch';
import { dispatchDueOrders } from '../../../src/services/dispatchService';
import { adminGet, adminPost, auditRows, userRow } from '../../helpers/admin';

// Users: suspend, reactivate, delete (soft delete + anonymize, orders kept).

beforeEach(() => {
    mockRoute(3001);
});

async function version(userId: string): Promise<number> {
    return (await userRow(userId)).version;
}

describe('GET /admin/users', () => {
    it('filters by role, status and a part of the email or name; the courier profile and restaurants are included', async () => {
        const admin = await createAdmin();
        const courier = await createCourier({ vehicle: 'scooter' });
        const shop = await createOwnerWithRestaurant({ name: 'Casa Test' });
        await createUser({ email: 'needle.person@example.com' });

        const couriers = await adminGet(admin, '/users?role=courier');
        expect(couriers.body.map((u: { id: string }) => u.id)).toEqual([courier.id]);
        expect(couriers.body[0].courier).toEqual({ vehicleType: 'scooter', availability: 'online', isRobot: false });

        const owner = (await adminGet(admin, `/users/${shop.owner.id}`)).body;
        expect(owner.restaurants).toEqual([{ id: shop.restaurantId, name: 'Casa Test' }]);

        const found = await adminGet(admin, '/users?q=NEEDLE');
        expect(found.body.map((u: { email: string }) => u.email)).toEqual(['needle.person@example.com']);
        expect((await adminGet(admin, '/users?q=%25')).body).toEqual([]);   // % is literal, not "everything"
        expect((await adminGet(admin, '/users?status=nonsense')).status).toBe(400);
    });
});

describe('suspend (A8) and reactivate (A9)', () => {
    it('suspend: status, reason, sessions revoked (refresh fails), login refused; audited', async () => {
        const admin = await createAdmin();
        const user = await createUser();
        const session = await api().post('/sessions').send({ email: user.email, password: user.password });
        const cookie = session.headers['set-cookie'];

        const res = await adminPost(admin, `/users/${user.id}/suspend`, { version: await version(user.id), reason: 'Abusive messages' });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ status: 'suspended', statusReason: 'Abusive messages' });
        expect((await api().post('/sessions/refresh').set('Cookie', cookie)).status).toBe(401);
        expect((await api().post('/sessions').send({ email: user.email, password: user.password })).status).toBe(403);
        expect(await auditRows('user.suspend')).toHaveLength(1);
    });

    it('a courier is set offline and their pending offer goes to the next courier', async () => {
        const admin = await createAdmin();
        const first = await createCourier({ wentOnlineAgoS: 600 });   // older online time wins the tie: gets the offer
        const second = await createCourier({ wentOnlineAgoS: 60 });
        await readyOrder();
        await dispatchDueOrders();
        expect(await pendingOfferOf(first.id)).toBeDefined();

        const res = await adminPost(admin, `/users/${first.id}/suspend`, { version: await version(first.id), reason: 'Fraud check' });
        expect(res.status).toBe(200);
        expect(res.body.courier).toMatchObject({ availability: 'offline' });
        expect((await offersOf(first.id)).map((o) => o.status)).toEqual(['declined']);
        expect(await pendingOfferOf(second.id)).toBeDefined();   // asked at once, not at the next timer tick
    });

    it('409 COURIER_ON_DELIVERY for a courier with an active order (reassign first, design Q7)', async () => {
        const admin = await createAdmin();
        const courier = await createCourier();
        await assignedOrder(courier);
        const res = await adminPost(admin, `/users/${courier.id}/suspend`, { version: await version(courier.id), reason: 'Fraud check' });
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('COURIER_ON_DELIVERY');
        expect((await userRow(courier.id)).status).toBe('active');
    });

    it('reactivate: back to active; only from suspended (409 USER_STATUS_CHANGED otherwise)', async () => {
        const admin = await createAdmin();
        const user = await createUser();
        await adminPost(admin, `/users/${user.id}/suspend`, { version: await version(user.id), reason: 'Checking' });
        const res = await adminPost(admin, `/users/${user.id}/reactivate`, { version: await version(user.id) });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ status: 'active', statusReason: null });
        const again = await adminPost(admin, `/users/${user.id}/reactivate`, { version: await version(user.id) });
        expect(again.status).toBe(409);
        expect(again.body.error.code).toBe('USER_STATUS_CHANGED');
    });

    it('409 VERSION_CONFLICT with an old version; 403 for an admin account (also oneself); 404 unknown', async () => {
        const admin = await createAdmin();
        const other = await createAdmin();
        const user = await createUser();
        expect((await adminPost(admin, `/users/${user.id}/suspend`, { version: 99, reason: 'Checking' })).body.error.code).toBe('VERSION_CONFLICT');
        expect((await adminPost(admin, `/users/${other.id}/suspend`, { version: 0, reason: 'Checking' })).status).toBe(403);
        expect((await adminPost(admin, `/users/${admin.id}/suspend`, { version: 0, reason: 'Checking' })).status).toBe(403);
        expect((await adminPost(admin, '/users/999999/suspend', { version: 0, reason: 'Checking' })).status).toBe(404);
    });
});

describe('delete (A11)', () => {
    it('anonymizes the person, deletes addresses and cart, keeps the row and the orders; no login any more', async () => {
        const admin = await createAdmin();
        const customer = await createCustomer();
        await addAddress(customer);
        const before = await userRow(customer.user.id);

        const res = await adminPost(admin, `/users/${customer.user.id}/delete`, { version: before.version, reason: 'GDPR request' });
        expect(res.status).toBe(200);
        const row = await userRow(customer.user.id);
        expect(row).toMatchObject({
            email: `deleted-${customer.user.id}@deleted.invalid`, full_name: 'Deleted user', phone: null, status: 'deleted',
            status_reason: 'GDPR request', password_hash: '!deleted',
        });
        expect(row.deleted_at).not.toBeNull();
        expect((await pool.query(`SELECT count(*)::int AS n FROM delivery_addresses WHERE user_id = $1`, [customer.user.id])).rows[0].n).toBe(0);
        expect((await api().post('/sessions').send({ email: customer.user.email, password: customer.user.password })).status).toBe(401);
        expect(await auditRows('user.delete')).toHaveLength(1);
    });

    it('409 USER_HAS_ACTIVE_ORDERS while an order still needs them (as the customer, or at their restaurant)', async () => {
        const admin = await createAdmin();
        const { customer, shop } = await placedOrder();
        for (const id of [customer.user.id, shop.owner.id]) {
            const res = await adminPost(admin, `/users/${id}/delete`, { version: await version(id), reason: 'GDPR request' });
            expect(res.status).toBe(409);
            expect(res.body.error.code).toBe('USER_HAS_ACTIVE_ORDERS');
        }
    });

    it('an owner: the restaurant stays but loses its owner and closes', async () => {
        const admin = await createAdmin();
        const shop = await createOwnerWithRestaurant();
        await adminPost(admin, `/users/${shop.owner.id}/delete`, { version: await version(shop.owner.id), reason: 'Closed the business' });
        const r = (await pool.query(`SELECT owner_id, is_open FROM restaurants WHERE id = $1`, [shop.restaurantId])).rows[0];
        expect(r).toEqual({ owner_id: null, is_open: false });
    });

    it('deleting twice: 409 USER_STATUS_CHANGED', async () => {
        const admin = await createAdmin();
        const user = await createUser();
        await adminPost(admin, `/users/${user.id}/delete`, { version: await version(user.id), reason: 'GDPR request' });
        const res = await adminPost(admin, `/users/${user.id}/delete`, { version: await version(user.id), reason: 'GDPR request' });
        expect(res.status).toBe(409);
    });

    // Before the fix, lockUser took FOR UPDATE on the users row and then waited for the cart, while the checkout held the
    // cart and its order INSERT waited for KEY SHARE on that users row: a deadlock (500). Now FOR NO KEY UPDATE.
    it('admin delete vs the customer\'s checkout at the same moment: no deadlock, never a deleted customer with a new order (×5)', async () => {
        const admin = await createAdmin();
        for (let i = 0; i < 5; i++) {
            const { customer } = await readyCart();
            const total = (await getCart(customer)).body.totalMinor;

            const [order, deletion] = await Promise.all([
                checkout(customer, total, `race-${i}`),
                adminPost(admin, `/users/${customer.user.id}/delete`, { version: await version(customer.user.id), reason: 'GDPR request' }),
            ]);

            const { rowCount } = await pool.query(`SELECT 1 FROM orders WHERE customer_id = $1`, [customer.user.id]);
            if (deletion.status === 200) {
                expect(rowCount).toBe(0);
                expect(order.status).not.toBe(201);
            } else {
                expect(deletion.status).toBe(409);
                expect(deletion.body.error.code).toBe('USER_HAS_ACTIVE_ORDERS');
                expect(order.status).toBe(201);
            }
        }
    });
});
