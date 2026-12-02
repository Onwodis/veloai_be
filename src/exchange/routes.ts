/**
 * /api/v1/me/exchange-id
 *   GET   /                 my exchange ID (made on first use)
 *   POST  /rotate           a new ID; the old one stops working at once
 *   GET   /lookup?code=     whose ID this is (name + photo), to confirm before sending anything
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { authenticate, requireAuth } from '../middleware/authenticate.js';
import { validate, validQuery } from '../middleware/validate.js';
import { myExchangeId, resolveExchangeId, rotateExchangeId } from './service.js';

type Handler = (req: Request, res: Response) => Promise<unknown>;
const send = (handler: Handler) => async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(await handler(req, res));
};

export const exchangeRouter: Router = Router();
exchangeRouter.use(authenticate);
exchangeRouter.get('/', send(async (req) => ({ exchangeId: await myExchangeId(requireAuth(req)) })));
exchangeRouter.post('/rotate', send(async (req) => ({ exchangeId: await rotateExchangeId(requireAuth(req)) })));
const lookupQuery = z.strictObject({ code: z.string().trim().min(6).max(40) });
exchangeRouter.get('/lookup', validate({ query: lookupQuery }), send(async (req, res) => {
  const recipient = await resolveExchangeId(requireAuth(req), validQuery(res, lookupQuery).code);
  return { recipient: { name: recipient.name, avatarUrl: recipient.avatarUrl } };
}));
