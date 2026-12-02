import { z } from 'zod';
import { loginSchema } from './loginSchema';
import { manualRestaurantSchema } from './signupSchema';
import { openingHoursSchema } from './restaurantSchema';

// Reapply and self-delete. Both are reached with email + password, like a login: a rejected or
// pending_approval account cannot log in, so it has no access token (design: "can log in to see the reason
// or reapply" became "the login shows the reason, the password reaches these two actions").

// POST /application-resubmissions. Everything but the credentials is optional: what is left out is
// copied from the previous application (same restaurant, same hours, same vehicle).
// Courier fields and owner fields are accepted for everyone; the service refuses the ones of the other role.
export const reapplySchema = loginSchema.extend({
    vehicleType: z.enum(['bike', 'scooter', 'car']).optional(),
    osmId: z.string().trim().min(1).max(40).optional(),
    manualRestaurant: manualRestaurantSchema.optional(),
    openingHours: openingHoursSchema.optional(),
}).strict().refine(
    (d) => !(d.osmId !== undefined && d.manualRestaurant !== undefined),
    { message: 'Provide osmId or manualRestaurant, not both' },
);

// POST /account-deletions (people who cannot log in)
export const deleteAccountSchema = loginSchema.strict();

// DELETE /me (logged in): the password again, so a borrowed open session cannot delete the account
export const deleteMeSchema = z.object({
    password: loginSchema.shape.password,
}).strict();

export type ReapplyInput = z.infer<typeof reapplySchema>;
