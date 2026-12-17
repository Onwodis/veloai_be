/**
 * Process entry point: connects dependencies, starts HTTP, and shuts down
 * gracefully on SIGTERM/SIGINT (drain connections → close DB/Redis → exit).
 */
// Must run before any socket opens (slow-link connect timeouts).
import './config/network.js';
import type { Server } from 'node:http';
import { createApp } from './app.js';
import { flushActivityLog } from './middleware/activityLog.js';
import { connectDatabase, disconnectDatabase, prisma } from './config/database.js';
import { env } from './config/env.js';
import { connectRedis, disconnectRedis } from './config/redis.js';
import { recoverStuckProjects, startWorker, stopMedia } from './media/queue.js';
import { recoverStudio, startStudioWorker, stopStudio } from './studio/queue.js';
import { closeSql } from './studio/sql.js';
import { syncCraftLibrary } from './studio/craft.js';
import { purgeExpiredBin } from './studio/service.js';
import { runStorageLifecycle } from './storage/lifecycle.js';
import { sweepDeadUploads } from './storage/deadUploads.js';
import { syncAllStoredCards } from './musicvideo/lyricVideo.js';
import { sweepOffers } from './handover/service.js';
import { expireTrials } from './billing/trial.js';
import { recoverPrologues } from './musicvideo/prologue.js';
import { runSchedule as runYoutubeSchedule } from './youtube/service.js';
import { DELETE_GRACE_DAYS, purgeDeletedUsers } from './admin360/service.js';
import { migrate } from './studio/sql.js';
import { attachRealtime } from './realtime/ws.js';
import { purgeExpiredRefreshTokens } from './services/auth.service.js';
import { syncEnvAiCredentials } from './services/ai.service.js';
import { loadSecrets } from './vault/secrets.js';
import { scheduleJob, stopJobs } from './services/jobs.service.js';
import { syncEnvCredential, verifyAllCredentials } from './services/mail/mail.service.js';
import { keyStatus, verifyKey } from './services/paystack.service.js';
import { seedSuperAdmin } from './services/seed.service.js';
import { expireReservations } from './services/token.service.js';
import { logger } from './utils/logger.js';
import { getDummyHash } from './utils/password.js';

const SHUTDOWN_TIMEOUT_MS = 15_000;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const PURGE_INTERVAL_MS = HOUR;
const ACTIVITY_RETENTION_DAYS = 180;
/** Sampled successful reads (polling, page loads) are only kept this long; changes and failures keep 180 days. */
const READ_RETENTION_DAYS = 30;

async function main(): Promise<void> {
  await Promise.all([connectDatabase(), connectRedis(), getDummyHash()]);
  for (const warning of env.CONFIG_WARNINGS) logger.warn(warning);

  // Idempotent bootstrap. Failures (e.g. migrations not applied yet) are
  // logged rather than fatal so the API still serves health checks.
  await seedSuperAdmin().catch((error: unknown) => logger.error({ err: error }, 'super admin seed failed'));
  await syncEnvCredential().catch((error: unknown) => logger.error({ err: error }, 'SMTP credential sync failed'));
  await loadSecrets();
  await syncEnvAiCredentials().catch((error: unknown) => logger.error({ err: error }, 'AI credential sync failed'));

  // Direct-SQL migrations at boot (idempotent, one transaction per file). Code that ships with a
  // migration must never run against the old schema: if this fails the studio worker stays off,
  // so nothing paid (video, upscale, master) can start against missing columns.
  const schemaReady = await migrate()
    .then((applied) => {
      if (applied.length) logger.info({ applied }, 'studio migrations applied at boot');
      return true;
    })
    .catch((error: unknown) => {
      logger.error({ err: error }, 'studio migrations failed at boot: studio worker NOT started (fix, then restart or run pnpm studio:migrate)');
      return false;
    });
  // The director's craft library (studio/craft.ts): notes in code, upserted into craft_notes for full-text search.
  if (schemaReady) await syncCraftLibrary();

  if (env.MEDIA_WORKER_INLINE) {
    startWorker();
    if (schemaReady) await startStudioWorker().catch((error: unknown) => logger.error({ err: error }, 'studio worker failed to start'));
    await recoverStudio()
      .then((count) => {
        if (count > 0) logger.info({ count }, 'requeued unfinished studio jobs');
      })
      .catch((error: unknown) => logger.error({ err: error }, 'studio recovery failed (run pnpm studio:migrate?)'));
    await recoverStuckProjects()
      .then((count) => {
        if (count > 0) logger.info({ count }, 'requeued unfinished media projects');
      })
      .catch((error: unknown) => logger.error({ err: error }, 'media project recovery failed'));
  }

  const app = createApp();
  const server: Server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT, env: env.NODE_ENV }, `${env.APP_NAME} api listening`);
  });
  // Keep-alive must outlive any load balancer idle timeout (typically 60s).
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  // Relayed uploads (large videos on slow links) can take longer than Node's 5-minute default.
  server.requestTimeout = 2 * 60 * 60 * 1000;
  // Live job progress over WebSockets (/api/v1/ws).
  const stopRealtime = attachRealtime(server);

  // Recurring work, visible (and runnable) in the super admin console.
  scheduleJob({
    name: 'purge-refresh-tokens',
    description: 'Deletes expired refresh tokens',
    intervalMs: PURGE_INTERVAL_MS,
    run: async () => `${await purgeExpiredRefreshTokens()} token(s) purged`,
  });
  scheduleJob({
    name: 'expire-token-reservations',
    description: 'Releases token holds whose task never settled (crash, abandoned upload)',
    intervalMs: 5 * MINUTE,
    run: async () => `${await expireReservations()} reservation(s) released`,
  });
  scheduleJob({
    name: 'verify-mail-handshakes',
    description: 'Re-runs the SMTP handshake on every mail account',
    intervalMs: 6 * HOUR,
    run: async () => {
      const { ok, failed } = await verifyAllCredentials();
      return `${ok} ok, ${failed} failed`;
    },
  });
  scheduleJob({
    name: 'verify-paystack-keys',
    description: 'Authenticates the configured Paystack test/live keys',
    intervalMs: 6 * HOUR,
    runOnBoot: true,
    run: async () => {
      const modes = (['TEST', 'LIVE'] as const).filter((mode) => keyStatus()[mode]);
      const checks = await Promise.all(modes.map((mode) => verifyKey(mode)));
      return checks.length ? checks.map((check) => `${check.mode.toLowerCase()} ${check.ok ? 'ok' : 'failed'}`).join(', ') : 'no keys configured';
    },
  });
  scheduleJob({
    name: 'prune-activity-logs',
    description: `Deletes request activity logs: successful reads older than ${READ_RETENTION_DAYS} days, everything older than ${ACTIVITY_RETENTION_DAYS} days`,
    // Every 6 hours and at boot: a once-a-day timer never fired on a server redeployed more often than daily
    // (the table had grown to most of the database).
    intervalMs: 6 * HOUR,
    runOnBoot: true,
    run: async () => {
      const now = Date.now();
      const { count } = await prisma.activityLog.deleteMany({
        where: {
          OR: [
            { createdAt: { lt: new Date(now - ACTIVITY_RETENTION_DAYS * 24 * HOUR) } },
            { action: 'READ', statusCode: { lt: 400 }, createdAt: { lt: new Date(now - READ_RETENTION_DAYS * 24 * HOUR) } },
          ],
        },
      });
      return `${count} row(s) deleted`;
    },
  });
  scheduleJob({
    name: 'purge-project-bin',
    description: 'Permanently deletes studio / music video projects left in the bin for the bin period (super admin setting, two months by default)',
    intervalMs: 24 * HOUR,
    runOnBoot: true,
    run: async () => `${await purgeExpiredBin()} project(s) purged`,
  });
  scheduleJob({
    name: 'expire-trials',
    description: 'Ends free trials whose time is up and returns their unspent tokens (never purchased ones)',
    intervalMs: HOUR,
    runOnBoot: true,
    run: expireTrials,
  });
  scheduleJob({
    name: 'recover-cold-opens',
    description: 'Closes cold-open films left "filming" by a restart: charges only what was made, returns the rest of the hold',
    intervalMs: 2 * MINUTE,
    runOnBoot: true,
    run: recoverPrologues,
  });
  scheduleJob({
    name: 'purge-deleted-users',
    description: `Permanently deletes users a super admin deleted more than ${DELETE_GRACE_DAYS} days ago: their workspaces, projects, files and account (waits while their work is still running)`,
    intervalMs: HOUR,
    runOnBoot: true,
    run: purgeDeletedUsers,
  });
  scheduleJob({
    name: 'youtube-films',
    description: 'YouTube films: plans each show two weeks ahead, writes the next scripts, makes films due within the lead time (price held, charged when finished) and publishes them on time',
    intervalMs: 5 * MINUTE,
    runOnBoot: true,
    run: runYoutubeSchedule,
  });
  scheduleJob({
    name: 'project-handovers',
    description: 'Project copies, transfers and duplicates: expires unanswered offers (7 days), runs accepted ones once the project is idle, restarts a copy a restart cut off',
    intervalMs: 2 * MINUTE,
    runOnBoot: true,
    run: sweepOffers,
  });
  scheduleJob({
    name: 'storage-lifecycle',
    description: 'Paid storage: renewal reminders before a pack ends, over-quota warnings, and removal of the oldest generated files after the grace period',
    intervalMs: HOUR,
    run: runStorageLifecycle,
  });
  scheduleJob({
    name: 'sync-lyric-video-lyrics',
    description: 'Makes each project’s lyrics follow its lyric video’s arranged cards (words, line breaks, timing); a no-op once they match',
    intervalMs: 24 * HOUR,
    runOnBoot: true,
    run: syncAllStoredCards,
  });
  scheduleJob({
    name: 'sweep-dead-uploads',
    description: 'Deletes file rows left pending for over two days whose file never arrived (abandoned uploads, crashed renders)',
    intervalMs: 24 * HOUR,
    runOnBoot: true,
    run: sweepDeadUploads,
  });
  if (env.MEDIA_WORKER_INLINE) {
    scheduleJob({
      name: 'recover-media-jobs',
      description: 'Requeues media projects left without a live job',
      intervalMs: 10 * MINUTE,
      run: async () => `${await recoverStuckProjects()} project(s) checked`,
    });
  }

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    stopJobs();
    void stopRealtime();

    const forceExit = setTimeout(() => {
      logger.error('graceful shutdown timed out; forcing exit');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceExit.unref();

    server.close((closeError) => {
      if (closeError) logger.error({ err: closeError }, 'error while closing http server');
      Promise.allSettled([stopMedia(), stopStudio(), flushActivityLog().then(() => disconnectDatabase()), closeSql(), disconnectRedis()])
        .then(() => {
          logger.info('shutdown complete');
          process.exit(closeError ? 1 : 0);
        })
        .catch(() => process.exit(1));
    });
    server.closeIdleConnections();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

process.on('unhandledRejection', (reason) => {
  logger.fatal({ err: reason }, 'unhandled promise rejection');
  process.exit(1);
});
process.on('uncaughtException', (error) => {
  logger.fatal({ err: error }, 'uncaught exception');
  process.exit(1);
});

main().catch((error: unknown) => {
  logger.fatal({ err: error }, 'failed to start');
  process.exit(1);
});
