/**
 * /api/v1/admin — super admin only.
 *
 *   GET    /sessions                    every active session (paginated, searchable)
 *   DELETE /sessions/:sessionId         revoke any session
 *   GET    /logs/activity               CRUD activity log (paginated, filterable)
 *   GET    /logs/security               security events (paginated, filterable)
 *   GET    /analytics?range=30          users, traffic, revenue, usage, storage, platform
 *   GET    /mail/smtp                   SMTP credentials + recent mail
 *   POST   /mail/smtp                   add a credential
 *   POST   /mail/smtp/verify-all        SMTP handshake on every credential
 *   POST   /mail/smtp/sync-env          re-read SMTP_* from .env, then handshake it
 *   DELETE /mail/smtp/:credentialId     remove a dashboard credential
 *   POST   /mail/smtp/:credentialId/verify    SMTP handshake (connect + TLS + auth)
 *   POST   /mail/smtp/:credentialId/activate  make it the sending account
 *   POST   /mail/test                   send a test email
 *   GET|PUT /mail/new-user-alert        the sign-up email to super admins: on / off
 *   POST   /mail/new-user-alert/sample  a sample of it to the super admin asking
 *   GET|PUT /mail/error-alert           failure reports (with trace) to super admins: on / off
 *   POST   /mail/error-alert/sample     a sample report to the super admin asking
 *
 * /api/v1/analytics/visit — public visit beacon (one per device per day).
 * /api/v1/analytics/engagement — signed in: engaged time the page counted (analytics/usage.ts).
 */
import { Router, type Request, type Response } from 'express';
import { engagementSchema, recordEngagement } from '../analytics/usage.js';
import * as admin from '../controllers/admin.controller.js';
import { authenticate, optionalAuthenticate, requireAuth } from '../middleware/authenticate.js';
import { authorize } from '../middleware/authorize.js';
import { visitLimiter } from '../middleware/rateLimit.js';
import { validate, validBody } from '../middleware/validate.js';
import { prisma } from '../config/database.js';
import * as newUserAlert from '../services/newUserAlert.js';
import * as errorReport from '../services/errorReport.js';
import { AppError } from '../utils/AppError.js';
import {
  activityQuerySchema,
  analyticsQuerySchema,
  credentialParamsSchema,
  familyParamsSchema,
  securityQuerySchema,
  sessionsQuerySchema,
  smtpCredentialSchema,
  testMailSchema,
  visitSchema,
} from '../models/admin.schemas.js';

export const analyticsRouter: Router = Router();
analyticsRouter.post('/visit', visitLimiter, optionalAuthenticate, validate({ body: visitSchema }), admin.visit);
/** Engaged time the page counted (analytics/usage.ts): a couple of upserts every few minutes per active person. */
analyticsRouter.post('/engagement', visitLimiter, authenticate, validate({ body: engagementSchema }), async (req: Request, res: Response) => {
  await recordEngagement(requireAuth(req).userId, validBody(req, engagementSchema));
  res.status(204).end();
});

/** JSON out of an async handler (errors to the error middleware). */
const send = (handler: (req: Request) => Promise<unknown>) => async (req: Request, res: Response): Promise<void> => {
  res.json(await handler(req));
};

export const adminRouter: Router = Router();
adminRouter.use(authenticate, authorize('SUPER_ADMIN'));

adminRouter.get('/sessions', validate({ query: sessionsQuerySchema }), admin.sessions);
adminRouter.delete('/sessions/:sessionId', validate({ params: familyParamsSchema }), admin.revokeSession);
adminRouter.get('/logs/activity', validate({ query: activityQuerySchema }), admin.activity);
adminRouter.get('/logs/security', validate({ query: securityQuerySchema }), admin.securityEvents);
adminRouter.get('/analytics', validate({ query: analyticsQuerySchema }), admin.analytics);

/* "Email me when someone signs up": the super admins' switch (services/newUserAlert.ts). */
adminRouter.get('/mail/new-user-alert', send(async () => ({ settings: await newUserAlert.getNewUserAlert() })));
adminRouter.put('/mail/new-user-alert', validate({ body: newUserAlert.newUserAlertSchema }), send(async (req) => ({ settings: await newUserAlert.saveNewUserAlert(validBody(req, newUserAlert.newUserAlertSchema), requireAuth(req).userId) })));
adminRouter.post('/mail/new-user-alert/sample', send(async (req) => {
  const me = await prisma.user.findUnique({ where: { id: requireAuth(req).userId }, select: { email: true } });
  if (!me) throw AppError.notFound('Account not found');
  await newUserAlert.sendNewUserSample(me.email);
  return { ok: true, to: me.email };
}));
/* Failure reports (error chain + trace + ffmpeg lines) to the super admins: services/errorReport.ts. */
adminRouter.get('/mail/error-alert', send(async () => ({ settings: await errorReport.getErrorAlert() })));
adminRouter.put('/mail/error-alert', validate({ body: errorReport.errorAlertSchema }), send(async (req) => ({ settings: await errorReport.saveErrorAlert(validBody(req, errorReport.errorAlertSchema), requireAuth(req).userId) })));
adminRouter.post('/mail/error-alert/sample', send(async (req) => {
  const me = await prisma.user.findUnique({ where: { id: requireAuth(req).userId }, select: { email: true } });
  if (!me) throw AppError.notFound('Account not found');
  await errorReport.sendErrorSample(me.email);
  return { ok: true, to: me.email };
}));
adminRouter.get('/mail/smtp', admin.listSmtp);
adminRouter.post('/mail/smtp', validate({ body: smtpCredentialSchema }), admin.createSmtp);
adminRouter.post('/mail/smtp/verify-all', admin.verifyAllSmtp);
adminRouter.post('/mail/smtp/sync-env', admin.syncEnvSmtp);
adminRouter.delete('/mail/smtp/:credentialId', validate({ params: credentialParamsSchema }), admin.deleteSmtp);
adminRouter.post('/mail/smtp/:credentialId/verify', validate({ params: credentialParamsSchema }), admin.verifySmtp);
adminRouter.post('/mail/smtp/:credentialId/activate', validate({ params: credentialParamsSchema }), admin.activateSmtp);
adminRouter.post('/mail/test', validate({ body: testMailSchema }), admin.testSmtp);
