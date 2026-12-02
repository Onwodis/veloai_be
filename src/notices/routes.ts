/**
 * /api/v1/me/notices
 *   GET   /        unseen notices (shown as alerts) + the last few seen
 *   POST  /seen    { ids } mark shown
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { authenticate, requireAuth } from '../middleware/authenticate.js';
import { validate, validBody } from '../middleware/validate.js';
import { markSeen, myNotices } from './service.js';

type Handler = (req: Request, res: Response) => Promise<unknown>;
const send = (handler: Handler) => async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(await handler(req, res));
};

export const noticesRouter: Router = Router();
noticesRouter.use(authenticate);
noticesRouter.get('/', send(async (req) => myNotices(requireAuth(req))));
const seenBody = z.strictObject({ ids: z.array(z.uuid()).max(50) });
noticesRouter.post('/seen', validate({ body: seenBody }), send(async (req) => markSeen(requireAuth(req), validBody(req, seenBody).ids)));
