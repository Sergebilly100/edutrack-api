import { cacheDel, cached } from '../../shared/cache/redis-cache.js';

/**
 * Index de « risque de départ » des écoles (audit F-T4-05).
 *
 * Le risque dépend du dernier pointage de chaque école, qui vit dans le schéma de l'école : le
 * calculer pour toutes les écoles à chaque affichage de la console coûtait ≈ 4 requêtes par
 * école. On calcule donc, au plus une fois par fenêtre, la liste des écoles à risque (requête
 * légère par école), partagée entre instances via Redis ; la console ne calcule ensuite les
 * métriques détaillées que pour la page affichée.
 *
 * Compromis (appliqué par défaut) : le compteur « écoles à risque » du résumé et le filtre
 * `churnRisk` peuvent avoir jusqu'à `ADMIN_TENANT_CHURN_TTL_SECONDS` (5 min) de retard.
 */
const CHURN_INDEX_KEY = 'admin:tenant-churn-index:v1';

const ttlSeconds = (): number => {
  const parsed = Number.parseInt(process.env.ADMIN_TENANT_CHURN_TTL_SECONDS ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 300;
};

/** Identifiants des écoles à risque (dernier pointage absent ou vieux de plus de 7 jours). */
export const getCachedTenantChurnIds = (compute: () => Promise<string[]>): Promise<string[]> =>
  cached(CHURN_INDEX_KEY, ttlSeconds(), compute);

export const invalidateTenantChurnIndex = (): Promise<void> => cacheDel(CHURN_INDEX_KEY);

/** Fenêtre de risque : aucun pointage depuis 7 jours. */
export const CHURN_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
