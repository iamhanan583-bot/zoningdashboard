"""Google Sheets Modified Date synchronization service."""

from datetime import date, datetime
from pathlib import Path
import psycopg

from ..audit import log_event, log_exception
from ..config import settings


def _parse_date(val: str) -> date | None:
    raw = (val or "").strip()
    if not raw:
        return None
    for fmt in ("%Y-%m-%d", "%m/%d/%Y", "%m/%d/%y", "%m-%d-%Y", "%d-%b-%Y", "%b %d, %Y", "%Y/%m/%d", "%Y-%m-%d %H:%M:%S"):
        try:
            return datetime.strptime(raw, fmt).date()
        except ValueError:
            continue
    return None


def get_sheet_settings(conn: psycopg.Connection) -> dict:
    rows = conn.execute(
        "SELECT key, value FROM app_settings WHERE key IN ('google_sheet_id', 'google_sheet_tab', 'google_sheet_sync_interval_minutes')"
    ).fetchall()
    data = {r["key"]: r["value"] for r in rows}
    return {
        "google_sheet_id": data.get("google_sheet_id") or settings.google_sheet_id,
        "google_sheet_tab": data.get("google_sheet_tab") or settings.google_sheet_tab or "Sheet1",
        "google_sheet_sync_interval_minutes": int(
            data.get("google_sheet_sync_interval_minutes") or settings.google_sheet_sync_interval_minutes or 30
        ),
    }


def sync_google_sheet(conn: psycopg.Connection, synced_by: int | None = None) -> dict:
    """Sync Modified Dates from the configured Google Sheet into the cities table by City ID."""
    cfg = get_sheet_settings(conn)
    sheet_id = cfg["google_sheet_id"]
    tab_name = cfg["google_sheet_tab"]
    creds_path = settings.google_credentials_path

    if not sheet_id or not creds_path or not Path(creds_path).exists():
        msg = "Google Sheet ID or Service Account credentials JSON is not configured"
        run = conn.execute(
            """
            INSERT INTO google_sheet_sync_runs (status, cities_checked, dates_updated, errors_count, error_message, synced_by)
            VALUES ('failed', 0, 0, 1, %s, %s)
            RETURNING *
            """,
            (msg, synced_by),
        ).fetchone()
        return dict(run)

    try:
        import gspread
        from google.oauth2.service_account import Credentials

        scopes = ["https://www.googleapis.com/auth/spreadsheets.readonly"]
        creds = Credentials.from_service_account_file(creds_path, scopes=scopes)
        client = gspread.authorize(creds)
        ws = client.open_by_key(sheet_id).worksheet(tab_name)
        records = ws.get_all_records()
    except Exception as exc:
        run = conn.execute(
            """
            INSERT INTO google_sheet_sync_runs (status, cities_checked, dates_updated, errors_count, error_message, synced_by)
            VALUES ('failed', 0, 0, 1, %s, %s)
            RETURNING *
            """,
            (str(exc), synced_by),
        ).fetchone()
        return dict(run)

    cities_checked = 0
    dates_updated = 0
    errors_count = 0
    seen_ids: set[str] = set()

    for idx, row in enumerate(records, start=2):
        lowered = {str(k).strip().lower().replace("_", " "): str(v) for k, v in row.items()}
        city_id = (lowered.get("city id") or lowered.get("cityid") or "").strip()
        mod_raw = (lowered.get("modified date") or lowered.get("modified") or "").strip()

        if not city_id:
            errors_count += 1
            log_exception(
                conn,
                source_type="google_sheet_sync",
                error_reason="missing_city_id",
                raw_identifier=f"Sheet row {idx}",
                details={"row": idx},
            )
            continue

        if city_id in seen_ids:
            errors_count += 1
            log_exception(
                conn,
                source_type="google_sheet_sync",
                error_reason="duplicate_city_id_in_sheet",
                reference_id=city_id,
                raw_identifier=city_id,
                details={"row": idx},
            )
            continue
        seen_ids.add(city_id)

        city = conn.execute(
            "SELECT city_id, latest_modified_date FROM cities WHERE city_id = %s",
            (city_id,),
        ).fetchone()
        if not city:
            errors_count += 1
            log_exception(
                conn,
                source_type="google_sheet_sync",
                error_reason="city_id_not_in_master",
                reference_id=city_id,
                raw_identifier=city_id,
                details={"row": idx},
            )
            continue

        cities_checked += 1
        parsed_date = _parse_date(mod_raw)
        if mod_raw and parsed_date is None:
            errors_count += 1
            log_exception(
                conn,
                source_type="google_sheet_sync",
                error_reason="invalid_modified_date",
                reference_id=city_id,
                raw_identifier=mod_raw,
                details={"row": idx},
            )
            continue

        prev_date = city["latest_modified_date"]
        if parsed_date != prev_date:
            conn.execute(
                """
                UPDATE cities
                SET prev_modified_date = latest_modified_date,
                    latest_modified_date = %s,
                    last_sheet_sync_at = NOW(),
                    updated_at = NOW()
                WHERE city_id = %s
                """,
                (parsed_date, city_id),
            )
            dates_updated += 1
            log_event(
                conn,
                city_id=city_id,
                actor_id=synced_by,
                event_type="google_sheet_modified_date_changed",
                old_value=str(prev_date) if prev_date else None,
                new_value=str(parsed_date) if parsed_date else None,
            )
        else:
            conn.execute("UPDATE cities SET last_sheet_sync_at = NOW() WHERE city_id = %s", (city_id,))

    status = "partial_error" if errors_count > 0 else "success"
    run = conn.execute(
        """
        INSERT INTO google_sheet_sync_runs (status, cities_checked, dates_updated, errors_count, synced_by)
        VALUES (%s, %s, %s, %s, %s)
        RETURNING *
        """,
        (status, cities_checked, dates_updated, errors_count, synced_by),
    ).fetchone()
    return dict(run)
