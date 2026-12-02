import { pool } from '../../helpers/db';
import { mockRoute } from '../../helpers/customer';
import { setUserStatus } from '../../helpers/users';
import { authorize, decline } from '../../helpers/payments';
import { accept, pendingOrderAt, placedOrder } from '../../helpers/restaurantOrders';
import { createShop } from '../../helpers/customer';
import { createCourier, declineOffer, pendingOfferOf, pickedUpOrder, readyOrder, sendPosition, moved } from '../../helpers/dispatch';
import { BRASOV } from '../../helpers/catalog';
import { dispatchDueOrders } from '../../../src/services/dispatchService';
import { listenDb, ofKind, type DbListener } from '../../helpers/realtime';

// Migration 1794400000000: the triggers that announce changes on 'bf_events' (no Redis, no sockets here).
// Every check ends with a fence (see listenDb), so "nothing else arrived" is exact, not a guess with a sleep.

let db: DbListener;

beforeAll(async () => {
    db = await listenDb();
});

afterAll(async () => {
    await db.close();
});

beforeEach(async () => {
    mockRoute(3001);
});

// What arrived since `from` (each test reads only its own notifications)
function since(from: number, kind: string) {
    return ofKind(db.received.slice(from), kind);
}

describe('orders', () => {
    it('payment (pending_payment → placed): one order notification with every field, ids as text', async () => {
        const shop = await createShop();
        const from = db.received.length;
        const { orderId, customer, piId } = await pendingOrderAt(shop);
        await db.fence();
        expect(since(from, 'order')).toEqual([]);   // the checkout INSERT and the PaymentIntent id: no event

        const paidFrom = db.received.length;
        await authorize(orderId, piId);
        await db.fence();

        expect(since(paidFrom, 'order')).toEqual([{
            kind: 'order', orderId, customerId: customer.user.id, restaurantId: shop.restaurantId,
            courierId: null, oldCourierId: null, status: 'placed', oldStatus: 'pending_payment', dispatchState: 'not_started',
        }]);
    });

    it('the owner accepts: placed → accepted', async () => {
        const { orderId, owner } = await placedOrder();
        const from = db.received.length;
        expect((await accept(orderId, owner)).status).toBe(200);
        await db.fence();

        const events = since(from, 'order');
        expect(events.length).toBeGreaterThanOrEqual(1);
        expect(events[0]).toMatchObject({ orderId, status: 'accepted', oldStatus: 'placed' });
    });

    it('a declined card (payment_attempts + 1, still pending_payment) is announced', async () => {
        const shop = await createShop();
        const { orderId, piId } = await pendingOrderAt(shop);
        const from = db.received.length;
        await decline(piId);
        await db.fence();
        expect(since(from, 'order')).toEqual([
            expect.objectContaining({ orderId, status: 'pending_payment', oldStatus: 'pending_payment' }),
        ]);
    });

    it('a change no page shows (dispatch moving next_search_at, a version bump): nothing', async () => {
        const { orderId } = await placedOrder();
        const from = db.received.length;
        await pool.query(`UPDATE orders SET next_search_at = now(), version = version + 1 WHERE id = $1`, [orderId]);
        await db.fence();
        expect(since(from, 'order')).toEqual([]);
    });

    it('a rolled-back change: nothing (pg_notify is only delivered at COMMIT)', async () => {
        const { orderId } = await placedOrder();
        const from = db.received.length;
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            await client.query(`UPDATE orders SET estimated_delivery_at = now() WHERE id = $1`, [orderId]);
            await client.query('ROLLBACK');
        } finally {
            client.release();
        }
        await db.fence();
        expect(since(from, 'order')).toEqual([]);
    });

    it('the same change committed: announced', async () => {
        const { orderId } = await placedOrder();
        const from = db.received.length;
        await pool.query(`UPDATE orders SET estimated_delivery_at = now() WHERE id = $1`, [orderId]);
        await db.fence();
        expect(since(from, 'order')).toEqual([expect.objectContaining({ orderId, status: 'placed', oldStatus: 'placed' })]);
    });
});

describe('offers', () => {
    it('a new offer (pending) and its end (declined), both for that courier', async () => {
        const courier = await createCourier();
        const { orderId } = await readyOrder();
        const from = db.received.length;

        await dispatchDueOrders();
        const offer = await pendingOfferOf(courier.id);
        expect(offer).toBeDefined();
        expect((await declineOffer(courier, offer!.id)).status).toBe(200);
        await db.fence();

        expect(since(from, 'offer')).toEqual([
            { kind: 'offer', offerId: offer!.id, orderId, courierId: courier.id, status: 'pending' },
            { kind: 'offer', offerId: offer!.id, orderId, courierId: courier.id, status: 'declined' },
        ]);
    });
});

describe('courier positions', () => {
    it('while on a delivery: a position notification for that order, with the position', async () => {
        const courier = await createCourier();
        const { orderId } = await pickedUpOrder(courier);
        const at = moved(BRASOV, 500);
        const from = db.received.length;

        expect((await sendPosition(courier, at, { headingDeg: 90 })).status).toBe(204);
        await db.fence();

        const events = since(from, 'position');
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ kind: 'position', orderId, courierId: courier.id, lat: at.lat, lng: at.lng, headingDeg: 90 });
        expect(typeof events[0].receivedAt).toBe('string');
    });

    it('an idle courier (online, no order): nothing, also for the first position (the INSERT)', async () => {
        const courier = await createCourier({ at: null });
        const from = db.received.length;
        expect((await sendPosition(courier, BRASOV)).status).toBe(204);          // INSERT
        expect((await sendPosition(courier, moved(BRASOV, 50))).status).toBe(204); // UPDATE
        await db.fence();
        expect(since(from, 'position')).toEqual([]);
    });
});

describe('users', () => {
    it('a status change is announced once; setting the same status again is not', async () => {
        const courier = await createCourier();
        const from = db.received.length;
        await setUserStatus(courier.id, 'suspended');
        await setUserStatus(courier.id, 'suspended');
        await db.fence();
        expect(since(from, 'user')).toEqual([{ kind: 'user', userId: courier.id, status: 'suspended' }]);
    });
});
