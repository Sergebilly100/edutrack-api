/**
 * Audit F-T8-07 : message d'échec d'un export, lisible par l'utilisateur. Une panne de
 * stockage, de réseau ou un délai dépassé n'expose jamais la trace technique (OpenSSL, S3…).
 */
const TRANSIENT_FAILURE = /(EPROTO|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket|SSL|TLS|timeout|timed out|S3|R2|fetch failed|network)/i;
export const describePdfJobFailure = (failedReason: string | null | undefined): string =>
  failedReason && TRANSIENT_FAILURE.test(failedReason)
    ? 'Le document n’a pas pu être enregistré pour le moment. Réessayez dans quelques minutes.'
    : 'La génération du document a échoué. Réessayez ; si le problème persiste, contactez le support IvoirEdu.';
