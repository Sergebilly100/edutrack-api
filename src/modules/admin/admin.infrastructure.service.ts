import { sql } from 'drizzle-orm';

import type { TenantDb } from '../../shared/database/db.js';

export const ensureAdminPublicInfrastructure = async (publicDb: TenantDb): Promise<void> => {
  await publicDb.execute(sql.raw(`
    ALTER TABLE public.tenants
      ADD COLUMN IF NOT EXISTS student_label varchar(120) DEFAULT 'Élève',
      ADD COLUMN IF NOT EXISTS director_title varchar(120) DEFAULT 'Directeur',
      ADD COLUMN IF NOT EXISTS max_sms_per_month integer DEFAULT 2000,
      ADD COLUMN IF NOT EXISTS can_edit_sms_template boolean DEFAULT false,
      ADD COLUMN IF NOT EXISTS can_export_data boolean DEFAULT true,
      ADD COLUMN IF NOT EXISTS active_school_year varchar(20),
      ADD COLUMN IF NOT EXISTS logo_url text,
      ADD COLUMN IF NOT EXISTS seal_original_key text,
      ADD COLUMN IF NOT EXISTS seal_processed_key text,
      ADD COLUMN IF NOT EXISTS seal_file_name varchar(255),
      ADD COLUMN IF NOT EXISTS seal_mime varchar(50),
      ADD COLUMN IF NOT EXISTS seal_size_bytes integer,
      ADD COLUMN IF NOT EXISTS seal_width integer,
      ADD COLUMN IF NOT EXISTS seal_height integer,
      ADD COLUMN IF NOT EXISTS seal_remove_white boolean DEFAULT false,
      ADD COLUMN IF NOT EXISTS seal_updated_at timestamptz,
      ADD COLUMN IF NOT EXISTS logo_file_name varchar(255),
      ADD COLUMN IF NOT EXISTS logo_mime varchar(50),
      ADD COLUMN IF NOT EXISTS logo_size_bytes integer,
      ADD COLUMN IF NOT EXISTS logo_width integer,
      ADD COLUMN IF NOT EXISTS logo_height integer,
      ADD COLUMN IF NOT EXISTS logo_updated_at timestamptz;
  `));

  await publicDb.execute(sql.raw(`
    CREATE TABLE IF NOT EXISTS public.sms_templates (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      tenant_id uuid REFERENCES public.tenants(id) ON DELETE CASCADE,
      type varchar(50) NOT NULL,
      message_template text NOT NULL,
      variables text[] NOT NULL DEFAULT '{}',
      created_by uuid,
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(tenant_id, type)
    );
  `));

  await publicDb.execute(sql.raw(`
    CREATE TABLE IF NOT EXISTS public.app_settings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      maintenance_mode boolean NOT NULL DEFAULT false,
      maintenance_message text NOT NULL DEFAULT 'Mise à jour en cours',
      updated_at timestamptz NOT NULL DEFAULT now()
    );
  `));

  await publicDb.execute(sql.raw(`
    ALTER TABLE public.app_settings
      ADD COLUMN IF NOT EXISTS sms_provider varchar(50) NOT NULL DEFAULT 'mock',
      ADD COLUMN IF NOT EXISTS sms_api_base_url varchar(255),
      ADD COLUMN IF NOT EXISTS sms_api_key text,
      ADD COLUMN IF NOT EXISTS sms_api_key_last4 varchar(4),
      ADD COLUMN IF NOT EXISTS sms_api_key_updated_at timestamptz,
      ADD COLUMN IF NOT EXISTS sms_sender_id varchar(20) NOT NULL DEFAULT 'IvoirEdu',
      ADD COLUMN IF NOT EXISTS sms_fallback_sender_id varchar(20),
      ADD COLUMN IF NOT EXISTS sms_default_country_code varchar(8) NOT NULL DEFAULT '+225',
      ADD COLUMN IF NOT EXISTS sms_alert_quota_threshold_pct integer NOT NULL DEFAULT 80,
      ADD COLUMN IF NOT EXISTS sms_alert_failure_threshold_count integer NOT NULL DEFAULT 5,
      ADD COLUMN IF NOT EXISTS sms_alert_email varchar(255),
      ADD COLUMN IF NOT EXISTS sms_maintenance_mode boolean NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS sms_maintenance_message text NOT NULL DEFAULT 'Service SMS en maintenance';
  `));

  await publicDb.execute(sql.raw(`
    ALTER TABLE public.app_settings
      DROP CONSTRAINT IF EXISTS app_settings_sms_provider_check;
    UPDATE public.app_settings SET sms_provider = 'smsmode' WHERE sms_provider = 'orange_api';
    ALTER TABLE public.app_settings
      ADD CONSTRAINT app_settings_sms_provider_check
      CHECK (sms_provider IN ('mock', 'infobip', 'africas_talking', 'twilio', 'smsmode', 'custom'));
  `));

  await publicDb.execute(sql.raw(`
    CREATE TABLE IF NOT EXISTS public.sms_admin_audit_log (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      admin_id uuid,
      action varchar(80) NOT NULL,
      details jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `));

  await publicDb.execute(sql.raw(`
    INSERT INTO public.app_settings (maintenance_mode, maintenance_message)
    SELECT false, 'Mise à jour en cours'
    WHERE NOT EXISTS (SELECT 1 FROM public.app_settings);
  `));

  // Plan personnalisé par école (migrations 0123 et 0124), garanti ici comme les autres colonnes
  // de la console : public.plan_catalog (ancien catalogue Essential / Pro / Establishment)
  // n'est plus créé ni lu.
  await publicDb.execute(sql.raw(`
    ALTER TYPE public.billing_cycle ADD VALUE IF NOT EXISTS 'quarterly';
    ALTER TYPE public.billing_cycle ADD VALUE IF NOT EXISTS 'semiannual';
    ALTER TABLE public.subscriptions ADD COLUMN IF NOT EXISTS amount_per_period_fcfa integer;
    ALTER TABLE public.school_sms_features ADD COLUMN IF NOT EXISTS sms_enabled boolean NOT NULL DEFAULT true;
    -- Historique du plan (migration 0124) : même définition, sans la reprise (faite par la migration).
    CREATE TABLE IF NOT EXISTS public.school_plan_history (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
      effective_from date NOT NULL,
      amount_per_period_fcfa integer NOT NULL,
      billing_cycle varchar(20) NOT NULL,
      monthly_equivalent_fcfa integer NOT NULL,
      max_teachers integer NOT NULL,
      max_staff integer NOT NULL,
      sms_mode varchar(20) NOT NULL,
      commission_pct numeric(5, 2) NOT NULL DEFAULT 0,
      actor_id uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT school_plan_history_tenant_day_unique UNIQUE (tenant_id, effective_from),
      CONSTRAINT school_plan_history_amount_check CHECK (amount_per_period_fcfa >= 0 AND monthly_equivalent_fcfa >= 0),
      CONSTRAINT school_plan_history_cycle_check CHECK (billing_cycle IN ('monthly', 'quarterly', 'semiannual', 'annual')),
      CONSTRAINT school_plan_history_sms_mode_check CHECK (sms_mode IN ('disabled', 'free', 'subscription'))
    );
  `));
};
