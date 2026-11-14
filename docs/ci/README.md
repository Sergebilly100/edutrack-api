# Tests en CI et vérification après déploiement (proposition)

Audit T12, corrections C8 et C9. **Rien n'est branché** : la CI actuelle (`.gitlab-ci.yml`) n'exécute aujourd'hui aucun test, typecheck ni lint (constat F-T10-01). Ces fichiers sont des modèles à intégrer par la personne qui gère la CI et le déploiement.

| Fichier | Rôle |
|---|---|
| `edutrack-api/docs/ci/tests.gitlab-ci.yml` | Jobs API : typecheck + lint, unitaires (couverture), intégration (PostgreSQL + Redis), smoke après déploiement |
| `edutrack-web/docs/ci/tests.gitlab-ci.yml` | Jobs web : typecheck + lint, unitaires (couverture), build + budget du bundle, parcours critiques Playwright |
| `edutrack-api/scripts/smoke.mjs` (`npm run smoke`) | Vérification rapide d'un environnement déployé |

## 1. Ordre proposé

```
test : typecheck + lint ─▶ unitaires ─▶ intégration ─▶ build + budget ─▶ (e2e critiques)
                                                     │
                     aucune image construite ni déployée si un job est rouge
post-deploy : smoke (lecture seule)
```

- Ajouter les jobs à l'étape `test` existante et faire dépendre `build` de leur succès (`needs:`), afin qu'un code rouge ne produise jamais d'image.
- Activer « Pipelines must succeed » sur les demandes de fusion vers `development`, `staging` et `master`.
- Cache npm par `package-lock.json` ; `npm ci` côté web s'appuie sur `.npmrc` (`legacy-peer-deps`, comme le `Dockerfile`).

## 2. État mesuré (14/11/2026)

| Suite | Résultat | Durée locale |
|---|---|---|
| API typecheck + lint | vert | < 1 min |
| API unitaires | 1 374 / 1 374 | ≈ 30 s |
| API intégration | 636 / 641 (3 rouges en attente d'arbitrage métier Q-T12-4, Q-T12-5) | ≈ 8 min |
| Web typecheck + lint + build | vert | ≈ 1 min |
| Web unitaires | 1 383 / 1 383 | ≈ 1 min |
| E2E critiques (navigateur, vraie API) | 33 / 33 | ≈ 3 min |

Tant que Q-T12-4 et Q-T12-5 ne sont pas tranchées, l'intégration a trois tests rouges connus. Deux options : trancher avant de brancher le job, ou les marquer `skip` avec un lien vers la question (à éviter longtemps).

## 3. Points à valider avant de brancher

1. **Base vierge pour l'intégration.** Le socle `public` (migration `0000`) est « appliqué à part » par le moteur de migrations ; aucune procédure documentée ne crée une base complète à partir de rien. Le modèle applique `0000` avec `psql`, puis laisse le harnais de test créer le schéma d'école. À vérifier sur un premier passage ; à défaut, restaurer un `pg_dump --schema-only --schema=public` d'une base de recette (à régénérer à chaque nouvelle migration `public`).
2. **E2E critiques** : la configuration `playwright.qa.config.ts` démarre l'API depuis `../edutrack-api`. En CI, il faut donc récupérer les deux dépôts dans le même job (sous-module, `git clone` avec un jeton de lecture, ou artefact). Le job est en `manual` en attendant.
3. **Variables** : seules des valeurs jetables figurent dans les modèles. Les comptes de recette du smoke vont dans les variables **protégées et masquées** du projet.

## 4. Couverture : planchers proposés (modules P0)

À fixer avec `coverage.thresholds` dans `vitest.config.ts` une fois la CI branchée, au niveau mesuré moins une marge, pour empêcher un recul :

| Module | Mesuré | Plancher proposé |
|---|---|---|
| `shared/utils/attendance.ts` (statut de présence, scan QR) | 100 % (mutations tuées : 100 %) | 95 % |
| `modules/finance/finance.calculations.ts`, `finance.reports.ts` | mutations tuées : 100 % (C3, C7) | 90 % |
| `shared/middleware/tenant.middleware.ts` (isolation des écoles) | 96 % des branches | 90 % |
| Web `shared/store/offline-processors.ts` (rejeu hors ligne) | 100 % | 95 % |

## 5. Smoke après déploiement (`scripts/smoke.mjs`)

Lecture seule par défaut. Vérifie : `/health`, `/ready` (base, Redis, workers, fonctions en veille), connexion direction et professeur, `/auth/me`, informations de l'école, emploi du temps du jour du professeur. Le pointage n'est tenté que sur demande explicite **et** si `SMOKE_CHECKIN_TENANT` répète le nom de l'école : il est réservé à une école de démonstration.

```bash
SMOKE_API_ORIGIN=https://app.exemple.ci \
SMOKE_TENANT_SUBDOMAIN=demo-recette \
SMOKE_DIRECTOR_ID=... SMOKE_DIRECTOR_PASSWORD=... \
SMOKE_TEACHER_ID=... SMOKE_TEACHER_PASSWORD=... \
npm run smoke
```

Sortie : une ligne `OK` / `ÉCHEC` / `IGNORÉ` par vérification ; code de sortie 0 si tout est vert, 1 sinon, 2 si la configuration manque. Aucun jeton ni mot de passe n'est affiché. Les comptes de recette doivent avoir déjà changé leur mot de passe initial (sinon le script le signale).

Testé le 14/11/2026 contre l'API de la suite navigateur (base jetable) : connexions, emploi du temps et pointage OK, garde-fou d'écriture et panne réseau correctement signalés. `/ready` n'existe que dans le serveur de production (`src/server.ts`), pas dans le serveur de test.
