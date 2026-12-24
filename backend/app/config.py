"""Application configuration loaded from environment variables."""

from pathlib import Path
from pydantic_settings import BaseSettings, SettingsConfigDict

BASE_DIR = Path(__file__).resolve().parent.parent

_WEAK_JWT_DEFAULTS = {
    "",
    "dev-secret-change-in-production",
    "change-me",
    "secret",
    "replace-with-a-long-random-secret-key",
}


class Settings(BaseSettings):
    app_env: str = "development"
    database_url: str = ""
    jwt_secret_key: str = ""
    access_token_expire_minutes: int = 720
    storage_dir: Path = BASE_DIR.parent / "storage"
    storage_bucket: str = "zoning-task-files"
    cors_origins: str = "http://localhost:8000,http://127.0.0.1:8000"
    google_credentials_path: str = ""
    google_sheet_id: str = ""
    google_sheet_tab: str = "Sheet1"
    google_sheet_sync_interval_minutes: int = 30
    max_upload_mb: int = 100
    zip_max_entries: int = 5000
    zip_max_single_uncompressed_mb: int = 200
    zip_max_total_uncompressed_mb: int = 500
    zip_max_compression_ratio: int = 100
    min_password_length: int = 12
    login_max_attempts: int = 5
    login_lockout_seconds: int = 900

    model_config = SettingsConfigDict(
        env_file=str(BASE_DIR / ".env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip() and o.strip() != "*"]


settings = Settings()

if settings.app_env.lower() == "production":
    if settings.jwt_secret_key.strip() in _WEAK_JWT_DEFAULTS or len(settings.jwt_secret_key.strip()) < 32:
        raise RuntimeError(
            "PRODUCTION SECURITY ERROR: JWT_SECRET_KEY must be set to a random value of at least 32 characters."
        )
    if not settings.database_url.strip() or "postgres:postgres@" in settings.database_url:
        raise RuntimeError(
            "PRODUCTION SECURITY ERROR: DATABASE_URL must be explicitly set without default credentials."
        )
elif not settings.jwt_secret_key.strip():
    import secrets
    settings.jwt_secret_key = secrets.token_urlsafe(48)

settings.storage_dir.mkdir(parents=True, exist_ok=True)
