"""Unit tests for core Zoning Data Workflow Dashboard utilities and API health."""

import io
import zipfile
from fastapi.testclient import TestClient

from app.main import app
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

    h_admin = login("admin@zoning.local", "Admin@123", "admin")
    h_akhan = login("akhan@zoning.local", "Data@123", "data_team")
    h_qa = login("tahmed@zoning.local", "Qa@12345", "team_lead_qa")
    h_db = login("dbteam@zoning.local", "Db@12345", "db_team")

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
        h_qa = login("qa3@zoning.local", "Qa3@12345", "team_lead_qa")
        qa_tasks = client.get("/api/tasks", headers=h_qa).json()
        qa_sub = next(t for t in qa_tasks if t["submission_file_id"])
    assert client.get(f"/api/tasks/{qa_sub['id']}/files/{qa_sub['submission_file_id']}/download", headers=h_qa).status_code == 200
    assert client.get(f"/api/tasks/{qa_sub['id']}/files/{qa_sub['original_file_id']}/download", headers=h_qa).status_code == 403

    db_own = next(t for t in db_tasks if t["qa_file_id"])
    assert client.get(f"/api/tasks/{db_own['id']}/files/{db_own['qa_file_id']}/download", headers=h_db).status_code == 200
    assert client.get(f"/api/tasks/{t_with_sub['id']}/files/{t_with_sub['original_file_id']}/download", headers=h_db).status_code == 403
