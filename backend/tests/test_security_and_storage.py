"""Isolated security, storage validation, CSV injection, and dashboard filter tests.

Does NOT touch any live/production database or rely on default production passwords.
"""

import importlib
import io
import zipfile
import jwt
import pytest
from fastapi.testclient import TestClient

import app.config as config_mod
from app.main import app
from app.routers.dashboard import _csv_safe, _validate_month
from app.security import (
    check_login_rate_limit,
    clear_failed_logins,
    create_access_token,
    hash_password,
    record_failed_login,
    validate_password_policy,
    verify_password,
)
from app.services.file_service import inspect_zip_bytes, sanitize_filename


def test_production_config_fails_on_weak_jwt_and_default_db(monkeypatch):
    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.setenv("JWT_SECRET_KEY", "dev-secret-change-in-production")
    monkeypatch.setenv("DATABASE_URL", "postgresql://postgres:postgres@localhost:5432/db")
    with pytest.raises(RuntimeError, match="JWT_SECRET_KEY"):
        importlib.reload(config_mod)

    monkeypatch.setenv("JWT_SECRET_KEY", "a" * 40)
    monkeypatch.setenv("DATABASE_URL", "postgresql://postgres:postgres@localhost:5432/db")
    with pytest.raises(RuntimeError, match="DATABASE_URL"):
        importlib.reload(config_mod)

    monkeypatch.setenv("APP_ENV", "development")
    monkeypatch.setenv("DATABASE_URL", "postgresql://app_user:StrongRandomPass99@db.example:5432/zoning")
    importlib.reload(config_mod)


def test_password_policy_and_pyjwt_token_version():
    with pytest.raises(Exception):
        validate_password_policy("short1!")
    validate_password_policy("Str0ngTestPass!2026")

    h = hash_password("Str0ngTestPass!2026")
    assert verify_password("Str0ngTestPass!2026", h) is True
    assert verify_password("WrongPassword!", h) is False

    tok = create_access_token(42, "admin", "Test Admin", token_version=3)
    import app.security as sec_mod
    payload = jwt.decode(tok, sec_mod.settings.jwt_secret_key, algorithms=["HS256"])
    assert payload["sub"] == "42"
    assert payload["tv"] == 3


def test_login_rate_limiting():
    key = "rate-limit-test@example.local"
    clear_failed_logins(key)
    for _ in range(5):
        record_failed_login(key)
    with pytest.raises(Exception) as exc_info:
        check_login_rate_limit(key)
    assert "429" in str(exc_info.value) or getattr(exc_info.value, "status_code", None) == 429
    clear_failed_logins(key)


def test_zip_validation_rejects_traversal_corrupt_and_oversize():
    # Corrupt ZIP
    with pytest.raises(ValueError, match="not a valid ZIP"):
        inspect_zip_bytes(b"not a zip file")

    # Empty ZIP
    with pytest.raises(ValueError, match="empty"):
        inspect_zip_bytes(b"")

    # Path traversal ../
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("../evil.shp", b"bad")
    with pytest.raises(ValueError, match="(?i)unsafe path"):
        inspect_zip_bytes(buf.getvalue())

    # Absolute path
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("/etc/passwd", b"bad")
    with pytest.raises(ValueError, match="(?i)unsafe path"):
        inspect_zip_bytes(buf.getvalue())

    # Valid ZIP succeeds with exact SHA-256
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("tx_dallas/zoning.shp", b"SHP_BYTES")
        zf.writestr("tx_dallas/zoning.shx", b"SHX_BYTES")
        zf.writestr("tx_dallas/zoning.dbf", b"DBF_BYTES")
    manifest, digest = inspect_zip_bytes(buf.getvalue())
    assert len(manifest) == 3
    assert len(digest) == 64


def test_sanitize_filename():
    assert ".." not in sanitize_filename("../../secret.zip")
    assert "/" not in sanitize_filename("a/b/c.zip")
    assert sanitize_filename("ok_city_101.zip") == "ok_city_101.zip"


def test_csv_formula_injection_neutralized_and_month_validated():
    assert _csv_safe("=CMD|' /C calc'!A0").startswith("'")
    assert _csv_safe("+SUM(A1:A2)").startswith("'")
    assert _csv_safe("-1+1").startswith("'")
    assert _csv_safe("@IMPORTXML()").startswith("'")
    assert _csv_safe("Dallas, TX") == "Dallas, TX"

    _validate_month("2026-12")
    with pytest.raises(Exception):
        _validate_month("2026-13")
    with pytest.raises(Exception):
        _validate_month("not-a-month")


def test_security_headers_and_health():
    client = TestClient(app)
    res = client.get("/api/health")
    assert res.status_code == 200
    assert res.json() == {"status": "ok"}
    assert res.headers.get("x-content-type-options") == "nosniff"
    assert res.headers.get("x-frame-options") == "DENY"
    assert "default-src 'self'" in (res.headers.get("content-security-policy") or "")
    assert res.headers.get("access-control-allow-origin") != "*"


def test_zip_rejects_symlink_entries():
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zi = zipfile.ZipInfo("tx_dallas/link.shp")
        zi.external_attr = (0o120777 << 16)
        zf.writestr(zi, b"/etc/passwd")
    with pytest.raises(ValueError, match="(?i)symlink"):
        inspect_zip_bytes(buf.getvalue())


def test_production_disables_api_docs(monkeypatch):
    import app.main as main_mod
    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.setenv("JWT_SECRET_KEY", "x" * 40)
    monkeypatch.setenv("DATABASE_URL", "postgresql://app_user:StrongRandomPass99@db.example:5432/zoning")
    importlib.reload(config_mod)
    reloaded = importlib.reload(main_mod)
    assert reloaded.app.docs_url is None
    assert reloaded.app.redoc_url is None
    assert reloaded.app.openapi_url is None
    # Restore dev config
    monkeypatch.setenv("APP_ENV", "development")
    importlib.reload(config_mod)
    importlib.reload(main_mod)


def test_team_management_create_link_and_deactivate_permissions():
    from app.routers.auth import create_user, update_user
    from app.schemas import CreateUserRequest, UpdateUserRequest
    from fastapi import HTTPException

    class FakeResult:
        def __init__(self, row=None):
            self._row = row

        def fetchone(self):
            return self._row

    class FakeConn:
        def __init__(self):
            self.seq = 2
            self.users = {
                1: {"id": 1, "name": "Admin", "email": "admin@test.local", "password_hash": "x", "role": "admin", "lead_id": None, "is_active": True, "token_version": 0, "created_at": "2026-01-01"},
            }

        def execute(self, sql, params=()):
            s = " ".join(sql.split())
            if "SELECT id FROM users WHERE LOWER(email)" in s:
                email = params[0].lower()
                for u in self.users.values():
                    if u["email"].lower() == email:
                        return FakeResult({"id": u["id"]})
                return FakeResult(None)
            if "SELECT id, role, is_active, lead_id FROM users WHERE id =" in s:
                u = self.users.get(params[0])
                return FakeResult(dict(u) if u else None)
            if "SELECT id, name, email, role, lead_id, is_active FROM users WHERE id =" in s:
                u = self.users.get(params[0])
                return FakeResult(dict(u) if u else None)
            if "SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin'" in s:
                cnt = sum(1 for u in self.users.values() if u["role"] == "admin" and u["is_active"] and u["id"] != params[0])
                return FakeResult({"cnt": cnt})
            if s.startswith("INSERT INTO users"):
                uid = self.seq
                self.seq += 1
                row = {"id": uid, "name": params[0], "email": params[1], "password_hash": params[2], "role": params[3], "lead_id": params[4], "is_active": True, "token_version": 0, "created_at": "2026-01-01"}
                self.users[uid] = row
                return FakeResult({k: v for k, v in row.items() if k not in ("password_hash", "token_version")})
            if s.startswith("UPDATE users SET"):
                uid = params[-1]
                u = self.users[uid]
                if "is_active = %s" in s:
                    u["is_active"] = False if "token_version = COALESCE(token_version, 0) + 1" in s else params[0]
                if "token_version = COALESCE(token_version, 0) + 1" in s:
                    u["token_version"] += 1
                if "name = %s" in s:
                    u["name"] = params[0]
                return FakeResult({k: v for k, v in u.items() if k not in ("password_hash", "token_version")})
            raise AssertionError(f"Unexpected SQL: {s}")

    conn = FakeConn()
    admin = conn.users[1]

    # Create all 3 Team Leads
    dl = create_user(CreateUserRequest(name="Data Lead", email="dl@t.local", password="StrongPass!2026", role="data_team_lead"), admin, conn)
    ql = create_user(CreateUserRequest(name="QA Lead", email="ql@t.local", password="StrongPass!2026", role="qa_team_lead"), admin, conn)
    bl = create_user(CreateUserRequest(name="DB Lead", email="bl@t.local", password="StrongPass!2026", role="db_team_lead"), admin, conn)
    assert dl["role"] == "data_team_lead" and ql["role"] == "qa_team_lead" and bl["role"] == "db_team_lead"

    # Lead cannot be linked to another Lead
    with pytest.raises(HTTPException) as e:
        create_user(CreateUserRequest(name="Bad Lead", email="badl@t.local", password="StrongPass!2026", role="qa_team_lead", lead_id=dl["id"]), admin, conn)
    assert e.value.status_code == 400

    # Wrong team Lead link MUST be rejected (Data Member linked to QA Lead)
    with pytest.raises(HTTPException) as e:
        create_user(CreateUserRequest(name="Bad Mem", email="badm@t.local", password="StrongPass!2026", role="data_team", lead_id=ql["id"]), admin, conn)
    assert e.value.status_code == 400

    # Create valid Members linked to their own Team Leads
    dm = create_user(CreateUserRequest(name="Data Mem", email="dm@t.local", password="StrongPass!2026", role="data_team", lead_id=dl["id"]), admin, conn)
    qm = create_user(CreateUserRequest(name="QA Mem", email="qm@t.local", password="StrongPass!2026", role="team_lead_qa", lead_id=ql["id"]), admin, conn)
    bm = create_user(CreateUserRequest(name="DB Mem", email="bm@t.local", password="StrongPass!2026", role="db_team", lead_id=bl["id"]), admin, conn)
    assert dm["lead_id"] == dl["id"] and qm["lead_id"] == ql["id"] and bm["lead_id"] == bl["id"]

    # Duplicate email rejected (409)
    with pytest.raises(HTTPException) as e:
        create_user(CreateUserRequest(name="Dup", email="dm@t.local", password="StrongPass!2026", role="data_team", lead_id=dl["id"]), admin, conn)
    assert e.value.status_code == 409

    # Admin cannot deactivate or demote themselves
    with pytest.raises(HTTPException) as e:
        update_user(1, UpdateUserRequest(is_active=False), admin, conn)
    assert e.value.status_code == 400
    with pytest.raises(HTTPException) as e:
        update_user(1, UpdateUserRequest(role="data_team"), admin, conn)
    assert e.value.status_code == 400

    # Deactivating a member bumps token_version (invalidates existing JWT immediately)
    prev_tv = conn.users[dm["id"]]["token_version"]
    updated = update_user(dm["id"], UpdateUserRequest(is_active=False), admin, conn)
    assert updated["is_active"] is False
    assert conn.users[dm["id"]]["token_version"] == prev_tv + 1


