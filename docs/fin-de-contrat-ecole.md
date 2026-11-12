# Fin de contrat d'une école : export puis purge

> Procédure d'exploitation (audit production T7h, F-T7-38). La suppression n'est pas
> automatisée en V1 : elle se fait à la main, par un super-admin et un exploitant base de données.

## 1. Arrêt du service

Dans l'administration (fiche de l'école), passer le statut à **Résiliée** (`cancelled`).
L'accès est coupé sur toutes les routes en moins d'une minute (cache du statut invalidé à
l'enregistrement) et les jobs planifiés ignorent l'école.

## 2. Export des données

Route super-admin, réponse en flux (ZIP) :

```
GET /api/v1/admin/schools/:tenantId/export
→ ivoiredu-<sous-domaine>-<AAAA-MM-JJ>.zip
```

- un fichier CSV par table du schéma de l'école, plus `ecole.csv` (fiche de l'école) ;
- format tableur français : séparateur `;`, UTF-8 avec BOM, dates ISO 8601 ;
- un seul instantané cohérent (transaction en lecture seule) ;
- **aucun secret** : colonnes de mots de passe, jetons (QR compris), clés, empreintes.

Les fichiers stockés sur R2 ne sont pas dans l'archive. Ils se récupèrent par préfixe :
`student-documents/<schema>/`, `school-seals/<schema>/`, `logos/<schema>/`.

Remettre l'archive à l'école par un canal sûr, puis noter la date de remise.

## 3. Délai de conservation

Conserver l'école résiliée pendant le délai convenu au contrat avant la purge. Proposition :
3 mois après la remise de l'export.

## 4. Purge (irréversible)

1. Sauvegarde complète de la base, conservée selon la politique de sauvegarde.
2. Vérifier les tables publiques qui référencent l'école :

   ```sql
   SELECT conrelid::regclass AS table_liee, confdeltype AS a_la_suppression
   FROM pg_constraint WHERE confrelid = 'public.tenants'::regclass;
   ```

   Attendu : `c` (cascade) partout, sauf `admin_access_log` en `n` (le journal est
   conservé, `tenant_id` passe à NULL ; migration 0106). Toute autre valeur doit être
   traitée avant d'aller plus loin.
3. Dans une transaction :

   ```sql
   BEGIN;
   DELETE FROM public.tenants WHERE id = '<tenantId>' AND status = 'cancelled';
   -- 1 ligne attendue, sinon ROLLBACK
   DROP SCHEMA "<schema>" CASCADE;
   COMMIT;
   ```
4. Supprimer les objets R2 des trois préfixes ci-dessus.
5. Vider les clés Redis de l'école (`tenant:status:<schema>`, cache du tenant) ou attendre leur expiration (60 s).
