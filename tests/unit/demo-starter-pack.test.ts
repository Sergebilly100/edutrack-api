import { describe, expect, it } from 'vitest';

import { buildExtraPack, buildStarterPack, HISTORICAL_YEAR_LABEL, PAYMENT_HEADERS, SCHEDULE_SLOTS, STARTER_CLASSES, STUDENT_HEADERS, TEACHER_HEADERS } from '../../src/shared/database/demo/starter-pack.js';

const pack = buildStarterPack();

describe('jeu de fichiers d\'import du scénario « démarrage »', () => {
  it('contient 3 anciennes classes de 12 élèves et 6 professeurs', () => {
    expect(Object.keys(pack.students)).toEqual(STARTER_CLASSES.map((entry) => entry.previous));
    for (const rows of Object.values(pack.students)) expect(rows).toHaveLength(12);
    expect(pack.teachers).toHaveLength(6);
    expect(HISTORICAL_YEAR_LABEL).toBe('2025-2026');
  });

  it('n\'utilise que les colonnes des modèles d\'import actuels', () => {
    for (const rows of Object.values(pack.students)) for (const row of rows) expect(Object.keys(row).sort()).toEqual([...STUDENT_HEADERS].sort());
    for (const row of pack.teachers) expect(Object.keys(row).sort()).toEqual([...TEACHER_HEADERS].sort());
  });

  it('utilise des matricules uniques, des numéros fictifs (225 + 10 chiffres) et des e-mails @demo.example', () => {
    const matricules = [...pack.teachers, ...Object.values(pack.students).flat()].map((row) => String(row['Matricule']));
    expect(new Set(matricules).size).toBe(matricules.length);
    for (const row of Object.values(pack.students).flat()) expect(String(row['Téléphone parent'])).toMatch(/^2250702\d{6}$/);
    for (const row of pack.teachers) {
      expect(String(row['Téléphone'])).toMatch(/^2250702\d{6}$/);
      expect(String(row['Email'])).toMatch(/^[a-z]+\.[a-z]+@demo\.example$/);
    }
  });

  it('un vacataire a un taux horaire, un permanent un salaire mensuel', () => {
    for (const row of pack.teachers) {
      if (row['Type*'] === 'vacataire') { expect(row['Taux horaire FCFA']).not.toBe(''); expect(row['Salaire mensuel FCFA']).toBe(''); }
      else { expect(row['Salaire mensuel FCFA']).not.toBe(''); expect(row['Taux horaire FCFA']).toBe(''); }
    }
  });

  it('les dates de naissance sont valides', () => {
    for (const row of [...pack.teachers, ...Object.values(pack.students).flat()]) {
      const date = String(row['Date de naissance']);
      expect(date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Number.isNaN(new Date(`${date}T12:00:00Z`).getTime())).toBe(false);
    }
  });
});

describe('fichiers de recette et de démonstration (paiements, emploi du temps, erreurs volontaires)', () => {
  const extra = buildExtraPack(new Date('2026-11-30T09:00:00Z'));

  it('l\'emploi du temps ne place jamais un professeur, une classe ou une salle à deux endroits au même créneau', () => {
    expect(extra.scheduleRows).toHaveLength(36);
    for (const key of ['Nom professeur*', 'Classe*', 'Salle'] as const) {
      const seen = new Set<string>();
      for (const row of extra.scheduleRows) {
        const slot = `${row[key]}|${row['Jour*']}|${row['Créneau*']}`;
        expect(seen.has(slot)).toBe(false);
        seen.add(slot);
      }
    }
    for (const row of extra.scheduleRows) expect(SCHEDULE_SLOTS).toContain(row['Créneau*']);
  });

  it('chaque professeur du fichier existe dans le fichier des professeurs', () => {
    const names = new Set(pack.teachers.map((teacher) => `${teacher['Prénom*']} ${teacher['Nom*']}`));
    for (const row of extra.scheduleRows) expect(names.has(String(row['Nom professeur*']))).toBe(true);
  });

  it('les paiements ont les cinq colonnes et des dates relatives au jour de génération', () => {
    for (const row of extra.payments) expect(Object.keys(row).sort()).toEqual([...PAYMENT_HEADERS].sort());
    expect(extra.payments[0]!['Date']).toBe('2026-11-28');
  });

  it('les fichiers d\'erreurs contiennent des lignes valides et des erreurs volontaires', () => {
    expect(extra.students['6ème A']).toHaveLength(10);
    expect(extra.scheduleErrors).toHaveLength(6);
  });
});
