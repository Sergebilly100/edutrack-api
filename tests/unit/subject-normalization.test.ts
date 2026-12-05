import { describe, expect, it } from 'vitest';

import {
  canonicalizeSubject,
  canonicalizeSubjectList,
  normalizeSubjectKey,
} from '../../src/shared/utils/subject-normalization.js';

describe('subject-normalization', () => {
  it('normalise les variantes accent/pluriel de Mathématiques vers Mathématiques', () => {
    expect(canonicalizeSubject('Mathématiques')).toBe('Mathématiques');
    expect(canonicalizeSubject('Mathematiques')).toBe('Mathématiques');
    expect(canonicalizeSubject('maths')).toBe('Mathématiques');
    expect(normalizeSubjectKey('Mathématiques')).toBe(normalizeSubjectKey('Mathematiques'));
  });

  it('réutilise la forme existante du catalogue quand la matière est similaire', () => {
    const known = ['Mathématique'];
    expect(canonicalizeSubject('Mathematiques', known)).toBe('Mathématique');
  });

  it('réutilise une matière accentuée existante lors de la création directe', () => {
    expect(canonicalizeSubjectList(['Francais'], ['Français'])).toEqual(['Français']);
  });

  it('déduplique une liste de matières proches', () => {
    const result = canonicalizeSubjectList(['Mathématiques', 'Mathematiques', 'Français', 'Francais']);
    expect(result).toEqual(['Mathématiques', 'Français']);
  });

  it('conserve les sigles et la casse saisie', () => {
    expect(canonicalizeSubject('eps')).toBe('EPS');
    expect(canonicalizeSubject('EDHC')).toBe('EDHC');
    expect(canonicalizeSubject('TIC')).toBe('TIC');
    expect(canonicalizeSubject('Arts plastiques et TIC')).toBe('Arts plastiques et TIC');
    expect(canonicalizeSubject('DESSIN')).toBe('Dessin');
    expect(canonicalizeSubject('dessin technique')).toBe('Dessin Technique');
  });
});
