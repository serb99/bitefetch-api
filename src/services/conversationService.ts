import type { PoolClient } from 'pg';
import { pool } from '../database/pool';
import { withTransaction } from '../database/transaction';
import { AppError } from '../errors/AppError';
import type { AuthenticatedUser } from '../types/auth';
import { getNumberSettings } from './settingsService';

// Chat. Two kinds (design "Chat" page):
// - order chat: the customer ↔ the restaurant (its owner), about one order;
// - support chat: the customer ↔ the admins (any admin).
// Couriers have no chat (the routes refuse them). Admins read order chats read-only and audited, in adminChatService.

type ChatUser = AuthenticatedUser;   // { id, role }; the routes allow customer, restaurant_owner, admin

type ConversationView = {
    id: string;
    type: 'order' | 'support';
    status: 'open' | 'resolved' | 'closed';
    orderId: string | null;
    orderCode: string | null;
    restaurant: { id: string; name: string } | null;
    lastSeq: number;
    lastMessageAt: Date | null;
    lastReadSeq: number;      // this user's read position
    unreadCount: number;      // lastSeq - lastReadSeq
    writable: boolean;        // false: closed, or an order chat past its window (read-only)
    createdAt: Date;
};

// Who may see a conversation, as SQL on the alias `c`, with the user's id as $1.
// EXISTS instead of a JOIN, so the same fragment fits every query (and FOR UPDATE OF c).
function participantSql(role: ChatUser['role']): string {
    switch (role) {
        case 'customer':
            return 'c.customer_id = $1';
        case 'restaurant_owner':
            return `c.type = 'order' AND EXISTS (SELECT 1 FROM restaurants r0 WHERE r0.id = c.restaurant_id AND r0.owner_id = $1)`;
        case 'admin':
            // Any admin: the user id does not matter. It is still referenced (typed) because every caller passes
            // it as $1, and Postgres refuses a parameter it cannot type ("could not determine data type of $1").
            return `c.type = 'support' AND $1::bigint IS NOT NULL`;
        default:
            return 'false';   // couriers never get here (requireRole), but nothing would match anyway
    }
}

function isStaff(user: ChatUser): boolean {
    return user.role === 'restaurant_owner' || user.role === 'admin';
}

// $1 = user id, $2 = chat_order_window_s; `where` may use more parameters from $3 on
function viewSql(where: string): string {
    return `
        SELECT c.id::text AS id,
               c.type,
               c.status,
               c.order_id::text AS "orderId",
               o.order_code AS "orderCode",
               CASE WHEN r.id IS NULL THEN NULL ELSE json_build_object('id', r.id::text, 'name', r.name) END AS restaurant,
               c.last_seq AS "lastSeq",
               c.last_message_at AS "lastMessageAt",
               COALESCE(cr.last_read_seq, 0) AS "lastReadSeq",
               c.last_seq - COALESCE(cr.last_read_seq, 0) AS "unreadCount",
               (c.status <> 'closed'
                AND (c.type = 'support' OR o.ended_at IS NULL OR o.ended_at > now() - make_interval(secs => $2))) AS writable,
               c.created_at AS "createdAt"
          FROM conversations c
          LEFT JOIN orders o ON o.id = c.order_id
          LEFT JOIN restaurants r ON r.id = c.restaurant_id
          LEFT JOIN conversation_reads cr ON cr.conversation_id = c.id AND cr.user_id = $1
         WHERE ${where}`;
}

async function orderWindowS(): Promise<number> {
    return (await getNumberSettings(['chat_order_window_s'] as const)).chat_order_window_s;
}

// One conversation as this user sees it. Not a participant (or no such id) → 404, never 403:
// nobody can probe which conversations exist.
async function getConversation(user: ChatUser, conversationId: string, db: PoolClient | typeof pool = pool): Promise<ConversationView> {
    const { rows } = await db.query<ConversationView>(
        viewSql(`c.id = $3 AND ${participantSql(user.role)}`),
        [user.id, await orderWindowS(), conversationId],
    );
    const view = rows[0];
    if (!view) {
        throw new AppError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found');
    }
    return view;
}

// The inbox, newest activity first. Staff only see conversations with at least one message
// (a customer who opened the chat and wrote nothing is not a thread for the restaurant yet).
async function listConversations(user: ChatUser, limit: number): Promise<ConversationView[]> {
    const staffOnlyWithMessages = isStaff(user) ? 'AND c.last_seq > 0' : '';
    const { rows } = await pool.query<ConversationView>(
        `${viewSql(`${participantSql(user.role)} ${staffOnlyWithMessages}`)}
         ORDER BY c.last_message_at DESC NULLS LAST, c.id DESC
         LIMIT $3`,
        [user.id, await orderWindowS(), limit],
    );
    return rows;
}

// Order chat: the customer's own, paid order, while it is active or ended less than the window ago.
// There is one order chat per order (conversations_one_order_chat_uq): two tabs starting it at once get the
// same one, and an existing chat is returned even when it is read-only now (to read the history).
async function startOrderConversation(customerId: string, orderId: string): Promise<{ conversation: ConversationView; created: boolean }> {
    const user: ChatUser = { id: customerId, role: 'customer' };
    const windowS = await orderWindowS();

    const created = await withTransaction(async (client) => {
        const { rows } = await client.query<{ restaurantId: string; paid: boolean; inWindow: boolean; chatId: string | null }>(
            `SELECT o.restaurant_id::text AS "restaurantId",
                    o.placed_at IS NOT NULL AS paid,
                    (o.ended_at IS NULL OR o.ended_at > now() - make_interval(secs => $3)) AS "inWindow",
                    (SELECT c.id::text FROM conversations c WHERE c.type = 'order' AND c.order_id = o.id) AS "chatId"
               FROM orders o
              WHERE o.id = $1 AND o.customer_id = $2`,
            [orderId, customerId, windowS],
        );
        const order = rows[0];
        if (!order) {
            throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
        }
        if (order.chatId) {
            return false;   // already there (maybe read-only): show it
        }
        if (!order.paid) {
            // Unpaid (pending_payment, or expired before paying): the restaurant never saw this order
            throw new AppError(409, 'CHAT_NOT_AVAILABLE', 'You can chat with the restaurant once the order is paid');
        }
        if (!order.inWindow) {
            throw new AppError(409, 'CHAT_NOT_AVAILABLE', 'This order ended too long ago to start a chat');
        }
        const inserted = await client.query(
            `INSERT INTO conversations (type, order_id, customer_id, restaurant_id)
             VALUES ('order', $1, $2, $3)
             ON CONFLICT (order_id) WHERE type = 'order' DO NOTHING
             RETURNING id`,
            [orderId, customerId, order.restaurantId],
        );
        return inserted.rowCount === 1;
    }, `user:${customerId}`, 'order chat started');

    const { rows } = await pool.query<ConversationView>(
        viewSql(`c.type = 'order' AND c.order_id = $3 AND ${participantSql('customer')}`),
        [user.id, windowS, orderId],
    );
    return { conversation: rows[0], created };
}

// Support chat: at most one live (open or resolved) support chat per customer
// (conversations_one_support_chat_uq). An existing live one is returned; a closed one starts a new thread.
async function startSupportConversation(customerId: string): Promise<{ conversation: ConversationView; created: boolean }> {
    const user: ChatUser = { id: customerId, role: 'customer' };
    const windowS = await orderWindowS();

    // Two tries: the live chat could be closed by the sweeper between our insert (conflict) and the read
    for (let attempt = 0; attempt < 2; attempt++) {
        const inserted = await pool.query(
            `INSERT INTO conversations (type, customer_id)
             VALUES ('support', $1)
             ON CONFLICT (customer_id) WHERE type = 'support' AND status <> 'closed' DO NOTHING
             RETURNING id`,
            [customerId],
        );
        const { rows } = await pool.query<ConversationView>(
            viewSql(`c.type = 'support' AND c.status <> 'closed' AND ${participantSql('customer')}`),
            [user.id, windowS],
        );
        if (rows[0]) {
            return { conversation: rows[0], created: inserted.rowCount === 1 };
        }
    }
    throw new Error('Could not start or find the support conversation');
}

export { getConversation, listConversations, startOrderConversation, startSupportConversation, participantSql, isStaff, orderWindowS };
export type { ConversationView, ChatUser };
