import type { ClientRateLimitInfo, Options, Store } from 'express-rate-limit';
import { closeRedis, connectRedis, type RedisClient } from '../realtime/redis';

// The rate-limit counters live in Redis instead of each API process's memory.
// - Shared by every API instance: "5 logins per minute" stays 5, not 5 per instance.
// - They survive an API restart (a restart no longer resets every limit).
// - Each counter is one key with an expiry: rl:login:<ip>|<email> = 3, gone by itself after the window.
//
// The Redis client is created on first use, not at import: the limiters are built when the routes are
// imported (also in tests, where they are skipped), and Redis must not be needed just to import the app.
// If Redis is down, the limiters let requests through (passOnStoreError in rateLimits.ts) and log it:
// an outage must not lock everybody out of logging in.

let clientPromise: Promise<RedisClient> | null = null;

function redis(): Promise<RedisClient> {
    if (!clientPromise) {
        clientPromise = connectRedis('rate-limit').catch((err: unknown) => {
            clientPromise = null;   // the next request tries again
            throw err;
        });
    }
    return clientPromise;
}

// RATE_LIMIT_PREFIX: the tests give every test file its own prefix, so counters from an earlier run
// (or another file) never count against this one, like the old per-process memory store.
function keyPrefix(): string {
    return process.env.RATE_LIMIT_PREFIX ?? 'rl';
}

class RedisRateLimitStore implements Store {
    localKeys = false;   // shared across processes
    prefix: string;
    private windowMs = 60_000;

    constructor(name: string) {
        this.prefix = `${keyPrefix()}:${name}:`;
    }

    init(options: Options): void {
        this.windowMs = options.windowMs;
    }

    private key(key: string): string {
        return this.prefix + key;
    }

    // One round trip: count the hit, start the window on the first hit only (NX), read what is left of it.
    // A fixed window: the counter starts with the first request and disappears windowMs later.
    async increment(key: string): Promise<ClientRateLimitInfo> {
        const client = await redis();
        const k = this.key(key);
        const [hits, , ttlMs] = await client.multi().incr(k).pExpire(k, this.windowMs, 'NX').pTTL(k).exec();
        const msLeft = Number(ttlMs) > 0 ? Number(ttlMs) : this.windowMs;
        return { totalHits: Number(hits), resetTime: new Date(Date.now() + msLeft) };
    }

    async decrement(key: string): Promise<void> {
        await (await redis()).decr(this.key(key));
    }

    async resetKey(key: string): Promise<void> {
        await (await redis()).del(this.key(key));
    }
}

// Graceful shutdown (server.ts) and the tests (setupDb): only if a limiter ever opened it
async function closeRateLimitStore(): Promise<void> {
    if (!clientPromise) return;
    const pending = clientPromise;
    clientPromise = null;
    try {
        await closeRedis([await pending]);
    } catch {
        // it never connected: nothing to close
    }
}

export { RedisRateLimitStore, closeRateLimitStore };
