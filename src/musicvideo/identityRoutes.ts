/**
 * Public side of face photo links (no sign-in): /api/v1/public/identity/:token
 *
 *   GET    /:token                     the shots in order, each one's state and coaching (or that the link was replaced)
 *   POST   /:token/consent             { name } the person agrees to how the photos are used
 *   POST   /:token/shots/:shot/upload  { contentType, size } a one-shot upload address for the shot's photo
 *   POST   /:token/shots/:shot/done    { key, measures } the photo arrived (+ what the page measured): check it
 *   DELETE /:token/shots/:shot         delete the shot's photo to take it again
 *   POST   /:token/finish              every shot passed: the character uses the photos
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { captureLimiter } from '../middleware/rateLimit.js';
import { validate, validBody, validParams } from '../middleware/validate.js';
import * as identity from './identityCapture.js';

const tokenParams = z.strictObject({ token: z.string().regex(/^[A-Za-z0-9_-]{20,64}$/) });
const shotParams = tokenParams.extend({ shot: identity.shotIdSchema });

export const publicIdentityRouter: Router = Router();
publicIdentityRouter.use(captureLimiter);

publicIdentityRouter.get('/:token', validate({ params: tokenParams }), async (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(await identity.publicIdentity(validParams(res, tokenParams).token));
});
publicIdentityRouter.post('/:token/consent', validate({ params: tokenParams, body: identity.identityConsentSchema }), async (req: Request, res: Response) => {
  res.json(await identity.identityConsent(validParams(res, tokenParams).token, validBody(req, identity.identityConsentSchema).name, req.ip ?? null));
});
publicIdentityRouter.post('/:token/shots/:shot/upload', validate({ params: shotParams, body: identity.identityUploadSchema }), async (req: Request, res: Response) => {
  const { token, shot } = validParams(res, shotParams);
  res.json(await identity.identityUpload(token, shot, validBody(req, identity.identityUploadSchema)));
});
publicIdentityRouter.post('/:token/shots/:shot/done', validate({ params: shotParams, body: identity.identityDoneSchema }), async (req: Request, res: Response) => {
  const { token, shot } = validParams(res, shotParams);
  res.json(await identity.identityDone(token, shot, validBody(req, identity.identityDoneSchema)));
});
publicIdentityRouter.delete('/:token/shots/:shot', validate({ params: shotParams }), async (_req: Request, res: Response) => {
  const { token, shot } = validParams(res, shotParams);
  res.json(await identity.identityRetake(token, shot));
});
publicIdentityRouter.post('/:token/finish', validate({ params: tokenParams }), async (_req: Request, res: Response) => {
  res.json(await identity.identityFinish(validParams(res, tokenParams).token));
});
