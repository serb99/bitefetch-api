import { pool, assertTestDatabase, resetAccountTables } from './db';
import { clearSettingsCache } from '../../src/services/settingsService';
import { closeRateLimitStore } from '../../src/middleware/rateLimitStore';
import { clearSentMails } from '../../src/mail/mailer';

beforeAll(async () => {
    await assertTestDatabase();
    // The checkout guard "a fresh courier within 10 km" is off for the tests: most of them check out with no
    // courier around. tests/integration/unhappy/checkoutCourierGuard switches it on (setSetting) and back.
    await pool.query(`UPDATE platform_settings SET value = '0'::jsonb WHERE key = 'checkout_courier_check'`);
});

beforeEach(async () => {
    await resetAccountTables();
    clearSettingsCache();
    // Mails land in memory (MAIL_TRANSPORT=memory); each test starts with an empty inbox
    // (see lastActivationToken / lastResetToken in ./http).
    clearSentMails();
    jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
    jest.restoreAllMocks();
});

afterAll(async () => {
    // The limiters' Redis client (opened only by files that turn the limits on), or Jest never exits
    await closeRateLimitStore();
    await pool.end();
});
