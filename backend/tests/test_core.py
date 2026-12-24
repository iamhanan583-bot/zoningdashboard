import os
import pytest
"""Unit tests for core Zoning Data Workflow Dashboard utilities and API health."""

import io
import zipfile
from fastapi.testclient import TestClient

from app.main import app

pytestmark = pytest.mark.skipif(os.getenv('RUN_LIVE_DB_TESTS') != '1', reason='Live DB tests require RUN_LIVE_DB_TESTS=1 and TEST_*_PASSWORD env vars')
from app.security import create_access_token, hash_password, verify_password
from app.services.file_service import has_shp_components, inspect_zip_bytes, parse_state_city


def test_parse_state_city():
    assert parse_state_city("tx_dallas") == ("TX", "dallas")
    assert parse_state_city("tx_fort_worth") == ("TX", "fort worth")
    assert parse_state_city("invalidfolder") is None


def test_zip_inspection_and_shp_sidecars():
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("tx_dallas/zoning.shp", b"shp")
        zf.writestr("tx_dallas/zoning.shx", b"shx")
        zf.writestr("tx_dallas/zoning.dbf", b"dbf")
        zf.writestr("tx_dallas/metadata.csv", b"col1,col2\n1,2\n")

    manifest, sha = inspect_zip_bytes(buf.getvalue())
    assert len(manifest) == 4
    assert len(sha) == 64
    assert has_shp_components(manifest) is True


def test_password_and_jwt():
    h = hash_password("Secret@123")
    assert verify_password("Secret@123", h) is True
    assert verify_password("WrongPass", h) is False
    token = create_access_token(1, "admin", "System Admin")
    assert isinstance(token, str) and len(token) > 20


def test_health_endpoint():
    client = TestClient(app)
    resp = client.get("/api/health")
    assert resp.status_code == 200
    assert resp.json() == {"status": "ok"}


def test_role_download_permissions():
    client = TestClient(app)

    def login(email: str, pwd: str, portal: str) -> dict:
        r = client.post("/api/auth/login", json={"email": email, "password": pwd, "expected_role": portal})
        assert r.status_code == 200, r.text
        return {"Authorization": f"Bearer {r.json()['access_token']}"}

    h_admin = login("admin@zoning.local", os.environ["TEST_ADMIN_PASSWORD"], "admin")
    h_akhan = login("akhan@zoning.local", os.environ["TEST_DATA_PASSWORD"], "data_team")
    h_qa = login("tahmed@zoning.local", os.environ["TEST_QA_PASSWORD"], "team_lead_qa")
    h_db = login("dbteam@zoning.local", os.environ["TEST_DB_PASSWORD"], "db_team")

    admin_tasks = client.get("/api/tasks", headers=h_admin).json()
    akhan_tasks = client.get("/api/tasks", headers=h_akhan).json()
    qa_tasks = client.get("/api/tasks", headers=h_qa).json()
    db_tasks = client.get("/api/tasks", headers=h_db).json()

    t_with_sub = next(t for t in admin_tasks if t["submission_file_id"])
    t_with_qa = next(t for t in admin_tasks if t["qa_file_id"])
    assert client.get(f"/api/tasks/{t_with_sub['id']}/files/{t_with_sub['original_file_id']}/download", headers=h_admin).status_code == 200
    assert client.get(f"/api/tasks/{t_with_sub['id']}/files/{t_with_sub['submission_file_id']}/download", headers=h_admin).status_code == 200
    assert client.get(f"/api/tasks/{t_with_qa['id']}/files/{t_with_qa['qa_file_id']}/download", headers=h_admin).status_code == 200

    akhan_own = next(t for t in akhan_tasks if t["original_file_id"])
    assert client.get(f"/api/tasks/{akhan_own['id']}/files/{akhan_own['original_file_id']}/download", headers=h_akhan).status_code == 200
    akhan_qa = next((t for t in akhan_tasks if t["qa_file_id"]), None)
    if akhan_qa:
        assert client.get(f"/api/tasks/{akhan_qa['id']}/files/{akhan_qa['qa_file_id']}/download", headers=h_akhan).status_code == 403
    other_task = next(t for t in admin_tasks if t["data_assignee_id"] != akhan_own["data_assignee_id"] and t["original_file_id"])
    assert client.get(f"/api/tasks/{other_task['id']}/files/{other_task['original_file_id']}/download", headers=h_akhan).status_code == 403

    # 3. QA Lead downloads assigned QA submission (200) and is blocked from original_shp (403)
    qa_sub = next((t for t in qa_tasks if t["submission_file_id"]), None)
    if qa_sub is None:
        h_qa = login("qa3@zoning.local", os.environ["TEST_QA_PASSWORD"], "team_lead_qa")
        qa_tasks = client.get("/api/tasks", headers=h_qa).json()
        qa_sub = next(t for t in qa_tasks if t["submission_file_id"])
    assert client.get(f"/api/tasks/{qa_sub['id']}/files/{qa_sub['submission_file_id']}/download", headers=h_qa).status_code == 200
    assert client.get(f"/api/tasks/{qa_sub['id']}/files/{qa_sub['original_file_id']}/download", headers=h_qa).status_code == 403

    db_own = next(t for t in db_tasks if t["qa_file_id"])
    assert client.get(f"/api/tasks/{db_own['id']}/files/{db_own['qa_file_id']}/download", headers=h_db).status_code == 200
    assert client.get(f"/api/tasks/{t_with_sub['id']}/files/{t_with_sub['original_file_id']}/download", headers=h_db).status_code == 403
    assert client.get(f"/api/tasks/{t_with_sub['id']}/files/{t_with_sub['submission_file_id']}/download", headers=h_db).status_code == 403


def test_three_lead_handoff_flow_and_history():
    import io, zipfile
    def _make_zip(folder: str) -> bytes:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            zf.writestr(f"{folder}/zoning.shp", b"SHP")
            zf.writestr(f"{folder}/zoning.shx", b"SHX")
            zf.writestr(f"{folder}/zoning.dbf", b"DBF")
        return buf.getvalue()

    client = TestClient(app)

    def login(email: str, pwd: str, portal: str) -> dict:
        r = client.post("/api/auth/login", json={"email": email, "password": pwd, "expected_role": portal})
        assert r.status_code == 200, r.text
        return {"Authorization": f"Bearer {r.json()['access_token']}"}

    h_admin = login("admin@zoning.local", os.environ["TEST_ADMIN_PASSWORD"], "admin")
    h_dlead = login("datalead@zoning.local", os.environ["TEST_DATA_LEAD_PASSWORD"], "data_team_lead")
    h_dmem = login("data5@zoning.local", os.environ["TEST_DATA_PASSWORD"], "data_team")
    h_qlead = login("qalead@zoning.local", os.environ["TEST_QA_LEAD_PASSWORD"], "qa_team_lead")
    h_qmem = login("qa5@zoning.local", os.environ["TEST_QA_PASSWORD"], "team_lead_qa")
    h_blead = login("dblead@zoning.local", os.environ["TEST_DB_LEAD_PASSWORD"], "db_team_lead")
    h_bmem = login("dbteam@zoning.local", os.environ["TEST_DB_PASSWORD"], "db_team")

    dlead_id = client.get("/api/auth/me", headers=h_dlead).json()["id"]
    dmem_id = client.get("/api/auth/me", headers=h_dmem).json()["id"]
    qlead_id = client.get("/api/auth/me", headers=h_qlead).json()["id"]
    qmem_id = client.get("/api/auth/me", headers=h_qmem).json()["id"]
    blead_id = client.get("/api/auth/me", headers=h_blead).json()["id"]
    bmem_id = client.get("/api/auth/me", headers=h_bmem).json()["id"]

    # Create a clean task via Monthly CSV for city 108
    r_csv = client.post(
        "/api/imports/monthly-csv",
        data={"reporting_month": "2026-12"},
        files={"file": ("m.csv", b"City ID,City Name,County,State\n108,Atlanta,Fulton County,GA\n", "text/csv")},
        headers=h_admin,
    )
    assert r_csv.status_code == 200
    tasks = client.get("/api/tasks?search=108", headers=h_admin).json()
    tid = tasks[0]["id"]

    # 1. Admin -> Data Lead -> Data Member -> Data Lead -> Admin
    assert client.post(f"/api/tasks/{tid}/assign-data", json={"data_assignee_id": dmem_id}, headers=h_admin).status_code == 403
    assert client.post(f"/api/tasks/{tid}/assign-data-lead", json={"lead_id": dlead_id}, headers=h_admin).status_code == 200
    assert client.post(f"/api/tasks/{tid}/assign-data", json={"data_assignee_id": dmem_id}, headers=h_dlead).status_code == 200
    assert client.post(f"/api/tasks/{tid}/work-status", json={"action": "start_process"}, headers=h_dmem).status_code == 200
    assert client.post(
        f"/api/tasks/{tid}/submit-updated",
        files={"file": ("ga_atlanta.zip", _make_zip("ga_atlanta"), "application/zip")},
        headers=h_dmem,
    ).status_code == 200
    assert client.post(f"/api/tasks/{tid}/data-lead-send-admin", headers=h_dlead).status_code == 200

    # 2. Admin -> QA Lead -> QA Member -> QA Lead -> Admin
    assert client.post(f"/api/tasks/{tid}/assign-qa", json={"qa_assignee_id": qmem_id}, headers=h_admin).status_code == 403
    assert client.post(f"/api/tasks/{tid}/assign-qa-lead", json={"lead_id": qlead_id}, headers=h_admin).status_code == 200
    assert client.post(f"/api/tasks/{tid}/assign-qa", json={"qa_assignee_id": qmem_id}, headers=h_qlead).status_code == 200
    assert client.post(
        f"/api/tasks/{tid}/qa-approve",
        files={"file": ("ga_atlanta_qa.zip", _make_zip("ga_atlanta"), "application/zip")},
        headers=h_qmem,
    ).status_code == 200
    assert client.post(f"/api/tasks/{tid}/qa-lead-send-admin", headers=h_qlead).status_code == 200

    # 3. Admin -> DB Lead -> DB Member -> DB Lead -> Admin
    assert client.post(f"/api/tasks/{tid}/assign-db-lead", json={"lead_id": blead_id}, headers=h_admin).status_code == 200
    assert client.post(f"/api/tasks/{tid}/assign-db", json={"db_assignee_id": bmem_id}, headers=h_blead).status_code == 200
    assert client.post(f"/api/tasks/{tid}/db-confirm", json={"notes": "DB live"}, headers=h_bmem).status_code == 200
    assert client.post(f"/api/tasks/{tid}/db-lead-send-admin", headers=h_blead).status_code == 200

    # Verify full handoff history trail
    hist = client.get(f"/api/tasks/{tid}/history", headers=h_admin).json()
    labels = [h["metadata"]["label"] for h in hist if h["event_type"] == "handoff"]
    assert labels == [
        "Admin to Data Lead",
        "Data Lead to Data Member",
        "Data Member to Data Lead",
        "Data Lead to Admin",
        "Admin to QA Lead",
        "QA Lead to QA Member",
        "QA Member to QA Lead",
        "QA Lead to Admin",
        "Admin to Database Lead",
        "Database Lead to Database Member",
        "Database Member to Database Lead",
        "Database Lead to Admin",
    ]
    for h in [x for x in hist if x["event_type"] == "handoff"]:
        assert h["metadata"]["from_user_name"] and h["metadata"]["to_user_name"] and h["created_at"]

    # Cleanup test task
    from app.db import get_conn
    with get_conn() as conn:
        conn.execute("DELETE FROM update_tasks WHERE id = %s", (tid,))
        conn.commit()
