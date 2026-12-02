import { mockRoute, createCustomer } from '../../helpers/customer';
import { createAdmin } from '../../helpers/unhappy';
import { conversationRow, getChat, inbox, markRead, messageRows, messages, orderChat, resolve, send, supportChat } from '../../helpers/chat';

// Read positions (GREATEST, unread counts) and resolve (seenSeq).

beforeEach(() => {
    mockRoute(3001);
});

describe('read positions and unread counts', () => {
    it("own messages are never unread; the other side's are until read", async () => {
        const { conversationId, customer, owner } = await orderChat();
        await send(customer.headers, conversationId, 'one');
        await send(customer.headers, conversationId, 'two');

        expect((await getChat(customer.headers, conversationId)).body).toMatchObject({ lastSeq: 2, lastReadSeq: 2, unreadCount: 0 });
        expect((await getChat(owner, conversationId)).body).toMatchObject({ lastSeq: 2, lastReadSeq: 0, unreadCount: 2 });

        expect((await markRead(owner, conversationId, 1)).body).toEqual({ lastReadSeq: 1, unreadCount: 1 });
        expect((await markRead(owner, conversationId, 2)).body).toEqual({ lastReadSeq: 2, unreadCount: 0 });
    });

    it('a late, older read ("up to 1" after "up to 2") never moves back (GREATEST)', async () => {
        const { conversationId, customer, owner } = await orderChat();
        await send(customer.headers, conversationId, 'one');
        await send(customer.headers, conversationId, 'two');
        await markRead(owner, conversationId, 2);
        expect((await markRead(owner, conversationId, 1)).body).toEqual({ lastReadSeq: 2, unreadCount: 0 });
    });

    it('reads arriving out of order at the same time end at the highest', async () => {
        const { conversationId, customer, owner } = await orderChat();
        for (let i = 0; i < 5; i++) await send(customer.headers, conversationId, `m${i}`);
        await Promise.all([5, 1, 3, 2, 4].map((seq) => markRead(owner, conversationId, seq)));
        expect((await getChat(owner, conversationId)).body.lastReadSeq).toBe(5);
    });

    it('a seq beyond the last message is clamped to it (never "read" a message that does not exist yet)', async () => {
        const { conversationId, customer, owner } = await orderChat();
        await send(customer.headers, conversationId, 'one');
        expect((await markRead(owner, conversationId, 99)).body).toEqual({ lastReadSeq: 1, unreadCount: 0 });
        await send(customer.headers, conversationId, 'two');
        expect((await getChat(owner, conversationId)).body.unreadCount).toBe(1);
    });

    it('support: every admin has their own read position', async () => {
        const { conversationId, customer } = await supportChat();
        const [a, b] = [await createAdmin(), await createAdmin()];
        await send(customer.headers, conversationId, 'Help');
        await markRead(a.headers, conversationId, 1);
        expect((await getChat(a.headers, conversationId)).body.unreadCount).toBe(0);
        expect((await getChat(b.headers, conversationId)).body.unreadCount).toBe(1);
    });

    it('the inbox carries the unread count of each thread', async () => {
        const { conversationId, customer, owner } = await orderChat();
        await send(customer.headers, conversationId, 'one');
        await send(customer.headers, conversationId, 'two');
        expect((await inbox(owner)).body).toEqual([expect.objectContaining({ id: conversationId, unreadCount: 2 })]);
    });

    it('400 for a negative or missing seq, 404 for an outsider', async () => {
        const { conversationId, owner } = await orderChat();
        expect((await markRead(owner, conversationId, -1)).status).toBe(400);
        expect((await markRead((await createCustomer()).headers, conversationId, 1)).status).toBe(404);
    });
});

describe('resolve (C3)', () => {
    it('the owner resolves with the seq they saw: resolved, a "Marked as resolved" line, read for the owner', async () => {
        const { conversationId, customer, owner, ownerUser } = await orderChat();
        await send(customer.headers, conversationId, 'Wrong drink');
        await send(owner, conversationId, 'Sorry, refunded');

        const res = await resolve(owner, conversationId, 2);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ id: conversationId, status: 'resolved', lastSeq: 3, unreadCount: 0 });

        const row = await conversationRow(conversationId);
        expect(row).toMatchObject({ status: 'resolved', resolved_by: ownerUser.id });
        expect(row.resolved_at).not.toBeNull();
        expect((await messageRows(conversationId))[2]).toMatchObject({
            seq: 3, kind: 'system', body: 'Marked as resolved', sender_id: null, sender_role: null, client_msg_id: null,
        });
        // the customer sees the line, with no sender; unread: the owner's reply (2) and the line (3)
        const asCustomer = await messages(customer.headers, conversationId, '?afterSeq=2');
        expect(asCustomer.body.messages).toEqual([expect.objectContaining({ seq: 3, kind: 'system', senderRole: null, mine: false })]);
        expect((await getChat(customer.headers, conversationId)).body.unreadCount).toBe(2);
    });

    it('409 NEW_MESSAGES when a message arrived after the one they saw (details.lastSeq); nothing changes', async () => {
        const { conversationId, customer, owner } = await orderChat();
        await send(customer.headers, conversationId, 'one');
        await send(customer.headers, conversationId, 'actually, one more thing');

        const res = await resolve(owner, conversationId, 1);
        expect(res.status).toBe(409);
        expect(res.body.error).toMatchObject({ code: 'NEW_MESSAGES', details: { lastSeq: 2 } });
        expect((await conversationRow(conversationId)).status).toBe('open');
        expect(await messageRows(conversationId)).toHaveLength(2);
    });

    it('resolve vs a customer message at the same moment: either resolved first and reopened, or 409; never resolved over an unseen message', async () => {
        for (let run = 0; run < 5; run++) {
            const { conversationId, customer, owner } = await orderChat();
            await send(customer.headers, conversationId, 'one');
            const [resolved] = await Promise.all([
                resolve(owner, conversationId, 1),
                send(customer.headers, conversationId, 'two'),
            ]);
            const row = await conversationRow(conversationId);
            if (resolved.status === 200) {
                expect(row.status).toBe('open');   // resolved first, then the customer's message reopened it
            } else {
                expect(resolved.body.error.code).toBe('NEW_MESSAGES');
                expect(row.status).toBe('open');
            }
        }
    }, 20_000);

    it('a second resolve (a double click): 200 with the resolved chat, no second line', async () => {
        const { conversationId, customer, owner } = await orderChat();
        await send(customer.headers, conversationId, 'one');
        await resolve(owner, conversationId, 1);
        const again = await resolve(owner, conversationId, 1);
        expect(again.status).toBe(200);
        expect(again.body.status).toBe('resolved');
        expect(await messageRows(conversationId)).toHaveLength(2);
    });

    it('an admin resolves a support chat', async () => {
        const { conversationId, customer } = await supportChat();
        const admin = await createAdmin();
        await send(customer.headers, conversationId, 'Help');
        expect((await resolve(admin.headers, conversationId, 1)).body.status).toBe('resolved');
    });

    it('403 FORBIDDEN for the customer; 404 for staff outside the chat; 400 without seenSeq', async () => {
        const { conversationId, customer } = await orderChat();
        await send(customer.headers, conversationId, 'one');
        expect((await resolve(customer.headers, conversationId, 1)).status).toBe(403);
        const admin = await createAdmin();
        expect((await resolve(admin.headers, conversationId, 1)).status).toBe(404);   // admins cannot resolve order chats
        const { api } = await import('../../helpers/http');
        expect((await api().post(`/conversations/${conversationId}/resolve`).set(customer.headers).send({})).status).toBe(400);
    });
});
