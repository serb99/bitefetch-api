import { z } from 'zod';

export const activateSchema = z.object({
    token: z.string().trim().min(1).max(200)
});

export type ActivateInput = z.infer<typeof activateSchema>;

// POST /account-activations/resend
export const resendActivationSchema = z.object({
    email: z.string().trim().toLowerCase().email().max(254),
}).strict();