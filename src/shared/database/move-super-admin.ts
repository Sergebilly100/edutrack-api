/**
 * Audit F-T1-08 : déplace le compte super-admin hors de l'école vers le schéma admin dédié.
 * Point d'entrée COMPILÉ (audit F2-U6-11) : l'image de production ne contient ni `scripts/` ni `src/`, seulement `dist/`
 * aplati dans `/app`. Le script `scripts/move-super-admin.ts` (développement) délègue ici.
 *
 * À lancer UNE FOIS au déploiement de cette version, après les migrations, AVANT d'ouvrir la
 * console (la connexion admin lit désormais `platform_admin`). Idempotent : relancer ne fait rien.
 *
 *   Développement :  npx tsx src/shared/database/move-super-admin.ts [--apply] [--from=school_xxx]
 *   Image de production :  cd /app && node shared/database/move-super-admin.js            (dry-run, défaut)
 *                          cd /app && node shared/database/move-super-admin.js --apply     (applique)
 *
 * Source par défaut : `AUTH_LEGACY_ADMIN_SCHEMA`, sinon `school_sainte_marie` (ancien réglage) : à surcharger
 * (`--from=` ou la variable) si le super-admin de production est ailleurs. Cible : `AUTH_ADMIN_SCHEMA`, sinon
 * `platform_admin`. Aucun mot de passe n'est affiché.
 */
import 'dotenv/config';

import { adminSchemaName, moveSuperAdmins } from '../auth/platform-admin.js';

const argValue = (name: string): string | undefined =>
  process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);

const main = async (): Promise<void> => {
  const apply = process.argv.includes('--apply');
  const sourceSchema = argValue('from') ?? process.env.AUTH_LEGACY_ADMIN_SCHEMA ?? 'school_sainte_marie';
  const targetSchema = adminSchemaName();
  const result = await moveSuperAdmins({ sourceSchema, targetSchema, dryRun: !apply });
  console.info(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', sourceSchema, targetSchema, ...result }));
  if (!apply) console.info('Dry-run : relancer avec --apply pour déplacer le compte.');
};

main()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error('[move-super-admin] échec :', error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
