import { pool } from '../../helpers/db';
import { createAdmin } from '../../helpers/unhappy';
import { ALWAYS_OPEN } from '../../helpers/catalog';
import { api } from '../../helpers/http';

const tryLogin = (email: string, password: string) => api().post('/sessions').send({ email, password });
import {
    adminGet, adminPost, applicationVersion, auditRows, pendingCourierApplication, pendingOwnerApplication, userRow,
} from '../../helpers/admin';

// Applications queue: approve, reject (design "Account lifecycle").

describe('GET /admin/applications', () => {
    it('lists pending applications oldest first, with the applicant and the restaurant', async () => {
        const admin = await createAdmin();
        const courier = await pendingCourierApplication();
        const owner = await pendingOwnerApplication();

        const res = await adminGet(admin, '/applications');
        expect(res.status).toBe(200);
        expect(res.body.map((a: { id: string }) => a.id)).toEqual([courier.applicationId, owner.applicationId]);
        expect(res.body[0]).toMatchObject({
            role: 'courier', status: 'pending', version: 0, attemptNo: 1, details: { vehicleType: 'scooter' },
            user: { id: courier.user.id, email: courier.user.email, status: 'pending_approval' }, restaurant: null,
        });
        expect(res.body[1].restaurant).toMatchObject({ id: owner.restaurantId, ownerId: null });
    });

    it('?status=approved lists decided ones; a bad status is 400', async () => {
        const admin = await createAdmin();
        expect((await adminGet(admin, '/applications?status=approved')).body).toEqual([]);
        expect((await adminGet(admin, '/applications?status=maybe')).status).toBe(400);
    });
});

describe('approve (A5)', () => {
    it('a courier: application approved, user active, an offline courier profile with the vehicle; audited', async () => {
        const admin = await createAdmin();
        const { user, applicationId } = await pendingCourierApplication({ vehicleType: 'car' });

        const res = await adminPost(admin, `/applications/${applicationId}/approve`, { version: 0 });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ status: 'approved', version: 1, user: { status: 'active' } });

        const profile = (await pool.query(`SELECT vehicle_type, availability FROM courier_profiles WHERE user_id = $1`, [user.id])).rows[0];
        expect(profile).toEqual({ vehicle_type: 'car', availability: 'offline' });
        expect(await auditRows('application.approve')).toEqual([
            expect.objectContaining({ admin_id: admin.id, target_type: 'application', target_id: applicationId }),
        ]);
        // and the courier can log in now
        expect((await tryLogin(user.email, user.password)).status).toBe(201);
    });

    it('an owner: the restaurant gets the owner and the opening hours from the application', async () => {
        const admin = await createAdmin();
        const { user, applicationId, restaurantId } = await pendingOwnerApplication();

        expect((await adminPost(admin, `/applications/${applicationId}/approve`, { version: 0 })).status).toBe(200);
        const r = (await pool.query(`SELECT owner_id::text AS owner_id, opening_hours FROM restaurants WHERE id = $1`, [restaurantId])).rows[0];
        expect(r).toEqual({ owner_id: user.id, opening_hours: ALWAYS_OPEN });
        expect((await userRow(user.id)).status).toBe('active');
    });

    it('409 RESTAURANT_ALREADY_CLAIMED when the restaurant got another owner in the meantime; nothing changes', async () => {
        const admin = await createAdmin();
        const { user, applicationId, restaurantId } = await pendingOwnerApplication();
        const other = await pendingOwnerApplication();
        await pool.query(`UPDATE restaurants SET owner_id = $2, opening_hours = $3::jsonb WHERE id = $1`,
            [restaurantId, other.user.id, JSON.stringify(ALWAYS_OPEN)]);

        const res = await adminPost(admin, `/applications/${applicationId}/approve`, { version: 0 });
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('RESTAURANT_ALREADY_CLAIMED');
        expect((await userRow(user.id)).status).toBe('pending_approval');
        expect(await applicationVersion(applicationId)).toBe(0);
    });

    it('409 USER_NOT_READY while the applicant has not confirmed the email yet', async () => {
        const admin = await createAdmin();
        const { applicationId } = await pendingCourierApplication({ userStatus: 'pending_activation' });
        const res = await adminPost(admin, `/applications/${applicationId}/approve`, { version: 0 });
        expect(res.status).toBe(409);
        expect(res.body.error).toMatchObject({ code: 'USER_NOT_READY', details: { userStatus: 'pending_activation' } });
    });

    it('409 VERSION_CONFLICT with an old version; 409 APPLICATION_CLOSED once decided; 404 for an unknown id', async () => {
        const admin = await createAdmin();
        const { applicationId } = await pendingCourierApplication();
        expect((await adminPost(admin, `/applications/${applicationId}/approve`, { version: 7 })).body.error.code).toBe('VERSION_CONFLICT');
        await adminPost(admin, `/applications/${applicationId}/approve`, { version: 0 });
        const again = await adminPost(admin, `/applications/${applicationId}/approve`, { version: 1 });
        expect(again.status).toBe(409);
        expect(again.body.error).toMatchObject({ code: 'APPLICATION_CLOSED', details: { status: 'approved' } });
        expect((await adminPost(admin, '/applications/999999/approve', { version: 0 })).status).toBe(404);
    });

    it('two admins at the same moment, one approves and one rejects: exactly one wins', async () => {
        const [a, b] = [await createAdmin(), await createAdmin()];
        const { user, applicationId } = await pendingCourierApplication();
        const [approve, reject] = await Promise.all([
            adminPost(a, `/applications/${applicationId}/approve`, { version: 0 }),
            adminPost(b, `/applications/${applicationId}/reject`, { version: 0, reason: 'No documents' }),
        ]);
        expect([approve.status, reject.status].sort()).toEqual([200, 409]);
        const status = (await userRow(user.id)).status;
        expect(status).toBe(approve.status === 200 ? 'active' : 'rejected');
    });
});

describe('reject (A6)', () => {
    it('application rejected with the reason, user rejected (cannot log in); audited', async () => {
        const admin = await createAdmin();
        const { user, applicationId } = await pendingCourierApplication();
        const res = await adminPost(admin, `/applications/${applicationId}/reject`, { version: 0, reason: 'Vehicle papers missing' });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ status: 'rejected', rejectReason: 'Vehicle papers missing', user: { status: 'rejected' } });
        expect((await userRow(user.id)).status_reason).toBe('Vehicle papers missing');
        expect((await tryLogin(user.email, user.password)).status).toBe(403);
        expect(await auditRows('application.reject')).toHaveLength(1);
    });

    it('400 without a reason (3 to 500 characters)', async () => {
        const admin = await createAdmin();
        const { applicationId } = await pendingCourierApplication();
        expect((await adminPost(admin, `/applications/${applicationId}/reject`, { version: 0 })).status).toBe(400);
        expect((await adminPost(admin, `/applications/${applicationId}/reject`, { version: 0, reason: 'no' })).status).toBe(400);
    });
});
