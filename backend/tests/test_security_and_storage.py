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

