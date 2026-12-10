/**
 * Project tools (any studio project; the ⋯ menu): /api/v1/workspaces/:workspaceId/project-tools
 *
 *   GET    /exports/unseen?ids=…               per project, exports this person has not seen (list badges)
 *   GET    /:projectId/overview                progress, timeline, logs, notes, size
 *   GET    /:projectId/metrics                 the Metrics page: output, consumption, performance, quality, storage, stage, time
 *   PATCH  /:projectId/title                   { title } rename
 *   POST   /:projectId/notes                   { text } add a short note
 *   DELETE /:projectId/notes/:noteId           remove a note
 *   GET    /:projectId/deletion                what deleting it means (the delete page); deleting itself is DELETE /studio/:projectId
 *   GET    /:projectId/exports                 the exported files (film, lyric video, clips); ?page&pageSize: one page
 *   POST   /:projectId/exports/delete          { refs } delete one or a selection
 *   PUT    /:projectId/exports/:ref/name       { name } its download name (no rewrite)
 *   POST   /:projectId/exports/seen            { keys } seen (announcement dismissed / opened)
 *   POST   /:projectId/exports/:ref/download   a download link named from the tags (marks it downloaded)
 *   PUT    /:projectId/exports/:ref/details    new tags written into the file
 *   POST   /:projectId/exports/:ref/smaller    { quality, compression } a lighter copy: starts it / progress / link
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { authenticate, requireAuth } from '../middleware/authenticate.js';
import { validate, validBody, validParams, validQuery } from '../middleware/validate.js';
import * as exportsService from './exports.js';
import { projectMetrics } from './metrics.js';
import * as overview from './overview.js';
import { smallerSchema } from './smallerCopy.js';

const uuid = z.uuid();
const workspaceParams = z.strictObject({ workspaceId: uuid });
const projectParams = workspaceParams.extend({ projectId: uuid });
const noteParams = projectParams.extend({ noteId: uuid });
const exportParams = projectParams.extend({ ref: z.string().regex(/^(film|lyric-video|clip:[0-9a-f-]{36})$/) });
const unseenQuery = z.strictObject({ ids: z.string().max(4000) });

type Handler = (req: Request, res: Response) => Promise<unknown>;
const send = (handler: Handler) => async (req: Request, res: Response) => {
  res.json(await handler(req, res));
};

export const projectToolsRouter: Router = Router({ mergeParams: true });
projectToolsRouter.use(authenticate);

projectToolsRouter.get('/exports/unseen', validate({ params: workspaceParams, query: unseenQuery }), send(async (req, res) => {
  const ids = validQuery(res, unseenQuery).ids.split(',').filter((id) => uuid.safeParse(id).success).slice(0, 100);
  return { unseen: await exportsService.unseenCounts(requireAuth(req), validParams(res, workspaceParams).workspaceId, ids) };
}));
projectToolsRouter.get('/:projectId/overview', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = validParams(res, projectParams);
  return overview.projectOverview(requireAuth(req), workspaceId, projectId);
}));
projectToolsRouter.get('/:projectId/metrics', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = validParams(res, projectParams);
  res.setHeader('Cache-Control', 'private, max-age=20');
  return projectMetrics(requireAuth(req), workspaceId, projectId);
}));
projectToolsRouter.patch('/:projectId/title', validate({ params: projectParams, body: overview.renameSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = validParams(res, projectParams);
  return overview.renameProject(requireAuth(req), workspaceId, projectId, validBody(req, overview.renameSchema).title);
}));
projectToolsRouter.post('/:projectId/notes', validate({ params: projectParams, body: overview.noteSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = validParams(res, projectParams);
  return overview.addNote(requireAuth(req), workspaceId, projectId, validBody(req, overview.noteSchema).text);
}));
projectToolsRouter.delete('/:projectId/notes/:noteId', validate({ params: noteParams }), send(async (req, res) => {
  const { workspaceId, projectId, noteId } = validParams(res, noteParams);
  return overview.deleteNote(requireAuth(req), workspaceId, projectId, noteId);
}));
projectToolsRouter.get('/:projectId/deletion', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = validParams(res, projectParams);
  return overview.deletionImpact(requireAuth(req), workspaceId, projectId);
}));
projectToolsRouter.get('/:projectId/exports', validate({ params: projectParams, query: exportsService.pageQuery }), send(async (req, res) => {
  const { workspaceId, projectId } = validParams(res, projectParams);
  return exportsService.listExports(requireAuth(req), workspaceId, projectId, validQuery(res, exportsService.pageQuery));
}));
projectToolsRouter.post('/:projectId/exports/delete', validate({ params: projectParams, body: exportsService.deleteSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = validParams(res, projectParams);
  return exportsService.deleteExports(requireAuth(req), workspaceId, projectId, validBody(req, exportsService.deleteSchema).refs);
}));
projectToolsRouter.put('/:projectId/exports/:ref/name', validate({ params: exportParams, body: exportsService.renameSchema }), send(async (req, res) => {
  const { workspaceId, projectId, ref } = validParams(res, exportParams);
  return exportsService.renameExport(requireAuth(req), workspaceId, projectId, ref, validBody(req, exportsService.renameSchema).name);
}));
projectToolsRouter.post('/:projectId/exports/seen', validate({ params: projectParams, body: exportsService.seenSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = validParams(res, projectParams);
  return exportsService.markExportsSeen(requireAuth(req), workspaceId, projectId, validBody(req, exportsService.seenSchema).keys);
}));
projectToolsRouter.post('/:projectId/exports/:ref/download', validate({ params: exportParams }), send(async (req, res) => {
  const { workspaceId, projectId, ref } = validParams(res, exportParams);
  return exportsService.exportDownload(requireAuth(req), workspaceId, projectId, ref);
}));
projectToolsRouter.post('/:projectId/exports/:ref/smaller', validate({ params: exportParams, body: smallerSchema }), send(async (req, res) => {
  const { workspaceId, projectId, ref } = validParams(res, exportParams);
  return exportsService.exportSmaller(requireAuth(req), workspaceId, projectId, ref, validBody(req, smallerSchema));
}));
projectToolsRouter.put('/:projectId/exports/:ref/details', validate({ params: exportParams, body: exportsService.detailsSchema }), send(async (req, res) => {
  const { workspaceId, projectId, ref } = validParams(res, exportParams);
  return exportsService.updateExportDetails(requireAuth(req), workspaceId, projectId, ref, validBody(req, exportsService.detailsSchema));
}));
