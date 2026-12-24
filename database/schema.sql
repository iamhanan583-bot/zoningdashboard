-- Zoning Data Workflow Dashboard - PostgreSQL Schema
-- Compatible with PostgreSQL 14+ and pgAdmin 4

CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    name VARCHAR(150) NOT NULL,
    email VARCHAR(255) NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role VARCHAR(32) NOT NULL CHECK (role IN ('admin', 'data_team_lead', 'data_team', 'qa_team_lead', 'team_lead_qa', 'db_team_lead', 'db_team')),
    lead_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    auth_user_id UUID UNIQUE,
    token_version INTEGER NOT NULL DEFAULT 0,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS cities (
    city_id VARCHAR(64) PRIMARY KEY,
    city_name VARCHAR(150) NOT NULL,
    county VARCHAR(150),
    state VARCHAR(10) NOT NULL,
    overlay_status VARCHAR(20) NOT NULL DEFAULT 'No/NA'
        CHECK (overlay_status IN ('Yes/Done', 'No/NA', 'Yes/Pending')),
    overlay_modified_date DATE,
    latest_modified_date DATE,
    prev_modified_date DATE,
    last_sheet_sync_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cities_state_name ON cities (UPPER(state), LOWER(city_name));
CREATE INDEX IF NOT EXISTS idx_cities_modified_date ON cities (latest_modified_date);

CREATE TABLE IF NOT EXISTS monthly_imports (
    id SERIAL PRIMARY KEY,
    reporting_month VARCHAR(7) NOT NULL, -- YYYY-MM
    source_filename VARCHAR(255) NOT NULL,
    uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    total_rows INTEGER NOT NULL DEFAULT 0,
    valid_tasks_created INTEGER NOT NULL DEFAULT 0,
    flagged_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS update_tasks (
    id SERIAL PRIMARY KEY,
    city_id VARCHAR(64) NOT NULL REFERENCES cities(city_id) ON DELETE RESTRICT,
    import_id INTEGER REFERENCES monthly_imports(id) ON DELETE SET NULL,
    reporting_month VARCHAR(7) NOT NULL, -- YYYY-MM
    change_type VARCHAR(32)
        CHECK (change_type IS NULL OR change_type IN ('Geom', 'Zones', 'Geom & Zones')),
    status VARCHAR(32) NOT NULL DEFAULT 'monthly_required'
        CHECK (status IN (
            'monthly_required',  -- RED
            'shp_received',      -- PURPLE
            'assigned',          -- LIGHT BLUE
            'in_process',        -- LIGHT BLUE
            'ready_for_qa',      -- YELLOW
            'qa_completed'       -- GREEN
        )),
    is_on_hold BOOLEAN NOT NULL DEFAULT FALSE, -- ORANGE overlay when assigned/in_process
    hold_reason TEXT,
    hold_started_at TIMESTAMPTZ,
    data_lead_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    data_assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    qa_lead_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    qa_assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    db_lead_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    db_assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    handoff_holder VARCHAR(32) NOT NULL DEFAULT 'admin',
    db_downloaded_at TIMESTAMPTZ,
    db_downloaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    db_updated BOOLEAN NOT NULL DEFAULT FALSE,
    db_updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    db_updated_at TIMESTAMPTZ,
    db_notes TEXT,
    db_is_qa_mistake BOOLEAN NOT NULL DEFAULT FALSE,
    shp_received_at TIMESTAMPTZ,
    assigned_at TIMESTAMPTZ,
    work_started_at TIMESTAMPTZ,
    submitted_for_qa_at TIMESTAMPTZ,
    qa_assigned_at TIMESTAMPTZ,
    qa_completed_at TIMESTAMPTZ,
    city_zones INTEGER NOT NULL DEFAULT 0,
    applied_zones INTEGER NOT NULL DEFAULT 0,
    zones_covered INTEGER NOT NULL DEFAULT 0,
    qa_mistakes_notes TEXT,
    data_accuracy_pct NUMERIC(5,2),
    qa_accuracy_pct NUMERIC(5,2),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_tasks_city_id ON update_tasks (city_id);
CREATE INDEX IF NOT EXISTS idx_tasks_month_status ON update_tasks (reporting_month, status);
CREATE INDEX IF NOT EXISTS idx_tasks_data_assignee ON update_tasks (data_assignee_id);
CREATE INDEX IF NOT EXISTS idx_tasks_qa_assignee ON update_tasks (qa_assignee_id);

CREATE TABLE IF NOT EXISTS task_files (
    id SERIAL PRIMARY KEY,
    task_id INTEGER NOT NULL REFERENCES update_tasks(id) ON DELETE CASCADE,
    stage_type VARCHAR(32) NOT NULL CHECK (stage_type IN ('original_shp', 'data_team_submission', 'qa_approved')),
    version_no INTEGER NOT NULL DEFAULT 1,
    original_folder_name VARCHAR(255) NOT NULL,
    storage_bucket VARCHAR(128) NOT NULL DEFAULT 'zoning-task-files',
    storage_path TEXT NOT NULL,
    file_size_bytes BIGINT NOT NULL DEFAULT 0,
    sha256_hash VARCHAR(64),
    file_manifest JSONB NOT NULL DEFAULT '[]'::jsonb,
    is_latest BOOLEAN NOT NULL DEFAULT TRUE,
    uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_task_files_task_stage ON task_files (task_id, stage_type, is_latest);

CREATE TABLE IF NOT EXISTS qa_reviews (
    id SERIAL PRIMARY KEY,
    task_id INTEGER NOT NULL REFERENCES update_tasks(id) ON DELETE CASCADE,
    task_file_id INTEGER REFERENCES task_files(id) ON DELETE SET NULL,
    qa_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    decision VARCHAR(32) NOT NULL CHECK (decision IN ('approved', 'returned_for_correction')),
    city_zones INTEGER NOT NULL DEFAULT 0,
    applied_zones INTEGER NOT NULL DEFAULT 0,
    zones_covered INTEGER NOT NULL DEFAULT 0,
    comments TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS task_events (
    id SERIAL PRIMARY KEY,
    task_id INTEGER REFERENCES update_tasks(id) ON DELETE CASCADE,
    city_id VARCHAR(64) REFERENCES cities(city_id) ON DELETE CASCADE,
    actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    event_type VARCHAR(64) NOT NULL,
    old_value TEXT,
    new_value TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_task_events_task_id ON task_events (task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_task_events_city_id ON task_events (city_id, created_at DESC);

CREATE TABLE IF NOT EXISTS exceptions_log (
    id SERIAL PRIMARY KEY,
    source_type VARCHAR(32) NOT NULL CHECK (source_type IN ('monthly_csv', 'shp_folder_scan', 'google_sheet_sync')),
    reference_id TEXT,
    raw_identifier TEXT,
    error_reason VARCHAR(128) NOT NULL,
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    resolved BOOLEAN NOT NULL DEFAULT FALSE,
    resolved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    resolved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_exceptions_resolved ON exceptions_log (resolved, source_type);

CREATE TABLE IF NOT EXISTS google_sheet_sync_runs (
    id SERIAL PRIMARY KEY,
    status VARCHAR(32) NOT NULL CHECK (status IN ('success', 'partial_error', 'failed')),
    cities_checked INTEGER NOT NULL DEFAULT 0,
    dates_updated INTEGER NOT NULL DEFAULT 0,
    errors_count INTEGER NOT NULL DEFAULT 0,
    error_message TEXT,
    synced_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS app_settings (
    key VARCHAR(100) PRIMARY KEY,
    value TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS task_dismissals (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    task_id INTEGER NOT NULL REFERENCES update_tasks(id) ON DELETE CASCADE,
    dismissed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, task_id)
);

CREATE TABLE IF NOT EXISTS task_errors (
    id SERIAL PRIMARY KEY,
    task_id INTEGER NOT NULL REFERENCES update_tasks(id) ON DELETE CASCADE,
    city_id VARCHAR(64) NOT NULL REFERENCES cities(city_id) ON DELETE CASCADE,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    target_role VARCHAR(32) NOT NULL CHECK (target_role IN ('data_team', 'team_lead_qa')),
    comment TEXT NOT NULL,
    is_resolved BOOLEAN NOT NULL DEFAULT FALSE,
    resolved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    resolved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_task_errors_task ON task_errors (task_id, is_resolved);

INSERT INTO app_settings (key, value) VALUES
    ('google_sheet_id', ''),
    ('google_sheet_tab', 'Sheet1'),
    ('google_sheet_sync_interval_minutes', '30')
ON CONFLICT (key) DO NOTHING;

ALTER TABLE users ADD COLUMN IF NOT EXISTS lead_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_user_id UUID UNIQUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('admin', 'data_team_lead', 'data_team', 'qa_team_lead', 'team_lead_qa', 'db_team_lead', 'db_team'));

ALTER TABLE update_tasks ADD COLUMN IF NOT EXISTS data_lead_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE update_tasks ADD COLUMN IF NOT EXISTS qa_lead_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE update_tasks ADD COLUMN IF NOT EXISTS db_lead_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE update_tasks ADD COLUMN IF NOT EXISTS db_assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE update_tasks ADD COLUMN IF NOT EXISTS handoff_holder VARCHAR(32) NOT NULL DEFAULT 'admin';
ALTER TABLE task_files ADD COLUMN IF NOT EXISTS storage_bucket VARCHAR(128) NOT NULL DEFAULT 'zoning-task-files';
