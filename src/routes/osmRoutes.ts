import { Router } from 'express';
import { osmSearchLimiter } from '../middleware/rateLimits';
import { requireAuth } from '../middleware/requireAuth';
import { requireRole } from '../middleware/requireRole';
import { searchRestaurantsHandler, searchAddressesHandler, reverseAddressHandler } from '../controllers/osmController';

const router = Router();

router.get('/restaurants', osmSearchLimiter, searchRestaurantsHandler);
router.get('/addresses', osmSearchLimiter, searchAddressesHandler);
// Future idea #3 "Use my location" when adding an address: customers only (it is for their own addresses)
router.get('/addresses/reverse', requireAuth, requireRole('customer'), osmSearchLimiter, reverseAddressHandler);

export { router as osmRoutes };
