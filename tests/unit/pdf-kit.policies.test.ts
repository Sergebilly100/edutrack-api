import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BulletinSeals } from '../../src/shared/pdf/school-seal.js';
import { loadChiefSealsForDocument } from '../../src/shared/pdf/kit/images.js';
import { documentPolicies, offersChiefBoxOption, resolveChiefBox, resolveChiefBoxFor, type DocumentType } from '../../src/shared/pdf/kit/policies.js';

const SEALS: BulletinSeals = { unified: { bytes: new Uint8Array([1]), format: 'png' }, legacy: { stamp: null, signature: null } };

describe('kit/policies : registre des politiques', () => {
  it('valeurs initiales validées', () => {
    expect(documentPolicies['report-card'].chiefBox).toBe('required');
    expect(documentPolicies['tuition-receipt'].chiefBox).toBe('none');
    expect(documentPolicies['cash-journal'].chiefBox).toBe('optional-off');
    expect(documentPolicies['revenue-report'].chiefBox).toBe('optional-off');
    expect(documentPolicies['salary-school'].chiefBox).toBe('optional-off');
    for (const type of ['salary-payment-history', 'teacher-hours', 'teacher-attendance', 'student-absences'] as DocumentType[]) {
      expect(documentPolicies[type].chiefBox).toBe('none');
    }
  });

  it('required : toujours présente, même si l’option est refusée', () => {
    expect(resolveChiefBox('report-card')).toEqual({ show: true, loadImage: true });
    expect(resolveChiefBox('report-card', false).show).toBe(true);
  });

  it('none : jamais, même si l’option est demandée', () => {
    expect(resolveChiefBox('tuition-receipt', true)).toEqual({ show: false, loadImage: false });
    expect(resolveChiefBox('teacher-hours', true).show).toBe(false);
  });

  it('optional-off : absente sauf si l’option est cochée', () => {
    expect(resolveChiefBox('cash-journal').show).toBe(false);
    expect(resolveChiefBox('cash-journal', false).show).toBe(false);
    expect(resolveChiefBox('cash-journal', null).show).toBe(false);
    expect(resolveChiefBox('cash-journal', true)).toEqual({ show: true, loadImage: true });
  });

  it('optional-on : présente sauf si l’option est décochée', () => {
    expect(resolveChiefBoxFor('optional-on').show).toBe(true);
    expect(resolveChiefBoxFor('optional-on', true).show).toBe(true);
    expect(resolveChiefBoxFor('optional-on', false)).toEqual({ show: false, loadImage: false });
  });

  it('l’écran d’export propose l’option uniquement pour les documents optionnels', () => {
    expect(offersChiefBoxOption('cash-journal')).toBe(true);
    expect(offersChiefBoxOption('revenue-report')).toBe(true);
    expect(offersChiefBoxOption('report-card')).toBe(false);
    expect(offersChiefBoxOption('tuition-receipt')).toBe(false);
  });
});

describe('kit/images : lecture de l’image cachet-signature', () => {
  afterEach(() => vi.useRealTimers());

  it('n’est lue que pour les documents autorisés par la politique', async () => {
    const loader = vi.fn().mockResolvedValue(SEALS);
    expect(await loadChiefSealsForDocument('tuition-receipt', true, 'tenant_a', undefined, loader)).toBeNull();
    expect(await loadChiefSealsForDocument('cash-journal', undefined, 'tenant_a', undefined, loader)).toBeNull();
    expect(await loadChiefSealsForDocument('cash-journal', false, 'tenant_a', undefined, loader)).toBeNull();
    expect(loader).not.toHaveBeenCalled();

    expect(await loadChiefSealsForDocument('cash-journal', true, 'tenant_a', undefined, loader)).toBe(SEALS);
    expect(await loadChiefSealsForDocument('report-card', undefined, 'tenant_a', undefined, loader)).toBe(SEALS);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('un échec de lecture donne null et ne lève jamais', async () => {
    const warn = vi.fn();
    const loader = vi.fn().mockRejectedValue(new Error('R2 indisponible'));
    expect(await loadChiefSealsForDocument('report-card', undefined, 'tenant_a', { warn }, loader)).toBeNull();
    expect(warn).toHaveBeenCalledWith('[pdf] School seals unavailable', { schemaName: 'tenant_a', reason: 'error' });
  });

  it('une lecture trop lente est abandonnée après le délai', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const loader = vi.fn().mockReturnValue(new Promise(() => undefined));
    const pending = loadChiefSealsForDocument('report-card', undefined, 'tenant_a', { warn }, loader);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(await pending).toBeNull();
    expect(warn).toHaveBeenCalledWith('[pdf] School seals unavailable', { schemaName: 'tenant_a', reason: 'timeout' });
  });
});

describe('kit/images : l’image n’apparaît dans aucun export tabulaire ni réponse d’API', () => {
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? walk(path) : path.endsWith('.ts') ? [path] : [];
    });

  it('les modules d’export (finance, import-export, salaires, abonnements) ne lisent jamais l’image', () => {
    const forbidden = /loadSchoolSealsForBulletin|loadChiefSealsForDocument|seal_processed_key|stamp_image_url|signature_image_url/;
    const offenders = ['finance', 'import-export', 'salaries', 'subscriptions', 'students', 'teachers']
      .flatMap((module) => walk(join(process.cwd(), 'src', 'modules', module)))
      .filter((file) => forbidden.test(readFileSync(file, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
