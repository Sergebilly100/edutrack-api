-- Sécurité (03/12/2026) : sessions des parents. Jusqu'ici le jeton de rafraîchissement d'un parent n'était enregistré nulle
-- part : la déconnexion ne le coupait pas et il pouvait être rejoué pendant 30 jours. La table `refresh_tokens` est liée
-- à `users` (personnel) : les parents ont donc la leur. Seule l'empreinte sha256 du jeton est stockée.
-- Idempotent (rejouée pour chaque école, nouvelle ou existante). À appliquer AVANT de déployer le code.
CREATE TABLE IF NOT EXISTS "tenant"."parent_refresh_tokens" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "parent_id" uuid NOT NULL REFERENCES "tenant"."parents"("id") ON DELETE CASCADE,
  "token" text NOT NULL,
  "is_active" boolean NOT NULL DEFAULT true,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "last_used_at" timestamp with time zone NOT NULL DEFAULT now(),
  "revoked_at" timestamp with time zone,
  "expires_at" timestamp with time zone,
  "user_agent" text,
  "ip_address" text,
  CONSTRAINT "parent_refresh_tokens_token_unique" UNIQUE ("token")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_parent_refresh_tokens_parent_active"
  ON "tenant"."parent_refresh_tokens" ("parent_id", "is_active");
