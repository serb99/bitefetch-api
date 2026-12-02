import { api } from '../../helpers/http';
import { mockRoute, createCustomer } from '../../helpers/customer';
import { createAdmin } from '../../helpers/unhappy';
import { placedOrder } from '../../helpers/restaurantOrders';
import { orderChat, send } from '../../helpers/chat';
import { adminGet, auditRows } from '../../helpers/admin';

// Chat: GET /admin/orders/:id/chat — an admin reads an order chat (customer ↔ restaurant), read-only,
// and every read is audited.

beforeEach(() => {
    mockRoute(3001);
});

describe('GET /admin/orders/:id/chat', () => {
    it('shows the messages in seq order with the sender role only (no ids), and writes one audit row', async () => {
        const admin = await createAdmin();
        const chat = await orderChat();
        expect((await send(chat.customer.headers, chat.conversationId, 'Is the pizza spicy?')).status).toBe(201);
        expect((await send(chat.owner, chat.conversationId, 'A little bit')).status).toBe(201);

        const res = await adminGet(admin, `/orders/${chat.orderId}/chat`);

        expect(res.status).toBe(200);
        expect(res.body.conversation).toMatchObject({ id: chat.conversationId, status: 'open', lastSeq: 2 });
        expect(res.body.truncated).toBe(false);
        expect(res.body.messages.map((m: { seq: number; senderRole: string; body: string }) => [m.seq, m.senderRole, m.body])).toEqual([
            [1, 'customer', 'Is the pizza spicy?'],
            [2, 'restaurant_owner', 'A little bit'],
        ]);
        expect(Object.keys(res.body.messages[0]).sort()).toEqual(['body', 'createdAt', 'kind', 'senderRole', 'seq']);

        const audit = await auditRows('order_chat.read');
        expect(audit).toEqual([{
            admin_id: admin.id, action: 'order_chat.read', target_type: 'order', target_id: chat.orderId,
            details: { conversationId: chat.conversationId, messagesShown: 2 },
        }]);
        // Reading again is another audit row
        await adminGet(admin, `/orders/${chat.orderId}/chat`);
        expect(await auditRows('order_chat.read')).toHaveLength(2);
    });

    it('an order without a chat: conversation null, no messages, still audited', async () => {
        const admin = await createAdmin();
        const placed = await placedOrder();
        const res = await adminGet(admin, `/orders/${placed.orderId}/chat`);
        expect(res.body).toEqual({ conversation: null, messages: [], truncated: false });
        expect((await auditRows('order_chat.read'))[0].details).toEqual({ conversationId: null, messagesShown: 0 });
    });

    it('404 for an unknown order and no audit row; 400 for a bad id', async () => {
        const admin = await createAdmin();
        expect((await adminGet(admin, '/orders/999999/chat')).status).toBe(404);
        expect((await adminGet(admin, '/orders/abc/chat')).status).toBe(400);
        expect(await auditRows('order_chat.read')).toEqual([]);
    });

    it('read-only: the admin cannot open or write in the order chat through /conversations (404); others get 403/401', async () => {
        const admin = await createAdmin();
        const chat = await orderChat();
        expect((await api().get(`/conversations/${chat.conversationId}`).set(admin.headers)).status).toBe(404);
        expect((await send(admin.headers, chat.conversationId, 'Hello from support')).status).toBe(404);

        const customer = await createCustomer();
        expect((await adminGet(customer.headers, `/orders/${chat.orderId}/chat`)).status).toBe(403);
        expect((await adminGet(chat.owner, `/orders/${chat.orderId}/chat`)).status).toBe(403);
        expect((await adminGet(undefined, `/orders/${chat.orderId}/chat`)).status).toBe(401);
    });
});
