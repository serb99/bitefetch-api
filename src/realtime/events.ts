// Every socket.io event name and its data, both directions. The API types its Server with these,
// and bitefetch-web keeps a copy (like api/orders.ts mirrors the HTTP shapes): a typo in an event
// name then fails the compile instead of silently never firing.

interface OrderNudge {
    orderId: string;
    status: string;
    dispatchState: string;
}

interface CourierPositionEvent {
    orderId: string;
    lat: number;
    lng: number;
    headingDeg: number | null;
    receivedAt: string;   // ISO time the server received it
}

// server → browser (sent by the event relay, see eventRouting.ts)
interface ServerToClientEvents {
    'order.new': (data: OrderNudge) => void;
    'order.updated': (data: OrderNudge) => void;
    'offer.created': (data: { offerId: string; orderId: string }) => void;
    'offer.closed': (data: { offerId: string; orderId: string; status: string }) => void;
    'courier.position': (data: CourierPositionEvent) => void;
    // Chat, to both sides' inbox rooms. A nudge: fetch GET /conversations/:id/messages?afterSeq=<the last
    // seq you have> (also when seq jumps by more than 1: that is a gap to fill, never a reason to skip).
    'chat.message': (data: { conversationId: string; seq: number }) => void;
    'chat.updated': (data: { conversationId: string; status: string }) => void;
}

type WatchResult = { ok: true } | { ok: false; code: 'VALIDATION_ERROR' | 'ORDER_NOT_FOUND' | 'INTERNAL_ERROR' };

// browser → server
interface ClientToServerEvents {
    // Join order:{orderId}; the ack says whether it worked. Rooms are lost on reconnect: send it again on every 'connect'.
    'order.watch': (data: { orderId: string }, ack: (result: WatchResult) => void) => void;
    'order.unwatch': (data: { orderId: string }) => void;
}

export type { ServerToClientEvents, ClientToServerEvents, OrderNudge, CourierPositionEvent, WatchResult };
