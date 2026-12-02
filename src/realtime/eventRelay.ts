import { Client, type Notification } from 'pg';
import { Emitter } from '@socket.io/redis-emitter';
import dbConfig from '../../config/database';
import { logger } from '../logger';
import { closeRedis, connectRedis } from './redis';
import { parseDbEvent, routeDbEvent, type RelayAction } from './eventRouting';

const CHANNEL = 'bf_events';
const RETRY_FIRST_MS = 500;
const RETRY_MAX_MS = 10_000;

interface RelayStats {
    received: number;          // notifications that arrived
    skipped: number;           // bad JSON / unknown shape
    failed: number;            // threw while routing or emitting
    lastEventAt: Date | null;
    listening: boolean;        // false while the database connection is being re-established
}

interface EventRelay {
    stats: RelayStats;
    stop: () => Promise<void>;
}

// Postgres → Redis: LISTEN on 'bf_events', turn each notification into socket.io emits (eventRouting),
// publish them with the redis-emitter. Runs in the worker only: exactly one relay, so each event goes out once.
async function startEventRelay(): Promise<EventRelay> {
    const redis = await connectRedis('relay');
    const emitter = new Emitter(redis);

    const stats: RelayStats = { received: 0, skipped: 0, failed: 0, lastEventAt: null, listening: false };
    let client: Client | null = null;   // the LISTEN connection while it is alive
    let stopping = false;
    let attempt = 0;
    let retryTimer: NodeJS.Timeout | undefined;

    function apply(action: RelayAction): void {
        if (action.type === 'emit') {
            emitter.to(action.rooms).emit(action.event, action.data);
        } else {
            emitter.to(action.rooms).disconnectSockets(true);
        }
    }

    // Called by pg for every notification. Must never throw: an error escaping an event
    // listener would end the whole worker (and with it every job).
    function onNotification(message: Notification): void {
        if (stopping || message.channel !== CHANNEL || !message.payload) {
            return;
        }
        stats.received += 1;
        stats.lastEventAt = new Date();
        try {
            const event = parseDbEvent(message.payload);
            if (event === null) {
                stats.skipped += 1;
                logger.warn({ payload: message.payload.slice(0, 200) }, 'Event relay: unknown payload skipped');
                return;
            }
            for (const action of routeDbEvent(event)) {
                apply(action);
            }
        } catch (err) {
            stats.failed += 1;
            logger.error({ err }, 'Event relay: could not handle a notification');
        }
    }

    // A dedicated connection, not one from the pool: LISTEN belongs to one session, and the pool
    // hands connections out and takes them back (a listener there would vanish or listen for nobody).
    async function connect(): Promise<void> {
        const next = new Client(dbConfig);
        next.on('notification', onNotification);
        next.on('error', (err) => onLost(next, err));   // required: an 'error' with no listener crashes the process
        next.on('end', () => onLost(next));
        await next.connect();
        await next.query(`LISTEN ${CHANNEL}`);
        client = next;
        attempt = 0;
        stats.listening = true;
    }

    // 'error' and 'end' can both fire for one broken connection: only the first one acts
    function onLost(dead: Client, err?: Error): void {
        if (stopping || dead !== client) {
            return;
        }
        client = null;
        stats.listening = false;
        logger.error({ err }, 'Event relay: database connection lost, reconnecting (events are missed until then)');
        dead.removeAllListeners('notification');
        dead.end().catch(() => {});
        scheduleRetry();
    }

    function scheduleRetry(): void {
        const delayMs = Math.min(RETRY_FIRST_MS * 2 ** attempt, RETRY_MAX_MS);
        attempt += 1;
        retryTimer = setTimeout(() => {
            connect().then(
                () => logger.info('Event relay: listening again'),
                (err: unknown) => {
                    logger.error({ err, attempt }, 'Event relay: reconnect failed');
                    if (!stopping) scheduleRetry();
                },
            );
        }, delayMs);
    }

    // At startup a failure is a setup problem: throw, so the worker does not start half-working
    await connect();
    logger.info({ channel: CHANNEL }, 'Event relay listening');

    return {
        stats,
        // Order matters: stop listening first, so nothing is emitted after Redis is closed
        // (the emitter does not wait for its PUBLISH; on a closed client that would be an unhandled rejection).
        stop: async () => {
            stopping = true;
            clearTimeout(retryTimer);
            const current = client;
            client = null;
            stats.listening = false;
            if (current) {
                await current.end().catch(() => {});
            }
            await closeRedis([redis]);
        },
    };
}

export { startEventRelay };
export type { EventRelay, RelayStats };
