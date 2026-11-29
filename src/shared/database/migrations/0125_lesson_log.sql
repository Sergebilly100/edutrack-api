-- Cahier de textes (nov. 2026) : une entrée par séance tenue (créneau d'EDT + date), rédigée par le
-- professeur, validée et publiée par la direction (paramètre `validation_required`), visible des parents
-- une fois publiée. S'y ajoutent les pièces jointes (R2 privé), les rappels de rédaction, le journal
-- d'audit, les paramètres du module, l'outbox des notifications parents et leurs préférences.
-- Statuts « à rédiger / en retard / à valider / publiée » : CALCULÉS côté serveur (jamais stockés),
-- voir src/shared/lesson-log/lesson-log-status.ts.
-- Idempotent (rejouée pour chaque école, nouvelle ou existante).

CREATE TABLE IF NOT EXISTS "tenant"."lesson_log_settings" (
  "id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
  "late_threshold_hours" integer NOT NULL DEFAULT 48,
  "validation_required" boolean NOT NULL DEFAULT true,
  "auto_reminder_enabled" boolean NOT NULL DEFAULT false,
  "auto_reminder_time" varchar(5) NOT NULL DEFAULT '18:00',
  "auto_reminder_last_run_on" date,
  -- Suivi à partir de cette date : les séances tenues avant la mise en service ne sont pas « en retard ».
  "tracking_start_date" date NOT NULL DEFAULT CURRENT_DATE,
  "timezone" varchar(64) NOT NULL DEFAULT 'Africa/Abidjan',
  "allowed_mime_types" jsonb NOT NULL DEFAULT '["image/jpeg","image/png","image/webp","application/pdf"]'::jsonb,
  "max_file_size_mb" integer NOT NULL DEFAULT 10,
  "max_files_per_entry" integer NOT NULL DEFAULT 5,
  "content_suggestions" jsonb NOT NULL DEFAULT '["Correction des exercices","Cours et exemples","Exercices d''application","Évaluation","Révisions"]'::jsonb,
  "quiet_hours_start" varchar(5) NOT NULL DEFAULT '20:00',
  "quiet_hours_end" varchar(5) NOT NULL DEFAULT '07:00',
  "digest_times" jsonb NOT NULL DEFAULT '["12:30","18:00"]'::jsonb,
  "daily_cap_per_child" integer NOT NULL DEFAULT 6,
  "evaluation_group_minutes" integer NOT NULL DEFAULT 60,
  "updated_by" uuid,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "lesson_log_settings_singleton" CHECK ("id" = 1),
  CONSTRAINT "lesson_log_settings_threshold" CHECK ("late_threshold_hours" BETWEEN 1 AND 720),
  CONSTRAINT "lesson_log_settings_files" CHECK ("max_file_size_mb" BETWEEN 1 AND 25 AND "max_files_per_entry" BETWEEN 0 AND 20),
  CONSTRAINT "lesson_log_settings_cap" CHECK ("daily_cap_per_child" BETWEEN 1 AND 50),
  CONSTRAINT "lesson_log_settings_group" CHECK ("evaluation_group_minutes" BETWEEN 0 AND 1440)
);--> statement-breakpoint
INSERT INTO "tenant"."lesson_log_settings" ("id") VALUES (1) ON CONFLICT ("id") DO NOTHING;--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "tenant"."lesson_log_entries" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "school_year_id" uuid NOT NULL REFERENCES "tenant"."school_years"("id") ON DELETE CASCADE,
  "grading_period_id" uuid REFERENCES "tenant"."grading_periods"("id") ON DELETE SET NULL,
  "class_id" uuid NOT NULL REFERENCES "tenant"."classes"("id") ON DELETE CASCADE,
  "subject_id" uuid REFERENCES "tenant"."subjects"("id") ON DELETE SET NULL,
  "subject_name" varchar(100) NOT NULL,
  "teacher_id" uuid NOT NULL REFERENCES "tenant"."teachers"("id") ON DELETE CASCADE,
  "schedule_id" uuid NOT NULL REFERENCES "tenant"."schedules"("id") ON DELETE CASCADE,
  "session_date" date NOT NULL,
  "start_time" time NOT NULL,
  "end_time" time NOT NULL,
  "content" text NOT NULL DEFAULT '',
  "homework_type" varchar(20),
  "homework_description" text,
  "homework_due_date" date,
  "status" varchar(12) NOT NULL DEFAULT 'draft',
  "group_id" uuid,
  "submitted_at" timestamp with time zone,
  "published_at" timestamp with time zone,
  "validated_by" uuid,
  "validated_at" timestamp with time zone,
  "correction_requested_by" uuid,
  "correction_requested_at" timestamp with time zone,
  "correction_comment" text,
  "modified_after_publication" boolean NOT NULL DEFAULT false,
  "archived_at" timestamp with time zone,
  "archived_by" uuid,
  "deleted_at" timestamp with time zone,
  "deleted_by" uuid,
  "created_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "lesson_log_entries_status" CHECK ("status" IN ('draft', 'submitted', 'published')),
  CONSTRAINT "lesson_log_entries_homework_type" CHECK ("homework_type" IS NULL OR "homework_type" IN ('exercises', 'lesson', 'research', 'presentation')),
  CONSTRAINT "lesson_log_entries_homework" CHECK ("homework_type" IS NOT NULL OR ("homework_description" IS NULL AND "homework_due_date" IS NULL)),
  CONSTRAINT "lesson_log_entries_times" CHECK ("start_time" < "end_time")
);--> statement-breakpoint
-- Une seule entrée vivante par séance (créneau + date).
CREATE UNIQUE INDEX IF NOT EXISTS "lesson_log_entries_session_unique"
  ON "tenant"."lesson_log_entries" ("schedule_id", "session_date")
  WHERE "deleted_at" IS NULL AND "archived_at" IS NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_lesson_log_entries_class_date" ON "tenant"."lesson_log_entries" ("class_id", "session_date");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_lesson_log_entries_teacher_date" ON "tenant"."lesson_log_entries" ("teacher_id", "session_date");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_lesson_log_entries_year_period" ON "tenant"."lesson_log_entries" ("school_year_id", "grading_period_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_lesson_log_entries_group" ON "tenant"."lesson_log_entries" ("group_id") WHERE "group_id" IS NOT NULL;--> statement-breakpoint

-- Pièces jointes : la clé de stockage peut être partagée par plusieurs entrées d'un même groupe
-- (« publier aussi pour »). L'objet R2 n'est jamais supprimé tant qu'une ligne vivante le référence.
CREATE TABLE IF NOT EXISTS "tenant"."lesson_log_attachments" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "entry_id" uuid NOT NULL REFERENCES "tenant"."lesson_log_entries"("id") ON DELETE CASCADE,
  "storage_key" text NOT NULL,
  "file_name" varchar(255) NOT NULL,
  "mime_type" varchar(64) NOT NULL,
  "size_bytes" integer NOT NULL,
  "uploaded_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "deleted_at" timestamp with time zone,
  CONSTRAINT "lesson_log_attachments_size" CHECK ("size_bytes" > 0)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_lesson_log_attachments_entry" ON "tenant"."lesson_log_attachments" ("entry_id") WHERE "deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_lesson_log_attachments_key" ON "tenant"."lesson_log_attachments" ("storage_key");--> statement-breakpoint

-- Rappels de rédaction (direction → professeur, notification in-app uniquement).
CREATE TABLE IF NOT EXISTS "tenant"."lesson_log_reminders" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "schedule_id" uuid NOT NULL REFERENCES "tenant"."schedules"("id") ON DELETE CASCADE,
  "session_date" date NOT NULL,
  "teacher_id" uuid NOT NULL REFERENCES "tenant"."teachers"("id") ON DELETE CASCADE,
  "template" varchar(20) NOT NULL DEFAULT 'courteous',
  "message" text NOT NULL,
  "status" varchar(12) NOT NULL DEFAULT 'sent',
  "is_automatic" boolean NOT NULL DEFAULT false,
  "scheduled_for" timestamp with time zone,
  "sent_at" timestamp with time zone,
  "sent_by" uuid,
  "batch_id" uuid,
  "notification_id" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "lesson_log_reminders_status" CHECK ("status" IN ('scheduled', 'sent', 'cancelled')),
  CONSTRAINT "lesson_log_reminders_template" CHECK ("template" IN ('courteous', 'urgent', 'period_end', 'automatic'))
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_lesson_log_reminders_session" ON "tenant"."lesson_log_reminders" ("schedule_id", "session_date", "created_at" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_lesson_log_reminders_due" ON "tenant"."lesson_log_reminders" ("status", "scheduled_for") WHERE "status" = 'scheduled';--> statement-breakpoint

-- Journal d'audit (jamais modifié) : création, envoi, validation, correction, archivage, suppression…
CREATE TABLE IF NOT EXISTS "tenant"."lesson_log_audit" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "entry_id" uuid NOT NULL,
  "action" varchar(40) NOT NULL,
  "actor_id" uuid NOT NULL,
  "actor_role" varchar(20) NOT NULL,
  "details" jsonb,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_lesson_log_audit_entry" ON "tenant"."lesson_log_audit" ("entry_id", "created_at");--> statement-breakpoint

-- Outbox des notifications parents (évaluations planifiées, notes disponibles, cahier publié).
-- Une ligne par (type, élément, parent, enfant) : `dedup_key` garantit l'idempotence d'une relance.
-- La tâche périodique (toutes les 5 min) regroupe les lignes dues en notifications in-app
-- (notifications_log, type « custom », metadata.kind = 'parent_feed').
CREATE TABLE IF NOT EXISTS "tenant"."parent_notification_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "type" varchar(32) NOT NULL,
  "item_id" uuid NOT NULL,
  "parent_id" uuid NOT NULL REFERENCES "tenant"."parents"("id") ON DELETE CASCADE,
  "student_id" uuid NOT NULL REFERENCES "tenant"."students"("id") ON DELETE CASCADE,
  "dedup_key" varchar(200) NOT NULL,
  "payload" jsonb NOT NULL,
  "send_after" timestamp with time zone NOT NULL,
  "immediate" boolean NOT NULL DEFAULT false,
  "status" varchar(12) NOT NULL DEFAULT 'pending',
  "status_reason" varchar(40),
  "notification_id" uuid,
  "delivered_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "parent_notification_events_type" CHECK ("type" IN ('evaluation.planifiee', 'notes.disponibles', 'cahier.publie')),
  CONSTRAINT "parent_notification_events_status" CHECK ("status" IN ('pending', 'delivered', 'cancelled')),
  CONSTRAINT "parent_notification_events_dedup_unique" UNIQUE ("dedup_key")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_parent_notification_events_due" ON "tenant"."parent_notification_events" ("status", "send_after");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_parent_notification_events_item" ON "tenant"."parent_notification_events" ("type", "item_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_parent_notification_events_notification" ON "tenant"."parent_notification_events" ("notification_id") WHERE "notification_id" IS NOT NULL;--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "tenant"."parent_notification_preferences" (
  "parent_id" uuid PRIMARY KEY REFERENCES "tenant"."parents"("id") ON DELETE CASCADE,
  "evaluations" boolean NOT NULL DEFAULT true,
  "grades" boolean NOT NULL DEFAULT true,
  "lesson_log" boolean NOT NULL DEFAULT true,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
-- Cloche du parent : notifications du fil par destinataire (lecture, plafond quotidien, rétention 30 j).
CREATE INDEX IF NOT EXISTS "idx_notifications_log_parent_feed"
  ON "tenant"."notifications_log" ("recipient_id", "created_at" DESC)
  WHERE "channel" = 'in_app' AND "type" = 'custom';--> statement-breakpoint

-- Droits par défaut des postes existants (Académique › Cahier de textes). Ajout seulement : un poste
-- personnalisé garde ses droits ; le directeur a déjà tous les droits par son rôle. Les postes sont
-- reconnus par leur nom (pas de rôle « censeur » natif) : censeur / directeur des études → consulter,
-- valider, relancer, progression ; éducateur / surveillant → consulter, relancer.
UPDATE "tenant"."admin_positions"
SET "permissions" = (
  SELECT jsonb_agg(DISTINCT elem ORDER BY elem)
  FROM jsonb_array_elements_text("permissions" || '["cahier_textes.consulter","cahier_textes.valider","cahier_textes.relancer","dashboard.progression.consulter"]'::jsonb) AS elem
)
WHERE translate(lower("name"), 'éèêëàâäîïôöûüç', 'eeeeaaaiioouuc') ~ '(censeur|directeur des etudes|direction des etudes|directrice des etudes)';--> statement-breakpoint
UPDATE "tenant"."admin_positions"
SET "permissions" = (
  SELECT jsonb_agg(DISTINCT elem ORDER BY elem)
  FROM jsonb_array_elements_text("permissions" || '["cahier_textes.consulter","cahier_textes.relancer"]'::jsonb) AS elem
)
WHERE translate(lower("name"), 'éèêëàâäîïôöûüç', 'eeeeaaaiioouuc') ~ '(educateur|educatrice|surveillant)';
