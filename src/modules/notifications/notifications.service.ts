import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import type { Queue } from 'bullmq';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { db, withTenantSchema } from '../../shared/database/db.js';
import { isParentStudentEligible } from '../../shared/auth/parent-eligibility.js';
import { off as defaultOff, on as defaultOn } from '../../shared/events/event-bus.js';
import { logger, logSwallowed } from '../../shared/observability/logger.js';
import {
  monthKeyInBusinessTimezone,
} from '../../shared/utils/business-time.js';
import type {
  EventMap,
  EnrollmentDocumentsMissingPayload,
  StudentAbsentPayload,
  SubscriptionExpiredPayload,
  ConductEducatorAssignedPayload,
  SubscriptionRevenuePayoutPayload,
  TeacherAttendanceApprovedPayload,
  TeacherAttendanceRejectedPayload,
  TeacherEndScanActionPayload,
  TeacherEndScanWarningPayload,
  TeacherQrAlertPayload,
  TeacherQrInvalidPayload,
  TeacherSanctionCancelledPayload,
} from '../../shared/events/events.types.js';
import type { NotificationType } from '../../shared/types/index.js';

import type {
  NotificationEmailJobData,
  NotificationJobData,
  NotificationSmsJobData,
  SmsResult,
  SmsSender,
  EmailSender,
} from './notifications.queue.js';
import {
  buildPaymentReminderEmailText,
  buildTeacherQrAlertSms,
  renderSmsTemplate,
} from './notifications.sms.js';
import {
  defaultRepository,
  type NotificationsRepository,
  type TenantDbLike,
} from './notifications.repository.js';
import {
  SubscriptionsRepository,
  type ParentAlertContactRow,
} from '../subscriptions/subscriptions.repository.js';
import { SubscriptionsService } from '../subscriptions/subscriptions.service.js';
import { formatDecimalHours } from '../../shared/utils/time.js';
import { isSchoolSmsSendingEnabled, SMS_DISABLED_BY_PLAN_MESSAGE } from '../../shared/utils/school-sms-gate.js';
import { areMockNotificationsAllowed, isProductionEnv } from '../../shared/config/mock-notifications.js';
import {
  approvedImpactSentence,
  isReducedHours,
  normalizeTeacherContract,
  notCountedImpactSentence,
  sanctionShortSentence,
  warningNoImpactSentence,
} from '../../shared/attendance/hours-impact.js';

type NotificationsServiceDeps = {
  withTenantSchema: <T>(
    schemaName: string,
    callback: (tenantDb: TenantDbLike) => Promise<T>
  ) => Promise<T>;
  eventBus: {
    on: <K extends keyof Pick<EventMap, 'teacher.late' | 'teacher.qr_alert' | 'teacher.qr_invalid' | 'teacher.attendance_rejected' | 'teacher.attendance_approved' | 'teacher.end_scan_action' | 'teacher.sanction_cancelled' | 'teacher.end_scan_warning' | 'student.absent' | 'enrollment.documents_missing' | 'subscription.expired' | 'subscription.revenue_payout' | 'conduct.educator_assigned'>>(
      event: K,
      handler: (payload: EventMap[K]) => void
    ) => void;
    off: <K extends keyof Pick<EventMap, 'teacher.late' | 'teacher.qr_alert' | 'teacher.qr_invalid' | 'teacher.attendance_rejected' | 'teacher.attendance_approved' | 'teacher.end_scan_action' | 'teacher.sanction_cancelled' | 'teacher.end_scan_warning' | 'student.absent' | 'enrollment.documents_missing' | 'subscription.expired' | 'subscription.revenue_payout' | 'conduct.educator_assigned'>>(
      event: K,
      handler: (payload: EventMap[K]) => void
    ) => void;
  };
  repository: NotificationsRepository;
  smsQueue: Queue<NotificationJobData>;
};

const defaultDeps = {
  withTenantSchema,
  eventBus: {
    on: defaultOn,
    off: defaultOff,
  },
  repository: defaultRepository,
};

type SmsPlatformRuntimeConfig = {
  provider: 'mock' | 'infobip' | 'africas_talking' | 'twilio' | 'smsmode' | 'custom';
  apiBaseUrl: string | null;
  apiKey: string | null;
  senderId: string;
  fallbackSenderId: string | null;
  smsMaintenanceMode: boolean;
  smsMaintenanceMessage: string;
};

let smsConfigCache: { fetchedAt: number; value: SmsPlatformRuntimeConfig } | null = null;

const SMS_TEMPLATE_STUDENT_ABSENT_TYPE = 'student_absent_parent';
const SMS_TEMPLATE_PAYMENT_REMINDER_TYPE = 'payment_reminder';

const DEFAULT_STUDENT_ABSENT_TEMPLATE =
  'IvoirEdu: {studentFirstName} absent(e) en {subject} le {date}. Connectez-vous à votre espace parent pour plus d\'informations. Contact école: {schoolPhone}';
const DEFAULT_PAYMENT_REMINDER_TEMPLATE =
  'IvoirEdu: relance paiement {schoolName}. Échéance {dueDate}, période {periodLabel}, reste {remainingAmountFcfa} FCFA.';
const DEFAULT_STUDENT_ABSENT_EMAIL_SUBJECT = 'Absence {studentLabel} - IvoirEdu';
const DEFAULT_STUDENT_LABEL = 'élève';
const DEFAULT_STUDENT_ABSENT_EMAIL_TEMPLATE =
  'Votre enfant {studentFirstName} est absent(e) en {subject} le {date}. Connectez-vous à votre espace parent pour plus d\'informations. \n Contact école: {schoolPhone}.';

const loadSmsPlatformConfig = async (): Promise<SmsPlatformRuntimeConfig> => {
  const now = Date.now();
  if (smsConfigCache && now - smsConfigCache.fetchedAt < 15_000) {
    return smsConfigCache.value;
  }

  const result = await db.execute<{
    sms_provider: SmsPlatformRuntimeConfig['provider'] | null;
    sms_api_base_url: string | null;
    sms_api_key: string | null;
    sms_sender_id: string | null;
    sms_fallback_sender_id: string | null;
    sms_maintenance_mode: boolean | null;
    sms_maintenance_message: string | null;
  }>(sql`
    SELECT
      sms_provider,
      sms_api_base_url,
      sms_api_key,
      sms_sender_id,
      sms_fallback_sender_id,
      sms_maintenance_mode,
      sms_maintenance_message
    FROM public.app_settings
    ORDER BY updated_at DESC
    LIMIT 1
  `);

  const row = result.rows?.[0];
  const value: SmsPlatformRuntimeConfig = {
    provider: row?.sms_provider ?? 'mock',
    apiBaseUrl: row?.sms_api_base_url ?? null,
    apiKey: row?.sms_api_key ?? null,
    senderId: row?.sms_sender_id ?? 'IvoirEdu',
    fallbackSenderId: row?.sms_fallback_sender_id ?? null,
    smsMaintenanceMode: row?.sms_maintenance_mode ?? false,
    smsMaintenanceMessage: row?.sms_maintenance_message ?? 'Service SMS en maintenance',
  };
  if (value.provider === 'mock' && process.env.NODE_ENV === 'production') {
    logger.warn('[notifications] SMS provider is mock in production - vérifier app_settings.sms_provider');
  }
  smsConfigCache = { fetchedAt: now, value };
  return value;
};

const resolveSmsTemplateMessage = async (
  schemaName: string,
  type: typeof SMS_TEMPLATE_STUDENT_ABSENT_TYPE | typeof SMS_TEMPLATE_PAYMENT_REMINDER_TYPE,
  fallbackTemplate: string
): Promise<string> => {
  try {
    const tenantResult = await db.execute<{ id: string }>(sql`
      SELECT id::text
      FROM public.tenants
      WHERE schema_name = ${schemaName}
      LIMIT 1
    `);
    const tenantId = tenantResult.rows?.[0]?.id;
    if (!tenantId) {
      return fallbackTemplate;
    }

    const templateResult = await db.execute<{ message_template: string }>(sql`
      SELECT message_template
      FROM public.sms_templates
      WHERE type = ${type}
        AND (tenant_id = ${tenantId}::uuid OR tenant_id IS NULL)
      ORDER BY
        CASE WHEN tenant_id = ${tenantId}::uuid THEN 0 ELSE 1 END,
        updated_at DESC
      LIMIT 1
    `);

    return templateResult.rows?.[0]?.message_template ?? fallbackTemplate;
  } catch (error) {
    logSwallowed('notifications.sms-template', error);
    return fallbackTemplate;
  }
};

const resolveTenantStudentLabel = async (schemaName: string): Promise<string> => {
  try {
    const result = await db.execute<{ student_label: string | null }>(sql`
      SELECT student_label
      FROM public.tenants
      WHERE schema_name = ${schemaName}
      LIMIT 1
    `);
    const label = result.rows?.[0]?.student_label;
    return label && label.trim().length > 0 ? label : DEFAULT_STUDENT_LABEL;
  } catch (error) {
    logSwallowed('notifications.student-label', error);
    return DEFAULT_STUDENT_LABEL;
  }
};

// Audit F-T3-04 / F-T3-06 : un fournisseur qui ne répond pas ne doit pas bloquer
// le worker jusqu'à l'expiration du verrou BullMQ (puis rejeu = SMS en double).
const SMS_PROVIDER_TIMEOUT_MS = Number(process.env.SMS_PROVIDER_TIMEOUT_MS ?? 10_000);

const smsProviderFetch = (url: string, init: RequestInit): Promise<Response> =>
  fetch(url, { ...init, signal: AbortSignal.timeout(SMS_PROVIDER_TIMEOUT_MS) });

/** 408, 429 et 5xx : panne passagère, le job sera retenté. */
export const isRetryableSmsHttpStatus = (status: number): boolean =>
  status === 408 || status === 429 || status >= 500;

const sendInfobipSms = async (params: {
  to: string;
  message: string;
  config: SmsPlatformRuntimeConfig;
}): Promise<SmsResult> => {
  const apiBaseUrl = params.config.apiBaseUrl?.trim();
  const apiKey = params.config.apiKey?.trim();
  if (!apiBaseUrl || !apiKey) {
    return { status: 'failed', errorMessage: 'Missing Infobip API base URL or API key' };
  }

  const endpoint = `${apiBaseUrl.replace(/\/+$/, '')}/sms/2/text/advanced`;
  const response = await smsProviderFetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `App ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      messages: [
        {
          from: params.config.senderId,
          destinations: [{ to: params.to }],
          text: params.message,
        },
      ],
    }),
  });

  const payload = await response.json().catch(() => ({} as Record<string, unknown>));
  if (!response.ok) {
    return { status: 'failed', retryable: isRetryableSmsHttpStatus(response.status), errorMessage: `Infobip error (${response.status})` };
  }

  const providerRef =
    (payload as { messages?: Array<{ messageId?: string }> }).messages?.[0]?.messageId ??
    randomUUID();

  return { status: 'sent', providerRef };
};

export const normalizeSmsRecipient = (phone: string): string => {
  const digits = phone.replace(/\D/g, '');
  if (!digits) {
    return phone;
  }

  if (digits.startsWith('225')) {
    return `+${digits}`;
  }

  if (digits.startsWith('0') && digits.length === 10) {
    return `+225${digits}`;
  }

  if (digits.length === 8 || digits.length === 10) {
    return `+225${digits}`;
  }

  return phone.trim().startsWith('+') ? phone.trim() : `+${digits}`;
};

export const deduplicateParentAlertContacts = (
  contacts: ParentAlertContactRow[]
): {
  contacts: ParentAlertContactRow[];
  duplicates: ParentAlertContactRow[];
  missingPhones: ParentAlertContactRow[];
} => {
  const ordered = contacts
    .map((contact, index) => ({ contact, index }))
    .sort((left, right) =>
      (left.contact.priority ?? 10 + left.index) -
      (right.contact.priority ?? 10 + right.index)
    );
  const seen = new Set<string>();
  const unique: ParentAlertContactRow[] = [];
  const duplicates: ParentAlertContactRow[] = [];
  const missingPhones: ParentAlertContactRow[] = [];

  for (const { contact } of ordered) {
    if (!contact.parent_phone.trim()) {
      missingPhones.push(contact);
      continue;
    }
    const key = normalizeSmsRecipient(contact.parent_phone);
    if (seen.has(key)) {
      duplicates.push(contact);
      continue;
    }
    seen.add(key);
    unique.push(contact);
  }

  return { contacts: unique, duplicates, missingPhones };
};

const sendAfricasTalkingSms = async (params: {
  to: string;
  message: string;
  config: SmsPlatformRuntimeConfig;
}): Promise<SmsResult> => {
  const apiKey = params.config.apiKey?.trim() || process.env.AFRICASTALKING_API_KEY?.trim();
  const username = process.env.AFRICASTALKING_USERNAME?.trim();
  if (!apiKey || !username) {
    return { status: 'failed', errorMessage: 'Missing Africa’s Talking API key or username' };
  }

  const endpoint =
    params.config.apiBaseUrl?.trim() ||
    process.env.AFRICASTALKING_BASE_URL?.trim() ||
    'https://api.africastalking.com/version1/messaging';
  const recipient = normalizeSmsRecipient(params.to);
  const senderId = params.config.senderId.trim();
  const isBulkEndpoint = /\/messaging\/bulk\/?$/.test(endpoint);
  const headers: Record<string, string> = {
    apiKey,
    Accept: 'application/json',
    'Content-Type': isBulkEndpoint ? 'application/json' : 'application/x-www-form-urlencoded',
  };
  let body: BodyInit;

  if (isBulkEndpoint) {
    body = JSON.stringify({
      username,
      message: params.message,
      phoneNumbers: [recipient],
      ...(senderId ? { senderId } : {}),
    });
  } else {
    const formBody = new URLSearchParams({
      username,
      to: recipient,
      message: params.message,
      enqueue: '1',
    });
    if (senderId) {
      formBody.set('from', senderId);
    }
    body = formBody;
  }

  const response = await smsProviderFetch(endpoint, {
    method: 'POST',
    headers,
    body,
  });

  const payload = (await response.json().catch(() => ({} as Record<string, unknown>))) as {
    SMSMessageData?: {
      Message?: string;
      Recipients?: Array<{
        messageId?: string;
        number?: string;
        status?: string;
        statusCode?: number;
      }>;
    };
  };
  if (!response.ok) {
    return { status: 'failed', retryable: isRetryableSmsHttpStatus(response.status), errorMessage: `Africa's Talking error (${response.status})` };
  }

  const recipients = payload.SMSMessageData?.Recipients ?? [];
  const failedRecipient = recipients.find((recipient) => recipient.status !== 'Success');
  if (failedRecipient) {
    return {
      status: 'failed',
      providerRef: failedRecipient.messageId,
      errorMessage: `Africa's Talking recipient failed: ${failedRecipient.status ?? 'unknown'}`,
    };
  }

  const providerRef = recipients[0]?.messageId ?? payload.SMSMessageData?.Message ?? randomUUID();
  return { status: 'sent', providerRef };
};

const resolveSmsmodeCredentials = (
  config: SmsPlatformRuntimeConfig
): {
  apiKey: string;
  sender: string;
  baseUrl: string;
} | null => {
  const apiKey = (config.apiKey?.trim() || process.env.SMSMODE_API_KEY?.trim()) ?? '';
  if (!apiKey) {
    return null;
  }
  const baseUrl =
    config.apiBaseUrl?.trim() ||
    process.env.SMSMODE_BASE_URL?.trim() ||
    'https://rest.smsmode.com/sms/v1';
  const configuredSender = config.senderId.trim();
  const sender =
    configuredSender && configuredSender !== 'IvoirEdu'
      ? configuredSender
      : process.env.SMSMODE_SENDER?.trim() || configuredSender || 'IvoirEdu';
  return { apiKey, sender, baseUrl };
};

const sendSmsmodeSms = async (params: {
  to: string;
  message: string;
  config: SmsPlatformRuntimeConfig;
}): Promise<SmsResult> => {
  const credentials = resolveSmsmodeCredentials(params.config);
  if (!credentials) {
    return { status: 'failed', errorMessage: 'Missing smsmode API key' };
  }

  const recipient = normalizeSmsRecipient(params.to);
  if (!recipient) {
    return { status: 'failed', errorMessage: 'Missing smsmode recipient' };
  }

  const endpoint = `${credentials.baseUrl.replace(/\/+$/, '')}/messages`;
  try {
    const response = await smsProviderFetch(endpoint, {
      method: 'POST',
      headers: {
        'X-Api-Key': credentials.apiKey,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        recipient: { to: recipient },
        body: { text: params.message },
        from: credentials.sender,
      }),
    });

    const payloadText = await response.text().catch(() => '');
    let payload: {
      messageId?: string;
      id?: string;
      message?: string;
    } = {};
    if (payloadText) {
      try {
        payload = JSON.parse(payloadText) as typeof payload;
      } catch {
        payload = {};
      }
    }

    if (!response.ok) {
      return {
        status: 'failed',
        retryable: isRetryableSmsHttpStatus(response.status),
        errorMessage: `smsmode error (${response.status})${payloadText ? `: ${payloadText}` : ''}`,
      };
    }

    return {
      status: 'sent',
      providerRef: payload.messageId ?? payload.id ?? randomUUID(),
    };
  } catch (error) {
    return {
      status: 'failed',
      retryable: true,
      errorMessage: error instanceof Error ? error.message : 'smsmode error',
    };
  }
};

export const defaultSmsSender: SmsSender = async ({ to, message, type, schemaName }) => {
  // Plan 1 : point de sortie unique de tous les SMS, aucun ne part pour cette école.
  if (!(await isSchoolSmsSendingEnabled(db, schemaName))) {
    logger.info({ schemaName, type }, '[sms] skipped: SMS disabled by school plan');
    return { status: 'skipped', errorMessage: SMS_DISABLED_BY_PLAN_MESSAGE };
  }

  const config = await loadSmsPlatformConfig();

  if (config.smsMaintenanceMode) {
    return {
      status: 'failed',
      errorMessage: config.smsMaintenanceMessage,
    };
  }

  // Audit F2-U6-12 : en production, le fournisseur « mock » (valeur par défaut de la console avant configuration)
  // ne doit JAMAIS marquer un SMS « envoyé » : échec explicite, non retenté, visible dans le journal.
  if (config.provider === 'mock' && isProductionEnv() && !areMockNotificationsAllowed()) {
    logger.error({ schemaName, type }, '[sms] fournisseur « mock » en production : SMS non envoyé');
    return {
      status: 'failed',
      retryable: false,
      errorMessage: 'Fournisseur SMS non configuré (mock) : configurez le fournisseur dans la console avant l\'envoi.',
    };
  }

  const isMock = config.provider === 'mock' || (process.env.SMS_MOCK ?? 'false').toLowerCase() === 'true';

  if (isMock) {
    logger.info({ schemaName, type, ref: 'mock' }, '[sms][mock] message captured');
    return {
      status: 'sent',
      providerRef: 'mock',
    };
  }

  try {
    return await dispatchSmsToProvider(config, to, message);
  } catch (error) {
    // Délai dépassé (AbortSignal.timeout) ou erreur réseau : panne passagère.
    return {
      status: 'failed',
      retryable: true,
      errorMessage: error instanceof Error ? error.message : 'SMS provider unreachable',
    };
  }
};

const dispatchSmsToProvider = async (
  config: SmsPlatformRuntimeConfig,
  to: string,
  message: string
): Promise<SmsResult> => {
  if (config.provider === 'infobip') {
    return sendInfobipSms({
      to,
      message,
      config,
    });
  }

  if (config.provider === 'africas_talking') {
    return sendAfricasTalkingSms({
      to,
      message,
      config,
    });
  }

  if (config.provider === 'smsmode') {
    return sendSmsmodeSms({
      to,
      message,
      config,
    });
  }

  logger.error({ provider: config.provider }, '[notifications] SMS provider not implemented');
  return { status: 'failed', errorMessage: `SMS provider not implemented: ${config.provider}` };
};

const sendBrevoEmail = async (params: {
  to: string;
  subject: string;
  text: string;
}): Promise<{ status: 'sent' | 'failed'; providerRef?: string; errorMessage?: string }> => {
  const apiKey = process.env.BREVO_API_KEY?.trim();
  const from = process.env.EMAIL_FROM?.trim();
  if (!apiKey || !from) {
    return { status: 'failed', errorMessage: 'Missing BREVO_API_KEY or EMAIL_FROM' };
  }

  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      sender: { name: 'IvoirEdu', email: from },
      to: [{ email: params.to }],
      subject: params.subject,
      textContent: params.text,
    }),
  });
  const payload = (await response.json().catch(() => ({} as Record<string, unknown>))) as {
    messageId?: string;
  };
  if (!response.ok) {
    return { status: 'failed', errorMessage: `Brevo error (${response.status})` };
  }
  return { status: 'sent', providerRef: payload.messageId ?? randomUUID() };
};

export const defaultEmailSender: EmailSender = async ({ to, subject, text, type }) => {
  const provider = (process.env.EMAIL_PROVIDER ?? 'mock').trim().toLowerCase();
  const mockEnabled = (process.env.EMAIL_MOCK ?? 'false').toLowerCase() === 'true';
  if ((provider === 'mock' || mockEnabled) && process.env.NODE_ENV === 'production') {
    logger.warn('[notifications] Email provider is mock in production - set EMAIL_PROVIDER env var');
  }
  if (provider === 'mock' || mockEnabled) {
    // Audit F-T1-10 : ni adresse du destinataire ni contenu dans les journaux.
    logger.info({ type }, '[email][mock] message captured');
    return { status: 'sent', providerRef: 'mock-email' };
  }
  if (provider === 'brevo') {
    return sendBrevoEmail({ to, subject, text });
  }
  return { status: 'failed', errorMessage: `Email provider not implemented: ${provider}` };
};

const buildQueueRef = (schemaName: string, notificationType: NotificationType): string => {
  // BullMQ rejects custom job IDs containing `:` - use `-` as separator.
  return `notif-${schemaName}-${notificationType}-${randomUUID()}`;
};

const toSmsJobData = (params: {
  queueRef: string;
  to: string;
  message: string;
  notificationType: NotificationType;
  schemaName: string;
  relatedId?: string;
  qrAlertSentUpdate?: {
    teacherId: string;
    scheduleId: string;
    date: string;
  };
  usageUpdate?: { studentId: string; subscriptionId: string; month: string };
}): NotificationSmsJobData => {
  return {
    type: 'send-sms',
    to: params.to,
    message: params.message,
    notificationType: params.notificationType,
    schemaName: params.schemaName,
    relatedId: params.relatedId,
    recipientPhone: params.to,
    queueRef: params.queueRef,
    qrAlertSentUpdate: params.qrAlertSentUpdate,
    usageUpdate: params.usageUpdate,
  };
};

const toEmailJobData = (params: {
  queueRef: string;
  to: string;
  subject: string;
  text: string;
  recipientPhone: string;
  notificationType: NotificationType;
  schemaName: string;
  relatedId?: string;
}): NotificationEmailJobData => {
  return {
    type: 'send-email',
    to: params.to,
    subject: params.subject,
    text: params.text,
    notificationType: params.notificationType,
    schemaName: params.schemaName,
    relatedId: params.relatedId,
    recipientPhone: params.recipientPhone,
    recipientEmail: params.to,
    queueRef: params.queueRef,
  };
};

const toQrNotificationType = (alertType: TeacherQrAlertPayload['alertType']): NotificationType => {
  if (alertType === 'teacher_qr_mismatch') return 'teacher_qr_mismatch';
  if (alertType === 'teacher_qr_missing_scan') return 'teacher_qr_missing_scan';
  if (alertType === 'teacher_qr_scan_out_of_time') return 'teacher_qr_scan_out_of_time';
  // alertType exhaustif selon le type union - ce cas ne devrait jamais arriver.
  logger.warn({ alertType: String(alertType) }, '[notifications] alertType inattendu');
  return 'teacher_qr_scan_out_of_time';
};

export class NotificationsService {
  private readonly deps: Omit<NotificationsServiceDeps, 'smsQueue'> & {
    smsQueue: Queue<NotificationJobData>;
    emailSender: EmailSender;
  };
  private _started = false;

  constructor(deps: Partial<Omit<NotificationsServiceDeps, 'smsQueue'>> & {
    smsQueue: Queue<NotificationJobData>;
    emailSender?: EmailSender;
  }) {
    this.deps = {
      ...defaultDeps,
      ...deps,
      eventBus: {
        ...defaultDeps.eventBus,
        ...(deps.eventBus ?? {}),
      },
      emailSender: deps.emailSender ?? defaultEmailSender,
    };
  }

  private readonly teacherQrAlertListener = (payload: EventMap['teacher.qr_alert']): void => {
    void this.handleTeacherQrAlert(payload).catch((error) => {
      logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        '[notifications] failed to process teacher.qr_alert'
      );
    });
  };

  private readonly teacherQrInvalidListener = (payload: EventMap['teacher.qr_invalid']): void => {
    void this.handleTeacherQrInvalid(payload).catch((error) => {
      logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        '[notifications] failed to process teacher.qr_invalid'
      );
    });
  };

  private readonly teacherAttendanceRejectedListener = (
    payload: EventMap['teacher.attendance_rejected']
  ): void => {
    void this.handleTeacherAttendanceRejected(payload).catch((error) => {
      logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        '[notifications] failed to process teacher.attendance_rejected'
      );
    });
  };

  private readonly teacherAttendanceApprovedListener = (
    payload: EventMap['teacher.attendance_approved']
  ): void => {
    void this.handleTeacherAttendanceApproved(payload).catch((error) => {
      logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        '[notifications] failed to process teacher.attendance_approved'
      );
    });
  };

  private readonly studentAbsentListener = (payload: EventMap['student.absent']): void => {
    void this.handleStudentAbsent(payload).catch((error) => {
      logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        '[notifications] failed to process student.absent'
      );
    });
  };

  private readonly enrollmentDocumentsMissingListener = (
    payload: EventMap['enrollment.documents_missing']
  ): void => {
    void this.handleEnrollmentDocumentsMissing(payload).catch((error) => {
      logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        '[notifications] failed to process enrollment.documents_missing'
      );
    });
  };

  private readonly conductEducatorAssignedListener = (
    payload: EventMap['conduct.educator_assigned']
  ): void => {
    void this.handleConductEducatorAssigned(payload).catch((error) => {
      logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        '[notifications] failed to process conduct.educator_assigned'
      );
    });
  };

  private readonly subscriptionExpiredListener = (
    payload: EventMap['subscription.expired']
  ): void => {
    void this.handleSubscriptionExpired(payload).catch((error) => {
      logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        '[notifications] failed to process subscription.expired'
      );
    });
  };

  private readonly subscriptionRevenuePayoutListener = (
    payload: EventMap['subscription.revenue_payout']
  ): void => {
    void this.handleSubscriptionRevenuePayout(payload).catch((error) => {
      logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        '[notifications] failed to process subscription.revenue_payout'
      );
    });
  };

  private readonly teacherEndScanActionListener = (
    payload: EventMap['teacher.end_scan_action']
  ): void => {
    void this.handleTeacherEndScanAction(payload).catch((error) => {
      logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        '[notifications] failed to process teacher.end_scan_action'
      );
    });
  };

  private readonly teacherSanctionCancelledListener = (
    payload: EventMap['teacher.sanction_cancelled']
  ): void => {
    void this.handleTeacherSanctionCancelled(payload).catch((error) => {
      logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        '[notifications] failed to process teacher.sanction_cancelled'
      );
    });
  };

  private readonly teacherEndScanWarningListener = (
    payload: EventMap['teacher.end_scan_warning']
  ): void => {
    void this.handleTeacherEndScanWarning(payload).catch((error) => {
      logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        '[notifications] failed to process teacher.end_scan_warning'
      );
    });
  };

  start(): void {
    if (this._started) return;
    this._started = true;
    this.deps.eventBus.on('teacher.qr_alert', this.teacherQrAlertListener);
    this.deps.eventBus.on('teacher.qr_invalid', this.teacherQrInvalidListener);
    this.deps.eventBus.on(
      'teacher.attendance_rejected',
      this.teacherAttendanceRejectedListener
    );
    this.deps.eventBus.on(
      'teacher.attendance_approved',
      this.teacherAttendanceApprovedListener
    );
    this.deps.eventBus.on('teacher.end_scan_action', this.teacherEndScanActionListener);
    this.deps.eventBus.on('teacher.sanction_cancelled', this.teacherSanctionCancelledListener);
    this.deps.eventBus.on('teacher.end_scan_warning', this.teacherEndScanWarningListener);
    this.deps.eventBus.on('student.absent', this.studentAbsentListener);
    this.deps.eventBus.on('enrollment.documents_missing', this.enrollmentDocumentsMissingListener);
    this.deps.eventBus.on('subscription.expired', this.subscriptionExpiredListener);
    this.deps.eventBus.on('conduct.educator_assigned', this.conductEducatorAssignedListener);
    this.deps.eventBus.on('subscription.revenue_payout', this.subscriptionRevenuePayoutListener);
  }

  stop(): void {
    this._started = false;
    this.deps.eventBus.off('teacher.qr_alert', this.teacherQrAlertListener);
    this.deps.eventBus.off('teacher.qr_invalid', this.teacherQrInvalidListener);
    this.deps.eventBus.off(
      'teacher.attendance_rejected',
      this.teacherAttendanceRejectedListener
    );
    this.deps.eventBus.off(
      'teacher.attendance_approved',
      this.teacherAttendanceApprovedListener
    );
    this.deps.eventBus.off('teacher.end_scan_action', this.teacherEndScanActionListener);
    this.deps.eventBus.off('teacher.sanction_cancelled', this.teacherSanctionCancelledListener);
    this.deps.eventBus.off('teacher.end_scan_warning', this.teacherEndScanWarningListener);
    this.deps.eventBus.off('student.absent', this.studentAbsentListener);
    this.deps.eventBus.off('enrollment.documents_missing', this.enrollmentDocumentsMissingListener);
    this.deps.eventBus.off('subscription.expired', this.subscriptionExpiredListener);
    this.deps.eventBus.off('conduct.educator_assigned', this.conductEducatorAssignedListener);
    this.deps.eventBus.off('subscription.revenue_payout', this.subscriptionRevenuePayoutListener);
  }

  // QR alerts (mismatch, missing, out-of-time) sont tracées en base pour le dashboard
  // mais n'envoient pas de SMS - trop bruyant pour le directeur.
  // Seul qr_invalid_alert (QR inconnu = alerte sécurité) envoie un SMS via handleTeacherQrInvalid.
  async handleTeacherQrAlert(payload: TeacherQrAlertPayload): Promise<void> {
    await this.deps.withTenantSchema(payload.schemaName, async (tenantDb) => {
      const context = await this.deps.repository.getQrAlertContext(tenantDb, payload);
      if (!context) {
        return;
      }

      const notificationType = toQrNotificationType(payload.alertType);

      const message = buildTeacherQrAlertSms(payload.alertType, {
        teacherName: context.teacherName,
        scannedRoom: context.scannedRoom,
        expectedRoom: context.expectedRoom,
        subject: context.subject,
        className: context.className,
        date: payload.date,
        slotLabel: context.slotLabel,
      });

      // Notif app directeur uniquement - pas de SMS envoyé (décision produit 2026-05).
      // Le status 'sent' rend la notification visible dans le panneau directeur (whitelist).
      await this.deps.repository.insertNotificationLog(tenantDb, {
        type: notificationType,
        recipientPhone: context.directorPhone ?? '',
        message,
        status: 'sent',
        relatedId: payload.scheduleId,
        sentAt: new Date(),
      });

      // Marquer qr_alert_sent pour éviter les doublons de détection
      if (context.directorPhone) {
        await this.deps.repository.markQrAlertSent(tenantDb, {
          teacherId: payload.teacherId,
          scheduleId: payload.scheduleId,
          date: payload.date,
        });
      }
    });
  }

  // La méthode handleTeacherQrInvalid est une fonction asynchrone qui traite les événements de type 'teacher.qr_invalid'. 
  // elle envoie une notification SMS et/ou email au directeur de l'école lorsque le professeur tente de scanner un QR code inconnu, avec des détails sur l'heure du scan et le QR token scanné.
  async handleTeacherQrInvalid(payload: TeacherQrInvalidPayload): Promise<void> {
    await this.deps.withTenantSchema(payload.schemaName, async (tenantDb) => {
      const director = await this.deps.repository.getQrInvalidAlertContext(tenantDb, {
        teacherId: payload.teacherId,
      });
      if (!director?.directorPhone && !director?.directorEmail) {
        return;
      }

      const scanTime = new Date(payload.timestamp).toLocaleTimeString('fr-FR', {
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Africa/Abidjan',
      });
      const message = `[IvoirEdu] ${payload.teacherName} a tenté de scanner un QR inconnu à ${scanTime}. Accès refusé.`;
      const tasks: Array<Promise<void>> = [];

      if (director.directorPhone) {
        const queueRef = buildQueueRef(payload.schemaName, 'qr_invalid_alert');
        await this.deps.repository.insertNotificationLog(tenantDb, {
          type: 'qr_invalid_alert',
          channel: 'sms',
          recipientPhone: director.directorPhone,
          message,
          status: 'queued',
          providerRef: queueRef,
          relatedId: payload.teacherId,
        });
        tasks.push(
          this.deps.smsQueue.add(
            'send-sms',
            toSmsJobData({
              queueRef,
              to: director.directorPhone,
              message,
              notificationType: 'qr_invalid_alert',
              schemaName: payload.schemaName,
              relatedId: payload.teacherId,
            }),
            {
              jobId: queueRef,
              attempts: 3,
              backoff: { type: 'exponential', delay: 5_000 },
              removeOnComplete: true,
              removeOnFail: { count: 1000 },
            }
          ).then(() => undefined)
        );
      }

      if (director.directorEmail) {
        const emailQueueRef = buildQueueRef(payload.schemaName, 'qr_invalid_alert');
        const emailText = `${payload.teacherName} a tenté de scanner un QR non reconnu le ${payload.timestamp}. QR: ${payload.qrToken}.`;
        await this.deps.repository.insertNotificationLog(tenantDb, {
          type: 'qr_invalid_alert',
          channel: 'email',
          recipientPhone: director.directorPhone ?? '',
          recipientEmail: director.directorEmail,
          message: emailText,
          status: 'queued',
          providerRef: emailQueueRef,
          relatedId: payload.teacherId,
        });
        tasks.push(
          this.deps.smsQueue.add(
            'send-email',
            toEmailJobData({
              queueRef: emailQueueRef,
              to: director.directorEmail,
              subject: 'Alerte sécurité - QR non reconnu',
              text: emailText,
              recipientPhone: director.directorPhone ?? '',
              notificationType: 'qr_invalid_alert',
              schemaName: payload.schemaName,
              relatedId: payload.teacherId,
            }),
            {
              jobId: emailQueueRef,
              attempts: 3,
              backoff: { type: 'exponential', delay: 5_000 },
              removeOnComplete: true,
              removeOnFail: { count: 1000 },
            }
          ).then(() => undefined)
        );
      }

      await Promise.all(tasks);
    });
  }

  // La méthode handleTeacherAttendanceRejected est une fonction asynchrone qui traite les événements de type 'teacher.attendance_rejected'. 
  // elle envoie une notification email au professeur lorsque sa présence pour un cours n'a pas pu être validée, avec des détails sur le cours, la date, le motif du rejet et les coordonnées de contact de la direction.
  async handleTeacherAttendanceRejected(
    payload: TeacherAttendanceRejectedPayload
  ): Promise<void> {
    if (!payload.teacherEmail) {
      return;
    }
    const teacherEmail = payload.teacherEmail;

    await this.deps.withTenantSchema(payload.schemaName, async (tenantDb) => {
      const queueRef = buildQueueRef(payload.schemaName, 'attendance_rejected');
      const text = `Votre présence pour le cours ${payload.courseName} du ${payload.date} n'a pas pu être validée.\nMotif : ${payload.reason}.\n${notCountedImpactSentence(normalizeTeacherContract(payload.teacherType))}\nContactez votre direction pour plus d'informations.`;

      await this.deps.repository.insertNotificationLog(tenantDb, {
        type: 'attendance_rejected',
        channel: 'email',
        recipientPhone: payload.teacherPhone ?? '',
        recipientEmail: teacherEmail,
        message: text,
        status: 'queued',
        providerRef: queueRef,
        relatedId: payload.attendanceId,
      });

      await this.deps.smsQueue.add(
        'send-email',
        toEmailJobData({
          queueRef,
          to: teacherEmail,
          subject: `Information sur votre présence du ${payload.date}`,
          text,
          recipientPhone: payload.teacherPhone ?? '',
          notificationType: 'attendance_rejected',
          schemaName: payload.schemaName,
          relatedId: payload.attendanceId,
        }),
        {
          jobId: queueRef,
          attempts: 3,
          backoff: { type: 'exponential', delay: 5_000 },
          removeOnComplete: true,
          removeOnFail: { count: 1000 },
        }
      );
    });
  }

  // La méthode handleTeacherAttendanceApproved est une fonction asynchrone qui traite les événements de type 'teacher.attendance_approved'.
  // elle envoie une notification SMS et/ou email au professeur lorsque sa présence pour un cours a été validée, avec des détails sur le cours, la date, les heures validées et les coordonnées de contact de la direction.
  async handleTeacherAttendanceApproved(
    payload: TeacherAttendanceApprovedPayload
  ): Promise<void> {
    const tasks: Array<Promise<void>> = [];

    await this.deps.withTenantSchema(payload.schemaName, async (tenantDb) => {
      const contract = normalizeTeacherContract(payload.teacherType);
      const validatedHoursLabel =
        payload.validatedHours > 0
          ? `${formatDecimalHours(payload.validatedHours)} validées`
          : 'heures validées';
      const reducedHoursLine = payload.validatedHours > 0 && isReducedHours(payload.validatedHours, payload.plannedHours) && typeof payload.plannedHours === 'number'
        ? ` (sur ${formatDecimalHours(payload.plannedHours)} prévues)`
        : '';

      // SMS attendance_approved désactivé (décision produit 2026-05) - canal email + in-app uniquement.
      // Conservé en commentaire pour rétablissement rapide si besoin.
      // if (payload.teacherPhone) {
      //   const smsMessage = `[IvoirEdu] Présence validée - ${payload.courseName} du ${payload.date}. ${validatedHoursLabel}. Consultez l'app pour le détail.`;
      //   const smsQueueRef = buildQueueRef(payload.schemaName, 'attendance_approved');
      //
      //   await this.deps.repository.insertNotificationLog(tenantDb, {
      //     type: 'attendance_approved',
      //     channel: 'sms',
      //     recipientPhone: payload.teacherPhone,
      //     message: smsMessage,
      //     status: 'queued',
      //     providerRef: smsQueueRef,
      //     relatedId: payload.attendanceId,
      //   });
      //
      //   tasks.push(
      //     this.deps.smsQueue.add(
      //       'send-sms',
      //       toSmsJobData({
      //         queueRef: smsQueueRef,
      //         to: payload.teacherPhone,
      //         message: smsMessage,
      //         notificationType: 'attendance_approved',
      //         schemaName: payload.schemaName,
      //         relatedId: payload.attendanceId,
      //       }),
      //       {
      //         jobId: smsQueueRef,
      //         attempts: 3,
      //         backoff: { type: 'exponential', delay: 5_000 },
      //         removeOnComplete: true,
      //         removeOnFail: { count: 1000 },
      //       }
      //     ).then(() => undefined)
      //   );
      // }

      if (payload.teacherEmail) {
        const emailText = `Votre présence pour le cours ${payload.courseName} du ${payload.date} a été validée.\n${validatedHoursLabel}${reducedHoursLine}.\n${approvedImpactSentence(contract)}\n\nRappel important : veillez à scanner exclusivement le QR code de la salle où vous êtes affecté(e). Tout scan d'un QR d'une autre salle peut entraîner une sanction.\n\nConsultez votre espace IvoirEdu pour le récapitulatif.`;
        const emailQueueRef = buildQueueRef(payload.schemaName, 'attendance_approved');

        await this.deps.repository.insertNotificationLog(tenantDb, {
          type: 'attendance_approved',
          channel: 'email',
          recipientPhone: payload.teacherPhone ?? '',
          recipientEmail: payload.teacherEmail,
          message: emailText,
          status: 'queued',
          providerRef: emailQueueRef,
          relatedId: payload.attendanceId,
        });

        tasks.push(
          this.deps.smsQueue.add(
            'send-email',
            toEmailJobData({
              queueRef: emailQueueRef,
              to: payload.teacherEmail,
              subject: `[IvoirEdu] Présence validée - ${payload.courseName} du ${payload.date}`,
              text: emailText,
              recipientPhone: payload.teacherPhone ?? '',
              notificationType: 'attendance_approved',
              schemaName: payload.schemaName,
              relatedId: payload.attendanceId,
            }),
            {
              jobId: emailQueueRef,
              attempts: 3,
              backoff: { type: 'exponential', delay: 5_000 },
              removeOnComplete: true,
              removeOnFail: { count: 1000 },
            }
          ).then(() => undefined)
        );
      }

      await Promise.all(tasks);
    });
  }

  // La méthode handleStudentAbsentWithLegacySubscriptionCheck est une fonction asynchrone qui traite les événements de type 'student.absent'.
  // elle vérifie les abonnements actifs de l'école pour déterminer si une notification SMS et/ou email peut être envoyée aux parents d'un élève absent, puis envoie les notifications correspondantes avec des détails sur l'élève, le cours et la date d'absence.
  // Cette méthode utilise un service de gestion des abonnements pour vérifier les droits d'envoi de notifications, et enregistre des logs de notification avec le statut de chaque tentative d'envoi (envoyé, refusé, ou ignoré pour différentes raisons).
  // voici une explication détaillée de son fonctionnement : 
  // 1. Vérification des abonnements : La méthode commence par créer une instance du service de gestion des abonnements en utilisant le repository approprié pour accéder à la base de données du locataire. Elle appelle ensuite la méthode canSendNotification pour vérifier si une notification peut être envoyée pour l'élève concerné, en fonction de son ID, du tenant, du schéma et du type de notification (SMS dans ce cas). Si la vérification échoue (par exemple, en raison d'un abonnement expiré ou d'une fonctionnalité désactivée), un log de notification est enregistré avec le statut correspondant (refusé pour différentes raisons) et la méthode se termine sans envoyer de notification.
  // 2. Envoi de la notification SMS : Si la vérification des abonnements est réussie, la méthode résout le template de message SMS à utiliser pour la notification d'absence d'élève, en fonction du schéma et du type de notification. Elle rend ensuite le message en remplissant les variables du template avec les informations de l'élève, du cours et de la date d'absence. Un log de notification est enregistré avec le statut "queued" pour indiquer que la notification est en attente d'envoi, puis un job est ajouté à la queue pour envoyer le SMS, avec des paramètres tels que le numéro de téléphone du parent, le message à envoyer, et des options de retry en cas d'échec.
  // 3. Envoi de la notification email : Si une adresse email du parent est disponible, la méthode effectue une vérification similaire des abonnements pour l'envoi d'emails. Si l'envoi d'emails est autorisé, elle rend un message email à partir d'un template, enregistre un log de notification pour l'email, puis ajoute un job à la queue pour envoyer l'email avec les détails appropriés. Si l'envoi d'emails n'est pas autorisé, un log de notification est enregistré avec le statut correspondant et la méthode se termine.
  async handleTeacherEndScanAction(payload: TeacherEndScanActionPayload): Promise<void> {
    if (!payload.teacherEmail && !payload.teacherPhone) return;
    if (!payload.schemaName) return;

    const isSanction = payload.action === 'sanctioned';
    const contract = normalizeTeacherContract(payload.teacherType);
    const message = isSanction
      ? `[IvoirEdu] Sanction pour absence de scan de fin - ${payload.courseName} du ${payload.date}. ${sanctionShortSentence(contract)} Présentez-vous à l'administration.`
      : `[IvoirEdu] Avertissement - scan de fin manquant pour ${payload.courseName} du ${payload.date}. ${warningNoImpactSentence(contract)}`;

    const tasks: Array<Promise<void>> = [];

    await this.deps.withTenantSchema(payload.schemaName, async (tenantDb) => {
      // SMS uniquement pour la sanction (impact direct sur salaire) - l'avertissement ne déclenche
      // plus de SMS (décision produit 2026-05). Bloc warning conservé en commentaire ci-dessous.
      if (isSanction && payload.teacherPhone) {
        const smsQueueRef = buildQueueRef(payload.schemaName, 'scan_end_sanction');
        await this.deps.repository.insertNotificationLog(tenantDb, {
          type: 'scan_end_sanction',
          channel: 'sms',
          recipientPhone: payload.teacherPhone,
          message,
          status: 'queued',
          providerRef: smsQueueRef,
          relatedId: payload.attendanceId,
        });
        tasks.push(
          this.deps.smsQueue.add(
            'send-sms',
            toSmsJobData({
              queueRef: smsQueueRef,
              to: payload.teacherPhone,
              message,
              notificationType: 'scan_end_sanction',
              schemaName: payload.schemaName,
              relatedId: payload.attendanceId,
            }),
            { jobId: smsQueueRef, attempts: 3, backoff: { type: 'exponential', delay: 5_000 }, removeOnComplete: true, removeOnFail: { count: 1000 } }
          ).then(() => undefined)
        );
      }
      // Bloc SMS warning désactivé - restaurer en supprimant le commentaire ci-dessous et la condition isSanction ci-dessus.
      // if (!isSanction && payload.teacherPhone) {
      //   const smsQueueRef = buildQueueRef(payload.schemaName, 'scan_end_warning');
      //   await this.deps.repository.insertNotificationLog(tenantDb, {
      //     type: 'scan_end_warning',
      //     channel: 'sms',
      //     recipientPhone: payload.teacherPhone,
      //     message,
      //     status: 'queued',
      //     providerRef: smsQueueRef,
      //     relatedId: payload.attendanceId,
      //   });
      //   tasks.push(
      //     this.deps.smsQueue.add(
      //       'send-sms',
      //       toSmsJobData({
      //         queueRef: smsQueueRef,
      //         to: payload.teacherPhone,
      //         message,
      //         notificationType: 'scan_end_warning',
      //         schemaName: payload.schemaName,
      //         relatedId: payload.attendanceId,
      //       }),
      //       { jobId: smsQueueRef, attempts: 3, backoff: { type: 'exponential', delay: 5_000 }, removeOnComplete: true, removeOnFail: { count: 1000 } }
      //     ).then(() => undefined)
      //   );
      // }

      if (payload.teacherEmail) {
        const emailText = isSanction
          ? `Votre cours ${payload.courseName} du ${payload.date} n'a pas pu être comptabilisé (scan de fin manquant). Motif : ${payload.reason}. ${notCountedImpactSentence(contract)} Veuillez vous présenter à l'administration.`
          : `Vous avez un avertissement pour absence de scan de fin : ${payload.courseName} du ${payload.date}. Motif : ${payload.reason}. Rendez-vous à l'administration de l'établissement pour plus d'informations.`;
        const emailQueueRef = buildQueueRef(payload.schemaName, isSanction ? 'scan_end_sanction' : 'scan_end_warning');
        await this.deps.repository.insertNotificationLog(tenantDb, {
          type: isSanction ? 'scan_end_sanction' : 'scan_end_warning',
          channel: 'email',
          recipientPhone: payload.teacherPhone ?? '',
          recipientEmail: payload.teacherEmail,
          message: emailText,
          status: 'queued',
          providerRef: emailQueueRef,
          relatedId: payload.attendanceId,
        });
        tasks.push(
          this.deps.smsQueue.add(
            'send-email',
            toEmailJobData({
              queueRef: emailQueueRef,
              to: payload.teacherEmail,
              subject: isSanction ? `[IvoirEdu] Sanction - ${payload.courseName} du ${payload.date}` : `[IvoirEdu] Avertissement - scan de fin manquant`,
              text: emailText,
              recipientPhone: payload.teacherPhone ?? '',
              notificationType: isSanction ? 'scan_end_sanction' : 'scan_end_warning',
              schemaName: payload.schemaName,
              relatedId: payload.attendanceId,
            }),
            { jobId: emailQueueRef, attempts: 3, backoff: { type: 'exponential', delay: 5_000 }, removeOnComplete: true, removeOnFail: { count: 1000 } }
          ).then(() => undefined)
        );
      }

      await Promise.all(tasks);
    });
  }

  async handleTeacherSanctionCancelled(payload: TeacherSanctionCancelledPayload): Promise<void> {
    if (!payload.teacherEmail && !payload.teacherPhone) return;
    if (!payload.schemaName) return;

    // Message conservé pour le canal in-app (référencé par le UI prof) - pas d'envoi SMS.
    void `[IvoirEdu] La sanction pour ${payload.courseName} du ${payload.date} a été annulée. Votre cours est de nouveau comptabilisé. Rendez-vous à l'administration de l'établissement pour plus d'informations.`;
    const tasks: Array<Promise<void>> = [];

    await this.deps.withTenantSchema(payload.schemaName, async (tenantDb) => {
      // SMS scan_end_sanction_cancelled désactivé (décision produit 2026-05) - email + in-app uniquement.
      // if (payload.teacherPhone) {
      //   const smsQueueRef = buildQueueRef(payload.schemaName, 'scan_end_sanction_cancelled');
      //   await this.deps.repository.insertNotificationLog(tenantDb, {
      //     type: 'scan_end_sanction_cancelled',
      //     channel: 'sms',
      //     recipientPhone: payload.teacherPhone,
      //     message,
      //     status: 'queued',
      //     providerRef: smsQueueRef,
      //     relatedId: payload.attendanceId,
      //   });
      //   tasks.push(
      //     this.deps.smsQueue.add(
      //       'send-sms',
      //       toSmsJobData({
      //         queueRef: smsQueueRef,
      //         to: payload.teacherPhone,
      //         message,
      //         notificationType: 'scan_end_sanction_cancelled',
      //         schemaName: payload.schemaName,
      //         relatedId: payload.attendanceId,
      //       }),
      //       { jobId: smsQueueRef, attempts: 3, backoff: { type: 'exponential', delay: 5_000 }, removeOnComplete: true, removeOnFail: { count: 1000 } }
      //     ).then(() => undefined)
      //   );
      // }

      if (payload.teacherEmail) {
        const emailText = `La sanction appliquée pour ${payload.courseName} du ${payload.date} a été annulée. Motif de l'annulation : ${payload.cancelReason}. Votre cours est de nouveau comptabilisé dans votre salaire. Rendez-vous à l'administration de l'établissement pour plus d'informations.`;
        const emailQueueRef = buildQueueRef(payload.schemaName, 'scan_end_sanction_cancelled');
        await this.deps.repository.insertNotificationLog(tenantDb, {
          type: 'scan_end_sanction_cancelled',
          channel: 'email',
          recipientPhone: payload.teacherPhone ?? '',
          recipientEmail: payload.teacherEmail,
          message: emailText,
          status: 'queued',
          providerRef: emailQueueRef,
          relatedId: payload.attendanceId,
        });
        tasks.push(
          this.deps.smsQueue.add(
            'send-email',
            toEmailJobData({
              queueRef: emailQueueRef,
              to: payload.teacherEmail,
              subject: `[IvoirEdu] Sanction annulée - ${payload.courseName} du ${payload.date}`,
              text: emailText,
              recipientPhone: payload.teacherPhone ?? '',
              notificationType: 'scan_end_sanction_cancelled',
              schemaName: payload.schemaName,
              relatedId: payload.attendanceId,
            }),
            { jobId: emailQueueRef, attempts: 3, backoff: { type: 'exponential', delay: 5_000 }, removeOnComplete: true, removeOnFail: { count: 1000 } }
          ).then(() => undefined)
        );
      }

      await Promise.all(tasks);
    });
  }

  async handleTeacherEndScanWarning(payload: TeacherEndScanWarningPayload): Promise<void> {
    if (!payload.teacherEmail && !payload.teacherPhone) return;
    if (!payload.schemaName) return;

    void `[IvoirEdu] ${payload.missingCount} cours sans scan de fin pour ${payload.month}. Veuillez régulariser.`;
    const tasks: Array<Promise<void>> = [];

    await this.deps.withTenantSchema(payload.schemaName, async (tenantDb) => {
      // SMS scan_end_warning désactivé (décision produit 2026-05) - email + in-app uniquement.
      // if (payload.teacherPhone) {
      //   const smsQueueRef = buildQueueRef(payload.schemaName, 'scan_end_warning');
      //   await this.deps.repository.insertNotificationLog(tenantDb, {
      //     type: 'scan_end_warning',
      //     channel: 'sms',
      //     recipientPhone: payload.teacherPhone,
      //     message,
      //     status: 'queued',
      //     providerRef: smsQueueRef,
      //   });
      //   tasks.push(
      //     this.deps.smsQueue.add(
      //       'send-sms',
      //       toSmsJobData({
      //         queueRef: smsQueueRef,
      //         to: payload.teacherPhone,
      //         message,
      //         notificationType: 'scan_end_warning',
      //         schemaName: payload.schemaName,
      //       }),
      //       { jobId: smsQueueRef, attempts: 3, backoff: { type: 'exponential', delay: 5_000 }, removeOnComplete: true, removeOnFail: { count: 1000 } }
      //     ).then(() => undefined)
      //   );
      // }

      if (payload.teacherEmail) {
        const emailText = `Vous avez ${payload.missingCount} cours sans scan de fin pour le mois ${payload.month}. Veuillez vous rapprocher de l'administration pour régulariser la situation.`;
        const emailQueueRef = buildQueueRef(payload.schemaName, 'scan_end_warning');
        await this.deps.repository.insertNotificationLog(tenantDb, {
          type: 'scan_end_warning',
          channel: 'email',
          recipientPhone: payload.teacherPhone ?? '',
          recipientEmail: payload.teacherEmail,
          message: emailText,
          status: 'queued',
          providerRef: emailQueueRef,
        });
        tasks.push(
          this.deps.smsQueue.add(
            'send-email',
            toEmailJobData({
              queueRef: emailQueueRef,
              to: payload.teacherEmail,
              subject: `[IvoirEdu] Scans de fin manquants - ${payload.month}`,
              text: emailText,
              recipientPhone: payload.teacherPhone ?? '',
              notificationType: 'scan_end_warning',
              schemaName: payload.schemaName,
            }),
            { jobId: emailQueueRef, attempts: 3, backoff: { type: 'exponential', delay: 5_000 }, removeOnComplete: true, removeOnFail: { count: 1000 } }
          ).then(() => undefined)
        );
      }

      await Promise.all(tasks);
    });
  }

  private async handleStudentAbsentWithLegacySubscriptionCheck(
    tenantDb: TenantDbLike,
    payload: StudentAbsentPayload
  ): Promise<void> {
    const subscriptionsService = new SubscriptionsService(
      new SubscriptionsRepository(tenantDb as NodePgDatabase<Record<string, unknown>>)
    );
    const canSend = await subscriptionsService
      .canSendNotification({
        studentId: payload.studentId,
        tenantId: payload.tenantId,
        schemaName: payload.schemaName,
        type: 'sms',
      })
      .catch(() => ({
        allowed: false as const,
        reason: 'no_active_subscription' as const,
      }));

    if (!canSend.allowed) {
      await this.deps.repository.insertNotificationLog(tenantDb, {
        type: 'student_absent_parent',
        channel: 'sms',
        recipientPhone: payload.parentPhone,
        message: '',
        status:
          canSend.reason === 'feature_disabled'
            ? 'skipped_feature_disabled'
            : canSend.reason === 'cap_reached'
              ? 'skipped_cap_reached'
              : canSend.reason === 'subscription_expired'
                ? 'skipped_subscription_expired'
                : 'skipped_no_active_subscription',
        relatedId: payload.scheduleId,
        metadata: { studentId: payload.studentId, date: payload.date },
      });
      return;
    }

    const [template, studentLabel] = await Promise.all([
      resolveSmsTemplateMessage(
        payload.schemaName,
        SMS_TEMPLATE_STUDENT_ABSENT_TYPE,
        DEFAULT_STUDENT_ABSENT_TEMPLATE
      ),
      resolveTenantStudentLabel(payload.schemaName),
    ]);
    const message = renderSmsTemplate(template, {
      studentFirstName: payload.studentFirstName,
      subject: payload.subject,
      date: payload.date,
      schoolPhone: payload.schoolPhone,
      studentLabel,
    });
    const queueRef = buildQueueRef(payload.schemaName, 'student_absent_parent');
    const recipientPhone = canSend.parentPhone ?? payload.parentPhone;

    await this.deps.repository.insertNotificationLog(tenantDb, {
      type: 'student_absent_parent',
      channel: 'sms',
      recipientPhone,
      message,
      status: 'queued',
      providerRef: queueRef,
      relatedId: payload.scheduleId,
      metadata: { studentId: payload.studentId, date: payload.date },
    });

    await this.deps.smsQueue.add(
      'send-sms',
      toSmsJobData({
        queueRef,
        to: recipientPhone,
        message,
        notificationType: 'student_absent_parent',
        schemaName: payload.schemaName,
        relatedId: payload.scheduleId,
      }),
      {
        jobId: queueRef,
        attempts: 3,
        backoff: { type: 'exponential', delay: 5_000 },
        removeOnComplete: true,
        removeOnFail: { count: 1000 },
      }
    );
    if (canSend.subscriptionId) {
      await subscriptionsService.incrementUsage({
        studentId: payload.studentId,
        subscriptionId: canSend.subscriptionId,
        type: 'sms',
      });
    }

    const emailAddress = canSend.parentEmail ?? payload.parentEmail;
    if (!emailAddress) {
      await this.deps.repository.insertNotificationLog(tenantDb, {
        type: 'student_absent_parent',
        channel: 'email',
        recipientPhone,
        message: '',
        status: 'skipped_unknown',
        relatedId: payload.scheduleId,
        metadata: { studentId: payload.studentId, date: payload.date },
      });
      return;
    }

    const canSendEmail = await subscriptionsService
      .canSendNotification({
        studentId: payload.studentId,
        tenantId: payload.tenantId,
        schemaName: payload.schemaName,
        type: 'email',
      })
      .catch(() => ({
        allowed: false as const,
        reason: 'no_active_subscription' as const,
      }));
    if (!canSendEmail.allowed) {
      await this.deps.repository.insertNotificationLog(tenantDb, {
        type: 'student_absent_parent',
        channel: 'email',
        recipientPhone,
        recipientEmail: emailAddress,
        message: '',
        status:
          canSendEmail.reason === 'feature_disabled'
            ? 'skipped_feature_disabled'
            : canSendEmail.reason === 'subscription_expired'
              ? 'skipped_subscription_expired'
              : 'skipped_no_active_subscription',
        relatedId: payload.scheduleId,
        metadata: { studentId: payload.studentId, date: payload.date },
      });
      return;
    }

    const emailText = renderSmsTemplate(DEFAULT_STUDENT_ABSENT_EMAIL_TEMPLATE, {
      studentFirstName: payload.studentFirstName,
      subject: payload.subject,
      date: payload.date,
      schoolPhone: payload.schoolPhone,
      studentLabel,
    });
    const emailSubject = renderSmsTemplate(DEFAULT_STUDENT_ABSENT_EMAIL_SUBJECT, {
      studentLabel,
    });
    const emailQueueRef = buildQueueRef(payload.schemaName, 'student_absent_parent');
    await this.deps.repository.insertNotificationLog(tenantDb, {
      type: 'student_absent_parent',
      channel: 'email',
      recipientPhone,
      recipientEmail: emailAddress,
      message: emailText,
      status: 'queued',
      providerRef: emailQueueRef,
      relatedId: payload.scheduleId,
      metadata: { studentId: payload.studentId, date: payload.date },
    });

    await this.deps.smsQueue.add(
      'send-email',
      toEmailJobData({
        queueRef: emailQueueRef,
        to: emailAddress,
        subject: emailSubject,
        text: emailText,
        recipientPhone,
        notificationType: 'student_absent_parent',
        schemaName: payload.schemaName,
        relatedId: payload.scheduleId,
      }),
      {
        jobId: emailQueueRef,
        attempts: 3,
        backoff: { type: 'exponential', delay: 5_000 },
        removeOnComplete: true,
        removeOnFail: { count: 1000 },
      }
    );
    if (canSendEmail.subscriptionId) {
      await subscriptionsService.incrementUsage({
        studentId: payload.studentId,
        subscriptionId: canSendEmail.subscriptionId,
        type: 'email',
      });
    }
  }

  /**
   * Audit F2-U5-07 : « déjà notifié ? » était lu bien avant l'insertion du journal `queued` : trois traitements simultanés de
   * la même absence mettaient 3 SMS en file (le `jobId` déterministe de BullMQ ne protège pas un travail rejoué ou le repli
   * sans file). Un verrou consultatif sur (école, élève, cours, jour), tenu sur la connexion qui lit ET écrit, sérialise les
   * traitements : le second relit le journal du premier et s'arrête.
   */
  async handleStudentAbsent(payload: StudentAbsentPayload): Promise<void> {
    await this.deps.withTenantSchema(payload.schemaName, async (tenantDb) => {
      const lockKey = `student-absent:${payload.schemaName}:${payload.studentId}:${payload.scheduleId}:${payload.date}`;
      const executor = tenantDb as NodePgDatabase<Record<string, unknown>>;
      // Sans connexion SQL réelle (tests qui simulent la base), pas de verrou : le traitement reste identique.
      if (typeof executor.execute !== 'function') {
        await this.processStudentAbsent(tenantDb, payload);
        return;
      }
      await executor.execute(sql`SELECT pg_advisory_lock(hashtextextended(${lockKey}, 0))`);
      try {
        await this.processStudentAbsent(tenantDb, payload);
      } finally {
        try {
          await executor.execute(sql`SELECT pg_advisory_unlock(hashtextextended(${lockKey}, 0))`);
        } catch (error) {
          logSwallowed('notifications.student-absent-unlock', error);
        }
      }
    });
  }

  private async processStudentAbsent(tenantDb: TenantDbLike, payload: StudentAbsentPayload): Promise<void> {
    {
      // Audit F-T2-06 : une re-soumission de l'appel après l'envoi (job différé terminé) ou un
      // nouvel essai du job ne doit pas renvoyer un SMS pour la même absence (élève, cours, jour).
      if (
        await this.deps.repository.hasActiveStudentAbsenceNotification(tenantDb, {
          studentId: payload.studentId,
          scheduleId: payload.scheduleId,
          date: payload.date,
        })
      ) {
        logger.info(
          { schemaName: payload.schemaName, scheduleId: payload.scheduleId, date: payload.date },
          '[notifications] student absence already notified, skipped'
        );
        return;
      }
      const subscriptionsRepository = new SubscriptionsRepository(
        tenantDb as NodePgDatabase<Record<string, unknown>>
      );
      const tenantId = payload.tenantId ?? (await subscriptionsRepository.getTenantIdBySchemaName(payload.schemaName));
      const feature = tenantId
        ? await subscriptionsRepository.getSmsFeatureByTenantId(tenantId).catch(async () => {
            await this.handleStudentAbsentWithLegacySubscriptionCheck(tenantDb, payload);
            return null;
          })
        : null;
      if (tenantId && !feature) {
        return;
      }

      const contactsFromDb =
        await subscriptionsRepository.listParentAlertContactsByStudent(payload.studentId, {
          primaryParentOnly: Boolean(feature?.is_enabled && !feature.monetize_parent_alerts),
        });
      const sources: ParentAlertContactRow[] = contactsFromDb.length > 0
        ? contactsFromDb
        : [
            {
              parent_id: null,
              subscription_id: null,
              parent_phone: payload.parentPhone,
              parent_email: payload.parentEmail ?? null,
              starts_at: null,
              ends_at: null,
              subscription_status: null,
              priority: 1,
            },
            ...(payload.parentPhone2 && !payload.parentPhone?.trim()
              ? [{
                  parent_id: null,
                  subscription_id: null,
                  parent_phone: payload.parentPhone2,
                  parent_email: null,
                  starts_at: null,
                  ends_at: null,
                  subscription_status: null,
                  priority: 2,
                }]
              : []),
          ];
      const portalMode = {
        isEnabled: feature?.is_enabled ?? false,
        monetizeParentAlerts: feature?.monetize_parent_alerts ?? false,
      };
      const excludedForSubscription = feature?.is_enabled && feature.monetize_parent_alerts
        ? sources.filter((contact) =>
            !isParentStudentEligible(portalMode, {
              status: contact.subscription_status,
              startsAt: contact.starts_at ?? null,
              endsAt: contact.ends_at,
            })
          )
        : [];
      const alertableSources = sources.filter((contact) =>
        !excludedForSubscription.includes(contact)
      );
      const { contacts, duplicates, missingPhones } =
        deduplicateParentAlertContacts(alertableSources);

      for (const contact of excludedForSubscription) {
        const skippedStatus =
          contact.subscription_status === 'active'
            ? 'skipped_subscription_expired'
            : 'skipped_no_active_subscription';
        await this.deps.repository.insertNotificationLog(tenantDb, {
          type: 'student_absent_parent',
          channel: 'sms',
          recipientPhone: contact.parent_phone,
          message: '',
          status: skippedStatus,
          relatedId: payload.scheduleId,
          metadata: { studentId: payload.studentId, date: payload.date },
        });
        if (contact.parent_email) {
          await this.deps.repository.insertNotificationLog(tenantDb, {
            type: 'student_absent_parent',
            channel: 'email',
            recipientPhone: contact.parent_phone,
            recipientEmail: contact.parent_email,
            message: '',
            status: skippedStatus,
            relatedId: payload.scheduleId,
            metadata: { studentId: payload.studentId, date: payload.date },
          });
        }
      }

      if (!feature?.is_enabled) {
        for (const contact of contacts) {
          await this.deps.repository.insertNotificationLog(tenantDb, {
            type: 'student_absent_parent',
            channel: 'sms',
            recipientPhone: contact.parent_phone,
            message: '',
            status: 'skipped_feature_disabled',
            relatedId: payload.scheduleId,
            metadata: { studentId: payload.studentId, date: payload.date },
          });
          await this.deps.repository.insertNotificationLog(tenantDb, {
            type: 'student_absent_parent',
            channel: 'email',
            recipientPhone: contact.parent_phone,
            recipientEmail: contact.parent_email ?? undefined,
            message: '',
            status: 'skipped_feature_disabled',
            relatedId: payload.scheduleId,
            metadata: { studentId: payload.studentId, date: payload.date },
          });
        }
        for (const contact of duplicates) {
          await this.deps.repository.insertNotificationLog(tenantDb, {
            type: 'student_absent_parent',
            channel: 'sms',
            recipientPhone: contact.parent_phone,
            message: '',
            status: 'skipped_duplicate',
            relatedId: payload.scheduleId,
            metadata: { studentId: payload.studentId, date: payload.date },
          });
          if (contact.parent_email) {
            await this.deps.repository.insertNotificationLog(tenantDb, {
              type: 'student_absent_parent',
              channel: 'email',
              recipientPhone: contact.parent_phone,
              recipientEmail: contact.parent_email,
              message: '',
              status: 'skipped_duplicate',
              relatedId: payload.scheduleId,
              metadata: { studentId: payload.studentId, date: payload.date },
            });
          }
        }
        for (const contact of missingPhones) {
          await this.deps.repository.insertNotificationLog(tenantDb, {
            type: 'student_absent_parent',
            channel: 'sms',
            recipientPhone: contact.parent_phone,
            message: '',
            status: 'skipped_unknown',
            relatedId: payload.scheduleId,
            metadata: { studentId: payload.studentId, date: payload.date },
          });
        }
        return;
      }

      const [template, studentLabel] = await Promise.all([
        resolveSmsTemplateMessage(
          payload.schemaName,
          SMS_TEMPLATE_STUDENT_ABSENT_TYPE,
          DEFAULT_STUDENT_ABSENT_TEMPLATE
        ),
        resolveTenantStudentLabel(payload.schemaName),
      ]);
      const message = renderSmsTemplate(template, {
        studentFirstName: payload.studentFirstName,
        subject: payload.subject,
        date: payload.date,
        schoolPhone: payload.schoolPhone,
        studentLabel,
      });

      const emailText = renderSmsTemplate(DEFAULT_STUDENT_ABSENT_EMAIL_TEMPLATE, {
        studentFirstName: payload.studentFirstName,
        subject: payload.subject,
        date: payload.date,
        schoolPhone: payload.schoolPhone,
        studentLabel,
      });
      const emailSubject = renderSmsTemplate(DEFAULT_STUDENT_ABSENT_EMAIL_SUBJECT, {
        studentLabel,
      });

      const currentMonth = monthKeyInBusinessTimezone();
      for (const contact of duplicates) {
        await this.deps.repository.insertNotificationLog(tenantDb, {
          type: 'student_absent_parent',
          channel: 'sms',
          recipientPhone: contact.parent_phone,
          message: '',
          status: 'skipped_duplicate',
          relatedId: payload.scheduleId,
          metadata: { studentId: payload.studentId, date: payload.date },
        });
        if (contact.parent_email) {
          await this.deps.repository.insertNotificationLog(tenantDb, {
            type: 'student_absent_parent',
            channel: 'email',
            recipientPhone: contact.parent_phone,
            recipientEmail: contact.parent_email,
            message: '',
            status: 'skipped_duplicate',
            relatedId: payload.scheduleId,
            metadata: { studentId: payload.studentId, date: payload.date },
          });
        }
      }

      for (const contact of missingPhones) {
        await this.deps.repository.insertNotificationLog(tenantDb, {
          type: 'student_absent_parent',
          channel: 'sms',
          recipientPhone: contact.parent_phone,
          message: '',
          status: 'skipped_unknown',
          relatedId: payload.scheduleId,
          metadata: { studentId: payload.studentId, date: payload.date },
        });
      }

      for (const contact of contacts) {
        if (feature.monetize_parent_alerts) {
          const usage = await subscriptionsRepository.getUsageByStudentMonth(payload.studentId, currentMonth);
          if (usage.sms >= feature.sms_cap_per_student) {
            await this.deps.repository.insertNotificationLog(tenantDb, {
              type: 'student_absent_parent',
              channel: 'sms',
              recipientPhone: contact.parent_phone,
              message: '',
              status: 'skipped_cap_reached',
              relatedId: payload.scheduleId,
              metadata: { studentId: payload.studentId, date: payload.date },
            });
            continue;
          }
        }

        const queueRef = buildQueueRef(payload.schemaName, 'student_absent_parent');
        await this.deps.repository.insertNotificationLog(tenantDb, {
          type: 'student_absent_parent',
          channel: 'sms',
          recipientPhone: contact.parent_phone,
          message,
          status: 'queued',
          providerRef: queueRef,
          relatedId: payload.scheduleId,
          metadata: { studentId: payload.studentId, date: payload.date },
        });

        try {
          await this.deps.smsQueue.add(
            'send-sms',
            toSmsJobData({
              queueRef,
              to: contact.parent_phone,
              message,
              notificationType: 'student_absent_parent',
              schemaName: payload.schemaName,
              relatedId: payload.scheduleId,
              usageUpdate: feature.monetize_parent_alerts && contact.subscription_id
                ? { studentId: payload.studentId, subscriptionId: contact.subscription_id, month: currentMonth }
                : undefined,
            }),
            {
              jobId: queueRef,
              attempts: 3,
              backoff: { type: 'exponential', delay: 5_000 },
              removeOnComplete: true,
              removeOnFail: { count: 1000 },
            }
          );
        } catch (error) {
          logSwallowed('notifications.enqueue-sms', error);
          await this.deps.repository.updateNotificationLogStatus(tenantDb, {
            queueRef,
            status: 'failed',
          });
        }

        // Audit F2-U5-06 : l'usage de l'abonné est compté par le worker, au statut « sent » (voir `usageUpdate`).

        if (!contact.parent_email) {
          await this.deps.repository.insertNotificationLog(tenantDb, {
            type: 'student_absent_parent',
            channel: 'email',
            recipientPhone: contact.parent_phone,
            message: '',
            status: 'skipped_unknown',
            relatedId: payload.scheduleId,
            metadata: { studentId: payload.studentId, date: payload.date },
          });
          continue;
        }

        const emailQueueRef = buildQueueRef(payload.schemaName, 'student_absent_parent');
        await this.deps.repository.insertNotificationLog(tenantDb, {
          type: 'student_absent_parent',
          channel: 'email',
          recipientPhone: contact.parent_phone,
          recipientEmail: contact.parent_email,
          message: emailText,
          status: 'queued',
          providerRef: emailQueueRef,
          relatedId: payload.scheduleId,
          metadata: { studentId: payload.studentId, date: payload.date },
        });

        await this.deps.smsQueue.add(
          'send-email',
          toEmailJobData({
            queueRef: emailQueueRef,
            to: contact.parent_email,
            subject: emailSubject,
            text: emailText,
            recipientPhone: contact.parent_phone,
            notificationType: 'student_absent_parent',
            schemaName: payload.schemaName,
            relatedId: payload.scheduleId,
          }),
          {
            jobId: emailQueueRef,
            attempts: 3,
            backoff: { type: 'exponential', delay: 5_000 },
            removeOnComplete: true,
            removeOnFail: { count: 1000 },
          }
        ).catch(async () => {
          await this.deps.repository.updateNotificationLogStatus(tenantDb, {
            queueRef: emailQueueRef,
            status: 'failed',
          });
        });

        if (feature.monetize_parent_alerts && contact.subscription_id) {
          await subscriptionsRepository.incrementUsage({
            studentId: payload.studentId,
            subscriptionId: contact.subscription_id,
            month: currentMonth,
            type: 'email',
          });
        }
      }
    }
  }

  async handleEnrollmentDocumentsMissing(
    payload: EnrollmentDocumentsMissingPayload
  ): Promise<void> {
    const uniquePhones = [...new Set(payload.parentPhones.filter(Boolean))];
    if (uniquePhones.length === 0 || payload.missingDocumentNames.length === 0) return;

    const message = `IvoirEdu : le dossier de ${payload.studentFirstName} est incomplet. Pièces manquantes : ${payload.missingDocumentNames.join(', ')}. Merci de les transmettre à l'établissement.`;

    await this.deps.withTenantSchema(payload.schemaName, async (tenantDb) => {
      for (const phone of uniquePhones) {
        const queueRef = buildQueueRef(payload.schemaName, 'enrollment_documents_missing');
        await this.deps.repository.insertNotificationLog(tenantDb, {
          type: 'enrollment_documents_missing',
          channel: 'sms',
          recipientPhone: phone,
          message,
          status: 'queued',
          providerRef: queueRef,
          relatedId: payload.studentId,
        });
        await this.deps.smsQueue.add(
          'send-sms',
          toSmsJobData({
            queueRef,
            to: phone,
            message,
            notificationType: 'enrollment_documents_missing',
            schemaName: payload.schemaName,
            relatedId: payload.studentId,
          }),
          {
            jobId: queueRef,
            attempts: 3,
            backoff: { type: 'exponential', delay: 5_000 },
            removeOnComplete: true,
            removeOnFail: { count: 1000 },
          }
        );
      }
    });
  }

  /** Prévient l'éducateur délégué de son affectation : SMS + email (si renseigné), toujours via la queue. */
  async handleConductEducatorAssigned(payload: ConductEducatorAssignedPayload): Promise<void> {
    if (!payload.educatorPhone && !payload.educatorEmail) return;
    const message = `IvoirEdu : vous êtes l'éducateur délégué pour arrêter la note de conduite de ${payload.scopeLabel}. Menu Conduite.`;
    const metadata = { kind: 'conduct_educator_assigned', assignmentId: payload.assignmentId, userId: payload.educatorUserId };
    const jobOptions = (jobId: string) => ({
      jobId, attempts: 3, backoff: { type: 'exponential' as const, delay: 5_000 },
      removeOnComplete: true, removeOnFail: { count: 1000 },
    });

    await this.deps.withTenantSchema(payload.schemaName, async (tenantDb) => {
      if (payload.educatorPhone) {
        const queueRef = buildQueueRef(payload.schemaName, 'custom');
        await this.deps.repository.insertNotificationLog(tenantDb, {
          type: 'custom', channel: 'sms', recipientPhone: payload.educatorPhone, message,
          status: 'queued', providerRef: queueRef, relatedId: payload.assignmentId, metadata,
        });
        await this.deps.smsQueue.add('send-sms', toSmsJobData({
          queueRef, to: payload.educatorPhone, message, notificationType: 'custom',
          schemaName: payload.schemaName, relatedId: payload.assignmentId,
        }), jobOptions(queueRef));
      }

      if (payload.educatorEmail) {
        const emailQueueRef = buildQueueRef(payload.schemaName, 'custom');
        const text = `Bonjour,\n\nLa direction vous a désigné(e) éducateur délégué pour arrêter la note de conduite de ${payload.scopeLabel}.\nConnectez-vous à IvoirEdu, menu Conduite, pour consulter les avis des enseignants et saisir la note finale.\n\nIvoirEdu`;
        await this.deps.repository.insertNotificationLog(tenantDb, {
          type: 'custom', channel: 'email', recipientPhone: payload.educatorPhone ?? '',
          recipientEmail: payload.educatorEmail, message: text, status: 'queued',
          providerRef: emailQueueRef, relatedId: payload.assignmentId, metadata,
        });
        await this.deps.smsQueue.add('send-email', toEmailJobData({
          queueRef: emailQueueRef, to: payload.educatorEmail,
          subject: '[IvoirEdu] Vous êtes éducateur délégué pour la conduite', text,
          recipientPhone: payload.educatorPhone ?? '', notificationType: 'custom',
          schemaName: payload.schemaName, relatedId: payload.assignmentId,
        }), jobOptions(emailQueueRef));
      }
    });
  }

  // La méthode handleSubscriptionExpired est une fonction asynchrone qui traite les événements de type 'subscription.expired'.
  // elle envoie une notification SMS et/ou email au directeur de l'école lorsque l'abonnement de l'école expire, avec des détails sur le montant restant à payer, la date d'échéance et les coordonnées de contact pour régulariser la situation.
  // cet événement est déclenché lorsque l'abonnement de l'école arrive à expiration, et la méthode vérifie les informations nécessaires pour envoyer les notifications, puis construit les messages à envoyer et les ajoute à la file d'attente des notifications.
  // comment elle sait que l'abonnement est expiré ? L'événement 'subscription.expired' doit être émis par un autre service (probablement le service de gestion des abonnements) au moment où l'abonnement d'une école expire. Cet événement doit contenir les informations nécessaires (comme le nom de l'école, le montant restant, la date d'échéance, etc.) pour que le service de notifications puisse traiter l'événement et envoyer les notifications appropriées.
  async handleSubscriptionExpired(payload: SubscriptionExpiredPayload): Promise<void> {
    await this.deps.withTenantSchema(payload.schemaName, async (tenantDb) => {
      const template = await resolveSmsTemplateMessage(
        payload.schemaName,
        SMS_TEMPLATE_PAYMENT_REMINDER_TYPE,
        DEFAULT_PAYMENT_REMINDER_TEMPLATE
      );
      const formattedAmount = new Intl.NumberFormat('fr-FR', {
        maximumFractionDigits: 0,
      }).format(Math.max(0, payload.remainingAmountFcfa));
      const message = renderSmsTemplate(template, {
        schoolName: payload.schoolName,
        periodLabel: payload.periodLabel,
        dueDate: payload.dueDate,
        remainingAmountFcfa: formattedAmount,
      });

      const queueRef = buildQueueRef(payload.schemaName, 'payment_reminder');

      await this.deps.repository.insertNotificationLog(tenantDb, {
        type: 'payment_reminder',
        channel: 'sms',
        recipientPhone: payload.directorPhone,
        message,
        status: 'queued',
        providerRef: queueRef,
      });

      await this.deps.smsQueue.add(
        'send-sms',
        toSmsJobData({
          queueRef,
          to: payload.directorPhone,
          message,
          notificationType: 'payment_reminder',
          schemaName: payload.schemaName,
        }),
        {
          jobId: queueRef,
          attempts: 3,
          backoff: { type: 'exponential', delay: 5_000 },
          removeOnComplete: true,
          removeOnFail: { count: 1000 },
        }
      );

      if (!payload.directorEmail) {
        await this.deps.repository.insertNotificationLog(tenantDb, {
          type: 'payment_reminder',
          channel: 'email',
          recipientPhone: payload.directorPhone,
          message: '',
          status: 'skipped_unknown',
        });
        return;
      }

      const emailText = buildPaymentReminderEmailText({
        schoolName: payload.schoolName,
        periodLabel: payload.periodLabel,
        dueDate: payload.dueDate,
        remainingAmountFcfa: payload.remainingAmountFcfa,
      });
      const emailQueueRef = buildQueueRef(payload.schemaName, 'payment_reminder');

      await this.deps.repository.insertNotificationLog(tenantDb, {
        type: 'payment_reminder',
        channel: 'email',
        recipientPhone: payload.directorPhone,
        recipientEmail: payload.directorEmail,
        message: emailText,
        status: 'queued',
        providerRef: emailQueueRef,
      });

      await this.deps.smsQueue.add(
        'send-email',
        toEmailJobData({
          queueRef: emailQueueRef,
          to: payload.directorEmail,
          subject: `[IvoirEdu] Relance paiement - ${payload.schoolName}`,
          text: emailText,
          recipientPhone: payload.directorPhone,
          notificationType: 'payment_reminder',
          schemaName: payload.schemaName,
        }),
        {
          jobId: emailQueueRef,
          attempts: 3,
          backoff: { type: 'exponential', delay: 5_000 },
          removeOnComplete: true,
          removeOnFail: { count: 1000 },
        }
      );
    });
  }

  // Notifie le directeur quand l'admin IvoirEdu enregistre un versement "revenus abonnements".
  // Canal in-app + email uniquement (jamais SMS).
  async handleSubscriptionRevenuePayout(payload: SubscriptionRevenuePayoutPayload): Promise<void> {
    await this.deps.withTenantSchema(payload.schemaName, async (tenantDb) => {
      const director = await this.deps.repository.getDirectorContact(tenantDb);
      if (!director?.directorPhone && !director?.directorEmail) {
        return;
      }

      const formattedAmount = new Intl.NumberFormat('fr-FR', {
        maximumFractionDigits: 0,
      }).format(Math.max(0, payload.amountFcfa));
      const periodLine =
        payload.periodFrom && payload.periodTo
          ? `\nPériode couverte : du ${payload.periodFrom} au ${payload.periodTo}.`
          : '';
      const referenceLine = payload.reference ? `\nRéférence : ${payload.reference}.` : '';
      const message = `Versement de ${formattedAmount} FCFA reçu le ${payload.paymentDate} pour votre abonnement IvoirEdu.${periodLine}${referenceLine}`;

      const inAppQueueRef = buildQueueRef(payload.schemaName, 'subscription_revenue_payout');
      await this.deps.repository.insertNotificationLog(tenantDb, {
        type: 'subscription_revenue_payout',
        channel: 'sms',
        recipientPhone: director.directorPhone ?? '',
        message,
        status: 'sent',
        providerRef: inAppQueueRef,
        sentAt: new Date(),
      });

      if (!director.directorEmail) {
        return;
      }

      const emailText = `Bonjour,\n\nNous avons bien enregistré un versement de ${formattedAmount} FCFA pour l'abonnement de ${payload.schoolName}.\nDate du versement : ${payload.paymentDate}.${periodLine}${referenceLine}\n\nMerci pour votre confiance.\nL'équipe IvoirEdu`;
      const emailQueueRef = buildQueueRef(payload.schemaName, 'subscription_revenue_payout');

      await this.deps.repository.insertNotificationLog(tenantDb, {
        type: 'subscription_revenue_payout',
        channel: 'email',
        recipientPhone: director.directorPhone ?? '',
        recipientEmail: director.directorEmail,
        message: emailText,
        status: 'queued',
        providerRef: emailQueueRef,
      });

      await this.deps.smsQueue.add(
        'send-email',
        toEmailJobData({
          queueRef: emailQueueRef,
          to: director.directorEmail,
          subject: `[IvoirEdu] Versement enregistré - ${payload.schoolName}`,
          text: emailText,
          recipientPhone: director.directorPhone ?? '',
          notificationType: 'subscription_revenue_payout',
          schemaName: payload.schemaName,
        }),
        {
          jobId: emailQueueRef,
          attempts: 3,
          backoff: { type: 'exponential', delay: 5_000 },
          removeOnComplete: true,
          removeOnFail: { count: 1000 },
        }
      );
    });
  }
}
