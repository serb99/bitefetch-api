import { createClient } from 'redis';
import { logger } from '../logger';

type RedisClient = ReturnType<typeof createClient>;

function redisUrl(): string {
    const url = process.env.REDIS_URL;
    if (!url) {
        throw new Error('REDIS_URL is not set');
    }
    return url;
}

// One connected Redis client. `name` (e.g. 'socket-pub') goes into every log line.
// a lost connection is retried forever (100 ms, 200 ms, 400 ms ... at most 3 s),
async function connectRedis(name: string): Promise<RedisClient> {
    let wasReady = false;   // false until the first successful connection
    let down = false;       // log a lost connection once, not on every retry

    const client: RedisClient = createClient({
        url: redisUrl(),
        socket: {
            connectTimeout: 5000,
            reconnectStrategy: (retries, cause) => {
                if (!wasReady) {
                    return new Error(`Redis is not reachable (${name}): ${cause.message}`);   // stop: connect() rejects
                }
                return Math.min(100 * 2 ** retries, 3000);   // wait this many ms, then try again
            },
        },
    });

    // Required: node-redis emits 'error' when the connection drops. An 'error' event with
    // no listener is thrown by Node, and that would end the whole process.
    client.on('error', (err: Error) => {
        if (wasReady && !down) {
            down = true;
            logger.error({ err, redis: name }, 'Redis connection lost, reconnecting');
        }
    });
    client.on('ready', () => {
        if (down) {
            logger.info({ redis: name }, 'Redis connection back');
        }
        wasReady = true;
        down = false;
    });

    await client.connect();
    return client;
}

// For graceful shutdown: QUIT lets Redis finish what was already sent, then closes.
async function closeRedis(clients: RedisClient[]): Promise<void> {
    await Promise.allSettled(clients.map((client) => (client.isOpen ? client.quit() : Promise.resolve())));
}

export { connectRedis, closeRedis };
export type { RedisClient };