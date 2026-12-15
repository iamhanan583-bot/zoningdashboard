"""File and ZIP folder handling utilities for SHP packages and submissions."""

import hashlib
import io
import json
import re
import zipfile
from pathlib import Path
import psycopg

from ..config import settings

STATE_CITY_PATTERN = re.compile(r"^([a-zA-Z]{2})_(.+)$")
SHP_REQUIRED_SIDECARS = {".shp", ".shx", ".dbf"}


def parse_state_city(folder_name: str) -> tuple[str, str] | None:
    """Parse 'STATE_CITY' (e.g. 'tx_dallas' or 'tx_fort_worth') into ('TX', 'fort worth')."""
    clean = folder_name.strip().strip("/\\")
    match = STATE_CITY_PATTERN.match(clean)
    if not match:
        return None
    state = match.group(1).upper()
    city = match.group(2).replace("_", " ").strip()
    return state, city


def normalize_city_key(name: str) -> str:
    """Normalize a city name for resilient matching against master list."""
    return re.sub(r"[^a-z0-9]", "", name.lower())


def match_city_from_state_city(
    conn: psycopg.Connection,
    state: str,
    city_name: str,
) -> tuple[list[dict], str | None]:
    """Match a city by 2-letter state and normalized city name. Returns (matches, error_reason)."""
    rows = conn.execute(
        "SELECT city_id, city_name, county, state FROM cities WHERE UPPER(state) = UPPER(%s)",
        (state,),
    ).fetchall()
    target = normalize_city_key(city_name)
    matches = [dict(r) for r in rows if normalize_city_key(r["city_name"]) == target]
    if not matches:
        return [], "unmatched_folder"
    if len(matches) > 1:
        return matches, "ambiguous_match"
    return matches, None


def inspect_zip_bytes(data: bytes) -> tuple[list[str], str]:
    """Validate a ZIP archive in memory and return (file_manifest, sha256_hash)."""
    if not data:
        raise ValueError("Uploaded file is empty")
    max_bytes = settings.max_upload_mb * 1024 * 1024
    if len(data) > max_bytes:
        raise ValueError(f"File exceeds maximum size limit of {settings.max_upload_mb} MB")

    try:
        with zipfile.ZipFile(io.BytesIO(data), "r") as zf:
            bad = zf.testzip()
            if bad is not None:
                raise ValueError(f"Corrupted file inside ZIP: {bad}")
            manifest = [info.filename for info in zf.infolist() if not info.is_dir()]
    except zipfile.BadZipFile as exc:
        raise ValueError("Uploaded file is not a valid ZIP archive") from exc

    if not manifest:
        raise ValueError("ZIP archive contains no files")

    sha256 = hashlib.sha256(data).hexdigest()
    return manifest, sha256


def has_shp_components(manifest: list[str]) -> bool:
    """Check whether manifest includes at least .shp, .shx, and .dbf sidecars."""
    exts = {Path(item).suffix.lower() for item in manifest}
    return SHP_REQUIRED_SIDECARS.issubset(exts)


def save_task_zip(
    conn: psycopg.Connection,
    *,
    task_id: int,
    city_id: str,
    stage_type: str,
    original_folder_name: str,
    zip_bytes: bytes,
    uploaded_by: int | None,
) -> dict:
    """Persist a versioned ZIP package to disk and record metadata in task_files."""
    manifest, sha256 = inspect_zip_bytes(zip_bytes)

    row = conn.execute(
        "SELECT COALESCE(MAX(version_no), 0) AS max_ver FROM task_files WHERE task_id = %s AND stage_type = %s",
        (task_id, stage_type),
    ).fetchone()
    next_ver = int(row["max_ver"]) + 1

    # Mark older versions of this stage as not latest (preserving history)
    conn.execute(
        "UPDATE task_files SET is_latest = FALSE WHERE task_id = %s AND stage_type = %s",
        (task_id, stage_type),
    )

    safe_city = re.sub(r"[^a-zA-Z0-9_-]", "_", city_id)
    safe_folder = re.sub(r"[^a-zA-Z0-9_-]", "_", original_folder_name)
    rel_path = Path("cities") / safe_city / f"task_{task_id}" / f"{stage_type}_v{next_ver}" / f"{safe_folder}.zip"
    abs_path = settings.storage_dir / rel_path
    abs_path.parent.mkdir(parents=True, exist_ok=True)
    abs_path.write_bytes(zip_bytes)

    inserted = conn.execute(
        """
        INSERT INTO task_files (
            task_id, stage_type, version_no, original_folder_name,
            storage_path, file_size_bytes, sha256_hash, file_manifest,
            is_latest, uploaded_by
        )
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s::jsonb, TRUE, %s)
        RETURNING *
        """,
        (
            task_id,
            stage_type,
            next_ver,
            original_folder_name,
            str(rel_path).replace("\\", "/"),
            len(zip_bytes),
            sha256,
            json.dumps(manifest),
            uploaded_by,
        ),
    ).fetchone()
    return dict(inserted)
