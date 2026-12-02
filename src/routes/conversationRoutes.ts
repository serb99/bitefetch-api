import { Router, type NextFunction, type Request, type Response } from 'express';
import { requireAuth } from '../middleware/requireAuth';
import { requireRole } from '../middleware/requireRole';
import { requireLiveSession } from '../middleware/requireLiveSession';
import { validate } from '../middleware/validate';
import { validateIdParam } from '../middleware/validateIdParam';
import { chatMessageLimiter } from '../middleware/rateLimits';
import { markReadSchema, resolveSchema, sendMessageSchema } from '../schemas/chatSchema';
import {
    getConversationHandler, listConversationsHandler, listMessagesHandler, markReadHandler, resolveHandler,
    sendMessageHandler, startSupportChatHandler,
} from '../controllers/chatController';

// Admins act with a live session (like /admin); customers and owners with the stateless access token
// (the write path re-checks users.status in its transaction).
function adminNeedsLiveSession(req: Request, res: Response, next: NextFunction) {
    return req.user?.role === 'admin' ? requireLiveSession(req, res, next) : next();
}

// /conversations: every participant (couriers have no chat: 403)
const router = Router();
router.use(requireAuth, requireRole('customer', 'restaurant_owner', 'admin'), adminNeedsLiveSession);

router.get('/', listConversationsHandler);
router.get('/:id', validateIdParam, getConversationHandler);
router.get('/:id/messages', validateIdParam, listMessagesHandler);
// Limiter after requireAuth (it counts per user) and before validate (a flood of bad bodies counts too)
router.post('/:id/messages', validateIdParam, chatMessageLimiter, validate(sendMessageSchema), sendMessageHandler);
router.post('/:id/read', validateIdParam, validate(markReadSchema), markReadHandler);
router.post('/:id/resolve', validateIdParam, validate(resolveSchema), resolveHandler);

// /support: the customer's support chat
const supportRouter = Router();
supportRouter.use(requireAuth, requireRole('customer'));
supportRouter.post('/conversations', startSupportChatHandler);

export { router as conversationRoutes, supportRouter as supportRoutes };
