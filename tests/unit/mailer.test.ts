import nodemailer from 'nodemailer';
import type { Mail } from '../../src/mail/mailer';

// The mailer: memory transport (tests), the SMTP options per env, and the background send that only logs a
// failure, never the mail itself (its text holds the token). nodemailer is mocked: nothing leaves the process.

jest.mock('nodemailer', () => ({ __esModule: true, default: { createTransport: jest.fn() } }));
const createTransport = jest.mocked(nodemailer.createTransport);

const MAIL: Mail = { to: 'ana@bitefetch.local', subject: 'Hi', text: 'secret-token-xyz', html: '<p>x</p>' };
const savedEnv = { ...process.env };

// A fresh mailer module per test: it caches its transporter, and the env decides the options.
function loadMailer() {
    let mod!: typeof import('../../src/mail/mailer');
    let logger!: typeof import('../../src/logger').logger;
    jest.isolateModules(() => {
        mod = require('../../src/mail/mailer');
        logger = require('../../src/logger').logger;
    });
    return { ...mod, logger };
}

function useSmtp(env: Record<string, string | undefined>) {
    process.env.MAIL_TRANSPORT = 'smtp';
    process.env.SMTP_HOST = '127.0.0.1';
    process.env.SMTP_PORT = '1025';
    process.env.MAIL_FROM = 'BiteFetch <no-reply@bitefetch.local>';
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
    Object.assign(process.env, env);
}

let sendMailMock: jest.Mock;

beforeEach(() => {
    sendMailMock = jest.fn().mockResolvedValue({ messageId: 'm1' });
    createTransport.mockReset();
    createTransport.mockReturnValue({ sendMail: sendMailMock } as never);
});

afterEach(() => {
    process.env = { ...savedEnv };
});

describe('memory transport', () => {
    it('keeps the mail, opens no SMTP connection; clearSentMails empties it', async () => {
        const { sendMail, getSentMails, clearSentMails } = loadMailer();
        await sendMail(MAIL);
        expect(getSentMails()).toEqual([MAIL]);
        expect(createTransport).not.toHaveBeenCalled();
        clearSentMails();
        expect(getSentMails()).toEqual([]);
    });

    it('the mail is there synchronously, before anything is awaited', () => {
        const { sendMailInBackground, getSentMails } = loadMailer();
        sendMailInBackground(MAIL, 'activation');
        expect(getSentMails()).toHaveLength(1);
    });
});

describe('smtp transport', () => {
    it('Mailpit (1025, no user): plain, no auth, TLS not required outside production; from = MAIL_FROM', async () => {
        useSmtp({ NODE_ENV: 'development' });
        const { sendMail } = loadMailer();
        await sendMail(MAIL);
        expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({
            host: '127.0.0.1', port: 1025, secure: false, requireTLS: false, auth: undefined,
        }));
        expect(sendMailMock).toHaveBeenCalledWith({ from: 'BiteFetch <no-reply@bitefetch.local>', ...MAIL });
    });

    it('Brevo in production (587 + login): STARTTLS required, auth from SMTP_USER / SMTP_PASS', async () => {
        useSmtp({ NODE_ENV: 'production', SMTP_HOST: 'smtp-relay.brevo.com', SMTP_PORT: '587', SMTP_USER: 'u@x', SMTP_PASS: 'key' });
        const { sendMail } = loadMailer();
        await sendMail(MAIL);
        expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({
            host: 'smtp-relay.brevo.com', port: 587, secure: false, requireTLS: true, auth: { user: 'u@x', pass: 'key' },
        }));
    });

    it('port 465 = TLS from the start', async () => {
        useSmtp({ SMTP_PORT: '465' });
        const { sendMail } = loadMailer();
        await sendMail(MAIL);
        expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({ port: 465, secure: true }));
    });

    it('has timeouts, so a hung server does not keep a send open for minutes', async () => {
        useSmtp({});
        const { sendMail } = loadMailer();
        await sendMail(MAIL);
        expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({
            connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 15_000,
        }));
    });

    it('one transporter for every send (created on the first one)', async () => {
        useSmtp({});
        const { sendMail } = loadMailer();
        expect(createTransport).not.toHaveBeenCalled();
        await sendMail(MAIL);
        await sendMail(MAIL);
        expect(createTransport).toHaveBeenCalledTimes(1);
        expect(sendMailMock).toHaveBeenCalledTimes(2);
    });

    it('sendMail rejects when SMTP fails (the caller decides)', async () => {
        useSmtp({});
        sendMailMock.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:1025'));
        const { sendMail } = loadMailer();
        await expect(sendMail(MAIL)).rejects.toThrow('ECONNREFUSED');
    });
});

describe('sendMailInBackground', () => {
    it('a failed send is logged with the kind, never with the mail (no token in the logs), and does not throw', async () => {
        useSmtp({});
        sendMailMock.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:1025'));
        const { sendMailInBackground, logger } = loadMailer();
        const logged = jest.spyOn(logger, 'error').mockImplementation(() => undefined as never);

        expect(() => sendMailInBackground(MAIL, 'activation')).not.toThrow();
        await new Promise((resolve) => setImmediate(resolve));

        expect(logged).toHaveBeenCalledTimes(1);
        const [fields, message] = logged.mock.calls[0] as unknown as [Record<string, unknown>, string];
        expect(message).toBe('Email not sent');
        expect(fields.kind).toBe('activation');
        expect(JSON.stringify(logged.mock.calls)).not.toContain('secret-token-xyz');
        expect(JSON.stringify(logged.mock.calls)).not.toContain('ana@bitefetch.local');
    });

    it('a successful send logs nothing', async () => {
        useSmtp({});
        const { sendMailInBackground, logger } = loadMailer();
        const logged = jest.spyOn(logger, 'error');
        sendMailInBackground(MAIL, 'activation');
        await new Promise((resolve) => setImmediate(resolve));
        expect(sendMailMock).toHaveBeenCalledTimes(1);
        expect(logged).not.toHaveBeenCalled();
    });
});
