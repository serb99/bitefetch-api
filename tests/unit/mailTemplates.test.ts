import { activationEmail, passwordResetEmail, chatReplyEmail, escapeHtml } from '../../src/mail/templates';

// Pure templates: subject, link in text AND html, and every value in the HTML escaped.
// FRONTEND_URL is http://localhost:8080 (tests/helpers/env.ts).

describe('activationEmail', () => {
    const mail = activationEmail('ana@bitefetch.local', 'tok_ABC-123');

    it('goes to the given address with the activation subject', () => {
        expect(mail.to).toBe('ana@bitefetch.local');
        expect(mail.subject).toBe('Activate your BiteFetch account');
    });

    it('has the link (token after #) in the text and in the html', () => {
        const link = 'http://localhost:8080/activate#token=tok_ABC-123';
        expect(mail.text).toContain(link);
        expect(mail.html).toContain(`href="${link}"`);
        expect(mail.text).toContain('24 hours');
    });
});

describe('passwordResetEmail', () => {
    const mail = passwordResetEmail('bob@bitefetch.local', 'r3set');

    it('has the reset link and the 1 hour expiry', () => {
        expect(mail.to).toBe('bob@bitefetch.local');
        expect(mail.subject).toBe('Reset your BiteFetch password');
        expect(mail.text).toContain('http://localhost:8080/reset-password#token=r3set');
        expect(mail.html).toContain('href="http://localhost:8080/reset-password#token=r3set"');
        expect(mail.text).toContain('1 hour');
    });
});

describe('chatReplyEmail', () => {
    it('an order chat names the order code', () => {
        const mail = chatReplyEmail('ana@bitefetch.local', '42', 'BF-7K2QX');
        expect(mail.subject).toBe('New reply about order BF-7K2QX');
        expect(mail.text).toContain('The restaurant answered you about order BF-7K2QX.');
        expect(mail.text).toContain('http://localhost:8080/chats/42');
        expect(mail.html).toContain('href="http://localhost:8080/chats/42"');
    });

    it('a support chat (no order code) says support', () => {
        const mail = chatReplyEmail('ana@bitefetch.local', '7', null);
        expect(mail.subject).toBe('New reply from BiteFetch support');
        expect(mail.text).toContain('BiteFetch support answered you.');
        expect(mail.text).not.toContain('order');
    });

    it('a value with HTML in it is escaped in the html, kept as is in the text', () => {
        const mail = chatReplyEmail('ana@bitefetch.local', '7', '<b>BF-1</b>');
        expect(mail.html).toContain('&lt;b&gt;BF-1&lt;/b&gt;');
        expect(mail.html).not.toContain('<b>BF-1</b>');
        expect(mail.text).toContain('<b>BF-1</b>');
    });
});

describe('escapeHtml', () => {
    it('escapes the five HTML characters', () => {
        expect(escapeHtml(`<a href="x">Tom & Jerry's</a>`))
            .toBe('&lt;a href=&quot;x&quot;&gt;Tom &amp; Jerry&#39;s&lt;/a&gt;');
    });

    it('escapes & first, so an existing entity is not decoded back', () => {
        expect(escapeHtml('&lt;')).toBe('&amp;lt;');
    });
});

it('every email has a text part and an html part', () => {
    for (const mail of [activationEmail('a@x.y', 't'), passwordResetEmail('a@x.y', 't'), chatReplyEmail('a@x.y', '1', null)]) {
        expect(mail.text.length).toBeGreaterThan(0);
        expect(mail.html).toMatch(/^<!doctype html>/);
    }
});
