import rateLimit, { ipKeyGenerator, type Options } from 'express-rate-limit';
import { AppError } from '../errors/AppError';
import { logger } from '../logger';
import { RedisRateLimitStore } from './rateLimitStore';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

// `name` becomes part of the Redis key (rl:<name>:<client key>), so two limiters never share a counter.
function limiter(name: string, windowMs: number, limit: number, keyGenerator?: Options['keyGenerator']) {
    return rateLimit({
        windowMs,
        limit,
        standardHeaders: 'draft-7',
        legacyHeaders: false,
        keyGenerator,               // undefined -> the library's default, the client IP
        skip: () => process.env.RATE_LIMIT_DISABLED === 'true',
        // Counters in Redis, shared by every API instance. Redis down → let the request through
        // (and log): an outage of the limiter must not lock everybody out.
        store: new RedisRateLimitStore(name),
        passOnStoreError: true,
        logger: {
            error: (err, message) => logger.error({ err, limiter: name }, message ?? 'Rate limiter error'),
            warn: (err, message) => logger.warn({ err, limiter: name }, message ?? 'Rate limiter warning'),
        },
        // Same JSON error shape as every other error, through the central handler.
        handler: (req, res, next) => {
            next(new AppError(429, 'RATE_LIMITED', 'Too many requests, try again later'));
        },
    });
}

// Limiters run before validate(),
// so without this, "Ana@x.com" and "ana@x.com" would be counted as two different people.
function bodyEmail(body: unknown): string {
    const email = (body as { email?: unknown } | undefined)?.email;
    return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

// 5 attempts per minute per (IP, email): stops guessing one account from one machine.
const ipAndEmailKey: Options['keyGenerator'] = (req) =>
    `${ipKeyGenerator(req.ip ?? '')}|${bodyEmail(req.body)}`;

// 3 reset emails per hour for one address, from anywhere: caps the mail sent to one inbox.
const emailKey: Options['keyGenerator'] = (req) =>
    bodyEmail(req.body) || ipKeyGenerator(req.ip ?? '');

// Chat messages are counted per user (after requireAuth), not per IP: a whole office behind one IP
// can chat, one person cannot flood a restaurant.
const userKey: Options['keyGenerator'] = (req) =>
    req.user ? `user:${req.user.id}` : ipKeyGenerator(req.ip ?? '');

export const signupLimiter = limiter('signup', HOUR, 5);
export const loginLimiter = limiter('login', MINUTE, 5, ipAndEmailKey);
export const passwordResetLimiter = limiter('password-reset', HOUR, 3, emailKey);
export const osmSearchLimiter = limiter('osm-search', 60 * 1000, 20);
export const chatMessageLimiter = limiter('chat-message', MINUTE, 30, userKey);
