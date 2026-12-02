import type { Request, Response } from 'express';
import type { z } from 'zod';
import { AppError } from '../errors/AppError';
import {
    listConversationsQuerySchema, listMessagesQuerySchema,
    type MarkReadBody, type ResolveBody, type SendMessageBody,
} from '../schemas/chatSchema';
import {
    getConversation, listConversations, startOrderConversation, startSupportConversation,
} from '../services/conversationService';
import { listMessages, markRead, resolveConversation, sendMessage } from '../services/messageService';

// Chat. The services do the access rules; req.user is set by requireAuth.

function parseQuery<S extends z.ZodType>(schema: S, query: unknown): z.infer<S> {
    // req.query is read-only in Express 5, so it is parsed here instead of in validate()
    const parsed = schema.safeParse(query);
    if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid query parameters', parsed.error.issues);
    }
    return parsed.data;
}

// POST /orders/:id/conversation: 201 new, 200 the existing one
async function startOrderChatHandler(req: Request<{ id: string }>, res: Response) {
    const { conversation, created } = await startOrderConversation(req.user!.id, req.params.id);
    res.status(created ? 201 : 200).json(conversation);
}

// POST /support/conversations: 201 new, 200 the live one
async function startSupportChatHandler(req: Request, res: Response) {
    const { conversation, created } = await startSupportConversation(req.user!.id);
    res.status(created ? 201 : 200).json(conversation);
}

// GET /conversations?limit=
async function listConversationsHandler(req: Request, res: Response) {
    const { limit } = parseQuery(listConversationsQuerySchema, req.query);
    res.json(await listConversations(req.user!, limit));
}

// GET /conversations/:id
async function getConversationHandler(req: Request<{ id: string }>, res: Response) {
    res.json(await getConversation(req.user!, req.params.id));
}

// GET /conversations/:id/messages?afterSeq=&limit=
async function listMessagesHandler(req: Request<{ id: string }>, res: Response) {
    const { afterSeq, limit } = parseQuery(listMessagesQuerySchema, req.query);
    res.json(await listMessages(req.user!, req.params.id, afterSeq, limit));
}

// POST /conversations/:id/messages: 201 new, 200 a retry of the same clientMsgId
async function sendMessageHandler(req: Request<{ id: string }>, res: Response) {
    const { message, created } = await sendMessage(req.user!, req.params.id, req.body as SendMessageBody);
    res.status(created ? 201 : 200).json(message);
}

// POST /conversations/:id/read
async function markReadHandler(req: Request<{ id: string }>, res: Response) {
    res.json(await markRead(req.user!, req.params.id, (req.body as MarkReadBody).seq));
}

// POST /conversations/:id/resolve
async function resolveHandler(req: Request<{ id: string }>, res: Response) {
    res.json(await resolveConversation(req.user!, req.params.id, (req.body as ResolveBody).seenSeq));
}

export {
    startOrderChatHandler, startSupportChatHandler, listConversationsHandler, getConversationHandler,
    listMessagesHandler, sendMessageHandler, markReadHandler, resolveHandler,
};
