import { describe, expect, it } from 'vitest';

import { buildStarterPack, HISTORICAL_YEAR_LABEL, STARTER_CLASSES, STUDENT_HEADERS, TEACHER_HEADERS } from '../../src/shared/database/demo/starter-pack.js';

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
