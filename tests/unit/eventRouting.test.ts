import { parseDbEvent, routeDbEvent, type DbEvent, type RelayAction } from '../../src/realtime/eventRouting';

// The relay's rules, without Postgres or Redis. A notification (the triggers' JSON) → what to send where.

function orderEvent(overrides: Partial<Extract<DbEvent, { kind: 'order' }>> = {}): DbEvent {
    return {
        kind: 'order', orderId: '42', customerId: '7', restaurantId: '1', courierId: null, oldCourierId: null,
        status: 'accepted', oldStatus: 'placed', dispatchState: 'not_started', ...overrides,
    };
}

function emits(actions: RelayAction[]) {
    return actions.map((a) => (a.type === 'emit' ? { event: a.event, rooms: [...a.rooms].sort(), data: a.data } : a));
}

describe('parseDbEvent', () => {
    it('accepts each of the four kinds as the triggers send them', () => {
        const payloads = [
            JSON.stringify(orderEvent()),
            JSON.stringify({ kind: 'offer', offerId: '15', orderId: '42', courierId: '9', status: 'pending' }),
            JSON.stringify({ kind: 'position', orderId: '42', courierId: '9', lat: 45.6, lng: 25.5, headingDeg: null,
                             receivedAt: '2026-11-26T21:15:02.114+02:00' }),
            JSON.stringify({ kind: 'user', userId: '9', status: 'suspended' }),
        ];
        for (const payload of payloads) {
            expect(parseDbEvent(payload)).toEqual(JSON.parse(payload));
        }
    });

    it.each([
        ['not JSON', 'hello'],
        ['an unknown kind', JSON.stringify({ kind: 'fence', marker: 'x' })],
        ['a missing field', JSON.stringify({ kind: 'user', userId: '9' })],
        ['a numeric id (ids are text)', JSON.stringify({ kind: 'user', userId: 9, status: 'active' })],
        ['an id that is not digits', JSON.stringify({ kind: 'user', userId: '9; DROP', status: 'active' })],
        ['null', 'null'],
    ])('returns null for %s (the relay skips it, never throws)', (_what, payload) => {
        expect(parseDbEvent(payload)).toBeNull();
    });
});

describe('routeDbEvent: orders', () => {
    it('paid (pending_payment → placed): order.new to the restaurant, order.updated to the order room and the customer', () => {
        const actions = emits(routeDbEvent(orderEvent({ oldStatus: 'pending_payment', status: 'placed' })));
        expect(actions).toEqual([
            { event: 'order.new', rooms: ['restaurant:1'], data: { orderId: '42', status: 'placed', dispatchState: 'not_started' } },
            { event: 'order.updated', rooms: ['order:42', 'user:7'], data: { orderId: '42', status: 'placed', dispatchState: 'not_started' } },
        ]);
    });

    it('a change after payment: one order.updated, restaurant included', () => {
        const actions = emits(routeDbEvent(orderEvent()));
        expect(actions).toEqual([
            { event: 'order.updated', rooms: ['order:42', 'restaurant:1', 'user:7'], data: { orderId: '42', status: 'accepted', dispatchState: 'not_started' } },
        ]);
    });

    it('still unpaid (a declined card, an expiry): never the restaurant', () => {
        for (const status of ['pending_payment', 'expired', 'cancelled']) {
            const actions = emits(routeDbEvent(orderEvent({ oldStatus: 'pending_payment', status })));
            expect(actions).toHaveLength(1);
            expect(actions[0]).toMatchObject({ event: 'order.updated', rooms: ['order:42', 'user:7'] });
        }
    });

    it('a courier assigned: that courier hears it too', () => {
        const [action] = emits(routeDbEvent(orderEvent({ courierId: '9', dispatchState: 'assigned' })));
        expect(action).toMatchObject({ rooms: ['order:42', 'restaurant:1', 'user:7', 'user:9'] });
    });

    it('a courier removed (admin reassign): the old courier hears it, once', () => {
        const [action] = emits(routeDbEvent(orderEvent({ courierId: null, oldCourierId: '9', dispatchState: 'searching' })));
        expect(action).toMatchObject({ rooms: ['order:42', 'restaurant:1', 'user:7', 'user:9'] });
    });

    it('the same courier before and after: one room for them, not two', () => {
        const [action] = emits(routeDbEvent(orderEvent({ courierId: '9', oldCourierId: '9', status: 'picked_up', oldStatus: 'ready_for_pickup' })));
        const rooms = (action as { rooms: string[] }).rooms;
        expect(rooms.filter((r) => r === 'user:9')).toHaveLength(1);
    });

    it('sends only orderId, status and dispatchState (no customer, restaurant or courier ids)', () => {
        for (const action of routeDbEvent(orderEvent({ courierId: '9', oldCourierId: '8' }))) {
            expect(action.type).toBe('emit');
            if (action.type === 'emit') expect(Object.keys(action.data).sort()).toEqual(['dispatchState', 'orderId', 'status']);
        }
    });
});

describe('routeDbEvent: offers, positions, users', () => {
    it('a new pending offer: offer.created to that courier only', () => {
        const actions = emits(routeDbEvent({ kind: 'offer', offerId: '15', orderId: '42', courierId: '9', status: 'pending' }));
        expect(actions).toEqual([{ event: 'offer.created', rooms: ['user:9'], data: { offerId: '15', orderId: '42' } }]);
    });

    it.each(['accepted', 'declined', 'expired', 'withdrawn'])('an offer that became %s: offer.closed with the status', (status) => {
        const actions = emits(routeDbEvent({ kind: 'offer', offerId: '15', orderId: '42', courierId: '9', status }));
        expect(actions).toEqual([{ event: 'offer.closed', rooms: ['user:9'], data: { offerId: '15', orderId: '42', status } }]);
    });

    it('a position: courier.position to the order room only, with the position and without the courier id', () => {
        const actions = emits(routeDbEvent({
            kind: 'position', orderId: '42', courierId: '9', lat: 45.6, lng: 25.5, headingDeg: 90, receivedAt: '2026-11-26T21:00:00Z',
        }));
        expect(actions).toEqual([{
            event: 'courier.position', rooms: ['order:42'],
            data: { orderId: '42', lat: 45.6, lng: 25.5, headingDeg: 90, receivedAt: '2026-11-26T21:00:00Z' },
        }]);
    });

    it.each(['suspended', 'deleted', 'rejected'])('a user who became %s: disconnect every socket of that user', (status) => {
        expect(routeDbEvent({ kind: 'user', userId: '9', status })).toEqual([{ type: 'disconnect', rooms: ['user:9'] }]);
    });

    it('a user who became active: nothing', () => {
        expect(routeDbEvent({ kind: 'user', userId: '9', status: 'active' })).toEqual([]);
    });
});

describe('routeDbEvent: chat (M10b)', () => {
    const order = { conversationId: '5', type: 'order' as const, customerId: '7', restaurantId: '1' };
    const support = { conversationId: '6', type: 'support' as const, customerId: '7', restaurantId: null };

    it('an order chat message: chat.message {conversationId, seq} to the customer and the restaurant, no body', () => {
        expect(emits(routeDbEvent({ kind: 'message', ...order, seq: 3, senderRole: 'customer' }))).toEqual([
            { event: 'chat.message', rooms: ['restaurant:1', 'user:7'], data: { conversationId: '5', seq: 3 } },
        ]);
    });

    it('a support chat message: to the customer and every admin', () => {
        expect(emits(routeDbEvent({ kind: 'message', ...support, seq: 1, senderRole: 'customer' }))).toEqual([
            { event: 'chat.message', rooms: ['admins', 'user:7'], data: { conversationId: '6', seq: 1 } },
        ]);
    });

    it('a system line (no sender) is routed like any message', () => {
        expect(emits(routeDbEvent({ kind: 'message', ...order, seq: 4, senderRole: null }))[0]).toMatchObject({ event: 'chat.message' });
    });

    it('a status change: chat.updated {conversationId, status} to both sides', () => {
        expect(emits(routeDbEvent({ kind: 'conversation', ...support, status: 'resolved' }))).toEqual([
            { event: 'chat.updated', rooms: ['admins', 'user:7'], data: { conversationId: '6', status: 'resolved' } },
        ]);
    });

    it('parses the chat payloads as the triggers send them, and refuses an unknown chat type', () => {
        expect(parseDbEvent(JSON.stringify({ kind: 'message', ...order, seq: 3, senderRole: 'customer' }))).not.toBeNull();
        expect(parseDbEvent(JSON.stringify({ kind: 'conversation', ...support, status: 'closed' }))).not.toBeNull();
        expect(parseDbEvent(JSON.stringify({ kind: 'message', ...order, type: 'courier', seq: 1, senderRole: null }))).toBeNull();
        expect(parseDbEvent(JSON.stringify({ kind: 'message', ...order, seq: 0, senderRole: null }))).toBeNull();
    });
});
