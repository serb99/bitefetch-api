import { withTransaction } from '../database/transaction';
import { AppError } from '../errors/AppError';
import { adminActor, writeAudit } from './adminAudit';

// Chat: an admin may READ an order chat (customer ↔ restaurant), never write in it, and every read is
// audited (admin_audit_log 'order_chat.read'). The order page of the admin calls it on a click, not on a timer,
// so one look is one audit row. Writing stays with the two participants (/conversations refuses admins for
// order chats: participantSql only gives them support chats).

const MAX_MESSAGES = 500;   // an order chat is short; the newest 500 if it ever is not

type AdminChatMessage = {
    seq: number;
    kind: 'text' | 'system';
    body: string;
    senderRole: string | null;   // customer | restaurant_owner | null (system line); no sender ids
    createdAt: Date;
};

type AdminOrderChat = {
    conversation: { id: string; status: string; lastSeq: number; createdAt: Date; resolvedAt: Date | null } | null;
    messages: AdminChatMessage[];
    truncated: boolean;   // true when only the newest MAX_MESSAGES are shown
};

async function readOrderChat(adminId: string, orderId: string): Promise<AdminOrderChat> {
    // A transaction so the audit row and what was shown belong together (a failed read writes no audit row)
    return withTransaction(async (client) => {
        const order = await client.query(`SELECT 1 FROM orders WHERE id = $1`, [orderId]);
        if (!order.rowCount) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');

        const { rows } = await client.query<NonNullable<AdminOrderChat['conversation']>>(
            `SELECT id::text AS id, status, last_seq AS "lastSeq", created_at AS "createdAt", resolved_at AS "resolvedAt"
               FROM conversations WHERE type = 'order' AND order_id = $1`,
            [orderId],
        );
        const conversation = rows[0] ?? null;
        let messages: AdminChatMessage[] = [];
        if (conversation) {
            const result = await client.query<AdminChatMessage>(
                `SELECT * FROM (
                    SELECT seq, kind, body, sender_role AS "senderRole", created_at AS "createdAt"
                      FROM messages WHERE conversation_id = $1
                     ORDER BY seq DESC LIMIT $2
                 ) newest ORDER BY seq`,
                [conversation.id, MAX_MESSAGES],
            );
            messages = result.rows;
        }

        // No chat yet is audited too: the admin still looked at whether the two had talked
        await writeAudit(client, adminId, 'order_chat.read', 'order', orderId, {
            conversationId: conversation?.id ?? null,
            messagesShown: messages.length,
        });
        return { conversation, messages, truncated: (conversation?.lastSeq ?? 0) > messages.length };
    }, adminActor(adminId), 'order chat read (audited)');
}

export { readOrderChat, MAX_MESSAGES };
export type { AdminOrderChat };
