import { mockRoute, createCustomer } from '../../helpers/customer';
import { createUser, setUserStatus } from '../../helpers/users';
import { createOwnerWithRestaurant } from '../../helpers/catalog';
import { placedOrder } from '../../helpers/restaurantOrders';
import { createCourier } from '../../helpers/dispatch';
import {
    startRealtimeServer, accessToken, connect, refusalCode, disconnectAll, watch, roomsOf, newSocket, sleep,
    type RealtimeServer,
} from '../../helpers/realtime';

// Src/realtime/socketServer.ts: the handshake (checkToken, loadAccount), the automatic rooms,
// the disconnect at token expiry, and order.watch / order.unwatch. Real HTTP server, real clients, real Redis.

let server: RealtimeServer;

beforeAll(async () => {
    server = await startRealtimeServer();
});

afterAll(async () => {
    disconnectAll();
    await server.close();
});

beforeEach(() => {
    mockRoute(3001);
});

afterEach(() => {
    disconnectAll();
});

describe('handshake', () => {
    it('refuses a connection with no token: UNAUTHENTICATED (message and data.code)', async () => {
        expect(await refusalCode(server.url)).toEqual({ message: 'UNAUTHENTICATED', code: 'UNAUTHENTICATED' });
    });

    it.each([
        ['an empty string', ''],
        ['garbage', 'not-a-jwt'],
    ])('refuses %s as token: UNAUTHENTICATED', async (_what, token) => {
        expect((await refusalCode(server.url, token)).code).toBe('UNAUTHENTICATED');
    });

    it('refuses a token signed with another secret: UNAUTHENTICATED', async () => {
        const user = await createUser();
        const token = accessToken(user, { secret: 'not-our-secret-not-our-secret-123' });
        expect((await refusalCode(server.url, token)).code).toBe('UNAUTHENTICATED');
    });

    it('refuses an expired token: ACCESS_TOKEN_EXPIRED (the web app refreshes and reconnects)', async () => {
        const user = await createUser();
        expect((await refusalCode(server.url, accessToken(user, { ttlS: -10 }))).code).toBe('ACCESS_TOKEN_EXPIRED');
    });

    it.each(['suspended', 'deleted'] as const)('refuses a valid token of a %s account: ACCOUNT_NOT_ACTIVE', async (status) => {
        const user = await createUser();
        await setUserStatus(user.id, status);
        expect((await refusalCode(server.url, accessToken(user))).code).toBe('ACCOUNT_NOT_ACTIVE');
    });

    it('refuses a valid token whose user no longer exists: ACCOUNT_NOT_ACTIVE', async () => {
        const token = accessToken({ id: '999999', role: 'customer' });
        expect((await refusalCode(server.url, token)).code).toBe('ACCOUNT_NOT_ACTIVE');
    });

    it('accepts a valid token of an active account', async () => {
        const user = await createUser();
        const socket = await connect(server.url, accessToken(user));
        expect(socket.connected).toBe(true);
    });
});

describe('automatic rooms', () => {
    it('a customer: only user:{id}', async () => {
        const { user } = await createCustomer();
        const socket = await connect(server.url, accessToken(user));
        expect(await roomsOf(server, socket)).toEqual([`user:${user.id}`]);
    });

    it('an owner: user:{id} and restaurant:{id}', async () => {
        const shop = await createOwnerWithRestaurant();
        const socket = await connect(server.url, accessToken(shop.owner));
        expect(await roomsOf(server, socket)).toEqual([`restaurant:${shop.restaurantId}`, `user:${shop.owner.id}`]);
    });

    it('an admin: user:{id} and admins', async () => {
        const admin = await createUser({ role: 'admin' });
        const socket = await connect(server.url, accessToken(admin));
        expect(await roomsOf(server, socket)).toEqual(['admins', `user:${admin.id}`]);
    });

    it('a courier: only user:{id} (no restaurant, no admins, no order)', async () => {
        const courier = await createCourier();
        const socket = await connect(server.url, accessToken(courier.user));
        expect(await roomsOf(server, socket)).toEqual([`user:${courier.id}`]);
    });

    it('two tabs of one user: both sockets are in the user room', async () => {
        const { user } = await createCustomer();
        const a = await connect(server.url, accessToken(user));
        const b = await connect(server.url, accessToken(user));
        const inRoom = (await server.io.local.in(`user:${user.id}`).fetchSockets()).map((s) => s.id).sort();
        expect(inRoom).toEqual([a.id, b.id].sort());
    });

    it('a disconnected socket leaves every room', async () => {
        const { user } = await createCustomer();
        const socket = await connect(server.url, accessToken(user));
        socket.disconnect();
        await sleep(100);
        expect(await server.io.local.in(`user:${user.id}`).fetchSockets()).toHaveLength(0);
    });
});

describe('token expiry', () => {
    it('the server disconnects the socket when its token expires ("io server disconnect")', async () => {
        const user = await createUser();
        const socket = await connect(server.url, accessToken(user, { ttlS: 2 }));
        const reason = await new Promise<string>((resolve) => socket.once('disconnect', resolve));
        expect(reason).toBe('io server disconnect');
    }, 10_000);
});

describe('order.watch / order.unwatch', () => {
    it('the customer of the order: ok, and the socket is in order:{id}', async () => {
        const { orderId, customer } = await placedOrder();
        const socket = await connect(server.url, accessToken(customer.user));
        expect(await watch(socket, { orderId })).toEqual({ ok: true });
        expect(await roomsOf(server, socket)).toContain(`order:${orderId}`);
    });

    it("another customer's order: ORDER_NOT_FOUND (like GET /orders/:id), no room", async () => {
        const { orderId } = await placedOrder();
        const other = await createCustomer();
        const socket = await connect(server.url, accessToken(other.user));
        expect(await watch(socket, { orderId })).toEqual({ ok: false, code: 'ORDER_NOT_FOUND' });
        expect(await roomsOf(server, socket)).not.toContain(`order:${orderId}`);
    });

    it('an order that does not exist: ORDER_NOT_FOUND', async () => {
        const { user } = await createCustomer();
        const socket = await connect(server.url, accessToken(user));
        expect(await watch(socket, { orderId: '987654321' })).toEqual({ ok: false, code: 'ORDER_NOT_FOUND' });
    });

    it('the owner and a courier: ORDER_NOT_FOUND even for an order of their restaurant (they have their own rooms)', async () => {
        const { orderId, shop } = await placedOrder();
        const courier = await createCourier();
        for (const user of [shop.owner, courier.user]) {
            const socket = await connect(server.url, accessToken(user));
            expect(await watch(socket, { orderId })).toEqual({ ok: false, code: 'ORDER_NOT_FOUND' });
        }
    });

    it('an admin: ok for any order', async () => {
        const { orderId } = await placedOrder();
        const admin = await createUser({ role: 'admin' });
        const socket = await connect(server.url, accessToken(admin));
        expect(await watch(socket, { orderId })).toEqual({ ok: true });
    });

    it.each([
        ['letters', { orderId: 'abc' }],
        ['an empty id', { orderId: '' }],
        ['a number instead of a string', { orderId: 42 }],
        ['a room-name trick', { orderId: '1,user:2' }],
        ['no orderId', {}],
        ['null', null],
    ])('a bad payload (%s): VALIDATION_ERROR, and the socket stays connected', async (_what, payload) => {
        const { user } = await createCustomer();
        const socket = await connect(server.url, accessToken(user));
        expect(await watch(socket, payload)).toEqual({ ok: false, code: 'VALIDATION_ERROR' });
        expect(socket.connected).toBe(true);
    });

    it('watching twice: in the room once', async () => {
        const { orderId, customer } = await placedOrder();
        const socket = await connect(server.url, accessToken(customer.user));
        await watch(socket, { orderId });
        await watch(socket, { orderId });
        expect(await server.io.local.in(`order:${orderId}`).fetchSockets()).toHaveLength(1);
    });

    it('order.watch without an ack callback does not break the connection (the next watch still answers)', async () => {
        const { orderId, customer } = await placedOrder();
        const socket = await connect(server.url, accessToken(customer.user));
        (socket as unknown as { emit: (...a: unknown[]) => void }).emit('order.watch', { orderId });
        await sleep(100);
        expect(socket.connected).toBe(true);
        expect(await watch(socket, { orderId })).toEqual({ ok: true });
    });

    it('order.unwatch leaves the room; a bad unwatch payload is ignored', async () => {
        const { orderId, customer } = await placedOrder();
        const socket = await connect(server.url, accessToken(customer.user));
        await watch(socket, { orderId });

        (socket as unknown as { emit: (...a: unknown[]) => void }).emit('order.unwatch', { orderId: 'abc' });
        socket.emit('order.unwatch', { orderId });
        await sleep(100);

        expect(socket.connected).toBe(true);
        expect(await roomsOf(server, socket)).toEqual([`user:${customer.user.id}`]);
    });

    it('a new connection starts without the order room (why the web app watches again on every connect)', async () => {
        const { orderId, customer } = await placedOrder();
        const first = await connect(server.url, accessToken(customer.user));
        await watch(first, { orderId });
        first.disconnect();

        const second = await connect(server.url, accessToken(customer.user));
        expect(await roomsOf(server, second)).toEqual([`user:${customer.user.id}`]);
    });
});

// Keep the helper import used (newSocket is for manual connects in other files)
void newSocket;
