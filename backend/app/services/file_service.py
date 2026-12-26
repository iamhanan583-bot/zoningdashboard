"""File and ZIP folder handling utilities with strict security validation."""

import hashlib
import io
import json
import re
import stat
import uuid
import zipfile
from pathlib import Path, PurePosixPath
import psycopg

from ..config import settings

STATE_CITY_PATTERN = re.compile(r"^([a-zA-Z]{2})_(.+)$")
SHP_REQUIRED_SIDECARS = {".shp", ".shx", ".dbf"}


def sanitize_filename(name: str, default: str = "package.zip") -> str:
    clean = (name or "").replace("\\", "/").split("/")[-1].strip().replace("..", "")
    clean = re.sub(r"[^a-zA-Z0-9._-]", "_", clean)
    clean = clean.strip("._ ") or default
    return clean[:120]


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


def _is_unsafe_zip_path(name: str) -> bool:
    norm = name.replace("\\", "/")
    if norm.startswith("/") or re.match(r"^[a-zA-Z]:", norm):
        return True
    parts = PurePosixPath(norm).parts
    return ".." in parts


def inspect_zip_bytes(data: bytes) -> tuple[list[str], str]:
    """Validate a ZIP archive against corruption, encryption, traversal, and ZIP bombs."""
    if not data:
        raise ValueError("Uploaded file is empty")
    max_bytes = settings.max_upload_mb * 1024 * 1024
    if len(data) > max_bytes:
        raise ValueError(f"File exceeds maximum size limit of {settings.max_upload_mb} MB")

    max_single = settings.zip_max_single_uncompressed_mb * 1024 * 1024
    max_total = settings.zip_max_total_uncompressed_mb * 1024 * 1024
    max_ratio = settings.zip_max_compression_ratio

    try:
        with zipfile.ZipFile(io.BytesIO(data), "r") as zf:
            infos = zf.infolist()
            if len(infos) > settings.zip_max_entries:
                raise ValueError(f"ZIP archive contains too many entries (limit {settings.zip_max_entries})")

            total_uncompressed = 0
            manifest: list[str] = []
            for info in infos:
                if _is_unsafe_zip_path(info.filename):
                    raise ValueError(f"Unsafe path in ZIP archive: {info.filename}")
                if stat.S_ISLNK(info.external_attr >> 16):
                    raise ValueError(f"Symlink entry in ZIP archive is not allowed: {info.filename}")
                if info.flag_bits & 0x1:
                    raise ValueError(f"Encrypted ZIP entry is not allowed: {info.filename}")
                if info.is_dir():
                    continue
                if info.file_size > max_single:
                    raise ValueError(f"File inside ZIP exceeds max uncompressed size: {info.filename}")
                total_uncompressed += info.file_size
                if total_uncompressed > max_total:
                    raise ValueError("ZIP archive exceeds maximum total uncompressed size (ZIP bomb protection)")
                if info.compress_size > 0 and (info.file_size / info.compress_size) > max_ratio:
                    raise ValueError(f"Suspicious compression ratio detected in ZIP entry: {info.filename}")
                manifest.append(info.filename)

            bad = zf.testzip()
            if bad is not None:
                raise ValueError(f"Corrupted file inside ZIP: {bad}")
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
    """Validate and atomically persist a versioned ZIP package to disk and task_files."""
    manifest, sha256 = inspect_zip_bytes(zip_bytes)

    # Row-level lock prevents concurrent uploads on the same task from colliding on version_no
    conn.execute("SELECT id FROM update_tasks WHERE id = %s FOR UPDATE", (task_id,))
    row = conn.execute(
        "SELECT COALESCE(MAX(version_no), 0) AS max_ver FROM task_files WHERE task_id = %s AND stage_type = %s",
        (task_id, stage_type),
    ).fetchone()
    next_ver = int(row["max_ver"]) + 1

    safe_city = re.sub(r"[^a-zA-Z0-9_-]", "_", city_id)
    safe_folder = sanitize_filename(original_folder_name, default=f"task_{task_id}")
    if not safe_folder.lower().endswith(".zip"):
        safe_folder = f"{safe_folder}.zip"
    nonce = uuid.uuid4().hex[:8]
    rel_path = Path("cities") / safe_city / f"task_{task_id}" / f"{stage_type}_v{next_ver}_{nonce}" / safe_folder
    abs_path = (settings.storage_dir / rel_path).resolve()
    if settings.storage_dir.resolve() not in abs_path.parents:
        raise ValueError("Invalid storage destination path")

    abs_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = abs_path.with_suffix(".zip.tmp")
    tmp_path.write_bytes(zip_bytes)
    tmp_path.replace(abs_path)

    try:
        conn.execute(
            "UPDATE task_files SET is_latest = FALSE WHERE task_id = %s AND stage_type = %s AND is_latest = TRUE",
            (task_id, stage_type),
        )
        inserted = conn.execute(
            """
            INSERT INTO task_files (
                task_id, stage_type, version_no, original_folder_name,
                storage_bucket, storage_path, file_size_bytes, sha256_hash, file_manifest,
                is_latest, uploaded_by
            )
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, TRUE, %s)
            RETURNING *
            """,
            (
                task_id,
                stage_type,
                next_ver,
                original_folder_name,
                settings.storage_bucket,
                str(rel_path).replace("\\", "/"),
                len(zip_bytes),
                sha256,
                json.dumps(manifest),
                uploaded_by,
            ),
        ).fetchone()
    except Exception:
        if abs_path.exists():
            abs_path.unlink(missing_ok=True)
        raise

    return dict(inserted)
