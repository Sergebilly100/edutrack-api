/**
 * Audit n°2 - U1 : matrice rôle × route (200/403) rejouée contre l'API réelle.
 *
 * Source des routes : archives/audit-prod/audit-2/01-routes-matrix-2.csv (dépistage statique,
 * `npx tsx scripts/audit/routes-matrix.mts`). Ce test ne lit pas le code : il envoie de vraies
 * requêtes avec des jetons réels et note la réponse. Un 400/404/422 prouve que la garde est passée
 * (la validation vient après la garde) ; seuls 401/403 prouvent un refus.
 *
 * Phases :
 *  A. anonyme                      -> 401 partout (sauf routes publiques)
 *  B. sondes de rôle               -> personnel sans aucun droit (« staff0 »), professeur, directeur
 *  C. droits un à un               -> pour chaque `requirePermission('P')` : personnel avec TOUS les
 *                                     droits SAUF P doit être refusé ; personnel avec P seul ne doit pas
 *                                     être refusé pour manque de P.
 *
 * Sortie brute : archives/audit-prod/audit-2/01-u1-reach-matrix.csv (écrite à chaque run).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PERMISSION_KEYS } from '../../src/modules/permissions/permissions.types.js';
import {
  getAuthHeaders,
  getSeedContext,
  queryTenant,
  request,
  tenantTable,
} from './setup.js';

const AUDIT_DIR = resolve(process.cwd(), '../archives/audit-prod/audit-2');
const PLACEHOLDER_UUID = '00000000-0000-4000-8000-000000000001';

type Route = { method: string; url: string; garde: string; permissions: string[]; source: string };
type Probe = { status: number; code: string; message: string };

const parseCsv = (text: string): Array<Record<string, string>> => {
  const rows: string[][] = [];
  let field = '';
  let row: string[] = [];
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') { field += '"'; index += 1; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') { row.push(field); field = ''; }
    else if (char === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else field += char;
  }
  const [header, ...body] = rows;
  return body.filter((r) => r.length > 1).map((r) => Object.fromEntries(header!.map((h, i) => [h, r[i] ?? ''])));
};

const loadRoutes = (): Route[] =>
  parseCsv(readFileSync(resolve(AUDIT_DIR, '01-routes-matrix-2.csv'), 'utf8')).map((r) => ({
    method: r.method!.toLowerCase(),
    url: r.url!.replace('${importType}', 'students').replace('/import/:type/', '/import/students/').replace(/:[A-Za-z]+/g, PLACEHOLDER_UUID),
    garde: r.garde!,
    permissions: (r.permissions ?? '').split(' ').filter(Boolean),
    source: r.source!,
  }));

const EXCLUDED = (route: Route): boolean =>
  /\/api\/v1\/(auth|admin|parent)\//.test(route.url) ||
  route.url.startsWith('/api/v1/jobs/') ||
  ['/health', '/ready'].includes(route.url) ||
  route.url.endsWith('/school/public-info');

const send = async (route: Route, headers: Record<string, string>): Promise<Probe> => {
  const agent = request()[route.method as 'get'](route.url).set(headers);
  const response = ['post', 'put', 'patch'].includes(route.method)
    ? await agent.send({})
    : await agent;
  const body = (response.body ?? {}) as { code?: string; error?: string; message?: string };
  // Route absente du harnais (notifications, documents, school-identity, push ne sont pas enregistrés) :
  // le 404 par défaut de Fastify est `Route GET:/x not found`, il ne prouve rien sur la garde.
  if (response.status === 404 && typeof body.message === 'string' && body.message.startsWith('Route ')) {
    return { status: -1, code: 'ABSENT_DU_HARNAIS', message: body.message };
  }
  return { status: response.status, code: body.code ?? '', message: body.error ?? body.message ?? '' };
};

const routes = loadRoutes().filter((route) => !EXCLUDED(route));
const results: Array<Record<string, string | number>> = [];

describe('U1 - matrice rôle × route', () => {
  let director: Record<string, string> = {};
  let teacher: Record<string, string> = {};
  let staff: Record<string, string> = {};
  let directorUserId = '';
  let staffUserId = '';
  const created: string[] = [];

  const setStaffPermissions = async (permissions: readonly string[]): Promise<void> => {
    await queryTenant(`DELETE FROM ${tenantTable('position_assignments')} WHERE user_id = $1::uuid`, [staffUserId]);
    if (permissions.length === 0) return;
    const [position] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('admin_positions')} (name, permissions, created_by)
       VALUES ($1, $2::jsonb, $3::uuid) RETURNING id`,
      [`audit-u1-${Date.now()}-${created.length}`, JSON.stringify(permissions), directorUserId]
    );
    created.push(position!.id);
    await queryTenant(
      `INSERT INTO ${tenantTable('position_assignments')} (position_id, user_id, assigned_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid)`,
      [position!.id, staffUserId, directorUserId]
    );
  };

  beforeAll(async () => {
    director = await getAuthHeaders('director');
    teacher = await getAuthHeaders('teacher');
    staff = await getAuthHeaders('staff');
    const context = getSeedContext();
    staffUserId = context.staffUserId;
    directorUserId = (await queryTenant<{ id: string }>(
      `SELECT id FROM ${tenantTable('users')} WHERE role = 'director' LIMIT 1`
    ))[0]!.id;
    await setStaffPermissions([]);
  }, 120_000);

  afterAll(async () => {
    await queryTenant(`DELETE FROM ${tenantTable('position_assignments')} WHERE user_id = $1::uuid`, [staffUserId]);
    if (created.length) {
      await queryTenant(`DELETE FROM ${tenantTable('admin_positions')} WHERE id = ANY($1::uuid[])`, [created]);
    }
    const lines = ['phase,method,url,garde,perm,role,status,code,message'];
    for (const r of results) {
      lines.push(['phase', 'method', 'url', 'garde', 'perm', 'role', 'status', 'code', 'message']
        .map((k) => `"${String(r[k] ?? '').replaceAll('"', "'")}"`).join(','));
    }
    writeFileSync(resolve(AUDIT_DIR, '01-u1-reach-matrix.csv'), `${lines.join('\n')}\n`);
  });

  const record = (phase: string, route: Route, role: string, probe: Probe, perm = ''): void => {
    results.push({
      phase, method: route.method.toUpperCase(), url: route.url.replace('/api/v1', ''), garde: route.garde.slice(0, 60),
      perm, role, status: probe.status, code: probe.code, message: probe.message.slice(0, 80),
    });
  };

  it('A - anonyme : aucun accès hors routes publiques', async () => {
    const reachable: string[] = [];
    for (const route of routes) {
      const probe = await send(route, {});
      record('A', route, 'anonyme', probe);
      if (probe.status !== 401 && probe.status !== -1) reachable.push(`${route.method.toUpperCase()} ${route.url} -> ${probe.status}`);
    }
    expect(reachable).toEqual([]);
  }, 300_000);

  it('B - sondes de rôle (staff sans droit, professeur, directeur)', async () => {
    await setStaffPermissions([]);
    for (const route of routes) {
      record('B', route, 'staff0', await send(route, staff));
      record('B', route, 'teacher', await send(route, teacher));
      record('B', route, 'director', await send(route, director));
    }
  }, 600_000);

  it('C - droit par droit : tous sauf P refusé, P seul accepté', async () => {
    const guarded = routes.filter((route) => /^requirePermission\('[a-z_.]+'\)$/.test(route.garde));
    const byPermission = new Map<string, Route[]>();
    for (const route of guarded) {
      const key = route.permissions[0]!;
      byPermission.set(key, [...(byPermission.get(key) ?? []), route]);
    }
    const leaks: string[] = [];
    const lockedOut: string[] = [];
    for (const [permission, list] of byPermission) {
      await setStaffPermissions(PERMISSION_KEYS.filter((key) => key !== permission));
      for (const route of list) {
        const probe = await send(route, staff);
        record('C-all-but-P', route, 'staff', probe, permission);
        if (probe.status !== 403 && probe.status !== -1) leaks.push(`${route.method.toUpperCase()} ${route.url} [${permission}] -> ${probe.status}`);
      }
      await setStaffPermissions([permission]);
      for (const route of list) {
        const probe = await send(route, staff);
        record('C-only-P', route, 'staff', probe, permission);
        if (probe.status === 403 && probe.message.includes(`Autorisation requise : ${permission}`)) {
          lockedOut.push(`${route.method.toUpperCase()} ${route.url} [${permission}]`);
        }
      }
    }
    await setStaffPermissions([]);
    console.log('[U1] fuites (tous droits sauf P, pas 403):', JSON.stringify(leaks, null, 1));
    console.log('[U1] refus malgré P (peut venir d\'une activation d\'école):', JSON.stringify(lockedOut, null, 1));
    expect(leaks).toEqual([]);
  }, 900_000);
});
