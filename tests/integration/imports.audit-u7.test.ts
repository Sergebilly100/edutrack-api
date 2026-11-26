/**
 * Audit n°2 - U7 #18 (suite) : import de paiements EXÉCUTÉ (doublons, rejeu, simultané, fichier mixte, plafond du dû).
 */
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getAuthHeaders, getSeedContext, queryPublic, queryTenant, request, tenantTable, TEST_SCHEMA_NAME } from './setup.js';

const isoDate = (offsetDays: number): string => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
};
const file = async (rows: Array<Array<string | number>>): Promise<Buffer> => {
  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet('Caisse');
  sheet.addRow(['Code élève', 'Somme', 'Jour', 'Réf', 'Canal']);
  rows.forEach((row) => sheet.addRow(row));
  return Buffer.from(await wb.xlsx.writeBuffer());
};
const mapping = { label: 'Export caisse', fields: [
  { sourceColumnLabel: 'Code élève', targetField: 'matricule', translations: [] },
  { sourceColumnLabel: 'Somme', targetField: 'montant', translations: [] },
  { sourceColumnLabel: 'Jour', targetField: 'date', translations: [] },
  { sourceColumnLabel: 'Réf', targetField: 'reference', translations: [] },
  { sourceColumnLabel: 'Canal', targetField: 'method', translations: [{ sourceValue: 'Caisse', targetValue: 'cash' }, { sourceValue: 'OM', targetValue: 'mobile_money' }] },
] };

type Ctx = { headers: Record<string, string>; yearId: string; a: { id: string; matricule: string }; b: { id: string; matricule: string } };
const setup = async (): Promise<Ctx> => {
  const s = String(Date.now()) + Math.floor(Math.random() * 1000);
  await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'closed' WHERE status = 'active'`);
  const [year] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, end_of_year_review_start_date, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id::text`,
    [`u7i-${s}`, isoDate(-90), isoDate(270), isoDate(180)]);
  const [level] = await queryTenant<{ id: string }>(`INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class) VALUES ($1, $2, false) RETURNING id::text`, [`u7i-l-${s}`, 80_000 + Math.floor(Math.random() * 9000)]);
  const [klass] = await queryTenant<{ id: string }>(`INSERT INTO ${tenantTable('classes')} (name, level_id, school_year_id, is_active) VALUES ($1, $2::uuid, $3::uuid, true) RETURNING id::text`, [`u7i-c-${s}`, level!.id, year!.id]);
  const mk = async (tag: string) => {
    const matricule = `U7I-${tag}-${s}`;
    const [st] = await queryTenant<{ id: string }>(`INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule) VALUES ($1::uuid, $2, 'Import', $3) RETURNING id::text`, [klass!.id, tag, matricule]);
    await queryTenant(`INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status) VALUES ($1::uuid, $2::uuid, $3::uuid, 'new_registration', 'confirmed')`, [st!.id, klass!.id, year!.id]);
    return { id: st!.id, matricule };
  };
  const headers = await getAuthHeaders('director');
  expect((await request().put(`/api/v1/tuition-plans/levels/${level!.id}`).set(headers).send({ totalAmount: 100_000, schoolYearId: year!.id, currency: 'FCFA', scheduleSteps: [{ dueDate: isoDate(-1), cumulativeAmountExpected: 60_000 }] })).status).toBe(200);
  expect((await request().put('/api/v1/payment-import/profile').set(headers).send(mapping)).status).toBe(200);
  return { headers, yearId: year!.id, a: await mk('A'), b: await mk('B') };
};
const confirm = (c: Ctx, buf: Buffer) => request().post('/api/v1/payment-import/confirm').set(c.headers).attach('file', buf, 'caisse.xlsx');
const count = async (studentId: string) => Number((await queryTenant<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ${tenantTable('payments')} WHERE student_id = $1::uuid AND status = 'confirmed'`, [studentId]))[0]!.n);

beforeAll(async () => {
  await queryPublic(`INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed) VALUES ('U7 test', $1, $2, 'pro', 'active', 50, true) ON CONFLICT (schema_name) DO NOTHING`, [TEST_SCHEMA_NAME.replaceAll('_', '-'), TEST_SCHEMA_NAME]);
});
afterAll(async () => {
  const [active] = await queryTenant<{ id: string }>(`SELECT id FROM ${tenantTable('school_years')} WHERE status = 'active' LIMIT 1`);
  if (!active) await queryTenant(`INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, end_of_year_review_start_date, status) VALUES ($1, $2, $3, $4, 'active')`, [`u7i-restore-${Date.now()}`, isoDate(-90), isoDate(270), isoDate(180)]);
});

describe('#18 import de paiements exécuté', () => {
  it('rejouer le même fichier ne crée aucun doublon ; la référence est normalisée (casse, espaces)', async () => {
    const c = await setup();
    const f = await file([[c.a.matricule, 20_000, isoDate(-5), 'OM-001', 'OM']]);
    const first = await confirm(c, f);
    expect([first.status, first.body.createdCount], JSON.stringify(first.body)).toEqual([201, 1]);
    const again = await confirm(c, f);
    expect([again.body.createdCount, again.body.errors.length], JSON.stringify(again.body)).toEqual([0, 1]);
    const variant = await confirm(c, await file([[c.a.matricule, 20_000, isoDate(-5), ' om-001 ', 'OM']]));
    expect(variant.body.createdCount, 'même référence, autre casse').toBe(0);
    expect(await count(c.a.id)).toBe(1);
  }, 60_000);

  it('fichier mixte : lignes valides créées, lignes refusées listées (partiel), dépassement du dû refusé', async () => {
    const c = await setup();
    const f = await file([
      [c.a.matricule, 30_000, isoDate(-5), 'R-1', 'Caisse'],
      ['INCONNU', 10_000, isoDate(-5), 'R-2', 'Caisse'],
      [c.b.matricule, 150_000, isoDate(-5), 'R-3', 'Caisse'],
      [c.b.matricule, 40_000, isoDate(-5), 'R-1', 'Caisse'],
    ]);
    const res = await confirm(c, f);
    const reasons = (res.body.errors as Array<{ rowNumber: number; reason: string }>).map((e) => `${e.rowNumber}:${e.reason.slice(0, 40)}`);
    expect({ created: res.body.createdCount, a: await count(c.a.id), b: await count(c.b.id) }, JSON.stringify(reasons)).toEqual({ created: 1, a: 1, b: 0 });
    expect(res.body.errors).toHaveLength(3);
  }, 60_000);

  it('deux imports simultanés du même fichier : un seul paiement', async () => {
    const c = await setup();
    const f = await file([[c.a.matricule, 25_000, isoDate(-5), 'SIM-1', 'Caisse']]);
    const [x, y] = await Promise.all([confirm(c, f), confirm(c, f)]);
    expect({ created: (x.body.createdCount ?? 0) + (y.body.createdCount ?? 0), rows: await count(c.a.id) }, JSON.stringify([x.status, y.status, x.body, y.body])).toEqual({ created: 1, rows: 1 });
  }, 60_000);
});

// ── Tout-ou-rien des imports professeurs et emploi du temps ─────────────────────────────────────────────────────────
const xlsx = async (rows: Record<string, string>[]): Promise<Buffer> => {
  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet('Sheet1');
  const headers = Array.from(rows.reduce<Set<string>>((acc, row) => { Object.keys(row).forEach((k) => acc.add(k)); return acc; }, new Set()));
  sheet.columns = headers.map((header) => ({ header, key: header }));
  rows.forEach((row) => sheet.addRow(row));
  return Buffer.from(await wb.xlsx.writeBuffer());
};
const attach = (req: ReturnType<typeof request>['post'] extends (...a: never[]) => infer R ? R : never, buf: Buffer) =>
  (req as unknown as { attach: (f: string, b: Buffer, o: object) => Promise<{ status: number; body: Record<string, unknown> }> })
    .attach('file', buf, { filename: 'import.xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });

describe('#18 import professeurs : une ligne bloquante = aucun professeur créé', () => {
  // Les imports professeurs ne sont ouverts que pendant la configuration initiale (comme import.test.ts).
  let wasOnboarded = true;
  beforeAll(async () => {
    const [t] = await queryPublic<{ onboarding_completed: boolean }>(`SELECT onboarding_completed FROM public.tenants WHERE schema_name = $1`, [TEST_SCHEMA_NAME]);
    wasOnboarded = t?.onboarding_completed ?? true;
    await queryPublic(`UPDATE public.tenants SET onboarding_completed = false WHERE schema_name = $1`, [TEST_SCHEMA_NAME]);
  });
  afterAll(async () => {
    await queryPublic(`UPDATE public.tenants SET onboarding_completed = $2 WHERE schema_name = $1`, [TEST_SCHEMA_NAME, wasOnboarded]);
  });
  it('fichier de 2 lignes dont une de type invalide → 400, la ligne valide n\'est pas créée', async () => {
    const headers = await getAuthHeaders('director');
    const tag = `U7T${Date.now()}`;
    const buf = await xlsx([
      { 'Nom*': tag, 'Prénom*': 'Valide', 'Type*': 'vacataire', 'Matières*': 'Physique', 'Taux horaire FCFA': '4000' },
      { 'Nom*': tag, 'Prénom*': 'Invalide', 'Type*': 'contractuel', 'Matières*': 'Histoire', 'Taux horaire FCFA': '3000' },
    ]);
    const res = await attach(request().post('/api/v1/import/teachers/confirm').set(headers), buf);
    const [{ n }] = await queryTenant<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ${tenantTable('users')} WHERE name LIKE $1`, [`% ${tag}`]);
    expect({ status: res.status, créés: n }, JSON.stringify(res.body).slice(0, 300)).toEqual({ status: 400, créés: '0' });
  }, 60_000);

  it('rejouer un fichier valide deux fois : mise à jour, pas de second compte', async () => {
    const headers = await getAuthHeaders('director');
    const tag = `U7R${Date.now()}`;
    const rows = [{ 'Nom*': tag, 'Prénom*': 'Rejeu', 'Type*': 'vacataire', 'Matières*': 'Physique', 'Taux horaire FCFA': '4000', Téléphone: `22507${String(Date.now()).slice(-8)}` }];
    const first = await attach(request().post('/api/v1/import/teachers/confirm').set(headers), await xlsx(rows));
    const second = await attach(request().post('/api/v1/import/teachers/confirm').set(headers), await xlsx(rows));
    const [{ n }] = await queryTenant<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ${tenantTable('users')} WHERE name = $1`, [`Rejeu ${tag}`]);
    expect({ statuses: [first.status, second.status], comptes: n }, JSON.stringify([first.body, second.body]).slice(0, 400)).toEqual({ statuses: [200, 200], comptes: '1' });
  }, 60_000);
});

let edt: { send: (rows: Record<string, string>[]) => Promise<{ status: number; body: Record<string, unknown> }>; valid: Record<string, string>; created: () => Promise<number> } | null = null;

describe('#18 import emploi du temps : une ligne bloquante = aucun créneau créé', () => {
  it('2 lignes dont un professeur inconnu → refus, et la ligne valide n\'est pas créée ; rejeu du fichier valide sans doublon', async () => {
    const headers = await getAuthHeaders('director');
    const ctx = getSeedContext();
    const s = String(Date.now());
    await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'closed' WHERE status = 'active'`);
    const [year] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, end_of_year_review_start_date, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id::text`,
      [`u7e-${s}`, isoDate(-30), isoDate(300), isoDate(200)]);
    const [level] = await queryTenant<{ id: string }>(`INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class) VALUES ($1, $2, false) RETURNING id::text`, [`u7e-l-${s}`, 90_000 + Math.floor(Math.random() * 9000)]);
    const [subject] = await queryTenant<{ id: string }>(`INSERT INTO ${tenantTable('subjects')} (level_id, name, coefficient) VALUES ($1::uuid, 'Mathématiques', 1) RETURNING id::text`, [level!.id]);
    const className = `u7e-c-${s}`;
    const [klass] = await queryTenant<{ id: string }>(`INSERT INTO ${tenantTable('classes')} (name, level_id, school_year_id, is_active) VALUES ($1, $2::uuid, $3::uuid, true) RETURNING id::text`, [className, level!.id, year!.id]);
    await queryTenant(`INSERT INTO ${tenantTable('teacher_subject_assignments')} (teacher_id, class_id, subject_id) VALUES ($1::uuid, $2::uuid, $3::uuid)`, [ctx.teacherId, klass!.id, subject!.id]);
    const [{ name: teacherName }] = await queryTenant<{ name: string }>(`SELECT u.name FROM ${tenantTable('teachers')} t INNER JOIN ${tenantTable('users')} u ON u.id = t.user_id WHERE t.id = $1::uuid`, [ctx.teacherId]);
    const [{ label: slot }] = await queryTenant<{ label: string }>(`SELECT label FROM ${tenantTable('time_slots')} LIMIT 1`);
    const monday = new Date(); monday.setUTCHours(0, 0, 0, 0);
    monday.setUTCDate(monday.getUTCDate() + (((8 - monday.getUTCDay()) % 7) || 7));
    const sunday = new Date(monday); sunday.setUTCDate(sunday.getUTCDate() + 6);
    await queryTenant(`INSERT INTO ${tenantTable('rooms')} (name, capacity, qr_token) VALUES ($1, 30, $2)`, [`Salle U7E ${s}`, `u7e-qr-${s}-${Math.random()}`]);
    const valid = { 'Nom professeur*': teacherName, 'Classe*': className, 'Matière*': 'Mathématiques', 'Jour*': 'Jeudi', 'Créneau*': slot, Salle: `Salle U7E ${s}` };
    const bad = { ...valid, 'Nom professeur*': 'PROFESSEUR INCONNU U7', 'Jour*': 'Mercredi' };
    const send = async (rows: Record<string, string>[]) => {
      const res = await (request().post('/api/v1/import/schedule/confirm').set(headers)
        .field('week_start', monday.toISOString().slice(0, 10)).field('week_end', sunday.toISOString().slice(0, 10)).field('conflict_acknowledged', 'true') as unknown as {
        attach: (f: string, b: Buffer, o: object) => Promise<{ status: number; body: Record<string, unknown> }> }).attach('file', await xlsx(rows), { filename: 'edt.xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      return res;
    };
    const created = async () => Number((await queryTenant<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ${tenantTable('schedules')} WHERE class_id = $1::uuid`, [klass!.id]))[0]!.n);
    const mixed = await send([valid, bad]);
    expect({ status: mixed.status, code: mixed.body.code, créneaux: await created() }, JSON.stringify(mixed.body).slice(0, 300)).toEqual({ status: 400, code: 'IMPORT_VALIDATION_FAILED', créneaux: 0 });
    const ok = await send([valid]);
    const replay = await send([valid]);
    expect({ ok: ok.status, créneauxAprèsRejeu: await created() }, JSON.stringify([ok.body, replay.body]).slice(0, 400)).toMatchObject({ ok: 200 });
    const afterReplay = await created();
    expect(afterReplay, `rejeu : ${replay.status} ${JSON.stringify(replay.body).slice(0, 200)}`).toBeLessThanOrEqual(1);
    edt = { send, valid, created };
  }, 90_000);

  it('F2-U7-06 : un créneau importé avec une SALLE NOUVELLE est créé (aujourd\'hui 500, requête rooms sans type de paramètre)', async () => {
    const fx = edt!;
    const res = await fx.send([{ ...fx.valid, 'Jour*': 'Vendredi', Salle: `Salle nouvelle U7F ${Date.now()}` }]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }, 90_000);
});
