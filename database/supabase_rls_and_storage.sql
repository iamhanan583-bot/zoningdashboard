-- Supabase Migration: Auth Linking, Constraints, Private Storage Bucket & Row Level Security (RLS)
-- Run this in Supabase Dashboard -> SQL Editor as postgres/owner role.

-- 1. Schema additions for real Auth + real Storage metadata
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

-- 2. Data integrity CHECK constraints (idempotent)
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

-- Enforce at most one latest file per (task_id, stage_type)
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

-- 3. Link existing public.users rows to Supabase Auth users by matching email
UPDATE public.users u
SET auth_user_id = au.id
FROM auth.users au
WHERE LOWER(u.email) = LOWER(au.email)
  AND u.auth_user_id IS NULL;

-- 4. SECURITY DEFINER helper functions for RLS
CREATE OR REPLACE FUNCTION public.current_app_user_id()
RETURNS INTEGER
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT id FROM public.users
  WHERE auth_user_id = auth.uid() AND is_active = TRUE
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.current_app_role()
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT role FROM public.users
  WHERE auth_user_id = auth.uid() AND is_active = TRUE
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(public.current_app_role() = 'admin', FALSE);
$$;

CREATE OR REPLACE FUNCTION public.is_member_of_current_lead(member_id INTEGER)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.users m
    WHERE m.id = member_id
      AND m.lead_id = public.current_app_user_id()
      AND m.is_active = TRUE
  );
$$;

CREATE OR REPLACE FUNCTION public.can_access_task(p_task_id INTEGER)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.update_tasks t
    WHERE t.id = p_task_id
      AND (
        public.is_admin()
        OR (public.current_app_role() = 'data_team_lead' AND (t.data_lead_id = public.current_app_user_id() OR public.is_member_of_current_lead(t.data_assignee_id)))
        OR (public.current_app_role() = 'data_team' AND t.data_assignee_id = public.current_app_user_id())
        OR (public.current_app_role() = 'qa_team_lead' AND (t.qa_lead_id = public.current_app_user_id() OR public.is_member_of_current_lead(t.qa_assignee_id)))
        OR (public.current_app_role() = 'team_lead_qa' AND t.qa_assignee_id = public.current_app_user_id())
        OR (public.current_app_role() = 'db_team_lead' AND (t.db_lead_id = public.current_app_user_id() OR public.is_member_of_current_lead(t.db_assignee_id)))
        OR (public.current_app_role() = 'db_team' AND t.db_assignee_id = public.current_app_user_id())
      )
  );
$$;

CREATE OR REPLACE FUNCTION public.can_access_file_stage(p_task_id INTEGER, p_stage_type TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT public.can_access_task(p_task_id) AND (
    public.is_admin()
    OR (public.current_app_role() = 'data_team' AND p_stage_type = 'original_shp')
    OR (public.current_app_role() = 'data_team_lead' AND p_stage_type IN ('original_shp', 'data_team_submission'))
    OR (public.current_app_role() = 'team_lead_qa' AND p_stage_type = 'data_team_submission')
    OR (public.current_app_role() = 'qa_team_lead' AND p_stage_type IN ('data_team_submission', 'qa_approved'))
    OR (public.current_app_role() IN ('db_team', 'db_team_lead') AND p_stage_type = 'qa_approved')
  );
$$;

-- 5. Enable RLS on all tables and create least-privilege policies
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

-- Revoke anon access completely (all access requires real Supabase Auth JWT)
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;
REVOKE SELECT ON public.users FROM authenticated;
GRANT SELECT (id, name, email, role, lead_id, is_active, auth_user_id, token_version, created_at)
  ON public.users TO authenticated;

-- users policies
DROP POLICY IF EXISTS users_select_policy ON public.users;
CREATE POLICY users_select_policy ON public.users FOR SELECT TO authenticated
  USING (
    public.is_admin()
    OR id = public.current_app_user_id()
    OR lead_id = public.current_app_user_id()
  );

DROP POLICY IF EXISTS users_admin_modify ON public.users;
CREATE POLICY users_admin_modify ON public.users FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- cities policies
DROP POLICY IF EXISTS cities_select_auth ON public.cities;
CREATE POLICY cities_select_auth ON public.cities FOR SELECT TO authenticated
  USING (public.current_app_user_id() IS NOT NULL);

DROP POLICY IF EXISTS cities_admin_write ON public.cities;
CREATE POLICY cities_admin_write ON public.cities FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- monthly_imports policies (Admin only)
DROP POLICY IF EXISTS monthly_imports_admin ON public.monthly_imports;
CREATE POLICY monthly_imports_admin ON public.monthly_imports FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- update_tasks policies
DROP POLICY IF EXISTS tasks_select_scoped ON public.update_tasks;
CREATE POLICY tasks_select_scoped ON public.update_tasks FOR SELECT TO authenticated
  USING (public.can_access_task(id));

DROP POLICY IF EXISTS tasks_insert_admin ON public.update_tasks;
CREATE POLICY tasks_insert_admin ON public.update_tasks FOR INSERT TO authenticated
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS tasks_update_scoped ON public.update_tasks;
CREATE POLICY tasks_update_scoped ON public.update_tasks FOR UPDATE TO authenticated
  USING (public.can_access_task(id))
  WITH CHECK (public.can_access_task(id));

DROP POLICY IF EXISTS tasks_delete_admin ON public.update_tasks;
CREATE POLICY tasks_delete_admin ON public.update_tasks FOR DELETE TO authenticated
  USING (public.is_admin());

-- task_files policies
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

-- qa_reviews policies
DROP POLICY IF EXISTS qa_reviews_select_scoped ON public.qa_reviews;
CREATE POLICY qa_reviews_select_scoped ON public.qa_reviews FOR SELECT TO authenticated
  USING (public.can_access_task(task_id));

DROP POLICY IF EXISTS qa_reviews_insert_scoped ON public.qa_reviews;
CREATE POLICY qa_reviews_insert_scoped ON public.qa_reviews FOR INSERT TO authenticated
  WITH CHECK (public.is_admin() OR (public.current_app_role() = 'team_lead_qa' AND public.can_access_task(task_id)));

-- task_events policies
DROP POLICY IF EXISTS task_events_select_scoped ON public.task_events;
CREATE POLICY task_events_select_scoped ON public.task_events FOR SELECT TO authenticated
  USING (task_id IS NULL AND public.is_admin() OR (task_id IS NOT NULL AND public.can_access_task(task_id)));

DROP POLICY IF EXISTS task_events_insert_scoped ON public.task_events;
CREATE POLICY task_events_insert_scoped ON public.task_events FOR INSERT TO authenticated
  WITH CHECK (public.current_app_user_id() IS NOT NULL AND (task_id IS NULL AND public.is_admin() OR public.can_access_task(task_id)));

-- exceptions_log, google_sheet_sync_runs, app_settings (Admin only)
DROP POLICY IF EXISTS exceptions_admin ON public.exceptions_log;
CREATE POLICY exceptions_admin ON public.exceptions_log FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS sheet_runs_admin ON public.google_sheet_sync_runs;
CREATE POLICY sheet_runs_admin ON public.google_sheet_sync_runs FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS app_settings_admin ON public.app_settings;
CREATE POLICY app_settings_admin ON public.app_settings FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- task_dismissals (own rows only)
DROP POLICY IF EXISTS dismissals_own ON public.task_dismissals;
CREATE POLICY dismissals_own ON public.task_dismissals FOR ALL TO authenticated
  USING (user_id = public.current_app_user_id())
  WITH CHECK (user_id = public.current_app_user_id());

-- task_errors
DROP POLICY IF EXISTS task_errors_select_scoped ON public.task_errors;
CREATE POLICY task_errors_select_scoped ON public.task_errors FOR SELECT TO authenticated
  USING (public.can_access_task(task_id));

DROP POLICY IF EXISTS task_errors_write_scoped ON public.task_errors;
CREATE POLICY task_errors_write_scoped ON public.task_errors FOR ALL TO authenticated
  USING (public.can_access_task(task_id))
  WITH CHECK (public.can_access_task(task_id));

-- 6. Private Supabase Storage bucket for real ZIP files
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'zoning-task-files',
  'zoning-task-files',
  FALSE,
  52428800, -- 50 MiB (adjust to match MAX_UPLOAD_MB / Supabase plan limit)
  ARRAY['application/zip', 'application/x-zip-compressed']
)
ON CONFLICT (id) DO UPDATE SET
  public = FALSE,
  allowed_mime_types = ARRAY['application/zip', 'application/x-zip-compressed'];

-- Storage object path convention: task-<task_id>/<stage_type>/v<version>-<nonce>/<filename>.zip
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
    AND (
      public.is_admin()
      OR owner = auth.uid()
    )
  );
