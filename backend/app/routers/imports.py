"""Monthly CSV import and SHP parent-folder ingestion endpoints."""

import csv
import io
import re
import zipfile
from collections import defaultdict
from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
import psycopg

from .cities import _normalize_overlay
from ..audit import log_event, log_exception
from ..db import get_db
from ..security import get_current_user, require_roles
from ..services.file_service import (
    has_shp_components,
    match_city_from_state_city,
    parse_state_city,
    save_task_zip,
)

router = APIRouter(prefix="/api/imports", tags=["imports"])


@router.get("/history")
def list_import_history(
    _: dict = Depends(require_roles("admin")),
    conn: psycopg.Connection = Depends(get_db),
):
    rows = conn.execute(
        """
        SELECT mi.*, u.name AS uploaded_by_name
        FROM monthly_imports mi
        LEFT JOIN users u ON u.id = mi.uploaded_by
        ORDER BY mi.uploaded_at DESC
        LIMIT 50
        """
    ).fetchall()
    return [dict(r) for r in rows]


@router.post("/monthly-csv")
async def upload_monthly_csv(
    reporting_month: str = Form(..., description="Format YYYY-MM"),
    file: UploadFile = File(...),
    user: dict = Depends(require_roles("admin")),
    conn: psycopg.Connection = Depends(get_db),
):
    if not re.match(r"^\d{4}-(0[1-9]|1[0-2])$", reporting_month):
        raise HTTPException(status_code=400, detail="reporting_month must be a valid YYYY-MM value")

    raw = (await file.read()).decode("utf-8-sig", errors="replace")
    reader = csv.DictReader(io.StringIO(raw))
    if not reader.fieldnames:
        raise HTTPException(status_code=400, detail="CSV file is empty or missing headers")

    col_map = {c.strip().lower().replace("_", " "): c for c in reader.fieldnames}
    id_col = col_map.get("city id") or col_map.get("cityid")
    name_col = col_map.get("city name") or col_map.get("city")
    county_col = col_map.get("county")
    state_col = col_map.get("state")
    overlay_col = col_map.get("overlay") or col_map.get("overlay status")

    if not id_col:
        raise HTTPException(status_code=400, detail="Monthly CSV must contain a 'City ID' column")

    batch = conn.execute(
        """
        INSERT INTO monthly_imports (reporting_month, source_filename, uploaded_by)
        VALUES (%s, %s, %s)
        RETURNING id
        """,
        (reporting_month, file.filename or "monthly.csv", user["id"]),
    ).fetchone()
    import_id = batch["id"]

    total_rows = 0
    created_count = 0
    flagged_count = 0
    skipped_duplicates = 0
    seen_in_csv: dict[str, int] = defaultdict(int)
    created_tasks = []

    for idx, row in enumerate(reader, start=2):
        total_rows += 1
        city_id = (row.get(id_col) or "").strip()
        city_name = (row.get(name_col) or "").strip() if name_col else ""
        county = (row.get(county_col) or "").strip() if county_col else ""
        state = (row.get(state_col) or "").strip().upper() if state_col else ""
        overlay_raw = (row.get(overlay_col) or "").strip() if overlay_col else ""

        if not city_id:
            flagged_count += 1
            log_exception(
                conn,
                source_type="monthly_csv",
                error_reason="missing_city_id",
                reference_id=str(import_id),
                raw_identifier=f"Row {idx}: {city_name}, {state}",
                details={"row": idx, "city_name": city_name, "county": county, "state": state},
            )
            continue

        master = conn.execute(
            "SELECT city_id, city_name, state FROM cities WHERE city_id = %s",
            (city_id,),
        ).fetchone()
        if not master:
            flagged_count += 1
            log_exception(
                conn,
                source_type="monthly_csv",
                error_reason="city_id_not_in_master",
                reference_id=str(import_id),
                raw_identifier=city_id,
                details={"row": idx, "city_name": city_name, "county": county, "state": state},
            )
            continue

        if overlay_raw:
            conn.execute(
                "UPDATE cities SET overlay_status = %s, updated_at = NOW() WHERE city_id = %s",
                (_normalize_overlay(overlay_raw), city_id),
            )

        seen_in_csv[city_id] += 1
        if seen_in_csv[city_id] > 1:
            skipped_duplicates += 1
            flagged_count += 1
            log_exception(
                conn,
                source_type="monthly_csv",
                error_reason="duplicate_row_in_csv",
                reference_id=str(import_id),
                raw_identifier=city_id,
                details={
                    "row": idx,
                    "occurrence": seen_in_csv[city_id],
                    "note": "Skipped duplicate row within the same monthly CSV",
                },
            )
            continue

        existing_task = conn.execute(
            """
            SELECT id FROM update_tasks
            WHERE city_id = %s AND reporting_month = %s
            LIMIT 1
            """,
            (city_id, reporting_month),
        ).fetchone()
        if existing_task:
            skipped_duplicates += 1
            log_exception(
                conn,
                source_type="monthly_csv",
                error_reason="duplicate_monthly_task_skipped",
                reference_id=str(import_id),
                raw_identifier=city_id,
                details={
                    "row": idx,
                    "existing_task_id": existing_task["id"],
                    "reporting_month": reporting_month,
                    "note": "Task already exists for this city and reporting month",
                },
            )
            continue

        task = conn.execute(
            """
            INSERT INTO update_tasks (city_id, import_id, reporting_month, status)
            VALUES (%s, %s, %s, 'monthly_required')
            RETURNING id, city_id, reporting_month, status, created_at
            """,
            (city_id, import_id, reporting_month),
        ).fetchone()
        created_count += 1
        created_tasks.append(dict(task))

        log_event(
            conn,
            task_id=task["id"],
            city_id=city_id,
            actor_id=user["id"],
            event_type="monthly_task_created",
            new_value="monthly_required",
            metadata={"reporting_month": reporting_month, "filename": file.filename, "row": idx},
        )

    conn.execute(
        """
        UPDATE monthly_imports
        SET total_rows = %s, valid_tasks_created = %s, flagged_count = %s
        WHERE id = %s
        """,
        (total_rows, created_count, flagged_count, import_id),
    )

    return {
        "import_id": import_id,
        "reporting_month": reporting_month,
        "total_rows": total_rows,
        "tasks_created": created_count,
        "skipped_duplicates": skipped_duplicates,
        "flagged_count": flagged_count,
        "tasks": created_tasks,
    }


@router.post("/shp-package")
async def upload_shp_parent_zip(
    file: UploadFile = File(..., description="Parent ZIP containing STATE_CITY subfolders (or single city ZIP)"),
    mapping_csv: UploadFile | None = File(default=None, description="Optional CSV with City ID / folder mapping"),
    target_task_id: int | None = Form(default=None, description="Optional explicit task_id for single city upload"),
    user: dict = Depends(require_roles("admin")),
    conn: psycopg.Connection = Depends(get_db),
):
    """Scan a parent ZIP of STATE_CITY subfolders, match cities, and mark open tasks as SHP Received (PURPLE)."""
    raw_bytes = await file.read()
    try:
        with zipfile.ZipFile(io.BytesIO(raw_bytes), "r") as parent_zf:
            all_names = [i for i in parent_zf.infolist() if not i.is_dir()]
            if not all_names:
                raise HTTPException(status_code=400, detail="ZIP archive is empty")

            # Optional CSV mapping (folder -> city_id)
            csv_city_map: dict[str, str] = {}
            if mapping_csv is not None:
                csv_text = (await mapping_csv.read()).decode("utf-8-sig", errors="replace")
                csv_reader = csv.DictReader(io.StringIO(csv_text))
                if csv_reader.fieldnames:
                    cmap = {c.strip().lower().replace("_", " "): c for c in csv_reader.fieldnames}
                    cid_col = cmap.get("city id") or cmap.get("cityid")
                    st_col = cmap.get("state")
                    ct_col = cmap.get("city name") or cmap.get("city")
                    fld_col = cmap.get("folder") or cmap.get("folder name")
                    for r in csv_reader:
                        cid = (r.get(cid_col) or "").strip() if cid_col else ""
                        if not cid:
                            continue
                        if fld_col and r.get(fld_col):
                            csv_city_map[r[fld_col].strip().lower()] = cid
                        elif st_col and ct_col and r.get(st_col) and r.get(ct_col):
                            key = f"{r[st_col].strip().lower()}_{r[ct_col].strip().lower().replace(' ', '_')}"
                            csv_city_map[key] = cid

            # Group archive entries by STATE_CITY folder (supports flat, single-wrapper, or Geom Change / Zones Change nested folders)
            grouped: dict[str, list[zipfile.ZipInfo]] = defaultdict(list)
            folder_change_types: dict[str, set[str]] = defaultdict(set)

            for info in all_names:
                parts = [p for p in info.filename.replace("\\", "/").split("/") if p]
                if len(parts) <= 1:
                    folder_stem = (file.filename or "upload").rsplit(".", 1)[0]
                    grouped[folder_stem].append(info)
                    continue

                dir_parts = parts[:-1]
                city_folder = None
                detected_type = None
                for seg in dir_parts:
                    low = seg.lower().strip()
                    if "geom" in low:
                        detected_type = "Geom"
                    elif "zone" in low and low != "zoning":
                        detected_type = "Zones"
                    if city_folder is None and (low in csv_city_map or parse_state_city(seg)):
                        city_folder = seg

                if city_folder is None:
                    # Fallback for invalid folder naming logging
                    city_folder = dir_parts[1] if len(dir_parts) >= 2 and not parse_state_city(dir_parts[0]) else dir_parts[0]

                grouped[city_folder].append(info)
                if detected_type:
                    folder_change_types[city_folder].add(detected_type)

            matched_results = []
            flagged_results = []
            skipped_duplicates = []

            for folder_name, infos in grouped.items():
                city_id = csv_city_map.get(folder_name.lower())
                if not city_id:
                    parsed = parse_state_city(folder_name)
                    if not parsed:
                        log_exception(
                            conn,
                            source_type="shp_folder_scan",
                            error_reason="invalid_folder_naming",
                            raw_identifier=folder_name,
                            details={"expected": "STATE_CITY (e.g. tx_dallas)"},
                        )
                        flagged_results.append({"folder": folder_name, "reason": "invalid_folder_naming"})
                        continue

                    state, city_name = parsed
                    matches, err = match_city_from_state_city(conn, state, city_name)
                    if err:
                        log_exception(
                            conn,
                            source_type="shp_folder_scan",
                            error_reason=err,
                            raw_identifier=folder_name,
                            details={"state": state, "city_name": city_name, "candidates": matches},
                        )
                        flagged_results.append({"folder": folder_name, "reason": err})
                        continue
                    city_id = matches[0]["city_id"]

                # Find target task (explicit or oldest open monthly_required/shp_received task)
                if target_task_id and len(grouped) == 1:
                    task = conn.execute(
                        "SELECT * FROM update_tasks WHERE id = %s AND city_id = %s",
                        (target_task_id, city_id),
                    ).fetchone()
                else:
                    task = conn.execute(
                        """
                        SELECT * FROM update_tasks
                        WHERE city_id = %s AND status = 'monthly_required'
                        ORDER BY created_at ASC, id ASC
                        LIMIT 1
                        """,
                        (city_id,),
                    ).fetchone()
                    if not task:
                        # Check if already shp_received (for intentional new version vs duplicate)
                        task = conn.execute(
                            """
                            SELECT * FROM update_tasks
                            WHERE city_id = %s AND status = 'shp_received'
                            ORDER BY created_at ASC, id ASC
                            LIMIT 1
                            """,
                            (city_id,),
                        ).fetchone()

                if not task:
                    log_exception(
                        conn,
                        source_type="shp_folder_scan",
                        error_reason="no_open_monthly_task",
                        reference_id=city_id,
                        raw_identifier=folder_name,
                    )
                    flagged_results.append({"folder": folder_name, "city_id": city_id, "reason": "no_open_monthly_task"})
                    continue

                # Build clean city ZIP preserving internal structure
                buf = io.BytesIO()
                with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as city_zf:
                    for info in infos:
                        city_zf.writestr(info.filename, parent_zf.read(info.filename))
                city_zip_bytes = buf.getvalue()

                # Check duplicate receipt by SHA256
                import hashlib
                digest = hashlib.sha256(city_zip_bytes).hexdigest()
                dup = conn.execute(
                    """
                    SELECT id FROM task_files
                    WHERE task_id = %s AND stage_type = 'original_shp' AND sha256_hash = %s
                    """,
                    (task["id"], digest),
                ).fetchone()
                if dup:
                    skipped_duplicates.append({"folder": folder_name, "task_id": task["id"], "city_id": city_id})
                    continue

                saved = save_task_zip(
                    conn,
                    task_id=task["id"],
                    city_id=city_id,
                    stage_type="original_shp",
                    original_folder_name=folder_name,
                    zip_bytes=city_zip_bytes,
                    uploaded_by=user["id"],
                )

                shp_ok = has_shp_components(saved["file_manifest"])
                ctypes = folder_change_types.get(folder_name, set())
                new_ctype = "Geom & Zones" if ctypes == {"Geom", "Zones"} else (next(iter(ctypes)) if ctypes else None)
                if new_ctype and task.get("change_type") and task["change_type"] != new_ctype:
                    new_ctype = "Geom & Zones"

                if task["status"] == "monthly_required":
                    conn.execute(
                        """
                        UPDATE update_tasks
                        SET status = 'shp_received',
                            shp_received_at = NOW(),
                            change_type = COALESCE(%s, change_type),
                            updated_at = NOW()
                        WHERE id = %s
                        """,
                        (new_ctype, task["id"]),
                    )
                    log_event(
                        conn,
                        task_id=task["id"],
                        city_id=city_id,
                        actor_id=user["id"],
                        event_type="shp_received",
                        old_value="monthly_required",
                        new_value="shp_received",
                        metadata={"folder": folder_name, "file_id": saved["id"], "has_shp_sidecars": shp_ok, "change_type": new_ctype},
                    )
                elif new_ctype:
                    conn.execute(
                        "UPDATE update_tasks SET change_type = %s, updated_at = NOW() WHERE id = %s",
                        (new_ctype, task["id"]),
                    )
                else:
                    log_event(
                        conn,
                        task_id=task["id"],
                        city_id=city_id,
                        actor_id=user["id"],
                        event_type="shp_new_version_uploaded",
                        metadata={"folder": folder_name, "version": saved["version_no"], "file_id": saved["id"]},
                    )

                matched_results.append(
                    {
                        "folder": folder_name,
                        "city_id": city_id,
                        "task_id": task["id"],
                        "version": saved["version_no"],
                        "has_shp_sidecars": shp_ok,
                    }
                )

            return {
                "matched": matched_results,
                "flagged": flagged_results,
                "skipped_duplicates": skipped_duplicates,
            }
    except zipfile.BadZipFile as exc:
        raise HTTPException(status_code=400, detail="Uploaded file must be a valid .zip archive") from exc
