# IvoirEdu (EduTrack CI)

> **IvoirEdu** - SaaS de gestion scolaire **offline-first** pour les écoles privées de
> Côte d'Ivoire.
> *« Le seul outil qui prouve que les cours ont été donnés. »*
>
> Le nom *EduTrack* étant déjà utilisé par d'autres plateformes, le produit est
> commercialisé sous la marque **IvoirEdu**. Le code et les dépôts conservent encore le
> préfixe `edutrack-` ; les deux noms désignent le même projet.

Version : **1.0.0** stable.

Démo locale : `npm run demo:reset -- --scenario=en-cours` (ou `npm run demo:create -- --name=<nom> --type=seeded`).
Voir le [guide de démo](../docs/demo/README.md) (comptes, lancement, scénarios) et le
[provisionnement technique](../docs/demo/provisionnement-technique.md).

---

## Ce que fait l'application

- **Onboarding par import Excel** : une nouvelle école importe ses élèves, professeurs et
  emploi du temps via des modèles `.xlsx` générés par l'app, avec prévisualisation
  (dry-run) avant validation et historique des imports.
- **Présence professeurs & élèves offline-first** : pointage par scan de QR code de salle,
  fonctionnant sans réseau (PWA) puis synchronisé automatiquement.
- **Validations horaires** : contrôle des heures réelles, géolocalisation, scans de fin
  manquants, sanctions et recalcul de salaire.
- **Facturation & salaires** : fiches de salaire professeur, suivi des paiements et
  génération de **PDF réels** (relevé de présences, historique de paiements, revenus,
  fiche de salaire).
- **Abonnements parents & revenus** : souscriptions SMS/email, commission plateforme.
- **Portail parent** : consultation des présences, absences et emploi du temps des enfants.
- **Accès parent selon l’offre de l’école** : quand les alertes sont activées sans monétisation,
  tous les parents actifs liés à un élève confirmé accèdent au portail et reçoivent les alertes.
  Quand elles sont monétisées, chaque élève exige un abonnement actif et non expiré. Les alertes
  priorisent les deux contacts de la fiche élève, incluent les parents liés éligibles et dédupliquent
  les numéros avant leur mise en file BullMQ. Les accès temporaires sont gérés par l’école.
- **Notifications multi-canal** : SMS (AfricasTalking), e-mail (Brevo), in-app, et
  **notifications push PWA** (prof + parent) via Web Push/VAPID - en complément, jamais
  en remplacement des SMS/email. L'app guide l'utilisateur pour s'installer sur son
  téléphone et activer les notifications.
- **Documents administratifs** : upload de pièces (diplôme, CNI, contrat, photo, relevé)
  sur Cloudflare R2 (repli local en dev).
- **Console super-admin multi-tenant**, rôles & permissions granulaires.

> ℹ️ L'application **ne gère pas encore** les notes ni les bulletins scolaires.

---

## Architecture (2 dépôts)

Le projet est composé de deux applications, chacune avec son propre dépôt git, versionnées
ensemble en `1.0.0` :

| Dossier | Rôle | Stack |
|---|---|---|
| `edutrack-api/` | API backend | Fastify 5, TypeScript strict, Drizzle ORM, BullMQ, PostgreSQL, Redis |
| `edutrack-web/` | Frontend PWA | React 18, Vite 5, vite-plugin-pwa (Workbox), shadcn/ui, TanStack Query v5 |

- **Multi-tenancy** : un schéma PostgreSQL dédié par école, isolation totale des données.
- **Jobs asynchrones** : SMS, e-mails et exports PDF passent par des files **BullMQ** sur
  Redis (jamais synchrones).
- **Offline-first** : la PWA met les pointages en file locale et les synchronise au retour
  du réseau.

---

## Prérequis

- **Node.js 20 LTS**
- **PostgreSQL 16** (ou 17)
- **Redis 7**
- *(optionnel)* **Cloudflare R2** pour le stockage des documents - sinon repli sur le
  disque local en développement.
- *(optionnel)* Comptes **Africa's Talking** / **smsmode** (SMS) et **Brevo** (e-mail) -
  un mode mock est disponible (`SMS_MOCK`, `EMAIL_MOCK`).

Le plus simple en local : lancer Postgres et Redis via le `docker-compose.yml` fourni dans
`edutrack-api/`.

---

# Config BACKEND

## Variables d'environnement

Chaque dépôt fournit un fichier d'exemple à copier :

```bash
cp edutrack-api/.env.example edutrack-api/.env
```

### Backend (`edutrack-api/.env`)

| Variable | Rôle |
|---|---|
| `DATABASE_URL` | Connexion PostgreSQL |
| `DATABASE_URL_TEST` | Base utilisée par les tests d'intégration (repli sur `DATABASE_URL`) |
| `REDIS_URL` | Connexion Redis (BullMQ) |
| `JWT_PRIVATE_KEY` / `JWT_PUBLIC_KEY` | Clés RSA pour signer/vérifier les JWT (RS256) |
| `JWT_EXPIRY` / `JWT_REFRESH_EXPIRY` | Durées de vie des tokens |
| `CORS_ORIGINS` | Origines autorisées (obligatoire en prod) |
| `SALARY_EXPORT_SIGNING_SECRET` | Secret de signature des liens de téléchargement d'export |
| `R2_*` (`R2_ACCOUNT_ID`, `R2_ACCESS_KEY`, `R2_SECRET_KEY`, `R2_BUCKET`, `R2_ENDPOINT`, `R2_PUBLIC_URL`) | Stockage des documents (Cloudflare R2) ; repli local si absent |
| `DOCUMENTS_LOCAL_STORAGE_ROOT` / `BILLING_EXPORT_DIR` | Répertoires de repli local (documents / exports PDF) |
| `QR_SCAN_BASE_URL` / `APP_BASE_URL` / `API_PUBLIC_URL` | URLs publiques (QR codes, liens, Swagger) |
| `TENANT_BASE_DOMAINS` | Domaines racines où les écoles sont servies, séparés par virgule (ex. `ivoiredu.ci,novatrixsys.com`) |
| `TENANT_ENV_PREFIXES` | Préfixes d'environnement à ignorer avant le sous-domaine tenant (défaut : `dev,staging,preprod`) |
| `TENANT_HOST_MAPPINGS` | Mapping explicite host → tenant, séparé par virgule (ex. `dev.ivoiredu.novatrixsys.com:school_sainte_marie`) |
| `AFRICASTALKING_*`, `SMSMODE_*`, `SMS_MOCK` | Fournisseurs SMS. `SMS_MOCK=true` / `EMAIL_MOCK=true` sont **refusés en production** (l'API ne démarre pas) sauf `ALLOW_MOCK_NOTIFICATIONS=true` (recette uniquement) |
| `READY_FAIL_ON_SCHEMA_BEHIND` | `true` : `/ready` répond 503 tant qu'une école a des migrations en retard (défaut : signalé dans `schema` et `degraded`, sans bloquer) |
| `EMAIL_PROVIDER`, `BREVO_API_KEY`, `EMAIL_FROM`, `EMAIL_MOCK` | E-mail |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | Web Push (notifications PWA). Si absentes, le push est désactivé proprement |
| `ENABLE_SWAGGER` | Expose la doc Swagger UI (`/docs`) hors développement |

> La liste complète et commentée est dans `edutrack-api/.env.example`.

---

## Démarrage local

IvoirEdu expose un **site web/PWA** en plus de l'API. En local, le site est servi
par Vite depuis `edutrack-web/` et consomme l'API Fastify depuis `edutrack-api/`.

```bash
# 1) Dépendances d'infrastructure (depuis edutrack-api/)
cd edutrack-api
docker compose up -d postgres redis

# 2) Backend
cp .env.example .env            # puis renseigner JWT_*, secrets, etc.
npm install
npm run db:migrate              # applique les migrations à tous les schémas tenants
npm run db:seed                 # (optionnel) données de démonstration
npm run dev                     # API sur http://localhost:3000

# 3) Frontend (dans un autre terminal, depuis edutrack-web/)
cd ../edutrack-web
cp .env.example .env
npm install
npm run dev                     # web sur http://localhost:5173
```

- Site web / PWA IvoirEdu : <http://localhost:5173>
- API backend : <http://localhost:3000>
- Documentation Swagger UI : <http://localhost:3000/docs> (activée hors prod, ou avec
  `ENABLE_SWAGGER=true`)

### Accès au site local

1. Démarrer l'API sur `http://localhost:3000`.
2. Démarrer le frontend sur `http://localhost:5173`.
3. Ouvrir <http://localhost:5173> dans le navigateur.

Le site détecte `localhost` et peut envoyer `VITE_DEFAULT_TENANT_SCHEMA` au login pour
travailler sur une école de démonstration, par défaut `school_sainte_marie`. Hors
localhost, le tenant est résolu par le domaine/sous-domaine.

### Configuration serveur locale

Backend (`edutrack-api/.env`) :

```env
PORT=3000
DATABASE_URL=postgresql://edutrack:edutrack@localhost:5432/edutrack
REDIS_URL=redis://localhost:6379
APP_BASE_URL=http://localhost:5173
API_PUBLIC_URL=http://localhost:3000
CORS_ORIGINS=http://localhost:5173,http://localhost:4173
QR_SCAN_BASE_URL=http://localhost:5173
AUTH_DEFAULT_TENANT_SCHEMA=school_sainte_marie
```

Connexion (production) :
- l'en-tête `x-tenant-schema` est ignoré au login (l'école vient du sous-domaine ou de `x-tenant-subdomain`), sauf si `ALLOW_TENANT_SCHEMA_HEADER=true` ;
- `TRUST_PROXY` : proxys de confiance par adresse (IP/CIDR séparés par des virgules ; défaut : réseaux privés et loopback). Indispensable derrière un reverse proxy : sans cela `request.ip` est celle du proxy ;
- super-admin : schéma dédié `platform_admin` (`AUTH_ADMIN_SCHEMA` pour le changer) ; au premier déploiement, lancer `node shared/database/move-super-admin.js --apply` dans l'image (`npm run db:move-super-admin` en développement) (voir `../docs/technique/deploiement-passation.md`) ;
- rate-limit : budget par IP + identifiant (`AUTH_LOGIN_RATE_LIMIT_MAX`, 10 par minute) et plafond par IP, commun aux trois routes de connexion (`AUTH_LOGIN_IP_RATE_LIMIT_MAX`, 300 par minute). Les compteurs sont dans Redis, partagés entre instances ; Redis injoignable : pas de limitation (le verrouillage par compte reste actif).
---

## Commandes de build & vérification

### Backend (`edutrack-api/`)

```bash
npm run typecheck && npm run lint && npm run test   # vérification complète
npm run build                                        # compile + copie les polices PDF
```

Les tests d'intégration nécessitent PostgreSQL et Redis accessibles
(`docker compose up -d postgres redis`).

---
