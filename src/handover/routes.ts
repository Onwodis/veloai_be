/**
 * /api/v1/me/handovers   projects offered to me and by me
 *   GET   /                    incoming + outgoing (+ the workspaces an accepted project can go to)
 *   GET   /:offerId            one offer (polled while it copies)
 *   POST  /:offerId/accept     { workspaceId? } (default: my own workspace)
 *   POST  /:offerId/decline
 *   POST  /:offerId/cancel     the sender, until it is answered
 * Sending, the warning-page preview and Duplicate live on the project:
 *   /workspaces/:workspaceId/music-videos/:projectId/handover(…) (musicvideo/routes.ts)
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { authenticate, requireAuth } from '../middleware/authenticate.js';
import { validate, validBody, validParams } from '../middleware/validate.js';
import { dismissSentCharacter } from '../musicvideo/characterShare.js';
import * as handover from './service.js';

type Handler = (req: Request, res: Response) => Promise<unknown>;
const send = (handler: Handler) => async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(await handler(req, res));
};

export const handoverRouter: Router = Router();
handoverRouter.use(authenticate);
const offerParams = z.strictObject({ offerId: z.uuid() });
const acceptBody = z.strictObject({ workspaceId: z.uuid().optional() });

handoverRouter.get('/', send(async (req) => handover.myHandovers(requireAuth(req))));
handoverRouter.get('/:offerId', validate({ params: offerParams }), send(async (req, res) => handover.offerStatus(requireAuth(req), validParams(res, offerParams).offerId)));
handoverRouter.post('/:offerId/accept', validate({ params: offerParams, body: acceptBody }), send(async (req, res) =>
  handover.acceptOffer(requireAuth(req), validParams(res, offerParams).offerId, validBody(req, acceptBody)),
));
handoverRouter.post('/:offerId/decline', validate({ params: offerParams }), send(async (req, res) => handover.declineOffer(requireAuth(req), validParams(res, offerParams).offerId)));
handoverRouter.post('/:offerId/cancel', validate({ params: offerParams }), send(async (req, res) => handover.cancelOffer(requireAuth(req), validParams(res, offerParams).offerId)));
/* A character sent to me by exchange ID: turn it down (loading it happens in a project: music-videos/:id/characters/paste { shareId }). */
const characterParams = z.strictObject({ shareId: z.uuid() });
handoverRouter.post('/characters/:shareId/dismiss', validate({ params: characterParams }), send(async (req, res) =>
  dismissSentCharacter(requireAuth(req), validParams(res, characterParams).shareId),
));
