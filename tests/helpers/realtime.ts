import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import jwt from 'jsonwebtoken';
import { Client, type Notification } from 'pg';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import dbConfig from '../../config/database';
import { app } from '../../src/app';
import { createSocketServer, type AppServer } from '../../src/realtime/socketServer';
import type { ClientToServerEvents, ServerToClientEvents, WatchResult } from '../../src/realtime/events';
import type { UserRole } from '../../src/types/auth';

// A real API (Express + socket.io on one HTTP server, random free port) and real socket.io clients.
// Needs Redis (REDIS_URL from .env, the bitefetch-redis container): the socket server uses the Redis adapter.
// Pub/sub channels are global in Redis, so do not run these while the dev WORKER runs: its relay would
// publish dev events into the same channel (rooms like user:1 exist in both databases).

type TestSocket = ClientSocket<ServerToClientEvents, ClientToServerEvents>;

const SID = '00000000-0000-4000-8000-000000000000';
const WAIT_MS = 3000;

interface RealtimeServer {
    url: string;
    io: AppServer;
    close: () => Promise<void>;
}

async function startRealtimeServer(): Promise<RealtimeServer> {
    const httpServer = createServer(app);
    const realtime = await createSocketServer(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const { port } = httpServer.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}`, io: realtime.io, close: realtime.close };
}

// An access token like the API signs, with a chosen lifetime (negative = already expired) or secret
function accessToken(
    user: { id: string; role: UserRole },
    options: { ttlS?: number; secret?: string } = {},
): string {
    const now = Math.floor(Date.now() / 1000);
    return jwt.sign(
        { role: user.role, sid: SID, exp: now + (options.ttlS ?? 900) },
        options.secret ?? (process.env.JWT_SECRET as string),
        { subject: user.id, algorithm: 'HS256' },
    );
}

const openSockets = new Set<TestSocket>();

// A client socket like the web app's (websocket only), with reconnection off so a refusal stays a refusal.
// token undefined → no auth at all.
function newSocket(url: string, token?: string): TestSocket {
    const socket: TestSocket = ioClient(url, {
        path: '/socket.io',
        transports: ['websocket'],
        reconnection: false,
        forceNew: true,
        autoConnect: false,
        auth: token === undefined ? {} : { token },
    });
    openSockets.add(socket);
    return socket;
}

// Resolves with the connected socket; rejects with the handshake refusal (err.message = the code)
function connect(url: string, token?: string): Promise<TestSocket> {
    const socket = newSocket(url, token);
    return new Promise((resolve, reject) => {
        socket.once('connect', () => resolve(socket));
        socket.once('connect_error', (err) => reject(err));
        socket.connect();
    });
}

// The code the server refused the handshake with (fails the test if it connected instead)
async function refusalCode(url: string, token?: string): Promise<{ message: string; code: unknown }> {
    try {
        await connect(url, token);
    } catch (err) {
        const e = err as Error & { data?: { code?: unknown } };
        return { message: e.message, code: e.data?.code };
    }
    throw new Error('expected the handshake to be refused, but it connected');
}

function disconnectAll(): void {
    for (const socket of openSockets) socket.disconnect();
    openSockets.clear();
}

function watch(socket: TestSocket, payload: unknown): Promise<WatchResult> {
    return new Promise((resolve, reject) => {
        // payload is `unknown` on purpose: the tests also send what a broken client could send
        (socket as unknown as { timeout(ms: number): { emit: (...a: unknown[]) => void } })
            .timeout(WAIT_MS)
            .emit('order.watch', payload, (err: Error | null, result: WatchResult) => (err ? reject(err) : resolve(result)));
    });
}

// The rooms of one connected client, read on the server (this instance only: io.local, never over Redis)
async function roomsOf(server: RealtimeServer, socket: TestSocket): Promise<string[]> {
    const sockets = await server.io.local.fetchSockets();
    const found = sockets.find((s) => s.id === socket.id);
    return found ? [...found.rooms].filter((room) => room !== socket.id).sort() : [];
}

// Every `event` a client receives, in order (for "nothing arrived" checks too)
function record<E extends keyof ServerToClientEvents>(socket: TestSocket, event: E): Parameters<ServerToClientEvents[E]>[0][] {
    const seen: Parameters<ServerToClientEvents[E]>[0][] = [];
    (socket as unknown as { on(e: string, fn: (d: unknown) => void): void })
        .on(event, (data) => seen.push(data as Parameters<ServerToClientEvents[E]>[0]));
    return seen;
}

// Waits until `list` has an item matching `match` (polls every 20 ms); fails after WAIT_MS
async function waitFor<T>(list: T[], match: (item: T) => boolean, what = 'event'): Promise<T> {
    const deadline = Date.now() + WAIT_MS;
    while (Date.now() < deadline) {
        const hit = list.find(match);
        if (hit !== undefined) return hit;
        await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timed out waiting for ${what}; got ${JSON.stringify(list)}`);
}

function sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------- the database side (no Redis)

interface DbListener {
    received: Record<string, unknown>[];
    // Sends a marker notification and waits for it: Postgres delivers in commit order, so once the fence
    // is here, every notification committed before it has arrived too (a clean "nothing else came").
    fence: () => Promise<void>;
    close: () => Promise<void>;
}

let fenceSeq = 0;

async function listenDb(): Promise<DbListener> {
    const client = new Client(dbConfig);
    await client.connect();
    const received: Record<string, unknown>[] = [];
    client.on('notification', (message: Notification) => {
        if (message.channel !== 'bf_events' || !message.payload) return;
        try {
            received.push(JSON.parse(message.payload));
        } catch {
            received.push({ raw: message.payload });
        }
    });
    await client.query('LISTEN bf_events');
    return {
        received,
        fence: async () => {
            const marker = `fence-${++fenceSeq}`;
            await client.query(`SELECT pg_notify('bf_events', $1)`, [JSON.stringify({ kind: 'fence', marker })]);
            await waitFor(received, (n) => n.marker === marker, marker);
        },
        close: async () => {
            await client.end();
        },
    };
}

// The notifications of one kind, without the fences
function ofKind(received: Record<string, unknown>[], kind: string): Record<string, unknown>[] {
    return received.filter((n) => n.kind === kind);
}

export {
    startRealtimeServer, accessToken, newSocket, connect, refusalCode, disconnectAll, watch, roomsOf,
    record, waitFor, sleep, listenDb, ofKind, WAIT_MS,
};
export type { RealtimeServer, TestSocket, DbListener };
