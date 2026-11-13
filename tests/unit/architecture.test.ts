/**
 * Audit T10 (R2) : garde d'architecture. Fige la dette existante et fait échouer toute
 * nouvelle dérive par rapport aux zones interdites d'AGENTS.md :
 * - n° 1 : imports d'exécution entre modules (les imports de types seuls sont tolérés) ;
 * - n° 2 : SQL dans les contrôleurs ;
 * - `sql.raw` limité aux fichiers revus (aucune injection : identifiants protégés ou constantes) ;
 * - pas de `console.*` dans le code applicatif (journal structuré `logger` / `request.log`).
 *
 * Réduire une liste ci-dessous est toujours bienvenu ; l'allonger demande une justification en revue.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const SRC = path.resolve(__dirname, '../../src');

const listFiles = (dir: string): string[] => readdirSync(dir).flatMap((entry) => {
  const full = path.join(dir, entry);
  if (statSync(full).isDirectory()) return entry === 'migrations' ? [] : listFiles(full);
  return full.endsWith('.ts') ? [full] : [];
});
const files = listFiles(SRC);
const rel = (file: string) => path.relative(SRC, file).split(path.sep).join('/');
const read = (file: string) => readFileSync(file, 'utf8');

/** Imports d'exécution entre modules au 12/11/2026 (27 paires). À réduire, jamais à étendre sans revue. */
const CROSS_MODULE_IMPORTS_ALLOWED = new Set([
  'admin -> subscriptions', 'attendance -> billing', 'attendance -> notifications', 'auth -> parent-portal',
  'billing -> attendance', 'billing -> dashboard', 'billing -> finance', 'billing -> report-cards',
  'billing -> salaries', 'billing -> students', 'billing -> subscriptions', 'billing -> teachers',
  'dashboard-actions -> attendance', 'dashboard-actions -> billing', 'dashboard-actions -> conduct-review',
  'dashboard-actions -> risk', 'dashboard-actions -> school', 'dashboard-actions -> subscriptions',
  'dashboard-actions -> validations', 'enrollments -> finance', 'enrollments -> subscriptions', 'finance -> risk',
  'import-export -> parents', 'notifications -> subscriptions', 'students -> parents', 'subscriptions -> parents',
  'teachers -> notifications',
]);

/** Contrôleurs qui exécutent encore du SQL (refactor R6). Aucun nouveau. */
const CONTROLLERS_WITH_SQL_ALLOWED = new Set([
  'modules/auth/auth.controller.ts', 'modules/notifications/notifications.controller.ts',
  'modules/school/school.controller.ts', 'modules/validations/validations.controller.ts',
]);

/** `sql.raw` revus (nombre maximal par fichier). */
const SQL_RAW_ALLOWED: Record<string, number> = {
  'modules/admin/admin.export.ts': 1, 'modules/admin/admin.infrastructure.service.ts': 9,
  'modules/admin/admin.service.ts': 8, 'modules/attendance/attendance.geo-auto-approve.ts': 1,
  'modules/auth/auth.repository.ts': 1, 'modules/schedule/schedule.repository.ts': 1, 'server.ts': 1,
  'shared/database/demo/demo.repository.ts': 4, 'shared/database/real-hours-infrastructure.ts': 1,
  'shared/database/seed.ts': 2, 'shared/database/tenant-init.ts': 2,
};

/** Scripts en ligne de commande : la console y est la sortie normale. */
const CONSOLE_ALLOWED = [
  /^server\.ts$/, /^shared\/database\/(seed|seed-v2|migrate-all-tenants|diagnose-[a-z-]+|prepare-[a-z-]+|recalculate-[a-z-]+)\.ts$/,
  /^shared\/database\/demo\//,
];

describe('architecture (zones interdites AGENTS.md)', () => {
  it('aucun nouvel import d\'exécution entre modules (zone n° 1)', () => {
    const found = new Set<string>();
    for (const file of files) {
      const name = rel(file);
      if (!name.startsWith('modules/')) continue;
      const module = name.split('/')[1]!;
      const pattern = /(import\s+type\s[^;]*?from|import\s[^;]*?from|import\()\s*['"]\.\.\/([a-z-]+)\//gs;
      for (const match of read(file).matchAll(pattern)) {
        if (match[2] !== module && !match[1]!.startsWith('import type')) found.add(`${module} -> ${match[2]}`);
      }
    }
    expect([...found].filter((pair) => !CROSS_MODULE_IMPORTS_ALLOWED.has(pair)).sort()).toEqual([]);
  });

  it('aucun nouveau contrôleur n\'exécute de SQL (zone n° 2)', () => {
    const offenders = files.map(rel)
      .filter((name) => name.endsWith('.controller.ts') && !CONTROLLERS_WITH_SQL_ALLOWED.has(name))
      .filter((name) => /\bsql`|\.execute\(/.test(read(path.join(SRC, name))));
    expect(offenders).toEqual([]);
  });

  it('sql.raw reste limité aux fichiers revus', () => {
    const offenders: string[] = [];
    for (const file of files) {
      const count = (read(file).match(/sql\.raw\(/g) ?? []).length;
      if (count > (SQL_RAW_ALLOWED[rel(file)] ?? 0)) offenders.push(`${rel(file)} : ${count}`);
    }
    expect(offenders).toEqual([]);
  });

  it('pas de console.* dans le code applicatif', () => {
    const offenders = files.map(rel)
      .filter((name) => !CONSOLE_ALLOWED.some((pattern) => pattern.test(name)))
      .filter((name) => /\bconsole\.(log|info|warn|error|debug)\(/.test(read(path.join(SRC, name))));
    expect(offenders).toEqual([]);
  });
});
