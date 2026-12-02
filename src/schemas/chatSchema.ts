import { z } from 'zod';

// Chat. Text only, at most 2000 characters, trimmed; whitespace-only is not a message.
export const MAX_MESSAGE_LENGTH = 2000;

export const sendMessageSchema = z
    .object({
        // Made by the browser once per message and sent again on a retry: the same id never makes a second message
        clientMsgId: z.uuid(),
        body: z.string().trim().min(1).max(MAX_MESSAGE_LENGTH),
    })
    .strict();

// "I have read up to here". Larger than the last message is clamped by the service, never an error.
export const markReadSchema = z
    .object({
        seq: z.number().int().min(0),
    })
    .strict();

// The last seq the resolver saw. A newer message arrived in between → 409 NEW_MESSAGES.
export const resolveSchema = z
    .object({
        seenSeq: z.number().int().min(0),
    })
    .strict();

// GET /conversations/:id/messages?afterSeq=&limit=
export const listMessagesQuerySchema = z.object({
    afterSeq: z.coerce.number().int().min(0).default(0),
    limit: z.coerce.number().int().min(1).max(100).default(50),
});

// GET /conversations?limit=
export const listConversationsQuerySchema = z.object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
});

export type SendMessageBody = z.infer<typeof sendMessageSchema>;
export type MarkReadBody = z.infer<typeof markReadSchema>;
export type ResolveBody = z.infer<typeof resolveSchema>;
