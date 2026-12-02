import type { PoolClient } from 'pg';
import { closeOfferAsDeclined, type OfferRef } from './courierService';

// What leaving an account means, shared by the admin (suspend, delete) and the person themselves
// (delete). Every function runs inside the caller's transaction, with the users row already locked.

const ACTIVE_ORDER_STATUSES = `('pending_payment', 'placed', 'accepted', 'ready_for_pickup', 'picked_up')`;

// Orders that still need this person: as the customer, as the courier, or at their restaurant.
// For a delete, the cart is locked first: checkout locks the cart (not the users row) while it creates the order,
// so a checkout running right now finishes before we look, and its order is seen (READ COMMITTED: the next
// statement sees what committed while we waited). A later checkout finds no cart (deleted with the account).
async function hasActiveOrders(client: PoolClient, userId: string, onlyAsCourier = false): Promise<boolean> {
    if (!onlyAsCourier) {
        await client.query(`SELECT 1 FROM carts WHERE customer_id = $1 FOR UPDATE`, [userId]);
    }
    const { rows } = await client.query(
        `SELECT 1 FROM orders o
          WHERE o.status IN ${ACTIVE_ORDER_STATUSES}
            AND (o.courier_id = $1
                 ${onlyAsCourier ? '' : 'OR o.customer_id = $1 OR o.restaurant_id IN (SELECT id FROM restaurants WHERE owner_id = $1)'})
          LIMIT 1`,
        [userId],
    );
    return rows.length > 0;
}

// No new access token after the current one expires, and no activation / reset link works any more
async function revokeSessions(client: PoolClient, userId: string): Promise<void> {
    await client.query(`UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [userId]);
    await client.query(`UPDATE email_tokens SET revoked_at = now() WHERE user_id = $1 AND used_at IS NULL AND revoked_at IS NULL`, [userId]);
}

// Offline, and the pending offer (if any) given back as declined. In the same transaction as the status change:
// courierService.releasePendingOffer cannot be used here, it refuses a courier who is no longer active.
// offline_reason is 'suspended' also for a deleted courier: the enum has no 'deleted', and a deleted
// account can never go online again anyway (login is impossible).
// Returns the order whose offer was given back, to ask the next courier after the commit.
async function setCourierOffline(client: PoolClient, userId: string): Promise<string | null> {
    await client.query(
        `UPDATE courier_profiles SET availability = 'offline', offline_reason = 'suspended'
          WHERE user_id = $1 AND availability = 'online'`,
        [userId],
    );
    const { rows } = await client.query<OfferRef>(
        `SELECT id::text AS id, order_id::text AS "orderId" FROM order_offers WHERE courier_id = $1 AND status = 'pending'`,
        [userId],
    );
    const offer = rows[0];
    if (!offer) return null;
    await client.query(`SELECT 1 FROM orders WHERE id = $1 FOR UPDATE`, [offer.orderId]);
    return (await closeOfferAsDeclined(client, offer, 'went_offline')) ? offer.orderId : null;
}

// Deleting an account (soft delete + anonymize, keep orders). The row stays (orders, messages and history point
// at it), the personal data goes: email, name, phone, password, saved addresses, cart. Orders keep their own
// snapshots. The caller has checked that no order still needs the person (hasActiveOrders).
// Returns the order whose courier offer was given back (dispatch it after the commit), or null.
async function anonymizeUser(client: PoolClient, user: { id: string; role: string }, reason: string): Promise<string | null> {
    await client.query(
        `UPDATE users
            SET status = 'deleted', status_reason = $2, deleted_at = now(), version = version + 1,
                email = 'deleted-' || id || '@deleted.invalid', full_name = 'Deleted user', phone = NULL,
                password_hash = '!deleted'   -- not a bcrypt hash: no password can ever match
          WHERE id = $1`,
        [user.id, reason],
    );
    await revokeSessions(client, user.id);
    await client.query(`DELETE FROM carts WHERE customer_id = $1`, [user.id]);
    await client.query(`DELETE FROM delivery_addresses WHERE user_id = $1`, [user.id]);   // orders keep their snapshot

    // A pending application of a deleted person is withdrawn, so it leaves the admin queue
    // (applications_reject_reason and applications_decided_consistent: a reason and decided_at, nobody decided it)
    await client.query(
        `UPDATE applications
            SET status = 'rejected', reject_reason = 'Withdrawn: account deleted', decided_at = now(), version = version + 1
          WHERE user_id = $1 AND status = 'pending'`,
        [user.id],
    );

    let releasedOrderId: string | null = null;
    if (user.role === 'courier') releasedOrderId = await setCourierOffline(client, user.id);
    if (user.role === 'restaurant_owner') {
        // The restaurant stays (orders point at it) but has no owner and takes no orders until someone claims it
        await client.query(`UPDATE restaurants SET owner_id = NULL, is_open = false, version = version + 1 WHERE owner_id = $1`, [user.id]);
    }
    return releasedOrderId;
}

export { hasActiveOrders, revokeSessions, setCourierOffline, anonymizeUser };
