/**
 * Somme en lettres, orthographe française traditionnelle (« soixante et onze », « quatre-vingts » /
 * « quatre-vingt-un », « cent » avec « s » seulement en fin de nombre, « mille » invariable, « un million »).
 * Pur et sans dépendance : affichage uniquement, aucun calcul métier.
 */

const UNITS = [
  'zéro', 'un', 'deux', 'trois', 'quatre', 'cinq', 'six', 'sept', 'huit', 'neuf', 'dix',
  'onze', 'douze', 'treize', 'quatorze', 'quinze', 'seize', 'dix-sept', 'dix-huit', 'dix-neuf',
] as const;
const TENS = ['', '', 'vingt', 'trente', 'quarante', 'cinquante', 'soixante'] as const;

/** 1 à 99. `final` : « vingt » prend un « s » (quatre-vingts) seulement s'il termine le nombre. */
const belowHundred = (n: number, final: boolean): string => {
  if (n < 20) return UNITS[n]!;
  if (n < 70) {
    const tens = Math.floor(n / 10);
    const unit = n % 10;
    if (unit === 0) return TENS[tens]!;
    return unit === 1 ? `${TENS[tens]} et un` : `${TENS[tens]}-${UNITS[unit]}`;
  }
  if (n < 80) {
    // 70 à 79 : soixante + 10 à 19.
    return n === 71 ? 'soixante et onze' : `soixante-${UNITS[n - 60]}`;
  }
  return n === 80 ? (final ? 'quatre-vingts' : 'quatre-vingt') : `quatre-vingt-${UNITS[n - 80]}`;
};

/** 1 à 999. */
const belowThousand = (n: number, final: boolean): string => {
  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  if (hundreds === 0) return belowHundred(rest, final);
  const head = hundreds === 1 ? 'cent' : `${UNITS[hundreds]} cent`;
  if (rest === 0) return hundreds > 1 && final ? `${head}s` : head;
  return `${head} ${belowHundred(rest, final)}`;
};

/**
 * Entier en lettres : « cent mille », « un million deux cent mille ». Jusqu'à 999 999 999 999.
 * Renvoie null pour une valeur non entière sûre (NaN, infini…).
 */
export const numberToFrenchWords = (value: number): string | null => {
  if (!Number.isFinite(value)) return null;
  const n = Math.round(value);
  if (!Number.isSafeInteger(n) || Math.abs(n) > 999_999_999_999) return null;
  if (n === 0) return UNITS[0];
  if (n < 0) return `moins ${numberToFrenchWords(-n)}`;

  const billions = Math.floor(n / 1_000_000_000);
  const millions = Math.floor(n / 1_000_000) % 1_000;
  const thousands = Math.floor(n / 1_000) % 1_000;
  const rest = n % 1_000;

  const parts: string[] = [];
  // Milliard et million sont des noms : « quatre-vingts millions », « deux cents millions ».
  if (billions > 0) parts.push(billions === 1 ? 'un milliard' : `${belowThousand(billions, true)} milliards`);
  if (millions > 0) parts.push(millions === 1 ? 'un million' : `${belowThousand(millions, true)} millions`);
  // « mille » est invariable et n'est jamais précédé de « un » : « quatre-vingt mille », « deux cent mille ».
  if (thousands > 0) parts.push(thousands === 1 ? 'mille' : `${belowThousand(thousands, false)} mille`);
  if (rest > 0) parts.push(belowThousand(rest, true));
  return parts.join(' ');
};

/**
 * Formule d'un reçu : « cent mille francs CFA », « un franc CFA », « un million de francs CFA ».
 * « de » apparaît quand le montant est un nombre rond de millions ou de milliards. Null si illisible.
 */
export const amountInWordsFcfa = (value: number): string | null => {
  const words = numberToFrenchWords(value);
  if (words === null) return null;
  const n = Math.abs(Math.round(value));
  const connector = n > 0 && n % 1_000_000 === 0 ? ' de' : '';
  return `${words}${connector} ${n >= 2 ? 'francs' : 'franc'} CFA`;
};
