"""Application configuration loaded from environment variables."""

from pathlib import Path
from pydantic_settings import BaseSettings, SettingsConfigDict

BASE_DIR = Path(__file__).resolve().parent.parent


class Settings(BaseSettings):
    database_url: str = "postgresql://postgres:postgres@localhost:5432/zoning_dashboard"
    jwt_secret_key: str = "dev-secret-change-in-production"
    access_token_expire_minutes: int = 720
    storage_dir: Path = BASE_DIR.parent / "storage"
    google_credentials_path: str = ""
    google_sheet_id: str = ""
    google_sheet_tab: str = "Sheet1"
    google_sheet_sync_interval_minutes: int = 30
    max_upload_mb: int = 500

    model_config = SettingsConfigDict(
        env_file=str(BASE_DIR / ".env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )


settings = Settings()
settings.storage_dir.mkdir(parents=True, exist_ok=True)
