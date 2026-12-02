import { Router } from 'express';
import { requireAuth } from '../middleware/requireAuth';
import { validate } from '../middleware/validate';
import { deleteMeSchema } from '../schemas/accountLifecycleSchema';
import { getMeHandler, deleteMeHandler } from '../controllers/userController';

const router = Router();

router.get('/', requireAuth, getMeHandler);
// Delete my own account (password required again)
router.delete('/', requireAuth, validate(deleteMeSchema), deleteMeHandler);

export { router as meRoutes};
