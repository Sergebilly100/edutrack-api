/**
 * Politique de la case « Le chef de l'établissement » (cachet et signature) par type de document.
 *
 * Le cachet et la signature n'engagent l'établissement que sur les documents officiels : les ajouter partout
 * multiplie les risques d'usage abusif quand les PDF circulent.
 *
 * - `required`     : toujours présente ; sans image, case vide avec libellé (cachet et signature manuels).
 * - `optional-off` : absente par défaut ; l'export propose « Ajouter le visa du chef de l'établissement ».
 * - `optional-on`  : présente par défaut ; l'export permet de la retirer.
 * - `none`         : jamais.
 */
export type ChiefBoxPolicy = 'required' | 'optional-off' | 'optional-on' | 'none';

export type DocumentType =
  | 'report-card'
  | 'tuition-receipt'
  | 'cash-journal'
  | 'revenue-report'
  | 'salary-school'
  | 'salary-teacher'
  | 'salary-payment-history'
  | 'teacher-hours'
  | 'teacher-attendance'
  | 'student-absences';

export type DocumentPolicy = {
  /** Libellé en majuscules de l'en-tête (« REÇU DE PAIEMENT »). */
  headerLabel: string;
  /** Libellé du pied de page (« Reçu » → « Reçu édité le … »). */
  footerLabel: string;
  chiefBox: ChiefBoxPolicy;
};

export const documentPolicies: Readonly<Record<DocumentType, DocumentPolicy>> = {
  'report-card': { headerLabel: 'BULLETIN SCOLAIRE', footerLabel: 'Bulletin', chiefBox: 'required' },
  'tuition-receipt': { headerLabel: 'REÇU DE PAIEMENT', footerLabel: 'Reçu', chiefBox: 'none' },
  'cash-journal': { headerLabel: 'JOURNAL DE CAISSE', footerLabel: 'Journal', chiefBox: 'optional-off' },
  'revenue-report': { headerLabel: 'BILAN DES REVERSEMENTS', footerLabel: 'Bilan', chiefBox: 'optional-off' },
  'salary-school': { headerLabel: 'BILAN DES SALAIRES', footerLabel: 'Bilan', chiefBox: 'optional-off' },
  'salary-teacher': { headerLabel: 'BILAN DE SALAIRE', footerLabel: 'Bilan', chiefBox: 'optional-off' },
  'salary-payment-history': { headerLabel: 'HISTORIQUE DES PAIEMENTS', footerLabel: 'Historique', chiefBox: 'none' },
  'teacher-hours': { headerLabel: 'BILAN DES HEURES', footerLabel: 'Bilan', chiefBox: 'none' },
  'teacher-attendance': { headerLabel: 'BILAN DE PRÉSENCE DES PROFESSEURS', footerLabel: 'Bilan', chiefBox: 'none' },
  'student-absences': { headerLabel: 'BILAN DES ABSENCES', footerLabel: 'Bilan', chiefBox: 'none' },
};

export type ChiefBoxDecision = {
  /** La case est dessinée. */
  show: boolean;
  /** L'image cachet-signature doit être lue (jamais lue quand `show` est faux). */
  loadImage: boolean;
};

/** Règle pure : décision pour une politique donnée (`requested` = option d'export, ignorée si `required` / `none`). */
export const resolveChiefBoxFor = (policy: ChiefBoxPolicy, requested?: boolean | null): ChiefBoxDecision => {
  const show =
    policy === 'required' ? true
    : policy === 'none' ? false
    : policy === 'optional-on' ? requested !== false
    : requested === true;
  return { show, loadImage: show };
};

/**
 * Décide si la case est dessinée pour un type de document. `requested` est l'option d'export
 * « Ajouter le visa du chef de l'établissement » ; sans valeur, on applique le défaut du registre.
 */
export const resolveChiefBox = (type: DocumentType, requested?: boolean | null): ChiefBoxDecision =>
  resolveChiefBoxFor(documentPolicies[type].chiefBox, requested);

/** Vrai si l'écran d'export doit proposer la case à cocher « Ajouter le visa… ». */
export const offersChiefBoxOption = (type: DocumentType): boolean => {
  const policy = documentPolicies[type].chiefBox;
  return policy === 'optional-off' || policy === 'optional-on';
};
