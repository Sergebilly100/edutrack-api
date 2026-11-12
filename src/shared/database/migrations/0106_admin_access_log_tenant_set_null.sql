-- Audit T7h (F-T7-38) : le journal d'accès super-admin ne doit plus empêcher la
-- suppression d'une école (clé étrangère « ON DELETE no action »). Les lignes
-- du journal sont conservées, leur tenant_id passe à NULL.
-- Idempotent (rejouée pour chaque école) : ne modifie la contrainte qu'une fois.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'admin_access_log_tenant_id_tenants_id_fk'
      AND conrelid = 'public.admin_access_log'::regclass
      AND confdeltype <> 'n'
  ) THEN
    ALTER TABLE "public"."admin_access_log" ALTER COLUMN "tenant_id" DROP NOT NULL;
    ALTER TABLE "public"."admin_access_log" DROP CONSTRAINT "admin_access_log_tenant_id_tenants_id_fk";
    ALTER TABLE "public"."admin_access_log" ADD CONSTRAINT "admin_access_log_tenant_id_tenants_id_fk"
      FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE SET NULL;
  END IF;
END $$;
