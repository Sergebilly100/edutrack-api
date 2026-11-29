import { Readable } from 'node:stream';

import { ZipArchive, type Archiver } from 'archiver';
import { sql } from 'drizzle-orm';

import { withTenantSchema, type TenantDb } from '../../shared/database/db.js';
import { logger } from '../../shared/observability/logger.js';

/**
 * Export complet des données d'une école (audit F-T7-38, réversibilité en fin de contrat).
 *
 * Un fichier CSV par table du schéma de l'école, plus `ecole.csv` (fiche publique), dans
 * une archive ZIP produite en flux : aucune table n'est chargée entière en mémoire
 * (pagination par ctid), et tout l'export lit un seul instantané cohérent
 * (transaction REPEATABLE READ en lecture seule).
 * Les secrets ne sortent jamais : colonnes de mots de passe, jetons, clés, empreintes.
 * CSV au format tableur français : séparateur « ; », UTF-8 avec BOM, cellules
 * commençant par = + - @ neutralisées (injection de formules), nombres négatifs conservés.
 */

const SENSITIVE_COLUMN = /(password|token|secret|otp|hash|api_key|private_key)/i;
const FORMULA_START = /^[=+\-@\t\r]/;
const NUMBER_LIKE = /^[+-]?\d[\d\s.,]*$/;
const PAGE_SIZE = 2000;
const SEPARATOR = ';';
const BOM = '\uFEFF'; // UTF-8 reconnu par les tableurs

export const isExportedColumn = (columnName: string): boolean => !SENSITIVE_COLUMN.test(columnName);

export const toCsvCell = (value: unknown): string => {
  if (value === null || value === undefined) return '';
  let text = value instanceof Date
    ? value.toISOString()
    : typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (FORMULA_START.test(text) && !NUMBER_LIKE.test(text)) text = `'${text}`;
  return /[";\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

const csvLine = (values: readonly unknown[]): string => `${values.map(toCsvCell).join(SEPARATOR)}\r\n`;

const getRows = <T>(result: unknown): T[] => {
  const rows = (result as { rows?: T[] } | null)?.rows;
  return Array.isArray(rows) ? rows : [];
};

type Executor = Pick<TenantDb, 'execute'>;

async function* tableCsv(
  db: Executor, schemaName: string, table: string, columns: readonly string[], signal: AbortSignal
): AsyncGenerator<string> {
  yield `${BOM}${csvLine(columns)}`;
  const selected = sql.join(columns.map((column) => sql.identifier(column)), sql`, `);
  let lastCtid = '(0,0)';
  for (;;) {
    if (signal.aborted) throw new Error('Export interrompu');
    // Audit F-T1-09 : curseur lié en paramètre (plus d'échappement manuel) ; identifiants
    // échappés par drizzle (sql.identifier).
    const result = await db.execute(sql`
      SELECT ctid::text AS "__ctid", ${selected}
      FROM ${sql.identifier(schemaName)}.${sql.identifier(table)}
      WHERE ctid > ${lastCtid}::text::tid ORDER BY ctid LIMIT ${PAGE_SIZE}::int
    `);
    const rows = getRows<Record<string, unknown>>(result);
    if (rows.length === 0) return;
    yield rows.map((row) => csvLine(columns.map((column) => row[column]))).join('');
    lastCtid = String(rows[rows.length - 1]!.__ctid);
    if (rows.length < PAGE_SIZE) return;
  }
}

/** Archive ZIP de l'école, à envoyer telle quelle en réponse. */
export const streamSchoolExport = (
  publicSchool: Record<string, unknown>,
  schemaName: string,
  signal: AbortSignal
): Archiver => {
  const archive = new ZipArchive({ zlib: { level: 6 } });
  const aborted = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error('Export interrompu')), { once: true });
  });
  aborted.catch(() => undefined);

  void withTenantSchema(schemaName, (tenantDb) => tenantDb.transaction(async (tx) => {
    const schoolColumns = Object.keys(publicSchool).filter(isExportedColumn);
    archive.append(`${BOM}${csvLine(schoolColumns)}${csvLine(schoolColumns.map((column) => publicSchool[column]))}`, { name: 'ecole.csv' });

    const columnsResult = await tx.execute(sql`
      SELECT c.table_name, c.column_name
      FROM information_schema.columns c
      INNER JOIN information_schema.tables t
        ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
      WHERE c.table_schema = ${schemaName}
      ORDER BY c.table_name, c.ordinal_position
    `);
    const tables = new Map<string, string[]>();
    for (const row of getRows<{ table_name: string; column_name: string }>(columnsResult)) {
      if (!isExportedColumn(row.column_name)) continue;
      tables.set(row.table_name, [...(tables.get(row.table_name) ?? []), row.column_name]);
    }
    for (const [table, columns] of tables) {
      archive.append(Readable.from(tableCsv(tx, schemaName, table, columns, signal)), { name: `${table}.csv` });
    }
    // L'instantané reste ouvert jusqu'à l'écriture de la dernière table.
    await Promise.race([archive.finalize(), aborted]);
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' })).catch((error: unknown) => {
    logger.error({ err: error, schemaName }, '[admin] export des données de l\'école interrompu');
    archive.abort();
  });

  return archive;
};

/** Fiche publique de l'école à exporter (404 si inconnue). */
export const loadSchoolForExport = async (
  publicDb: Executor, tenantId: string
): Promise<{ schemaName: string; subdomain: string; school: Record<string, unknown> }> => {
  const result = await publicDb.execute(sql`SELECT * FROM public.tenants WHERE id = ${tenantId}::uuid LIMIT 1`);
  const school = getRows<Record<string, unknown>>(result)[0];
  if (!school) throw new Error('École introuvable.');
  return { schemaName: String(school.schema_name), subdomain: String(school.subdomain), school };
};
