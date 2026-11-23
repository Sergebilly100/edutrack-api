import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import manifest from './migrations.manifest.json' with { type: 'json' };
import { scopeHistoricalGlobalLoops } from '../migration-runner.js';

const migrationsFolder = new URL('../migrations/', import.meta.url);
const reviewed: Record<string, string> = manifest;

/** Reuse the checked-in Drizzle migrations, never the all-tenant bootstrap.
 * Hashes make new/changed migrations fail closed until their scope is reviewed.
 * The five retained historical global loops are restricted to the one new schema.
 */
export function scopeDemoMigration(filename: string, content: string, schema: string): string[] {
  if (!/^school_demo_[a-z0-9_]+$/.test(schema) || schema.length > 63) throw new Error('DEMO_INVALID_SCHEMA');
  if (createHash('sha256').update(content).digest('hex') !== reviewed[filename]) {
    throw new Error(`DEMO_MIGRATION_REVIEW_REQUIRED: ${filename}`);
  }
  if (filename.startsWith('0000_') || filename.startsWith('0011_')) return [];
  let source = content;
  const globalLoop = /^(0010_|0012_|0013_|0032_|0047_)/.test(filename);
  if (globalLoop) {
    // Même restriction que pour toute nouvelle école (Fix-Lot 1, F-T0-01).
    source = scopeHistoricalGlobalLoops(filename, source.replace('CREATE EXTENSION IF NOT EXISTS pgcrypto;', ''), schema);
  }
  // This historical file interleaves public DDL and tenant DDL without breakpoints.
  if (filename === '0027_attendance_validations.sql') {
    source = source.replace(/ALTER TABLE public\.school_sms_features[^;]+;/g, '');
  }
  // 0117 recopie dans public.tenants la tolérance réglée dans les règles de risque de l'école :
  // une démo neuve n'en a pas (colonne public créée par le lanceur principal), rien à recopier.
  if (filename === '0117_teacher_late_tolerance.sql') return [];
  // 0123 (plan personnalisé) ne touche que des tables communes (colonnes créées par le lanceur
  // principal) et reprend l'école en cours depuis public.tenants : une démo neuve n'y figure pas.
  if (filename === '0123_school_custom_plan.sql') return [];
  // 0124 (historique du plan) crée une table commune (aussi garantie par la console admin) et
  // reprend l'école en cours depuis public.tenants : une démo neuve n'a pas de plan à reprendre.
  if (filename === '0124_school_plan_history.sql') return [];
  // 0118 reprend l'historique des pointages depuis le journal des réglages (table commune) :
  // une démo neuve n'a aucun pointage, seule la colonne est créée (première instruction).
  if (filename === '0118_attendance_real_hours_snapshot.sql') {
    source = source.split('--> statement-breakpoint')[0] ?? '';
  }
  return source.split('--> statement-breakpoint').flatMap((chunk) => {
    if (!globalLoop && !chunk.includes('"tenant"')) return [];
    if (/\bpublic\s*[".]|\bschool_%/.test(chunk)) throw new Error(`DEMO_UNSCOPED_SQL: ${filename}`);
    return [chunk.replaceAll('"tenant"', `"${schema}"`)
      .replace(/nspname\s*=\s*'tenant'/g, `nspname = '${schema}'`).trim()];
  }).filter(Boolean);
}

export async function loadDemoMigrations(schema: string): Promise<string[]> {
  const files = (await readdir(migrationsFolder)).filter((name) => name.endsWith('.sql')).sort();
  if (files.join('|') !== Object.keys(reviewed).sort().join('|')) throw new Error('DEMO_MIGRATION_REVIEW_REQUIRED');
  const result: string[] = [];
  for (const file of files) result.push(...scopeDemoMigration(file, await readFile(new URL(file, migrationsFolder), 'utf8'), schema));
  return result;
}
