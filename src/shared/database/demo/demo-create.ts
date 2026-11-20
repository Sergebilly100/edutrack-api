import 'dotenv/config';
import { parseDemoOptions } from './demo.config.js';
import { createDemo } from './demo-run.js';

async function main() {
  if (process.argv.includes('--help')) {
    console.info('npm run demo:create -- --name=demo_t3 --type=seeded|empty\nNom neuf requis ; aucun remplacement. Connexion PostgreSQL locale uniquement.');
    return;
  }
  const options = parseDemoOptions(process.argv.slice(2));
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL_REQUIRED');
  const { credentialPath, result, actionsGenerated } = await createDemo(options, databaseUrl);
  console.info(JSON.stringify({ tenantId: result.tenantId, counts: result.counts, ...(actionsGenerated === null ? {} : { actions: actionsGenerated }) }));
  console.info(`Accès de démonstration enregistrés dans ${credentialPath}`);
}

main().then(() => process.exit(0)).catch((error: unknown) => {
  // SQL errors can include credentials/PII in their parameters: never print their cause.
  const message = error instanceof Error ? error.message : 'DEMO_FAILED';
  console.error(message.startsWith('DEMO_') ? message : 'DEMO_FAILED: vérifier les paramètres, la connexion et le fichier privé .tmp/demos.');
  process.exit(1);
});
