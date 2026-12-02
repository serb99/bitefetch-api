import { DatabaseError } from 'pg';
import { pool } from '../../helpers/db';
import { mockRoute } from '../../helpers/customer';
import { placedOrder } from '../../helpers/restaurantOrders';
import { assignedOrder, createCourier, pendingOfferOf, readyOrder } from '../../helpers/dispatch';
import { orderChat, supportChat } from '../../helpers/chat';
import { dispatchDueOrders } from '../../../src/services/dispatchService';

// "DB tests": the database itself refuses bad data, even if a service ever slipped.
// The identity rules are in tests/integration/auth/databaseRules.test.ts and the 9 x 9 status matrix in
// tests/integration/restaurantOrders/transitionGuard.test.ts; this file covers orders, dispatch and chat.
// Each case writes the bad row straight in SQL and expects the named constraint.

beforeEach(() => {
    mockRoute(3001);
});

async function expectViolation(sql: string, values: unknown[], constraint: string, code: '23505' | '23514'): Promise<void> {
    const err = await pool.query(sql, values).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(DatabaseError);
    expect((err as DatabaseError).code).toBe(code);          // 23505 unique_violation, 23514 check_violation
    expect((err as DatabaseError).constraint).toBe(constraint);
}

const inFiveMinutes = `now() + interval '5 minutes'`;

describe('orders', () => {
    it('the same Idempotency-Key twice for one customer (orders_customer_idempotency_uq)', async () => {
        const a = await placedOrder();
        const b = await placedOrder();
        const { rows } = await pool.query(`SELECT customer_id, idempotency_key FROM orders WHERE id = $1`, [a.orderId]);
        await expectViolation(
            `UPDATE orders SET customer_id = $2, idempotency_key = $3 WHERE id = $1`,
            [b.orderId, rows[0].customer_id, rows[0].idempotency_key],
            'orders_customer_idempotency_uq', '23505',
        );
    });

    it('a second active order for one courier (orders_one_active_per_courier_uq)', async () => {
        const courier = await createCourier();
        await assignedOrder(courier);
        const other = await readyOrder();
        await expectViolation(
            `UPDATE orders SET courier_id = $2, dispatch_state = 'assigned', dispatch_started_at = now(),
                               dispatch_deadline = ${inFiveMinutes}, dispatch_round = 1
              WHERE id = $1`,
            [other.orderId, courier.id],
            'orders_one_active_per_courier_uq', '23505',
        );
    });

    it('a total that is not subtotal + delivery fee (orders_total_sum)', async () => {
        const { orderId } = await placedOrder();
        await expectViolation(`UPDATE orders SET total_minor = total_minor + 1 WHERE id = $1`, [orderId], 'orders_total_sum', '23514');
    });

    it('a courier on an order that is not accepted yet (orders_no_courier_before_accept)', async () => {
        const { orderId } = await placedOrder();
        const courier = await createCourier();
        await expectViolation(`UPDATE orders SET courier_id = $2 WHERE id = $1`, [orderId, courier.id], 'orders_no_courier_before_accept', '23514');
    });

    it('an active order whose payment is not held any more (orders_authorized_while_active)', async () => {
        const { orderId } = await placedOrder();
        await expectViolation(`UPDATE orders SET payment_status = 'captured' WHERE id = $1`, [orderId], 'orders_authorized_while_active', '23514');
    });
});

describe('order_offers', () => {
    async function orderWithPendingOffer() {
        const courier = await createCourier({ wentOnlineAgoS: 600 });
        const order = await readyOrder();
        await dispatchDueOrders();
        const offer = await pendingOfferOf(courier.id);
        if (!offer) throw new Error('no offer');
        return { courier, order, offer };
    }

    it('two pending offers for one order (order_offers_one_pending_per_order_uq)', async () => {
        const { order } = await orderWithPendingOffer();
        const other = await createCourier({ online: false });
        await expectViolation(
            `INSERT INTO order_offers (order_id, courier_id, round, expires_at) VALUES ($1, $2, 1, ${inFiveMinutes})`,
            [order.orderId, other.id],
            'order_offers_one_pending_per_order_uq', '23505',
        );
    });

    it('two pending offers for one courier (order_offers_one_pending_per_courier_uq)', async () => {
        const { courier } = await orderWithPendingOffer();
        const second = await readyOrder();
        await expectViolation(
            `INSERT INTO order_offers (order_id, courier_id, round, expires_at) VALUES ($1, $2, 1, ${inFiveMinutes})`,
            [second.orderId, courier.id],
            'order_offers_one_pending_per_courier_uq', '23505',
        );
    });

    it('the same courier asked twice in one round (order_offers_once_per_round_uq)', async () => {
        const { order, courier, offer } = await orderWithPendingOffer();
        await pool.query(`UPDATE order_offers SET status = 'declined', responded_at = now() WHERE id = $1`, [offer.id]);
        await expectViolation(
            `INSERT INTO order_offers (order_id, courier_id, round, expires_at) VALUES ($1, $2, 1, ${inFiveMinutes})`,
            [order.orderId, courier.id],
            'order_offers_once_per_round_uq', '23505',
        );
    });

    it('an offer that expires before it was made (order_offers_expiry_after_offer)', async () => {
        const order = await readyOrder();
        const courier = await createCourier({ online: false });
        await expectViolation(
            `INSERT INTO order_offers (order_id, courier_id, round, expires_at) VALUES ($1, $2, 1, now() - interval '1 second')`,
            [order.orderId, courier.id],
            'order_offers_expiry_after_offer', '23514',
        );
    });
});

describe('cancel requests and incidents', () => {
    it('two pending cancel requests for one order (order_cancel_requests_one_pending_uq)', async () => {
        const { orderId, shop } = await placedOrder();
        const insert = `INSERT INTO order_cancel_requests (order_id, requested_by, reason_code) VALUES ($1, $2, 'out_of_stock')`;
        await pool.query(insert, [orderId, shop.owner.id]);
        await expectViolation(insert, [orderId, shop.owner.id], 'order_cancel_requests_one_pending_uq', '23505');
    });

    it('two open incidents of one type for one order (order_incidents_one_open_uq)', async () => {
        const { orderId, shop } = await placedOrder();
        const insert = `INSERT INTO order_incidents (order_id, restaurant_id, type, opened_by) VALUES ($1, $2, 'kitchen_late', 'system')`;
        await pool.query(insert, [orderId, shop.restaurantId]);
        await expectViolation(insert, [orderId, shop.restaurantId], 'order_incidents_one_open_uq', '23505');
    });

    it('a courier_problem incident needs a category (order_incidents_category)', async () => {
        const { orderId, shop } = await placedOrder();
        await expectViolation(
            `INSERT INTO order_incidents (order_id, restaurant_id, type, opened_by) VALUES ($1, $2, 'courier_problem', 'courier')`,
            [orderId, shop.restaurantId],
            'order_incidents_category', '23514',
        );
    });
});

describe('chat', () => {
    it('a second order chat for one order (conversations_one_order_chat_uq)', async () => {
        const chat = await orderChat();
        await expectViolation(
            `INSERT INTO conversations (type, order_id, customer_id, restaurant_id)
             SELECT 'order', order_id, customer_id, restaurant_id FROM conversations WHERE id = $1`,
            [chat.conversationId],
            'conversations_one_order_chat_uq', '23505',
        );
    });

    it('a second live support chat for one customer (conversations_one_support_chat_uq)', async () => {
        const { customer } = await supportChat();
        await expectViolation(
            `INSERT INTO conversations (type, customer_id) VALUES ('support', $1)`,
            [customer.user.id],
            'conversations_one_support_chat_uq', '23505',
        );
    });

    it('the same seq twice in one conversation (messages_conversation_seq_uq) and an empty body (messages_body_length)', async () => {
        const chat = await orderChat();
        const insert = `INSERT INTO messages (conversation_id, seq, sender_id, sender_role, body, client_msg_id) VALUES ($1, 1, $2, 'customer', $3, gen_random_uuid())`;
        await pool.query(insert, [chat.conversationId, chat.customer.user.id, 'Hello']);
        await expectViolation(insert, [chat.conversationId, chat.customer.user.id, 'Hello again'], 'messages_conversation_seq_uq', '23505');
        await expectViolation(
            `INSERT INTO messages (conversation_id, seq, sender_id, sender_role, body, client_msg_id) VALUES ($1, 2, $2, 'customer', '', gen_random_uuid())`,
            [chat.conversationId, chat.customer.user.id],
            'messages_body_length', '23514',
        );
    });

    it('a system line with a sender (messages_system_sender); a text line without a client id (messages_client_id_for_text)', async () => {
        const chat = await orderChat();
        await expectViolation(
            `INSERT INTO messages (conversation_id, seq, sender_id, kind, body) VALUES ($1, 1, $2, 'system', 'Marked as resolved')`,
            [chat.conversationId, chat.customer.user.id],
            'messages_system_sender', '23514',
        );
        await expectViolation(
            `INSERT INTO messages (conversation_id, seq, sender_id, sender_role, kind, body) VALUES ($1, 1, $2, 'customer', 'text', 'Hi')`,
            [chat.conversationId, chat.customer.user.id],
            'messages_client_id_for_text', '23514',
        );
    });
});
