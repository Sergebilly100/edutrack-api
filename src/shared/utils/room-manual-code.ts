import { createHash } from 'node:crypto';

/**
 * Code de secours d'une salle : 8 caractères, à saisir quand le scan du QR échoue.
 * Il est DÉRIVÉ du jeton du QR (aucune colonne en base) : régénérer le QR change donc aussi le code,
 * et l'ancien code cesse de fonctionner en même temps que l'ancien QR.
 * Alphabet sans 0/O/1/I/L : rien à confondre à la lecture d'une affiche.
 */
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const ROOM_MANUAL_CODE_LENGTH = 8;

export const deriveRoomManualCode = (qrToken: string): string => {
  const digest = createHash('sha256').update(`ivoiredu-room-manual-code:${qrToken}`).digest();
  let code = '';
  for (let index = 0; index < ROOM_MANUAL_CODE_LENGTH; index += 1) code += ALPHABET[digest[index]! % ALPHABET.length];
  return code;
};

/** Ramène une saisie (« k7m2-9qxp », espaces) à la forme canonique, ou `null` si ce n'est pas un code de secours. */
export const normalizeRoomManualCode = (input: string): string | null => {
  const compact = input.replace(/[\s-]+/g, '').toUpperCase();
  return new RegExp(`^[${ALPHABET}]{${ROOM_MANUAL_CODE_LENGTH}}$`).test(compact) ? compact : null;
};
