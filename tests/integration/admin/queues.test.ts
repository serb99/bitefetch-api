import { pool } from '../../helpers/db';
import { mockRoute, createCustomer } from '../../helpers/customer';
import { bearer } from '../../helpers/catalog';
import { createUser } from '../../helpers/users';
import { createAdmin, requestCancel } from '../../helpers/unhappy';
import { acceptedOrder, placedOrder } from '../../helpers/restaurantOrders';
import { fakeStripe } from '../../helpers/fakeStripe';
import {
    createCourier, deliver, deliveryPoint, pickedUpOrder, readyOrder, setPosition,
} from '../../helpers/dispatch';
import { dispatchDueOrders } from '../../../src/services/dispatchService';
import { processPaymentOutbox } from '../../../src/services/paymentOutbox';
import { adminGet, adminPost, adminPut, auditRows } from '../../helpers/admin';

// Queues: orders, incidents, cancel requests, retry capture, the live fleet (idea #1), settings,
// and the access rule for every new admin route.

beforeEach(() => {
    mockRoute(3001);
});

describe('GET /admin/orders', () => {
    it('newest first, filtered by status and by a part of the order code, with the open incident count', async () => {
        const admin = await createAdmin();
        const a = await placedOrder();
        const b = await acceptedOrder();
        const code = (await pool.query(`SELECT order_code FROM orders WHERE id = $1`, [a.orderId])).rows[0].order_code;

        const all = await adminGet(admin, '/orders');
        expect(all.body.map((o: { id: string }) => o.id)).toEqual([b.orderId, a.orderId]);
        expect(all.body[0]).toMatchObject({ status: 'accepted', openIncidents: 0, restaurant: { name: 'Pizza Test' } });
        expect((await adminGet(admin, '/orders?status=placed')).body.map((o: { id: string }) => o.id)).toEqual([a.orderId]);
        expect((await adminGet(admin, `/orders?code=${code.slice(3).toLowerCase()}`)).body.map((o: { id: string }) => o.id)).toEqual([a.orderId]);
        expect((await adminGet(admin, '/orders?code=%25%25')).status).toBe(400);
    });
});

describe('incidents', () => {
    async function openIncident(orderId: string, restaurantId: string, type = 'kitchen_late') {
        const { rows } = await pool.query(
            `INSERT INTO order_incidents (order_id, restaurant_id, type, opened_by, details)
             VALUES ($1, $2, $3, 'system', 'test') RETURNING id::text AS id`,
            [orderId, restaurantId, type],
        );
        return rows[0].id as string;
    }

    it('lists open ones oldest first, filters by type; resolve records the decision once (409 INCIDENT_CLOSED after)', async () => {
        const admin = await createAdmin();
        const { orderId, shop } = await acceptedOrder();
        const first = await openIncident(orderId, shop.restaurantId, 'kitchen_late');
        const second = await openIncident(orderId, shop.restaurantId, 'delivery_overdue');

        expect((await adminGet(admin, '/incidents')).body.map((i: { id: string }) => i.id)).toEqual([first, second]);
        expect((await adminGet(admin, '/incidents?type=delivery_overdue')).body.map((i: { id: string }) => i.id)).toEqual([second]);

        const res = await adminPost(admin, `/incidents/${first}/resolve`, { note: 'Called the kitchen, 5 more minutes' });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ id: first, resolutionNote: 'Called the kitchen, 5 more minutes', order: { id: orderId } });
        expect(res.body.resolvedAt).not.toBeNull();
        expect((await adminGet(admin, '/incidents?state=resolved')).body.map((i: { id: string }) => i.id)).toEqual([first]);
        expect((await adminPost(admin, `/incidents/${first}/resolve`, { note: 'again' })).body.error.code).toBe('INCIDENT_CLOSED');
        expect((await adminPost(admin, '/incidents/999999/resolve', { note: 'nothing' })).status).toBe(404);
        expect(await auditRows('incident.resolve')).toHaveLength(1);
    });
});

describe('GET /admin/cancel-requests', () => {
    it('lists the pending requests with their order and restaurant', async () => {
        const admin = await createAdmin();
        await createCourier();   // a courier nearby, so the ready order is being dispatched like in real life
        const ready = await readyOrder();
        await dispatchDueOrders();
        const request = await requestCancel(ready.orderId, ready.owner);
        expect(request.status).toBe(201);

        const res = await adminGet(admin, '/cancel-requests');
        expect(res.status).toBe(200);
        expect(res.body).toEqual([expect.objectContaining({ id: request.body.id, status: 'pending', order: expect.objectContaining({ id: ready.orderId }) })]);
    });
});

describe('retry capture (flow 6, the Stripe key trap)', () => {
    // A delivered order whose 3 automatic capture attempts failed
    async function captureFailedOrder() {
        const courier = await createCourier();
        const { orderId } = await pickedUpOrder(courier);
        await setPosition(courier.id, await deliveryPoint(orderId));
        expect((await deliver(courier, orderId)).status).toBe(200);
        await pool.query(`UPDATE outbox SET processed_at = now() WHERE order_id = $1`, [orderId]);
        await pool.query(`UPDATE orders SET payment_status = 'capture_failed', capture_attempts = 3 WHERE id = $1`, [orderId]);
        await pool.query(
            `INSERT INTO order_incidents (order_id, restaurant_id, type, opened_by, details)
             SELECT id, restaurant_id, 'capture_failed', 'system', 'test' FROM orders WHERE id = $1`,
            [orderId],
        );
        const { rows } = await pool.query(`SELECT version, stripe_payment_intent_id AS pi FROM orders WHERE id = $1`, [orderId]);
        return { orderId, version: rows[0].version as number, piId: rows[0].pi as string };
    }

    it('queues a capture that continues from attempt 4 (a key Stripe never saw), captures, closes the incident', async () => {
        const admin = await createAdmin();
        const { orderId, version } = await captureFailedOrder();

        const res = await adminPost(admin, `/orders/${orderId}/retry-capture`, { version });
        expect(res.status).toBe(200);
        const outbox = (await pool.query(
            `SELECT payload, idempotency_key FROM outbox WHERE order_id = $1 AND processed_at IS NULL`, [orderId])).rows;
        expect(outbox).toEqual([expect.objectContaining({ idempotency_key: `order:${orderId}:capture:retry:3`, payload: expect.objectContaining({ attemptOffset: 3 }) })]);

        await processPaymentOutbox();
        expect(fakeStripe.calls('capture').map((c) => c.idempotencyKey)).toContain(`order:${orderId}:capture:4`);
        const order = (await pool.query(`SELECT payment_status FROM orders WHERE id = $1`, [orderId])).rows[0];
        expect(order.payment_status).toBe('captured');
        const open = (await pool.query(
            `SELECT count(*)::int AS n FROM order_incidents WHERE order_id = $1 AND type = 'capture_failed' AND resolved_at IS NULL`, [orderId])).rows[0];
        expect(open.n).toBe(0);
        expect(await auditRows('order.retry_capture')).toHaveLength(1);
    });

    it('409 NOT_CAPTURE_FAILED for an order that did not fail; 409 VERSION_CONFLICT for an old version; one retry at a time', async () => {
        const admin = await createAdmin();
        const { orderId } = await placedOrder();
        const v = (await pool.query(`SELECT version FROM orders WHERE id = $1`, [orderId])).rows[0].version;
        expect((await adminPost(admin, `/orders/${orderId}/retry-capture`, { version: v })).body.error.code).toBe('NOT_CAPTURE_FAILED');

        const failed = await captureFailedOrder();
        expect((await adminPost(admin, `/orders/${failed.orderId}/retry-capture`, { version: failed.version + 5 })).body.error.code).toBe('VERSION_CONFLICT');
        expect((await adminPost(admin, `/orders/${failed.orderId}/retry-capture`, { version: failed.version })).status).toBe(200);
        // the same series again (the queued retry has not run yet)
        await pool.query(`UPDATE orders SET version = $2 WHERE id = $1`, [failed.orderId, failed.version + 1]);
        expect((await adminPost(admin, `/orders/${failed.orderId}/retry-capture`, { version: failed.version + 1 })).body.error.code).toBe('CAPTURE_RETRY_PENDING');
    });
});

describe('GET /admin/couriers/live (idea #1)', () => {
    it('every online courier with position, stale flag, the active order and a pending offer; no customer data', async () => {
        const admin = await createAdmin();
        const free = await createCourier({ wentOnlineAgoS: 60 });
        const stale = await createCourier({ positionAgeS: 600, wentOnlineAgoS: 60 });
        await createCourier({ online: false });
        const busy = await createCourier({ wentOnlineAgoS: 3600 });
        await pickedUpOrder(busy);

        const res = await adminGet(admin, '/couriers/live');
        expect(res.status).toBe(200);
        const byId = Object.fromEntries(res.body.map((c: { id: string }) => [c.id, c]));
        expect(Object.keys(byId).sort()).toEqual([busy.id, free.id, stale.id].sort());
        expect(byId[free.id]).toMatchObject({ firstName: 'Test', vehicleType: 'bike', isRobot: false, activeOrder: null, position: { stale: false } });
        expect(byId[stale.id].position.stale).toBe(true);
        expect(byId[busy.id].activeOrder).toMatchObject({ status: 'picked_up', orderCode: expect.stringMatching(/^BF-/) });
        expect(JSON.stringify(res.body)).not.toMatch(/Strada|@example\.com/);   // no addresses, no emails
    });
});

describe('settings', () => {
    it('lists every setting with its range; a change in range is saved, used at once, and audited', async () => {
        const admin = await createAdmin();
        const list = await adminGet(admin, '/settings');
        expect(list.body).toEqual(expect.arrayContaining([
            expect.objectContaining({ key: 'min_order_minor', editable: true, min: 0, max: 100000 }),
        ]));

        const before = list.body.find((s: { key: string }) => s.key === 'min_order_minor').value;
        try {
            const res = await adminPut(admin, '/settings/min_order_minor', { value: 1234 });
            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({ key: 'min_order_minor', value: 1234, updatedBy: { id: admin.id } });
            expect(await auditRows('setting.update')).toEqual([
                expect.objectContaining({ details: { key: 'min_order_minor', from: before, to: 1234 } }),
            ]);
        } finally {
            // platform_settings is not reset between tests
            await pool.query(`UPDATE platform_settings SET value = $1::jsonb WHERE key = 'min_order_minor'`, [JSON.stringify(before)]);
        }
    });

    it('400 out of range or not a whole number (details min/max); 404 unknown key; 400 not a number', async () => {
        const admin = await createAdmin();
        const res = await adminPut(admin, '/settings/payment_window_s', { value: 5 });
        expect(res.status).toBe(400);
        expect(res.body.error.details).toEqual({ min: 60, max: 3600 });
        expect((await adminPut(admin, '/settings/payment_window_s', { value: 120.5 })).status).toBe(400);
        expect((await adminPut(admin, '/settings/no_such_key', { value: 1 })).status).toBe(404);
        expect((await adminPut(admin, '/settings/payment_window_s', { value: '120' })).status).toBe(400);
    });
});

describe('access to every M11 admin route', () => {
    const routes: [string, string][] = [
        ['get', '/orders'], ['get', '/cancel-requests'], ['get', '/applications'], ['get', '/applications/1'],
        ['post', '/applications/1/approve'], ['post', '/applications/1/reject'], ['get', '/users'], ['get', '/users/1'],
        ['post', '/users/1/suspend'], ['post', '/users/1/reactivate'], ['post', '/users/1/delete'], ['get', '/incidents'],
        ['post', '/incidents/1/resolve'], ['get', '/settings'], ['put', '/settings/min_order_minor'],
        ['get', '/couriers/live'], ['post', '/orders/1/retry-capture'],
    ];

    it('401 without a token, 403 for a customer, an owner and a courier, 401 SESSION_ENDED for an admin token without a live session', async () => {
        const { api } = await import('../../helpers/http');
        const customer = await createCustomer();
        const courier = await createCourier();
        const owner = bearer(await createUser({ role: 'restaurant_owner' }));
        const noSession = bearer(await createUser({ role: 'admin' }));

        for (const [method, path] of routes) {
            const call = (headers?: object) => {
                const req = (api() as unknown as Record<string, (p: string) => import('supertest').Test>)[method](`/admin${path}`);
                return headers ? req.set(headers as Record<string, string>) : req;
            };
            expect([path, (await call()).status]).toEqual([path, 401]);
            for (const headers of [customer.headers, courier.headers, owner]) {
                expect([path, (await call(headers)).status]).toEqual([path, 403]);
            }
            const res = await call(noSession);
            expect([path, res.status, res.body.error.code]).toEqual([path, 401, 'SESSION_ENDED']);
        }
    }, 30_000);
});
