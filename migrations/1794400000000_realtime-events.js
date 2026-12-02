/**
 * Realtime: triggers that announce changes on the Postgres channel 'bf_events'.
 * The worker's event relay LISTENs on it and publishes to socket.io through Redis (redis-emitter);
 * every API instance then delivers to its own sockets (redis-adapter).
 *
 * Why triggers: every change produces an event, whichever process made it (API, sweepers, dispatch, robots),
 * and pg_notify is delivered only when the transaction COMMITS: a rolled-back change announces nothing.
 * Payloads are small hints (ids + states); pages refetch the details over HTTP. Ids are text (bigint → string in JSON).
 */

exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`
-- Orders: only changes a page shows. Dispatch moves next_search_at every few seconds: no event for that.
CREATE OR REPLACE FUNCTION notify_order_event() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('bf_events', json_build_object(
    'kind',          'order',
    'orderId',       NEW.id::text,
    'customerId',    NEW.customer_id::text,
    'restaurantId',  NEW.restaurant_id::text,
    'courierId',     NEW.courier_id::text,
    'oldCourierId',  OLD.courier_id::text,
    'status',        NEW.status,
    'oldStatus',     OLD.status,
    'dispatchState', NEW.dispatch_state
  )::text);
  RETURN NULL;
END $$;

CREATE TRIGGER orders_notify_event
AFTER UPDATE ON orders
FOR EACH ROW
WHEN (
     OLD.status                IS DISTINCT FROM NEW.status
  OR OLD.dispatch_state        IS DISTINCT FROM NEW.dispatch_state
  OR OLD.courier_id            IS DISTINCT FROM NEW.courier_id
  OR OLD.payment_status        IS DISTINCT FROM NEW.payment_status
  OR OLD.payment_attempts      IS DISTINCT FROM NEW.payment_attempts
  OR OLD.estimated_ready_at    IS DISTINCT FROM NEW.estimated_ready_at
  OR OLD.estimated_delivery_at IS DISTINCT FROM NEW.estimated_delivery_at
)
EXECUTE FUNCTION notify_order_event();

-- Offers: a new pending offer (offer.created) and every end of one (accepted, declined, expired, withdrawn: offer.closed)
CREATE OR REPLACE FUNCTION notify_offer_event() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('bf_events', json_build_object(
    'kind',      'offer',
    'offerId',   NEW.id::text,
    'orderId',   NEW.order_id::text,
    'courierId', NEW.courier_id::text,
    'status',    NEW.status
  )::text);
  RETURN NULL;
END $$;

CREATE TRIGGER order_offers_notify_insert
AFTER INSERT ON order_offers
FOR EACH ROW
EXECUTE FUNCTION notify_offer_event();

CREATE TRIGGER order_offers_notify_update
AFTER UPDATE OF status ON order_offers
FOR EACH ROW
WHEN (OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION notify_offer_event();

-- Courier positions: only while the courier is on a delivery, and with the position itself
-- (the one event that is not a hint: refetching /tracking every 3 s would just be polling again).
-- The lookup uses orders_one_active_per_courier_uq, so it is one index probe per position.
CREATE OR REPLACE FUNCTION notify_position_event() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_order_id bigint;
BEGIN
  SELECT id INTO v_order_id
  FROM orders
  WHERE courier_id = NEW.courier_id
    AND status IN ('accepted', 'ready_for_pickup', 'picked_up');

  IF v_order_id IS NULL THEN
    RETURN NULL;   -- online but idle: nobody is watching this courier
  END IF;

  PERFORM pg_notify('bf_events', json_build_object(
    'kind',       'position',
    'orderId',    v_order_id::text,
    'courierId',  NEW.courier_id::text,
    'lat',        NEW.lat,
    'lng',        NEW.lng,
    'headingDeg', NEW.heading_deg,
    'receivedAt', NEW.received_at
  )::text);
  RETURN NULL;
END $$;

CREATE TRIGGER courier_positions_notify_event
AFTER INSERT OR UPDATE ON courier_positions
FOR EACH ROW
EXECUTE FUNCTION notify_position_event();

-- Users: leaving 'active' (suspended, deleted, ...) disconnects their sockets
CREATE OR REPLACE FUNCTION notify_user_event() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('bf_events', json_build_object(
    'kind',   'user',
    'userId', NEW.id::text,
    'status', NEW.status
  )::text);
  RETURN NULL;
END $$;

CREATE TRIGGER users_notify_status
AFTER UPDATE OF status ON users
FOR EACH ROW
WHEN (OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION notify_user_event();
`);
};

exports.down = (pgm) => {
  pgm.sql(`
DROP TRIGGER IF EXISTS users_notify_status ON users;
DROP TRIGGER IF EXISTS courier_positions_notify_event ON courier_positions;
DROP TRIGGER IF EXISTS order_offers_notify_update ON order_offers;
DROP TRIGGER IF EXISTS order_offers_notify_insert ON order_offers;
DROP TRIGGER IF EXISTS orders_notify_event ON orders;
DROP FUNCTION IF EXISTS notify_user_event();
DROP FUNCTION IF EXISTS notify_position_event();
DROP FUNCTION IF EXISTS notify_offer_event();
DROP FUNCTION IF EXISTS notify_order_event();
`);
};
