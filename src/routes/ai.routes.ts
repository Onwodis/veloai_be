/**
 * /api/v1/admin/ai — super admin: AI engine keys and per-step model choice.
 *
 *   GET    /                            credentials (masked), current choices, suggestions
 *   POST   /credentials                 add a key (encrypted, then verified live)
 *   POST   /credentials/:id/verify      re-check a key, refresh its model list
 *   DELETE /credentials/:id             remove a dashboard key (not in use, not from .env)
 *   PATCH  /settings                    choose the key + model for each step
 *   POST   /test                        one tiny real request to the script engine or its backup
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/authenticate.js';
import { authenticate } from '../middleware/authenticate.js';
import { authorize } from '../middleware/authorize.js';
import { validate, validBody, validParams } from '../middleware/validate.js';
import * as ai from '../services/ai.service.js';
import { isResting, scriptEngines, testEngine } from '../studio/scriptEngines.js';

const credentialSchema = z.strictObject({
  provider: z.enum(['ANTHROPIC', 'OPENAI', 'GROQ', 'OPENAI_COMPATIBLE']),
  label: z.string().trim().min(2).max(80),
  apiKey: z.string().trim().min(10, { error: 'That key looks too short' }).max(400),
  baseUrl: z.url({ protocol: /^https?$/ }).max(255).optional(),
});
const idParams = z.strictObject({ id: z.uuid() });
const assignment = z.strictObject({ credentialId: z.uuid().nullable(), model: z.string().trim().max(120) });
const settingsSchema = z.strictObject({ transcription: assignment.optional(), hooks: assignment.optional(), director: assignment.optional(), directorBackup: assignment.optional() });
const testSchema = z.strictObject({ which: z.enum(['director', 'directorBackup']) });

async function overview(): Promise<unknown> {
  const [credentials, settings, engines] = await Promise.all([ai.listCredentials(), ai.getAiSettings(), scriptEngines()]);
  // What writes scripts right now: the main engine, or the backup while the main one has no credit.
  const resting = engines.main ? await isResting(engines.main) : null;
  const scripts = { main: engines.main?.label ?? null, backup: engines.backup?.label ?? null, resting };
  return { credentials, settings, scripts, suggestions: ai.SUGGESTED_MODELS, providers: ai.PROVIDER_LABEL };
}

export const aiRouter: Router = Router();
aiRouter.use(authenticate, authorize('SUPER_ADMIN'));

aiRouter.get('/', async (_req: Request, res: Response) => {
  res.json(await overview());
});

aiRouter.post('/credentials', validate({ body: credentialSchema }), async (req: Request, res: Response) => {
  const credential = await ai.createCredential(validBody(req, credentialSchema), requireAuth(req).userId);
  res.status(201).json({ credential });
});

aiRouter.post('/credentials/:id/verify', validate({ params: idParams }), async (_req: Request, res: Response) => {
  res.json({ credential: await ai.verifyCredential(validParams(res, idParams).id) });
});

aiRouter.delete('/credentials/:id', validate({ params: idParams }), async (_req: Request, res: Response) => {
  await ai.deleteCredential(validParams(res, idParams).id);
  res.status(204).end();
});

aiRouter.patch('/settings', validate({ body: settingsSchema }), async (req: Request, res: Response) => {
  const patch = validBody(req, settingsSchema);
  await ai.updateAiSettings(
    {
      ...(patch.transcription ? { transcription: patch.transcription } : {}),
      ...(patch.hooks ? { hooks: patch.hooks } : {}),
      ...(patch.director ? { director: patch.director } : {}),
      ...(patch.directorBackup ? { directorBackup: patch.directorBackup } : {}),
    },
    requireAuth(req).userId,
  );
  res.json(await overview());
});

aiRouter.post('/test', validate({ body: testSchema }), async (req: Request, res: Response) => {
  const { main, backup } = await scriptEngines();
  const engine = validBody(req, testSchema).which === 'director' ? main : backup;
  const result = engine ? await testEngine(engine) : { ok: false, detail: 'Nothing is chosen here yet.' };
  res.json({ ...result, engine: engine?.label ?? null, overview: await overview() });
});
