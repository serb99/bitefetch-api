import { z } from 'zod';
import { rooms } from './rooms';

const dbId = z.string().regex(/^\d+$/);

const orderEvent = z.object({
    kind: z.literal('order'),
    orderId: dbId,
    customerId: dbId,
    restaurantId: dbId,
    courierId: dbId.nullable(),
    oldCourierId: dbId.nullable(),
    status: z.string(),
    oldStatus: z.string(),
    dispatchState: z.string(),
});

const offerEvent = z.object({
    kind: z.literal('offer'),
    offerId: dbId,
    orderId: dbId,
    courierId: dbId,
    status: z.string(),
});

const positionEvent = z.object({
    kind: z.literal('position'),
    orderId: dbId,
    courierId: dbId,
    lat: z.number(),
    lng: z.number(),
    headingDeg: z.number().nullable(),
    receivedAt: z.string(),
});

const userEvent = z.object({
    kind: z.literal('user'),
    userId: dbId,
    status: z.string(),
});

// Chat (migration 1794500000000). No message body: pages fetch afterSeq.
const chatParticipants = {
    conversationId: dbId,
    type: z.enum(['order', 'support']),
    customerId: dbId,
    restaurantId: dbId.nullable(),   // order chats only
};

const messageEvent = z.object({
    kind: z.literal('message'),
    ...chatParticipants,
    seq: z.number().int().min(1),
    senderRole: z.string().nullable(),   // null for system lines
});

const conversationEvent = z.object({
    kind: z.literal('conversation'),
    ...chatParticipants,
    status: z.string(),
});

const dbEvent = z.discriminatedUnion('kind', [orderEvent, offerEvent, positionEvent, userEvent, messageEvent, conversationEvent]);
type DbEvent = z.infer<typeof dbEvent>;

// ---- What the relay does with one event
type RelayAction =
    | { type: 'emit'; rooms: string[]; event: string; data: Record<string, unknown> }
    | { type: 'disconnect'; rooms: string[] };

function parseDbEvent(payload: string): DbEvent | null {
    let json: unknown;
    try {
        json = JSON.parse(payload);
    } catch {
        return null;
    }
    const result = dbEvent.safeParse(json);
    return result.success ? result.data : null;
}

function routeOrderEvent(e: z.infer<typeof orderEvent>): RelayAction[] {
    const data = { orderId: e.orderId, status: e.status, dispatchState: e.dispatchState };
    const actions: RelayAction[] = [];

    const updated = [rooms.order(e.orderId), rooms.user(e.customerId)];
    // The courier who has it now, and the one who just lost it
    for (const courierId of new Set([e.courierId, e.oldCourierId])) {
        if (courierId !== null) {
            updated.push(rooms.user(courierId));
        }
    }

    if (e.oldStatus === 'pending_payment' && e.status === 'placed') {
        // Paid: the first moment the restaurant may see it
        actions.push({ type: 'emit', rooms: [rooms.restaurant(e.restaurantId)], event: 'order.new', data });
    } else if (e.oldStatus !== 'pending_payment') {
        // Already on the board (or just left it): it changed. Never while still unpaid.
        updated.push(rooms.restaurant(e.restaurantId));
    }

    actions.push({ type: 'emit', rooms: updated, event: 'order.updated', data });
    return actions;
}

// Chat: both sides of the conversation, through their inbox rooms (so the inbox badge moves even when the
// chat is not open): the customer, and the restaurant (order chat) or every admin (support chat).
function chatRooms(e: z.infer<typeof messageEvent> | z.infer<typeof conversationEvent>): string[] {
    const staff = e.type === 'support' ? rooms.admins : e.restaurantId ? rooms.restaurant(e.restaurantId) : null;
    return staff ? [rooms.user(e.customerId), staff] : [rooms.user(e.customerId)];
}

// One notification → what to send where. Pure: no I/O, so the rules are unit-tested without Redis.
function routeDbEvent(e: DbEvent): RelayAction[] {
    switch (e.kind) {
        case 'order':
            return routeOrderEvent(e);
        case 'offer':
            // A new offer is created 'pending'; any other status means it ended (accepted, declined, expired, withdrawn)
            return e.status === 'pending'
                ? [{ type: 'emit', rooms: [rooms.user(e.courierId)], event: 'offer.created', data: { offerId: e.offerId, orderId: e.orderId } }]
                : [{ type: 'emit', rooms: [rooms.user(e.courierId)], event: 'offer.closed', data: { offerId: e.offerId, orderId: e.orderId, status: e.status } }];
        case 'position':
            // Only the order room: whoever is watching this order's map. No courier id (tracking never shows it).
            return [{
                type: 'emit',
                rooms: [rooms.order(e.orderId)],
                event: 'courier.position',
                data: { orderId: e.orderId, lat: e.lat, lng: e.lng, headingDeg: e.headingDeg, receivedAt: e.receivedAt },
            }];
        case 'user':
            // Left 'active' (suspended, deleted...): end every live connection of that user, on every instance
            return e.status === 'active' ? [] : [{ type: 'disconnect', rooms: [rooms.user(e.userId)] }];
        case 'message':
            return [{ type: 'emit', rooms: chatRooms(e), event: 'chat.message', data: { conversationId: e.conversationId, seq: e.seq } }];
        case 'conversation':
            return [{ type: 'emit', rooms: chatRooms(e), event: 'chat.updated', data: { conversationId: e.conversationId, status: e.status } }];
    }
}

export { parseDbEvent, routeDbEvent };
export type { DbEvent, RelayAction };