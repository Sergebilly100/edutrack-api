/** Format stocké : `225` + 10 chiffres. */
export const PHONE_CI_REGEX = /^225\d{10}$/;

/**
 * Numéro ivoirien tel qu'il est stocké : `225` + 10 chiffres (ex. 2250700000001).
 * Accepte ce qu'un utilisateur tape sur son téléphone : `07 00 00 00 01`, `+225 07 00 00 00 01`,
 * `00225…`, avec espaces, points ou tirets. Retourne l'entrée telle quelle si elle ne correspond
 * à aucun de ces formats, pour que la validation du schéma la refuse.
 */
export const normalizeIvorianPhone = (value: string): string => {
  const digits = value.replace(/\D/g, '').replace(/^00/, '');
  if (digits.length === 13 && digits.startsWith('225')) {
    return digits;
  }
  if (digits.length === 10) {
    return `225${digits}`;
  }
  return value.trim();
};
