import 'dotenv/config';
import './shared/utils/zod-locale.js';
import { buildMidyearImportService } from './modules/finance/midyear-import.service.js';

import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import multipart from '@fastify/multipart';
import { sql } from 'drizzle-orm';
import Fastify from 'fastify';

import { Queue, Worker } from 'bullmq';
import { closeSharedRedis, getSharedRedis } from './shared/queue/shared-redis.js';
import {
  dispatchToOperationalTenants,
  isTenantDispatchJob,
  isTenantJobBlocked,
  removeLegacyTenantSchedulers,
  TENANT_DISPATCH_DATA,
  type TenantDispatchJobData,
} from './shared/queue/tenant-dispatch.js';

import { assertRequiredSecrets } from './shared/utils/required-secrets.js';
import { assertValidNodeEnv, listRelaxedProductionSafeguards } from './shared/config/runtime-environment.js';
import { assertNoMockNotificationsInProduction } from './shared/config/mock-notifications.js';
import { assertNoSharedImportPasswordInProduction } from './shared/config/shared-import-password.js';
import { createRequestPathRedis } from './shared/cache/request-redis.js';
import { rateLimitPluginOptions } from './shared/utils/rate-limit.js';
import { globalErrorPayload, ROUTE_NOT_FOUND_MESSAGE } from './shared/http/error-messages.js';
import { resolveTrustProxy } from './shared/utils/trust-proxy.js';
import { getSchemaVersionStatus, isSchemaReadinessBlocking } from './shared/database/schema-version.js';
import { registerRequestIdHeaderHook, registerResponseHooks } from './shared/http/response-hooks.js';
import { initSentry, captureException, isSentryEnabled } from './shared/observability/sentry.js';
import { registerSwagger } from './shared/observability/swagger.js';
import { initWebPush } from './shared/push/web-push.js';

// Sécurité (03/12/2026) : une valeur proche de « production » mal saisie désactiverait les protections en silence.
assertValidNodeEnv();
assertRequiredSecrets();
// Audit F2-U6-12 : pas d'envoi factice (SMS_MOCK / EMAIL_MOCK) en production sans autorisation explicite.
assertNoMockNotificationsInProduction();
// Audit F2-U7-08 : pas de mot de passe commun pour les professeurs importés en production.
assertNoSharedImportPasswordInProduction();
initSentry();
initWebPush();

import adminController from './modules/admin/admin.controller.js';
import academicController from './modules/academic/academic.controller.js';
import classDecisionsController from './modules/class-decisions/class-decisions.controller.js';
import conductController from './modules/conduct/conduct.controller.js';
import conductReviewController from './modules/conduct-review/conduct-review.controller.js';
import riskController from './modules/risk/risk.controller.js';
import dashboardActionsController from './modules/dashboard-actions/dashboard-actions.controller.js';
import reportCardsController from './modules/report-cards/report-cards.controller.js';
import attendanceController from './modules/attendance/attendance.controller.js';
import { runAttendanceMissingQrScanHandler } from './modules/attendance/attendance.worker-handler.js';
import { runAbsenceMarkingForSchema } from './modules/attendance/attendance.absence-marking.worker.js';
import {
  FINANCIAL_CACHE_QUEUE_NAME,
  processFinancialCacheJob,
} from './modules/finance/financial-cache.queue.js';
import {
  FINANCIAL_ALERTS_QUEUE_NAME,
  type FinancialAlertsJobData,
} from './modules/finance/financial-alerts.queue.js';
import { geoAutoApproveWorker, scheduleGeoAutoApprove } from './modules/attendance/attendance.geo-auto-approve.worker.js';
import authController from './modules/auth/auth.controller.js';
import billingController from './modules/billing/billing.controller.js'
import dashboardController from './modules/dashboard/dashboard.controller.js';
import { BILLING_PDF_QUEUE_NAME, createBillingPdfQueue } from './modules/billing/billing.queue.js'
import { createBillingPdfWorker } from './modules/billing/billing.queue.js';
import documentsController from './modules/documents/documents.controller.js';
import enrollmentsController from './modules/enrollments/enrollments.controller.js';
import financeController from './modules/finance/finance.controller.js';
import importExportController from './modules/import-export/import.controller.js';
import notificationsController from './modules/notifications/notifications.controller.js';
import permissionsController from './modules/permissions/permissions.controller.js';
import schoolIdentityController from './modules/permissions/school-identity.controller.js';
import parentPortalController from './modules/parent-portal/parent-portal.controller.js';
import pushController from './modules/push/push.controller.js';
import { registerPushEventListeners } from './modules/push/push.listeners.js';
import {
  createNotificationsQueue,
  createNotificationsWorker,
  NOTIFICATIONS_QUEUE_NAME,
} from './modules/notifications/notifications.queue.js';
import { defaultRepository } from './modules/notifications/notifications.repository.js';
import {
  NotificationsService,
  defaultEmailSender,
  defaultSmsSender,
} from './modules/notifications/notifications.service.js';
import roomsController from './modules/rooms/rooms.controller.js';
import schoolController from './modules/school/school.controller.js';
import subscriptionsController from './modules/subscriptions/subscriptions.controller.js';
import {
  createSubscriptionMaintenanceQueue,
  createSubscriptionMaintenanceWorker,
} from './modules/subscriptions/subscriptions.maintenance.js';
import studentsController from './modules/students/students.controller.js';
import scheduleController from './modules/schedule/schedule.controller.js';
import lessonLogController from './modules/lesson-log/lesson-log.controller.js';
import {
  createLessonLogRemindersQueue,
  createLessonLogRemindersWorker,
  LESSON_LOG_REMINDERS_QUEUE_NAME,
  scheduleLessonLogReminders,
} from './modules/lesson-log/lesson-log.worker.js';
import parentFeedController from './modules/parent-feed/parent-feed.controller.js';
import {
  createParentFeedQueue,
  createParentFeedWorker,
  PARENT_FEED_QUEUE_NAME,
  scheduleParentFeed,
} from './modules/parent-feed/parent-feed.worker.js';
import teachersController from './modules/teachers/teachers.controller.js';
import validationsController from './modules/validations/validations.controller.js';
import { closeDbPool, db } from './shared/database/db.js';
import { registerSalaryEventListeners } from './modules/salaries/salaries.service.js';
import { qrAlertQueue, geoAutoApproveQueue } from './shared/queue/queue.js';
import {
  attachFailedHandler,
  createDeadLetterQueue,
} from './shared/queue/dead-letter-queue.js';
import { PROCESS_ROLE, RUNS_WORKERS, workerRunOptions } from './shared/queue/process-role.js';
import { listAppliedDefaults, listDegradedFeatures } from './shared/config/degraded-features.js';
import { randomUUID } from 'node:crypto';
import { loggerOptions, safeErrorSerializer } from './shared/observability/logger.js';

// Audit F-T9-05 : identifiant de requête unique (UUID), repris de l'en-tête x-request-id
// s'il est fourni et bien formé (corrélation proxy → API → journaux), renvoyé au client ;
// journaux sans paramètres SQL (loggerOptions).
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{8,64}$/;
const app = Fastify({
  logger: {
    level: loggerOptions.level,
    serializers: {
      err: (error: Error) => safeErrorSerializer(error) as { [key: string]: unknown; type: string; message: string; stack: string },
    },
  },
  trustProxy: resolveTrustProxy(), // audit Fix-Lot 5 : par adresse (le nombre de sauts n'est plus accepté par Fastify)
  requestIdHeader: false,
  genReqId: (req) => {
    const incoming = req.headers['x-request-id'];
    return typeof incoming === 'string' && REQUEST_ID_PATTERN.test(incoming) ? incoming : randomUUID();
  },
});
registerRequestIdHeaderHook(app);
const relaxedSafeguards = listRelaxedProductionSafeguards();
if (relaxedSafeguards.length > 0) {
  app.log.warn({ nodeEnv: process.env.NODE_ENV ?? null, relaxed: relaxedSafeguards }, '[security] protections de production désactivées (NODE_ENV différent de production)');
}
const port = Number(process.env.PORT || 3000);
const sharedRedis = getSharedRedis();
const deadLetterQueue = createDeadLetterQueue(sharedRedis);
const billingPdfQueue = createBillingPdfQueue(sharedRedis)
const notificationsQueue = createNotificationsQueue(sharedRedis);
const billingWorker = createBillingPdfWorker(sharedRedis);
const subscriptionsMaintenanceQueue = createSubscriptionMaintenanceQueue(sharedRedis);
const subscriptionsMaintenanceWorker = createSubscriptionMaintenanceWorker(sharedRedis, notificationsQueue);
const notificationsWorker = createNotificationsWorker(sharedRedis, {
  repository: defaultRepository,
  smsSender: defaultSmsSender,
  emailSender: defaultEmailSender,
  // Audit F-T2-06 : traitement attendu par le worker (nouvel essai BullMQ en cas d'erreur),
  // au lieu d'un événement « tire et oublie ».
  onDeferredStudentAbsent: (data) => notificationsService.handleStudentAbsent({
    tenantId: data.tenantId,
    schemaName: data.schemaName,
    studentId: data.studentId,
    scheduleId: data.scheduleId,
    studentFirstName: data.studentFirstName,
    parentPhone: data.parentPhone,
    parentEmail: data.parentEmail,
    subject: data.subject,
    date: data.date,
    schoolPhone: data.schoolPhone,
  }),
});

attachFailedHandler(notificationsWorker, 'notifications-sms', { deadLetterQueue, logger: app.log });
attachFailedHandler(billingWorker, BILLING_PDF_QUEUE_NAME, { deadLetterQueue, logger: app.log });
attachFailedHandler(subscriptionsMaintenanceWorker, 'subscription-maintenance', { deadLetterQueue, logger: app.log });
const qrAlertWorker = new Worker(
  'qr-alert',
  async (job) => {
    await runAttendanceMissingQrScanHandler({
      schemaName: job.data.schemaName,
      date: job.data.date,
    });
  },
  {
    connection: sharedRedis,
    concurrency: Number(process.env.QR_WORKER_CONCURRENCY ?? 5),
    ...workerRunOptions,
  }
);
attachFailedHandler(qrAlertWorker, 'qr-alert', { deadLetterQueue, logger: app.log });
const absenceMarkingQueue = new Queue('absence-marking', { connection: sharedRedis });
const absenceMarkingWorker = new Worker(
  'absence-marking',
  async (job) => {
    // Audit F-T3-01/02 : le répartiteur crée un job par école active à chaque exécution.
    if (isTenantDispatchJob(job.data)) {
      return dispatchToOperationalTenants(absenceMarkingQueue, 'mark-absences', String(job.id));
    }
    if (await isTenantJobBlocked(job.data.schemaName)) return { skipped: true };
    return runAbsenceMarkingForSchema({ schemaName: job.data.schemaName });
  },
  {
    connection: sharedRedis,
    concurrency: Number(process.env.ABSENCE_MARKING_WORKER_CONCURRENCY ?? 5),
    ...workerRunOptions,
  }
);
attachFailedHandler(absenceMarkingWorker, 'absence-marking', { deadLetterQueue, logger: app.log });
attachFailedHandler(geoAutoApproveWorker, 'geo-auto-approve', { deadLetterQueue, logger: app.log });
const financialCacheQueue = new Queue(FINANCIAL_CACHE_QUEUE_NAME, { connection: sharedRedis });
const financialCacheWorker = new Worker(
  FINANCIAL_CACHE_QUEUE_NAME,
  async (job) => {
    if (isTenantDispatchJob(job.data)) {
      return dispatchToOperationalTenants(financialCacheQueue, 'recalculate-financial-cache', String(job.id));
    }
    if (await isTenantJobBlocked(job.data.schemaName)) return { skipped: true };
    const result = await processFinancialCacheJob(job);
    // Tâche 7b : régénère les action items du dashboard directeur après le cache.
    const { runDashboardActionsForSchema } = await import(
      './modules/dashboard-actions/dashboard-actions.worker.js'
    );
    // Audit F-T7-33 : le cache est déjà à jour ; une erreur du tableau de bord
    // ne doit pas faire échouer (puis rejouer) le job financier.
    await runDashboardActionsForSchema({ schemaName: job.data.schemaName }).catch((error) =>
      app.log.warn({ err: error, schemaName: job.data.schemaName }, '[financial-cache] dashboard actions refresh failed'));
    return result;
  },
  {
    connection: sharedRedis,
    concurrency: Number(process.env.FINANCIAL_CACHE_WORKER_CONCURRENCY ?? 2),
    ...workerRunOptions,
  }
);
attachFailedHandler(financialCacheWorker, 'financial-cache', { deadLetterQueue, logger: app.log });
// Relances de paiement : file distincte du cache pour qu'aucun worker ne
// consomme silencieusement les jobs de l'autre traitement.
const financialAlertsQueue = new Queue<FinancialAlertsJobData | TenantDispatchJobData>(FINANCIAL_ALERTS_QUEUE_NAME, { connection: sharedRedis });
const financialAlertsWorker = new Worker(
  FINANCIAL_ALERTS_QUEUE_NAME,
  async (job) => {
    if (isTenantDispatchJob(job.data)) {
      return dispatchToOperationalTenants(financialAlertsQueue, 'daily-financial-alerts', String(job.id));
    }
    if (await isTenantJobBlocked(job.data.schemaName)) return { skipped: true };
    const { runFinancialAlertsForSchema } = await import(
      './modules/finance/financial-alerts.worker.js'
    );
    return runFinancialAlertsForSchema({
      schemaName: job.data.schemaName,
      smsQueue: notificationsQueue,
    });
  },
  {
    connection: sharedRedis,
    concurrency: 1,
    ...workerRunOptions,
  }
);
attachFailedHandler(financialAlertsWorker, FINANCIAL_ALERTS_QUEUE_NAME, { deadLetterQueue, logger: app.log });
// Cahier de textes : rappels programmés / automatiques et notifications parents (outbox), toutes les 5 min.
const lessonLogRemindersQueue = createLessonLogRemindersQueue(sharedRedis);
const lessonLogRemindersWorker = createLessonLogRemindersWorker(sharedRedis, lessonLogRemindersQueue);
attachFailedHandler(lessonLogRemindersWorker, LESSON_LOG_REMINDERS_QUEUE_NAME, { deadLetterQueue, logger: app.log });
const parentFeedQueue = createParentFeedQueue(sharedRedis);
const parentFeedWorker = createParentFeedWorker(sharedRedis, parentFeedQueue);
attachFailedHandler(parentFeedWorker, PARENT_FEED_QUEUE_NAME, { deadLetterQueue, logger: app.log });
const notificationsService = new NotificationsService({
  smsQueue: notificationsQueue,
});
let maintenanceCache: {
  fetchedAt: number;
  mode: boolean;
  message: string;
} = {
  fetchedAt: 0,
  mode: false,
  message: 'Mise à jour en cours',
};

const loadMaintenanceState = async (): Promise<{ mode: boolean; message: string }> => {
  const now = Date.now();
  if (now - maintenanceCache.fetchedAt < 15000) {
    return { mode: maintenanceCache.mode, message: maintenanceCache.message };
  }

  try {
    const result = await db.execute<{
      maintenance_mode: boolean;
      maintenance_message: string;
    }>(sql.raw(`
      SELECT maintenance_mode, maintenance_message
      FROM public.app_settings
      ORDER BY updated_at DESC
      LIMIT 1
    `));

    const row = result.rows?.[0];
    maintenanceCache = {
      fetchedAt: now,
      mode: row?.maintenance_mode ?? false,
      message: row?.maintenance_message ?? 'Mise à jour en cours',
    };
  } catch (error) {
    app.log.warn(
      { err: error instanceof Error ? error.message : 'unknown' },
      '[maintenance] fallback disabled (app_settings unavailable)'
    );
    maintenanceCache = {
      fetchedAt: now,
      mode: false,
      message: 'Mise à jour en cours',
    };
  }

  return { mode: maintenanceCache.mode, message: maintenanceCache.message };
};

notificationsService.start();
registerSalaryEventListeners();
registerPushEventListeners();

const corsOrigins = process.env.CORS_ORIGINS
  ?.split(',')
  .map((s) => s.trim())
  .filter(Boolean);

// Audit T9 : CORS_ORIGINS n'est plus bloquante. Absente en production, aucune origine
// externe n'est autorisée (réglage le plus strict) : le front est servi sur le même domaine
// que l'API (proxy nginx /api/v1/), il n'a pas besoin de CORS. En développement : tout.
const corsOrigin: string[] | boolean = corsOrigins && corsOrigins.length > 0
  ? corsOrigins
  : process.env.NODE_ENV !== 'production';

app.register(cors, {
  origin: corsOrigin,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
});
app.register(helmet, {
  // CSP restrictive : l'API ne sert que du JSON, donc aucun script/style/frame
  // n'a à s'exécuter. `frame-ancestors 'none'` bloque le clickjacking.
  // Swagger UI met sa propre CSP sur ses routes (`staticCSP: true`), donc cette
  // politique globale ne casse pas /docs.
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'none'"],
      formAction: ["'none'"],
    },
  },
  hsts: { maxAge: 31_536_000, includeSubDomains: true, preload: true },
  crossOriginResourcePolicy: { policy: 'same-site' },
  crossOriginOpenerPolicy: { policy: 'same-origin' },
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
});
// Audit F-T1-03 : compteurs dans Redis (partagés entre instances), échec rapide si Redis tombe.
const rateLimitRedis = createRequestPathRedis();
app.register(
  rateLimit,
  rateLimitPluginOptions({ redis: rateLimitRedis, nameSpace: 'ivoiredu-rate-limit-' })
);
// Audit F-T4-06 : etag puis compression (hooks partagés avec le harnais d'intégration, F2-U8-02).
void registerResponseHooks(app);
app.register(multipart, {
  limits: {
    fileSize: 10 * 1024 * 1024,
  },
});

if (process.env.NODE_ENV !== 'production' || process.env.ENABLE_SWAGGER === 'true') {
  void registerSwagger(app);
}

app.addHook('onRequest', async (request, reply) => {
  const path = request.url.split('?')[0] ?? '';
  if (
    path.startsWith('/api/v1/admin') ||
    path.startsWith('/api/v1/auth') ||
    path === '/health'
  ) {
    return;
  }

  const state = await loadMaintenanceState();
  if (!state.mode) {
    return;
  }

  // Audit F2-U8-01 : `return reply` pour que la chaîne s'arrête (reply.sent reste faux sous un onSend asynchrone).
  return reply.code(503).send({
    error: state.message,
    code: 'MAINTENANCE_MODE',
    statusCode: 503,
  });
});

app.register(authController);
app.register(adminController, {
  deadLetterQueue,
  midyearImportFactory: buildMidyearImportService,
  // Audit F-T3-07 : files cibles du rejeu DLQ, indexées par leur nom réel.
  replayQueues: {
    [NOTIFICATIONS_QUEUE_NAME]: notificationsQueue,
    [BILLING_PDF_QUEUE_NAME]: billingPdfQueue,
    'subscription-maintenance': subscriptionsMaintenanceQueue,
    'qr-alert': qrAlertQueue,
    'absence-marking': absenceMarkingQueue,
    'geo-auto-approve': geoAutoApproveQueue,
    [FINANCIAL_CACHE_QUEUE_NAME]: financialCacheQueue,
    [FINANCIAL_ALERTS_QUEUE_NAME]: financialAlertsQueue,
  },
});
app.register(academicController);
app.register(classDecisionsController);
app.register(conductController);
app.register(conductReviewController);
app.register(riskController);
app.register(dashboardActionsController);
app.register(reportCardsController, { pdfQueue: billingPdfQueue });
app.register(attendanceController, { pdfQueue: billingPdfQueue, notifQueue: notificationsQueue });
app.register(dashboardController);
app.register(notificationsController, { smsQueue: notificationsQueue });
app.register(billingController, { billingPdfQueue })
app.register(studentsController, { pdfQueue: billingPdfQueue, smsQueue: notificationsQueue });
app.register(teachersController, { pdfQueue: billingPdfQueue });
app.register(validationsController);
app.register(scheduleController);
app.register(roomsController);
app.register(documentsController);
app.register(enrollmentsController, { pdfQueue: billingPdfQueue, smsQueue: notificationsQueue });
app.register(financeController, { pdfQueue: billingPdfQueue });
app.register(schoolController);
app.register(importExportController);
app.register(permissionsController);
app.register(schoolIdentityController);
app.register(subscriptionsController, { pdfQueue: billingPdfQueue, smsQueue: notificationsQueue });
app.register(parentPortalController);
app.register(pushController);
app.register(lessonLogController);
app.register(parentFeedController);

app.get('/health', async () => ({ status: 'ok' }));

// Audit F-T8-02 / F-T8-03 : chaque contrôle est borné (une dépendance gelée ne doit pas
// figer la sonde) et un processus qui exécute les workers vérifie qu'ils tournent.
const READY_CHECK_TIMEOUT_MS = Number(process.env.READY_CHECK_TIMEOUT_MS ?? 1_000);
const withinReadyTimeout = async (check: () => Promise<unknown>): Promise<boolean> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      check(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), READY_CHECK_TIMEOUT_MS); }),
    ]);
    return true;
  } catch (error) {
    app.log.warn({ err: error instanceof Error ? error.message : 'unknown' }, '[ready] check failed');
    return false;
  } finally {
    clearTimeout(timer);
  }
};
const readinessWorkers = (): Array<{ name: string; isRunning: () => boolean }> => [
  { name: 'notifications-sms', isRunning: () => notificationsWorker.isRunning() },
  { name: BILLING_PDF_QUEUE_NAME, isRunning: () => billingWorker.isRunning() },
  { name: 'subscription-maintenance', isRunning: () => subscriptionsMaintenanceWorker.isRunning() },
  { name: 'qr-alert', isRunning: () => qrAlertWorker.isRunning() },
  { name: 'absence-marking', isRunning: () => absenceMarkingWorker.isRunning() },
  { name: 'geo-auto-approve', isRunning: () => geoAutoApproveWorker.isRunning() },
  { name: 'financial-cache', isRunning: () => financialCacheWorker.isRunning() },
  { name: FINANCIAL_ALERTS_QUEUE_NAME, isRunning: () => financialAlertsWorker.isRunning() },
  { name: LESSON_LOG_REMINDERS_QUEUE_NAME, isRunning: () => lessonLogRemindersWorker.isRunning() },
  { name: PARENT_FEED_QUEUE_NAME, isRunning: () => parentFeedWorker.isRunning() },
];

app.get('/ready', async (_request, reply) => {
  const [dbReady, redisReady] = await Promise.all([
    withinReadyTimeout(() => db.execute(sql`SELECT 1`)),
    withinReadyTimeout(() => sharedRedis.ping()),
  ]);
  // Audit F2-U6-03 : version du schéma des écoles (mise en cache, jamais bloquant par défaut, voir schema-version.ts).
  const schema = dbReady ? await getSchemaVersionStatus() : null;
  const schemaBlocking = isSchemaReadinessBlocking(schema);
  const stoppedWorkers = RUNS_WORKERS
    ? readinessWorkers().filter((worker) => !worker.isRunning()).map((worker) => worker.name)
    : [];
  const checks = { db: dbReady, redis: redisReady, workers: stoppedWorkers.length === 0, schema: !schemaBlocking, role: PROCESS_ROLE };
  // Audit T9 : fonctions en veille faute de configuration (non bloquant : la sonde reste à 200).
  const degraded = listDegradedFeatures().map(({ feature, variables }) => ({ feature, variables }));
  if (schema && schema.behind > 0) degraded.push({ feature: 'schema-behind', variables: [`${schema.behind} école(s) en retard sur ${schema.latest}`] });
  if (!dbReady || !redisReady || stoppedWorkers.length > 0 || schemaBlocking) {
    return reply.code(503).send({ status: 'not_ready', checks, stoppedWorkers, schema, degraded });
  }
  return reply.send({ status: 'ready', checks, schema, degraded });
});

app.addHook('onResponse', async (request, reply) => {
  request.log.info(
    {
      tenant_id: request.claims?.tenantId,
      schema: request.claims?.schemaName,
      user_id: request.claims?.sub,
      role: request.claims?.role,
      method: request.method,
      url: request.url,
      status: reply.statusCode,
      duration_ms: reply.elapsedTime,
    },
    'http_response'
  );
});

// Enregistré INCONDITIONNELLEMENT : le masquage des 5xx en prod ne doit jamais
// dépendre de la présence de Sentry. Sans ce handler, Fastify répondrait avec
// son handler par défaut et fuiterait error.message / la stack sur toute
// exception non gérée. Le reporting Sentry reste optionnel à l'intérieur.
app.setErrorHandler((rawError, request, reply) => {
  const error = rawError as Error & { statusCode?: number; code?: string };
  if (isSentryEnabled()) {
    captureException(error, {
      schemaName: request.claims?.schemaName,
      userId: request.claims?.sub,
      tenantId: request.claims?.tenantId,
      route: request.routeOptions?.url ?? request.url,
    });
  }
  request.log.error({ err: error.message, url: request.url }, 'request_error');
  if (reply.sent) return;
  const payload = globalErrorPayload(error);
  reply.code(payload.statusCode).send(payload);
});

// Route inconnue : réponse au format d'erreur de l'API, en français (au lieu de « Route GET:/x not found »).
app.setNotFoundHandler((_request, reply) => {
  reply.code(404).send({ error: ROUTE_NOT_FOUND_MESSAGE, code: 'ROUTE_NOT_FOUND', statusCode: 404 });
});

app.addHook('onClose', async () => {
  // Audit F-T3-05 : on arrête d'abord TOUS les workers en parallèle (chacun
  // attend la fin de ses jobs en cours), puis les files, Redis et PostgreSQL.
  notificationsService.stop();
  const closeAll = async (label: string, closers: Array<() => Promise<unknown>>): Promise<void> => {
    const results = await Promise.allSettled(closers.map((close) => close()));
    results.forEach((result) => {
      if (result.status === 'rejected') {
        app.log.error({ err: result.reason instanceof Error ? result.reason.message : String(result.reason) }, `[shutdown] ${label} close failed`);
      }
    });
  };
  await closeAll('workers', [
    () => billingWorker.close(),
    () => notificationsWorker.close(),
    () => subscriptionsMaintenanceWorker.close(),
    () => qrAlertWorker.close(),
    () => absenceMarkingWorker.close(),
    () => geoAutoApproveWorker.close(),
    () => financialCacheWorker.close(),
    () => financialAlertsWorker.close(),
    () => lessonLogRemindersWorker.close(),
    () => parentFeedWorker.close(),
  ]);
  await closeAll('queues', [
    () => billingPdfQueue.close(),
    () => notificationsQueue.close(),
    () => subscriptionsMaintenanceQueue.close(),
    () => qrAlertQueue.close(),
    () => absenceMarkingQueue.close(),
    () => geoAutoApproveQueue.close(),
    () => financialCacheQueue.close(),
    () => financialAlertsQueue.close(),
    () => lessonLogRemindersQueue.close(),
    () => parentFeedQueue.close(),
    () => deadLetterQueue.close(),
  ]);
  await closeAll('connections', [
    () => closeSharedRedis(),
    async () => rateLimitRedis.disconnect(),
    () => closeDbPool(),
  ]);
});

// Audit F-T3-05 : un déploiement envoie SIGTERM. Sans gestionnaire, Node en
// PID 1 l'ignore et finit tué par SIGKILL (requêtes coupées, jobs abandonnés).
const SHUTDOWN_TIMEOUT_MS = Number(process.env.SHUTDOWN_TIMEOUT_MS ?? 25_000);
let shuttingDown = false;
const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal, timeoutMs: SHUTDOWN_TIMEOUT_MS }, '[shutdown] started');
  const forceExit = setTimeout(() => {
    app.log.error({ signal }, '[shutdown] timeout reached, forcing exit');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExit.unref();
  try {
    await app.close();
    app.log.info({ signal }, '[shutdown] completed');
    process.exit(0);
  } catch (error) {
    app.log.error({ err: error instanceof Error ? error.message : String(error) }, '[shutdown] failed');
    process.exit(1);
  }
};
process.once('SIGTERM', (signal) => void shutdown(signal));
process.once('SIGINT', (signal) => void shutdown(signal));

const start = async (): Promise<void> => {
  try {
    const subscriptionMaintenanceSchemaName =
      process.env.SUBSCRIPTION_MAINTENANCE_SCHEMA ?? 'school_sainte_marie';

    // Schedule geo auto-approve job (daily at 3 AM)
    await scheduleGeoAutoApprove();

    // Audit F-T3-01/02 : une planification globale par file. Son job
    // « répartiteur » liste les écoles trial/active provisionnées à CHAQUE
    // exécution : une école créée après le démarrage est couverte, une école
    // suspendue n'est plus traitée. Les anciennes planifications par école
    // (une par tenant, créées au démarrage) sont supprimées.
    await absenceMarkingQueue.upsertJobScheduler(
      'absence-marking-all',
      { pattern: '*/15 6-18 * * 1-6', tz: 'Africa/Abidjan' },
      { name: 'dispatch-absence-marking', data: TENANT_DISPATCH_DATA }
    );
    await removeLegacyTenantSchedulers(absenceMarkingQueue, ['absence-marking-all']);

    await subscriptionsMaintenanceQueue.upsertJobScheduler(
      'subscription-maintenance-daily',
      {
        pattern: '0 8 * * *',
        tz: 'Africa/Abidjan',
      },
      {
        name: 'daily-subscription-maintenance',
        data: { schemaName: subscriptionMaintenanceSchemaName },
      }
    );
    await notificationsQueue.upsertJobScheduler(
      'teacher-daily-summary-18h',
      {
        pattern: '0 18 * * *',
        tz: 'Africa/Abidjan',
      },
      {
        name: 'teacher-daily-summary-all',
        data: { type: 'teacher-daily-summary-all' },
      }
    );
    await notificationsQueue.upsertJobScheduler(
      'validation-daily-summary-9h',
      {
        pattern: '0 9 * * 1-6',
        tz: 'Africa/Abidjan',
      },
      {
        name: 'validation-daily-summary-all',
        data: { type: 'validation-daily-summary-all' },
      }
    );
    // Relances financières : quotidiennes à 06:00 (faible activité).
    await financialAlertsQueue.upsertJobScheduler(
      'financial-alerts-all',
      { pattern: '0 6 * * 1-6', tz: 'Africa/Abidjan' },
      { name: 'dispatch-financial-alerts', data: TENANT_DISPATCH_DATA }
    );
    await removeLegacyTenantSchedulers(financialAlertsQueue, ['financial-alerts-all']);
    // Cache financier : recalcul sur les heures d'activité scolaire, plus un
    // recalcul nocturne qui garantit la bascule de situation à date.
    await financialCacheQueue.upsertJobScheduler(
      'financial-cache-all',
      { pattern: '*/15 6-18 * * 1-6', tz: 'Africa/Abidjan' },
      { name: 'dispatch-financial-cache', data: TENANT_DISPATCH_DATA }
    );
    await financialCacheQueue.upsertJobScheduler(
      'financial-cache-daily-all',
      { pattern: '5 0 * * *', tz: 'Africa/Abidjan' },
      { name: 'dispatch-financial-cache', data: TENANT_DISPATCH_DATA }
    );
    await removeLegacyTenantSchedulers(financialCacheQueue, ['financial-cache-all', 'financial-cache-daily-all']);
    await scheduleLessonLogReminders(lessonLogRemindersQueue);
    await scheduleParentFeed(parentFeedQueue);
    // Audit T9 : variables non vitales absentes → avertissement, jamais d'arrêt.
    for (const item of listDegradedFeatures()) {
      app.log.warn({ feature: item.feature, variables: item.variables }, `[startup] fonction dégradée : ${item.impact}`);
    }
    for (const message of listAppliedDefaults()) app.log.info(`[startup] réglage par défaut : ${message}`);
    // Audit F-T8-05 : rôle du processus (all | api | worker), visible dans les journaux.
    app.log.info({ role: PROCESS_ROLE, runsWorkers: RUNS_WORKERS }, '[startup] process role');
    await app.listen({ port, host: '0.0.0.0' });
    console.log(`Server listening on port ${port}`);
  } catch (error) {
    app.log.error(error);
    process.exit(1);
  }
};

void start(); 
