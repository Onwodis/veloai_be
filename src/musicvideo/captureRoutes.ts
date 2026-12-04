/**
 * Public side of performance capture (no sign-in): /api/v1/public/capture/:token
 *
 *   GET    /:token                      the session: parts, lines, coaching, takes (or that the link expired / was replaced)
 *   POST   /:token/consent              { name } the singer agrees to how the recording is used
 *   POST   /:token/parts/:index/upload  { contentType, size } a one-shot upload address for a part's recording
 *   POST   /:token/parts/:index/done    { key, offsetMs, contentType } the recording arrived: check it
 *   POST   /:token/finish               every part passed: the director reviews the session
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { intakeLimiter } from '../middleware/rateLimit.js';
import { validate, validBody, validParams } from '../middleware/validate.js';
import * as capture from './capture.js';

const tokenParams = z.strictObject({ token: z.string().regex(/^[A-Za-z0-9_-]{20,64}$/) });
const partParams = tokenParams.extend({ index: z.coerce.number().int().min(0).max(200) });

export const publicCaptureRouter: Router = Router();
publicCaptureRouter.use(intakeLimiter);

publicCaptureRouter.get('/:token', validate({ params: tokenParams }), async (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(await capture.publicCapture(validParams(res, tokenParams).token));
});
publicCaptureRouter.post('/:token/consent', validate({ params: tokenParams, body: capture.consentSchema }), async (req: Request, res: Response) => {
  res.json(await capture.captureConsent(validParams(res, tokenParams).token, validBody(req, capture.consentSchema).name, req.ip ?? null));
});
publicCaptureRouter.post('/:token/parts/:index/upload', validate({ params: partParams, body: capture.uploadSchema }), async (req: Request, res: Response) => {
  const { token, index } = validParams(res, partParams);
  res.json(await capture.captureUpload(token, index, validBody(req, capture.uploadSchema)));
});
publicCaptureRouter.post('/:token/parts/:index/done', validate({ params: partParams, body: capture.doneSchema }), async (req: Request, res: Response) => {
  const { token, index } = validParams(res, partParams);
  res.json(await capture.captureDone(token, index, validBody(req, capture.doneSchema)));
});
publicCaptureRouter.post('/:token/finish', validate({ params: tokenParams }), async (_req: Request, res: Response) => {
  res.json(await capture.captureFinish(validParams(res, tokenParams).token));
});
