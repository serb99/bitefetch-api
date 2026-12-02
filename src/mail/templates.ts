import type { Mail } from './mailer';

// Pure: input → Mail. No DB, no sending (unit-testable, and the services stay short).
// The links are built here, so the URL format of every email lives in one file.

function frontendUrl(path: string): string {
    return `${process.env.FRONTEND_URL}${path}`;
}

// Everything that goes into the HTML is escaped, even our own values (order code, URL): one rule, no exceptions.
function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// One paragraph + one button + the link as plain text under it (some clients block buttons).
function layout(intro: string, buttonText: string, link: string, footer: string): string {
    const href = escapeHtml(link);
    return `<!doctype html>
<html><body style="font-family: Arial, sans-serif; color: #222; max-width: 480px; margin: 0 auto; padding: 24px;">
  <h2 style="margin-top: 0;">BiteFetch</h2>
  <p>${escapeHtml(intro)}</p>
  <p><a href="${href}" style="display: inline-block; background: #e4572e; color: #fff; padding: 12px 20px;
     border-radius: 6px; text-decoration: none;">${escapeHtml(buttonText)}</a></p>
  <p style="font-size: 13px; color: #666;">Or open this link: <br><a href="${href}">${href}</a></p>
  <p style="font-size: 13px; color: #666;">${escapeHtml(footer)}</p>
</body></html>`;
}

// The token goes after # (fragment): the browser never sends it to a server, so it is not in nginx access logs.
function activationEmail(to: string, token: string): Mail {
    const link = frontendUrl(`/activate#token=${token}`);
    const intro = 'Welcome to BiteFetch! Confirm your email address to activate your account.';
    const footer = 'The link works once and expires in 24 hours. If you did not sign up, ignore this email.';
    return {
        to,
        subject: 'Activate your BiteFetch account',
        text: `${intro}\n\n${link}\n\n${footer}\n`,
        html: layout(intro, 'Activate my account', link, footer),
    };
}

function passwordResetEmail(to: string, token: string): Mail {
    const link = frontendUrl(`/reset-password#token=${token}`);
    const intro = 'Someone (hopefully you) asked to reset your BiteFetch password.';
    const footer = 'The link works once and expires in 1 hour. If it was not you, ignore this email: your password stays the same.';
    return {
        to,
        subject: 'Reset your BiteFetch password',
        text: `${intro}\n\n${link}\n\n${footer}\n`,
        html: layout(intro, 'Choose a new password', link, footer),
    };
}

// orderCode null = a support chat
function chatReplyEmail(to: string, conversationId: string, orderCode: string | null): Mail {
    const link = frontendUrl(`/chats/${conversationId}`);
    const intro = orderCode
        ? `The restaurant answered you about order ${orderCode}.`
        : 'BiteFetch support answered you.';
    const footer = 'You get this because a reply has been waiting for you for a while.';
    return {
        to,
        subject: orderCode ? `New reply about order ${orderCode}` : 'New reply from BiteFetch support',
        text: `${intro}\n\n${link}\n\n${footer}\n`,
        html: layout(intro, 'Read the reply', link, footer),
    };
}

export { activationEmail, passwordResetEmail, chatReplyEmail, escapeHtml };
