import { Router } from 'express';
import { requireAuth } from '../middleware/requireAuth';
import { requireRole } from '../middleware/requireRole';
import { requireLiveSession } from '../middleware/requireLiveSession';
import { validate } from '../middleware/validate';
import { validateIdParam } from '../middleware/validateIdParam';
import { adminReasonSchema, adminVersionSchema } from '../schemas/adminSchema';
import {
    getAdminOrderHandler,
    adminCancelOrderHandler,
    adminMarkPickedUpHandler,
    adminMarkDeliveredHandler,
    retryDispatchHandler,
    reassignCourierHandler,
    approveCancelRequestHandler,
    rejectCancelRequestHandler
} from '../controllers/adminOrderController';

import { resolveIncidentSchema, updateSettingSchema, versionAndReasonSchema, versionOnlySchema } from '../schemas/adminToolsSchema';
import {
    listApplicationsHandler, getApplicationHandler, approveApplicationHandler, rejectApplicationHandler,
    listUsersHandler, getUserHandler, suspendUserHandler, reactivateUserHandler, deleteUserHandler,
    listOrdersHandler, listIncidentsHandler, resolveIncidentHandler, listCancelRequestsHandler, retryCaptureHandler,
    liveCouriersHandler, listSettingsHandler, updateSettingHandler, orderChatHandler,
} from '../controllers/adminToolsController';

const router = Router();

// The access token lives 15 min: an admin who was suspended or logged out must stop at once,
// so every admin request re-checks the account and the session in the database.
router.use(requireAuth, requireRole('admin'), requireLiveSession);

router.get('/orders/:id', validateIdParam, getAdminOrderHandler);
router.post('/orders/:id/cancel', validateIdParam, validate(adminReasonSchema), adminCancelOrderHandler);
router.post('/orders/:id/mark-picked-up', validateIdParam, validate(adminReasonSchema), adminMarkPickedUpHandler);
router.post('/orders/:id/mark-delivered', validateIdParam, validate(adminReasonSchema), adminMarkDeliveredHandler);
router.post('/orders/:id/retry-dispatch', validateIdParam, validate(adminVersionSchema), retryDispatchHandler);
router.post('/orders/:id/reassign-courier', validateIdParam, validate(adminReasonSchema), reassignCourierHandler);

router.post('/cancel-requests/:id/approve', validateIdParam, validate(adminVersionSchema), approveCancelRequestHandler);
router.post('/cancel-requests/:id/reject', validateIdParam, validate(adminVersionSchema), rejectCancelRequestHandler);

// ---------------------------------------------------------------- admin tooling
router.get('/orders', listOrdersHandler);
router.post('/orders/:id/retry-capture', validateIdParam, validate(versionOnlySchema), retryCaptureHandler);
router.get('/orders/:id/chat', validateIdParam, orderChatHandler);   // Read-only, audited
router.get('/cancel-requests', listCancelRequestsHandler);

router.get('/applications', listApplicationsHandler);
router.get('/applications/:id', validateIdParam, getApplicationHandler);
router.post('/applications/:id/approve', validateIdParam, validate(versionOnlySchema), approveApplicationHandler);
router.post('/applications/:id/reject', validateIdParam, validate(versionAndReasonSchema), rejectApplicationHandler);

router.get('/users', listUsersHandler);
router.get('/users/:id', validateIdParam, getUserHandler);
router.post('/users/:id/suspend', validateIdParam, validate(versionAndReasonSchema), suspendUserHandler);
router.post('/users/:id/reactivate', validateIdParam, validate(versionOnlySchema), reactivateUserHandler);
router.post('/users/:id/delete', validateIdParam, validate(versionAndReasonSchema), deleteUserHandler);

router.get('/incidents', listIncidentsHandler);
router.post('/incidents/:id/resolve', validateIdParam, validate(resolveIncidentSchema), resolveIncidentHandler);

router.get('/settings', listSettingsHandler);
router.put('/settings/:key', validate(updateSettingSchema), updateSettingHandler);

// Future idea #1: every online courier, for the fleet map (polled every 5 s by the admin page)
router.get('/couriers/live', liveCouriersHandler);

export { router as adminRoutes };
