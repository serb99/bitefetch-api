import type { PoolClient } from 'pg';
import { pool } from '../database/pool';
import { withTransaction } from '../database/transaction';
import { AppError } from '../errors/AppError';
import type { SendMessageBody } from '../schemas/chatSchema';
import {
    getConversation, isStaff, orderWindowS, participantSql, type ChatUser, type ConversationView,
} from './conversationService';

// Chat messages:
// - seq is gap-free per conversation: the conversation row is locked (FOR UPDATE) and last_seq + 1 is taken
//   under the lock, so two messages at the same moment get 7 and 8, never 7 twice and never a hole;
// - clientMsgId makes a send idempotent: a retry of the same message returns the stored one (200), never a second;
// - the read position only moves forward (GREATEST): a late "read up to 5" after "read up to 7" changes nothing.

type MessageView = {
    id: string;
    seq: number;
    kind: 'text' | 'system';
    body: string;
    senderRole: ChatUser['role'] | null;   // null for system lines
    mine: boolean;                          // sent by the user asking (sender ids are never shown)
    createdAt: Date;
};

const RESOLVED_LINE = 'Marked as resolved';

function messageViewSql(where: string): string {
    // $1 = the user asking (for `mine`)
    return `
        SELECT m.id::text AS id, m.seq, m.kind, m.body,
               m.sender_role AS "senderRole",
               (m.sender_id IS NOT NULL AND m.sender_id = $1) AS mine,
               m.created_at AS "createdAt"
          FROM messages m
         WHERE ${where}`;
}

type LockedConversation = {
    id: string;
    type: 'order' | 'support';
    status: 'open' | 'resolved' | 'closed';
    lastSeq: number;
    writable: boolean;
};

// The access token is valid for 15 min after a suspension: writing re-checks the account in the database
async function assertActiveUser(client: PoolClient, userId: string): Promise<void> {
    const { rows } = await client.query<{ status: string }>('SELECT status FROM users WHERE id = $1', [userId]);
    if (rows[0]?.status !== 'active') {
        throw new AppError(403, 'ACCOUNT_NOT_ACTIVE', 'Account is not active', { status: rows[0]?.status ?? null });
    }
}

// The conversation row, locked until the transaction ends. Not a participant → 404.
async function lockConversation(client: PoolClient, user: ChatUser, conversationId: string): Promise<LockedConversation> {
    await assertActiveUser(client, user.id);
    const { rows } = await client.query<LockedConversation>(
        `SELECT c.id::text AS id, c.type, c.status, c.last_seq AS "lastSeq",
                (c.status <> 'closed'
                 AND (c.type = 'support'
                      OR NOT EXISTS (SELECT 1 FROM orders o
                                      WHERE o.id = c.order_id
                                        AND o.ended_at <= now() - make_interval(secs => $3)))) AS writable
           FROM conversations c
          WHERE c.id = $2 AND ${participantSql(user.role)}
          FOR UPDATE OF c`,
        [user.id, conversationId, await orderWindowS()],
    );
    const conversation = rows[0];
    if (!conversation) {
        throw new AppError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found');
    }
    return conversation;
}

// Own messages are never unread for their sender
async function readUpTo(client: PoolClient, conversationId: string, userId: string, seq: number): Promise<void> {
    await client.query(
        `INSERT INTO conversation_reads (conversation_id, user_id, last_read_seq)
         VALUES ($1, $2, $3)
         ON CONFLICT (conversation_id, user_id)
         DO UPDATE SET last_read_seq = GREATEST(conversation_reads.last_read_seq, EXCLUDED.last_read_seq)`,
        [conversationId, userId, seq],
    );
}

// Send (the customer writing in a resolved chat reopens it)
async function sendMessage(
    user: ChatUser,
    conversationId: string,
    body: SendMessageBody,
): Promise<{ message: MessageView; created: boolean }> {
    return withTransaction(async (client) => {
        const conversation = await lockConversation(client, user, conversationId);

        // A retry of a message that is already stored: the same answer, even if the chat closed since
        const previous = await client.query<MessageView>(
            messageViewSql('m.conversation_id = $2 AND m.client_msg_id = $3'),
            [user.id, conversationId, body.clientMsgId],
        );
        if (previous.rows[0]) {
            // Someone else's message with this id (ids are random UUIDs, so only a forged one gets here)
            if (!previous.rows[0].mine) {
                throw new AppError(409, 'CONFLICT', 'This message id belongs to another message');
            }
            return { message: previous.rows[0], created: false };
        }

        if (!conversation.writable) {
            throw new AppError(409, 'CONVERSATION_CLOSED', 'This conversation is closed and can only be read');
        }

        const reopen = conversation.status === 'resolved' && user.role === 'customer';
        const { rows } = await client.query<{ seq: number }>(
            `UPDATE conversations
                SET last_seq = last_seq + 1,
                    last_message_at = now(),
                    status = CASE WHEN $2 THEN 'open'::conversation_status ELSE status END,
                    resolved_at = CASE WHEN $2 THEN NULL ELSE resolved_at END,
                    resolved_by = CASE WHEN $2 THEN NULL ELSE resolved_by END
              WHERE id = $1
              RETURNING last_seq AS seq`,
            [conversationId, reopen],
        );
        const seq = rows[0].seq;

        const inserted = await client.query<MessageView>(
            `INSERT INTO messages (conversation_id, seq, sender_id, sender_role, kind, body, client_msg_id)
             VALUES ($2, $3, $1, $4, 'text', $5, $6)
             RETURNING id::text AS id, seq, kind, body, sender_role AS "senderRole", true AS mine, created_at AS "createdAt"`,
            [user.id, conversationId, seq, user.role, body.body, body.clientMsgId],
        );
        await readUpTo(client, conversationId, user.id, seq);
        return { message: inserted.rows[0], created: true };
    }, `user:${user.id}`, 'chat message');
}

// Messages after `afterSeq`, oldest first. The client asks again with the last seq it has until it reaches
// lastSeq: after a reconnect, or whenever it sees a gap (an event for seq 9 while it has 7).
async function listMessages(
    user: ChatUser,
    conversationId: string,
    afterSeq: number,
    limit: number,
): Promise<{ messages: MessageView[]; lastSeq: number }> {
    const conversation = await getConversation(user, conversationId);   // 404 for non participants
    const { rows } = await pool.query<MessageView>(
        `${messageViewSql('m.conversation_id = $2 AND m.seq > $3')}
         ORDER BY m.seq
         LIMIT $4`,
        [user.id, conversationId, afterSeq, limit],
    );
    return { messages: rows, lastSeq: conversation.lastSeq };
}

// "Read up to seq": clamped to the last message, and never backwards (GREATEST)
async function markRead(user: ChatUser, conversationId: string, seq: number): Promise<{ lastReadSeq: number; unreadCount: number }> {
    const { rows } = await pool.query<{ lastReadSeq: number; lastSeq: number }>(
        `WITH c AS (
            SELECT c.id, c.last_seq FROM conversations c
             WHERE c.id = $2 AND ${participantSql(user.role)}
         )
         INSERT INTO conversation_reads (conversation_id, user_id, last_read_seq)
         SELECT c.id, $1, LEAST($3::int, c.last_seq) FROM c
         ON CONFLICT (conversation_id, user_id)
         DO UPDATE SET last_read_seq = GREATEST(conversation_reads.last_read_seq, EXCLUDED.last_read_seq)
         RETURNING last_read_seq AS "lastReadSeq", (SELECT last_seq FROM c) AS "lastSeq"`,
        [user.id, conversationId, seq],
    );
    const row = rows[0];
    if (!row) {
        throw new AppError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found');
    }
    return { lastReadSeq: row.lastReadSeq, unreadCount: row.lastSeq - row.lastReadSeq };
}

// The staff side marks it resolved, but only if nothing new arrived since they looked (seenSeq);
// a customer message in between wins: 409 NEW_MESSAGES. Adds a "Marked as resolved" line for both sides.
// Resolving a resolved chat again answers 200 with it (a double click).
async function resolveConversation(user: ChatUser, conversationId: string, seenSeq: number): Promise<ConversationView> {
    if (!isStaff(user)) {
        throw new AppError(403, 'FORBIDDEN', 'Only the restaurant or support can mark a chat resolved');
    }
    await withTransaction(async (client) => {
        const conversation = await lockConversation(client, user, conversationId);
        if (conversation.status === 'resolved') {
            return;
        }
        if (!conversation.writable) {
            throw new AppError(409, 'CONVERSATION_CLOSED', 'This conversation is closed and can only be read');
        }
        if (conversation.lastSeq !== seenSeq) {
            throw new AppError(409, 'NEW_MESSAGES', 'A new message arrived; read it before marking the chat resolved', {
                lastSeq: conversation.lastSeq,
            });
        }
        const { rows } = await client.query<{ seq: number }>(
            `UPDATE conversations
                SET status = 'resolved', resolved_at = now(), resolved_by = $2,
                    last_seq = last_seq + 1, last_message_at = now()
              WHERE id = $1
              RETURNING last_seq AS seq`,
            [conversationId, user.id],
        );
        const seq = rows[0].seq;
        await client.query(
            `INSERT INTO messages (conversation_id, seq, sender_id, sender_role, kind, body)
             VALUES ($1, $2, NULL, NULL, 'system', $3)`,
            [conversationId, seq, RESOLVED_LINE],
        );
        await readUpTo(client, conversationId, user.id, seq);
    }, `user:${user.id}`, 'chat resolved');
    return getConversation(user, conversationId);
}

export { sendMessage, listMessages, markRead, resolveConversation, RESOLVED_LINE };
export type { MessageView };
