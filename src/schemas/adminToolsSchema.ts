import { z } from 'zod';

// Admin tooling. Every state change sends the `version` the admin saw (optimistic locking, like the single-order admin actions):
// someone else changed it in between → 409 VERSION_CONFLICT instead of silently overwriting.

const version = z.number().int().min(0);
const reason = z.string().trim().min(3).max(500);

export const versionOnlySchema = z.object({ version }).strict();
export const versionAndReasonSchema = z.object({ version, reason }).strict();

// POST /admin/incidents/:id/resolve: what was decided (refund, warned the courier, nothing to do...)
export const resolveIncidentSchema = z.object({ note: reason }).strict();

// PUT /admin/settings/:key: every platform setting is a number (the ranges are per key, in the service)
export const updateSettingSchema = z.object({ value: z.number().finite() }).strict();

const limit = z.coerce.number().int().min(1).max(100).default(50);

export const listApplicationsQuery = z.object({
    status: z.enum(['pending', 'approved', 'rejected']).default('pending'),
    limit,
});

export const listUsersQuery = z.object({
    role: z.enum(['customer', 'restaurant_owner', 'courier', 'admin']).optional(),
    status: z.enum(['pending_activation', 'pending_approval', 'active', 'suspended', 'rejected', 'deleted']).optional(),
    q: z.string().trim().min(1).max(100).optional(),   // part of the email or the name
    limit,
});

export const listIncidentsQuery = z.object({
    state: z.enum(['open', 'resolved', 'all']).default('open'),
    type: z.enum(['no_courier', 'capture_failed', 'restaurant_unresponsive', 'kitchen_late', 'courier_problem', 'delivery_overdue']).optional(),
    limit,
});

export const listCancelRequestsQuery = z.object({
    status: z.enum(['pending', 'approved', 'rejected', 'superseded']).default('pending'),
    limit,
});

export const listOrdersQuery = z.object({
    status: z.enum(['pending_payment', 'placed', 'accepted', 'ready_for_pickup', 'picked_up', 'delivered', 'cancelled', 'rejected', 'expired']).optional(),
    code: z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{2,12}$/).optional(),   // BF-7K3Q9 or a part of it
    limit,
});

export type VersionOnlyBody = z.infer<typeof versionOnlySchema>;
export type VersionAndReasonBody = z.infer<typeof versionAndReasonSchema>;
