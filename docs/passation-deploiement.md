# Passation déploiement : ce qui change et ce qui est conseillé

> Pour la personne qui déploie IvoirEdu. Issu de l'audit de production (T8, T9), novembre 2026.
> Principe : **les versions récentes de l'API se déploient exactement comme avant**. Rien n'oblige à modifier le playbook, l'image ou la configuration. Les améliorations proposées (§4) sont facultatives et classées par risque.

## 1. À vérifier avant le prochain déploiement (5 min)

| Point | Pourquoi |
|---|---|
| Le fichier d'environnement contient `DATABASE_URL`, `REDIS_URL`, `JWT_PRIVATE_KEY`, `JWT_PUBLIC_KEY` | Ce sont **les 4 seules variables bloquantes** : sans elles, l'API refuse de démarrer, avec un message qui les liste |
| Après démarrage, lire `GET /ready` | `status: ready` attendu. Le champ `degraded` liste les fonctions en veille faute de configuration (voir §2). Ce n'est pas une erreur : l'API fonctionne |
| Lire les premières lignes des journaux | Une ligne `[startup] fonction dégradée : …` par réglage manquant, et `[startup] process role` (`all` par défaut) |
| **Version des lots 8 et 10 : migrations 0107 et 0108** | Index redondant supprimé (0107) ; barème porté par l'évaluation (0108, aucune note réécrite). Elles passent avec les autres migrations, avant le démarrage du nouveau conteneur |
| **Version du lot 10 : déplacer le super-admin, UNE fois, après les migrations** | `npx tsx scripts/move-super-admin.ts` (simulation), puis `--apply`. Le compte super-admin quitte l'école `school_sainte_marie` pour le schéma dédié `platform_admin` (même identifiant, même mot de passe). Sans cette étape, la connexion à la console admin échoue. Si `AUTH_ADMIN_SCHEMA` est posé dans l'environnement (ancien réglage), le retirer ou le mettre à `platform_admin` ; l'ancien schéma se donne par `--from=` ou `AUTH_LEGACY_ADMIN_SCHEMA`. Le script est idempotent |

## 2. Variables non bloquantes (nouveau)

Elles ne bloquent plus jamais le démarrage. Absentes, la fonction concernée se met en veille proprement :

| Variable(s) | Si elle manque |
|---|---|
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY`, `R2_SECRET_KEY`, `R2_BUCKET` | Documents des dossiers élèves, logo et cachet indisponibles (réponse 503 explicite). Exports PDF gardés sur le disque du conteneur (perdus au redéploiement) |
| `DEFAULT_SCHOOL_PHONE` | Si le directeur n'a pas de téléphone, le SMS d'absence part sans « Contact école » |
| `CORS_ORIGINS` | Aucune origine externe autorisée. **Normal** si le front est servi sur le même domaine que l'API (proxy nginx `/api/v1/`) |
| `SALARY_EXPORT_SIGNING_SECRET` | Secret des liens de téléchargement dérivé de la clé JWT privée (aussi sûr) |
| `AFRICASTALKING_*`, identifiants SMS | Le fournisseur se règle dans la console super-admin. Sans identifiants valides, les SMS échouent avec un message clair et sont retentés |
| `SMS_MOCK=true` en production | **Aucun SMS réel n'est envoyé.** Signalé au démarrage et dans `/ready` (`degraded: sms`) |

**`TRUST_PROXY` (Fix-Lot 5, à vérifier avant le déploiement).** Fastify 5.12 n'accepte plus la confiance « par nombre de sauts » (`trustProxy: 1`, ancienne valeur du code) : l'API désigne maintenant les proxys de confiance par adresse. Par défaut : boucle locale, réseaux privés (RFC 1918, `fc00::/7`, lien local) et 100.64.0.0/10, ce qui couvre un nginx voisin sur le réseau Docker/VPS. Si le proxy qui parle à l'API a une **autre adresse** (adresse publique d'un répartiteur de charge, hébergeur sans réseau privé), poser `TRUST_PROXY` avec son IP ou son CIDR (liste séparée par des virgules). Sans cela, `request.ip` vaut l'adresse du proxy pour tout le monde : le plafond de connexion par IP et le journal d'audit voient un seul client, et les liens de documents sortent en `http://`. Test à faire en recette : deux connexions depuis deux IP différentes doivent apparaître avec deux IP dans `admin_access_log`. `ALLOW_TENANT_SCHEMA_HEADER` et `AUTH_LOGIN_IP_RATE_LIMIT_MAX` : voir `README.md`.

Variables facultatives utiles : `PROCESS_ROLE`, `SENTRY_RELEASE` (mettre le tag de l'image), `SENTRY_ENVIRONMENT`, `JWT_PUBLIC_KEY_PREVIOUS`. Tableau complet : `docs/deploiement-roles-et-variables.md`.

## 3. Migrations de base de données (nouveau lanceur)

Le lanceur garde une trace de ce qui est appliqué dans chaque école (`schema_migrations`). Il ne rejoue plus tout à chaque passage, et refuse de tourner deux fois en même temps.

**Il tourne désormais depuis l'image de production :**
```bash
# dans le conteneur API (dossier /app) — ou en conteneur ponctuel de la même image
node shared/database/migrate-all-tenants.js --status    # état : écoles à jour / en retard / jamais suivies
node shared/database/migrate-all-tenants.js --dry-run   # ce qui serait appliqué, sans rien écrire
node shared/database/migrate-all-tenants.js             # applique
```
(Hors image, depuis le code : `npm run db:migrate:status`, `npm run db:migrate`.)

- **Quand :** avant de remplacer le conteneur, avec la **nouvelle** image, et seulement si la version contient une migration (`--status` le dit). Les migrations ne font qu'ajouter : l'ancienne API continue de fonctionner pendant ce temps.
- **Premier passage avec ce lanceur :** il rejoue une dernière fois tout l'historique pour créer le suivi. Comptez ≈ 2 s par école (≈ 18 min pour 500 écoles). Les passages suivants ne prennent que quelques secondes.
- **Codes de sortie :** `0` OK ; `1` échec (école et migration nommées, le reste est intact) ; `2` une autre exécution est en cours ; `3` (`--status`) des écoles sont en retard.
- **Interruption :** relancer suffit. Chaque migration est appliquée entièrement ou pas du tout, et seul le manquant est rejoué.
- **Corrigé au passage :** la création d'une école depuis la console super-admin échouait dans l'image de production (dossier des migrations introuvable). Elle fonctionne désormais.

## 4. Améliorations conseillées (facultatives, classées par risque)

| Risque | Changement | Pourquoi | Comment tester / revenir |
|---|---|---|---|
| Faible | Étape « migrer » dans le playbook, avant le remplacement du conteneur (§3) | Aujourd'hui aucune étape ne migre : une école peut rester en retard | Lancer `--status` à la main en dev d'abord. Retour : retirer l'étape |
| Faible | Réactiver le contrôle HTTP de fin de déploiement (bloc commenté dans `deploy.yml`), sur `/ready` plutôt que `/` | Le déploiement se dit réussi même si l'API ne répond pas | `curl …/ready` à la main sur le dev |
| Faible | Mettre `SENTRY_RELEASE` = tag de l'image | Relier une erreur à un déploiement | Sans effet si Sentry n'est pas configuré |
| Moyen | Contrôle Consul HTTP sur `/ready` au lieu de TCP | Retirer du trafic une instance dont la base ou Redis ne répond plus | **Attention** à `DeregisterCriticalServiceAfter: 30m` : une instance en échec 30 min est désenregistrée. Tester en dev |
| Moyen | Second service `PROCESS_ROLE=worker` (même image, non exposé) et `PROCESS_ROLE=api` sur le service public | Les bulletins PDF et imports ralentissent l'API (+110 ms pendant 1 min 30 pour 800 bulletins) | `docs/deploiement-roles-et-variables.md`. Retour : tout remettre en `all` |
| Moyen | Image : Node 22 LTS au lieu de 23 (fin de vie), `npm ci` au lieu de `npm install --legacy-peer-deps` | Builds reproductibles, correctifs de sécurité | Construire et lancer l'image en dev |
| Moyen | `NODE_OPTIONS=--max-old-space-size` ≈ 75 % de la mémoire du conteneur (aujourd'hui 5 120 Mo) | Au-delà de la mémoire réelle, le conteneur est tué au lieu de libérer sa mémoire | Sous charge, l'API reste sous 620 Mo |
| Élevé | Démarrer le nouveau conteneur à côté de l'ancien, puis basculer | Supprime la coupure de quelques secondes à chaque déploiement | Touche aux ports, identifiants Consul et routage : à concevoir avec la connaissance de l'infrastructure |

## 5. Ce que l'application ne peut pas faire seule

- **Sauvegardes PostgreSQL :** aucune n'est configurée dans les dépôts. Il faut une sauvegarde (idéalement avec restauration à un instant donné), un test de restauration chronométré, et des objectifs écrits (proposition : 15 min de données perdues au plus, 1 h de reprise). Une école seule se restaure avec `pg_dump -n <schéma>`.
- **Redis :** activer la persistance AOF (`appendonly yes`, `appendfsync everysec`), sinon un redémarrage peut perdre des SMS en attente. Garder `maxmemory-policy noeviction`.
- **Alertes (Grafana, Alloy déjà en place) :** erreurs 5xx, `/ready` en 503, file d'échec (DLQ) non vide, SMS en attente depuis plus de 10 min, tâche planifiée non exécutée.
- **Rotation des clés JWT** sans déconnecter personne : mettre l'ancienne clé publique dans `JWT_PUBLIC_KEY_PREVIOUS`, installer la nouvelle paire, déployer, puis retirer `JWT_PUBLIC_KEY_PREVIOUS` 30 jours plus tard.
- **Dépôt web :** `node_modules` ne fait plus partie du dépôt git. Un build depuis un clone propre fait donc son propre `npm install`, sans binaires macOS.

## 6. Runbooks

`archives/audit-prod/runbooks/` : SMS non reçus, école inaccessible, migration échouée, Redis plein ou indisponible, base indisponible et retour arrière.
