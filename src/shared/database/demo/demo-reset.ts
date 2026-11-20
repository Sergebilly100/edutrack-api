import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { Pool } from 'pg';
import { assertLocalDemoDatabase, nextDemoName, parseResetScenario, starterSchoolYear } from './demo.config.js';
import { createDemo } from './demo-run.js';

const SIMULATED = (name: string) => (process.env[name] ?? '').trim().toLowerCase() === 'true';

async function main() {
  const { values } = parseArgs({ args: process.argv.slice(2), options: {
    scenario: { type: 'string' }, 'retire-previous': { type: 'boolean' }, 'open-year': { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.info('npm run demo:reset -- --scenario=debut|en-cours [--retire-previous] [--open-year]\n'
      + '--open-year (scénario debut) : ouvre la première année scolaire, geste normalement réservé au super-administrateur.\n'
      + 'Crée une NOUVELLE démo datée du jour (rien n\'est supprimé). --retire-previous passe en « cancelled » '
      + 'les anciennes démos du même scénario créées par cette commande (jamais les autres écoles).');
    return;
  }
  const { scenario, type, prefix } = parseResetScenario(values.scenario);
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL_REQUIRED');
  assertLocalDemoDatabase(databaseUrl, process.env.NODE_ENV);

  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  let name: string;
  try {
    const { rows } = await pool.query<{ schema_name: string }>(
      `SELECT schema_name FROM public.tenants WHERE schema_name LIKE $1 ESCAPE '\\'`, [`school\\_${prefix}\\_%`]);
    const taken = new Set(rows.map((row) => row.schema_name.replace(/^school_/, '')));
    name = nextDemoName(prefix, new Date().toISOString().slice(0, 10), taken);
    if (values['retire-previous'] && rows.length > 0) {
      // Uniquement les démos de CE scénario nées de cette commande (préfixe exact) ; jamais d'autre école.
      await pool.query(
        `UPDATE public.tenants SET status = 'cancelled' WHERE schema_name LIKE $1 ESCAPE '\\' AND status <> 'cancelled'`,
        [`school\\_${prefix}\\_%`]);
    }
  } finally {
    await pool.end();
  }

  const { credentialPath, result, actionsGenerated } = await createDemo({ name, type }, databaseUrl);
  let openedYear: string | null = null;
  if (values['open-year']) {
    if (type !== 'empty') throw new Error('DEMO_OPEN_YEAR: --open-year ne s\'applique qu\'au scénario debut (l\'autre a déjà son année).');
    // Même fonction que l'action « Cycle scolaire » de la console super-administrateur.
    const { openSchoolYear } = await import('../../../modules/admin/admin.service.js');
    const { db } = await import('../db.js');
    const year = starterSchoolYear(new Date().toISOString().slice(0, 10));
    await openSchoolYear(db, result.tenantId, { ...year, period_type: 'trimester' });
    openedYear = year.label;
  }
  const credentials = JSON.parse(await readFile(credentialPath, 'utf8')) as { seeded?: { teachers: string[]; staff?: string; parentActive: string; parentNearExpiry: string; parentUnsubscribed: string } };
  const seeded = credentials.seeded;
  const lines = [
    '',
    `Démo « ${scenario} » créée : ${result.schemaName} (sous-domaine ${result.subdomain}), date de référence ${result.calendar?.today ?? 'école vide'}.`,
    `Comptes et mot de passe (privé, 0600) : ${credentialPath}`,
    `  direction : direction@demo.example`,
    ...(seeded ? [
      `  secrétariat : ${seeded.staff ?? '—'}`,
      `  professeurs : ${seeded.teachers.join(', ')}`,
      `  parent abonné : ${seeded.parentActive} | bientôt expiré : ${seeded.parentNearExpiry} | sans abonnement : ${seeded.parentUnsubscribed}`,
      `  actions prioritaires générées : ${actionsGenerated ?? 0}`,
    ] : [openedYear ? `  (école vide, année ${openedYear} ouverte : ni classe, ni matière, ni élève)` : '  (école vide : ni année, ni classe, ni élève ; la première année s\'ouvre en super-administrateur, ou relancer avec --open-year)']),
    '',
    'Services externes : lancer l\'API avec  npm run demo:api  (SMS, e-mail et push simulés).',
    ...(SIMULATED('SMS_MOCK') && SIMULATED('EMAIL_MOCK') ? [] : [
      '⚠ Le .env de cette machine n\'a pas SMS_MOCK=true et EMAIL_MOCK=true : ne pas utiliser « npm run dev » pour la démo.']),
    `Interface (autre terminal, edutrack-web) :`,
    `  VITE_DEFAULT_TENANT_SCHEMA=${result.schemaName} VITE_FORCE_TENANT_SCHEMA=true VITE_TENANT_SUBDOMAIN='' npm run dev -- --port 5175 --strictPort`,
  ];
  console.info(lines.join('\n'));
}

main().then(() => process.exit(0)).catch((error: unknown) => {
  // SQL errors can include credentials/PII in their parameters: never print their cause.
  const message = error instanceof Error ? error.message : 'DEMO_FAILED';
  console.error(message.startsWith('DEMO_') ? message : 'DEMO_FAILED: vérifier les paramètres, la connexion et le fichier privé .tmp/demos.');
  process.exit(1);
});
