/**
 * Demande de Serge (26/11/2026) :
 * - « Historique & reçus » doit se chercher par nom, matricule et référence de paiement (numéro de reçu, référence
 *   Mobile Money, référence du reçu papier) ;
 * - le recouvrement doit permettre de retrouver un élève par nom ou matricule sans passer par niveau puis classe.
 */
import { describe, expect, it } from 'vitest';

import { getAuthHeaders, queryTenant, request, tenantTable } from './setup.js';

const isoDate = (offsetDays: number): string => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
};

const createContext = async (suffix: string) => {
  const short = suffix.slice(-12);
  await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'closed' WHERE status = 'active'`);
  const years = await queryTenant<{ id: string }>(`
    INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, end_of_year_review_start_date, status)
    VALUES ($1, $2, $3, $4, 'active') RETURNING id`, [`hs-${short}`, isoDate(-90), isoDate(270), isoDate(180)]);
  const levels = await queryTenant<{ id: string }>(`
    INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class) VALUES ($1, $2, false) RETURNING id`,
  [`hs-level-${suffix}`, 300 + Math.floor(Math.random() * 10_000)]);
  const classes = await queryTenant<{ id: string }>(`
    INSERT INTO ${tenantTable('classes')} (name, level_id, school_year_id, is_active)
    VALUES ($1, $2::uuid, $3::uuid, true) RETURNING id`, [`hs-class-${suffix}`, levels[0]!.id, years[0]!.id]);
  const matricule = `HS-${suffix}`.toUpperCase();
  const students = await queryTenant<{ id: string }>(`
    INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule)
    VALUES ($1::uuid, 'Mariam', $2, $3) RETURNING id`, [classes[0]!.id, `Recherche${short.replace(/\W/g, '')}`, matricule]);
  await queryTenant(`INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status)
    VALUES ($1, $2, $3, 'new_registration', 'confirmed')`, [students[0]!.id, classes[0]!.id, years[0]!.id]);
  const headers = await getAuthHeaders('director');
  const plan = await request().put(`/api/v1/tuition-plans/levels/${levels[0]!.id}`).set(headers).send({
    totalAmount: 100_000, schoolYearId: years[0]!.id, currency: 'FCFA',
    scheduleSteps: [{ dueDate: isoDate(-1), cumulativeAmountExpected: 60_000 }],
  });
  expect(plan.status).toBe(200);
  return { headers, schoolYearId: years[0]!.id, levelId: levels[0]!.id, classId: classes[0]!.id, className: `hs-class-${suffix}`, studentId: students[0]!.id, matricule, lastName: `Recherche${short.replace(/\W/g, '')}` };
};

describe('historique des paiements : recherche', () => {
  it('trouve par nom (deux ordres), matricule, numéro de reçu, référence Mobile Money et reçu papier', async () => {
    const suffix = `${Date.now()}`;
    const context = await createContext(suffix);
    const mobile = await request().post('/api/v1/payments').set(context.headers).send({
      studentId: context.studentId, schoolYearId: context.schoolYearId, amount: 10_000, method: 'mobile_money',
      providerReference: `MM-${suffix}`,
    });
    expect(mobile.status, JSON.stringify(mobile.body)).toBe(201);
    const paper = await request().post('/api/v1/payments').set(context.headers).send({
      studentId: context.studentId, schoolYearId: context.schoolYearId, amount: 5_000, method: 'cash',
      schoolReceiptReference: `PAPIER-${suffix}`,
    });
    expect(paper.status, JSON.stringify(paper.body)).toBe(201);
    const mobileReceipt = mobile.body.payment.receiptNumber as string;

    const search = async (term: string) => {
      const response = await request()
        .get(`/api/v1/finance/payment-history?school_year_id=${context.schoolYearId}&search=${encodeURIComponent(term)}&page=1&limit=20`)
        .set(context.headers);
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return response.body.history as { entries: Array<{ id: string; receiptNumber: string }>; pagination: { total: number } };
    };

    expect((await search('')).pagination.total).toBe(2);
    expect((await search(`Mariam ${context.lastName}`)).pagination.total).toBe(2);
    expect((await search(`${context.lastName} Mariam`)).pagination.total).toBe(2);
    expect((await search(context.lastName.toLowerCase())).pagination.total).toBe(2);
    expect((await search(context.matricule)).pagination.total).toBe(2);

    const byReceipt = await search(mobileReceipt);
    expect(byReceipt.pagination.total).toBe(1);
    expect(byReceipt.entries[0]!.receiptNumber).toBe(mobileReceipt);

    expect((await search(`MM-${suffix}`)).pagination.total).toBe(1);
    expect((await search(`papier-${suffix}`)).pagination.total).toBe(1);
    expect((await search('introuvable-xyz')).pagination.total).toBe(0);
  });

  it('les jokers saisis par l\'utilisateur sont cherchés tels quels (« % » ne trouve pas tout)', async () => {
    const context = await createContext(`${Date.now()}j`);
    const payment = await request().post('/api/v1/payments').set(context.headers).send({
      studentId: context.studentId, schoolYearId: context.schoolYearId, amount: 10_000, method: 'cash',
    });
    expect(payment.status).toBe(201);
    for (const wildcard of ['%', '_', '\\']) {
      const response = await request()
        .get(`/api/v1/finance/payment-history?school_year_id=${context.schoolYearId}&search=${encodeURIComponent(wildcard)}&page=1&limit=20`)
        .set(context.headers);
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(response.body.history.pagination.total, `joker ${wildcard}`).toBe(0);
    }
  });

  it('refuse un terme trop long', async () => {
    const context = await createContext(`${Date.now()}l`);
    const response = await request()
      .get(`/api/v1/finance/payment-history?school_year_id=${context.schoolYearId}&search=${'x'.repeat(121)}`)
      .set(context.headers);
    expect(response.status).toBe(400);
  });
});

describe('recouvrement : recherche d\'un élève', () => {
  it('retrouve par nom ou matricule, avec classe et niveau, et respecte les filtres de niveau et de classe', async () => {
    const context = await createContext(`${Date.now()}r`);
    const get = async (query: string) => {
      const response = await request()
        .get(`/api/v1/finance/recovery/search?school_year_id=${context.schoolYearId}&${query}`)
        .set(context.headers);
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return response.body as { students: Array<{ studentId: string; className: string; matricule: string }>; pagination: { total: number } };
    };

    const byName = await get(`search=${encodeURIComponent(context.lastName.toLowerCase())}`);
    expect(byName.pagination.total).toBe(1);
    expect(byName.students[0]).toMatchObject({ studentId: context.studentId, className: context.className, matricule: context.matricule });
    expect((await get(`search=${encodeURIComponent(`${context.lastName} Mariam`)}`)).pagination.total).toBe(1);
    expect((await get(`search=${encodeURIComponent(context.matricule)}`)).pagination.total).toBe(1);

    expect((await get(`search=${encodeURIComponent(context.lastName)}&level_id=${context.levelId}&class_id=${context.classId}`)).pagination.total).toBe(1);
    // L'élève doit 60 000 depuis hier et n'a rien payé : en retard.
    expect((await get(`search=${encodeURIComponent(context.lastName)}&status=late`)).pagination.total).toBe(1);
    expect((await get(`search=${encodeURIComponent(context.lastName)}&status=up_to_date`)).pagination.total).toBe(0);
    expect((await get('search=introuvable-xyz')).pagination.total).toBe(0);
    expect((await get('search=%25%25')).pagination.total).toBe(0);
  });

  it('exige au moins 2 caractères et refuse un niveau ou une classe hors de l\'année', async () => {
    const context = await createContext(`${Date.now()}m`);
    const short = await request().get(`/api/v1/finance/recovery/search?school_year_id=${context.schoolYearId}&search=a`).set(context.headers);
    expect(short.status).toBe(400);
    const foreign = await request()
      .get(`/api/v1/finance/recovery/search?school_year_id=${context.schoolYearId}&search=ab&class_id=00000000-0000-4000-8000-000000000000`)
      .set(context.headers);
    expect(foreign.status).toBe(400);
  });

  it('sans le droit payments.view : 403', async () => {
    const context = await createContext(`${Date.now()}p`);
    const teacher = await getAuthHeaders('teacher');
    const response = await request().get(`/api/v1/finance/recovery/search?school_year_id=${context.schoolYearId}&search=ab`).set(teacher);
    expect(response.status).toBe(403);
  });
});
