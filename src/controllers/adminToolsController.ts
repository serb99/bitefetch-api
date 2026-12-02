import type { Request, Response } from 'express';
import type { z } from 'zod';
import { AppError } from '../errors/AppError';
import {
    listApplicationsQuery, listCancelRequestsQuery, listIncidentsQuery, listOrdersQuery, listUsersQuery,
    type VersionAndReasonBody, type VersionOnlyBody,
} from '../schemas/adminToolsSchema';
import { approveApplication, getApplication, listApplications, rejectApplication } from '../services/adminApplicationService';
import { deleteUser, getUser, listUsers, reactivateUser, suspendUser } from '../services/adminUserService';
import {
    listAdminOrders, listCancelRequests, listIncidents, listLiveCouriers, resolveIncident, retryCapture,
} from '../services/adminQueueService';
import { listSettings, updateSetting } from '../services/adminSettingsService';
import { readOrderChat } from '../services/adminChatService';

// Admin tooling. Mounted under /admin (requireAuth, requireRole('admin'), requireLiveSession).

function query<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid query parameters', parsed.error.issues);
    return parsed.data;
}

type IdRequest = Request<{ id: string }>;

// applications
const listApplicationsHandler = async (req: Request, res: Response) => {
    const q = query(listApplicationsQuery, req.query);
    res.json(await listApplications(q.status, q.limit));
};
const getApplicationHandler = async (req: IdRequest, res: Response) => res.json(await getApplication(req.params.id));
const approveApplicationHandler = async (req: IdRequest, res: Response) =>
    res.json(await approveApplication(req.user!.id, req.params.id, (req.body as VersionOnlyBody).version));
const rejectApplicationHandler = async (req: IdRequest, res: Response) => {
    const body = req.body as VersionAndReasonBody;
    res.json(await rejectApplication(req.user!.id, req.params.id, body.version, body.reason));
};

// users
const listUsersHandler = async (req: Request, res: Response) => res.json(await listUsers(query(listUsersQuery, req.query)));
const getUserHandler = async (req: IdRequest, res: Response) => res.json(await getUser(req.params.id));
const suspendUserHandler = async (req: IdRequest, res: Response) => {
    const body = req.body as VersionAndReasonBody;
    res.json(await suspendUser(req.user!.id, req.params.id, body.version, body.reason));
};
const reactivateUserHandler = async (req: IdRequest, res: Response) =>
    res.json(await reactivateUser(req.user!.id, req.params.id, (req.body as VersionOnlyBody).version));
const deleteUserHandler = async (req: IdRequest, res: Response) => {
    const body = req.body as VersionAndReasonBody;
    res.json(await deleteUser(req.user!.id, req.params.id, body.version, body.reason));
};

// orders, incidents, cancel requests, capture retry, fleet
const listOrdersHandler = async (req: Request, res: Response) => res.json(await listAdminOrders(query(listOrdersQuery, req.query)));
const listIncidentsHandler = async (req: Request, res: Response) => res.json(await listIncidents(query(listIncidentsQuery, req.query)));
const resolveIncidentHandler = async (req: IdRequest, res: Response) =>
    res.json(await resolveIncident(req.user!.id, req.params.id, (req.body as { note: string }).note));
const listCancelRequestsHandler = async (req: Request, res: Response) =>
    res.json(await listCancelRequests(query(listCancelRequestsQuery, req.query)));
const retryCaptureHandler = async (req: IdRequest, res: Response) =>
    res.json(await retryCapture(req.user!.id, req.params.id, (req.body as VersionOnlyBody).version));
const liveCouriersHandler = async (_req: Request, res: Response) => res.json(await listLiveCouriers());

// Chat: read-only order chat, every read audited
const orderChatHandler = async (req: Request<{ id: string }>, res: Response) =>
    res.json(await readOrderChat(req.user!.id, req.params.id));

// settings
const listSettingsHandler = async (_req: Request, res: Response) => res.json(await listSettings());
const updateSettingHandler = async (req: Request<{ key: string }>, res: Response) =>
    res.json(await updateSetting(req.user!.id, req.params.key, (req.body as { value: number }).value));

export {
    listApplicationsHandler, getApplicationHandler, approveApplicationHandler, rejectApplicationHandler,
    listUsersHandler, getUserHandler, suspendUserHandler, reactivateUserHandler, deleteUserHandler,
    listOrdersHandler, listIncidentsHandler, resolveIncidentHandler, listCancelRequestsHandler, retryCaptureHandler,
    liveCouriersHandler, listSettingsHandler, updateSettingHandler, orderChatHandler,
};
