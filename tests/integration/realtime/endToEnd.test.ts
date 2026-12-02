import { pool } from '../../helpers/db';
import { mockRoute, createCustomer, createShop } from '../../helpers/customer';
import { BRASOV } from '../../helpers/catalog';
import { setUserStatus } from '../../helpers/users';
import { authorize, decline } from '../../helpers/payments';
import { accept, pendingOrderAt, placedOrder } from '../../helpers/restaurantOrders';
import { createCourier, declineOffer, moved, pendingOfferOf, pickedUpOrder, readyOrder, sendPosition } from '../../helpers/dispatch';
import { dispatchDueOrders } from '../../../src/services/dispatchService';
import { startEventRelay, type EventRelay } from '../../../src/realtime/eventRelay';
import {
    startRealtimeServer, accessToken, connect, disconnectAll, watch, record, waitFor, sleep, type RealtimeServer,
} from '../../helpers/realtime';

// End to end, the DoD of this part: a real change in the database → trigger → relay (LISTEN, routing,
// redis-emitter) → Redis → the socket server's adapter → the right clients, and only those.
// "Nothing arrived" checks wait for a positive event on another client first, then a short grace time.

const GRACE_MS = 200;

let server: RealtimeServer;
let relay: EventRelay;

beforeAll(async () => {
    server = await startRealtimeServer();
    relay = await startEventRelay();
});

afterAll(async () => {
    disconnectAll();
    await relay.stop();
    await server.close();
});

beforeEach(() => {
    mockRoute(3001);
});

afterEach(() => {
    disconnectAll();
});

describe('orders', () => {
    it('the customer watching the order gets order.updated when the owner accepts: only orderId, status, dispatchState', async () => {
        const { orderId, customer, owner } = await placedOrder();
        const socket = await connect(server.url, accessToken(customer.user));
        expect(await watch(socket, { orderId })).toEqual({ ok: true });
        const updates = record(socket, 'order.updated');

        expect((await accept(orderId, owner)).status).toBe(200);

        const event = await waitFor(updates, (e) => e.orderId === orderId && e.status === 'accepted', 'order.updated accepted');
        expect(Object.keys(event).sort()).toEqual(['dispatchState', 'orderId', 'status']);
    });

    it('arrives once even though the socket is in both order:{id} and user:{id}', async () => {
        const { orderId, customer, owner } = await placedOrder();
        const socket = await connect(server.url, accessToken(customer.user));
        await watch(socket, { orderId });
        const updates = record(socket, 'order.updated');

        await accept(orderId, owner);
        await waitFor(updates, (e) => e.status === 'accepted');
        await sleep(GRACE_MS);
        expect(updates.filter((e) => e.orderId === orderId && e.status === 'accepted')).toHaveLength(1);
    });

    it('the customer gets it without watching too (user room: the orders list)', async () => {
        const { orderId, customer, owner } = await placedOrder();
        const socket = await connect(server.url, accessToken(customer.user));
        const updates = record(socket, 'order.updated');

        await accept(orderId, owner);
        await waitFor(updates, (e) => e.orderId === orderId && e.status === 'accepted');
    });

    it('the owner gets order.new when an order is paid, and nothing while it is unpaid (a declined card)', async () => {
        const shop = await createShop();
        const ownerSocket = await connect(server.url, accessToken(shop.owner));
        const ownerNew = record(ownerSocket, 'order.new');
        const ownerUpdated = record(ownerSocket, 'order.updated');

        const { orderId, customer, piId } = await pendingOrderAt(shop);
        const customerSocket = await connect(server.url, accessToken(customer.user));
        const customerUpdates = record(customerSocket, 'order.updated');

        await decline(piId);   // payment_attempts + 1: the customer hears it, the restaurant must not
        await waitFor(customerUpdates, (e) => e.orderId === orderId && e.status === 'pending_payment');
        await sleep(GRACE_MS);
        expect(ownerNew).toEqual([]);
        expect(ownerUpdated).toEqual([]);

        await authorize(orderId, piId);
        await waitFor(ownerNew, (e) => e.orderId === orderId && e.status === 'placed', 'order.new');
    });

    it('the owner gets order.updated for a change on the board (accept)', async () => {
        const { orderId, owner, shop } = await placedOrder();
        const socket = await connect(server.url, accessToken(shop.owner));
        const updates = record(socket, 'order.updated');

        await accept(orderId, owner);
        await waitFor(updates, (e) => e.orderId === orderId && e.status === 'accepted');
    });

    it('another customer and another restaurant get nothing', async () => {
        const { orderId, customer, owner } = await placedOrder();
        const otherShop = await createShop();
        const other = await createCustomer();

        const mine = record(await connect(server.url, accessToken(customer.user)), 'order.updated');
        const otherCustomer = record(await connect(server.url, accessToken(other.user)), 'order.updated');
        const otherOwner = await connect(server.url, accessToken(otherShop.owner));
        const otherOwnerUpdates = record(otherOwner, 'order.updated');
        const otherOwnerNew = record(otherOwner, 'order.new');

        await accept(orderId, owner);
        await waitFor(mine, (e) => e.orderId === orderId);
        await sleep(GRACE_MS);
        expect(otherCustomer).toEqual([]);
        expect(otherOwnerUpdates).toEqual([]);
        expect(otherOwnerNew).toEqual([]);
    });
});

describe('offers', () => {
    it('the courier gets offer.created when dispatched and offer.closed (declined) after declining', async () => {
        const courier = await createCourier();
        const socket = await connect(server.url, accessToken(courier.user));
        const created = record(socket, 'offer.created');
        const closed = record(socket, 'offer.closed');
        const { orderId } = await readyOrder();

        await dispatchDueOrders();
        const offer = await pendingOfferOf(courier.id);
        expect(await waitFor(created, (e) => e.orderId === orderId, 'offer.created')).toEqual({ offerId: offer!.id, orderId });

        await declineOffer(courier, offer!.id);
        expect(await waitFor(closed, (e) => e.offerId === offer!.id, 'offer.closed'))
            .toEqual({ offerId: offer!.id, orderId, status: 'declined' });
    });

    it('another courier gets no offer events', async () => {
        const courier = await createCourier();
        const bystander = await createCourier({ online: false });
        const mine = record(await connect(server.url, accessToken(courier.user)), 'offer.created');
        const theirs = record(await connect(server.url, accessToken(bystander.user)), 'offer.created');
        const { orderId } = await readyOrder();

        await dispatchDueOrders();
        await waitFor(mine, (e) => e.orderId === orderId);
        await sleep(GRACE_MS);
        expect(theirs).toEqual([]);
    });
});

describe('courier positions', () => {
    it('the customer watching the order gets courier.position with the position, and no courier id', async () => {
        const courier = await createCourier();
        const { orderId } = await pickedUpOrder(courier);
        const customerId = (await pool.query(`SELECT customer_id::text AS id FROM orders WHERE id = $1`, [orderId])).rows[0].id;
        const socket = await connect(server.url, accessToken({ id: customerId, role: 'customer' }));
        expect(await watch(socket, { orderId })).toEqual({ ok: true });
        const positions = record(socket, 'courier.position');

        const at = moved(BRASOV, 700);
        expect((await sendPosition(courier, at, { headingDeg: 180 })).status).toBe(204);

        // The pickup helper stored a position too (at the restaurant): its event can arrive just after the watch,
        // so wait for THIS position, not the first one
        const event = await waitFor(positions, (e) => e.orderId === orderId && e.lat === at.lat, 'courier.position');
        expect(event).toMatchObject({ orderId, lat: at.lat, lng: at.lng, headingDeg: 180 });
        expect(Object.keys(event).sort()).toEqual(['headingDeg', 'lat', 'lng', 'orderId', 'receivedAt']);
    });

    it('not without watching: positions go to the order room only (not to user:{id})', async () => {
        const courier = await createCourier();
        const { orderId } = await pickedUpOrder(courier);
        const customerId = (await pool.query(`SELECT customer_id::text AS id FROM orders WHERE id = $1`, [orderId])).rows[0].id;
        const watcher = await connect(server.url, accessToken({ id: customerId, role: 'customer' }));
        await watch(watcher, { orderId });
        const watching = record(watcher, 'courier.position');
        const notWatching = record(await connect(server.url, accessToken({ id: customerId, role: 'customer' })), 'courier.position');

        await sendPosition(courier, moved(BRASOV, 800));
        await waitFor(watching, (e) => e.orderId === orderId);
        await sleep(GRACE_MS);
        expect(notWatching).toEqual([]);
    });
});

describe('accounts and robustness', () => {
    it('a suspended user is disconnected at once ("io server disconnect"), on every tab', async () => {
        const { user } = await createCustomer();
        const tabs = [await connect(server.url, accessToken(user)), await connect(server.url, accessToken(user))];
        const reasons = tabs.map((tab) => new Promise<string>((resolve) => tab.once('disconnect', resolve)));

        await setUserStatus(user.id, 'suspended');

        expect(await Promise.all(reasons)).toEqual(['io server disconnect', 'io server disconnect']);
    });

    it('a junk notification is skipped and counted; the next real event still arrives', async () => {
        const { orderId, customer, owner } = await placedOrder();
        const updates = record(await connect(server.url, accessToken(customer.user)), 'order.updated');
        const skippedBefore = relay.stats.skipped;

        await pool.query(`SELECT pg_notify('bf_events', 'not json at all')`);
        await accept(orderId, owner);

        await waitFor(updates, (e) => e.orderId === orderId && e.status === 'accepted');
        expect(relay.stats.skipped).toBe(skippedBefore + 1);
        expect(relay.stats.listening).toBe(true);
    });
});
