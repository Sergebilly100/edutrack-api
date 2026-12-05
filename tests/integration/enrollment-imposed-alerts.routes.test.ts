/**
 * Abonnement Alertes Parents imposé à l'inscription :
 *  - tant que la caisse n'a pas confirmé, le parent n'apparaît pas dans « Abonnements » ;
 *  - à l'encaissement, la réponse dit si ses identifiants restent à remettre, et par qui.
 */
import { describe, expect, it } from 'vitest';

import { TEST_SCHEMA_NAME, getAuthHeaders, queryPublic, queryTenant, request, tenantTable } from './setup.js';

describe('inscription avec abonnement imposé', () => {
  it('masque le parent en attente de caisse puis annonce l’accès à remettre', async () => {
    const [tenant] = await queryPublic<{ id: string }>(
      `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
       VALUES ('Alertes imposées', $1, $2, 'pro', 'active', 50, true)
       ON CONFLICT (schema_name) DO UPDATE SET updated_at = NOW()
       RETURNING id::text`,
      [`imposed-${Date.now()}`, TEST_SCHEMA_NAME]
    );
    await queryPublic(
      `INSERT INTO public.school_sms_features (tenant_id, is_enabled, sms_unit_price_fcfa, monetize_parent_alerts, mandatory_at_enrollment, imposed_duration_months, activated_at)
       VALUES ($1::uuid, true, 1000, true, true, 3, NOW())
       ON CONFLICT (tenant_id) DO UPDATE SET is_enabled = true, sms_unit_price_fcfa = 1000, monetize_parent_alerts = true, mandatory_at_enrollment = true, imposed_duration_months = 3`,
      [tenant!.id]
    );
    const director = await getAuthHeaders('director');
    const suffix = String(Date.now()).slice(-8);
    await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'closed' WHERE status = 'active'`);
    const [year] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, status)
       VALUES ($1, CURRENT_DATE - 30, CURRENT_DATE + 240, 'active') RETURNING id::text`, [`IMP-${suffix}`]
    );
    const [level] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class) VALUES ($1, $2, false) RETURNING id::text`,
      [`imp-${suffix}`, 500 + Math.floor(Math.random() * 10_000)]
    );
    const [klass] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('classes')} (name, level_id, school_year_id, is_active) VALUES ($1, $2::uuid, $3::uuid, true) RETURNING id::text`,
      [`imp-class-${suffix}`, level!.id, year!.id]
    );
    const phone = `22507${suffix}`;
    const [student] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, parent_name, parent_phone)
       VALUES ($1::uuid, 'Awa', 'Attente', 'Parent Attente', $2) RETURNING id::text`, [klass!.id, phone]
    );
    const [parent] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('parents')} (full_name, phone, password_hash, is_active, must_change_password)
       VALUES ('Parent Attente', $1, 'x', true, true) RETURNING id::text`, [phone]
    );
    await queryTenant(
      `INSERT INTO ${tenantTable('parent_student_links')} (parent_id, student_id) VALUES ($1::uuid, $2::uuid)`, [parent!.id, student!.id]
    );
    const plan = await request().put(`/api/v1/tuition-plans/levels/${level!.id}`).set(director)
      .send({ schoolYearId: year!.id, totalAmount: 100000, currency: 'FCFA', scheduleSteps: [] });
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    const created = await request().post('/api/v1/enrollments').set(director).send({
      studentId: student!.id, classId: klass!.id, schoolYearId: year!.id, type: 'new_registration',
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    const listed = async () => {
      const response = await request().get('/api/v1/subscriptions/parents').query({ search: phone }).set(director);
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return response.body.data as Array<{ students: unknown[] }>;
    };
    expect(await listed()).toHaveLength(0);

    const paid = await request().post(`/api/v1/enrollments/${created.body.enrollment.id}/confirm-payment`).set(director)
      .send({ amount: 103000, method: 'cash', schoolReceiptReference: `IMP-${suffix}` });
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(paid.body.parentAccess).toMatchObject({ parentId: parent!.id, phone, hasAccess: false });
    expect(paid.body.parentAccess.managers).toEqual(expect.arrayContaining([expect.objectContaining({ position: 'Direction' })]));

    const afterPayment = await listed();
    expect(afterPayment).toHaveLength(1);
    expect(afterPayment[0]!.students).toHaveLength(1);
  });
});
