import type { Server as HttpServer } from 'node:http';
import jwt, { TokenExpiredError } from 'jsonwebtoken';
import { Server, type DefaultEventsMap, type ExtendedError, type Socket } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { z } from 'zod';
import { pool } from '../database/pool';
import { logger } from '../logger';
import { verifyAccessToken, type AccessClaims } from '../utils/jwt';
import { closeRedis, connectRedis } from './redis';
import { rooms } from './rooms';
import type { ClientToServerEvents, ServerToClientEvents, WatchResult } from './events';

// What we remember per socket, set once in the handshake middleware
interface SocketData {
    user: AccessClaims;
    tokenExpiresAt: number;    // ms epoch, from the token's exp (the expiry timer starts once connected)
    restaurantIds: string[];   // owners: their restaurants; empty for everyone else
}

type AppServer = Server<ClientToServerEvents, ServerToClientEvents, DefaultEventsMap, SocketData>;
type AppSocket = Socket<ClientToServerEvents, ServerToClientEvents, DefaultEventsMap, SocketData>;

function handshakeError(code: string): ExtendedError {
    const err: ExtendedError = new Error(code);
    err.data = { code };
    return err;
}

// Step 1 of the handshake: a valid access token (the same check as requireAuth)
function checkToken(socket: AppSocket, next: (err?: ExtendedError) => void): void {
    const token: unknown = socket.handshake.auth?.token;
    if (typeof token !== 'string' || token === '') {
        next(handshakeError('UNAUTHENTICATED'));
        return;
    }
    try {
        socket.data.user = verifyAccessToken(token);
    } catch (err) {
        next(handshakeError(err instanceof TokenExpiredError ? 'ACCESS_TOKEN_EXPIRED' : 'UNAUTHENTICATED'));
        return;
    }

    // Only remembered here: the timer starts in disconnectAtTokenExpiry, after the WHOLE handshake passed.
    // (Started here, a handshake refused later by loadAccount never connects, never fires 'disconnect', and the
    // timer would hold the socket for up to 15 min: the bug the tests found.)
    const { exp } = jwt.decode(token) as { exp: number };
    socket.data.tokenExpiresAt = exp * 1000;

    next();
}

// The socket lives no longer than its token: at expiry the server disconnects it and the browser
// reconnects with a fresh one. So a logout or a suspension ends the live updates within 15 min,
// like the HTTP API (a suspension even at once, through the users trigger, in the relay).
function disconnectAtTokenExpiry(socket: AppSocket): void {
    const timer = setTimeout(() => socket.disconnect(true), Math.max(0, socket.data.tokenExpiresAt - Date.now()));
    socket.on('disconnect', () => clearTimeout(timer));
}

async function loadAccount(socket: AppSocket, next: (err?: ExtendedError) => void): Promise<void> {
    try {
        const { rows } = await pool.query<{ status: string; restaurantIds: string[] }>(
            `SELECT u.status,
                    COALESCE(array_agg(r.id::text) FILTER (WHERE r.id IS NOT NULL), '{}') AS "restaurantIds"
             FROM users u
             LEFT JOIN restaurants r ON r.owner_id = u.id
             WHERE u.id = $1
             GROUP BY u.status`,
            [socket.data.user.id],
        );
        const account = rows[0];
        if (!account || account.status !== 'active') {
            next(handshakeError('ACCOUNT_NOT_ACTIVE'));
            return;
        }
        socket.data.restaurantIds = account.restaurantIds;
        next();
    } catch (err) {
        // A rejected promise here would be an unhandled rejection: catch it, refuse this one socket
        logger.error({ err }, 'Socket handshake failed');
        next(handshakeError('INTERNAL_ERROR'));
    }
}

function joinOwnRooms(socket: AppSocket): void {
    const { user, restaurantIds } = socket.data;
    const joined = [rooms.user(user.id)];
    if (user.role === 'restaurant_owner') {
        joined.push(...restaurantIds.map(rooms.restaurant));
    }
    if (user.role === 'admin') {
        joined.push(rooms.admins);
    }
    void socket.join(joined);
    logger.debug({ userId: user.id, socketId: socket.id, rooms: joined }, 'Socket connected');
}

const watchPayload = z.object({ orderId: z.string().regex(/^\d+$/) });

// The same rule as GET /orders/:id: a customer only for their own order (else "not found", never "forbidden",
// so nobody can probe which order ids exist). Admins may watch any order (their order page).
async function canWatchOrder(user: AccessClaims, orderId: string): Promise<boolean> {
    if (user.role === 'admin') {
        const { rowCount } = await pool.query('SELECT 1 FROM orders WHERE id = $1', [orderId]);
        return rowCount === 1;
    }
    if (user.role !== 'customer') {
        return false;   // owners have restaurant:{id}, couriers user:{id}; they do not need an order room
    }
    const { rowCount } = await pool.query('SELECT 1 FROM orders WHERE id = $1 AND customer_id = $2', [orderId, user.id]);
    return rowCount === 1;
}

// The handlers each socket gets right after connecting.
function registerOrderWatch(socket: AppSocket): void {
    socket.on('order.watch', (payload, ack) => {
        // The browser may forget the callback: never call something that is not a function
        const reply = (result: WatchResult): void => {
            if (typeof ack === 'function') ack(result);
        };
        // async work inside an event listener: every error must be caught here, or it is an
        // unhandled rejection, and that ends the API process
        void (async () => {
            try {
                const parsed = watchPayload.safeParse(payload);
                if (!parsed.success) {
                    reply({ ok: false, code: 'VALIDATION_ERROR' });
                    return;
                }
                if (!(await canWatchOrder(socket.data.user, parsed.data.orderId))) {
                    reply({ ok: false, code: 'ORDER_NOT_FOUND' });
                    return;
                }
                await socket.join(rooms.order(parsed.data.orderId));
                reply({ ok: true });
            } catch (err) {
                logger.error({ err, userId: socket.data.user.id }, 'order.watch failed');
                reply({ ok: false, code: 'INTERNAL_ERROR' });
            }
        })();
    });

    socket.on('order.unwatch', (payload) => {
        const parsed = watchPayload.safeParse(payload);
        if (parsed.success) {
            void socket.leave(rooms.order(parsed.data.orderId));   // leaving needs no check: it only removes access
        }
    });
}

// Creates the socket.io server on the API's HTTP server. Redis must be reachable (fails fast otherwise).
async function createSocketServer(httpServer: HttpServer): Promise<{ io: AppServer; close: () => Promise<void> }> {
    const pubClient = await connectRedis('socket-pub');
    const subClient = await connectRedis('socket-sub');

    const io: AppServer = new Server(httpServer, {
        path: '/socket.io',
        serveClient: false,   
        adapter: createAdapter(pubClient, subClient),
    });

    io.use(checkToken);
    io.use((socket, next) => void loadAccount(socket, next));
    io.on('connection', (socket) => {
        disconnectAtTokenExpiry(socket);
        joinOwnRooms(socket);
        registerOrderWatch(socket);
    });

    return {
        io,
        // Shutdown: disconnects every socket (browsers reconnect to another instance or after the restart),
        // closes the HTTP server too (io.close does that), then the two Redis clients.
        close: async () => {
            await io.close();
            await closeRedis([pubClient, subClient]);
        },
    };
}

export { createSocketServer };
export type { AppServer, AppSocket };