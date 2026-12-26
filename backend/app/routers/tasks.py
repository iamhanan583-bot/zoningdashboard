"""Update task lifecycle endpoints: assignment, work status, submissions, QA, DB confirmation, and file download."""

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse
import psycopg

from ..audit import log_event
from ..config import settings
from ..db import get_db
from ..schemas import (
    AccuracyUpdateRequest,
    AssignDataTeamRequest,
    AssignDBRequest,
    AssignLeadRequest,
    AssignQARequest,
    ChangeTypeUpdateRequest,
    DataWorkStatusRequest,
    DataZonesUpdateRequest,
    DBCommentRequest,
    DBConfirmRequest,
    DBReturnQARequest,
    QAReturnRequest,
    QAZonesUpdateRequest,
    TaskErrorCreateRequest,
)
from ..security import get_current_user, require_roles
from ..services.file_service import match_city_from_state_city, parse_state_city, sanitize_filename, save_task_zip

router = APIRouter(prefix="/api/tasks", tags=["tasks"])


def _log_handoff(
    conn: psycopg.Connection,
    task_id: int,
    city_id: str,
    from_user: dict,
    to_user: dict,
    label: str,
) -> None:
    log_event(
        conn,
        task_id=task_id,
        city_id=city_id,
        actor_id=from_user["id"],
        event_type="handoff",
        old_value=f"{from_user['name']} ({from_user['role']})",
        new_value=f"{to_user['name']} ({to_user['role']})",
        metadata={
            "from_user_id": from_user["id"],
            "from_user_name": from_user["name"],
            "from_role": from_user["role"],
            "to_user_id": to_user["id"],
            "to_user_name": to_user["name"],
            "to_role": to_user["role"],
            "label": label,
        },
    )


@router.get("/assignees")
def list_assignees(
    user: dict = Depends(require_roles("admin", "data_team_lead", "qa_team_lead", "db_team_lead")),
    conn: psycopg.Connection = Depends(get_db),
):
    rows = conn.execute(
        """
        SELECT id, name, email, role, lead_id
        FROM users
        WHERE is_active = TRUE
          AND role IN ('data_team_lead', 'data_team', 'qa_team_lead', 'team_lead_qa', 'db_team_lead', 'db_team')
        ORDER BY name
        """
    ).fetchall()
    role = user["role"]
    all_rows = [
        dict(r) if role == "admin" else {"id": r["id"], "name": r["name"], "role": r["role"], "lead_id": r["lead_id"]}
        for r in rows
    ]
    uid = user["id"]
    return {
        "data_team_lead": [r for r in all_rows if r["role"] == "data_team_lead"],
        "qa_team_lead": [r for r in all_rows if r["role"] == "qa_team_lead"],
        "db_team_lead": [r for r in all_rows if r["role"] == "db_team_lead"],
        "data_team": [r for r in all_rows if r["role"] == "data_team" and (role != "data_team_lead" or r["lead_id"] == uid)],
        "team_lead_qa": [r for r in all_rows if r["role"] == "team_lead_qa" and (role != "qa_team_lead" or r["lead_id"] == uid)],
        "db_team": [r for r in all_rows if r["role"] == "db_team" and (role != "db_team_lead" or r["lead_id"] == uid)],
    }


@router.get("/my-qa-workload")
def my_qa_workload(
    user: dict = Depends(require_roles("admin")),
    conn: psycopg.Connection = Depends(get_db),
):
    row = conn.execute(
        """
        SELECT
            %s::text AS name,
            COUNT(t.id) FILTER (WHERE t.status = 'ready_for_qa') AS assigned_for_qa,
            COUNT(t.id) FILTER (WHERE t.status = 'qa_completed') AS qa_completed,
            (
                SELECT COUNT(*) FROM qa_reviews qr
                WHERE qr.qa_user_id = %s AND qr.decision = 'returned_for_correction'
            ) AS qa_returned
        FROM update_tasks t
        WHERE t.qa_assignee_id = %s
        """,
        (user["name"], user["id"], user["id"]),
    ).fetchone()
    d = dict(row)
    d["total_reviewed"] = int(d["qa_completed"]) + int(d["qa_returned"])
    return [d]


@router.get("")
def list_tasks(
    reporting_month: str | None = None,
    period: str | None = Query(default=None, pattern="^(current_month|previous_month|all_time)$"),
    status: str | None = None,
    is_on_hold: bool | None = None,
    state: str | None = None,
    data_assignee_id: int | None = None,
    qa_assignee_id: int | None = None,
    db_updated: bool | None = None,
    stale_days: int | None = Query(default=None, description="Filter tasks whose city was not modified in last 30/60/90 days"),
    search: str | None = None,
    include_dismissed: bool = False,
    user: dict = Depends(get_current_user),
    conn: psycopg.Connection = Depends(get_db),
):
    where = ["1=1"]
    params: list = []

    if period == "current_month":
        where.append("t.reporting_month = TO_CHAR(CURRENT_DATE, 'YYYY-MM')")
    elif period == "previous_month":
        where.append("t.reporting_month = TO_CHAR(CURRENT_DATE - INTERVAL '1 month', 'YYYY-MM')")
    elif reporting_month:
        where.append("t.reporting_month = %s")
        params.append(reporting_month)

    if status:
        where.append("t.status = %s")
        params.append(status)

    if is_on_hold is not None:
        where.append("t.is_on_hold = %s")
        params.append(is_on_hold)

    if state:
        where.append("UPPER(c.state) = UPPER(%s)")
        params.append(state.strip())

    if data_assignee_id is not None:
        where.append("t.data_assignee_id = %s")
        params.append(data_assignee_id)

    if qa_assignee_id is not None:
        where.append("t.qa_assignee_id = %s")
        params.append(qa_assignee_id)

    if db_updated is not None:
        where.append("t.db_updated = %s")
        params.append(db_updated)

    if stale_days is not None and stale_days > 0:
        where.append("(c.latest_modified_date IS NULL OR c.latest_modified_date < CURRENT_DATE - (%s * INTERVAL '1 day'))")
        params.append(stale_days)

    if search:
        term = f"%{search.strip()}%"
        where.append("(c.city_id ILIKE %s OR c.city_name ILIKE %s)")
        params.extend([term, term])

    # Strict role-scoped visibility for non-admin portals
    if user["role"] == "data_team_lead":
        where.append("(t.data_lead_id = %s OR t.data_assignee_id IN (SELECT id FROM users WHERE lead_id = %s))")
        params.extend([user["id"], user["id"]])
    elif user["role"] == "data_team":
        where.append("t.data_assignee_id = %s")
        params.append(user["id"])
    elif user["role"] == "qa_team_lead":
        where.append("(t.qa_lead_id = %s OR t.qa_assignee_id IN (SELECT id FROM users WHERE lead_id = %s))")
        params.extend([user["id"], user["id"]])
    elif user["role"] == "team_lead_qa":
        where.append("t.qa_assignee_id = %s")
        params.append(user["id"])
    elif user["role"] == "db_team_lead":
        where.append("(t.db_lead_id = %s OR t.db_assignee_id IN (SELECT id FROM users WHERE lead_id = %s))")
        params.extend([user["id"], user["id"]])
    elif user["role"] == "db_team":
        where.append("t.db_assignee_id = %s")
        params.append(user["id"])

    if not include_dismissed:
        where.append("NOT EXISTS (SELECT 1 FROM task_dismissals td WHERE td.task_id = t.id AND td.user_id = %s)")
        params.append(user["id"])

    sql = f"""
        SELECT
            t.*,
            c.city_name,
            c.county,
            c.state,
            c.overlay_status,
            c.overlay_modified_date,
            c.latest_modified_date,
            dl.name AS data_lead_name,
            du.name AS data_assignee_name,
            ql.name AS qa_lead_name,
            qu.name AS qa_assignee_name,
            dbl.name AS db_lead_name,
            dbm.name AS db_assignee_name,
            dbu.name AS db_updated_by_name,
            orig.id AS original_file_id,
            sub.id AS submission_file_id,
            qa.id AS qa_file_id,
            lqr.comments AS latest_qa_comment,
            lqr.decision AS latest_qa_decision,
            EXISTS (SELECT 1 FROM task_dismissals td WHERE td.task_id = t.id AND td.user_id = %s) AS is_dismissed,
            (SELECT COUNT(*) FROM task_errors te WHERE te.task_id = t.id AND te.is_resolved = FALSE) AS open_errors_count,
            (SELECT COUNT(*) FROM task_errors te WHERE te.task_id = t.id) AS total_errors_count
        FROM update_tasks t
        JOIN cities c ON c.city_id = t.city_id
        LEFT JOIN users dl ON dl.id = t.data_lead_id
        LEFT JOIN users du ON du.id = t.data_assignee_id
        LEFT JOIN users ql ON ql.id = t.qa_lead_id
        LEFT JOIN users qu ON qu.id = t.qa_assignee_id
        LEFT JOIN users dbl ON dbl.id = t.db_lead_id
        LEFT JOIN users dbm ON dbm.id = t.db_assignee_id
        LEFT JOIN users dbu ON dbu.id = t.db_updated_by
        LEFT JOIN LATERAL (
            SELECT id FROM task_files WHERE task_id = t.id AND stage_type = 'original_shp' AND is_latest = TRUE LIMIT 1
        ) orig ON TRUE
        LEFT JOIN LATERAL (
            SELECT id FROM task_files WHERE task_id = t.id AND stage_type = 'data_team_submission' AND is_latest = TRUE LIMIT 1
        ) sub ON TRUE
        LEFT JOIN LATERAL (
            SELECT id FROM task_files WHERE task_id = t.id AND stage_type = 'qa_approved' AND is_latest = TRUE LIMIT 1
        ) qa ON TRUE
        LEFT JOIN LATERAL (
            SELECT comments, decision FROM qa_reviews WHERE task_id = t.id ORDER BY created_at DESC LIMIT 1
        ) lqr ON TRUE
        WHERE {' AND '.join(where)}
        ORDER BY t.updated_at DESC, t.id DESC
    """
    rows = conn.execute(sql, [user["id"], *params]).fetchall()
    return [dict(r) for r in rows]


@router.get("/{task_id}/history")
def get_task_history(
    task_id: int,
    user: dict = Depends(get_current_user),
    conn: psycopg.Connection = Depends(get_db),
):
    task = conn.execute("SELECT * FROM update_tasks WHERE id = %s", (task_id,)).fetchone()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    role = user["role"]
    uid = user["id"]
    allowed = role == "admin" or (
        (role == "data_team_lead" and task["data_lead_id"] == uid)
        or (role == "data_team" and task["data_assignee_id"] == uid)
        or (role == "qa_team_lead" and task["qa_lead_id"] == uid)
        or (role == "team_lead_qa" and task["qa_assignee_id"] == uid)
        or (role == "db_team_lead" and task["db_lead_id"] == uid)
        or (role == "db_team" and task["db_assignee_id"] == uid)
    )
    if not allowed:
        raise HTTPException(status_code=403, detail="Access denied: task not in your scope")
    rows = conn.execute(
        """
        SELECT te.*, u.name AS actor_name, u.role AS actor_role
        FROM task_events te
        LEFT JOIN users u ON u.id = te.actor_id
        WHERE te.task_id = %s
        ORDER BY te.created_at ASC, te.id ASC
        """,
        (task_id,),
    ).fetchall()
    return [dict(r) for r in rows]


@router.post("/{task_id}/assign-data-lead")
def assign_data_lead(
    task_id: int,
    payload: AssignLeadRequest,
    user: dict = Depends(require_roles("admin")),
    conn: psycopg.Connection = Depends(get_db),
):
    task = conn.execute("SELECT * FROM update_tasks WHERE id = %s", (task_id,)).fetchone()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    if task["db_updated"]:
        raise HTTPException(status_code=400, detail="Completed (DB Updated) tasks cannot be reassigned")
    lead = conn.execute(
        "SELECT id, name, role FROM users WHERE id = %s AND is_active = TRUE",
        (payload.lead_id,),
    ).fetchone()
    if not lead or lead["role"] != "data_team_lead":
        raise HTTPException(status_code=400, detail="Invalid active Data Team Lead")

    new_status = "assigned" if task["status"] in ("monthly_required", "shp_received") else task["status"]
    updated = conn.execute(
        """
        UPDATE update_tasks
        SET data_lead_id = %s,
            handoff_holder = 'data_team_lead',
            status = %s,
            assigned_at = COALESCE(assigned_at, NOW()),
            updated_at = NOW()
        WHERE id = %s
        RETURNING *
        """,
        (lead["id"], new_status, task_id),
    ).fetchone()
    _log_handoff(conn, task_id, task["city_id"], user, dict(lead), "Admin to Data Lead")
    return dict(updated)


@router.post("/{task_id}/assign-data")
def assign_data_team(
    task_id: int,
    payload: AssignDataTeamRequest,
    user: dict = Depends(require_roles("data_team_lead")),
    conn: psycopg.Connection = Depends(get_db),
):
    task = conn.execute("SELECT * FROM update_tasks WHERE id = %s", (task_id,)).fetchone()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    if task["data_lead_id"] != user["id"]:
        raise HTTPException(status_code=403, detail="Task is not assigned to your Data Team Lead queue")
    assignee = conn.execute(
        "SELECT id, name, role, lead_id FROM users WHERE id = %s AND is_active = TRUE",
        (payload.data_assignee_id,),
    ).fetchone()
    if not assignee or assignee["role"] != "data_team":
        raise HTTPException(status_code=400, detail="Invalid active Data Team member")
    if assignee["lead_id"] != user["id"]:
        raise HTTPException(status_code=403, detail="You can only assign tasks to Members of your own team")

    # Block assigning a new task if the member has unresolved errors on an existing task
    blocking = conn.execute(
        """
        SELECT t.id AS task_id, c.city_name, c.state
        FROM task_errors te
        JOIN update_tasks t ON t.id = te.task_id
        JOIN cities c ON c.city_id = t.city_id
        WHERE t.data_assignee_id = %s
          AND te.target_role = 'data_team'
          AND te.is_resolved = FALSE
          AND t.id <> %s
        ORDER BY te.created_at ASC
        LIMIT 1
        """,
        (assignee["id"], task_id),
    ).fetchone()
    if blocking:
        raise HTTPException(
            status_code=400,
            detail=f"Cannot assign new task: {assignee['name']} has an unresolved error on Task #{blocking['task_id']} ({blocking['city_name']}, {blocking['state']}). Resolve and complete it first.",
        )

    new_status = "assigned" if task["status"] in ("monthly_required", "shp_received") else task["status"]
    updated = conn.execute(
        """
        UPDATE update_tasks
        SET data_assignee_id = %s,
            handoff_holder = 'data_team',
            status = %s,
            assigned_at = COALESCE(assigned_at, NOW()),
            updated_at = NOW()
        WHERE id = %s
        RETURNING *
        """,
        (assignee["id"], new_status, task_id),
    ).fetchone()

    _log_handoff(conn, task_id, task["city_id"], user, dict(assignee), "Data Lead to Data Member")
    log_event(
        conn,
        task_id=task_id,
        city_id=task["city_id"],
        actor_id=user["id"],
        event_type="data_team_assigned",
        old_value=str(task["data_assignee_id"]),
        new_value=assignee["name"],
        metadata={"assignee_id": assignee["id"], "status": new_status},
    )
    return dict(updated)


@router.patch("/{task_id}/change-type")
def update_task_change_type(
    task_id: int,
    payload: ChangeTypeUpdateRequest,
    user: dict = Depends(require_roles("admin")),
    conn: psycopg.Connection = Depends(get_db),
):
    """Set or update whether a monthly task involves Geom, Zones, or Geom & Zones change."""
    task = conn.execute("SELECT * FROM update_tasks WHERE id = %s", (task_id,)).fetchone()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    updated = conn.execute(
        "UPDATE update_tasks SET change_type = %s, updated_at = NOW() WHERE id = %s RETURNING *",
        (payload.change_type, task_id),
    ).fetchone()
    log_event(
        conn,
        task_id=task_id,
        city_id=task["city_id"],
        actor_id=user["id"],
        event_type="change_type_updated",
        old_value=task.get("change_type"),
        new_value=payload.change_type,
    )
    return dict(updated)


@router.post("/{task_id}/work-status")
def update_data_work_status(
    task_id: int,
    payload: DataWorkStatusRequest,
    user: dict = Depends(require_roles("admin", "data_team")),
    conn: psycopg.Connection = Depends(get_db),
):
    task = conn.execute("SELECT * FROM update_tasks WHERE id = %s", (task_id,)).fetchone()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    if user["role"] == "team_lead_qa" and task["qa_assignee_id"] != user["id"]:
        raise HTTPException(status_code=403, detail="Task is not assigned to you for QA")
    if user["role"] == "data_team" and task["data_assignee_id"] != user["id"]:
        raise HTTPException(status_code=403, detail="Task is not assigned to you")
    if task["status"] not in ("assigned", "in_process"):
        raise HTTPException(status_code=400, detail="Only Assigned or In Process tasks can be submitted for QA")

    if payload.action == "start_process":
        updated = conn.execute(
            """
            UPDATE update_tasks
            SET status = 'in_process',
                is_on_hold = FALSE,
                work_started_at = COALESCE(work_started_at, NOW()),
                updated_at = NOW()
            WHERE id = %s
            RETURNING *
            """,
            (task_id,),
        ).fetchone()
        log_event(
            conn,
            task_id=task_id,
            city_id=task["city_id"],
            actor_id=user["id"],
            event_type="work_started",
            old_value=task["status"],
            new_value="in_process",
        )
        return dict(updated)

    if payload.action == "hold":
        if task["status"] not in ("assigned", "in_process"):
            raise HTTPException(status_code=400, detail="Only Assigned or In Process tasks can be placed On Hold")
        updated = conn.execute(
            """
            UPDATE update_tasks
            SET is_on_hold = TRUE,
                hold_reason = %s,
                hold_started_at = NOW(),
                updated_at = NOW()
            WHERE id = %s
            RETURNING *
            """,
            (payload.hold_reason, task_id),
        ).fetchone()
        log_event(
            conn,
            task_id=task_id,
            city_id=task["city_id"],
            actor_id=user["id"],
            event_type="task_placed_on_hold",
            new_value="at_hold",
            metadata={"reason": payload.hold_reason},
        )
        return dict(updated)

    # resume
    updated = conn.execute(
        """
        UPDATE update_tasks
        SET is_on_hold = FALSE,
            updated_at = NOW()
        WHERE id = %s
        RETURNING *
        """,
        (task_id,),
    ).fetchone()
    log_event(
        conn,
        task_id=task_id,
        city_id=task["city_id"],
        actor_id=user["id"],
        event_type="task_resumed_from_hold",
        old_value="at_hold",
        new_value=updated["status"],
    )
    return dict(updated)


@router.patch("/{task_id}/data-zones")
def update_data_zones(
    task_id: int,
    payload: DataZonesUpdateRequest,
    user: dict = Depends(require_roles("admin")),
    conn: psycopg.Connection = Depends(get_db),
):
    """Admin-only legacy endpoint; zones entry is handled by QA Team via /qa-zones."""
    task = conn.execute("SELECT * FROM update_tasks WHERE id = %s", (task_id,)).fetchone()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    total_covered = payload.city_zones + payload.applied_zones
    updated = conn.execute(
        """
        UPDATE update_tasks
        SET city_zones = %s,
            applied_zones = %s,
            zones_covered = %s,
            updated_at = NOW()
        WHERE id = %s
        RETURNING *
        """,
        (payload.city_zones, payload.applied_zones, total_covered, task_id),
    ).fetchone()
    return dict(updated)


@router.patch("/{task_id}/qa-zones")
def update_qa_zones(
    task_id: int,
    payload: QAZonesUpdateRequest,
    user: dict = Depends(require_roles("admin", "team_lead_qa")),
    conn: psycopg.Connection = Depends(get_db),
):
    """QA Team enters City Zones, Applied Zones, and Total Coverage of Zones."""
    task = conn.execute("SELECT * FROM update_tasks WHERE id = %s", (task_id,)).fetchone()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    if user["role"] == "team_lead_qa" and task["qa_assignee_id"] != user["id"]:
        raise HTTPException(status_code=403, detail="Task is not assigned to you for QA")

    total_covered = payload.zones_covered if payload.zones_covered is not None else (payload.city_zones + payload.applied_zones)
    updated = conn.execute(
        """
        UPDATE update_tasks
        SET city_zones = %s,
            applied_zones = %s,
            zones_covered = %s,
            updated_at = NOW()
        WHERE id = %s
        RETURNING *
        """,
        (payload.city_zones, payload.applied_zones, total_covered, task_id),
    ).fetchone()

    log_event(
        conn,
        task_id=task_id,
        city_id=task["city_id"],
        actor_id=user["id"],
        event_type="qa_zones_updated",
        metadata={
            "city_zones": payload.city_zones,
            "applied_zones": payload.applied_zones,
            "zones_covered": total_covered,
        },
    )
    return dict(updated)


@router.post("/{task_id}/submit-updated")
async def submit_updated_folder(
    task_id: int,
    file: UploadFile = File(...),
    city_zones: int | None = Form(default=None),
    applied_zones: int | None = Form(default=None),
    user: dict = Depends(require_roles("admin", "data_team")),
    conn: psycopg.Connection = Depends(get_db),
):
    task = conn.execute("SELECT * FROM update_tasks WHERE id = %s", (task_id,)).fetchone()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    if user["role"] == "data_team" and task["data_assignee_id"] != user["id"]:
        raise HTTPException(status_code=403, detail="Task is not assigned to you")
    if task["status"] not in ("assigned", "in_process"):
        raise HTTPException(status_code=400, detail="Only Assigned or In Process tasks can be submitted for QA")

    folder_name = (file.filename or f"task_{task_id}").rsplit(".", 1)[0]
    zip_bytes = await file.read()
    try:
        saved = save_task_zip(
            conn,
            task_id=task_id,
            city_id=task["city_id"],
            stage_type="data_team_submission",
            original_folder_name=folder_name,
            zip_bytes=zip_bytes,
            uploaded_by=user["id"],
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    cz = max(0, city_zones) if city_zones is not None else task["city_zones"]
    az = max(0, applied_zones) if applied_zones is not None else task["applied_zones"]
    zc = cz + az

    updated = conn.execute(
        """
        UPDATE update_tasks
        SET handoff_holder = 'data_team_lead',
            is_on_hold = FALSE,
            submitted_for_qa_at = NOW(),
            city_zones = %s,
            applied_zones = %s,
            zones_covered = %s,
            updated_at = NOW()
        WHERE id = %s
        RETURNING *
        """,
        (cz, az, zc, task_id),
    ).fetchone()

    lead_row = None
    if task["data_lead_id"]:
        lead_row = conn.execute("SELECT id, name, role FROM users WHERE id = %s", (task["data_lead_id"],)).fetchone()
    if not lead_row:
        lead_row = conn.execute("SELECT id, name, role FROM users WHERE role = 'data_team_lead' AND is_active = TRUE LIMIT 1").fetchone()
    if lead_row:
        _log_handoff(conn, task_id, task["city_id"], user, dict(lead_row), "Data Member to Data Lead")

    log_event(
        conn,
        task_id=task_id,
        city_id=task["city_id"],
        actor_id=user["id"],
        event_type="updated_folder_submitted",
        old_value=task["status"],
        new_value="data_team_lead",
        metadata={"file_id": saved["id"], "version": saved["version_no"], "folder": folder_name, "zones_covered": zc},
    )
    return {"task": dict(updated), "file": saved}


@router.post("/{task_id}/data-lead-send-admin")
def data_lead_send_to_admin(
    task_id: int,
    user: dict = Depends(require_roles("data_team_lead")),
    conn: psycopg.Connection = Depends(get_db),
):
    task = conn.execute("SELECT * FROM update_tasks WHERE id = %s", (task_id,)).fetchone()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    if task["data_lead_id"] != user["id"]:
        raise HTTPException(status_code=403, detail="Task does not belong to your Data team")
    sub_file = conn.execute(
        "SELECT id FROM task_files WHERE task_id = %s AND stage_type = 'data_team_submission' AND is_latest = TRUE LIMIT 1",
        (task_id,),
    ).fetchone()
    if not sub_file:
        raise HTTPException(status_code=400, detail="Cannot send to Admin: no real Data Team submission ZIP is stored for this task")
    updated = conn.execute(
        """
        UPDATE update_tasks
        SET status = 'ready_for_qa',
            handoff_holder = 'admin',
            submitted_for_qa_at = COALESCE(submitted_for_qa_at, NOW()),
            updated_at = NOW()
        WHERE id = %s
        RETURNING *
        """,
        (task_id,),
    ).fetchone()
    admin_row = conn.execute("SELECT id, name, role FROM users WHERE role = 'admin' AND is_active = TRUE ORDER BY id LIMIT 1").fetchone()
    if admin_row:
        _log_handoff(conn, task_id, task["city_id"], user, dict(admin_row), "Data Lead to Admin")
    return dict(updated)


@router.post("/{task_id}/assign-qa-lead")
def assign_qa_lead(
    task_id: int,
    payload: AssignLeadRequest,
    user: dict = Depends(require_roles("admin")),
    conn: psycopg.Connection = Depends(get_db),
):
    task = conn.execute("SELECT * FROM update_tasks WHERE id = %s", (task_id,)).fetchone()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    if task["db_updated"]:
        raise HTTPException(status_code=400, detail="Completed (DB Updated) tasks cannot be reassigned")
    lead = conn.execute(
        "SELECT id, name, role FROM users WHERE id = %s AND is_active = TRUE",
        (payload.lead_id,),
    ).fetchone()
    if not lead or lead["role"] != "qa_team_lead":
        raise HTTPException(status_code=400, detail="Invalid active QA Team Lead")
    updated = conn.execute(
        """
        UPDATE update_tasks
        SET qa_lead_id = %s,
            handoff_holder = 'qa_team_lead',
            qa_assigned_at = COALESCE(qa_assigned_at, NOW()),
            updated_at = NOW()
        WHERE id = %s
        RETURNING *
        """,
        (lead["id"], task_id),
    ).fetchone()
    _log_handoff(conn, task_id, task["city_id"], user, dict(lead), "Admin to QA Lead")
    return dict(updated)


@router.post("/{task_id}/assign-qa")
def assign_qa_person(
    task_id: int,
    payload: AssignQARequest,
    user: dict = Depends(require_roles("qa_team_lead")),
    conn: psycopg.Connection = Depends(get_db),
):
    task = conn.execute("SELECT * FROM update_tasks WHERE id = %s", (task_id,)).fetchone()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    if task["qa_lead_id"] != user["id"]:
        raise HTTPException(status_code=403, detail="Task is not assigned to your QA Team Lead queue")
    qa_user = conn.execute(
        "SELECT id, name, role, lead_id FROM users WHERE id = %s AND is_active = TRUE",
        (payload.qa_assignee_id,),
    ).fetchone()
    if not qa_user or qa_user["role"] != "team_lead_qa":
        raise HTTPException(status_code=400, detail="Invalid active QA Team member")
    if qa_user["lead_id"] != user["id"]:
        raise HTTPException(status_code=403, detail="You can only assign tasks to Members of your own team")

    # Block assigning a new QA task if the QA Lead has unresolved QA errors
    blocking = conn.execute(
        """
        SELECT t.id AS task_id, c.city_name, c.state
        FROM task_errors te
        JOIN update_tasks t ON t.id = te.task_id
        JOIN cities c ON c.city_id = t.city_id
        WHERE t.qa_assignee_id = %s
          AND te.target_role = 'team_lead_qa'
          AND te.is_resolved = FALSE
          AND t.id <> %s
        ORDER BY te.created_at ASC
        LIMIT 1
        """,
        (qa_user["id"], task_id),
    ).fetchone()
    if blocking:
        raise HTTPException(
            status_code=400,
            detail=f"Cannot assign new QA task: {qa_user['name']} has an unresolved QA error on Task #{blocking['task_id']} ({blocking['city_name']}, {blocking['state']}). Resolve it first.",
        )

    updated = conn.execute(
        """
        UPDATE update_tasks
        SET qa_assignee_id = %s,
            handoff_holder = 'team_lead_qa',
            qa_assigned_at = COALESCE(qa_assigned_at, NOW()),
            updated_at = NOW()
        WHERE id = %s
        RETURNING *
        """,
        (qa_user["id"], task_id),
    ).fetchone()

    _log_handoff(conn, task_id, task["city_id"], user, dict(qa_user), "QA Lead to QA Member")
    log_event(
        conn,
        task_id=task_id,
        city_id=task["city_id"],
        actor_id=user["id"],
        event_type="qa_assigned",
        new_value=qa_user["name"],
        metadata={"qa_assignee_id": qa_user["id"]},
    )
    return dict(updated)


@router.patch("/{task_id}/accuracy")
def update_task_accuracy(
    task_id: int,
    payload: AccuracyUpdateRequest,
    user: dict = Depends(require_roles("admin", "team_lead_qa")),
    conn: psycopg.Connection = Depends(get_db),
):
    """Manual Accuracy (%) entry: QA Lead sets Data Team accuracy; Admin sets QA/Data accuracy."""
    task = conn.execute("SELECT * FROM update_tasks WHERE id = %s", (task_id,)).fetchone()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    if user["role"] == "team_lead_qa":
        if task["qa_assignee_id"] != user["id"]:
            raise HTTPException(status_code=403, detail="Task is not assigned to you for QA")
        if payload.qa_accuracy_pct is not None:
            raise HTTPException(status_code=403, detail="Only Admin can set QA Team Accuracy (%)")

    fields = []
    values = []
    if payload.data_accuracy_pct is not None:
        fields.append("data_accuracy_pct = %s")
        values.append(payload.data_accuracy_pct)
    if payload.qa_accuracy_pct is not None:
        fields.append("qa_accuracy_pct = %s")
        values.append(payload.qa_accuracy_pct)
    if not fields:
        raise HTTPException(status_code=400, detail="No accuracy value provided")

    fields.append("updated_at = NOW()")
    values.append(task_id)
    updated = conn.execute(
        f"UPDATE update_tasks SET {', '.join(fields)} WHERE id = %s RETURNING *",
        values,
    ).fetchone()
    log_event(
        conn,
        task_id=task_id,
        city_id=task["city_id"],
        actor_id=user["id"],
        event_type="accuracy_updated",
        metadata={"data_accuracy_pct": payload.data_accuracy_pct, "qa_accuracy_pct": payload.qa_accuracy_pct},
    )
    return dict(updated)


@router.post("/{task_id}/qa-approve")
async def qa_approve_and_upload(
    task_id: int,
    file: UploadFile = File(...),
    city_zones: int | None = Form(default=None),
    applied_zones: int | None = Form(default=None),
    zones_covered: int | None = Form(default=None),
    data_accuracy_pct: float | None = Form(default=None),
    mistakes_notes: str = Form(""),
    user: dict = Depends(require_roles("admin", "team_lead_qa")),
    conn: psycopg.Connection = Depends(get_db),
):
    task = conn.execute("SELECT * FROM update_tasks WHERE id = %s", (task_id,)).fetchone()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    if task["db_updated"]:
        raise HTTPException(status_code=400, detail="Completed (DB Updated) tasks cannot be approved again")
    if task["status"] != "ready_for_qa":
        raise HTTPException(status_code=400, detail="Only Ready for QA tasks can be QA-approved")
    if user["role"] == "team_lead_qa" and task["qa_assignee_id"] != user["id"]:
        raise HTTPException(status_code=403, detail="Task is not assigned to you for QA")

    cz = city_zones if city_zones is not None else task["city_zones"]
    az = applied_zones if applied_zones is not None else task["applied_zones"]
    zc = zones_covered if zones_covered is not None else (cz + az if (city_zones is not None or applied_zones is not None) else task["zones_covered"])

    folder_name = (file.filename or f"qa_{task_id}").rsplit(".", 1)[0]
    zip_bytes = await file.read()
    try:
        saved = save_task_zip(
            conn,
            task_id=task_id,
            city_id=task["city_id"],
            stage_type="qa_approved",
            original_folder_name=folder_name,
            zip_bytes=zip_bytes,
            uploaded_by=user["id"],
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    clean_notes = mistakes_notes.strip() or None
    conn.execute(
        """
        INSERT INTO qa_reviews (task_id, task_file_id, qa_user_id, decision, city_zones, applied_zones, zones_covered, comments)
        VALUES (%s, %s, %s, 'approved', %s, %s, %s, %s)
        """,
        (task_id, saved["id"], user["id"], cz, az, zc, clean_notes or "QA approved and final folder uploaded"),
    )

    # Mark any open errors on this task as resolved now that QA approved it
    conn.execute(
        """
        UPDATE task_errors
        SET is_resolved = TRUE, resolved_by = %s, resolved_at = NOW()
        WHERE task_id = %s AND is_resolved = FALSE
        """,
        (user["id"], task_id),
    )

    updated = conn.execute(
        """
        UPDATE update_tasks
        SET handoff_holder = 'qa_team_lead',
            qa_assignee_id = COALESCE(qa_assignee_id, %s),
            qa_completed_at = NOW(),
            city_zones = %s,
            applied_zones = %s,
            zones_covered = %s,
            data_accuracy_pct = COALESCE(%s, data_accuracy_pct),
            qa_mistakes_notes = COALESCE(%s, qa_mistakes_notes),
            db_is_qa_mistake = FALSE,
            updated_at = NOW()
        WHERE id = %s
        RETURNING *
        """,
        (user["id"], cz, az, zc, data_accuracy_pct, clean_notes, task_id),
    ).fetchone()

    qa_lead_row = None
    if task["qa_lead_id"]:
        qa_lead_row = conn.execute("SELECT id, name, role FROM users WHERE id = %s", (task["qa_lead_id"],)).fetchone()
    if not qa_lead_row:
        qa_lead_row = conn.execute("SELECT id, name, role FROM users WHERE role = 'qa_team_lead' AND is_active = TRUE LIMIT 1").fetchone()
    if qa_lead_row:
        _log_handoff(conn, task_id, task["city_id"], user, dict(qa_lead_row), "QA Member to QA Lead")

    log_event(
        conn,
        task_id=task_id,
        city_id=task["city_id"],
        actor_id=user["id"],
        event_type="qa_member_approved",
        old_value=task["status"],
        new_value="qa_team_lead",
        metadata={"file_id": saved["id"], "version": saved["version_no"], "data_accuracy_pct": data_accuracy_pct},
    )
    return {"task": dict(updated), "file": saved}


@router.post("/{task_id}/qa-lead-send-admin")
def qa_lead_send_to_admin(
    task_id: int,
    user: dict = Depends(require_roles("qa_team_lead")),
    conn: psycopg.Connection = Depends(get_db),
):
    task = conn.execute("SELECT * FROM update_tasks WHERE id = %s", (task_id,)).fetchone()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    if task["qa_lead_id"] != user["id"]:
        raise HTTPException(status_code=403, detail="Task does not belong to your QA team")
    qa_file = conn.execute(
        "SELECT id FROM task_files WHERE task_id = %s AND stage_type = 'qa_approved' AND is_latest = TRUE LIMIT 1",
        (task_id,),
    ).fetchone()
    if not qa_file or not task["qa_completed_at"]:
        raise HTTPException(status_code=400, detail="Cannot send to Admin: QA approval and a real QA-approved ZIP are required")
    updated = conn.execute(
        """
        UPDATE update_tasks
        SET status = 'qa_completed',
            handoff_holder = 'admin',
            qa_completed_at = COALESCE(qa_completed_at, NOW()),
            db_is_qa_mistake = FALSE,
            updated_at = NOW()
        WHERE id = %s
        RETURNING *
        """,
        (task_id,),
    ).fetchone()
    admin_row = conn.execute("SELECT id, name, role FROM users WHERE role = 'admin' AND is_active = TRUE ORDER BY id LIMIT 1").fetchone()
    if admin_row:
        _log_handoff(conn, task_id, task["city_id"], user, dict(admin_row), "QA Lead to Admin")
    return dict(updated)


@router.post("/{task_id}/qa-return")
def qa_return_for_correction(
    task_id: int,
    payload: QAReturnRequest,
    user: dict = Depends(require_roles("admin", "team_lead_qa")),
    conn: psycopg.Connection = Depends(get_db),
):
    task = conn.execute("SELECT * FROM update_tasks WHERE id = %s", (task_id,)).fetchone()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    if task["db_updated"]:
        raise HTTPException(status_code=400, detail="Completed (DB Updated) tasks cannot be returned")
    if task["status"] != "ready_for_qa":
        raise HTTPException(status_code=400, detail="Only Ready for QA tasks can be returned for correction")
    if user["role"] == "team_lead_qa" and task["qa_assignee_id"] != user["id"]:
        raise HTTPException(status_code=403, detail="Task is not assigned to you for QA")

    latest_sub = conn.execute(
        """
        SELECT id FROM task_files
        WHERE task_id = %s AND stage_type = 'data_team_submission' AND is_latest = TRUE
        LIMIT 1
        """,
        (task_id,),
    ).fetchone()

    cz = payload.city_zones if payload.city_zones is not None else task["city_zones"]
    az = payload.applied_zones if payload.applied_zones is not None else task["applied_zones"]
    zc = payload.zones_covered if payload.zones_covered is not None else (cz + az if (payload.city_zones is not None or payload.applied_zones is not None) else task["zones_covered"])

    conn.execute(
        """
        INSERT INTO qa_reviews (task_id, task_file_id, qa_user_id, decision, city_zones, applied_zones, zones_covered, comments)
        VALUES (%s, %s, %s, 'returned_for_correction', %s, %s, %s, %s)
        """,
        (task_id, latest_sub["id"] if latest_sub else None, user["id"], cz, az, zc, payload.comments),
    )

    conn.execute(
        """
        INSERT INTO task_errors (task_id, city_id, created_by, target_role, comment)
        VALUES (%s, %s, %s, 'data_team', %s)
        """,
        (task_id, task["city_id"], user["id"], payload.comments),
    )

    updated = conn.execute(
        """
        UPDATE update_tasks
        SET status = 'in_process',
            handoff_holder = 'data_team',
            submitted_for_qa_at = NULL,
            city_zones = %s,
            applied_zones = %s,
            zones_covered = %s,
            qa_mistakes_notes = %s,
            data_accuracy_pct = COALESCE(%s, data_accuracy_pct),
            updated_at = NOW()
        WHERE id = %s
        RETURNING *
        """,
        (cz, az, zc, payload.comments, payload.data_accuracy_pct, task_id),
    ).fetchone()

    log_event(
        conn,
        task_id=task_id,
        city_id=task["city_id"],
        actor_id=user["id"],
        event_type="qa_returned_for_correction",
        old_value=task["status"],
        new_value="in_process",
        metadata={"comments": payload.comments, "data_accuracy_pct": payload.data_accuracy_pct},
    )
    return dict(updated)


@router.get("/{task_id}/errors")
def list_task_errors(
    task_id: int,
    user: dict = Depends(get_current_user),
    conn: psycopg.Connection = Depends(get_db),
):
    task = conn.execute("SELECT * FROM update_tasks WHERE id = %s", (task_id,)).fetchone()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    if user["role"] == "data_team" and task["data_assignee_id"] != user["id"]:
        raise HTTPException(status_code=403, detail="Access denied")
    if user["role"] == "team_lead_qa" and task["qa_assignee_id"] != user["id"]:
        raise HTTPException(status_code=403, detail="Access denied")
    if user["role"] == "db_team" and task["status"] != "qa_completed":
        raise HTTPException(status_code=403, detail="Access denied")

    rows = conn.execute(
        """
        SELECT te.*, cu.name AS created_by_name, ru.name AS resolved_by_name
        FROM task_errors te
        LEFT JOIN users cu ON cu.id = te.created_by
        LEFT JOIN users ru ON ru.id = te.resolved_by
        WHERE te.task_id = %s
        ORDER BY te.created_at DESC
        """,
        (task_id,),
    ).fetchall()
    return [dict(r) for r in rows]


@router.post("/{task_id}/errors")
def add_task_error(
    task_id: int,
    payload: TaskErrorCreateRequest,
    user: dict = Depends(require_roles("admin", "team_lead_qa", "db_team")),
    conn: psycopg.Connection = Depends(get_db),
):
    task = conn.execute("SELECT * FROM update_tasks WHERE id = %s", (task_id,)).fetchone()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    if user["role"] == "db_team" and payload.target_role != "team_lead_qa":
        raise HTTPException(status_code=403, detail="Database Team can only log errors for QA Team")
    if user["role"] == "team_lead_qa" and payload.target_role != "data_team":
        raise HTTPException(status_code=403, detail="QA Team can only log errors for Data Team")
    row = conn.execute(
        """
        INSERT INTO task_errors (task_id, city_id, created_by, target_role, comment)
        VALUES (%s, %s, %s, %s, %s)
        RETURNING *
        """,
        (task_id, task["city_id"], user["id"], payload.target_role, payload.comment.strip()),
    ).fetchone()
    log_event(
        conn,
        task_id=task_id,
        city_id=task["city_id"],
        actor_id=user["id"],
        event_type="task_error_logged",
        new_value=payload.comment.strip(),
        metadata={"target_role": payload.target_role},
    )
    return dict(row)


@router.post("/{task_id}/errors/{error_id}/resolve")
def resolve_task_error(
    task_id: int,
    error_id: int,
    user: dict = Depends(require_roles("admin", "team_lead_qa")),
    conn: psycopg.Connection = Depends(get_db),
):
    row = conn.execute(
        """
        UPDATE task_errors
        SET is_resolved = TRUE, resolved_by = %s, resolved_at = NOW()
        WHERE id = %s AND task_id = %s
        RETURNING *
        """,
        (user["id"], error_id, task_id),
    ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Error record not found")
    log_event(
        conn,
        task_id=task_id,
        city_id=row["city_id"],
        actor_id=user["id"],
        event_type="task_error_resolved",
        metadata={"error_id": error_id},
    )
    return dict(row)


@router.post("/{task_id}/db-comment")
def save_db_comment(
    task_id: int,
    payload: DBCommentRequest,
    user: dict = Depends(require_roles("admin", "db_team")),
    conn: psycopg.Connection = Depends(get_db),
):
    """Save Database Team difficulty/QA-mistake comment without requiring DB confirmation yet."""
    task = conn.execute("SELECT * FROM update_tasks WHERE id = %s", (task_id,)).fetchone()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    if task["status"] != "qa_completed":
        raise HTTPException(status_code=400, detail="Only GREEN (QA Completed) tasks can receive Database Team comments")
    if task["db_updated"]:
        raise HTTPException(status_code=400, detail="Cannot edit comment after Database is already marked Updated")

    updated = conn.execute(
        """
        UPDATE update_tasks
        SET db_notes = %s,
            db_is_qa_mistake = %s,
            updated_at = NOW()
        WHERE id = %s
        RETURNING *
        """,
        (payload.notes.strip(), payload.is_qa_mistake, task_id),
    ).fetchone()

    if payload.is_qa_mistake:
        conn.execute(
            """
            INSERT INTO task_errors (task_id, city_id, created_by, target_role, comment)
            VALUES (%s, %s, %s, 'team_lead_qa', %s)
            """,
            (task_id, task["city_id"], user["id"], payload.notes.strip()),
        )

    log_event(
        conn,
        task_id=task_id,
        city_id=task["city_id"],
        actor_id=user["id"],
        event_type="db_qa_mistake_flagged" if payload.is_qa_mistake else "db_comment_added",
        new_value=payload.notes.strip(),
        metadata={"is_qa_mistake": payload.is_qa_mistake},
    )
    return dict(updated)


@router.post("/{task_id}/db-return-qa")
def db_return_to_qa(
    task_id: int,
    payload: DBReturnQARequest,
    user: dict = Depends(require_roles("admin", "db_team")),
    conn: psycopg.Connection = Depends(get_db),
):
    """Return a QA-completed task back to QA Team with difficulty comments and QA Accuracy (%)."""
    task = conn.execute("SELECT * FROM update_tasks WHERE id = %s", (task_id,)).fetchone()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    if task["status"] != "qa_completed":
        raise HTTPException(status_code=400, detail="Only QA Completed tasks can be returned to QA")
    if task["db_updated"]:
        raise HTTPException(status_code=400, detail="Cannot return task after Database is already marked Updated")

    clean_comment = payload.comments.strip()
    updated = conn.execute(
        """
        UPDATE update_tasks
        SET status = 'ready_for_qa',
            handoff_holder = CASE WHEN qa_assignee_id IS NOT NULL THEN 'team_lead_qa' ELSE 'qa_team_lead' END,
            qa_completed_at = NULL,
            db_notes = %s,
            db_is_qa_mistake = TRUE,
            qa_accuracy_pct = %s,
            updated_at = NOW()
        WHERE id = %s
        RETURNING *
        """,
        (clean_comment, payload.qa_accuracy_pct, task_id),
    ).fetchone()

    conn.execute(
        """
        INSERT INTO task_errors (task_id, city_id, created_by, target_role, comment)
        VALUES (%s, %s, %s, 'team_lead_qa', %s)
        """,
        (task_id, task["city_id"], user["id"], clean_comment),
    )

    log_event(
        conn,
        task_id=task_id,
        city_id=task["city_id"],
        actor_id=user["id"],
        event_type="db_returned_to_qa",
        old_value="qa_completed",
        new_value="ready_for_qa",
        metadata={"comments": clean_comment, "qa_accuracy_pct": payload.qa_accuracy_pct},
    )
    return dict(updated)


@router.post("/{task_id}/assign-db-lead")
def assign_db_lead(
    task_id: int,
    payload: AssignLeadRequest,
    user: dict = Depends(require_roles("admin")),
    conn: psycopg.Connection = Depends(get_db),
):
    task = conn.execute("SELECT * FROM update_tasks WHERE id = %s", (task_id,)).fetchone()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    if task["db_updated"]:
        raise HTTPException(status_code=400, detail="Completed (DB Updated) tasks cannot be reassigned")
    lead = conn.execute(
        "SELECT id, name, role FROM users WHERE id = %s AND is_active = TRUE",
        (payload.lead_id,),
    ).fetchone()
    if not lead or lead["role"] != "db_team_lead":
        raise HTTPException(status_code=400, detail="Invalid active Database Team Lead")
    updated = conn.execute(
        """
        UPDATE update_tasks
        SET db_lead_id = %s,
            handoff_holder = 'db_team_lead',
            updated_at = NOW()
        WHERE id = %s
        RETURNING *
        """,
        (lead["id"], task_id),
    ).fetchone()
    _log_handoff(conn, task_id, task["city_id"], user, dict(lead), "Admin to Database Lead")
    return dict(updated)


@router.post("/{task_id}/assign-db")
def assign_db_member(
    task_id: int,
    payload: AssignDBRequest,
    user: dict = Depends(require_roles("db_team_lead")),
    conn: psycopg.Connection = Depends(get_db),
):
    task = conn.execute("SELECT * FROM update_tasks WHERE id = %s", (task_id,)).fetchone()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    if task["db_lead_id"] != user["id"]:
        raise HTTPException(status_code=403, detail="Task is not assigned to your Database Team Lead queue")
    db_user = conn.execute(
        "SELECT id, name, role, lead_id FROM users WHERE id = %s AND is_active = TRUE",
        (payload.db_assignee_id,),
    ).fetchone()
    if not db_user or db_user["role"] != "db_team":
        raise HTTPException(status_code=400, detail="Invalid active Database Team member")
    if db_user["lead_id"] != user["id"]:
        raise HTTPException(status_code=403, detail="You can only assign tasks to Members of your own team")
    updated = conn.execute(
        """
        UPDATE update_tasks
        SET db_assignee_id = %s,
            handoff_holder = 'db_team',
            updated_at = NOW()
        WHERE id = %s
        RETURNING *
        """,
        (db_user["id"], task_id),
    ).fetchone()
    _log_handoff(conn, task_id, task["city_id"], user, dict(db_user), "Database Lead to Database Member")
    return dict(updated)


@router.post("/{task_id}/db-confirm")
def confirm_database_updated(
    task_id: int,
    payload: DBConfirmRequest,
    user: dict = Depends(require_roles("admin", "db_team")),
    conn: psycopg.Connection = Depends(get_db),
):
    task = conn.execute("SELECT * FROM update_tasks WHERE id = %s", (task_id,)).fetchone()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    if user["role"] == "db_team" and task["db_assignee_id"] != user["id"]:
        raise HTTPException(status_code=403, detail="Task is not assigned to you")
    if task["status"] != "qa_completed":
        raise HTTPException(status_code=400, detail="Only GREEN (QA Completed) tasks can be marked Database Updated")

    clean_notes = payload.notes.strip() if payload.notes else None
    updated = conn.execute(
        """
        UPDATE update_tasks
        SET db_updated = TRUE,
            db_updated_by = %s,
            db_updated_at = NOW(),
            handoff_holder = 'db_team_lead',
            db_notes = COALESCE(%s, db_notes),
            db_is_qa_mistake = %s,
            updated_at = NOW()
        WHERE id = %s
        RETURNING *
        """,
        (user["id"], clean_notes, payload.is_qa_mistake, task_id),
    ).fetchone()

    db_lead_row = None
    if task["db_lead_id"]:
        db_lead_row = conn.execute("SELECT id, name, role FROM users WHERE id = %s", (task["db_lead_id"],)).fetchone()
    if not db_lead_row:
        db_lead_row = conn.execute("SELECT id, name, role FROM users WHERE role = 'db_team_lead' AND is_active = TRUE LIMIT 1").fetchone()
    if db_lead_row:
        _log_handoff(conn, task_id, task["city_id"], user, dict(db_lead_row), "Database Member to Database Lead")

    log_event(
        conn,
        task_id=task_id,
        city_id=task["city_id"],
        actor_id=user["id"],
        event_type="database_updated_confirmed",
        old_value="false",
        new_value="true",
        metadata={"notes": clean_notes, "is_qa_mistake": payload.is_qa_mistake},
    )
    return dict(updated)


@router.post("/{task_id}/db-lead-send-admin")
def db_lead_send_to_admin(
    task_id: int,
    user: dict = Depends(require_roles("db_team_lead")),
    conn: psycopg.Connection = Depends(get_db),
):
    task = conn.execute("SELECT * FROM update_tasks WHERE id = %s", (task_id,)).fetchone()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    if task["db_lead_id"] != user["id"]:
        raise HTTPException(status_code=403, detail="Task does not belong to your Database team")
    updated = conn.execute(
        """
        UPDATE update_tasks
        SET handoff_holder = 'admin',
            updated_at = NOW()
        WHERE id = %s
        RETURNING *
        """,
        (task_id,),
    ).fetchone()
    admin_row = conn.execute("SELECT id, name, role FROM users WHERE role = 'admin' AND is_active = TRUE ORDER BY id LIMIT 1").fetchone()
    if admin_row:
        _log_handoff(conn, task_id, task["city_id"], user, dict(admin_row), "Database Lead to Admin")
    return dict(updated)


@router.get("/{task_id}/files/{file_id}/download")
def download_task_file(
    task_id: int,
    file_id: int,
    user: dict = Depends(get_current_user),
    conn: psycopg.Connection = Depends(get_db),
):
    file_row = conn.execute(
        """
        SELECT tf.*, t.city_id, t.data_lead_id, t.data_assignee_id, t.qa_lead_id, t.qa_assignee_id,
               t.db_lead_id, t.db_assignee_id, t.status AS task_status
        FROM task_files tf
        JOIN update_tasks t ON t.id = tf.task_id
        WHERE tf.id = %s AND tf.task_id = %s
        """,
        (file_id, task_id),
    ).fetchone()
    if not file_row:
        raise HTTPException(status_code=404, detail="File record not found")

    if user["role"] == "data_team_lead":
        if file_row["data_lead_id"] != user["id"]:
            raise HTTPException(status_code=403, detail="Access denied: task not in your Data Team Lead queue")
        if file_row["stage_type"] not in ("original_shp", "data_team_submission"):
            raise HTTPException(status_code=403, detail="Access denied: Data Team Lead can only download Original SHP or Data submissions")
    if user["role"] == "qa_team_lead":
        if file_row["qa_lead_id"] != user["id"]:
            raise HTTPException(status_code=403, detail="Access denied: task not in your QA Team Lead queue")
        if file_row["stage_type"] not in ("data_team_submission", "qa_approved"):
            raise HTTPException(status_code=403, detail="Access denied: QA Team Lead can only download Data submissions or QA-approved files")
    if user["role"] == "db_team_lead":
        if file_row["db_lead_id"] != user["id"]:
            raise HTTPException(status_code=403, detail="Access denied: task not in your Database Team Lead queue")
        if file_row["task_status"] != "qa_completed" or file_row["stage_type"] != "qa_approved":
            raise HTTPException(status_code=403, detail="Access denied: Database Team Lead can only download QA-approved packages")
    if user["role"] == "data_team":
        if file_row["data_assignee_id"] != user["id"]:
            raise HTTPException(status_code=403, detail="Access denied: task not assigned to you")
        if file_row["stage_type"] != "original_shp":
            raise HTTPException(
                status_code=403,
                detail="Access denied: Data Team can only download Original SHP files",
            )
    if user["role"] == "team_lead_qa":
        if file_row["qa_assignee_id"] != user["id"]:
            raise HTTPException(status_code=403, detail="Access denied: QA task not assigned to you")
        if file_row["stage_type"] != "data_team_submission":
            raise HTTPException(
                status_code=403,
                detail="Access denied: Team Lead / QA can only download Data Team updated submissions",
            )
    if user["role"] == "db_team":
        if file_row["db_assignee_id"] != user["id"]:
            raise HTTPException(status_code=403, detail="Access denied: DB task not assigned to you")
        if file_row["task_status"] != "qa_completed" or file_row["stage_type"] != "qa_approved":
            raise HTTPException(status_code=403, detail="Access denied: Database Team can only download QA-approved packages")

    abs_path = (settings.storage_dir / file_row["storage_path"]).resolve()
    if settings.storage_dir.resolve() not in abs_path.parents or not abs_path.exists():
        raise HTTPException(status_code=404, detail="Stored ZIP file missing on disk")

    if user["role"] == "db_team" and file_row["stage_type"] == "qa_approved":
        conn.execute(
            """
            UPDATE update_tasks
            SET db_downloaded_at = COALESCE(db_downloaded_at, NOW()),
                db_downloaded_by = COALESCE(db_downloaded_by, %s)
            WHERE id = %s
            """,
            (user["id"], task_id),
        )

    log_event(
        conn,
        task_id=task_id,
        city_id=file_row["city_id"],
        actor_id=user["id"],
        event_type="file_downloaded",
        metadata={"file_id": file_id, "stage_type": file_row["stage_type"], "version": file_row["version_no"]},
    )

    download_name = sanitize_filename(
        f"{file_row['original_folder_name']}_city{file_row['city_id']}_task{task_id}"
        f"_{file_row['stage_type']}_v{file_row['version_no']}.zip"
    )
    return FileResponse(path=str(abs_path), media_type="application/zip", filename=download_name)


@router.post("/{task_id}/dismiss")
def dismiss_completed_task(
    task_id: int,
    user: dict = Depends(get_current_user),
    conn: psycopg.Connection = Depends(get_db),
):
    """Hide a completed task from the current user's active tracker view while preserving all history."""
    task = conn.execute("SELECT * FROM update_tasks WHERE id = %s", (task_id,)).fetchone()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")

    role = user["role"]
    if role == "admin":
        if not task["db_updated"]:
            raise HTTPException(status_code=400, detail="Admin can only dismiss tasks after Database Updated = Yes")
    elif role == "db_team":
        if not task["db_updated"]:
            raise HTTPException(status_code=400, detail="Database Team can only dismiss tasks after Database Updated = Yes")
    elif role == "team_lead_qa":
        if task["qa_assignee_id"] != user["id"] or task["status"] != "qa_completed":
            raise HTTPException(status_code=400, detail="QA Lead can only dismiss assigned tasks after QA Completed")
    elif role == "data_team":
        if task["data_assignee_id"] != user["id"] or task["status"] not in ("ready_for_qa", "qa_completed"):
            raise HTTPException(status_code=400, detail="Data Team can only dismiss assigned tasks after submission to QA")

    conn.execute(
        """
        INSERT INTO task_dismissals (user_id, task_id)
        VALUES (%s, %s)
        ON CONFLICT (user_id, task_id) DO NOTHING
        """,
        (user["id"], task_id),
    )
    log_event(
        conn,
        task_id=task_id,
        city_id=task["city_id"],
        actor_id=user["id"],
        event_type="task_dismissed_from_view",
        metadata={"role": role},
    )
    return {"dismissed": True, "task_id": task_id}
