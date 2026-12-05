/**
 * Lecture des erreurs PostgreSQL à travers l'enveloppe de drizzle.
 *
 * Audit F2-U2-07 : depuis drizzle 0.45 l'erreur du pilote `pg` est enveloppée (`error.cause`) et le SQLSTATE n'est plus
 * au premier niveau. Les tests `(error as { code?: string }).code === '23505'` étaient donc morts : un doublon (double
 * clic « Inscrire », seconde remise, échéanciers simultanés) donnait un 500 au lieu d'un 409. Toute lecture d'un code
 * SQL passe par ce module.
 */
export type DbErrorInfo = { code: string; constraint: string; detail: string };

const EMPTY: DbErrorInfo = { code: '', constraint: '', detail: '' };
const MAX_DEPTH = 5;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null ? value as Record<string, unknown> : null;

/** Première erreur de la chaîne `cause` qui porte un SQLSTATE (5 caractères), sinon un objet vide. */
export const getDbErrorInfo = (error: unknown): DbErrorInfo => {
  let current = asRecord(error);
  for (let depth = 0; current && depth < MAX_DEPTH; depth += 1) {
    if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/.test(current.code)) {
      const constraint = current.constraint ?? current.constraint_name;
      return {
        code: current.code,
        constraint: typeof constraint === 'string' ? constraint : '',
        detail: typeof current.detail === 'string' ? current.detail : '',
      };
    }
    current = asRecord(current.cause);
  }
  return EMPTY;
};

/** Vrai si un message de la chaîne `cause` contient `text` (messages levés par nos déclencheurs). */
export const dbErrorMentions = (error: unknown, text: string): boolean => {
  let current = asRecord(error);
  for (let depth = 0; current && depth < MAX_DEPTH; depth += 1) {
    if (typeof current.message === 'string' && current.message.includes(text)) return true;
    current = asRecord(current.cause);
  }
  return false;
};

/** Violation d'unicité (23505), éventuellement d'une contrainte dont le nom contient `constraintPart`. */
export const isUniqueViolation = (error: unknown, constraintPart?: string): boolean => {
  const info = getDbErrorInfo(error);
  return info.code === '23505' && (constraintPart === undefined || info.constraint.includes(constraintPart));
};

/** Violation de clé étrangère (23503). */
export const isForeignKeyViolation = (error: unknown): boolean => getDbErrorInfo(error).code === '23503';
