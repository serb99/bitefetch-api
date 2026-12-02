import { Request, Response } from 'express';
import { activateAccount, signupCustomer, signupOwner, signupCourier, resendActivation } from '../services/accountService';
import { deleteOwnAccount, reapply } from '../services/accountLifecycleService';

async function signupCustomerHandler(req: Request, res: Response): Promise<void>{
    const user = await signupCustomer(req.body);
    res.status(201).json({ user });
}

async function signupOwnerHandler(req: Request, res: Response): Promise<void>{
    const user = await signupOwner(req.body);
    res.status(201).json({ user });
}

async function signupCourierHandler(req: Request, res: Response): Promise<void>{
    const user = await signupCourier(req.body);
    res.status(201).json({ user });
}

async function activateHandler(req: Request, res: Response): Promise<void>{
    const status = await activateAccount(req.body.token);
    const message = status === 'active'
        ? 'Account activated'
        : 'Email confirmed, waiting for admin approval';
    res.status(200).json({status, message});
}

async function resendActivationHandler(req: Request, res: Response): Promise<void>{
    await resendActivation(req.body.email);
    res.status(202).json({ message: 'If an account with this email waits for activation, a new link was sent' });
}

export { signupCustomerHandler, signupOwnerHandler, signupCourierHandler, activateHandler, resendActivationHandler};

// ---- reapply and self-delete without a session (accountLifecycleService)
async function reapplyHandler(req: Request, res: Response): Promise<void>{
    const application = await reapply(req.body);
    res.status(201).json({ application });
}

async function deleteAccountHandler(req: Request, res: Response): Promise<void>{
    await deleteOwnAccount({ email: req.body.email, password: req.body.password });
    res.status(204).end();
}

export { reapplyHandler, deleteAccountHandler };
