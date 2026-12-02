import { randomUUID } from 'node:crypto';
import { pool } from './db';
import { api } from './http';
import { createCustomer, type Customer } from './customer';
import { customerCancel, placedOrder } from './restaurantOrders';

// Chat helpers. Every test that creates orders needs mockRoute(3001) (OSRM is never called for real).

type Headers = { Authorization: string };

function startOrderChat(headers: Headers | undefined, orderId: string) {
    const req = api().post(`/orders/${orderId}/conversation`);
    return headers ? req.set(headers) : req;
}

function startSupportChat(headers: Headers) {
    return api().post('/support/conversations').set(headers);
}

function inbox(headers: Headers, query = '') {
    return api().get(`/conversations${query}`).set(headers);
}

function getChat(headers: Headers, conversationId: string) {
    return api().get(`/conversations/${conversationId}`).set(headers);
}

function messages(headers: Headers, conversationId: string, query = '') {
    return api().get(`/conversations/${conversationId}/messages${query}`).set(headers);
}

function send(headers: Headers, conversationId: string, body: string, clientMsgId: string = randomUUID()) {
    return api().post(`/conversations/${conversationId}/messages`).set(headers).send({ clientMsgId, body });
}

function markRead(headers: Headers, conversationId: string, seq: number) {
    return api().post(`/conversations/${conversationId}/read`).set(headers).send({ seq });
}

function resolve(headers: Headers, conversationId: string, seenSeq: number) {
    return api().post(`/conversations/${conversationId}/resolve`).set(headers).send({ seenSeq });
}

// A placed order of a new customer at a new shop, and its order chat started by the customer
async function orderChat() {
    const placed = await placedOrder();
    const res = await startOrderChat(placed.customer.headers, placed.orderId);
    if (res.status !== 201) throw new Error(`start order chat failed: ${res.status} ${JSON.stringify(res.body)}`);
    return { ...placed, conversationId: res.body.id as string, owner: placed.owner, ownerUser: placed.shop.owner };
}

// A customer with a started support chat
async function supportChat(customer?: Customer) {
    const who = customer ?? (await createCustomer());
    const res = await startSupportChat(who.headers);
    if (res.status !== 201 && res.status !== 200) throw new Error(`start support chat failed: ${res.status}`);
    return { customer: who, conversationId: res.body.id as string };
}

// A customer cancel while placed ends the order now; then move its end into the past
async function endOrder(orderId: string, customer: Customer, agoS: number): Promise<void> {
    const res = await customerCancel(orderId, customer);
    if (res.status !== 200) throw new Error(`cancel failed: ${res.status} ${JSON.stringify(res.body)}`);
    await pool.query(`UPDATE orders SET ended_at = now() - make_interval(secs => $2) WHERE id = $1`, [orderId, agoS]);
}

// Move every message of a conversation `agoS` into the past (for the reply email)
async function ageMessages(conversationId: string, agoS: number): Promise<void> {
    await pool.query(
        `UPDATE messages SET created_at = created_at - make_interval(secs => $2) WHERE conversation_id = $1`,
        [conversationId, agoS],
    );
}

async function conversationRow(conversationId: string) {
    const { rows } = await pool.query(
        `SELECT status, last_seq, resolved_at, resolved_by::text AS resolved_by, closed_at, last_reply_email_at
           FROM conversations WHERE id = $1`,
        [conversationId],
    );
    return rows[0];
}

async function messageRows(conversationId: string) {
    const { rows } = await pool.query(
        `SELECT seq, kind, body, sender_id::text AS sender_id, sender_role, client_msg_id
           FROM messages WHERE conversation_id = $1 ORDER BY seq`,
        [conversationId],
    );
    return rows;
}

export {
    startOrderChat, startSupportChat, inbox, getChat, messages, send, markRead, resolve,
    orderChat, supportChat, endOrder, ageMessages, conversationRow, messageRows,
};
