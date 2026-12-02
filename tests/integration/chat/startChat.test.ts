import { mockRoute, createCustomer, createShop } from '../../helpers/customer';
import { pendingOrderAt, placedOrder } from '../../helpers/restaurantOrders';
import { createCourier } from '../../helpers/dispatch';
import { createAdmin } from '../../helpers/unhappy';
import { bearer } from '../../helpers/catalog';
import { createUser } from '../../helpers/users';
import { endOrder, getChat, inbox, orderChat, send, startOrderChat, startSupportChat, supportChat } from '../../helpers/chat';

// Starting an order chat (customer ↔ restaurant) and a support chat (customer ↔ admins), and who may see them.

beforeEach(() => {
    mockRoute(3001);
});

describe('order chat (POST /orders/:id/conversation)', () => {
    it('201 the first time, with the conversation view; 200 with the same one after that', async () => {
        const { orderId, customer, shop } = await placedOrder();

        const first = await startOrderChat(customer.headers, orderId);
        expect(first.status).toBe(201);
        expect(first.body).toEqual({
            id: expect.any(String), type: 'order', status: 'open', orderId, orderCode: expect.stringMatching(/^BF-/),
            restaurant: { id: shop.restaurantId, name: 'Pizza Test' },
            lastSeq: 0, lastMessageAt: null, lastReadSeq: 0, unreadCount: 0, writable: true, createdAt: expect.any(String),
        });

        const again = await startOrderChat(customer.headers, orderId);
        expect(again.status).toBe(200);
        expect(again.body.id).toBe(first.body.id);
    });

    it('two starts at the same moment (two tabs): one conversation', async () => {
        const { orderId, customer } = await placedOrder();
        const [a, b] = await Promise.all([startOrderChat(customer.headers, orderId), startOrderChat(customer.headers, orderId)]);
        expect([a.status, b.status].sort()).toEqual([200, 201]);
        expect(a.body.id).toBe(b.body.id);
    });

    it('409 CHAT_NOT_AVAILABLE while unpaid (pending_payment): the restaurant has not seen the order', async () => {
        const shop = await createShop();
        const { orderId, customer } = await pendingOrderAt(shop);
        const res = await startOrderChat(customer.headers, orderId);
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('CHAT_NOT_AVAILABLE');
    });

    it('allowed until 24 h after the order ended, 409 CHAT_NOT_AVAILABLE after', async () => {
        const recent = await placedOrder();
        await endOrder(recent.orderId, recent.customer, 23 * 3600);
        expect((await startOrderChat(recent.customer.headers, recent.orderId)).status).toBe(201);

        const old = await placedOrder();
        await endOrder(old.orderId, old.customer, 25 * 3600);
        const res = await startOrderChat(old.customer.headers, old.orderId);
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('CHAT_NOT_AVAILABLE');
    });

    it('an existing chat is still returned after the window (to read the history), as not writable', async () => {
        const { orderId, customer, conversationId } = await orderChat();
        await endOrder(orderId, customer, 25 * 3600);
        const res = await startOrderChat(customer.headers, orderId);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ id: conversationId, writable: false });
    });

    it("404 ORDER_NOT_FOUND for another customer's order, 401 without a token, 403 for an owner or courier", async () => {
        const { orderId, owner } = await placedOrder();
        const other = await createCustomer();
        expect((await startOrderChat(other.headers, orderId)).status).toBe(404);
        expect((await startOrderChat(undefined, orderId)).status).toBe(401);
        expect((await startOrderChat(owner, orderId)).status).toBe(403);
        expect((await startOrderChat((await createCourier()).headers, orderId)).status).toBe(403);
    });
});

describe('support chat (POST /support/conversations)', () => {
    it('201 a new one, then 200 with the same live one', async () => {
        const customer = await createCustomer();
        const first = await startSupportChat(customer.headers);
        expect(first.status).toBe(201);
        expect(first.body).toMatchObject({ type: 'support', status: 'open', orderId: null, restaurant: null, writable: true });
        const again = await startSupportChat(customer.headers);
        expect(again.status).toBe(200);
        expect(again.body.id).toBe(first.body.id);
    });

    it('two starts at once: one live support chat (the unique partial index)', async () => {
        const customer = await createCustomer();
        const [a, b] = await Promise.all([startSupportChat(customer.headers), startSupportChat(customer.headers)]);
        expect(a.body.id).toBe(b.body.id);
    });

    it('only customers: 403 for an owner and an admin', async () => {
        const shop = await createShop();
        const admin = await createAdmin();
        expect((await startSupportChat(shop.headers)).status).toBe(403);
        expect((await startSupportChat(admin.headers)).status).toBe(403);
    });
});

describe('who sees what (GET /conversations/:id and the inbox)', () => {
    it('order chat: the customer and the owner see it; another customer, another owner and an admin get 404', async () => {
        const { conversationId, customer, owner } = await orderChat();
        const otherShop = await createShop();
        const admin = await createAdmin();

        expect((await getChat(customer.headers, conversationId)).status).toBe(200);
        expect((await getChat(owner, conversationId)).status).toBe(200);
        for (const headers of [(await createCustomer()).headers, otherShop.headers, admin.headers]) {
            const res = await getChat(headers, conversationId);
            expect(res.status).toBe(404);
            expect(res.body.error.code).toBe('CONVERSATION_NOT_FOUND');
        }
    });

    it('support chat: the customer and every admin see it; an owner gets 404', async () => {
        const { conversationId, customer } = await supportChat();
        const [admin1, admin2] = [await createAdmin(), await createAdmin()];
        const shop = await createShop();
        expect((await getChat(customer.headers, conversationId)).status).toBe(200);
        expect((await getChat(admin1.headers, conversationId)).status).toBe(200);
        expect((await getChat(admin2.headers, conversationId)).status).toBe(200);
        expect((await getChat(shop.headers, conversationId)).status).toBe(404);
    });

    it('a courier: 403 on every chat route', async () => {
        const { conversationId } = await orderChat();
        const courier = await createCourier();
        expect((await getChat(courier.headers, conversationId)).status).toBe(403);
        expect((await inbox(courier.headers)).status).toBe(403);
    });

    it('an admin without a live session (a signed token, no login): 401 SESSION_ENDED', async () => {
        const admin = await createUser({ role: 'admin' });
        const res = await inbox(bearer(admin));
        expect(res.status).toBe(401);
        expect(res.body.error.code).toBe('SESSION_ENDED');
    });

    it('the inbox: the customer sees both kinds; staff only threads with messages; newest activity first', async () => {
        const order = await orderChat();
        const support = await supportChat(order.customer);
        const admin = await createAdmin();

        // nothing written yet: the customer sees both, the owner and the admin nothing
        expect((await inbox(order.customer.headers)).body.map((c: { id: string }) => c.id).sort())
            .toEqual([order.conversationId, support.conversationId].sort());
        expect((await inbox(order.owner)).body).toEqual([]);
        expect((await inbox(admin.headers)).body).toEqual([]);

        await send(order.customer.headers, order.conversationId, 'Where is my pizza?');
        await send(order.customer.headers, support.conversationId, 'I need help');

        expect((await inbox(order.owner)).body.map((c: { id: string }) => c.id)).toEqual([order.conversationId]);
        expect((await inbox(admin.headers)).body.map((c: { id: string }) => c.id)).toEqual([support.conversationId]);
        // the support message is the newest: first
        expect((await inbox(order.customer.headers)).body.map((c: { id: string }) => c.id))
            .toEqual([support.conversationId, order.conversationId]);
    });

    it('400 for a non-numeric id and a bad limit', async () => {
        const customer = await createCustomer();
        expect((await getChat(customer.headers, 'abc')).status).toBe(400);
        expect((await inbox(customer.headers, '?limit=0')).status).toBe(400);
    });
});
