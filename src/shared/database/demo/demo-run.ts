import { randomBytes } from 'node:crypto';
import { chmod, mkdir, open } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { DemoOptions } from './demo.config.js';
import { provisionDemo } from './demo.service.js';

export type CreatedDemo = {
  credentialPath: string;
  result: Awaited<ReturnType<typeof provisionDemo>>;
  actionsGenerated: number | null;
};

/**
 * Crée un nouveau tenant de démonstration et écrit ses identifiants dans un fichier privé
 * (`.tmp/demos`, permissions 0600). Utilisé par `demo:create` et `demo:reset`. Ne remplace jamais un tenant.
 */
export async function createDemo(options: DemoOptions, databaseUrl: string): Promise<CreatedDemo> {
  const password = randomBytes(24).toString('base64url');
  const directory = resolve('.tmp/demos');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  // Reserve a private credential file before any database write. Never overwrite one.
  const credentialPath = resolve(directory, `${options.name}-${randomBytes(6).toString('hex')}.json`);
  const credentials = await open(credentialPath, 'wx', 0o600);
  try {
    await credentials.writeFile(JSON.stringify({ status: 'provisioning', password }) + '\n');
    const result = await provisionDemo(options, databaseUrl, password);
    await credentials.truncate(0);
    await credentials.write(JSON.stringify({ ...result, password }, null, 2) + '\n', 0, 'utf8');
    if (options.type !== 'seeded') return { credentialPath, result, actionsGenerated: null };
    // Same tenant-scoped handler as server.ts, no global cron or notification queue.
    const { runDashboardActionsForSchema } = await import('../../../modules/dashboard-actions/dashboard-actions.worker.js');
    const actions = await runDashboardActionsForSchema({ schemaName: result.schemaName }).catch(() => {
      throw new Error(`DEMO_ACTIONS_FAILED: tenant créé ; accès dans ${credentialPath}. Vérifier le job dashboard avant présentation.`);
    });
    if (actions.generated < 1) throw new Error(`DEMO_ACTIONS_EMPTY: tenant créé ; accès dans ${credentialPath}. Vérifier le job dashboard avant présentation.`);
    return { credentialPath, result, actionsGenerated: actions.generated };
  } finally {
    await credentials.close();
  }
}
