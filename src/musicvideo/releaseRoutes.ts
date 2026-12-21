/**
 * Public side of release forms (no sign-in): /api/v1/public/release/:token
 *
 *   GET    /:token        the release to read (frozen terms), or that it is signed
 *   GET    /:token/pdf    the PDF: unsigned to read before signing, the signed copy once signed
 *   POST   /:token/sign   { name, agree, signature (PNG data URL), zone?, local? } signs it
 */
import { Readable } from 'node:stream';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { captureLimiter } from '../middleware/rateLimit.js';
import { validate, validBody, validParams } from '../middleware/validate.js';
import * as release from './release.js';

const tokenParams = z.strictObject({ token: z.string().regex(/^[A-Za-z0-9_-]{20,64}$/) });

export const publicReleaseRouter: Router = Router();
publicReleaseRouter.use(captureLimiter);

publicReleaseRouter.get('/:token', validate({ params: tokenParams }), async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(await release.publicRelease(validParams(res, tokenParams).token, req.ip ?? null));
});
publicReleaseRouter.get('/:token/pdf', validate({ params: tokenParams }), async (req: Request, res: Response) => {
  const file = await release.releasePdf(validParams(res, tokenParams).token, req.ip ?? null);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${file.name}"`);
  if (Buffer.isBuffer(file.body)) {
    res.setHeader('Content-Length', String(file.body.length));
    res.end(file.body);
    return;
  }
  if (file.size) res.setHeader('Content-Length', String(file.size));
  (file.body as Readable).pipe(res);
});
publicReleaseRouter.post('/:token/sign', validate({ params: tokenParams, body: release.releaseSignSchema }), async (req: Request, res: Response) => {
  res.json(await release.signRelease(validParams(res, tokenParams).token, validBody(req, release.releaseSignSchema), { ip: req.ip ?? null, agent: req.get('user-agent') ?? null }));
});
