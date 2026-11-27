# IvoirEdu : API (`edutrack-api`)

> API Fastify 5 + TypeScript de la plateforme **IvoirEdu**, gestion scolaire *offline-first* pour les écoles privées de Côte d'Ivoire. Le code garde le préfixe `edutrack-` ; le produit s'appelle IvoirEdu.
> Vue d'ensemble, rôles et fonctionnalités : [README du dépôt](../README.md) · toute la documentation : [`../docs`](../docs/README.md).

## Ce que porte l'API

Modules métier (`src/modules/`) : `academic` (années, niveaux, classes, matières, évaluations, notes) · `report-cards` · `class-decisions` · `conduct` · `enrollments` · `students` · `teachers` · `parents` · `parent-portal` · `attendance` · `validations` · `schedule` · `rooms` · `finance` · `billing` et `salaries` (paie des professeurs) · `subscriptions` (abonnements parents) · `notifications` · `push` · `documents` · `import-export` · `dashboard` et `dashboard-actions` · `risk` · `permissions` · `school` · `auth` · `admin` (console IvoirEdu).

- **Multi-écoles** : une base PostgreSQL, **un schéma par école** (`school_<nom>`), un schéma `platform_admin` pour le super-administrateur et un schéma `public` pour le registre des écoles, la facturation de la plateforme et le journal financier.
- **Droits** : directeur (tout), personnel (droits accordés un par un), professeur, parent, super-administrateur. Catalogue : [permissions](../docs/technique/permissions.md) ; routes : [api-routes](../docs/technique/api-routes.md).
- **Files et tâches** : BullMQ/Redis pour les SMS, e-mails, PDF, recalculs et tâches planifiées (marquage des absences, relances, maintenance des abonnements, résumé quotidien). Tout SMS passe par une file.
- **Règles de code** (zones interdites, conventions) : [`../archives/AGENTS.md`](../archives/AGENTS.md) ; architecture : [architecture](../docs/technique/architecture.md).

## Démarrer en local

```bash
docker compose up -d postgres redis      # PostgreSQL 16 et Redis 7 (identifiants de développement dans docker-compose.yml)
cp .env.example .env                     # puis générer les clés JWT (commentaires du fichier)
npm install

npm run db:bootstrap                     # base VIDE : socle public + schéma super-admin (+ super-admin si BOOTSTRAP_SUPER_ADMIN_* est posé)
npm run db:seed                          # facultatif : école de développement school_sainte_marie et comptes d'essai
npm run dev                              # http://localhost:3000   · /health · /ready · /docs (Swagger, hors production)
```

Base déjà installée : `npm run db:migrate` (applique les migrations manquantes à toutes les écoles), `npm run db:migrate:status` (état seul). Le web se lance depuis [`../edutrack-web`](../edutrack-web/README.md).

> **Tant que `SMS_MOCK` et `EMAIL_MOCK` valent `true` (valeurs de `.env.example`), aucun message réel n'est envoyé.** En production, ces valeurs sont refusées au démarrage (sauf `ALLOW_MOCK_NOTIFICATIONS=true` sur une recette).

## Configuration

`.env.example` liste les variables utiles en développement. Les quatre **obligatoires** : `DATABASE_URL`, `REDIS_URL`, `JWT_PRIVATE_KEY`, `JWT_PUBLIC_KEY`. Description de toutes les variables, par thème : [installation, tests, déploiement](../docs/technique/installation-tests-deploiement.md) §2 ; rôles de processus (`api`, `worker`, `all`) : [rôles et variables](../docs/technique/deploiement-roles-et-variables.md).

Au démarrage, une ligne `[startup] fonction dégradée : …` signale chaque réglage non vital absent ; `GET /ready` les liste dans `degraded` et indique la version du schéma des écoles.

## Commandes

| Commande | Effet |
|---|---|
| `npm run dev` | Serveur de développement (rechargement automatique) |
| `npm run typecheck` · `npm run lint` | Vérifications obligatoires avant tout commit |
| `npm run test:unit` | Tests unitaires (dont `architecture.test.ts` : pas d'import entre modules, pas de SQL dans un contrôleur, pas de `console.*`, pas d'export inutilisé) |
| `npm run test:integration` | Tests d'intégration : exigent `DATABASE_URL_TEST` (base **jetable**) et Redis |
| `npm run build` · `npm start` | Compilation (copie des polices PDF et des migrations) et démarrage de `dist/` |
| `npm run db:bootstrap` | Installe une base vide (socle `public`, schéma `platform_admin`, super-admin) : [procédure](../docs/technique/deploiement-passation.md) |
| `npm run db:migrate` · `db:migrate:status` | Migrations de toutes les écoles (et du schéma super-admin) |
| `npm run db:move-super-admin` | Déplace un ancien super-admin vers `platform_admin` (une fois, après migration) |
| `npm run demo:reset -- --scenario=en-cours` | Crée une école de démonstration fictive ; `demo:api` lance l'API avec services simulés : [guide de démo](../docs/demo/README.md) |
| `npm run docs:reference` | Régénère [permissions.md](../docs/technique/permissions.md) et [api-routes.md](../docs/technique/api-routes.md) |
| `npm run smoke` | Vérification rapide d'un environnement déployé |

Les commandes `*:prod` s'exécutent dans l'image de production (`node dist/…`). Les scripts de diagnostic (`population:diagnose`, `calendar:diagnose`, `finance:recalculate-caches`…) sont décrits dans [l'exploitation](../docs/technique/exploitation.md).

## Tests et qualité

- Unitaires : `tests/unit` (≈ 1 900 tests, quelques secondes). Intégration : `tests/integration` (≈ 940 tests, quelques minutes, base jetable obligatoire).
- Le harnais d'intégration enregistre les mêmes hooks globaux que le serveur (compression, `ETag`, en-tête de requête) : un défaut lié à l'ordre des hooks y est visible.
- Un test d'intégration **ne doit jamais être dirigé vers la base de travail** ; ne jamais lancer deux suites en même temps.
- Détail : [exécution des tests](../docs/qualite/execution.md), [tests manuels](../docs/qualite/tests-manuels.md).

## Structure

```
src/
  server.ts            point d'entrée (hooks globaux, routes, tâches planifiées, /health, /ready)
  modules/<module>/    *.controller.ts (HTTP) · *.service.ts (règles métier) · *.repository.ts (SQL) · *.types.ts (schémas zod)
  shared/              auth, base de données et migrations, files d'attente, PDF, import Excel, notifications, observabilité
  shared/database/migrations/   migrations SQL numérotées (une par fichier, rejouables, une transaction chacune)
templates/             modèles d'import Excel
tests/                 unit/ · integration/ · support/
scripts/               audit/ (mesures), docs/ (génération), outils d'exploitation
ansible/ · Dockerfile · .gitlab-ci.yml    déploiement (voir docs/technique)
```

Règles à retenir : aucune logique métier dans un contrôleur, aucun import d'exécution entre modules, toute requête sur le schéma de l'école (`req.db`), aucun SMS synchrone (toujours en file), aucun montant ni règle codé en dur.

## Déploiement et exploitation

[Passation du déploiement](../docs/technique/deploiement-passation.md) (migrations, premier serveur, retour arrière) · [exploitation et incidents](../docs/technique/exploitation.md) · [état de préparation à la production](../docs/technique/etat-de-preparation-production.md) · [sécurité](../SECURITY.md).
