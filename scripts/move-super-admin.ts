/**
 * Audit F-T1-08 : voir `src/shared/database/move-super-admin.ts` (point d'entrée compilé, utilisable dans l'image
 * de production, audit F2-U6-11). Ce fichier est conservé pour les anciennes commandes :
 *
 *   npx tsx scripts/move-super-admin.ts [--apply] [--from=school_xxx]
 */
import '../src/shared/database/move-super-admin.js';
