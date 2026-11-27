/**
 * Génère deux documents de référence à partir du code (rien n'est écrit à la main) :
 *   - docs/technique/permissions.md : catalogue des droits (clé, libellé, droits requis) ;
 *   - docs/technique/api-routes.md  : routes de l'API groupées par module, avec l'accès exigé.
 *
 * Usage (depuis edutrack-api) : npx tsx scripts/docs/generate-reference-docs.mts [dossier docs/technique]
 * À relancer après tout ajout de route ou de droit ; les deux fichiers portent la mention « généré ».
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { buildPermissionCatalogue } from '../../src/modules/permissions/permissions.catalogue.js';

const outDir = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, '../../../docs/technique'));
const today = new Date().toISOString().slice(0, 10);

// ── Permissions ────────────────────────────────────────────────────────────
const catalogue = buildPermissionCatalogue({ canEditSmsTemplate: true, smsEnabled: true, monetizeParentAlerts: true } as never);
const byDomain = new Map<string, typeof catalogue.permissions>();
for (const permission of catalogue.permissions) byDomain.set(permission.domainLabel, [...(byDomain.get(permission.domainLabel) ?? []), permission]);

let permissionsMd = `# Catalogue des droits (permissions)

> **Document généré** le ${today} par \`edutrack-api/scripts/docs/generate-reference-docs.mts\` à partir de \`src/modules/permissions/permissions.catalogue.ts\`. Ne pas modifier à la main : relancer le script.

Le directeur a tous les droits de son école. Le personnel (staff) n'a que ceux que le directeur lui accorde (Paramètres → postes et utilisateurs). Le serveur applique ces droits sur chaque route ; l'interface masque en plus ce qui n'est pas autorisé. Un droit d'action suppose en général le droit « voir » du même domaine (colonne « Suppose »).

Le **professeur** et le **parent** n'ont pas de droits à accorder : leurs accès sont fixés par leur rôle. Le **super-administrateur** vit hors des écoles (schéma \`platform_admin\`).

**${catalogue.permissions.length} droits** dans ${byDomain.size} domaines.
`;
for (const [domain, items] of byDomain) {
  permissionsMd += `\n## ${domain}\n\n| Clé | Ce que le droit permet | Suppose |\n|---|---|---|\n`;
  for (const item of items) {
    const requires = item.requiredPermissions.length ? item.requiredPermissions.map((key) => `\`${key}\``).join(', ') : '—';
    const note = item.activationDependencies.length ? ' *(service à activer par IvoirEdu)*' : '';
    permissionsMd += `| \`${item.key}\` | ${item.label}${note} | ${requires} |\n`;
  }
}
writeFileSync(path.join(outDir, 'permissions.md'), permissionsMd);

// ── Routes ─────────────────────────────────────────────────────────────────
const tmp = mkdtempSync(path.join(tmpdir(), 'routes-'));
const csvFile = path.join(tmp, 'routes.csv');
execFileSync('npx', ['tsx', path.join(import.meta.dirname, '../audit/routes-matrix.mts'), csvFile], { stdio: 'ignore' });
const lines = readFileSync(csvFile, 'utf8').trim().split('\n');
rmSync(tmp, { recursive: true, force: true });
const header = lines[0]!.split(',');
const parseLine = (line: string): Record<string, string> => {
  const cells: string[] = [];
  let current = '';
  let quoted = false;
  for (const char of line) {
    if (char === '"') quoted = !quoted;
    else if (char === ',' && !quoted) { cells.push(current); current = ''; } else current += char;
  }
  cells.push(current);
  return Object.fromEntries(header.map((name, index) => [name, cells[index] ?? '']));
};
const routes = lines.slice(1).map(parseLine);

const CUSTOM_GUARDS: Record<string, string> = {
  requireReportClaimAccess: 'droit bulletins ou professeur concerné (réclamations)',
  requireStudentReportAccess: 'droit bulletins ou parent de l’élève',
  requireAcademicFilterAccess: 'droit de lecture académique ou professeur',
  requireImportTypePermission: 'droit d’import du type demandé',
  requireAnyImportPermission: 'un des droits d’import',
  requirePdfJobAccess: 'demandeur de l’export',
  requireStudentsListAccess: 'droit élèves ou professeur',
  requireSchoolYearListAccess: 'droit années scolaires ou professeur',
  requireConductPolicyView: 'droit conduite',
};

const accessOf = (route: Record<string, string>): string => {
  const guard = route.garde ?? '';
  const keys = [...(route.permissions ? route.permissions.split(/[|;]/).map((key) => key.trim()) : []),
    ...[...guard.matchAll(/(?:requireStaffPermission|requirePermission|requireTeacherOrStaffPermission)\('([a-z_.]+)'\)/g)].map((match) => match[1]!)];
  const unique = [...new Set(keys.filter(Boolean))];
  if (unique.length) return `droit ${unique.map((key) => `\`${key}\``).join(' ou ')}`;
  for (const [name, label] of Object.entries(CUSTOM_GUARDS)) if (guard.includes(name)) return label;
  if (/requireDirectorOrSecretary/.test(guard)) return 'directeur ou secrétariat';
  if (/requireDirector/.test(guard)) return 'directeur';
  if (/requireTeacher/.test(guard)) return 'professeur';
  if (/requireParent/.test(guard)) return 'parent';
  if (/super_admin|requireSuperAdmin/.test(guard) || (guard === 'preHandlers' && /^src\/modules\/admin\//.test(route.source ?? ''))) return 'super-administrateur';
  if (route.authentifie === 'URL signée') return 'lien signé';
  if (guard === 'AUCUNE' || route.authentifie === 'NON') return 'public';
  if (/authenticateRequest/.test(guard)) return 'connecté';
  return guard.replace(/[|`]/g, '').slice(0, 60) || '—';
};
const moduleOf = (route: Record<string, string>): string => {
  const match = /^src\/modules\/([^/]+)\//.exec(route.source ?? '');
  return match?.[1] ?? 'serveur';
};
const MODULE_LABELS: Record<string, string> = {
  academic: 'Académique (années, niveaux, classes, matières, évaluations, notes)', admin: 'Console super-administrateur',
  attendance: 'Présences (pointage professeur, appel élèves)', auth: 'Authentification et sessions', billing: 'Salaires des professeurs',
  'class-decisions': 'Décisions de fin d’année', conduct: 'Conduite', 'conduct-review': 'Conduite : revue', dashboard: 'Tableau de bord',
  'dashboard-actions': 'Actions prioritaires', documents: 'Documents', enrollments: 'Inscriptions', finance: 'Finance (caisse, recouvrement, accords)',
  'import-export': 'Imports et exports', notifications: 'Notifications', 'parent-portal': 'Portail parent', permissions: 'Postes, droits, paramètres de l’école',
  push: 'Notifications push', 'report-cards': 'Bulletins et réclamations', risk: 'Alertes de risque', rooms: 'Salles et QR codes', schedule: 'Emploi du temps',
  school: 'Identité de l’école (logo, cachet)', students: 'Élèves', subscriptions: 'Abonnements parents', teachers: 'Professeurs', serveur: 'Serveur (santé, maintenance)',
};
const grouped = new Map<string, Array<Record<string, string>>>();
for (const route of routes) grouped.set(moduleOf(route), [...(grouped.get(moduleOf(route)) ?? []), route]);

let routesMd = `# Routes de l'API

> **Document généré** le ${today} par \`edutrack-api/scripts/docs/generate-reference-docs.mts\` (analyse du code, rien n'est démarré). Ne pas modifier à la main : relancer le script. **${routes.length} routes.**

Toutes les routes sont préfixées par \`/api/v1\` sauf \`/health\` et \`/ready\`. L'école est déterminée par le sous-domaine (ou l'en-tête \`x-tenant-schema\` hors production) ; les droits sont décrits dans [permissions.md](permissions.md). La page interactive (Swagger) n'est disponible que si \`ENABLE_SWAGGER=true\`.

Colonne « Accès » : *droit* = permission du catalogue ; *connecté* = tout compte authentifié (les données sont alors filtrées par rôle) ; *public* = sans connexion (connexion, santé, pages publiques) ; *lien signé* = URL à signature temporaire.
`;
for (const [module, items] of [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b))) {
  routesMd += `\n## ${MODULE_LABELS[module] ?? module} (${items.length})\n\n| Méthode | Chemin | Accès |\n|---|---|---|\n`;
  for (const route of items.sort((a, b) => a.url.localeCompare(b.url) || a.method.localeCompare(b.method))) {
    routesMd += `| ${route.method} | \`${route.url.replace(/^\/api\/v1/, '')}\` | ${accessOf(route)} |\n`;
  }
}
writeFileSync(path.join(outDir, 'api-routes.md'), routesMd);
console.log(`permissions.md : ${catalogue.permissions.length} droits ; api-routes.md : ${routes.length} routes`);
