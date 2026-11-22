/**
 * Commission d'IvoirEdu sur les abonnements parents, en % de l'encaissé.
 *
 * Elle est définie PAR IVOIREDU, école par école (`public.school_sms_features.commission_pct`, modifiable par
 * le super-admin). Cette valeur n'est qu'un point de départ : elle est appliquée à l'activation de la
 * fonctionnalité quand aucun taux n'est fourni. Aucun autre code ne doit inventer de taux de repli.
 */
export const DEFAULT_COMMISSION_PCT_AT_ACTIVATION = 70;
