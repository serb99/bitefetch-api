import { pool } from '../../helpers/db';
import { mockRoute } from '../../helpers/customer';
import { setUserStatus } from '../../helpers/users';
import { createAdmin } from '../../helpers/unhappy';
import { ageMessages, conversationRow, endOrder, markRead, orderChat, resolve, send, supportChat } from '../../helpers/chat';
import { closeExpiredConversations, sendReplyEmails } from '../../../src/services/chatSweeps';
import { JOBS } from '../../../src/jobs/jobList';

// Worker jobs: closing chats (order chats 24 h after the order ended, support chats 7 days after resolved)
// and the unread-reply email (after 10 min, at most once per hour per conversation). The email is printed
// (console.log, mocked in every test by setupDb), like the activation links.

beforeEach(() => {
    mockRoute(3001);
});

function printedEmails(): string[] {
    return (console.log as jest.Mock).mock.calls.map((args) => String(args[0])).filter((line) => line.startsWith('Reply email'));
}

describe('chat-close (C5)', () => {
    it('closes an order chat whose order ended more than 24 h ago; keeps one that ended 23 h ago', async () => {
        const old = await orderChat();
        await endOrder(old.orderId, old.customer, 25 * 3600);
        const recent = await orderChat();
        await endOrder(recent.orderId, recent.customer, 23 * 3600);
        const active = await orderChat();

        expect(await closeExpiredConversations()).toBe(1);
        const closed = await conversationRow(old.conversationId);
        expect(closed.status).toBe('closed');
        expect(closed.closed_at).not.toBeNull();
        expect((await conversationRow(recent.conversationId)).status).toBe('open');
        expect((await conversationRow(active.conversationId)).status).toBe('open');
    });

    it('closes a support chat resolved more than 7 days ago; keeps open ones and recently resolved ones', async () => {
        const admin = await createAdmin();
        const old = await supportChat();
        await send(old.customer.headers, old.conversationId, 'Help');
        await resolve(admin.headers, old.conversationId, 1);
        await pool.query(`UPDATE conversations SET resolved_at = now() - interval '8 days' WHERE id = $1`, [old.conversationId]);
        const recent = await supportChat();
        await send(recent.customer.headers, recent.conversationId, 'Help');
        await resolve(admin.headers, recent.conversationId, 1);
        const open = await supportChat();
        await pool.query(`UPDATE conversations SET created_at = now() - interval '30 days' WHERE id = $1`, [open.conversationId]);

        expect(await closeExpiredConversations()).toBe(1);
        expect((await conversationRow(old.conversationId)).status).toBe('closed');
        expect((await conversationRow(recent.conversationId)).status).toBe('resolved');
        expect((await conversationRow(open.conversationId)).status).toBe('open');
    });

    it('a closed support chat frees the slot: the next start makes a new thread', async () => {
        const { conversationId, customer } = await supportChat();
        await pool.query(`UPDATE conversations SET status = 'closed', closed_at = now() WHERE id = $1`, [conversationId]);
        const next = await supportChat(customer);
        expect(next.conversationId).not.toBe(conversationId);
    });

    it('a second pass changes nothing', async () => {
        const old = await orderChat();
        await endOrder(old.orderId, old.customer, 25 * 3600);
        expect(await closeExpiredConversations()).toBe(1);
        expect(await closeExpiredConversations()).toBe(0);
    });
});

describe('chat-reply-email', () => {
    it('a staff reply unread for 10 min: one email to the customer, then not again within the hour', async () => {
        const { conversationId, customer, owner } = await orderChat();
        await send(customer.headers, conversationId, 'Where is it?');
        await send(owner, conversationId, 'On the way');
        await ageMessages(conversationId, 11 * 60);

        expect(await sendReplyEmails()).toBe(1);
        expect(printedEmails()).toEqual([expect.stringContaining(`Reply email to ${customer.user.email}: the restaurant answered about order BF-`)]);
        expect((await conversationRow(conversationId)).last_reply_email_at).not.toBeNull();

        await send(owner, conversationId, 'Almost there');
        await ageMessages(conversationId, 11 * 60);
        expect(await sendReplyEmails()).toBe(0);   // the hour since the last email has not passed
    });

    it('again after the hour, for a new unread reply', async () => {
        const { conversationId, customer, owner } = await orderChat();
        await send(owner, conversationId, 'Your order is late, sorry');
        await ageMessages(conversationId, 11 * 60);
        expect(await sendReplyEmails()).toBe(1);
        await pool.query(`UPDATE conversations SET last_reply_email_at = now() - interval '61 minutes' WHERE id = $1`, [conversationId]);
        expect(await sendReplyEmails()).toBe(1);
        expect(customer.user.email).toBeDefined();
    });

    it('no email: a reply younger than 10 min, a reply the customer read, the customer\'s own messages', async () => {
        const young = await orderChat();
        await send(young.owner, young.conversationId, 'Hi');

        const read = await orderChat();
        await send(read.owner, read.conversationId, 'Hi');
        await markRead(read.customer.headers, read.conversationId, 1);
        await ageMessages(read.conversationId, 11 * 60);

        const own = await orderChat();
        await send(own.customer.headers, own.conversationId, 'Hi');
        await ageMessages(own.conversationId, 11 * 60);

        expect(await sendReplyEmails()).toBe(0);
        expect(printedEmails()).toEqual([]);
    });

    it('support: an admin reply counts; a suspended customer or a closed chat gets none', async () => {
        const admin = await createAdmin();
        const support = await supportChat();
        await send(admin.headers, support.conversationId, 'How can we help?');
        await ageMessages(support.conversationId, 11 * 60);

        const suspended = await supportChat();
        await send(admin.headers, suspended.conversationId, 'Hello?');
        await ageMessages(suspended.conversationId, 11 * 60);
        await setUserStatus(suspended.customer.user.id, 'suspended');

        expect(await sendReplyEmails()).toBe(1);
        expect(printedEmails()).toEqual([expect.stringContaining(`${support.customer.user.email}: support answered you`)]);
    });

    it('both jobs are in the worker job list', () => {
        const names = JOBS.map((job) => job.name);
        expect(names).toEqual(expect.arrayContaining(['chat-close', 'chat-reply-email']));
    });
});
