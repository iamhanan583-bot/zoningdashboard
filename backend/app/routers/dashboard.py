"""Dashboard statistics, workload reporting, exceptions queue, and Google Sheets controls."""

import csv
import io
import re
from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import Response
import psycopg

from ..db import get_db
from ..schemas import GoogleSheetSettingsRequest, ResolveExceptionRequest
from ..security import get_current_user, require_roles
from ..services.sheets_service import get_sheet_settings, sync_google_sheet

router = APIRouter(prefix="/api/dashboard", tags=["dashboard"])
_MONTH_RE = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")


def _csv_safe(val):
    if val is None:
        return ""
    s = str(val)
    if s and s[0] in ("=", "+", "-", "@", "\t", "\r"):
        return "'" + s
    return s


def _validate_month(reporting_month: str | None) -> None:
    if reporting_month and not _MONTH_RE.match(reporting_month):
        raise HTTPException(status_code=400, detail="reporting_month must be a valid YYYY-MM value")


@router.get("/stats")
def get_dashboard_stats(
    period: str = Query(default="all_time", pattern="^(current_month|previous_month|all_time|custom)$"),
    reporting_month: str | None = None,
    state: str | None = None,
    db_updated: bool | None = None,
    _: dict = Depends(require_roles("admin")),
    conn: psycopg.Connection = Depends(get_db),
):
    where = ["1=1"]
    params: list = []

    if period == "current_month":
        where.append("t.reporting_month = TO_CHAR(CURRENT_DATE, 'YYYY-MM')")
    elif period == "previous_month":
        where.append("t.reporting_month = TO_CHAR(CURRENT_DATE - INTERVAL '1 month', 'YYYY-MM')")
    elif period == "custom" and reporting_month:
        where.append("t.reporting_month = %s")
        params.append(reporting_month)

    if state:
        where.append("UPPER(c.state) = UPPER(%s)")
        params.append(state.strip())
    if db_updated is not None:
        where.append("t.db_updated = %s")
        params.append(db_updated)

    where_sql = " AND ".join(where)

    master_count = conn.execute("SELECT COUNT(*) AS cnt FROM cities").fetchone()["cnt"]
    kpis = conn.execute(
        f"""
        SELECT
            COUNT(*) AS total_tasks,
            COUNT(DISTINCT t.city_id) AS distinct_cities,
            COUNT(*) FILTER (WHERE t.status <> 'monthly_required') AS shp_received,
            COUNT(*) FILTER (WHERE t.status = 'monthly_required') AS waiting_for_shp,
            COUNT(*) FILTER (WHERE t.status IN ('assigned', 'in_process') AND t.is_on_hold = FALSE) AS in_process,
            COUNT(*) FILTER (WHERE t.status IN ('assigned', 'in_process') AND t.is_on_hold = TRUE) AS at_hold,
            COUNT(*) FILTER (WHERE t.status = 'ready_for_qa') AS in_qa,
            COUNT(*) FILTER (WHERE t.status = 'qa_completed') AS ready_for_db,
            COUNT(*) FILTER (WHERE t.db_updated = TRUE) AS db_updated,
            COUNT(*) FILTER (WHERE t.status = 'monthly_required') AS stage_monthly_required,
            COUNT(*) FILTER (WHERE t.status = 'shp_received') AS stage_shp_received,
            COUNT(*) FILTER (WHERE t.status = 'assigned' AND t.is_on_hold = FALSE) AS stage_assigned,
            COUNT(*) FILTER (WHERE t.status = 'in_process' AND t.is_on_hold = FALSE) AS stage_in_process,
            COUNT(*) FILTER (WHERE t.status IN ('assigned', 'in_process') AND t.is_on_hold = TRUE) AS stage_at_hold,
            COUNT(*) FILTER (WHERE t.status = 'ready_for_qa') AS stage_ready_for_qa,
            COUNT(*) FILTER (WHERE t.status = 'qa_completed' AND t.db_updated = FALSE) AS stage_qa_completed_pending_db,
            COUNT(*) FILTER (WHERE t.status = 'qa_completed' AND t.db_updated = TRUE) AS stage_db_updated
        FROM update_tasks t
        JOIN cities c ON c.city_id = t.city_id
        WHERE {where_sql}
        """,
        params,
    ).fetchone()

    data_workload = conn.execute(
        f"""
        SELECT
            u.id AS user_id,
            u.name,
            COUNT(t.id) AS total_assigned,
            COUNT(t.id) FILTER (WHERE t.status IN ('assigned', 'in_process') AND t.is_on_hold = FALSE) AS in_process,
            COUNT(t.id) FILTER (WHERE t.status IN ('assigned', 'in_process') AND t.is_on_hold = TRUE) AS at_hold,
            COUNT(t.id) FILTER (WHERE t.status = 'ready_for_qa') AS submitted_for_qa,
            COUNT(t.id) FILTER (WHERE t.status = 'qa_completed') AS completed,
            COALESCE(SUM(t.city_zones) FILTER (WHERE t.status = 'qa_completed'), 0) AS sum_city_zones,
            COALESCE(SUM(t.applied_zones) FILTER (WHERE t.status = 'qa_completed'), 0) AS sum_applied_zones,
            COALESCE(SUM(t.city_zones + t.applied_zones) FILTER (WHERE t.status = 'qa_completed'), 0) AS sum_zones_covered,
            ROUND(AVG(t.data_accuracy_pct), 1) AS avg_accuracy_pct,
            COALESCE((
                SELECT COUNT(*) FROM task_errors te
                JOIN update_tasks t2 ON t2.id = te.task_id
                JOIN cities c2 ON c2.city_id = t2.city_id
                WHERE t2.data_assignee_id = u.id
                  AND te.target_role = 'data_team'
                  AND te.is_resolved = FALSE
                  AND ({where_sql.replace('t.', 't2.').replace('c.', 'c2.')})
            ), 0) AS data_mistakes
        FROM users u
        LEFT JOIN (
            SELECT t.* FROM update_tasks t
            JOIN cities c ON c.city_id = t.city_id
            WHERE {where_sql}
        ) t ON t.data_assignee_id = u.id
        WHERE u.role = 'data_team' AND u.is_active = TRUE
        GROUP BY u.id, u.name
        ORDER BY u.name
        """,
        [*params, *params],
    ).fetchall()

    qa_workload = conn.execute(
        f"""
        SELECT
            u.id AS user_id,
            u.name,
            COUNT(t.id) FILTER (WHERE t.status = 'ready_for_qa') AS assigned_for_qa,
            COUNT(t.id) FILTER (WHERE t.status = 'qa_completed') AS qa_completed,
            COALESCE(SUM(t.city_zones) FILTER (WHERE t.status = 'qa_completed'), 0) AS sum_city_zones,
            COALESCE(SUM(t.applied_zones) FILTER (WHERE t.status = 'qa_completed'), 0) AS sum_applied_zones,
            COALESCE(SUM(t.city_zones + t.applied_zones) FILTER (WHERE t.status = 'qa_completed'), 0) AS sum_zones_covered,
            ROUND(AVG(t.qa_accuracy_pct), 1) AS avg_accuracy_pct,
            COALESCE((
                SELECT COUNT(*) FROM qa_reviews qr
                JOIN update_tasks t2 ON t2.id = qr.task_id
                JOIN cities c2 ON c2.city_id = t2.city_id
                WHERE qr.qa_user_id = u.id
                  AND qr.decision = 'returned_for_correction'
                  AND ({where_sql.replace('t.', 't2.').replace('c.', 'c2.')})
            ), 0) AS qa_returned,
            COALESCE((
                SELECT COUNT(*) FROM task_errors te
                JOIN update_tasks t2 ON t2.id = te.task_id
                JOIN cities c2 ON c2.city_id = t2.city_id
                WHERE t2.qa_assignee_id = u.id
                  AND te.target_role = 'team_lead_qa'
                  AND te.is_resolved = FALSE
                  AND ({where_sql.replace('t.', 't2.').replace('c.', 'c2.')})
            ), 0) AS qa_mistakes
        FROM users u
        LEFT JOIN (
            SELECT t.* FROM update_tasks t
            JOIN cities c ON c.city_id = t.city_id
            WHERE {where_sql}
        ) t ON t.qa_assignee_id = u.id
        WHERE u.role = 'team_lead_qa' AND u.is_active = TRUE
        GROUP BY u.id, u.name
        ORDER BY u.name
        """,
        [*params, *params, *params],
    ).fetchall()

    db_workload = conn.execute(
        f"""
        SELECT
            u.id AS user_id,
            u.name,
            COUNT(t.id) FILTER (WHERE t.db_downloaded_by = u.id) AS packages_downloaded,
            COUNT(t.id) FILTER (WHERE t.db_updated = TRUE AND t.db_updated_by = u.id) AS db_confirmed,
            COUNT(t.id) FILTER (WHERE t.db_is_qa_mistake = TRUE AND (t.db_updated_by = u.id OR t.db_downloaded_by = u.id)) AS qa_mistakes_flagged
        FROM users u
        LEFT JOIN (
            SELECT t.* FROM update_tasks t
            JOIN cities c ON c.city_id = t.city_id
            WHERE {where_sql}
        ) t ON (t.db_updated_by = u.id OR t.db_downloaded_by = u.id)
        WHERE u.role = 'db_team' AND u.is_active = TRUE
        GROUP BY u.id, u.name
        ORDER BY u.name
        """,
        params,
    ).fetchall()

    months = conn.execute(
        "SELECT DISTINCT reporting_month FROM update_tasks ORDER BY reporting_month DESC"
    ).fetchall()

    last_sync = conn.execute(
        "SELECT * FROM google_sheet_sync_runs ORDER BY synced_at DESC LIMIT 1"
    ).fetchone()

    unresolved_exceptions = conn.execute(
        "SELECT COUNT(*) AS cnt FROM exceptions_log WHERE resolved = FALSE"
    ).fetchone()["cnt"]

    return {
        "master_cities_count": master_count,
        "kpis": dict(kpis),
        "data_team_workload": [dict(r) for r in data_workload],
        "qa_team_workload": [dict(r) for r in qa_workload],
        "db_team_workload": [dict(r) for r in db_workload],
        "available_months": [m["reporting_month"] for m in months],
        "last_sheet_sync": dict(last_sync) if last_sync else None,
        "unresolved_exceptions": unresolved_exceptions,
    }


@router.get("/exceptions")
def list_exceptions(
    include_resolved: bool = False,
    _: dict = Depends(require_roles("admin")),
    conn: psycopg.Connection = Depends(get_db),
):
    if include_resolved:
        rows = conn.execute("SELECT * FROM exceptions_log ORDER BY created_at DESC LIMIT 200").fetchall()
    else:
        rows = conn.execute(
            "SELECT * FROM exceptions_log WHERE resolved = FALSE ORDER BY created_at DESC LIMIT 200"
        ).fetchall()
    return [dict(r) for r in rows]


@router.post("/exceptions/{exc_id}/resolve")
def resolve_exception(
    exc_id: int,
    payload: ResolveExceptionRequest,
    user: dict = Depends(require_roles("admin")),
    conn: psycopg.Connection = Depends(get_db),
):
    row = conn.execute(
        """
        UPDATE exceptions_log
        SET resolved = TRUE,
            resolved_by = %s,
            resolved_at = NOW(),
            details = details || jsonb_build_object('resolution_note', %s)
        WHERE id = %s
        RETURNING *
        """,
        (user["id"], payload.resolution_note or "", exc_id),
    ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Exception not found")
    return dict(row)


@router.get("/sheets/settings")
def read_sheet_settings(
    _: dict = Depends(require_roles("admin")),
    conn: psycopg.Connection = Depends(get_db),
):
    return get_sheet_settings(conn)


@router.put("/sheets/settings")
def update_sheet_settings(
    payload: GoogleSheetSettingsRequest,
    _: dict = Depends(require_roles("admin")),
    conn: psycopg.Connection = Depends(get_db),
):
    pairs = [
        ("google_sheet_id", payload.google_sheet_id.strip()),
        ("google_sheet_tab", payload.google_sheet_tab.strip() or "Sheet1"),
        ("google_sheet_sync_interval_minutes", str(payload.google_sheet_sync_interval_minutes)),
    ]
    for k, v in pairs:
        conn.execute(
            """
            INSERT INTO app_settings (key, value, updated_at)
            VALUES (%s, %s, NOW())
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
            """,
            (k, v),
        )
    return get_sheet_settings(conn)


@router.post("/sheets/sync-now")
def trigger_sheet_sync(
    user: dict = Depends(require_roles("admin")),
    conn: psycopg.Connection = Depends(get_db),
):
    return sync_google_sheet(conn, synced_by=user["id"])


@router.get("/monthly-progress/download")
def download_monthly_progress_csv(
    period: str = Query(default="all_time", pattern="^(current_month|previous_month|all_time|custom)$"),
    reporting_month: str | None = None,
    state: str | None = None,
    db_updated: bool | None = None,
    _: dict = Depends(require_roles("admin")),
    conn: psycopg.Connection = Depends(get_db),
):
    """Export monthly progress of every Data Team member and Team Lead / QA as CSV (Admin only)."""
    where = ["1=1"]
    params: list = []
    period_label = period

    if period == "current_month":
        where.append("t.reporting_month = TO_CHAR(CURRENT_DATE, 'YYYY-MM')")
        period_label = "current_month"
    elif period == "previous_month":
        where.append("t.reporting_month = TO_CHAR(CURRENT_DATE - INTERVAL '1 month', 'YYYY-MM')")
        period_label = "previous_month"
    elif period == "custom" and reporting_month:
        _validate_month(reporting_month)
        where.append("t.reporting_month = %s")
        params.append(reporting_month)
        period_label = reporting_month

    if state:
        where.append("UPPER(c.state) = UPPER(%s)")
        params.append(state.strip())
        period_label = f"{period_label}_{state.strip().upper()}"
    if db_updated is not None:
        where.append("t.db_updated = %s")
        params.append(db_updated)

    where_sql = " AND ".join(where)

    data_rows = conn.execute(
        f"""
        SELECT
            'Data Team' AS role_label,
            u.name,
            u.email,
            COUNT(t.id) AS total_assigned,
            COUNT(DISTINCT t.city_id) FILTER (WHERE t.status = 'qa_completed') AS unique_cities_done,
            COUNT(t.id) FILTER (WHERE t.status = 'qa_completed') AS tasks_done,
            COALESCE(SUM(t.city_zones) FILTER (WHERE t.status = 'qa_completed'), 0) AS sum_city_zones,
            COALESCE(SUM(t.applied_zones) FILTER (WHERE t.status = 'qa_completed'), 0) AS sum_applied_zones,
            COALESCE(SUM(t.city_zones + t.applied_zones) FILTER (WHERE t.status = 'qa_completed'), 0) AS sum_zones_covered,
            ROUND(AVG(t.data_accuracy_pct), 1) AS avg_accuracy_pct,
            STRING_AGG(DISTINCT NULLIF(t.qa_mistakes_notes, ''), ' | ') AS comments_summary,
            COUNT(t.id) FILTER (WHERE t.status IN ('assigned', 'in_process') AND t.is_on_hold = FALSE) AS in_process,
            COUNT(t.id) FILTER (WHERE t.status IN ('assigned', 'in_process') AND t.is_on_hold = TRUE) AS at_hold,
            COUNT(t.id) FILTER (WHERE t.status = 'ready_for_qa') AS pending_qa,
            COALESCE((
                SELECT COUNT(*) FROM qa_reviews qr
                JOIN update_tasks t2 ON t2.id = qr.task_id
                JOIN cities c2 ON c2.city_id = t2.city_id
                WHERE t2.data_assignee_id = u.id
                  AND qr.decision = 'returned_for_correction'
                  AND ({where_sql.replace('t.', 't2.').replace('c.', 'c2.')})
            ), 0) AS data_mistakes,
            0 AS qa_mistakes
        FROM users u
        LEFT JOIN (
            SELECT t.* FROM update_tasks t
            JOIN cities c ON c.city_id = t.city_id
            WHERE {where_sql}
        ) t ON t.data_assignee_id = u.id
        WHERE u.role = 'data_team' AND u.is_active = TRUE
        GROUP BY u.id, u.name, u.email
        ORDER BY u.name
        """,
        [*params, *params],
    ).fetchall()

    qa_rows = conn.execute(
        f"""
        SELECT
            'Team Lead / QA' AS role_label,
            u.name,
            u.email,
            COUNT(t.id) AS total_assigned,
            COUNT(DISTINCT t.city_id) FILTER (WHERE t.status = 'qa_completed') AS unique_cities_done,
            COUNT(t.id) FILTER (WHERE t.status = 'qa_completed') AS tasks_done,
            COALESCE(SUM(t.city_zones) FILTER (WHERE t.status = 'qa_completed'), 0) AS sum_city_zones,
            COALESCE(SUM(t.applied_zones) FILTER (WHERE t.status = 'qa_completed'), 0) AS sum_applied_zones,
            COALESCE(SUM(t.city_zones + t.applied_zones) FILTER (WHERE t.status = 'qa_completed'), 0) AS sum_zones_covered,
            ROUND(AVG(t.qa_accuracy_pct), 1) AS avg_accuracy_pct,
            STRING_AGG(DISTINCT NULLIF(t.db_notes, ''), ' | ') AS comments_summary,
            0 AS in_process,
            0 AS at_hold,
            COUNT(t.id) FILTER (WHERE t.status = 'ready_for_qa') AS pending_qa,
            0 AS data_mistakes,
            COUNT(t.id) FILTER (WHERE t.db_is_qa_mistake = TRUE) AS qa_mistakes
        FROM users u
        LEFT JOIN (
            SELECT t.* FROM update_tasks t
            JOIN cities c ON c.city_id = t.city_id
            WHERE {where_sql}
        ) t ON t.qa_assignee_id = u.id
        WHERE u.role = 'team_lead_qa' AND u.is_active = TRUE
        GROUP BY u.id, u.name
        ORDER BY u.name
        """,
        params,
    ).fetchall()

    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow([
        "Role",
        "Name",
        "Email",
        "Period / Scope",
        "Total Assigned Tasks",
        "Tasks Done (QA Completed)",
        "Unique Cities Done",
        "Sum of City Zones",
        "Sum of Applied Zones",
        "Total Zones Covered",
        "In Process",
        "At Hold",
        "Pending QA",
        "Mistakes / Comments",
        "Accuracy (%)",
    ])
    for row in [*data_rows, *qa_rows]:
        writer.writerow([
            _csv_safe(row["role_label"]),
            _csv_safe(row["name"]),
            _csv_safe(row["email"]),
            _csv_safe(period_label),
            row["total_assigned"],
            row["tasks_done"],
            row["unique_cities_done"],
            row["sum_city_zones"],
            row["sum_applied_zones"],
            row["sum_zones_covered"],
            row["in_process"],
            row["at_hold"],
            row["pending_qa"],
            _csv_safe(row["comments_summary"] or ""),
            row["avg_accuracy_pct"] if row["avg_accuracy_pct"] is not None else "",
        ])

    safe_label = re.sub(r"[^a-zA-Z0-9_-]", "_", period_label)
    filename = f"monthly_progress_{safe_label}.csv"
    return Response(
        content=output.getvalue(),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )
