/**
 * Chat: platform settings for the chat rules and the notify triggers for chat events.
 * The tables (conversations, messages, conversation_reads) and their unique indexes exist since migration 8.
 *
 * Events work like the realtime migration (channel 'bf_events', delivered at COMMIT, relayed by the worker). The message body is
 * NOT in the payload: pg_notify refuses payloads over 8000 bytes, and that error would roll back the
 * transaction that inserts the message (2000 emoji are 8000 bytes on their own). Pages fetch afterSeq instead.
 */

exports.shorthands = undefined;

const SETTINGS = [
  ['chat_order_window_s', '86400', 'An order chat can be started and written to until this long after the order ended (s); then it is read-only (C5).'],
  ['chat_support_close_after_s', '604800', 'A resolved support chat is closed this long after it was resolved (s) (C5).'],
  ['chat_reply_email_after_s', '600', 'A staff reply still unread by the customer after this long triggers the reply email (s).'],
  ['chat_reply_email_every_s', '3600', 'At most one reply email per conversation in this period (s).'],
];

exports.up = (pgm) => {
  for (const [key, value, description] of SETTINGS) {
    pgm.sql(`
INSERT INTO platform_settings (key, value, description)
VALUES ('${key}', '${value}', '${description}')
ON CONFLICT (key) DO NOTHING;`);
  }

  pgm.sql(`
-- A new message: who should hear it is decided by the relay from the conversation's participants
CREATE OR REPLACE FUNCTION notify_message_event() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  c conversations%ROWTYPE;
BEGIN
  SELECT * INTO c FROM conversations WHERE id = NEW.conversation_id;
  PERFORM pg_notify('bf_events', json_build_object(
    'kind',           'message',
    'conversationId', c.id::text,
    'type',           c.type,
    'customerId',     c.customer_id::text,
    'restaurantId',   c.restaurant_id::text,
    'seq',            NEW.seq,
    'senderRole',     NEW.sender_role
  )::text);
  RETURN NULL;
END $$;

CREATE TRIGGER messages_notify_insert
AFTER INSERT ON messages
FOR EACH ROW
EXECUTE FUNCTION notify_message_event();

-- A status change (open → resolved → open, → closed)
CREATE OR REPLACE FUNCTION notify_conversation_event() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('bf_events', json_build_object(
    'kind',           'conversation',
    'conversationId', NEW.id::text,
    'type',           NEW.type,
    'customerId',     NEW.customer_id::text,
    'restaurantId',   NEW.restaurant_id::text,
    'status',         NEW.status
  )::text);
  RETURN NULL;
END $$;

CREATE TRIGGER conversations_notify_status
AFTER UPDATE OF status ON conversations
FOR EACH ROW
WHEN (OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION notify_conversation_event();
`);
};

exports.down = (pgm) => {
  pgm.sql(`
DROP TRIGGER IF EXISTS conversations_notify_status ON conversations;
DROP TRIGGER IF EXISTS messages_notify_insert ON messages;
DROP FUNCTION IF EXISTS notify_conversation_event();
DROP FUNCTION IF EXISTS notify_message_event();
DELETE FROM platform_settings WHERE key IN (${SETTINGS.map(([key]) => `'${key}'`).join(', ')});
`);
};
