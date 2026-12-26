"""Master City List (336 cities), global search, stale filters, and City Details timeline."""

import csv
import io
from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile
import psycopg

from ..audit import log_event
from ..db import get_db
from ..schemas import UpdateCityOverlayRequest
from ..security import get_current_user, require_roles

router = APIRouter(prefix="/api/cities", tags=["cities"])


def _normalize_overlay(val: str | None) -> str:
    raw = (val or "").strip().lower().replace(" ", "")
    if raw in ("yes/done", "yesdone", "done"):
        return "Yes/Done"
    if raw in ("yes/pending", "yespending", "pending"):
        return "Yes/Pending"
    return "No/NA"


@router.get("")
def list_cities(
    search: str | None = None,
    state: str | None = None,
    overlay_status: str | None = Query(default=None, pattern="^(Yes/Done|No/NA|Yes/Pending)$"),
    no_active_task: bool = False,
    stale_days: int | None = Query(default=None, description="Filter cities not modified in last 30/60/90 days"),
    sort_by: str = Query(default="city_id", pattern="^(city_id|city_name|state|overlay_status|latest_modified_date)$"),
    sort_dir: str = Query(default="asc", pattern="^(asc|desc)$"),
    _: dict = Depends(require_roles("admin")),
    conn: psycopg.Connection = Depends(get_db),
):
    where = ["1=1"]
    params: list = []

    if search:
        term = f"%{search.strip()}%"
        where.append("(c.city_id ILIKE %s OR c.city_name ILIKE %s)")
        params.extend([term, term])

    if state:
        where.append("UPPER(c.state) = UPPER(%s)")
        params.append(state.strip())

    if overlay_status:
        where.append("c.overlay_status = %s")
        params.append(overlay_status)

    if no_active_task:
        where.append("NOT EXISTS (SELECT 1 FROM update_tasks t_act WHERE t_act.city_id = c.city_id)")

    if stale_days is not None and stale_days > 0:
        where.append("(c.latest_modified_date IS NULL OR c.latest_modified_date < CURRENT_DATE - (%s * INTERVAL '1 day'))")
        params.append(stale_days)

    sql = f"""
        SELECT
            c.city_id,
            c.city_name,
            c.county,
            c.state,
            c.overlay_status,
            c.overlay_modified_date,
            c.latest_modified_date,
            c.prev_modified_date,
            c.last_sheet_sync_at,
            lt.id AS latest_task_id,
            lt.reporting_month AS latest_reporting_month,
            lt.status AS current_status,
            lt.is_on_hold,
            lt.db_updated,
            du.name AS data_assignee_name,
            qu.name AS qa_assignee_name,
            lt.updated_at AS last_activity_at,
            (SELECT COUNT(*) FROM update_tasks t2 WHERE t2.city_id = c.city_id) AS total_tasks_count
        FROM cities c
        LEFT JOIN LATERAL (
            SELECT * FROM update_tasks t
            WHERE t.city_id = c.city_id
            ORDER BY t.created_at DESC, t.id DESC
            LIMIT 1
        ) lt ON TRUE
        LEFT JOIN users du ON du.id = lt.data_assignee_id
        LEFT JOIN users qu ON qu.id = lt.qa_assignee_id
        WHERE {' AND '.join(where)}
        ORDER BY c.{sort_by} {sort_dir.upper()} NULLS LAST, c.city_id ASC
    """
    rows = conn.execute(sql, params).fetchall()
    return [dict(r) for r in rows]


@router.get("/states")
def list_states(
    _: dict = Depends(get_current_user),
    conn: psycopg.Connection = Depends(get_db),
):
    rows = conn.execute("SELECT DISTINCT UPPER(state) AS state FROM cities ORDER BY state").fetchall()
    return [r["state"] for r in rows]


@router.post("/import-master")
async def import_master_cities(
    file: UploadFile = File(...),
    user: dict = Depends(require_roles("admin")),
    conn: psycopg.Connection = Depends(get_db),
):
    """Import or upsert the 336-city master list from CSV (City ID, City Name, County, State)."""
    raw = (await file.read()).decode("utf-8-sig", errors="replace")
    reader = csv.DictReader(io.StringIO(raw))
    if not reader.fieldnames:
        raise HTTPException(status_code=400, detail="CSV has no header row")

    col_map = {c.strip().lower().replace("_", " "): c for c in reader.fieldnames}
    id_col = col_map.get("city id") or col_map.get("cityid") or col_map.get("id")
    name_col = col_map.get("city name") or col_map.get("city") or col_map.get("name")
    county_col = col_map.get("county")
    state_col = col_map.get("state")
    overlay_col = col_map.get("overlay") or col_map.get("overlay status")

    if not (id_col and name_col and state_col):
        raise HTTPException(status_code=400, detail="CSV must include City ID, City Name, and State columns")

    upserted = 0
    for row in reader:
        city_id = (row.get(id_col) or "").strip()
        city_name = (row.get(name_col) or "").strip()
        county = (row.get(county_col) or "").strip() if county_col else ""
        state = (row.get(state_col) or "").strip().upper()
        overlay_status = _normalize_overlay(row.get(overlay_col)) if overlay_col else None
        if not city_id or not city_name or not state:
            continue

        if overlay_status is not None:
            conn.execute(
                """
                INSERT INTO cities (city_id, city_name, county, state, overlay_status)
                VALUES (%s, %s, %s, %s, %s)
                ON CONFLICT (city_id) DO UPDATE SET
                    city_name = EXCLUDED.city_name,
                    county = EXCLUDED.county,
                    state = EXCLUDED.state,
                    overlay_status = EXCLUDED.overlay_status,
                    updated_at = NOW()
                """,
                (city_id, city_name, county or None, state, overlay_status),
            )
        else:
            conn.execute(
                """
                INSERT INTO cities (city_id, city_name, county, state)
                VALUES (%s, %s, %s, %s)
                ON CONFLICT (city_id) DO UPDATE SET
                    city_name = EXCLUDED.city_name,
                    county = EXCLUDED.county,
                    state = EXCLUDED.state,
                    updated_at = NOW()
                """,
                (city_id, city_name, county or None, state),
            )
        upserted += 1

    log_event(
        conn,
        event_type="master_cities_imported",
        actor_id=user["id"],
        new_value=str(upserted),
        metadata={"filename": file.filename},
    )
    return {"imported_or_updated": upserted}


@router.patch("/{city_id}/overlay")
def update_city_overlay(
    city_id: str,
    payload: UpdateCityOverlayRequest,
    user: dict = Depends(require_roles("admin")),
    conn: psycopg.Connection = Depends(get_db),
):
    """Update the Overlay status and/or Overlay Modified Date for a master city."""
    existing = conn.execute(
        "SELECT city_id, overlay_status, overlay_modified_date FROM cities WHERE city_id = %s",
        (city_id,),
    ).fetchone()
    if not existing:
        raise HTTPException(status_code=404, detail="City not found in master list")

    fields = ["updated_at = NOW()"]
    values: list = []
    if "overlay_status" in payload.model_fields_set and payload.overlay_status is not None:
        fields.append("overlay_status = %s")
        values.append(payload.overlay_status)
    if "overlay_modified_date" in payload.model_fields_set:
        raw_dt = (payload.overlay_modified_date or "").strip()
        if raw_dt:
            from datetime import date as _dt_date
            try:
                _dt_date.fromisoformat(raw_dt)
            except ValueError as exc:
                raise HTTPException(status_code=400, detail="Invalid overlay_modified_date (expected YYYY-MM-DD)") from exc
            fields.append("overlay_modified_date = %s")
            values.append(raw_dt)
        else:
            fields.append("overlay_modified_date = NULL")

    values.append(city_id)
    updated = conn.execute(
        f"""
        UPDATE cities
        SET {', '.join(fields)}
        WHERE city_id = %s
        RETURNING city_id, city_name, county, state, overlay_status, overlay_modified_date
        """,
        values,
    ).fetchone()

    log_event(
        conn,
        city_id=city_id,
        actor_id=user["id"],
        event_type="city_overlay_updated",
        old_value=f"{existing['overlay_status']}|{existing['overlay_modified_date']}",
        new_value=f"{updated['overlay_status']}|{updated['overlay_modified_date']}",
    )
    return dict(updated)


@router.get("/{city_id}")
def get_city_details(
    city_id: str,
    user: dict = Depends(get_current_user),
    conn: psycopg.Connection = Depends(get_db),
):
    city = conn.execute("SELECT * FROM cities WHERE city_id = %s", (city_id,)).fetchone()
    if not city:
        raise HTTPException(status_code=404, detail="City not found in master list")

    role_filter = ""
    params: list = [city_id]
    if user["role"] == "data_team_lead":
        role_filter = " AND (t.data_lead_id = %s OR t.data_assignee_id IN (SELECT id FROM users WHERE lead_id = %s))"
        params.extend([user["id"], user["id"]])
    elif user["role"] == "data_team":
        role_filter = " AND t.data_assignee_id = %s"
        params.append(user["id"])
    elif user["role"] == "qa_team_lead":
        role_filter = " AND (t.qa_lead_id = %s OR t.qa_assignee_id IN (SELECT id FROM users WHERE lead_id = %s))"
        params.extend([user["id"], user["id"]])
    elif user["role"] == "team_lead_qa":
        role_filter = " AND t.qa_assignee_id = %s"
        params.append(user["id"])
    elif user["role"] == "db_team_lead":
        role_filter = " AND (t.db_lead_id = %s OR t.db_assignee_id IN (SELECT id FROM users WHERE lead_id = %s))"
        params.extend([user["id"], user["id"]])
    elif user["role"] == "db_team":
        role_filter = " AND t.status = 'qa_completed' AND t.db_assignee_id = %s"
        params.append(user["id"])

    tasks = conn.execute(
        f"""
        SELECT
            t.*,
            du.name AS data_assignee_name,
            qu.name AS qa_assignee_name,
            dbu.name AS db_updated_by_name,
            mi.source_filename AS csv_filename,
            mi.uploaded_at AS csv_uploaded_at
        FROM update_tasks t
        LEFT JOIN users du ON du.id = t.data_assignee_id
        LEFT JOIN users qu ON qu.id = t.qa_assignee_id
        LEFT JOIN users dbu ON dbu.id = t.db_updated_by
        LEFT JOIN monthly_imports mi ON mi.id = t.import_id
        WHERE t.city_id = %s {role_filter}
        ORDER BY t.created_at DESC, t.id DESC
        """,
        params,
    ).fetchall()

    task_ids = [t["id"] for t in tasks]
    files_by_task: dict[int, list[dict]] = {tid: [] for tid in task_ids}
    reviews_by_task: dict[int, list[dict]] = {tid: [] for tid in task_ids}
    events_by_task: dict[int, list[dict]] = {tid: [] for tid in task_ids}

    if task_ids:
        files = conn.execute(
            """
            SELECT tf.id, tf.task_id, tf.stage_type, tf.version_no, tf.original_folder_name,
                   tf.file_size_bytes, tf.sha256_hash, tf.is_latest, tf.uploaded_by, tf.uploaded_at,
                   u.name AS uploaded_by_name
            FROM task_files tf
            LEFT JOIN users u ON u.id = tf.uploaded_by
            WHERE tf.task_id = ANY(%s)
            ORDER BY tf.uploaded_at DESC
            """,
            (task_ids,),
        ).fetchall()
        for f in files:
            files_by_task[f["task_id"]].append(dict(f))

        reviews = conn.execute(
            """
            SELECT qr.*, u.name AS qa_user_name
            FROM qa_reviews qr
            LEFT JOIN users u ON u.id = qr.qa_user_id
            WHERE qr.task_id = ANY(%s)
            ORDER BY qr.created_at DESC
            """,
            (task_ids,),
        ).fetchall()
        for rv in reviews:
            reviews_by_task[rv["task_id"]].append(dict(rv))

        events = conn.execute(
            """
            SELECT te.*, u.name AS actor_name
            FROM task_events te
            LEFT JOIN users u ON u.id = te.actor_id
            WHERE te.task_id = ANY(%s)
            ORDER BY te.created_at ASC
            """,
            (task_ids,),
        ).fetchall()
        for ev in events:
            events_by_task[ev["task_id"]].append(dict(ev))

    enriched_tasks = []
    for t in tasks:
        td = dict(t)
        td["files"] = files_by_task[t["id"]]
        td["qa_reviews"] = reviews_by_task[t["id"]]
        td["timeline"] = events_by_task[t["id"]]
        enriched_tasks.append(td)

    return {"city": dict(city), "tasks": enriched_tasks}
