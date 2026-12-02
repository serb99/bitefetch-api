import { api, lastActivationToken } from '../../helpers/http';
import { createUser } from '../../helpers/users';
import { getSentMails } from '../../../src/mail/mailer';

// POST /account-activations/resend { email }.
// Always 202 with the same message: nobody can find out which emails have an account.


function resend(email: string) {
    return api().post('/account-activations/resend').send({ email });
}

it('a pending account gets a new link that works; the old one stops working', async () => {
    const signup = await api().post('/customers').send({ email: 'late@example.com', password: 'Str0ngPassw0rd', fullName: 'Late Person' });
    expect(signup.status).toBe(201);
    const oldToken = lastActivationToken();

    const res = await resend('LATE@example.com');
    expect(res.status).toBe(202);
    const newToken = lastActivationToken();
    expect(newToken).not.toBe(oldToken);

    expect((await api().post('/account-activations').send({ token: oldToken })).status).toBe(400);
    expect((await api().post('/account-activations').send({ token: newToken })).body.status).toBe('active');
});

it('the same 202 for an unknown email and an active account, and no mail is sent', async () => {
    const active = await createUser();
    const before = getSentMails().length;
    const unknown = await resend('nobody@example.com');
    const known = await resend(active.email);
    expect(unknown.status).toBe(202);
    expect(known.status).toBe(202);
    expect(known.body).toEqual(unknown.body);
    expect(getSentMails().length).toBe(before);
});

it('400 for a missing or malformed email', async () => {
    expect((await api().post('/account-activations/resend').send({})).status).toBe(400);
    expect((await resend('not-an-email')).status).toBe(400);
});
