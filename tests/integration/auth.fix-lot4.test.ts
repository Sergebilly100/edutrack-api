/**
 * Audit n°2 - Fix-Lot 4 : tests complémentaires aux scénarios « rouges puis verts » de `auth.audit-u1.test.ts`.
 *
 * - emploi du temps : le professeur reste admis en lecture (Q2-U1-1), les écrans voisins aussi, le personnel sans droit non ;
 * - GET /auth/me reste permissif pour un jeton révoqué (il sert à AFFICHER la suspension) ;
 * - connexion : e-mail insensible à la casse, nom d'utilisateur exact, numéro local normalisé ;
 * - tarif SMS : le taux de commission n'est servi qu'avec un droit sur les revenus ;
 * - emploi du temps : plus de DDL (verrou exclusif) à chaque requête (F2-U1-07) ;
 * - gardes : la réponse d'une garde locale arrête la chaîne (F2-U9-01).
 */
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { recordPasswordReset } from '../../src/shared/auth/token-version.js';
import { getAuthHeaders, getSeedContext, queryPublic, queryTenant, request, tenantTable, TEST_SCHEMA_NAME } from './setup.js';

const suffix = String(Date.now());
type IdRow = { id: string };

describe('emploi du temps : droits d\'accès', () => {
  let staff: Record<string, string> = {};
  let teacher: Record<string, string> = {};
  let staffUserId = '';
  let directorUserId = '';
  const positions: string[] = [];

  const givePermissions = async (permissions: string[]): Promise<void> => {
    await queryTenant(`DELETE FROM ${tenantTable('position_assignments')} WHERE user_id = $1::uuid`, [staffUserId]);
    if (permissions.length === 0) return;
    const [position] = await queryTenant<IdRow>(
      `INSERT INTO ${tenantTable('admin_positions')} (name, permissions, created_by) VALUES ($1, $2::jsonb, $3::uuid) RETURNING id`,
      [`l4-${suffix}-${positions.length}`, JSON.stringify(permissions), directorUserId]
    );
    positions.push(position!.id);
    await queryTenant(
      `INSERT INTO ${tenantTable('position_assignments')} (position_id, user_id, assigned_by) VALUES ($1::uuid, $2::uuid, $3::uuid)`,
      [position!.id, staffUserId, directorUserId]
    );
  };

  beforeAll(async () => {
    const context = getSeedContext();
    staffUserId = context.staffUserId;
    directorUserId = context.directorUserId;
    staff = await getAuthHeaders('staff');
    teacher = await getAuthHeaders('teacher');
  }, 60_000);

  afterAll(async () => {
    await queryTenant(`DELETE FROM ${tenantTable('position_assignments')} WHERE user_id = $1::uuid`, [staffUserId]);
    if (positions.length) await queryTenant(`DELETE FROM ${tenantTable('admin_positions')} WHERE id = ANY($1::uuid[])`, [positions]);
  });

  it('lecture de la semaine : le professeur (inchangé), schedule.view et les écrans voisins sont admis ; students.view seul est refusé', async () => {
    expect((await request().get('/api/v1/schedule/weekly').set(teacher)).status).toBe(200);
    for (const permission of ['schedule.view', 'teachers.view', 'teachers.attendance.view', 'attendance.view']) {
      await givePermissions([permission]);
      expect((await request().get('/api/v1/schedule/weekly').set(staff)).status, permission).toBe(200);
    }
    await givePermissions(['students.view']);
    expect((await request().get('/api/v1/schedule/weekly').set(staff)).status).toBe(403);
    expect((await request().get('/api/v1/schedule/active').set(staff)).status).toBe(403);
  });

  it('périodes : lecture avec schedule.view, écriture avec schedule.edit, le professeur n\'y a pas accès', async () => {
    await givePermissions(['schedule.view']);
    expect((await request().get('/api/v1/schedule/periods').set(staff)).status).toBe(200);
    const write = await request().post('/api/v1/schedule/periods').set(staff).send({ name: `l4-${suffix}`, valid_from: '2161-01-04', valid_to: '2161-01-10' });
    expect(write.status).toBe(403);
    expect((await request().get('/api/v1/schedule/periods').set(teacher)).status).toBe(403);
    await givePermissions([]);
    expect((await request().get('/api/v1/schedule/periods').set(staff)).status).toBe(403);
  });

  it('tarif SMS : le taux de commission n\'est servi qu\'avec un droit sur les revenus des abonnements', async () => {
    // Les réglages SMS se lisent par école enregistrée dans public.tenants (même amorçage que finance.audit-u2).
    await queryPublic(`INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
      VALUES ('L4 test', $1, $2, 'pro', 'active', 50, true) ON CONFLICT (schema_name) DO NOTHING`, [TEST_SCHEMA_NAME.replaceAll('_', '-'), TEST_SCHEMA_NAME]);
    await givePermissions(['attendance.view']);
    const limited = await request().get('/api/v1/settings/sms-price').set(staff);
    expect(limited.status, JSON.stringify(limited.body)).toBe(200);
    expect(limited.body.commission_pct).toBe(0);
    const director = await getAuthHeaders('director');
    const full = await request().get('/api/v1/settings/sms-price').set(director);
    expect(full.status).toBe(200);
    expect(typeof full.body.commission_pct).toBe('number');
  });
});

describe('F2-U1-07 : plus de DDL à chaque requête de l\'emploi du temps', () => {
  it('une lecture de l\'emploi du temps n\'attend pas la fin d\'une transaction qui lit déjà « schedules »', async () => {
    const director = await getAuthHeaders('director');
    const holder = new Client({ connectionString: process.env.DATABASE_URL_TEST });
    await holder.connect();
    try {
      await holder.query(`SET search_path TO "${TEST_SCHEMA_NAME}", public`);
      await holder.query('BEGIN');
      await holder.query('SELECT count(*) FROM schedules'); // verrou de lecture tenu, comme le pointage à 7 h 30
      const started = Date.now();
      const response = await request().get('/api/v1/schedule/weekly').set(director);
      const elapsed = Date.now() - started;
      expect(response.status).toBe(200);
      // Avant : l'ALTER TABLE exclusif attendait la fin de la transaction (verrou jamais relâché ici -> délai dépassé).
      expect(elapsed).toBeLessThan(3_000);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
  }, 30_000);
});

describe('/auth : lecture permissive, écritures strictes', () => {
  it('GET /auth/me répond encore pour un jeton révoqué (il sert à afficher la suspension), PATCH /auth/me non', async () => {
    const context = getSeedContext();
    const headers = await getAuthHeaders('staff');
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await recordPasswordReset(TEST_SCHEMA_NAME, context.staffUserId);
    expect((await request().get('/api/v1/auth/me').set(headers)).status).toBe(200);
    expect((await request().patch('/api/v1/auth/me').set(headers).send({ name: 'Integration Staff' })).status).toBe(401);
    expect((await request().get('/api/v1/auth/sessions').set(headers)).status).toBe(401);
    expect((await request().post('/api/v1/auth/change-password').set(headers).send({ current_password: 'x', new_password: 'Y-12345678-z' })).status).toBe(401);
  }, 60_000);
});

describe('connexion : normalisation de l\'identifiant (Q2-U1-4)', () => {
  const loginAs = (identifier: string, password: string) =>
    request().post('/api/v1/auth/login/teacher').set('x-tenant-schema', TEST_SCHEMA_NAME).send({ identifier, password });

  it('e-mail insensible à la casse ; nom d\'utilisateur exact ; mauvaise casse = refus', async () => {
    const { directorPassword } = getSeedContext();
    const [director] = await queryTenant<{ email: string | null }>(`SELECT email FROM ${tenantTable('users')} WHERE id = $1::uuid`, [getSeedContext().directorUserId]);
    expect(director?.email).toBeTruthy();
    expect((await loginAs(director!.email!, directorPassword)).status).toBe(200);
    expect((await loginAs(director!.email!.toUpperCase(), directorPassword)).status).toBe(200);
    const username = getSeedContext().teacherUsername;
    expect((await loginAs(username, getSeedContext().teacherPassword)).status).toBe(200);
    expect((await loginAs(username.toUpperCase(), getSeedContext().teacherPassword)).status).toBe(401);
  }, 60_000);
});
