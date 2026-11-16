/**
 * Retour Serge (14/11) : « toute action financière devrait pouvoir être retracée dans l'app ».
 * Trois réglages qui changent les montants dus ou les canaux de paiement ne laissaient aucune
 * trace : plan de frais d'un niveau, numéros Mobile Money affichés aux parents, tarif et règles
 * des Alertes Parents.
 */
import { beforeAll, describe, expect, it } from 'vitest';

import {
  TEST_SCHEMA_NAME, getAuthHeaders, getSeedContext, queryPublic, queryTenant, request, tenantTable,
} from './setup.js';

type AuditRow = { action: string; actor_id: string | null; payload_before: Record<string, unknown> | null; payload_after: Record<string, unknown> };

const isoDate = (offsetDays: number): string => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
};

let tenantId = '';
let headers: Record<string, string> = {};
const created: { levelId: string; schoolYearId: string } = { levelId: '', schoolYearId: '' };

type HistoryEvent = { action: string; actorName: string | null; createdAt: string; before: Record<string, unknown> | null; after: Record<string, unknown> };
const history = (query: Record<string, string>) => request().get('/api/v1/finance/change-history').query(query).set(headers);

const auditRows = async (action: string, since: string): Promise<AuditRow[]> => queryPublic<AuditRow>(
  `SELECT action, actor_id::text, payload_before, payload_after
   FROM public.audit_financial_events
   WHERE tenant_id = $1::uuid AND action = $2 AND created_at >= $3::timestamptz
   ORDER BY created_at`,
  [tenantId, action, since]
);

beforeAll(async () => {
  const [tenant] = await queryPublic<{ id: string }>(
    `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
     VALUES ('Journal financier', $1, $2, 'pro', 'active', 50, true)
     ON CONFLICT (schema_name) DO UPDATE SET updated_at = NOW()
     RETURNING id::text`,
    [`audit-trail-${Date.now()}`, TEST_SCHEMA_NAME]
  );
  tenantId = tenant!.id;
  headers = await getAuthHeaders('director');
});

describe('Journal financier - réglages qui changent les montants ou les canaux de paiement', () => {
  it('trace la création puis la modification du plan de frais d’un niveau, avec l’auteur', async () => {
    const since = new Date().toISOString();
    await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'closed' WHERE status = 'active'`);
    const [year] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, status)
       VALUES ($1, $2, $3, 'active') RETURNING id::text`,
      [`JF-${String(Date.now()).slice(-8)}`, isoDate(-60), isoDate(240)]
    );
    const [level] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class) VALUES ($1, $2, false) RETURNING id::text`,
      [`journal-${Date.now()}`, 300 + Math.floor(Math.random() * 10_000)]
    );
    const plan = (totalAmount: number) => ({
      totalAmount, schoolYearId: year!.id, currency: 'FCFA',
      scheduleSteps: [{ dueDate: isoDate(10), cumulativeAmountExpected: 50_000 }],
    });
    expect((await request().put(`/api/v1/tuition-plans/levels/${level!.id}`).set(headers).send(plan(100_000))).status).toBe(200);
    expect((await request().put(`/api/v1/tuition-plans/levels/${level!.id}`).set(headers).send(plan(120_000))).status).toBe(200);

    const rows = await auditRows('tuition.plan.updated', since);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.payload_before).toBeNull();
    expect(rows[1]!.payload_before).toMatchObject({ levelId: level!.id, totalAmount: 100_000 });
    expect(rows[1]!.payload_after).toMatchObject({ levelId: level!.id, totalAmount: 120_000 });
    expect(rows.every((row) => row.actor_id === getSeedContext().directorUserId)).toBe(true);
    created.levelId = level!.id;
    created.schoolYearId = year!.id;
  });

  it('trace le changement du numéro Mobile Money affiché aux parents, sans les identifiants d’API', async () => {
    const since = new Date().toISOString();
    for (const merchantNumber of ['0700000001', '0700000002']) {
      const response = await request().put('/api/v1/payment-provider-settings').set(headers).send({
        provider: 'wave', merchantNumber, apiCredentials: { token: 'secret-du-test' }, isActive: false,
      });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
    }
    const rows = await auditRows('payment_provider.updated', since);
    expect(rows).toHaveLength(2);
    expect(rows[1]!.payload_before).toMatchObject({ provider: 'wave', merchantNumber: '0700000001' });
    expect(rows[1]!.payload_after).toMatchObject({ provider: 'wave', merchantNumber: '0700000002' });
    expect(JSON.stringify(rows)).not.toContain('secret-du-test');
  });

  it('trace le changement du tarif et des règles des Alertes Parents', async () => {
    await queryPublic(
      `INSERT INTO public.school_sms_features (tenant_id, is_enabled, sms_unit_price_fcfa, monetize_parent_alerts, activated_at)
       VALUES ($1::uuid, true, 1000, true, NOW())
       ON CONFLICT (tenant_id) DO UPDATE SET is_enabled = true, sms_unit_price_fcfa = 1000, monetize_parent_alerts = true`,
      [tenantId]
    );
    const since = new Date().toISOString();
    const response = await request().patch('/api/v1/settings/parent-alerts').set(headers).send({
      sms_unit_price_fcfa: 1500, mandatory_at_enrollment: true, imposed_duration_months: 3, show_on_school_receipt: false,
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const priceOnly = await request().patch('/api/v1/settings/sms-price').set(headers).send({ sms_unit_price_fcfa: 1250 });
    expect(priceOnly.status, JSON.stringify(priceOnly.body)).toBe(200);

    const rows = await auditRows('parent_alerts.settings.updated', since);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.payload_before).toMatchObject({ smsUnitPriceFcfa: 1000 });
    expect(rows[0]!.payload_after).toMatchObject({ smsUnitPriceFcfa: 1500, mandatoryAtEnrollment: true, imposedDurationMonths: 3 });
    expect(rows[1]!.payload_after).toMatchObject({ smsUnitPriceFcfa: 1250 });
    expect(rows.every((row) => row.actor_id === getSeedContext().directorUserId)).toBe(true);
  });
});

describe('Historique par élément (« qui » et « quand » sur chaque écran)', () => {
  it('lit l’historique d’un plan de frais, du plus récent au plus ancien, avec le nom de l’auteur', async () => {
    const response = await history({ subject: 'tuition_plan', level_id: created.levelId, school_year_id: created.schoolYearId });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const events = response.body.events as HistoryEvent[];
    expect(events).toHaveLength(2);
    expect(events[0]!.after).toMatchObject({ totalAmount: 120_000 });
    expect(events[0]!.before).toMatchObject({ totalAmount: 100_000 });
    expect(events.every((event) => event.action === 'tuition.plan.updated' && typeof event.actorName === 'string')).toBe(true);
  });

  it('lit l’historique d’un canal Mobile Money et des Alertes Parents', async () => {
    const provider = await history({ subject: 'payment_provider', provider: 'wave' });
    expect(provider.status, JSON.stringify(provider.body)).toBe(200);
    expect((provider.body.events as HistoryEvent[]).map((event) => event.after.merchantNumber)).toEqual(['0700000002', '0700000001']);
    const others = await history({ subject: 'payment_provider', provider: 'orange_money' });
    expect((others.body.events as HistoryEvent[]).every((event) => event.after.provider === 'orange_money')).toBe(true);

    const alerts = await history({ subject: 'parent_alerts' });
    expect(alerts.status).toBe(200);
    expect((alerts.body.events as HistoryEvent[])[0]!.after).toMatchObject({ smsUnitPriceFcfa: 1250 });
  });

  it('lit l’historique financier d’un élève (remise accordée) et lui seul', async () => {
    const [student] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, is_active)
       SELECT id, 'Awa', 'Historique', true FROM ${tenantTable('classes')} WHERE school_year_id = $1::uuid LIMIT 1
       RETURNING id::text`, [created.schoolYearId]
    );
    let studentId = student?.id;
    if (!studentId) {
      const [klass] = await queryTenant<{ id: string }>(
        `INSERT INTO ${tenantTable('classes')} (name, level_id, school_year_id, is_active) VALUES ($1, $2::uuid, $3::uuid, true) RETURNING id::text`,
        [`hist-${Date.now()}`, created.levelId, created.schoolYearId]
      );
      const [inserted] = await queryTenant<{ id: string }>(
        `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, is_active) VALUES ($1::uuid, 'Awa', 'Historique', true) RETURNING id::text`,
        [klass!.id]
      );
      studentId = inserted!.id;
    }
    const [classRow] = await queryTenant<{ class_id: string }>(`SELECT class_id::text FROM ${tenantTable('students')} WHERE id = $1::uuid`, [studentId]);
    await queryTenant(
      `INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status) VALUES ($1::uuid, $2::uuid, $3::uuid, 'new_registration', 'confirmed')`,
      [studentId, classRow!.class_id, created.schoolYearId]
    );
    const granted = await request().post('/api/v1/tuition/overrides').set(headers).send({
      studentId, schoolYearId: created.schoolYearId, discountAmount: 10_000, reason: 'Fratrie',
    });
    expect(granted.status, JSON.stringify(granted.body)).toBe(201);

    const response = await history({ subject: 'student', student_id: studentId!, school_year_id: created.schoolYearId });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const events = response.body.events as HistoryEvent[];
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: 'tuition.override.created', after: { studentId, discountAmount: 10_000 } });
  });

  it('refuse un sujet inconnu et un rôle sans droit sur les réglages', async () => {
    expect((await history({ subject: 'inconnu' })).status).toBe(400);
    const teacher = await request().get('/api/v1/finance/change-history').query({ subject: 'payment_provider', provider: 'wave' })
      .set(await getAuthHeaders('teacher'));
    expect(teacher.status).toBe(403);
  });
});
