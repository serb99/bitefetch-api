import { mockRoute, createShop } from '../../helpers/customer';
import { createAdmin } from '../../helpers/unhappy';
import { getChat, inbox, markRead, messages, orderChat, resolve, send, supportChat } from '../../helpers/chat';
import { startEventRelay, type EventRelay } from '../../../src/realtime/eventRelay';
import {
    accessToken, connect, disconnectAll, listenDb, ofKind, record, sleep, startRealtimeServer, waitFor,
    type DbListener, type RealtimeServer,
} from '../../helpers/realtime';

// Chat over the path: trigger → relay → Redis → socket server → clients.
// The chat goal: two sockets exchange messages with correct ordering and unread counts after reconnect.
// Like the realtime tests: needs Redis, and the dev worker must not run at the same time.

const GRACE_MS = 200;

let server: RealtimeServer;
let relay: EventRelay;
let db: DbListener;

beforeAll(async () => {
    server = await startRealtimeServer();
    relay = await startEventRelay();
    db = await listenDb();
});

afterAll(async () => {
    disconnectAll();
    await db.close();
    await relay.stop();
    await server.close();
});

beforeEach(() => {
    mockRoute(3001);
});

afterEach(() => {
    disconnectAll();
});

describe('triggers', () => {
    it('a message: one notification with the participants and the seq, never the body', async () => {
        const { conversationId, customer, shop } = await orderChat();
        const from = db.received.length;
        await send(customer.headers, conversationId, 'secret text');
        await db.fence();
        const events = ofKind(db.received.slice(from), 'message');
        expect(events).toEqual([{
            kind: 'message', conversationId, type: 'order', customerId: customer.user.id, restaurantId: shop.restaurantId,
            seq: 1, senderRole: 'customer',
        }]);
        expect(JSON.stringify(events)).not.toContain('secret text');
    });

    it('a status change is announced; a message that keeps the status adds no conversation event', async () => {
        const { conversationId, customer, owner } = await orderChat();
        const from = db.received.length;
        await send(customer.headers, conversationId, 'one');
        await resolve(owner, conversationId, 1);
        await db.fence();
        expect(ofKind(db.received.slice(from), 'conversation')).toEqual([expect.objectContaining({ conversationId, status: 'resolved' })]);
    });
});

describe('the DoD: two sockets, ordering, unread after a reconnect', () => {
    it('customer ↔ owner: events in order, the history in order, the unread count right after a reconnect', async () => {
        const { conversationId, customer, owner, ownerUser } = await orderChat();
        const customerSocket = await connect(server.url, accessToken(customer.user));
        let ownerSocket = await connect(server.url, accessToken(ownerUser));
        const toCustomer = record(customerSocket, 'chat.message');
        let toOwner = record(ownerSocket, 'chat.message');

        // 1. the customer writes three messages; the owner's socket hears seq 1, 2, 3 in that order
        for (const body of ['Hi', 'The cola is missing', 'Order BF-?']) {
            expect((await send(customer.headers, conversationId, body)).status).toBe(201);
        }
        await waitFor(toOwner, (e) => e.seq === 3, 'chat.message seq 3 for the owner');
        expect(toOwner.filter((e) => e.conversationId === conversationId).map((e) => e.seq)).toEqual([1, 2, 3]);

        // 2. the owner fetches the history (afterSeq 0) and reads up to 3
        const history = await messages(owner, conversationId, '?afterSeq=0');
        expect(history.body.messages.map((m: { body: string }) => m.body)).toEqual(['Hi', 'The cola is missing', 'Order BF-?']);
        await markRead(owner, conversationId, 3);

        // 3. the owner goes offline; the customer writes two more
        ownerSocket.disconnect();
        await send(customer.headers, conversationId, 'Hello?');
        await send(customer.headers, conversationId, 'Anyone?');

        // 4. the owner reconnects: the inbox says 2 unread, afterSeq 3 brings exactly seq 4 and 5
        ownerSocket = await connect(server.url, accessToken(ownerUser));
        toOwner = record(ownerSocket, 'chat.message');
        expect((await inbox(owner)).body).toEqual([expect.objectContaining({ id: conversationId, lastSeq: 5, lastReadSeq: 3, unreadCount: 2 })]);
        const missed = await messages(owner, conversationId, '?afterSeq=3');
        expect(missed.body.messages.map((m: { seq: number; body: string }) => [m.seq, m.body])).toEqual([[4, 'Hello?'], [5, 'Anyone?']]);

        // 5. the owner answers on the new socket's side; the customer hears seq 6
        expect((await send(owner, conversationId, 'Sorry! A cola is on its way')).body.seq).toBe(6);
        await waitFor(toCustomer, (e) => e.seq === 6, 'chat.message seq 6 for the customer');
        expect(toCustomer.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);   // own messages arrive too (other tabs)

        // and the customer's unread count: the owner's one reply
        expect((await getChat(customer.headers, conversationId)).body.unreadCount).toBe(1);
    });
});

describe('who hears chat events', () => {
    it('support: every admin socket gets chat.message; an owner does not', async () => {
        const { conversationId, customer } = await supportChat();
        const [a1, a2] = [await createAdmin(), await createAdmin()];
        const shop = await createShop();
        const admin1 = record(await connect(server.url, accessToken(a1.user)), 'chat.message');
        const admin2 = record(await connect(server.url, accessToken(a2.user)), 'chat.message');
        const ownerEvents = record(await connect(server.url, accessToken(shop.owner)), 'chat.message');

        await send(customer.headers, conversationId, 'Help');
        await waitFor(admin1, (e) => e.conversationId === conversationId);
        await waitFor(admin2, (e) => e.conversationId === conversationId);
        await sleep(GRACE_MS);
        expect(ownerEvents).toEqual([]);
    });

    it('order chat: another restaurant hears nothing', async () => {
        const { conversationId, customer, ownerUser } = await orderChat();
        const other = await createShop();
        const mine = record(await connect(server.url, accessToken(ownerUser)), 'chat.message');
        const theirs = record(await connect(server.url, accessToken(other.owner)), 'chat.message');

        await send(customer.headers, conversationId, 'Hi');
        await waitFor(mine, (e) => e.conversationId === conversationId);
        await sleep(GRACE_MS);
        expect(theirs).toEqual([]);
    });

    it('resolve: the customer gets chat.updated (resolved) and chat.message for the system line', async () => {
        const { conversationId, customer, owner } = await orderChat();
        const socket = await connect(server.url, accessToken(customer.user));
        const updates = record(socket, 'chat.updated');
        const lines = record(socket, 'chat.message');
        await send(customer.headers, conversationId, 'Thanks, all good');

        await resolve(owner, conversationId, 1);
        expect(await waitFor(updates, (e) => e.conversationId === conversationId)).toEqual({ conversationId, status: 'resolved' });
        await waitFor(lines, (e) => e.seq === 2);
    });
});
