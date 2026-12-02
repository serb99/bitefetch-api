import { Router } from 'express';
import { validate } from '../middleware/validate';
import { customerSignupSchema, ownerSignupSchema, courierSignupSchema } from '../schemas/signupSchema';
import { activateSchema, resendActivationSchema } from '../schemas/activateAccountSchema';
import { deleteAccountSchema, reapplySchema } from '../schemas/accountLifecycleSchema';
import {
    signupCustomerHandler, signupOwnerHandler, signupCourierHandler, activateHandler, resendActivationHandler,
    reapplyHandler, deleteAccountHandler,
} from '../controllers/accountController';
import { loginLimiter, passwordResetLimiter, signupLimiter } from '../middleware/rateLimits';

const router = Router();

// One signup limit for all three kinds (5 per hour per IP, one shared counter)
router.post('/customers', signupLimiter, validate(customerSignupSchema), signupCustomerHandler);
router.post('/restaurant-owners', signupLimiter, validate(ownerSignupSchema), signupOwnerHandler);
router.post('/couriers', signupLimiter, validate(courierSignupSchema), signupCourierHandler);
router.post('/account-activations', validate(activateSchema), activateHandler);
// The same per-email limit as the password reset mails: 3 per hour for one address
router.post('/account-activations/resend', passwordResetLimiter, validate(resendActivationSchema), resendActivationHandler);
// Reapply and self-delete for people who cannot log in: email + password, so the login limit
// (5 per minute per IP + email) guards them against password guessing too
router.post('/application-resubmissions', loginLimiter, validate(reapplySchema), reapplyHandler);
router.post('/account-deletions', loginLimiter, validate(deleteAccountSchema), deleteAccountHandler);

export { router as accountRoutes};
