import type { Request, Response } from 'express';
import { getMe } from '../services/userService';
import { deleteOwnAccount } from '../services/accountLifecycleService';

async function getMeHandler(req: Request, res: Response) {
    const me = await getMe(req.user!.id);
    res.json(me);
}

// Logged in: the password again in the body. 204, then the web logs out (the refresh token is revoked).
async function deleteMeHandler(req: Request, res: Response) {
    await deleteOwnAccount({ userId: req.user!.id, password: req.body.password });
    res.status(204).end();
}

export { getMeHandler, deleteMeHandler };
