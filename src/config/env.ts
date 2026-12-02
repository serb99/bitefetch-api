// The variables the API and the worker cannot start without (see requiredEnv.ts). Pure, so it is unit-tested.
const REQUIRED_ENV = [
    'DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD',
    'JWT_SECRET',
    'FRONTEND_URL',            // the links in the activation / reset / chat emails
    'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET',
    'REDIS_URL',
    'SMTP_HOST', 'SMTP_PORT', 'MAIL_FROM',   // SMTP_USER / SMTP_PASS optional (Mailpit has no login)
] as const;

// Empty or only spaces counts as missing (a `KEY=` line in .env)
function missingEnv(env: NodeJS.ProcessEnv): string[] {
    return REQUIRED_ENV.filter((name) => (env[name] ?? '').trim() === '');
}

export { REQUIRED_ENV, missingEnv };
