/**
 * /api/v1/workspaces/:workspaceId/backups/:projectId   GET status · PUT { enabled } · POST back up now
 * /api/v1/me/device                                   what the browser's device copy may keep
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { authenticate, requireAuth } from '../middleware/authenticate.js';
import { validate, validBody, validParams } from '../middleware/validate.js';
import * as backup from './service.js';

type Handler = (req: Request, res: Response) => Promise<unknown> | unknown;
const send = (handler: Handler) => async (req: Request, res: Response) => {
  res.json(await handler(req, res));
};

export const backupRouter: Router = Router({ mergeParams: true });
backupRouter.use(authenticate);

const projectParams = z.strictObject({ workspaceId: z.uuid(), projectId: z.uuid() });
const toggleBody = z.strictObject({ enabled: z.boolean() });

backupRouter.get('/:projectId', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = validParams(res, projectParams);
  return backup.backupStatus(requireAuth(req), workspaceId, projectId);
}));
backupRouter.put('/:projectId', validate({ params: projectParams, body: toggleBody }), send(async (req, res) => {
  const { workspaceId, projectId } = validParams(res, projectParams);
  return backup.setBackup(requireAuth(req), workspaceId, projectId, validBody(req, toggleBody).enabled);
}));
backupRouter.post('/:projectId', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = validParams(res, projectParams);
  return backup.backupNow(requireAuth(req), workspaceId, projectId);
}));

export const deviceRouter: Router = Router();
deviceRouter.use(authenticate);
deviceRouter.get('/', send((req) => {
  requireAuth(req);
  return backup.deviceConfig();
}));
