"""Populate realistic demo cities, tasks across all workflow stages, ZIP files, and audit events."""

import hashlib
import io
import json
import zipfile
from datetime import date, timedelta
from pathlib import Path

from app.config import settings
from app.db import get_conn
from app.services.file_service import save_task_zip

DEMO_CITIES = [
    ("101", "Dallas", "Dallas County", "TX", date.today() - timedelta(days=5)),
    ("102", "Miami", "Miami-Dade County", "FL", date.today() - timedelta(days=12)),
    ("103", "Houston", "Harris County", "TX", date.today() - timedelta(days=3)),
    ("104", "Phoenix", "Maricopa County", "AZ", date.today() - timedelta(days=1)),
    ("105", "Austin", "Travis County", "TX", date.today() - timedelta(days=45)),
    ("106", "Denver", "Denver County", "CO", date.today() - timedelta(days=70)),
    ("107", "Seattle", "King County", "WA", date.today() - timedelta(days=2)),
    ("108", "Atlanta", "Fulton County", "GA", date.today() - timedelta(days=95)),
    ("109", "Chicago", "Cook County", "IL", date.today() - timedelta(days=20)),
    ("110", "Boston", "Suffolk County", "MA", date.today() - timedelta(days=10)),
]


def _make_sample_zip(folder_name: str, extra_note: str = "demo") -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(f"{folder_name}/zoning.shp", f"SHP-{folder_name}-{extra_note}".encode())
        zf.writestr(f"{folder_name}/zoning.shx", b"SHX-DATA")
        zf.writestr(f"{folder_name}/zoning.dbf", b"DBF-DATA")
        zf.writestr(f"{folder_name}/zoning.prj", b"GEOGCS[WGS84]")
        zf.writestr(f"{folder_name}/metadata.csv", f"folder,note\n{folder_name},{extra_note}\n".encode())
    return buf.getvalue()


def main() -> None:
    with get_conn() as conn:
        # 1. Upsert demo cities
        for cid, name, county, state, mod_date in DEMO_CITIES:
            conn.execute(
                """
                INSERT INTO cities (city_id, city_name, county, state, latest_modified_date, prev_modified_date, last_sheet_sync_at)
                VALUES (%s, %s, %s, %s, %s, %s, NOW())
                ON CONFLICT (city_id) DO UPDATE SET
                    city_name = EXCLUDED.city_name,
                    county = EXCLUDED.county,
                    state = EXCLUDED.state,
                    latest_modified_date = EXCLUDED.latest_modified_date,
                    last_sheet_sync_at = NOW()
                """,
                (cid, name, county, state, mod_date, mod_date - timedelta(days=30)),
            )

        # Skip if demo tasks already exist
        existing_cnt = conn.execute("SELECT COUNT(*) AS cnt FROM update_tasks").fetchone()["cnt"]
        if existing_cnt > 0:
            print(f"Database already has {existing_cnt} tasks. Skipping duplicate demo task insertion.")
            return

        users = {r["email"]: r["id"] for r in conn.execute("SELECT id, email FROM users").fetchall()}
        admin_id = users.get("admin@zoning.local")
        akhan_id = users.get("akhan@zoning.local")
        sali_id = users.get("sali@zoning.local")
        qa_id = users.get("tahmed@zoning.local")
        db_id = users.get("dbteam@zoning.local")

        # 2. Monthly Imports
        imp_nov = conn.execute(
            """
            INSERT INTO monthly_imports (reporting_month, source_filename, uploaded_by, total_rows, valid_tasks_created, flagged_count)
            VALUES ('2026-11', 'nov_2026_updates.csv', %s, 2, 2, 0) RETURNING id
            """,
            (admin_id,),
        ).fetchone()["id"]

        imp_dec = conn.execute(
            """
            INSERT INTO monthly_imports (reporting_month, source_filename, uploaded_by, total_rows, valid_tasks_created, flagged_count)
            VALUES ('2026-12', 'dec_2026_updates.csv', %s, 7, 7, 1) RETURNING id
            """,
            (admin_id,),
        ).fetchone()["id"]

        # 3. Create tasks covering every workflow colour & stage
        # (A) Nov 2026 Dallas - Completed & DB Updated (historical task for repeat city demo)
        t_nov_dallas = conn.execute(
            """
            INSERT INTO update_tasks (
                city_id, import_id, reporting_month, status, data_assignee_id, qa_assignee_id,
                db_updated, db_updated_by, db_updated_at, db_notes,
                shp_received_at, assigned_at, work_started_at, submitted_for_qa_at, qa_assigned_at, qa_completed_at
            )
            VALUES ('101', %s, '2026-11', 'qa_completed', %s, %s, TRUE, %s, NOW() - INTERVAL '10 days', 'Live in production DB',
                    NOW() - INTERVAL '20 days', NOW() - INTERVAL '18 days', NOW() - INTERVAL '17 days',
                    NOW() - INTERVAL '14 days', NOW() - INTERVAL '13 days', NOW() - INTERVAL '11 days')
            RETURNING id
            """,
            (imp_nov, akhan_id, qa_id, db_id),
        ).fetchone()["id"]
        save_task_zip(conn, task_id=t_nov_dallas, city_id="101", stage_type="original_shp", original_folder_name="tx_dallas", zip_bytes=_make_sample_zip("tx_dallas", "nov_orig"), uploaded_by=admin_id)
        save_task_zip(conn, task_id=t_nov_dallas, city_id="101", stage_type="qa_approved", original_folder_name="tx_dallas", zip_bytes=_make_sample_zip("tx_dallas", "nov_qa"), uploaded_by=qa_id)

        # (B) Dec 2026 Dallas - PURPLE (SHP Received, repeat city!)
        t_dec_dallas = conn.execute(
            """
            INSERT INTO update_tasks (city_id, import_id, reporting_month, status, shp_received_at)
            VALUES ('101', %s, '2026-12', 'shp_received', NOW() - INTERVAL '2 days')
            RETURNING id
            """,
            (imp_dec,),
        ).fetchone()["id"]
        save_task_zip(conn, task_id=t_dec_dallas, city_id="101", stage_type="original_shp", original_folder_name="tx_dallas", zip_bytes=_make_sample_zip("tx_dallas", "dec_orig"), uploaded_by=admin_id)
        conn.execute("INSERT INTO task_events (task_id, city_id, actor_id, event_type, new_value) VALUES (%s, '101', %s, 'shp_received', 'shp_received')", (t_dec_dallas, admin_id))

        # (C) Dec 2026 Miami - LIGHT BLUE (In Process)
        t_miami = conn.execute(
            """
            INSERT INTO update_tasks (city_id, import_id, reporting_month, status, data_assignee_id, shp_received_at, assigned_at, work_started_at)
            VALUES ('102', %s, '2026-12', 'in_process', %s, NOW() - INTERVAL '3 days', NOW() - INTERVAL '2 days', NOW() - INTERVAL '1 day')
            RETURNING id
            """,
            (imp_dec, akhan_id),
        ).fetchone()["id"]
        save_task_zip(conn, task_id=t_miami, city_id="102", stage_type="original_shp", original_folder_name="fl_miami", zip_bytes=_make_sample_zip("fl_miami"), uploaded_by=admin_id)

        # (D) Dec 2026 Houston - YELLOW (Ready for QA)
        t_houston = conn.execute(
            """
            INSERT INTO update_tasks (city_id, import_id, reporting_month, status, data_assignee_id, qa_assignee_id, shp_received_at, assigned_at, work_started_at, submitted_for_qa_at, qa_assigned_at)
            VALUES ('103', %s, '2026-12', 'ready_for_qa', %s, %s, NOW() - INTERVAL '4 days', NOW() - INTERVAL '3 days', NOW() - INTERVAL '2 days', NOW() - INTERVAL '6 hours', NOW() - INTERVAL '5 hours')
            RETURNING id
            """,
            (imp_dec, sali_id, qa_id),
        ).fetchone()["id"]
        save_task_zip(conn, task_id=t_houston, city_id="103", stage_type="original_shp", original_folder_name="tx_houston", zip_bytes=_make_sample_zip("tx_houston", "orig"), uploaded_by=admin_id)
        save_task_zip(conn, task_id=t_houston, city_id="103", stage_type="data_team_submission", original_folder_name="tx_houston", zip_bytes=_make_sample_zip("tx_houston", "updated"), uploaded_by=sali_id)

        # (E) Dec 2026 Phoenix - GREEN (QA Completed & DB Updated = Yes)
        t_phoenix = conn.execute(
            """
            INSERT INTO update_tasks (city_id, import_id, reporting_month, status, data_assignee_id, qa_assignee_id, db_updated, db_updated_by, db_updated_at, db_notes, qa_completed_at)
            VALUES ('104', %s, '2026-12', 'qa_completed', %s, %s, TRUE, %s, NOW() - INTERVAL '1 hour', 'Updated zoning layer in DB', NOW() - INTERVAL '3 hours')
            RETURNING id
            """,
            (imp_dec, akhan_id, qa_id, db_id),
        ).fetchone()["id"]
        save_task_zip(conn, task_id=t_phoenix, city_id="104", stage_type="qa_approved", original_folder_name="az_phoenix", zip_bytes=_make_sample_zip("az_phoenix", "qa_final"), uploaded_by=qa_id)

        # (F) Dec 2026 Austin - ORANGE (At Hold)
        t_austin = conn.execute(
            """
            INSERT INTO update_tasks (city_id, import_id, reporting_month, status, is_on_hold, hold_reason, hold_started_at, data_assignee_id, shp_received_at, assigned_at)
            VALUES ('105', %s, '2026-12', 'in_process', TRUE, 'Missing zoning code attributes in CSV', NOW() - INTERVAL '1 day', %s, NOW() - INTERVAL '3 days', NOW() - INTERVAL '2 days')
            RETURNING id
            """,
            (imp_dec, sali_id),
        ).fetchone()["id"]
        save_task_zip(conn, task_id=t_austin, city_id="105", stage_type="original_shp", original_folder_name="tx_austin", zip_bytes=_make_sample_zip("tx_austin"), uploaded_by=admin_id)

        # (G) Dec 2026 Denver - RED (Monthly Update Required)
        conn.execute(
            """
            INSERT INTO update_tasks (city_id, import_id, reporting_month, status)
            VALUES ('106', %s, '2026-12', 'monthly_required')
            """,
            (imp_dec,),
        )

        # (H) Dec 2026 Seattle - GREEN (Ready for DB, not yet confirmed)
        t_seattle = conn.execute(
            """
            INSERT INTO update_tasks (city_id, import_id, reporting_month, status, data_assignee_id, qa_assignee_id, db_updated, qa_completed_at)
            VALUES ('107', %s, '2026-12', 'qa_completed', %s, %s, FALSE, NOW() - INTERVAL '2 hours')
            RETURNING id
            """,
            (imp_dec, sali_id, qa_id),
        ).fetchone()["id"]
        save_task_zip(conn, task_id=t_seattle, city_id="107", stage_type="qa_approved", original_folder_name="wa_seattle", zip_bytes=_make_sample_zip("wa_seattle", "qa_final"), uploaded_by=qa_id)

        # 4. Sample Exceptions & Sheet Sync Run
        conn.execute(
            """
            INSERT INTO exceptions_log (source_type, reference_id, raw_identifier, error_reason, details)
            VALUES
                ('monthly_csv', %s, '999', 'city_id_not_in_master', '{"row": 8, "city_name": "Unknown City"}'::jsonb),
                ('shp_folder_scan', NULL, 'fl_tampa_old', 'unmatched_folder', '{"state": "FL", "city_name": "tampa old"}'::jsonb)
            """,
            (str(imp_dec),),
        )
        conn.execute(
            """
            INSERT INTO google_sheet_sync_runs (status, cities_checked, dates_updated, errors_count, synced_by)
            VALUES ('success', 10, 4, 0, %s)
            """,
            (admin_id,),
        )

    print("Demo data (cities, tasks across all 6 stages + At Hold, ZIP files, exceptions) seeded successfully!")


if __name__ == "__main__":
    main()
