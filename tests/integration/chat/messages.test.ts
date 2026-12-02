import { randomUUID } from 'node:crypto';
import { mockRoute, createCustomer } from '../../helpers/customer';
import { setUserStatus } from '../../helpers/users';
import { createAdmin } from '../../helpers/unhappy';
import {
    conversationRow, endOrder, messageRows, messages, orderChat, resolve, send, supportChat,
} from '../../helpers/chat';
import { pool } from '../../helpers/db';

// Sending and listing messages, and reopening (a customer writing in a resolved chat reopens it).

beforeEach(() => {
    mockRoute(3001);
});

describe('send (POST /conversations/:id/messages)', () => {
    it('201 with the message; seq 1, 2, 3 in order; both sides read them back in order', async () => {
        const { conversationId, customer, owner } = await orderChat();

        const first = await send(customer.headers, conversationId, '  Hello, is it on the way?  ');
        expect(first.status).toBe(201);
        expect(first.body).toEqual({
            id: expect.any(String), seq: 1, kind: 'text', body: 'Hello, is it on the way?',   // trimmed
            senderRole: 'customer', mine: true, createdAt: expect.any(String),
        });
        expect((await send(owner, conversationId, 'Yes, 5 minutes')).body.seq).toBe(2);
        expect((await send(customer.headers, conversationId, 'Thanks!')).body.seq).toBe(3);

        const asOwner = await messages(owner, conversationId);
        expect(asOwner.status).toBe(200);
        expect(asOwner.body.lastSeq).toBe(3);
        expect(asOwner.body.messages.map((m: { seq: number; mine: boolean; senderRole: string }) => [m.seq, m.senderRole, m.mine]))
            .toEqual([[1, 'customer', false], [2, 'restaurant_owner', true], [3, 'customer', false]]);
    });

    it('a retry with the same clientMsgId: 200 with the stored message, no second message, no seq used', async () => {
        const { conversationId, customer } = await orderChat();
        const clientMsgId = randomUUID();
        const first = await send(customer.headers, conversationId, 'Hi', clientMsgId);
        const retry = await send(customer.headers, conversationId, 'Hi', clientMsgId);
        expect(first.status).toBe(201);
        expect(retry.status).toBe(200);
        expect(retry.body).toEqual(first.body);
        expect(await messageRows(conversationId)).toHaveLength(1);
        expect((await conversationRow(conversationId)).last_seq).toBe(1);
    });

    it('the same retry sent twice AT ONCE (a double click on a slow network): still one message', async () => {
        const { conversationId, customer } = await orderChat();
        const clientMsgId = randomUUID();
        const [a, b] = await Promise.all([
            send(customer.headers, conversationId, 'Hi', clientMsgId),
            send(customer.headers, conversationId, 'Hi', clientMsgId),
        ]);
        expect([a.status, b.status].sort()).toEqual([200, 201]);
        expect(await messageRows(conversationId)).toHaveLength(1);
    });

    it('20 messages at the same moment from both sides: seq 1..20 with no gap and no duplicate', async () => {
        const { conversationId, customer, owner } = await orderChat();
        const results = await Promise.all(
            Array.from({ length: 20 }, (_, i) => send(i % 2 ? owner : customer.headers, conversationId, `message ${i}`)),
        );
        expect(results.every((r) => r.status === 201)).toBe(true);
        const seqs = (await messageRows(conversationId)).map((m) => m.seq);
        expect(seqs).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
        expect((await conversationRow(conversationId)).last_seq).toBe(20);
    }, 20_000);

    it.each([
        ['an empty body', { clientMsgId: randomUUID(), body: '' }],
        ['only spaces', { clientMsgId: randomUUID(), body: '    ' }],
        ['2001 characters', { clientMsgId: randomUUID(), body: 'x'.repeat(2001) }],
        ['no clientMsgId', { body: 'Hi' }],
        ['a clientMsgId that is not a UUID', { clientMsgId: 'abc', body: 'Hi' }],
        ['an extra field', { clientMsgId: randomUUID(), body: 'Hi', seq: 5 }],
    ])('400 VALIDATION_ERROR for %s', async (_what, payload) => {
        const { conversationId, customer } = await orderChat();
        const { api } = await import('../../helpers/http');
        const res = await api().post(`/conversations/${conversationId}/messages`).set(customer.headers).send(payload);
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('exactly 2000 characters, emoji included, is fine (no body travels in the realtime event)', async () => {
        const { conversationId, customer } = await orderChat();
        const res = await send(customer.headers, conversationId, '🍕'.repeat(2000));
        expect(res.status).toBe(201);
    });

    it('404 for someone who is not in the chat', async () => {
        const { conversationId } = await orderChat();
        const res = await send((await createCustomer()).headers, conversationId, 'Hi');
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('CONVERSATION_NOT_FOUND');
    });

    it('403 ACCOUNT_NOT_ACTIVE for a suspended customer whose access token is still valid', async () => {
        const { conversationId, customer } = await orderChat();
        await setUserStatus(customer.user.id, 'suspended');
        const res = await send(customer.headers, conversationId, 'Hi');
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('ACCOUNT_NOT_ACTIVE');
    });
});

describe('read-only and reopen (C4, C5)', () => {
    it('an order chat 24 h after the order ended: 409 CONVERSATION_CLOSED, even before the sweeper ran', async () => {
        const { conversationId, customer, owner, orderId } = await orderChat();
        await send(customer.headers, conversationId, 'Hi');
        await endOrder(orderId, customer, 25 * 3600);
        for (const headers of [customer.headers, owner]) {
            const res = await send(headers, conversationId, 'Still there?');
            expect(res.status).toBe(409);
            expect(res.body.error.code).toBe('CONVERSATION_CLOSED');
        }
        expect((await messages(customer.headers, conversationId)).status).toBe(200);   // still readable
    });

    it('a retry of a message stored before the chat closed still answers 200 (not 409)', async () => {
        const { conversationId, customer, orderId } = await orderChat();
        const clientMsgId = randomUUID();
        await send(customer.headers, conversationId, 'Hi', clientMsgId);
        await endOrder(orderId, customer, 25 * 3600);
        expect((await send(customer.headers, conversationId, 'Hi', clientMsgId)).status).toBe(200);
    });

    it('a closed support chat: 409 CONVERSATION_CLOSED', async () => {
        const { conversationId, customer } = await supportChat();
        await pool.query(`UPDATE conversations SET status = 'closed', closed_at = now() WHERE id = $1`, [conversationId]);
        expect((await send(customer.headers, conversationId, 'Hi')).body.error.code).toBe('CONVERSATION_CLOSED');
    });

    it('the customer writing in a resolved chat reopens it (resolved_at and resolved_by cleared)', async () => {
        const { conversationId, customer } = await supportChat();
        const admin = await createAdmin();
        await send(customer.headers, conversationId, 'Help');
        expect((await resolve(admin.headers, conversationId, 1)).status).toBe(200);

        expect((await send(customer.headers, conversationId, 'One more thing')).status).toBe(201);
        expect(await conversationRow(conversationId)).toMatchObject({ status: 'open', resolved_at: null, resolved_by: null });
    });

    it('staff writing in a resolved chat does not reopen it', async () => {
        const { conversationId, customer } = await supportChat();
        const admin = await createAdmin();
        await send(customer.headers, conversationId, 'Help');
        await resolve(admin.headers, conversationId, 1);
        expect((await send(admin.headers, conversationId, 'Anything else?')).status).toBe(201);
        expect((await conversationRow(conversationId)).status).toBe('resolved');
    });
});

describe('list (GET /conversations/:id/messages?afterSeq=)', () => {
    it('afterSeq and limit page through the messages; lastSeq says how far it goes', async () => {
        const { conversationId, customer } = await orderChat();
        for (let i = 1; i <= 5; i++) await send(customer.headers, conversationId, `m${i}`);

        const page = await messages(customer.headers, conversationId, '?afterSeq=2&limit=2');
        expect(page.body.lastSeq).toBe(5);
        expect(page.body.messages.map((m: { body: string }) => m.body)).toEqual(['m3', 'm4']);
        expect((await messages(customer.headers, conversationId, '?afterSeq=5')).body.messages).toEqual([]);
    });

    it('400 for a negative afterSeq or a limit over 100; 404 for an outsider', async () => {
        const { conversationId, customer } = await orderChat();
        expect((await messages(customer.headers, conversationId, '?afterSeq=-1')).status).toBe(400);
        expect((await messages(customer.headers, conversationId, '?limit=101')).status).toBe(400);
        expect((await messages((await createCustomer()).headers, conversationId)).status).toBe(404);
    });
});

describe('rate limit (30 messages per minute per user)', () => {
    const previous = process.env.RATE_LIMIT_DISABLED;
    beforeAll(() => { process.env.RATE_LIMIT_DISABLED = 'false'; });
    afterAll(() => { process.env.RATE_LIMIT_DISABLED = previous; });

    it('the 31st message within a minute: 429 RATE_LIMITED and not stored; another user is not affected', async () => {
        const { conversationId, customer, owner } = await orderChat();
        for (let i = 1; i <= 30; i++) {
            expect((await send(customer.headers, conversationId, `m${i}`)).status).toBe(201);
        }
        const limited = await send(customer.headers, conversationId, 'm31');
        expect(limited.status).toBe(429);
        expect(limited.body.error.code).toBe('RATE_LIMITED');
        expect(await messageRows(conversationId)).toHaveLength(30);

        expect((await send(owner, conversationId, 'Please slow down')).status).toBe(201);   // counted per user
    }, 30_000);
});
