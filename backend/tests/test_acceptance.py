import os
import pytest
"""Section 13 (Strict RBAC) and Section 18 (Acceptance Checklist) verification tests."""

from fastapi.testclient import TestClient
from app.main import app

pytestmark = pytest.mark.skipif(os.getenv('RUN_LIVE_DB_TESTS') != '1', reason='Live DB tests require RUN_LIVE_DB_TESTS=1 and TEST_*_PASSWORD env vars')


def _login(client: TestClient, email: str, password: str) -> dict[str, str]:
    resp = client.post("/api/auth/login", json={"email": email, "password": password})
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


def test_section_13_strict_role_permissions():
    client = TestClient(app)
    h_admin = _login(client, "admin@zoning.local", os.environ["TEST_ADMIN_PASSWORD"])
    h_data1 = _login(client, "akhan@zoning.local", os.environ["TEST_DATA_PASSWORD"])
    h_data2 = _login(client, "sali@zoning.local", os.environ["TEST_DATA_PASSWORD"])
    h_qa1 = _login(client, "tahmed@zoning.local", os.environ["TEST_QA_PASSWORD"])
    h_qa2 = _login(client, "qa2@zoning.local", os.environ["TEST_QA_PASSWORD"])
    h_db = _login(client, "dbteam@zoning.local", os.environ["TEST_DB_PASSWORD"])

    # Non-admin roles MUST NOT access Admin-only endpoints
    admin_only_gets = [
        "/api/cities",
        "/api/dashboard/stats",
        "/api/dashboard/exceptions",
        "/api/dashboard/sheets/settings",
        "/api/imports/history",
        "/api/auth/users",
        "/api/tasks/assignees",
    ]
    for hdr in (h_data1, h_qa1, h_db):
        for ep in admin_only_gets:
            assert client.get(ep, headers=hdr).status_code == 403, f"Expected 403 for {ep}"

    # Non-admin roles MUST NOT assign, import, or sync
    assert client.post("/api/dashboard/sheets/sync-now", headers=h_data1).status_code == 403
    assert client.post("/api/tasks/1/assign-data", json={"data_assignee_id": 2}, headers=h_qa1).status_code == 403
    assert client.post("/api/tasks/1/assign-qa", json={"qa_assignee_id": 7}, headers=h_db).status_code == 403

    # Data team member sees ONLY their assigned tasks
    data1_tasks = client.get("/api/tasks", headers=h_data1).json()
    data2_tasks = client.get("/api/tasks", headers=h_data2).json()
    assert len(data1_tasks) > 0 and len(data2_tasks) > 0
    assert {t["id"] for t in data1_tasks}.isdisjoint({t["id"] for t in data2_tasks})

    # Data team member cannot change work status of another member's task
    other_task_id = data2_tasks[0]["id"]
    assert client.post(f"/api/tasks/{other_task_id}/work-status", json={"action": "start_process"}, headers=h_data1).status_code == 403

    # QA Lead 2 (with 0 assigned QA tasks) cannot return/approve QA Lead 1's task
    qa1_tasks = client.get("/api/tasks", headers=h_qa1).json()
    qa_ready = [t for t in qa1_tasks if t["status"] == "ready_for_qa"]
    if qa_ready:
        assert client.post(
            f"/api/tasks/{qa_ready[0]['id']}/qa-return",
            json={"comments": "Unauthorized test"},
            headers=h_qa2,
        ).status_code == 403

    # DB Team sees ONLY qa_completed (GREEN) tasks and cannot call QA return or Data work status
    db_tasks = client.get("/api/tasks", headers=h_db).json()
    assert all(t["status"] == "qa_completed" for t in db_tasks)
    if db_tasks:
        assert client.post(f"/api/tasks/{db_tasks[0]['id']}/work-status", json={"action": "hold"}, headers=h_db).status_code == 403
        assert client.post(f"/api/tasks/{db_tasks[0]['id']}/qa-return", json={"comments": "No"}, headers=h_db).status_code == 403

    # Admin retains full view
    assert client.get("/api/dashboard/stats", headers=h_admin).status_code == 200
    assert client.get("/api/cities", headers=h_admin).status_code == 200


def test_section_18_acceptance_features():
    client = TestClient(app)
    h_admin = _login(client, "admin@zoning.local", os.environ["TEST_ADMIN_PASSWORD"])

    # 1. Search by City ID and City Name
    by_id = client.get("/api/cities?search=101", headers=h_admin).json()
    assert any(c["city_id"] == "101" for c in by_id)
    by_name = client.get("/api/cities?search=Dallas", headers=h_admin).json()
    assert any(c["city_name"] == "Dallas" for c in by_name)

    # 2. Repeated city entries retained as separate tasks with separate histories
    dallas = client.get("/api/cities/101", headers=h_admin).json()
    assert len(dallas["tasks"]) >= 2
    task_ids = [t["id"] for t in dallas["tasks"]]
    assert len(task_ids) == len(set(task_ids))

    # 3. Dashboard stats distinguish total_tasks vs distinct_cities
    stats = client.get("/api/dashboard/stats?period=all_time", headers=h_admin).json()
    kpis = stats["kpis"]
    assert kpis["total_tasks"] >= kpis["distinct_cities"]
    assert "data_team_workload" in stats and "qa_team_workload" in stats and "db_team_workload" in stats

    # 4. Exceptions queue available to Admin
    excs = client.get("/api/dashboard/exceptions", headers=h_admin)
    assert excs.status_code == 200


def test_dismiss_preserves_history_and_enforces_role_rules():
    client = TestClient(app)
    h_admin = _login(client, "admin@zoning.local", os.environ["TEST_ADMIN_PASSWORD"])
    h_data = _login(client, "akhan@zoning.local", os.environ["TEST_DATA_PASSWORD"])

    admin_tasks = client.get("/api/tasks", headers=h_admin).json()
    incomplete = next(t for t in admin_tasks if not t["db_updated"])
    complete = next(t for t in admin_tasks if t["db_updated"])

    # Admin cannot dismiss before db_updated = True
    assert client.post(f"/api/tasks/{incomplete['id']}/dismiss", headers=h_admin).status_code == 400

    # Data team cannot dismiss an in_process task
    data_in_prog = next(t for t in client.get("/api/tasks", headers=h_data).json() if t["status"] in ("assigned", "in_process"))
    assert client.post(f"/api/tasks/{data_in_prog['id']}/dismiss", headers=h_data).status_code == 400

    # Admin dismisses a db_updated task
    assert client.post(f"/api/tasks/{complete['id']}/dismiss", headers=h_admin).status_code == 200

    # Hidden from default active list, visible when include_dismissed=true
    active_ids = {t["id"] for t in client.get("/api/tasks", headers=h_admin).json()}
    assert complete["id"] not in active_ids
    all_ids = {t["id"] for t in client.get("/api/tasks?include_dismissed=true", headers=h_admin).json()}
    assert complete["id"] in all_ids

    # History & City Details remain completely intact
    city_hist = client.get(f"/api/cities/{complete['city_id']}", headers=h_admin).json()
    assert any(t["id"] == complete["id"] for t in city_hist["tasks"])

    # Clean up test dismissal directly in DB so demo data remains visible
    from app.db import get_conn
    with get_conn() as conn:
        conn.execute("DELETE FROM task_dismissals WHERE task_id = %s", (complete["id"],))


def test_admin_pie_stats_and_monthly_progress_download():
    client = TestClient(app)
    h_admin = _login(client, "admin@zoning.local", os.environ["TEST_ADMIN_PASSWORD"])
    h_data = _login(client, "akhan@zoning.local", os.environ["TEST_DATA_PASSWORD"])
    h_qa = _login(client, "tahmed@zoning.local", os.environ["TEST_QA_PASSWORD"])
    h_db = _login(client, "dbteam@zoning.local", os.environ["TEST_DB_PASSWORD"])

    stats = client.get("/api/dashboard/stats?period=all_time", headers=h_admin).json()["kpis"]
    for key in (
        "stage_monthly_required",
        "stage_shp_received",
        "stage_assigned",
        "stage_in_process",
        "stage_at_hold",
        "stage_ready_for_qa",
        "stage_qa_completed_pending_db",
        "stage_db_updated",
    ):
        assert key in stats

    csv_resp = client.get("/api/dashboard/monthly-progress/download?period=all_time", headers=h_admin)
    assert csv_resp.status_code == 200
    assert "text/csv" in csv_resp.headers["content-type"]
    assert "Data Team" in csv_resp.text and "Team Lead / QA" in csv_resp.text

    for hdr in (h_data, h_qa, h_db):
        assert client.get("/api/dashboard/monthly-progress/download", headers=hdr).status_code == 403


def test_city_overlay_update_and_filter():
    client = TestClient(app)
    h_admin = _login(client, "admin@zoning.local", os.environ["TEST_ADMIN_PASSWORD"])
    h_data = _login(client, "akhan@zoning.local", os.environ["TEST_DATA_PASSWORD"])

    # Non-admin cannot update overlay
    assert client.patch("/api/cities/101/overlay", json={"overlay_status": "Yes/Pending"}, headers=h_data).status_code == 403

    # Admin updates overlay to Yes/Pending, filters by it, then restores Yes/Done
    r1 = client.patch("/api/cities/101/overlay", json={"overlay_status": "Yes/Pending"}, headers=h_admin)
    assert r1.status_code == 200 and r1.json()["overlay_status"] == "Yes/Pending"

    filtered = client.get("/api/cities?overlay_status=Yes/Pending", headers=h_admin).json()
    assert any(c["city_id"] == "101" for c in filtered)

    r2 = client.patch(
        "/api/cities/101/overlay",
        json={"overlay_status": "Yes/Done", "overlay_modified_date": "2026-12-15"},
        headers=h_admin,
    )
    assert r2.status_code == 200 and r2.json()["overlay_status"] == "Yes/Done"
    assert str(r2.json()["overlay_modified_date"]) == "2026-12-15"

    cities_all = client.get("/api/cities", headers=h_admin).json()
    dallas = next(c for c in cities_all if c["city_id"] == "101")
    assert str(dallas["overlay_modified_date"]) == "2026-12-15"

    # Clear overlay_modified_date cleanly
    r3 = client.patch("/api/cities/101/overlay", json={"overlay_modified_date": None}, headers=h_admin)
    assert r3.status_code == 200 and r3.json()["overlay_modified_date"] is None


def test_qa_zones_and_monthly_progress_sums():
    client = TestClient(app)
    h_admin = _login(client, "admin@zoning.local", os.environ["TEST_ADMIN_PASSWORD"])
    h_qa = _login(client, "tahmed@zoning.local", os.environ["TEST_QA_PASSWORD"])
    h_data = _login(client, "akhan@zoning.local", os.environ["TEST_DATA_PASSWORD"])

    data_tasks = client.get("/api/tasks", headers=h_data).json()
    target = next(t for t in data_tasks if t["status"] in ("in_process", "assigned", "at_hold"))
    qa_tasks = client.get("/api/tasks", headers=h_qa).json()
    qa_target = next(t for t in qa_tasks if t["status"] == "ready_for_qa")

    # Data Team cannot edit QA zones or /data-zones
    assert client.patch(
        f"/api/tasks/{qa_target['id']}/qa-zones",
        json={"city_zones": 10, "applied_zones": 2, "zones_covered": 12},
        headers=h_data,
    ).status_code == 403
    assert client.patch(
        f"/api/tasks/{target['id']}/data-zones",
        json={"city_zones": 10, "applied_zones": 2},
        headers=h_data,
    ).status_code == 403

    # QA Lead saves City Zones, Applied Zones, and Total Coverage of Zones
    res = client.patch(
        f"/api/tasks/{qa_target['id']}/qa-zones",
        json={"city_zones": 12, "applied_zones": 3, "zones_covered": 15},
        headers=h_qa,
    )
    assert res.status_code == 200
    body = res.json()
    assert body["city_zones"] == 12 and body["applied_zones"] == 3 and body["zones_covered"] == 15

    # QA Lead sets Data Team Accuracy (%) on a task assigned to them
    acc_res = client.patch(
        f"/api/tasks/{qa_target['id']}/accuracy",
        json={"data_accuracy_pct": 94.5},
        headers=h_qa,
    )
    assert acc_res.status_code == 200
    assert float(acc_res.json()["data_accuracy_pct"]) == 94.5

    # Admin sets QA Team Accuracy (%)
    qa_acc_res = client.patch(
        f"/api/tasks/{qa_target['id']}/accuracy",
        json={"qa_accuracy_pct": 98.0},
        headers=h_admin,
    )
    assert qa_acc_res.status_code == 200
    assert float(qa_acc_res.json()["qa_accuracy_pct"]) == 98.0

    # City-wise Error logging blocks new assignment to that Data Team member until resolved
    err_res = client.post(
        f"/api/tasks/{target['id']}/errors",
        json={"target_role": "data_team", "comment": "Missing parcel boundary"},
        headers=h_qa,
    )
    assert err_res.status_code == 200
    err_id = err_res.json()["id"]

    all_tasks = client.get("/api/tasks", headers=h_admin).json()
    other_task = next(t for t in all_tasks if t["id"] != target["id"])
    akhan_id = target["data_assignee_id"]

    # Admin cannot assign directly to a Member
    assert client.post(
        f"/api/tasks/{other_task['id']}/assign-data",
        json={"data_assignee_id": akhan_id},
        headers=h_admin,
    ).status_code == 403

    h_data_lead = _login(client, "datalead@zoning.local", os.environ["TEST_DATA_LEAD_PASSWORD"])
    dlead_id = client.get("/api/auth/me", headers=h_data_lead).json()["id"]
    assert client.post(
        f"/api/tasks/{other_task['id']}/assign-data-lead",
        json={"lead_id": dlead_id},
        headers=h_admin,
    ).status_code == 200

    blocked = client.post(
        f"/api/tasks/{other_task['id']}/assign-data",
        json={"data_assignee_id": akhan_id},
        headers=h_data_lead,
    )
    assert blocked.status_code == 400

    # Resolve the error -> assignment blocking is lifted
    res_resolve = client.post(
        f"/api/tasks/{target['id']}/errors/{err_id}/resolve",
        headers=h_qa,
    )
    assert res_resolve.status_code == 200

    # Clean up test error & accuracy values
    from app.db import get_conn
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM task_errors WHERE id = %s", (err_id,))
            cur.execute("UPDATE update_tasks SET data_accuracy_pct = NULL, qa_accuracy_pct = NULL WHERE id = %s", (qa_target["id"],))
        conn.commit()

    # Monthly progress CSV includes zone sum, mistakes/comments, and accuracy headers
    csv_resp = client.get("/api/dashboard/monthly-progress/download?period=all_time", headers=h_admin)
    assert csv_resp.status_code == 200
    assert "Sum of City Zones" in csv_resp.text
    assert "Sum of Applied Zones" in csv_resp.text
    assert "Total Zones Covered" in csv_resp.text
    assert "Mistakes / Comments" in csv_resp.text
    assert "Accuracy (%)" in csv_resp.text


def test_db_qa_mistake_flag_and_workload_metrics():
    client = TestClient(app)
    h_admin = _login(client, "admin@zoning.local", os.environ["TEST_ADMIN_PASSWORD"])
    h_db = _login(client, "dbteam@zoning.local", os.environ["TEST_DB_PASSWORD"])
    h_data = _login(client, "akhan@zoning.local", os.environ["TEST_DATA_PASSWORD"])
    h_qa = _login(client, "tahmed@zoning.local", os.environ["TEST_QA_PASSWORD"])

    db_tasks = client.get("/api/tasks", headers=h_db).json()
    pending_db = next(t for t in db_tasks if not t["db_updated"])

    # Data team and QA team cannot call db-comment
    assert client.post(
        f"/api/tasks/{pending_db['id']}/db-comment",
        json={"notes": "Not allowed", "is_qa_mistake": False},
        headers=h_data,
    ).status_code == 403
    assert client.post(
        f"/api/tasks/{pending_db['id']}/db-comment",
        json={"notes": "Not allowed", "is_qa_mistake": True},
        headers=h_qa,
    ).status_code == 403

    # DB Team saves a general comment first -> qa_mistakes should remain 0
    assert client.post(
        f"/api/tasks/{pending_db['id']}/db-comment",
        json={"notes": "Checking attribute schema", "is_qa_mistake": False},
        headers=h_db,
    ).status_code == 200
    qa_w0 = next(w for w in client.get("/api/dashboard/stats", headers=h_admin).json()["qa_team_workload"] if w["name"] == "Tariq Ahmed")
    assert qa_w0["qa_mistakes"] == 0

    # DB Team flags Mark as QA Mistake -> qa_mistakes increments to 1
    assert client.post(
        f"/api/tasks/{pending_db['id']}/db-comment",
        json={"notes": "Missing projection file in QA package", "is_qa_mistake": True},
        headers=h_db,
    ).status_code == 200
    qa_w1 = next(w for w in client.get("/api/dashboard/stats", headers=h_admin).json()["qa_team_workload"] if w["name"] == "Tariq Ahmed")
    assert qa_w1["qa_mistakes"] == 1

    # QA Lead sees the flagged QA mistake on their visible task
    qa_task = next(t for t in client.get("/api/tasks", headers=h_qa).json() if t["id"] == pending_db["id"])
    assert qa_task["db_is_qa_mistake"] is True

    # DB Team returns task to QA with comment + QA Accuracy (%)
    ret_res = client.post(
        f"/api/tasks/{pending_db['id']}/db-return-qa",
        json={"comments": "Missing .prj file in QA package", "qa_accuracy_pct": 82.5},
        headers=h_db,
    )
    assert ret_res.status_code == 200
    ret_body = ret_res.json()
    assert ret_body["status"] == "ready_for_qa"
    assert ret_body["db_notes"] == "Missing .prj file in QA package"
    assert float(ret_body["qa_accuracy_pct"]) == 82.5
    assert ret_body["db_is_qa_mistake"] is True

    # Reset demo task back cleanly
    from app.db import get_conn
    with get_conn() as conn:
        conn.execute(
            "UPDATE update_tasks SET status = 'qa_completed', db_notes = NULL, db_is_qa_mistake = FALSE, qa_accuracy_pct = NULL WHERE id = %s",
            (pending_db["id"],),
        )
        conn.execute("DELETE FROM task_errors WHERE task_id = %s AND target_role = 'team_lead_qa'", (pending_db["id"],))


def test_change_type_and_nested_geom_zones_shp_import():
    import io, zipfile
    from app.db import get_conn

    client = TestClient(app)
    h_admin = _login(client, "admin@zoning.local", os.environ["TEST_ADMIN_PASSWORD"])
    h_data = _login(client, "akhan@zoning.local", os.environ["TEST_DATA_PASSWORD"])

    with get_conn() as conn:
        t_geom = conn.execute(
            "INSERT INTO update_tasks (city_id, reporting_month, status) VALUES ('101', '2026-12', 'monthly_required') RETURNING id"
        ).fetchone()["id"]
        t_zone = conn.execute(
            "INSERT INTO update_tasks (city_id, reporting_month, status) VALUES ('104', '2026-12', 'monthly_required') RETURNING id"
        ).fetchone()["id"]

    try:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            for ext in ("shp", "shx", "dbf"):
                zf.writestr(f"Big Cities 15-12-2026/Geom Change/tx_dallas/tx_dallas.{ext}", b"geom-data")
            zf.writestr("Big Cities 15-12-2026/Geom Change/tx_dallas/Overlays/tx_dallas_overlay.geojson", b"{}")
            for ext in ("shp", "shx", "dbf"):
                zf.writestr(f"Big Cities 15-12-2026/Zones Change/az_phoenix/Zoning/az_phoenix.{ext}", b"zone-data")
            zf.writestr("Big Cities 15-12-2026/Zones Change/az_phoenix/Overlay/az_phoenix_overlay_1.geojson", b"{}")

        resp = client.post(
            "/api/imports/shp-package",
            files={"file": ("Big_Cities_15-12-2026.zip", buf.getvalue(), "application/zip")},
            headers=h_admin,
        )
        assert resp.status_code == 200
        body = resp.json()
        assert len(body["matched"]) == 2

        tasks = client.get("/api/tasks?period=all_time", headers=h_admin).json()
        row_g = next(t for t in tasks if t["id"] == t_geom)
        row_z = next(t for t in tasks if t["id"] == t_zone)
        assert row_g["status"] == "shp_received" and row_g["change_type"] == "Geom"
        assert row_z["status"] == "shp_received" and row_z["change_type"] == "Zones"

        # Non-admin cannot patch change-type; Admin can set Geom & Zones
        assert client.patch(f"/api/tasks/{t_geom}/change-type", json={"change_type": "Zones"}, headers=h_data).status_code == 403
        r_upd = client.patch(f"/api/tasks/{t_geom}/change-type", json={"change_type": "Geom & Zones"}, headers=h_admin)
        assert r_upd.status_code == 200 and r_upd.json()["change_type"] == "Geom & Zones"
    finally:
        with get_conn() as conn:
            conn.execute("DELETE FROM update_tasks WHERE id IN (%s, %s)", (t_geom, t_zone))
