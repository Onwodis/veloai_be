/**
 * /api/v1/workspaces/:workspaceId/backups/:projectId   GET status · PUT { enabled } · POST back up now
 * …/backups/:projectId/folder?scope=useful|all        the project's files as a folder layout (local project folder)
 * /api/v1/me/device                                   what the browser's device copy may keep
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { authenticate, requireAuth } from '../middleware/authenticate.js';
import { validate, validBody, validParams, validQuery } from '../middleware/validate.js';
import * as backup from './service.js';

type Handler = (req: Request, res: Response) => Promise<unknown> | unknown;
const send = (handler: Handler) => async (req: Request, res: Response) => {
  res.json(await handler(req, res));
};

export const backupRouter: Router = Router({ mergeParams: true });
backupRouter.use(authenticate);

const workspaceParams = z.strictObject({ workspaceId: z.uuid() });
const projectParams = workspaceParams.extend({ projectId: z.uuid() });
const toggleBody = z.strictObject({ enabled: z.boolean() });
/** ?ids=a,b,c (up to 100 project ids). */
const listQuery = z.strictObject({ ids: z.string().max(4000).transform((value) => value.split(',').map((id) => id.trim()).filter(Boolean)).pipe(z.array(z.uuid()).max(100)) });

backupRouter.get('/', validate({ params: workspaceParams, query: listQuery }), send(async (req, res) => {
  return backup.backupSummaries(requireAuth(req), validParams(res, workspaceParams).workspaceId, validQuery(res, listQuery).ids);
}));
backupRouter.get('/:projectId/files', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = validParams(res, projectParams);
  return backup.backupFiles(requireAuth(req), workspaceId, projectId);
}));
const folderQuery = z.strictObject({ scope: z.enum(['useful', 'all']).default('useful') });
backupRouter.get('/:projectId/folder', validate({ params: projectParams, query: folderQuery }), send(async (req, res) => {
  const { workspaceId, projectId } = validParams(res, projectParams);
  return backup.folderFiles(requireAuth(req), workspaceId, projectId, validQuery(res, folderQuery).scope);
}));
backupRouter.get('/:projectId', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = validParams(res, projectParams);
  return backup.backupStatus(requireAuth(req), workspaceId, projectId);
}));
backupRouter.put('/:projectId', validate({ params: projectParams, body: toggleBody }), send(async (req, res) => {
  const { workspaceId, projectId } = validParams(res, projectParams);
  return backup.setBackup(requireAuth(req), workspaceId, projectId, validBody(req, toggleBody).enabled);
}));
/** timeZone: the person's own (IANA) zone, for the time in the backup's message. */
const backupBody = z.strictObject({ timeZone: z.string().max(64).optional() });
backupRouter.post('/:projectId', validate({ params: projectParams, body: backupBody }), send(async (req, res) => {
  const { workspaceId, projectId } = validParams(res, projectParams);
  return backup.backupNow(requireAuth(req), workspaceId, projectId, validBody(req, backupBody).timeZone);
}));

export const deviceRouter: Router = Router();
deviceRouter.use(authenticate);
deviceRouter.get('/', send((req) => {
  requireAuth(req);
  return backup.deviceConfig();
}));
