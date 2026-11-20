import { describe, expect, it } from 'vitest';

import { parentLoginSchema } from '../../src/modules/parent-portal/parent-portal.types.js';

const parse = (phone: string) => parentLoginSchema.safeParse({ phone, password: 'x' });

describe('connexion parent : le numéro saisi comme sur un téléphone est accepté (B-1)', () => {
  it.each([
    ['format local avec espaces (exemple affiché à l\'écran)', '07 00 00 00 01'],
    ['format local collé', '0700000001'],
    ['avec indicatif et plus', '+225 07 00 00 00 01'],
    ['avec indicatif sans plus', '225 07 00 00 00 01'],
    ['avec 00 devant l\'indicatif', '00225 07 00 00 00 01'],
    ['déjà normalisé', '2250700000001'],
    ['séparateurs points et tirets', '07.00-00.00.01'],
  ])('%s', (_label, input) => {
    const result = parse(input);
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.phone).toBe('2250700000001');
  });

  it.each([
    ['trop court', '07 00 00'],
    ['trop long', '07 00 00 00 00 00 01'],
    ['lettres', '07 00 00 AB 01'],
    ['vide', ''],
  ])('refuse un numéro invalide : %s', (_label, input) => {
    expect(parse(input).success).toBe(false);
  });
});
