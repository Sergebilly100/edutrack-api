import { describe, expect, it } from 'vitest';

import { demoOptionsSchema, nextDemoName, parseResetScenario, starterSchoolYear } from '../../src/shared/database/demo/demo.config.js';

describe('demo:reset : scénarios et noms (jamais de remplacement)', () => {
  it('« debut » crée une école vide, « en-cours » une école remplie', () => {
    expect(parseResetScenario('debut')).toEqual({ scenario: 'debut', type: 'empty', prefix: 'demo_debut' });
    expect(parseResetScenario('en-cours')).toEqual({ scenario: 'en-cours', type: 'seeded', prefix: 'demo_en_cours' });
  });

  it('refuse un scénario inconnu ou absent', () => {
    expect(() => parseResetScenario('prod')).toThrow(/DEMO_SCENARIO/);
    expect(() => parseResetScenario(undefined)).toThrow(/DEMO_SCENARIO/);
  });

  it('nomme la démo avec la date du jour', () => {
    expect(nextDemoName('demo_en_cours', '2026-11-20', new Set())).toBe('demo_en_cours_20261120');
  });

  it('ajoute un numéro quand le nom du jour existe déjà, sans réutiliser un nom pris', () => {
    const taken = new Set(['demo_debut_20261120', 'demo_debut_20261120_2']);
    expect(nextDemoName('demo_debut', '2026-11-20', taken)).toBe('demo_debut_20261120_3');
  });

  it('produit toujours un nom accepté par le schéma des démos (préfixe demo_, minuscules)', () => {
    for (const prefix of ['demo_debut', 'demo_en_cours']) {
      const name = nextDemoName(prefix, '2026-01-05', new Set());
      expect(demoOptionsSchema.safeParse({ name, type: 'empty' }).success).toBe(true);
    }
  });

  it('année du scénario « démarrage » : rentrée il y a deux semaines, libellé court, fin après le début', () => {
    const year = starterSchoolYear('2026-11-20');
    expect(year).toEqual({ label: '2026-2027', start_date: '2026-11-06', end_date: '2027-08-03' });
    expect(year.label.length).toBeLessThanOrEqual(25);
    expect(year.start_date < year.end_date).toBe(true);
  });
});
