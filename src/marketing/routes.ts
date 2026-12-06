/**
 * /api/v1/admin/marketing  (super admin: assets that promote the platform)
 *
 *   GET  /                                       slots (+ what was made for each), library, VeloBot chat
 *   POST /slots/:slotId/produce                  { workspaceId, prompt? } make a landing-page asset
 *   POST /chat                                   { message } ask VeloBot; proposals come back
 *   POST /messages/:messageId/proposals/:index   { workspaceId } produce one proposal
 *   POST /assets/:assetId/compose                fliers: set the words over the finished background
 *   POST /assets/:assetId/steps/:step/upload-url { contentType } tutorial screenshot upload
 *   PUT  /assets/:assetId/steps/:step            { key } attach the uploaded screenshot
 *   POST /assets/:assetId/render                 tutorials: cut the video
 *
 *   Script room (scripts.ts): flyer and promo-video scripts, written or discussed with the bot
 *   GET    /scripts                              every script (+ what producing made)
 *   POST   /scripts                              { kind, title, brief, targetSec } a new script
 *   PUT    /scripts/:scriptId                    { title?, brief?, targetSec?, script? } the admin's edits
 *   POST   /scripts/:scriptId/discuss            { message } one turn with the bot
 *   POST   /scripts/:scriptId/write              { notes? } the bot writes / rewrites the whole script
 *   POST   /scripts/:scriptId/produce            { workspaceId? } flyer sets, or the promo video
 *   POST   /scripts/:scriptId/scenes/:index/upload-url  { contentType } an app screenshot for a scene
 *   PUT    /scripts/:scriptId/scenes/:index      { key } attach it
 *   DELETE /scripts/:scriptId
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { authenticate, requireAuth } from '../middleware/authenticate.js';
import { authorize } from '../middleware/authorize.js';
import { validate, validBody, validParams } from '../middleware/validate.js';
import * as marketing from './service.js';
import * as brand from './brandLogo.js';
import * as flyers from './adFlyers.js';
import * as scripts from './scripts.js';
import * as siteMedia from './siteMedia.js';

type Handler = (req: Request, res: Response) => Promise<unknown>;
const send = (handler: Handler) => async (req: Request, res: Response) => {
  res.json(await handler(req, res));
};

export const adminMarketingRouter: Router = Router();
adminMarketingRouter.use(authenticate, authorize('SUPER_ADMIN'));

adminMarketingRouter.get('/', send(async () => marketing.studio()));

const slotParams = z.strictObject({ slotId: z.string().regex(/^[a-z0-9-]{3,120}$/) });
const produceBody = z.strictObject({ workspaceId: z.uuid(), prompt: z.string().trim().max(3000).optional() });
adminMarketingRouter.post('/slots/:slotId/produce', validate({ params: slotParams, body: produceBody }), send(async (req, res) => {
  const body = validBody(req, produceBody);
  return marketing.produceSlot(requireAuth(req), body.workspaceId, validParams(res, slotParams).slotId, body.prompt);
}));

const chatBody = z.strictObject({ message: z.string().trim().min(3).max(4000) });
adminMarketingRouter.post('/chat', validate({ body: chatBody }), send(async (req) => marketing.chat(requireAuth(req), validBody(req, chatBody).message)));

const proposalParams = z.strictObject({ messageId: z.uuid(), index: z.coerce.number().int().min(0).max(10) });
const workspaceBody = z.strictObject({ workspaceId: z.uuid() });
adminMarketingRouter.post('/messages/:messageId/proposals/:index', validate({ params: proposalParams, body: workspaceBody }), send(async (req, res) => {
  const { messageId, index } = validParams(res, proposalParams);
  return marketing.produceProposal(requireAuth(req), validBody(req, workspaceBody).workspaceId, messageId, index);
}));

const assetParams = z.strictObject({ assetId: z.uuid() });
adminMarketingRouter.post('/assets/:assetId/compose', validate({ params: assetParams }), send(async (_req, res) => marketing.composeFlier(validParams(res, assetParams).assetId)));
const stepParams = assetParams.extend({ step: z.coerce.number().int().min(0).max(11) });
const uploadBody = z.strictObject({ contentType: z.string().max(40) });
adminMarketingRouter.post('/assets/:assetId/steps/:step/upload-url', validate({ params: stepParams, body: uploadBody }), send(async (req, res) => {
  const { assetId, step } = validParams(res, stepParams);
  return marketing.stepUploadUrl(assetId, step, validBody(req, uploadBody).contentType);
}));
const stepBody = z.strictObject({ key: z.string().min(10).max(300) });
adminMarketingRouter.put('/assets/:assetId/steps/:step', validate({ params: stepParams, body: stepBody }), send(async (req, res) => {
  const { assetId, step } = validParams(res, stepParams);
  return marketing.setStepImage(assetId, step, validBody(req, stepBody).key);
}));
adminMarketingRouter.post('/assets/:assetId/render', validate({ params: assetParams }), send(async (_req, res) => marketing.renderTutorial(validParams(res, assetParams).assetId)));

/* The site's own media: put an asset on the page it was made for (or another slot), or take it off. */
const useBody = z.strictObject({ slotId: z.string().regex(/^[a-z0-9-]{3,120}$/).optional() });
adminMarketingRouter.post('/assets/:assetId/use', validate({ params: assetParams, body: useBody }), send(async (req, res) => {
  const published = await siteMedia.publishAsset(validParams(res, assetParams).assetId, validBody(req, useBody).slotId ?? null, requireAuth(req).userId);
  return { published, studio: await marketing.studio() };
}));
const unuseBody = z.strictObject({ path: z.string().regex(/^\/media\/[a-z0-9/._-]{3,200}$/i) });
adminMarketingRouter.post('/site-media/remove', validate({ body: unuseBody }), send(async (req) => {
  await siteMedia.unpublish(validBody(req, unuseBody).path, requireAuth(req).userId);
  return marketing.studio();
}));

/* The platform logo: generate one, switch to it, or back to the built-in lockup (id null). */
adminMarketingRouter.get('/brand', send(async () => brand.brandView()));
const logoBody = z.strictObject({ brief: z.string().trim().min(3).max(600), font: z.enum(brand.LOGO_FONTS) });
adminMarketingRouter.post('/brand/logos', validate({ body: logoBody }), send(async (req) => brand.generateLogo(requireAuth(req).userId, validBody(req, logoBody))));
const brandUseBody = z.strictObject({ id: z.uuid().nullable() });
adminMarketingRouter.post('/brand/use', validate({ body: brandUseBody }), send(async (req) => brand.useLogo(requireAuth(req).userId, validBody(req, brandUseBody).id)));
const logoParams = z.strictObject({ logoId: z.uuid() });
adminMarketingRouter.delete('/brand/logos/:logoId', validate({ params: logoParams }), send(async (req, res) => brand.deleteLogo(requireAuth(req).userId, validParams(res, logoParams).logoId)));

// Meta ad flyers (adFlyers.ts): one ad in every Meta placement size.
adminMarketingRouter.get('/flyers', send(async () => flyers.flyersView()));
adminMarketingRouter.post('/flyers', validate({ body: flyers.newFlyerSchema }), send(async (req) => flyers.createFlyers(requireAuth(req).userId, validBody(req, flyers.newFlyerSchema))));
const flyerParams = z.strictObject({ flyerId: z.uuid() });
const rewordSchema = flyers.flyerWordsSchema.extend({ sizes: z.array(z.enum(Object.keys(flyers.FLYER_SIZES) as [flyers.FlyerSize, ...flyers.FlyerSize[]])).optional() });
adminMarketingRouter.put('/flyers/:flyerId', validate({ params: flyerParams, body: rewordSchema }), send(async (req, res) => flyers.rewordFlyers(requireAuth(req).userId, validParams(res, flyerParams).flyerId, validBody(req, rewordSchema))));
adminMarketingRouter.delete('/flyers/:flyerId', validate({ params: flyerParams }), send(async (req, res) => flyers.deleteFlyers(requireAuth(req).userId, validParams(res, flyerParams).flyerId)));

/* Script room: flyer and promo-video scripts (scripts.ts). */
adminMarketingRouter.get('/scripts', send(async () => scripts.scriptsView()));
adminMarketingRouter.post('/scripts', validate({ body: scripts.newScriptSchema }), send(async (req) => scripts.createScript(requireAuth(req), validBody(req, scripts.newScriptSchema))));
const scriptParams = z.strictObject({ scriptId: z.uuid() });
adminMarketingRouter.put('/scripts/:scriptId', validate({ params: scriptParams, body: scripts.saveScriptSchema }), send(async (req, res) => scripts.saveScript(validParams(res, scriptParams).scriptId, validBody(req, scripts.saveScriptSchema))));
const discussBody = z.strictObject({ message: z.string().trim().min(2).max(4000) });
adminMarketingRouter.post('/scripts/:scriptId/discuss', validate({ params: scriptParams, body: discussBody }), send(async (req, res) => scripts.discussScript(validParams(res, scriptParams).scriptId, validBody(req, discussBody).message)));
const writeBody = z.strictObject({ notes: z.string().trim().max(3000).optional() });
adminMarketingRouter.post('/scripts/:scriptId/write', validate({ params: scriptParams, body: writeBody }), send(async (req, res) => scripts.writeScript(validParams(res, scriptParams).scriptId, validBody(req, writeBody).notes)));
const scriptProduceBody = z.strictObject({ workspaceId: z.uuid().optional() });
adminMarketingRouter.post('/scripts/:scriptId/produce', validate({ params: scriptParams, body: scriptProduceBody }), send(async (req, res) => scripts.produceScript(requireAuth(req), validParams(res, scriptParams).scriptId, validBody(req, scriptProduceBody).workspaceId)));
const sceneParams = scriptParams.extend({ index: z.coerce.number().int().min(0).max(11) });
adminMarketingRouter.post('/scripts/:scriptId/scenes/:index/upload-url', validate({ params: sceneParams, body: uploadBody }), send(async (req, res) => {
  const { scriptId, index } = validParams(res, sceneParams);
  return scripts.screenUploadUrl(scriptId, index, validBody(req, uploadBody).contentType);
}));
adminMarketingRouter.put('/scripts/:scriptId/scenes/:index', validate({ params: sceneParams, body: stepBody }), send(async (req, res) => {
  const { scriptId, index } = validParams(res, sceneParams);
  return scripts.setScreen(scriptId, index, validBody(req, stepBody).key);
}));
adminMarketingRouter.delete('/scripts/:scriptId', validate({ params: scriptParams }), send(async (_req, res) => scripts.deleteScript(validParams(res, scriptParams).scriptId)));

/** GET /api/v1/public/site-media: every site slot's live image / video address, and the live logo (no sign-in). */
export const publicSiteMediaRouter: Router = Router();
publicSiteMediaRouter.get('/', async (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
  const [media, logo] = await Promise.all([siteMedia.publicSiteMedia(), brand.publicLogo().catch(() => null)]);
  res.json({ ...media, logo });
});
