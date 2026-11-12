import { randomBytes } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Pool } from 'pg';

import { logger } from '../observability/logger.js';
import { attachClientErrorLogger, databaseUrl, db } from './db.js';
import { applyTenantMigrations } from './migration-runner.js';
import { unresolvedScheduleSubjects } from './schedule-subject-migration-report.js';

const DEFAULT_ROOMS = ['Salle A1', 'Salle A2', 'Labo Sciences', 'Salle Langues'] as const;

const DEFAULT_TIME_SLOTS = [
  { label: '7h30 - 9h00', startTime: '07:30', endTime: '09:00', sortOrder: 1 },
  { label: '9h00 - 10h30', startTime: '09:00', endTime: '10:30', sortOrder: 2 },
  { label: '10h30 - 12h00', startTime: '10:30', endTime: '12:00', sortOrder: 3 },
  { label: '12h00 - 13h30', startTime: '12:00', endTime: '13:30', sortOrder: 4 },
  { label: '13h30 - 15h00', startTime: '13:30', endTime: '15:00', sortOrder: 5 },
  { label: '15h00 - 16h30', startTime: '15:00', endTime: '16:30', sortOrder: 6 },
] as const;

const assertValidSchemaName = (schemaName: string): void => {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(schemaName)) {
    throw new Error(`[tenant-init] Invalid schema name: "${schemaName}"`);
  }
};

const generateQrToken = (): string => randomBytes(32).toString('hex');

// Audit F-T9-01 / F-T9-09 : la création d'une école passe par le lanceur unique
// (`migration-runner.ts`) : migrations lues à côté du code (présentes dans l'image),
// suivies dans `schema_migrations`, une transaction par fichier, verrou par école.
const runTenantMigrations = async (
  schemaName: string,
  injectedDatabaseUrl: string
): Promise<void> => {
  const migrationPool = new Pool({ connectionString: injectedDatabaseUrl, max: 1 });
  // Audit F-T8-01 : une coupure PostgreSQL pendant les migrations ne doit pas arrêter le processus.
  migrationPool.on('error', (err) => logger.error({ err: err.message, schemaName }, '[tenant-init] pool error'));
  attachClientErrorLogger(migrationPool, 'tenant migration');
  const client = await migrationPool.connect();

  try {
    logger.info({ schemaName }, '[tenant-init] Running tenant migrations');
    const result = await applyTenantMigrations(client, schemaName, {
      log: (message, details) => logger.warn({ ...details }, `[tenant-init] ${message}`),
    });
    const unresolved = await unresolvedScheduleSubjects(client, schemaName);
    if (unresolved.length > 0) {
      logger.warn({ schemaName, unresolvedSchedules: unresolved }, '[tenant-init] Unresolved schedule subjects');
    }
    logger.info({ schemaName, applied: result.applied.length }, '[tenant-init] Tenant migrations completed');
  } finally {
    client.release();
    await migrationPool.end();
  }
};

/**
 * Crée le schéma tenant s'il n'existe pas, joue les migrations,
 * puis seed les salles et créneaux horaires de référence.
 */
export const createTenantSchema = async (
  schemaName: string,
  options: { mustNotExist?: boolean } = {}
): Promise<void> => {
  assertValidSchemaName(schemaName);

  // mustNotExist (création d'une école, audit F-T7-35) : CREATE SCHEMA échoue
  // (42P06) si le schéma existe déjà, sans jamais toucher à une école en service.
  await db.execute(sql.raw(options.mustNotExist
    ? `CREATE SCHEMA "${schemaName}"`
    : `CREATE SCHEMA IF NOT EXISTS "${schemaName}"`));

  await runTenantMigrations(schemaName, databaseUrl);

  await db.transaction(async (tx) => {
    await tx.execute(sql.raw(`SET LOCAL search_path TO "${schemaName}", public`));

    for (const roomName of DEFAULT_ROOMS) {
      await tx.execute(sql`
        INSERT INTO rooms (name, qr_token, is_active)
        VALUES (${roomName}, ${generateQrToken()}, true)
        ON CONFLICT (name) DO NOTHING
      `);
    }

    for (const slot of DEFAULT_TIME_SLOTS) {
      await tx.execute(sql`
        INSERT INTO time_slots (label, start_time, end_time, sort_order)
        VALUES (${slot.label}, ${slot.startTime}, ${slot.endTime}, ${slot.sortOrder})
        ON CONFLICT (label) DO NOTHING
      `);
    }
  });
};
