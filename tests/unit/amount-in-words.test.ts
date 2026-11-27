import { describe, expect, it } from 'vitest';

import { amountInWordsFcfa, numberToFrenchWords } from '../../src/shared/utils/amount-in-words.js';

describe('numberToFrenchWords', () => {
  it.each([
    [0, 'zéro'],
    [1, 'un'],
    [11, 'onze'],
    [16, 'seize'],
    [17, 'dix-sept'],
    [20, 'vingt'],
    [21, 'vingt et un'],
    [22, 'vingt-deux'],
    [31, 'trente et un'],
    [61, 'soixante et un'],
    [62, 'soixante-deux'],
    [70, 'soixante-dix'],
    [71, 'soixante et onze'],
    [72, 'soixante-douze'],
    [79, 'soixante-dix-neuf'],
    [80, 'quatre-vingts'],
    [81, 'quatre-vingt-un'],
    [90, 'quatre-vingt-dix'],
    [91, 'quatre-vingt-onze'],
    [99, 'quatre-vingt-dix-neuf'],
  ])('%i → %s', (value, words) => expect(numberToFrenchWords(value)).toBe(words));

  it.each([
    [100, 'cent'],
    [101, 'cent un'],
    [180, 'cent quatre-vingts'],
    [181, 'cent quatre-vingt-un'],
    [200, 'deux cents'],
    [201, 'deux cent un'],
    [300, 'trois cents'],
    [999, 'neuf cent quatre-vingt-dix-neuf'],
  ])('centaines : %i → %s', (value, words) => expect(numberToFrenchWords(value)).toBe(words));

  it.each([
    [1_000, 'mille'],
    [1_100, 'mille cent'],
    [2_000, 'deux mille'],
    [21_000, 'vingt et un mille'],
    [80_000, 'quatre-vingt mille'],
    [100_000, 'cent mille'],
    [200_000, 'deux cent mille'],
    [380_000, 'trois cent quatre-vingt mille'],
    [201_000, 'deux cent un mille'],
    [1_000_000, 'un million'],
    [1_000_100, 'un million cent'],
    [2_000_000, 'deux millions'],
    [80_000_000, 'quatre-vingts millions'],
    [200_000_000, 'deux cents millions'],
    [1_250_000, 'un million deux cent cinquante mille'],
    [2_000_000_000, 'deux milliards'],
    [999_999_999, 'neuf cent quatre-vingt-dix-neuf millions neuf cent quatre-vingt-dix-neuf mille neuf cent quatre-vingt-dix-neuf'],
  ])('milliers et millions : %i → %s', (value, words) => expect(numberToFrenchWords(value)).toBe(words));

  it('arrondit au franc et gère les valeurs invalides', () => {
    expect(numberToFrenchWords(99.6)).toBe('cent');
    expect(numberToFrenchWords(-21)).toBe('moins vingt et un');
    expect(numberToFrenchWords(Number.NaN)).toBeNull();
    expect(numberToFrenchWords(Number.POSITIVE_INFINITY)).toBeNull();
    expect(numberToFrenchWords(1e15)).toBeNull();
  });
});

describe('amountInWordsFcfa', () => {
  it.each([
    [0, 'zéro franc CFA'],
    [1, 'un franc CFA'],
    [2, 'deux francs CFA'],
    [21, 'vingt et un francs CFA'],
    // F2-U7-04 réfuté : « francs » prend le pluriel dès que le montant dépasse 1, même quand il se termine par « un ».
    [1_000_001, 'un million un francs CFA'],
    [71, 'soixante et onze francs CFA'],
    [80, 'quatre-vingts francs CFA'],
    [81, 'quatre-vingt-un francs CFA'],
    [100, 'cent francs CFA'],
    [200, 'deux cents francs CFA'],
    [1_000, 'mille francs CFA'],
    [90_000, 'quatre-vingt-dix mille francs CFA'],
    [100_000, 'cent mille francs CFA'],
    [153_000, 'cent cinquante-trois mille francs CFA'],
    [1_000_000, 'un million de francs CFA'],
    [3_000_000, 'trois millions de francs CFA'],
    [1_000_100, 'un million cent francs CFA'],
  ])('%i → %s', (value, phrase) => expect(amountInWordsFcfa(value)).toBe(phrase));

  it('valeur illisible : null', () => expect(amountInWordsFcfa(Number.NaN)).toBeNull());
});
