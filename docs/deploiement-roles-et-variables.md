# Déploiement : rôles de processus et variables de résilience

> Issu de l'audit de charge et de pannes T8 (`archives/audit-prod/08-load-resilience.md`).

## 1. Séparer l'API et les traitements lourds (recommandé)

La même image se lance dans l'un de ces rôles, selon `PROCESS_ROLE` :

| Valeur | Ce que fait le processus | Usage |
|---|---|---|
| `all` (défaut) | API HTTP **et** workers BullMQ (SMS, bulletins PDF, imports, cache financier, absences…) | Comportement historique, un seul service |
| `api` | API HTTP seule ; les jobs sont mis en file mais pas traités | Service public |
| `worker` | Workers BullMQ (écoute aussi `/health` et `/ready`) | Second service Railway, **non exposé** |

**Pourquoi :** un lot de 800 bulletins occupe le processus 88 s et ajoute ≈ 110 ms à chaque requête de l'API ; un import de 3 000 élèves la bloque ≈ 0,5 s. Avec deux services (`api` + `worker`), l'API n'est plus ralentie par ces calculs.

**Mise en place sur Railway :**
1. Dupliquer le service API en un service `worker` : même image, mêmes variables, `PROCESS_ROLE=worker`, sans domaine public.
2. Sur le service public, `PROCESS_ROLE=api`.
3. Contrôle : `/ready` renvoie `"role": "api"` ou `"worker"`, et `"workers": true` sur le service worker.

Un rôle inconnu arrête le démarrage avec un message explicite.

## 2. Variables

| Variable | Défaut | Rôle |
|---|---|---|
| `DEFAULT_SCHOOL_PHONE` | facultative | Téléphone de repli de l'école dans les SMS d'absence quand le directeur n'a pas de numéro. Absente : la mention « Contact école » est retirée du SMS |
| `JWT_PUBLIC_KEY_PREVIOUS` | facultative | Ancienne clé publique pendant une rotation des clés JWT (voir `passation-deploiement.md`) |
| `SENTRY_RELEASE` / `SENTRY_ENVIRONMENT` | facultatives | Version déployée (tag d'image) et nom de l'environnement dans Sentry |
| `PROCESS_ROLE` | `all` | Voir §1 |
| `NOTIF_WORKER_LIMITER_MAX` / `NOTIF_WORKER_LIMITER_DURATION_MS` | désactivé / 1 000 | Plafond de SMS par fenêtre. **À ne définir que si le fournisseur impose un débit par contrat** : le limiteur BullMQ réduisait le débit réel à ≈ 1,2 SMS/s. Les refus 429 sont déjà retentés |
| `NOTIF_WORKER_CONCURRENCY` | 10 | SMS envoyés en parallèle |
| `REDIS_COMMAND_TIMEOUT_MS` | 500 | Délai maximal d'une commande Redis sur le chemin des requêtes (cache, révocation, verrouillage). Redis indisponible : cache → base, révocation → 503, verrouillage → laissé passer |
| `READY_CHECK_TIMEOUT_MS` | 1 000 | Délai de chaque contrôle de `/ready` (base, Redis) |
| `DASHBOARD_ACTIONS_REFRESH_TTL_MS` | 60 000 | Recalcul des actions du tableau de bord au plus une fois par minute et par école lors des lectures (≈ 116 requêtes SQL par recalcul) |

## 3. Sondes

- `/health` : processus vivant (liveness). Ne contrôle aucune dépendance.
- `/ready` : base et Redis répondent en moins de `READY_CHECK_TIMEOUT_MS`, et, si le processus exécute les workers, tous tournent. Sinon : **503** avec `checks` et `stoppedWorkers`.
