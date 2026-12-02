import { pool } from '../database/pool';
import { withTransaction } from '../database/transaction';
import { AppError } from '../errors/AppError';
import { adminActor, versionConflict, writeAudit } from './adminAudit';
import { enqueueOutbox } from './outbox';
import { getAdminOrder, type AdminOrder } from './adminOrderService';
import { getNumberSettings } from './settingsService';

// Admin queues: find orders, the incidents and cancel requests to decide, retry a failed capture,
// and the live fleet map (future idea #1). The single-order actions are in adminOrderService.

type AdminOrderRow = {
    id: string;
    orderCode: string;
    status: string;
    paymentStatus: string;
    dispatchState: string;
    restaurant: { id: string; name: string };
    totalMinor: number;
    currency: string;
    openIncidents: number;
    createdAt: Date;
};

async function listAdminOrders(filter: { status?: string; code?: string; limit: number }): Promise<AdminOrderRow[]> {
    const where: string[] = [];
    const values: unknown[] = [];
    if (filter.status) {
        values.push(filter.status);
        where.push(`o.status = $${values.length}`);
    }
    if (filter.code) {
        values.push(`%${filter.code}%`);
        where.push(`o.order_code LIKE $${values.length}`);
    }
    values.push(filter.limit);
    const { rows } = await pool.query<AdminOrderRow>(
        `SELECT o.id::text AS id, o.order_code AS "orderCode", o.status, o.payment_status AS "paymentStatus",
                o.dispatch_state AS "dispatchState", json_build_object('id', r.id::text, 'name', r.name) AS restaurant,
                o.total_minor AS "totalMinor", o.currency,
                (SELECT count(*)::int FROM order_incidents i WHERE i.order_id = o.id AND i.resolved_at IS NULL) AS "openIncidents",
                o.created_at AS "createdAt"
           FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
          ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
          ORDER BY o.id DESC
          LIMIT $${values.length}`,
        values,
    );
    return rows;
}

// ---------------------------------------------------------------- incidents

type IncidentRow = {
    id: string;
    type: string;
    category: string | null;
    openedBy: string;
    details: string | null;
    openedAt: Date;
    resolvedAt: Date | null;
    resolutionNote: string | null;
    order: { id: string; orderCode: string; status: string } | null;   // null for restaurant_unresponsive
    restaurant: { id: string; name: string } | null;
};

const INCIDENT_SQL = `
    SELECT i.id::text AS id, i.type, i.category, i.opened_by AS "openedBy", i.details, i.opened_at AS "openedAt",
           i.resolved_at AS "resolvedAt", i.resolution_note AS "resolutionNote",
           CASE WHEN o.id IS NULL THEN NULL
                ELSE json_build_object('id', o.id::text, 'orderCode', o.order_code, 'status', o.status) END AS "order",
           CASE WHEN r.id IS NULL THEN NULL ELSE json_build_object('id', r.id::text, 'name', r.name) END AS restaurant
      FROM order_incidents i
      LEFT JOIN orders o ON o.id = i.order_id
      LEFT JOIN restaurants r ON r.id = i.restaurant_id`;

async function listIncidents(filter: { state: 'open' | 'resolved' | 'all'; type?: string; limit: number }): Promise<IncidentRow[]> {
    const where: string[] = [];
    const values: unknown[] = [];
    if (filter.state === 'open') where.push('i.resolved_at IS NULL');
    if (filter.state === 'resolved') where.push('i.resolved_at IS NOT NULL');
    if (filter.type) {
        values.push(filter.type);
        where.push(`i.type = $${values.length}`);
    }
    values.push(filter.limit);
    // Open ones: the oldest first (waiting longest); resolved ones: the latest decisions first
    const order = filter.state === 'open' ? 'i.opened_at, i.id' : 'COALESCE(i.resolved_at, i.opened_at) DESC, i.id DESC';
    const { rows } = await pool.query<IncidentRow>(
        `${INCIDENT_SQL} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${order} LIMIT $${values.length}`,
        values,
    );
    return rows;
}

// The admin's decision on an incident (refunded, warned the courier, nothing to do...). One resolve wins.
async function resolveIncident(adminId: string, incidentId: string, note: string): Promise<IncidentRow> {
    await withTransaction(async (client) => {
        const { rows } = await client.query<{ resolvedAt: Date | null }>(
            `SELECT resolved_at AS "resolvedAt" FROM order_incidents WHERE id = $1 FOR UPDATE`,
            [incidentId],
        );
        if (!rows[0]) throw new AppError(404, 'INCIDENT_NOT_FOUND', 'Incident not found');
        if (rows[0].resolvedAt) throw new AppError(409, 'INCIDENT_CLOSED', 'This incident is already resolved');
        await client.query(
            `UPDATE order_incidents SET resolved_at = now(), resolved_by = $2, resolution_note = $3 WHERE id = $1`,
            [incidentId, adminId, note],
        );
        await writeAudit(client, adminId, 'incident.resolve', 'incident', incidentId, { note });
    }, adminActor(adminId), 'incident resolved');
    const { rows } = await pool.query<IncidentRow>(`${INCIDENT_SQL} WHERE i.id = $1`, [incidentId]);
    return rows[0];
}

// ---------------------------------------------------------------- cancel requests (decided in adminOrderService)

async function listCancelRequests(filter: { status: string; limit: number }) {
    const { rows } = await pool.query(
        `SELECT c.id::text AS id, c.status, c.reason_code AS "reasonCode", c.note, c.version,
                c.created_at AS "createdAt", c.decided_at AS "decidedAt",
                json_build_object('id', o.id::text, 'orderCode', o.order_code, 'status', o.status) AS "order",
                json_build_object('id', r.id::text, 'name', r.name) AS restaurant
           FROM order_cancel_requests c
           JOIN orders o ON o.id = c.order_id
           JOIN restaurants r ON r.id = o.restaurant_id
          WHERE c.status = $1
          ORDER BY ${filter.status === 'pending' ? 'c.created_at, c.id' : 'c.decided_at DESC NULLS LAST, c.id DESC'}
          LIMIT $2`,
        [filter.status, filter.limit],
    );
    return rows;
}

// ---------------------------------------------------------------- retry capture (flow 6, the "Parked" trap)

// A delivered order whose capture gave up (capture_failed): queue the capture again.
// The trap: the Stripe idempotency key is order:{id}:capture:{attempt}, the attempt counted per OUTBOX ROW.
// A new row would start at :1 again and Stripe would replay the old failed answer for that key. So the new row
// carries attemptOffset = orders.capture_attempts: its first try is :4 (after 3), a key Stripe never saw.
async function retryCapture(adminId: string, orderId: string, seenVersion: number): Promise<AdminOrder> {
    await withTransaction(async (client) => {
        const { rows } = await client.query<{ status: string; version: number; paymentStatus: string; pi: string | null; attempts: number }>(
            `SELECT status, version, payment_status AS "paymentStatus", stripe_payment_intent_id AS pi, capture_attempts AS attempts
               FROM orders WHERE id = $1 FOR UPDATE`,
            [orderId],
        );
        const order = rows[0];
        if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
        if (order.version !== seenVersion) throw versionConflict({ status: order.status, version: order.version });
        if (order.status !== 'delivered' || order.paymentStatus !== 'capture_failed' || !order.pi) {
            throw new AppError(409, 'NOT_CAPTURE_FAILED', 'Only a delivered order whose capture failed can be retried', {
                status: order.status, paymentStatus: order.paymentStatus,
            });
        }
        const queued = await enqueueOutbox(
            client, 'payment.capture', orderId,
            { paymentIntentId: order.pi, attemptOffset: order.attempts },
            `order:${orderId}:capture:retry:${order.attempts}`,   // one retry per failed series, a double click is a no-op
        );
        if (!queued) {
            throw new AppError(409, 'CAPTURE_RETRY_PENDING', 'A capture retry for this order is already queued');
        }
        await client.query(`UPDATE orders SET version = version + 1 WHERE id = $1`, [orderId]);
        await writeAudit(client, adminId, 'order.retry_capture', 'order', orderId, { fromAttempt: order.attempts + 1 });
    }, adminActor(adminId), 'capture retry queued');
    return getAdminOrder(orderId);
}

// ---------------------------------------------------------------- live fleet (future idea #1)

type LiveCourier = {
    id: string;
    firstName: string;
    vehicleType: string;
    isRobot: boolean;
    position: { lat: number; lng: number; headingDeg: number | null; ageS: number; stale: boolean } | null;
    activeOrder: { orderCode: string; status: string } | null;
    pendingOffer: { orderCode: string; secondsLeft: number } | null;
};

// Every online, active courier with the latest position, what they are doing, and a pending offer.
// No customer data at all (no names, no addresses): order codes only.
async function listLiveCouriers(): Promise<LiveCourier[]> {
    const { courier_fresh_position_s: freshS } = await getNumberSettings(['courier_fresh_position_s'] as const);
    const { rows } = await pool.query<LiveCourier>(
        `SELECT u.id::text AS id, split_part(u.full_name, ' ', 1) AS "firstName", cp.vehicle_type AS "vehicleType",
                cp.is_robot AS "isRobot",
                CASE WHEN pos.courier_id IS NULL THEN NULL
                     ELSE json_build_object(
                        'lat', pos.lat, 'lng', pos.lng, 'headingDeg', pos.heading_deg,
                        'ageS', floor(extract(epoch FROM now() - pos.received_at))::int,
                        'stale', pos.received_at < now() - make_interval(secs => $1)) END AS position,
                (SELECT json_build_object('orderCode', o.order_code, 'status', o.status)
                   FROM orders o
                  WHERE o.courier_id = u.id AND o.status IN ('accepted', 'ready_for_pickup', 'picked_up')) AS "activeOrder",
                (SELECT json_build_object('orderCode', o.order_code,
                                          'secondsLeft', greatest(0, ceil(extract(epoch FROM f.expires_at - now())))::int)
                   FROM order_offers f JOIN orders o ON o.id = f.order_id
                  WHERE f.courier_id = u.id AND f.status = 'pending') AS "pendingOffer"
           FROM courier_profiles cp
           JOIN users u ON u.id = cp.user_id AND u.status = 'active'
           LEFT JOIN courier_positions pos ON pos.courier_id = cp.user_id
          WHERE cp.availability = 'online'
          ORDER BY u.id`,
        [freshS],
    );
    return rows;
}

export { listAdminOrders, listIncidents, resolveIncident, listCancelRequests, retryCapture, listLiveCouriers };
export type { AdminOrderRow, IncidentRow, LiveCourier };
