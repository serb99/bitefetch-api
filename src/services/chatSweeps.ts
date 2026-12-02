import { pool } from '../database/pool';
import { withTransaction } from '../database/transaction';
import { getNumberSettings } from './settingsService';
import { sendMailInBackground } from '../mail/mailer';
import { chatReplyEmail } from '../mail/templates';

const BATCH = 100;

// Worker job chat-close: an order chat becomes read-only (closed) once its order ended more than
// chat_order_window_s ago; a support chat is closed chat_support_close_after_s after it was resolved
// (a customer who writes again before that reopens it instead). One statement per kind, SKIP LOCKED:
// a conversation that is being written to right now is simply taken on the next pass.
// The send path checks the same window itself, so a chat past its window is read-only even before this runs.
async function closeExpiredConversations(): Promise<number> {
    const s = await getNumberSettings(['chat_order_window_s', 'chat_support_close_after_s'] as const);
    return withTransaction(async (client) => {
        const orders = await client.query(
            `WITH due AS (
                SELECT c.id FROM conversations c
                  JOIN orders o ON o.id = c.order_id
                 WHERE c.type = 'order' AND c.status <> 'closed'
                   AND o.ended_at <= now() - make_interval(secs => $1)
                 ORDER BY c.id
                 LIMIT $2
                 FOR UPDATE OF c SKIP LOCKED
             )
             UPDATE conversations c SET status = 'closed', closed_at = now()
               FROM due WHERE c.id = due.id`,
            [s.chat_order_window_s, BATCH],
        );
        const support = await client.query(
            `WITH due AS (
                SELECT c.id FROM conversations c
                 WHERE c.type = 'support' AND c.status = 'resolved'
                   AND c.resolved_at <= now() - make_interval(secs => $1)
                 ORDER BY c.id
                 LIMIT $2
                 FOR UPDATE SKIP LOCKED
             )
             UPDATE conversations c SET status = 'closed', closed_at = now()
               FROM due WHERE c.id = due.id`,
            [s.chat_support_close_after_s, BATCH],
        );
        return (orders.rowCount ?? 0) + (support.rowCount ?? 0);
    }, 'system:chat-close', 'chat closed (C5)');
}

// Chat (worker job chat-reply-email): a staff reply the customer has not read after chat_reply_email_after_s
// → one email "you have a reply", at most one per conversation per chat_reply_email_every_s
// (conversations.last_reply_email_at). The mark and the selection are one statement, so two workers never
// send the same email twice. Sent in the background (mailer.ts): a failed send is logged, not retried (the mark
// is already set; the next one can go out after chat_reply_email_every_s).
async function sendReplyEmails(): Promise<number> {
    const s = await getNumberSettings(['chat_reply_email_after_s', 'chat_reply_email_every_s'] as const);
    const { rows } = await pool.query<{ id: string; type: string; email: string; orderCode: string | null }>(
        `WITH due AS (
            SELECT c.id FROM conversations c
              JOIN users cu ON cu.id = c.customer_id AND cu.status = 'active'
              LEFT JOIN conversation_reads cr ON cr.conversation_id = c.id AND cr.user_id = c.customer_id
             WHERE c.status <> 'closed'
               AND (c.last_reply_email_at IS NULL OR c.last_reply_email_at <= now() - make_interval(secs => $2))
               AND EXISTS (
                    SELECT 1 FROM messages m
                     WHERE m.conversation_id = c.id
                       AND m.seq > COALESCE(cr.last_read_seq, 0)
                       AND m.sender_role IN ('restaurant_owner', 'admin')
                       AND m.created_at <= now() - make_interval(secs => $1))
             ORDER BY c.id
             LIMIT $3
             FOR UPDATE OF c SKIP LOCKED
         )
         UPDATE conversations c SET last_reply_email_at = now()
           FROM due, users u
          WHERE c.id = due.id AND u.id = c.customer_id
         RETURNING c.id::text AS id, c.type, u.email,
                   (SELECT o.order_code FROM orders o WHERE o.id = c.order_id) AS "orderCode"`,
        [s.chat_reply_email_after_s, s.chat_reply_email_every_s, BATCH],
    );
    for (const row of rows) {
        sendMailInBackground(chatReplyEmail(row.email, row.id, row.type === 'order' ? row.orderCode : null), 'chat reply');
    }
    return rows.length;
}

export { closeExpiredConversations, sendReplyEmails };
