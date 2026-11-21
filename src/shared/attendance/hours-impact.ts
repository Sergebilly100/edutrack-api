import { formatDecimalHours } from '../utils/time.js';

/**
 * Ce que change une décision sur les heures d'un professeur, selon son contrat
 * (retour de Serge, nov. 2026).
 *
 * - vacataire : payé à l'heure → les heures validées entrent dans son salaire ;
 * - permanent : salaire FIXE → les heures n'ont aucun impact financier ; elles
 *   servent à l'heure réelle présentée et à l'assiduité.
 *
 * Source unique des phrases adressées au professeur (message dans l'app, e-mail,
 * notification push), pour qu'aucun canal ne parle de paie à un permanent.
 */
export type TeacherContractType = 'vacataire' | 'permanent';

export const normalizeTeacherContract = (value: unknown): TeacherContractType =>
  value === 'permanent' ? 'permanent' : 'vacataire';

const round2 = (value: number): number => Math.round(value * 100) / 100;

/** Heures retenues inférieures aux heures prévues du créneau (au-delà de l'arrondi). */
export const isReducedHours = (validatedHours: number, plannedHours: number | null | undefined): boolean =>
  typeof plannedHours === 'number' && plannedHours > 0 && round2(validatedHours) < round2(plannedHours);

/** Phrase d'effet sur le salaire / l'assiduité d'un cours dont les heures sont accordées. */
export const approvedImpactSentence = (contract: TeacherContractType): string =>
  contract === 'permanent'
    ? "Votre salaire fixe n'est pas modifié ; ces heures comptent dans vos heures effectuées et votre assiduité."
    : 'Ces heures sont prises en compte dans votre paie.';

/** Phrase d'effet d'un cours non comptabilisé (refus, sanction). */
export const notCountedImpactSentence = (contract: TeacherContractType): string =>
  contract === 'permanent'
    ? "Ce cours n'est pas compté dans vos heures effectuées (assiduité) ; votre salaire fixe n'est pas modifié."
    : "Ce cours n'est pas comptabilisé dans votre paie.";

export const buildApprovedHoursMessage = (params: {
  contract: TeacherContractType;
  courseName: string;
  date: string;
  validatedHours: number;
  plannedHours?: number | null;
}): string => {
  const { contract, courseName, date, validatedHours, plannedHours } = params;
  const head = `Votre présence pour ${courseName} du ${date} a été validée.`;
  const validated = validatedHours > 0 ? formatDecimalHours(validatedHours) : null;
  if (validated && isReducedHours(validatedHours, plannedHours) && typeof plannedHours === 'number') {
    const reducedLine = contract === 'permanent'
      ? `${validated} retenues sur ${formatDecimalHours(plannedHours)} prévues.`
      : `${validated} retenues sur ${formatDecimalHours(plannedHours)} prévues : seules ces heures sont payées.`;
    return `${head} ${reducedLine} ${approvedImpactSentence(contract)}`;
  }
  const hoursLine = validated ? `${validated} validées.` : 'Heures validées.';
  return `${head} ${hoursLine} ${approvedImpactSentence(contract)}`;
};

export const buildRejectedHoursMessage = (params: {
  contract: TeacherContractType;
  courseName: string;
  date: string;
  reason: string;
}): string =>
  `Votre présence pour ${params.courseName} du ${params.date} n'a pas pu être validée. Motif : ${params.reason}. ${notCountedImpactSentence(params.contract)}`;

export const buildSanctionImpactSentence = (contract: TeacherContractType): string =>
  notCountedImpactSentence(contract);

/** Phrase courte (SMS) : un cours sanctionné n'est ni payé (vacataire) ni compté (permanent). */
export const sanctionShortSentence = (contract: TeacherContractType): string =>
  contract === 'permanent' ? "Ce cours n'est pas compté dans vos heures." : "Ce cours n'est pas payé.";

/** Un avertissement ne retire aucune heure : rien ne change ni dans la paie ni dans l'assiduité. */
export const warningNoImpactSentence = (contract: TeacherContractType): string =>
  contract === 'permanent' ? 'Aucun impact sur vos heures effectuées.' : 'Aucun impact sur votre salaire.';
