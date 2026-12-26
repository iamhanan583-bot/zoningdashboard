-- Additive Security Hardening Patch (Safe & Backward-Compatible)
-- Does NOT drop tables, truncate, delete data, or change any password/email/task/history.
-- Run in Supabase Dashboard -> SQL Editor as postgres/owner role.

-- 1. Block password_hash from authenticated/anon SELECT via REST/PostgREST
REVOKE SELECT ON public.users FROM anon;
REVOKE SELECT ON public.users FROM authenticated;
GRANT SELECT (id, name, email, role, lead_id, is_active, auth_user_id, token_version, created_at)
  ON public.users TO authenticated;

-- 2. Confirm required grants on tables and sequences for authenticated (anon stays revoked)
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon;
GRANT USAGE ON SCHEMA public TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.cities,
  public.monthly_imports,
  public.update_tasks,
  public.task_files,
  public.qa_reviews,
  public.task_events,
  public.exceptions_log,
  public.google_sheet_sync_runs,
  public.app_settings,
  public.task_dismissals,
  public.task_errors
  TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.users TO authenticated;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO authenticated;

-- 3. Confirm uploader can read own newly inserted task_files row (RETURNING *)
--    without loosening Storage download policies.
DROP POLICY IF EXISTS task_files_select_scoped ON public.task_files;
CREATE POLICY task_files_select_scoped ON public.task_files FOR SELECT TO authenticated
  USING (
    public.can_access_file_stage(task_id, stage_type)
    OR (uploaded_by = public.current_app_user_id() AND public.can_access_task(task_id))
  );
