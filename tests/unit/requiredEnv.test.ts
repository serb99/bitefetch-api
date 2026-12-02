import { missingEnv, REQUIRED_ENV } from '../../src/config/env';

// The startup check lists every missing variable at once
function fullEnv(): NodeJS.ProcessEnv {
    return Object.fromEntries(REQUIRED_ENV.map((name) => [name, 'x']));
}

describe('missingEnv', () => {
    it('finds nothing when every required variable is set', () => {
        expect(missingEnv(fullEnv())).toEqual([]);
    });

    it('lists every missing one, in the declared order', () => {
        const env = fullEnv();
        delete env.JWT_SECRET;
        delete env.REDIS_URL;
        expect(missingEnv(env)).toEqual(['JWT_SECRET', 'REDIS_URL']);
    });

    it('counts an empty or blank value as missing (a "KEY=" line in .env)', () => {
        expect(missingEnv({ ...fullEnv(), STRIPE_WEBHOOK_SECRET: '', DB_HOST: '   ' })).toEqual(['DB_HOST', 'STRIPE_WEBHOOK_SECRET']);
    });

    it('covers the variables the API and the worker read at startup', () => {
        expect(REQUIRED_ENV).toEqual(expect.arrayContaining(['JWT_SECRET', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'REDIS_URL', 'DB_NAME']));
    });
});
