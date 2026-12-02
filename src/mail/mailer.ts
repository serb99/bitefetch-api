import nodemailer, { type Transporter } from 'nodemailer';
import { logger } from '../logger';

interface Mail {
    to: string;
    subject: string;
    text: string;   // always: some clients show only text, and spam filters dislike html-only mail
    html?: string;
}

// MAIL_TRANSPORT=memory (tests): nothing is sent, the mail lands here and the test reads the link from it.
const sentMails: Mail[] = [];

let transporter: Transporter | null = null;

// Created on the first send, not at import: tests (memory) never open an SMTP connection.
function getTransporter(): Transporter {
    if (!transporter) {
        const port = Number(process.env.SMTP_PORT);
        transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port,
            secure: port === 465,                                  // 465 = TLS from the start; 587/1025 = plain, then STARTTLS
            requireTLS: process.env.NODE_ENV === 'production',     // never send the SMTP password in clear in production
            auth: process.env.SMTP_USER
                ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
                : undefined,                                       // Mailpit needs no login
            connectionTimeout: 10_000,
            greetingTimeout: 10_000,
            socketTimeout: 15_000,
        });
    }
    return transporter;
}

async function sendMail(mail: Mail): Promise<void> {
    if (process.env.MAIL_TRANSPORT === 'memory') {
        sentMails.push(mail);     // synchronous: the mail is there before the HTTP response is sent
        return;
    }
    await getTransporter().sendMail({ from: process.env.MAIL_FROM, ...mail });
}

// Called AFTER the commit and NOT awaited: the request does not wait for SMTP (no latency, and the always-202
// endpoints answer in the same time whether the email exists or not). A failure is only logged; the user asks again.
// Never log `mail`: its text holds the token.
function sendMailInBackground(mail: Mail, kind: string): void {
    sendMail(mail).catch((err) => logger.error({ err, kind }, 'Email not sent'));
}

// Tests only
function getSentMails(): readonly Mail[] {
    return sentMails;
}
function clearSentMails(): void {
    sentMails.length = 0;
}

export { sendMail, sendMailInBackground, getSentMails, clearSentMails };
export type { Mail };
