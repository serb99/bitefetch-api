import { missingEnv } from './env';

// "fail fast on missing vars": imported by server.ts and worker.ts right after dotenv, BEFORE anything else,
// so a missing variable stops the process with ONE message listing every missing name, instead of a crash in
// whichever module happens to read its variable first (or, for the database, a confusing connection error).
// Tests never import server.ts / worker.ts: tests/helpers/env.ts sets their values.
const missing = missingEnv(process.env);
if (missing.length > 0) {
    // console.error, not the logger: the logger module may itself read variables
    console.error(`Missing environment variables: ${missing.join(', ')}. Copy them from .env.example into .env.`);
    process.exit(1);
}
