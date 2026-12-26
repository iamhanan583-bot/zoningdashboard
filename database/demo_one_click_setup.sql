-- =============================================================================
-- ONE-CLICK SUPABASE DEMO SETUP (Single SQL File)
-- Run this ONE file in Supabase Dashboard -> SQL Editor as postgres/owner role.
--
-- What this single script sets up automatically:
--   1. Required schema columns, CHECK constraints, unique latest-file index
--   2. All 17 demo users in public.users + Lead->Member linking
--   3. All 17 demo users in Supabase Auth (auth.users + auth.identities)
--      with password:  Demo@123  (no manual Dashboard user creation needed)
--   4. Least-privilege RLS policies & PostgreSQL grants (anon blocked)
--   5. Private Storage bucket 'zoning-task-files' (50 MiB) + Storage policies
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- -----------------------------------------------------------------------------
-- 1. Schema columns & constraints (idempotent)
-- -----------------------------------------------------------------------------
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS lead_id INTEGER REFERENCES public.users(id) ON DELETE SET NULL;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS auth_user_id UUID UNIQUE;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;

ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE public.users ADD CONSTRAINT users_role_check
  CHECK (role IN ('admin', 'data_team_lead', 'data_team', 'qa_team_lead', 'team_lead_qa', 'db_team_lead', 'db_team'));

ALTER TABLE public.update_tasks ADD COLUMN IF NOT EXISTS data_lead_id INTEGER REFERENCES public.users(id) ON DELETE SET NULL;
ALTER TABLE public.update_tasks ADD COLUMN IF NOT EXISTS qa_lead_id INTEGER REFERENCES public.users(id) ON DELETE SET NULL;
ALTER TABLE public.update_tasks ADD COLUMN IF NOT EXISTS db_lead_id INTEGER REFERENCES public.users(id) ON DELETE SET NULL;
ALTER TABLE public.update_tasks ADD COLUMN IF NOT EXISTS db_assignee_id INTEGER REFERENCES public.users(id) ON DELETE SET NULL;
ALTER TABLE public.update_tasks ADD COLUMN IF NOT EXISTS handoff_holder VARCHAR(32) NOT NULL DEFAULT 'admin';

ALTER TABLE public.task_files ADD COLUMN IF NOT EXISTS storage_bucket VARCHAR(128) NOT NULL DEFAULT 'zoning-task-files';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_tasks_reporting_month') THEN
    ALTER TABLE public.update_tasks
      ADD CONSTRAINT chk_tasks_reporting_month
      CHECK (reporting_month ~ '^\d{4}-(0[1-9]|1[0-2])$');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_tasks_zones_nonneg') THEN
    ALTER TABLE public.update_tasks
      ADD CONSTRAINT chk_tasks_zones_nonneg
      CHECK (city_zones >= 0 AND applied_zones >= 0 AND zones_covered >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_tasks_accuracy_range') THEN
    ALTER TABLE public.update_tasks
      ADD CONSTRAINT chk_tasks_accuracy_range
      CHECK (
        (data_accuracy_pct IS NULL OR (data_accuracy_pct >= 0 AND data_accuracy_pct <= 100))
        AND (qa_accuracy_pct IS NULL OR (qa_accuracy_pct >= 0 AND qa_accuracy_pct <= 100))
      );
  END IF;
END $$;

-- Ensure at most one latest file per (task_id, stage_type)
WITH ranked AS (
  SELECT id, ROW_NUMBER() OVER (PARTITION BY task_id, stage_type ORDER BY version_no DESC, uploaded_at DESC, id DESC) AS rn
  FROM public.task_files
  WHERE is_latest = TRUE
)
UPDATE public.task_files tf
SET is_latest = FALSE
FROM ranked r
WHERE tf.id = r.id AND r.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS uq_task_files_latest_per_stage
  ON public.task_files (task_id, stage_type)
  WHERE is_latest = TRUE;

-- -----------------------------------------------------------------------------
-- 2. Auto-create/update all 17 Demo Users in Supabase Auth + public.users
--    Password for all demo accounts: Demo@123
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  v_rec RECORD;
  v_auth_id UUID;
  v_hash TEXT := crypt('Demo@123', gen_salt('bf', 10));
BEGIN
  FOR v_rec IN
    SELECT * FROM (VALUES
      -- Admin
      ('System Admin',       'admin@zoning.local',    'admin'),
      -- 3 Team Leads
      ('Data Team Lead',     'datalead@zoning.local', 'data_team_lead'),
      ('QA Team Lead',       'qalead@zoning.local',   'qa_team_lead'),
      ('Database Team Lead', 'dblead@zoning.local',   'db_team_lead'),
      -- 5 Data Team Members
      ('Ahmed Khan',         'akhan@zoning.local',    'data_team'),
      ('Saad Ali',           'sali@zoning.local',     'data_team'),
      ('Muhammad Bilal',     'data3@zoning.local',    'data_team'),
      ('Hassan Raza',        'data4@zoning.local',    'data_team'),
      ('Zainab Tariq',       'data5@zoning.local',    'data_team'),
      -- 5 QA Team Members
      ('Tariq Ahmed',        'tahmed@zoning.local',   'team_lead_qa'),
      ('Nadia Malik',        'qa2@zoning.local',      'team_lead_qa'),
      ('Faisal Iqbal',       'qa3@zoning.local',      'team_lead_qa'),
      ('Usman Farooq',       'qa4@zoning.local',      'team_lead_qa'),
      ('Kamran Mahmood',     'qa5@zoning.local',      'team_lead_qa'),
      -- 3 Database Team Members
      ('Bilal Qureshi',      'dbteam@zoning.local',   'db_team'),
      ('Rehan Siddiqui',     'db2@zoning.local',      'db_team'),
      ('Waqas Sheikh',       'db3@zoning.local',      'db_team')
    ) AS t(full_name, email, role_name)
  LOOP
    SELECT id INTO v_auth_id
    FROM auth.users
    WHERE LOWER(email) = LOWER(v_rec.email)
    LIMIT 1;

    IF v_auth_id IS NULL THEN
      v_auth_id := gen_random_uuid();
      INSERT INTO auth.users (
        instance_id, id, aud, role, email, encrypted_password,
        email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
        created_at, updated_at,
        confirmation_token, recovery_token, email_change_token_new, email_change
      ) VALUES (
        '00000000-0000-0000-0000-000000000000',
        v_auth_id,
        'authenticated',
        'authenticated',
        LOWER(v_rec.email),
        v_hash,
        NOW(),
        '{"provider":"email","providers":["email"]}'::jsonb,
        jsonb_build_object('name', v_rec.full_name, 'role', v_rec.role_name),
        NOW(),
        NOW(),
        '', '', '', ''
      );
    ELSE
      UPDATE auth.users
      SET encrypted_password = v_hash,
          email_confirmed_at = COALESCE(email_confirmed_at, NOW()),
          raw_app_meta_data = '{"provider":"email","providers":["email"]}'::jsonb,
          confirmation_token = COALESCE(confirmation_token, ''),
          recovery_token = COALESCE(recovery_token, ''),
          email_change_token_new = COALESCE(email_change_token_new, ''),
          email_change = COALESCE(email_change, ''),
          updated_at = NOW()
      WHERE id = v_auth_id;
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM auth.identities WHERE user_id = v_auth_id AND provider = 'email'
    ) THEN
      INSERT INTO auth.identities (
        id, user_id, identity_data, provider, provider_id,
        last_sign_in_at, created_at, updated_at
      ) VALUES (
        gen_random_uuid(),
        v_auth_id,
        jsonb_build_object('sub', v_auth_id::text, 'email', LOWER(v_rec.email), 'email_verified', true),
        'email',
        v_auth_id::text,
        NOW(),
        NOW(),
        NOW()
      );
    END IF;

    INSERT INTO public.users (name, email, password_hash, role, is_active, auth_user_id)
    VALUES (v_rec.full_name, LOWER(v_rec.email), v_hash, v_rec.role_name, TRUE, v_auth_id)
    ON CONFLICT (email) DO UPDATE SET
      name = EXCLUDED.name,
      role = EXCLUDED.role,
      password_hash = EXCLUDED.password_hash,
      is_active = TRUE,
      auth_user_id = EXCLUDED.auth_user_id;
  END LOOP;
END $$;

-- Link every Member to their Team Lead
UPDATE public.users SET lead_id = (SELECT id FROM public.users WHERE LOWER(email) = 'datalead@zoning.local' LIMIT 1) WHERE role = 'data_team';
UPDATE public.users SET lead_id = (SELECT id FROM public.users WHERE LOWER(email) = 'qalead@zoning.local' LIMIT 1)   WHERE role = 'team_lead_qa';
UPDATE public.users SET lead_id = (SELECT id FROM public.users WHERE LOWER(email) = 'dblead@zoning.local' LIMIT 1)   WHERE role = 'db_team';

-- Also link any existing custom public.users whose email already exists in auth.users
UPDATE public.users u
SET auth_user_id = au.id
FROM auth.users au
WHERE LOWER(u.email) = LOWER(au.email)
  AND u.auth_user_id IS NULL;

-- -----------------------------------------------------------------------------
-- 3. SECURITY DEFINER helper functions for RLS
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.current_app_user_id()
RETURNS INTEGER LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT id FROM public.users WHERE auth_user_id = auth.uid() AND is_active = TRUE LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.current_app_role()
RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT role FROM public.users WHERE auth_user_id = auth.uid() AND is_active = TRUE LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(public.current_app_role() = 'admin', FALSE);
$$;

CREATE OR REPLACE FUNCTION public.is_member_of_current_lead(member_id INTEGER)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.users m
    WHERE m.id = member_id AND m.lead_id = public.current_app_user_id() AND m.is_active = TRUE
  );
$$;

CREATE OR REPLACE FUNCTION public.can_access_task(p_task_id INTEGER)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.update_tasks t
    WHERE t.id = p_task_id
      AND (
        public.is_admin()
        OR (public.current_app_role() = 'data_team_lead' AND (t.data_lead_id = public.current_app_user_id() OR public.is_member_of_current_lead(t.data_assignee_id)))
        OR (public.current_app_role() = 'data_team'      AND t.data_assignee_id = public.current_app_user_id())
        OR (public.current_app_role() = 'qa_team_lead'   AND (t.qa_lead_id = public.current_app_user_id() OR public.is_member_of_current_lead(t.qa_assignee_id)))
        OR (public.current_app_role() = 'team_lead_qa'   AND t.qa_assignee_id = public.current_app_user_id())
        OR (public.current_app_role() = 'db_team_lead'   AND (t.db_lead_id = public.current_app_user_id() OR public.is_member_of_current_lead(t.db_assignee_id)))
        OR (public.current_app_role() = 'db_team'        AND t.db_assignee_id = public.current_app_user_id())
      )
  );
$$;

CREATE OR REPLACE FUNCTION public.can_access_file_stage(p_task_id INTEGER, p_stage_type TEXT)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.can_access_task(p_task_id) AND (
    public.is_admin()
    OR (public.current_app_role() = 'data_team'      AND p_stage_type = 'original_shp')
    OR (public.current_app_role() = 'data_team_lead' AND p_stage_type IN ('original_shp', 'data_team_submission'))
    OR (public.current_app_role() = 'team_lead_qa'   AND p_stage_type = 'data_team_submission')
    OR (public.current_app_role() = 'qa_team_lead'   AND p_stage_type IN ('data_team_submission', 'qa_approved'))
    OR (public.current_app_role() IN ('db_team', 'db_team_lead') AND p_stage_type = 'qa_approved')
  );
$$;

-- -----------------------------------------------------------------------------
-- 4. Grants & Row Level Security (RLS) on all public tables
-- -----------------------------------------------------------------------------
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon;

GRANT USAGE ON SCHEMA public TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO authenticated;

-- Block password_hash column from authenticated/anon SELECT via REST/PostgREST
REVOKE SELECT ON public.users FROM authenticated;
GRANT SELECT (id, name, email, role, lead_id, is_active, auth_user_id, token_version, created_at)
  ON public.users TO authenticated;

ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.monthly_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.update_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.task_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qa_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.task_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.exceptions_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.google_sheet_sync_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.task_dismissals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.task_errors ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS users_select_policy ON public.users;
CREATE POLICY users_select_policy ON public.users FOR SELECT TO authenticated
  USING (
    public.is_admin()
    OR id = public.current_app_user_id()
    OR lead_id = public.current_app_user_id()
  );

DROP POLICY IF EXISTS users_admin_modify ON public.users;
CREATE POLICY users_admin_modify ON public.users FOR ALL TO authenticated
  USING (public.is_admin()) WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS cities_select_auth ON public.cities;
CREATE POLICY cities_select_auth ON public.cities FOR SELECT TO authenticated
  USING (public.current_app_user_id() IS NOT NULL);

DROP POLICY IF EXISTS cities_admin_write ON public.cities;
CREATE POLICY cities_admin_write ON public.cities FOR ALL TO authenticated
  USING (public.is_admin()) WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS monthly_imports_admin ON public.monthly_imports;
CREATE POLICY monthly_imports_admin ON public.monthly_imports FOR ALL TO authenticated
  USING (public.is_admin()) WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS tasks_select_scoped ON public.update_tasks;
CREATE POLICY tasks_select_scoped ON public.update_tasks FOR SELECT TO authenticated
  USING (public.can_access_task(id));

DROP POLICY IF EXISTS tasks_insert_admin ON public.update_tasks;
CREATE POLICY tasks_insert_admin ON public.update_tasks FOR INSERT TO authenticated
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS tasks_update_scoped ON public.update_tasks;
CREATE POLICY tasks_update_scoped ON public.update_tasks FOR UPDATE TO authenticated
  USING (public.can_access_task(id)) WITH CHECK (public.can_access_task(id));

DROP POLICY IF EXISTS tasks_delete_admin ON public.update_tasks;
CREATE POLICY tasks_delete_admin ON public.update_tasks FOR DELETE TO authenticated
  USING (public.is_admin());

DROP POLICY IF EXISTS task_files_select_scoped ON public.task_files;
CREATE POLICY task_files_select_scoped ON public.task_files FOR SELECT TO authenticated
  USING (
    public.can_access_file_stage(task_id, stage_type)
    OR (uploaded_by = public.current_app_user_id() AND public.can_access_task(task_id))
  );

DROP POLICY IF EXISTS task_files_insert_scoped ON public.task_files;
CREATE POLICY task_files_insert_scoped ON public.task_files FOR INSERT TO authenticated
  WITH CHECK (
    public.is_admin()
    OR (public.current_app_role() = 'data_team' AND stage_type = 'data_team_submission' AND public.can_access_task(task_id))
    OR (public.current_app_role() = 'team_lead_qa' AND stage_type = 'qa_approved' AND public.can_access_task(task_id))
  );

DROP POLICY IF EXISTS task_files_update_scoped ON public.task_files;
CREATE POLICY task_files_update_scoped ON public.task_files FOR UPDATE TO authenticated
  USING (
    public.is_admin()
    OR (public.current_app_role() = 'data_team' AND stage_type = 'data_team_submission' AND public.can_access_task(task_id))
    OR (public.current_app_role() = 'team_lead_qa' AND stage_type = 'qa_approved' AND public.can_access_task(task_id))
  )
  WITH CHECK (public.can_access_task(task_id));

DROP POLICY IF EXISTS qa_reviews_select_scoped ON public.qa_reviews;
CREATE POLICY qa_reviews_select_scoped ON public.qa_reviews FOR SELECT TO authenticated
  USING (public.can_access_task(task_id));

DROP POLICY IF EXISTS qa_reviews_insert_scoped ON public.qa_reviews;
CREATE POLICY qa_reviews_insert_scoped ON public.qa_reviews FOR INSERT TO authenticated
  WITH CHECK (public.is_admin() OR (public.current_app_role() = 'team_lead_qa' AND public.can_access_task(task_id)));

DROP POLICY IF EXISTS task_events_select_scoped ON public.task_events;
CREATE POLICY task_events_select_scoped ON public.task_events FOR SELECT TO authenticated
  USING ((task_id IS NULL AND public.is_admin()) OR (task_id IS NOT NULL AND public.can_access_task(task_id)));

DROP POLICY IF EXISTS task_events_insert_scoped ON public.task_events;
CREATE POLICY task_events_insert_scoped ON public.task_events FOR INSERT TO authenticated
  WITH CHECK (public.current_app_user_id() IS NOT NULL AND ((task_id IS NULL AND public.is_admin()) OR public.can_access_task(task_id)));

DROP POLICY IF EXISTS exceptions_admin ON public.exceptions_log;
CREATE POLICY exceptions_admin ON public.exceptions_log FOR ALL TO authenticated
  USING (public.is_admin()) WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS sheet_runs_admin ON public.google_sheet_sync_runs;
CREATE POLICY sheet_runs_admin ON public.google_sheet_sync_runs FOR ALL TO authenticated
  USING (public.is_admin()) WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS app_settings_admin ON public.app_settings;
CREATE POLICY app_settings_admin ON public.app_settings FOR ALL TO authenticated
  USING (public.is_admin()) WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS dismissals_own ON public.task_dismissals;
CREATE POLICY dismissals_own ON public.task_dismissals FOR ALL TO authenticated
  USING (user_id = public.current_app_user_id()) WITH CHECK (user_id = public.current_app_user_id());

DROP POLICY IF EXISTS task_errors_select_scoped ON public.task_errors;
CREATE POLICY task_errors_select_scoped ON public.task_errors FOR SELECT TO authenticated
  USING (public.can_access_task(task_id));

DROP POLICY IF EXISTS task_errors_write_scoped ON public.task_errors;
CREATE POLICY task_errors_write_scoped ON public.task_errors FOR ALL TO authenticated
  USING (public.can_access_task(task_id)) WITH CHECK (public.can_access_task(task_id));

-- -----------------------------------------------------------------------------
-- 5. Private Supabase Storage bucket 'zoning-task-files' (50 MiB) + policies
-- -----------------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'zoning-task-files',
  'zoning-task-files',
  FALSE,
  52428800, -- 50 MiB
  ARRAY['application/zip', 'application/x-zip-compressed']
)
ON CONFLICT (id) DO UPDATE SET
  public = FALSE,
  file_size_limit = 52428800,
  allowed_mime_types = ARRAY['application/zip', 'application/x-zip-compressed'];

DROP POLICY IF EXISTS storage_zoning_select ON storage.objects;
CREATE POLICY storage_zoning_select ON storage.objects FOR SELECT TO authenticated
  USING (
    bucket_id = 'zoning-task-files'
    AND (storage.foldername(name))[1] ~ '^task-[0-9]+$'
    AND public.can_access_file_stage(
      SUBSTRING((storage.foldername(name))[1] FROM 6)::INTEGER,
      (storage.foldername(name))[2]
    )
  );

DROP POLICY IF EXISTS storage_zoning_insert ON storage.objects;
CREATE POLICY storage_zoning_insert ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'zoning-task-files'
    AND (storage.foldername(name))[1] ~ '^task-[0-9]+$'
    AND (
      public.is_admin()
      OR (
        public.current_app_role() = 'data_team'
        AND (storage.foldername(name))[2] = 'data_team_submission'
        AND public.can_access_task(SUBSTRING((storage.foldername(name))[1] FROM 6)::INTEGER)
      )
      OR (
        public.current_app_role() = 'team_lead_qa'
        AND (storage.foldername(name))[2] = 'qa_approved'
        AND public.can_access_task(SUBSTRING((storage.foldername(name))[1] FROM 6)::INTEGER)
      )
    )
  );

DROP POLICY IF EXISTS storage_zoning_delete_admin ON storage.objects;
CREATE POLICY storage_zoning_delete_admin ON storage.objects FOR DELETE TO authenticated
  USING (
    bucket_id = 'zoning-task-files'
    AND (public.is_admin() OR owner = auth.uid())
  );
