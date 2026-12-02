import 'dotenv/config';
import './config/requiredEnv';   // Stop at once, with one message, when a required variable is missing
import { createServer } from 'node:http';
import { app } from './app';
import { pool } from './database/pool';
import { logger } from './logger';
import { createSocketServer } from './realtime/socketServer';
import { closeRateLimitStore } from './middleware/rateLimitStore';

const PORT = Number(process.env.PORT) || 3000;
const SHUTDOWN_TIMEOUT_MS = 10_000;

// HTTP (Express) and WebSockets (socket.io) share one server and one port.
// The time-based jobs run in a separate process: npm run worker (src/worker.ts).
async function main(): Promise<void> {
     const httpServer = createServer(app);
     const realtime = await createSocketServer(httpServer);

     httpServer.listen(PORT, () => {
        logger.info({ port: PORT }, 'API listening (HTTP + socket.io)');
     })

     let shuttingDown = false;
     async function shutdown(signal: string): Promise<void> {
        if (shuttingDown) return;   // a second Ctrl+C while closing: ignore
        shuttingDown = true;
        logger.info({ signal }, 'API shutting down');

        // A hung close must not keep the process alive forever
        const forceExit = setTimeout(() => {
            logger.error('API shutdown timed out, exiting');
            process.exit(1);
        }, SHUTDOWN_TIMEOUT_MS);
        forceExit.unref();

        try {
            await realtime.close();          // sockets, then the HTTP server, then the Redis clients
            await closeRateLimitStore();     // The limiters' Redis client (after HTTP: no request counts any more)
            await pool.end();                // last: requests still finishing may need the database
            process.exit(0);
        } catch (err) {
            logger.error({ err }, 'API shutdown failed');
            process.exit(1);
        }
    }

    process.on('SIGINT', () => void shutdown('SIGINT'));     // Ctrl+C
    process.on('SIGTERM', () => void shutdown('SIGTERM'));   // tsx watch restart, systemd, docker stop
}

main().catch((err: unknown) => {
    logger.error({ err }, 'API failed to start');
    process.exit(1);
});