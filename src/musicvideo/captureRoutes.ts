/**
 * Public side of performance capture (no sign-in): /api/v1/public/capture/:token
 *
 *   GET    /:token                      the session: parts, lines, coaching, takes (or that the link expired / was replaced)
 *   POST   /:token/consent              { name, heightCm? } the person agrees to how the recording is used (vibe: their height)
 *   POST   /:token/parts/:index/upload  { contentType, size } a one-shot upload address for a part's recording
 *   POST   /:token/parts/:index/done    { key, offsetMs, contentType, mouth?, pose? } the recording arrived (+ the face or body read in the browser): check it
 *   GET    /:token/song                 the song itself, through the API (the page decodes it to play it loud and in exact time)
 *   POST   /:token/parts/:index/lines/:line/fix  { text } the singer corrects a line's words (the creator is told)
 *   POST   /:token/finish               every part passed: the director reviews the session
 *   DELETE /:token/parts/:index/take    delete that part's recording (files too) to record it fresh
 *   DELETE /:token/takes                delete every recording on the link
 */
import { pipeline } from 'node:stream/promises';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { captureLimiter } from '../middleware/rateLimit.js';
import { validate, validBody, validParams } from '../middleware/validate.js';
import * as capture from './capture.js';

const tokenParams = z.strictObject({ token: z.string().regex(/^[A-Za-z0-9_-]{20,64}$/) });
const partParams = tokenParams.extend({ index: z.coerce.number().int().min(0).max(200) });
const lineParams = partParams.extend({ line: z.coerce.number().int().min(0).max(200) });

export const publicCaptureRouter: Router = Router();
publicCaptureRouter.use(captureLimiter);

publicCaptureRouter.get('/:token', validate({ params: tokenParams }), async (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(await capture.publicCapture(validParams(res, tokenParams).token));
});
publicCaptureRouter.post('/:token/consent', validate({ params: tokenParams, body: capture.consentSchema }), async (req: Request, res: Response) => {
  const body = validBody(req, capture.consentSchema);
  res.json(await capture.captureConsent(validParams(res, tokenParams).token, body.name, req.ip ?? null, body.heightCm));
});
publicCaptureRouter.post('/:token/parts/:index/upload', validate({ params: partParams, body: capture.uploadSchema }), async (req: Request, res: Response) => {
  const { token, index } = validParams(res, partParams);
  res.json(await capture.captureUpload(token, index, validBody(req, capture.uploadSchema)));
});
publicCaptureRouter.post('/:token/parts/:index/done', validate({ params: partParams, body: capture.doneSchema }), async (req: Request, res: Response) => {
  const { token, index } = validParams(res, partParams);
  res.json(await capture.captureDone(token, index, validBody(req, capture.doneSchema)));
});
publicCaptureRouter.get('/:token/song', validate({ params: tokenParams }), async (_req: Request, res: Response) => {
  const song = await capture.captureSong(validParams(res, tokenParams).token);
  res.setHeader('Content-Type', song.contentType ?? 'audio/mpeg');
  if (song.size) res.setHeader('Content-Length', String(song.size));
  res.setHeader('Cache-Control', 'private, max-age=600');
  await pipeline(song.body, res);
});
publicCaptureRouter.post('/:token/parts/:index/lines/:line/fix', validate({ params: lineParams, body: capture.lineFixSchema }), async (req: Request, res: Response) => {
  const { token, index, line } = validParams(res, lineParams);
  res.json(await capture.captureLineFix(token, index, line, validBody(req, capture.lineFixSchema).text));
});
publicCaptureRouter.delete('/:token/parts/:index/take', validate({ params: partParams }), async (_req: Request, res: Response) => {
  const { token, index } = validParams(res, partParams);
  res.json(await capture.captureDeleteTakes(token, index));
});
publicCaptureRouter.delete('/:token/takes', validate({ params: tokenParams }), async (_req: Request, res: Response) => {
  res.json(await capture.captureDeleteTakes(validParams(res, tokenParams).token, null));
});
publicCaptureRouter.post('/:token/finish', validate({ params: tokenParams }), async (_req: Request, res: Response) => {
  res.json(await capture.captureFinish(validParams(res, tokenParams).token));
});
