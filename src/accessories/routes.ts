/**
 * /api/v1/accessories   the wardrobe, garage and prop store, for every project of the signed-in user
 *
 *   GET    /            tabs + every item (the user's own first, then the built-in catalogue)
 *   POST   /            create one (only this user sees it)
 *   PUT    /:id         change one of their own
 *   DELETE /:id
 *   POST   /describe    { tab, idea } → a name, description and finishes to review (nothing saved). Free.
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { authenticate, requireAuth } from '../middleware/authenticate.js';
import { validate, validBody, validParams } from '../middleware/validate.js';
import * as accessories from './service.js';
import { accessorySchema } from './service.js';
import { ACCESSORY_TAB_IDS } from './types.js';

type Handler = (req: Request, res: Response) => Promise<unknown>;
const send = (handler: Handler) => async (req: Request, res: Response) => {
  res.json(await handler(req, res));
};
const params = z.strictObject({ id: z.uuid() });
const ideaSchema = z.strictObject({ tab: z.enum(ACCESSORY_TAB_IDS), idea: z.string().trim().min(3).max(400) });

export const accessoriesRouter: Router = Router();
accessoriesRouter.use(authenticate);

accessoriesRouter.get('/', send((req) => accessories.list(requireAuth(req))));
accessoriesRouter.post('/', validate({ body: accessorySchema }), send(async (req) => ({ item: await accessories.create(requireAuth(req), validBody(req, accessorySchema)) })));
accessoriesRouter.post('/describe', validate({ body: ideaSchema }), send(async (req) => {
  const { tab, idea } = validBody(req, ideaSchema);
  return { item: await accessories.describe(tab, idea) };
}));
accessoriesRouter.put('/:id', validate({ params, body: accessorySchema }), send(async (req, res) => ({ item: await accessories.update(requireAuth(req), validParams(res, params).id, validBody(req, accessorySchema)) })));
accessoriesRouter.delete('/:id', validate({ params }), send(async (req, res) => {
  await accessories.remove(requireAuth(req), validParams(res, params).id);
  return { ok: true };
}));
