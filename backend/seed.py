"""Initialize database schema and seed initial role accounts without hardcoded passwords.

Usage:
  Set SEED_DEFAULT_PASSWORD (or per-role variables like SEED_ADMIN_PASSWORD) before running.
  If unset, a strong random password is generated per account and printed once for local setup.
  Passwords must satisfy the application's password policy (default: min 12 chars).
"""

import os
import secrets
from pathlib import Path
from app.db import get_conn
from app.security import hash_password, validate_password_policy

SCHEMA_PATH = Path(__file__).resolve().parent.parent / "database" / "schema.sql"

DEFAULT_USERS = [
    # (name, email, role, env_override_key)
    ("System Admin", "admin@zoning.local", "admin", "SEED_ADMIN_PASSWORD"),
    # 3 Team Leads
    ("Data Team Lead", "datalead@zoning.local", "data_team_lead", "SEED_DATA_LEAD_PASSWORD"),
    ("QA Team Lead", "qalead@zoning.local", "qa_team_lead", "SEED_QA_LEAD_PASSWORD"),
    ("Database Team Lead", "dblead@zoning.local", "db_team_lead", "SEED_DB_LEAD_PASSWORD"),
    # 5 Data Team Members
    ("Ahmed Khan", "akhan@zoning.local", "data_team", "SEED_DATA_PASSWORD"),
    ("Saad Ali", "sali@zoning.local", "data_team", "SEED_DATA_PASSWORD"),
    ("Muhammad Bilal", "data3@zoning.local", "data_team", "SEED_DATA_PASSWORD"),
    ("Hassan Raza", "data4@zoning.local", "data_team", "SEED_DATA_PASSWORD"),
    ("Zainab Tariq", "data5@zoning.local", "data_team", "SEED_DATA_PASSWORD"),
    # 5 Team Lead / QA Members
    ("Tariq Ahmed", "tahmed@zoning.local", "team_lead_qa", "SEED_QA_PASSWORD"),
    ("Nadia Malik", "qa2@zoning.local", "team_lead_qa", "SEED_QA_PASSWORD"),
    ("Faisal Iqbal", "qa3@zoning.local", "team_lead_qa", "SEED_QA_PASSWORD"),
    ("Usman Farooq", "qa4@zoning.local", "team_lead_qa", "SEED_QA_PASSWORD"),
    ("Kamran Mahmood", "qa5@zoning.local", "team_lead_qa", "SEED_QA_PASSWORD"),
    # 3 Database Team Members
    ("Bilal Qureshi", "dbteam@zoning.local", "db_team", "SEED_DB_PASSWORD"),
    ("Rehan Siddiqui", "db2@zoning.local", "db_team", "SEED_DB_PASSWORD"),
    ("Waqas Sheikh", "db3@zoning.local", "db_team", "SEED_DB_PASSWORD"),
]


def _resolve_password(env_key: str) -> tuple[str, bool]:
    """Return (password, was_generated)."""
    val = os.getenv(env_key) or os.getenv("SEED_DEFAULT_PASSWORD")
    if val:
        validate_password_policy(val)
        return val, False
    return f"Zn!{secrets.token_urlsafe(12)}", True


def main() -> None:
    sql = SCHEMA_PATH.read_text(encoding="utf-8")
    generated_count = 0
    with get_conn() as conn:
        conn.execute(sql)
        for name, email, role, env_key in DEFAULT_USERS:
            pwd, was_generated = _resolve_password(env_key)
            if was_generated:
                generated_count += 1
            conn.execute(
                """
                INSERT INTO users (name, email, password_hash, role)
                VALUES (%s, %s, %s, %s)
                ON CONFLICT (email) DO UPDATE SET
                    name = EXCLUDED.name,
                    role = EXCLUDED.role,
                    is_active = TRUE
                """,
                (name, email, hash_password(pwd), role),
            )
            if was_generated:
                print(f"[GENERATED] {email} ({role}) -> set via {env_key} or reset in Admin portal")
        lead_map = {
            "data_team": "datalead@zoning.local",
            "team_lead_qa": "qalead@zoning.local",
            "db_team": "dblead@zoning.local",
        }
        for member_role, lead_email in lead_map.items():
            conn.execute(
                """
                UPDATE users
                SET lead_id = (SELECT id FROM users WHERE LOWER(email) = LOWER(%s) LIMIT 1)
                WHERE role = %s
                """,
                (lead_email, member_role),
            )
        conn.execute(
            """
            UPDATE update_tasks
            SET data_lead_id = NULL,
                qa_lead_id = NULL,
                db_lead_id = NULL,
                db_assignee_id = NULL,
                handoff_holder = 'admin'
            WHERE status IN ('monthly_required', 'shp_received') AND data_assignee_id IS NULL
            """
        )
        conn.execute(
            """
            UPDATE update_tasks
            SET data_lead_id = COALESCE(data_lead_id, (SELECT id FROM users WHERE email = 'datalead@zoning.local' LIMIT 1)),
                handoff_holder = CASE WHEN data_assignee_id IS NOT NULL THEN 'data_team' ELSE 'data_team_lead' END
            WHERE status IN ('assigned', 'in_process') OR (status IN ('monthly_required', 'shp_received') AND data_assignee_id IS NOT NULL)
            """
        )
        conn.execute(
            """
            UPDATE update_tasks
            SET data_lead_id = COALESCE(data_lead_id, (SELECT id FROM users WHERE email = 'datalead@zoning.local' LIMIT 1)),
                qa_lead_id = COALESCE(qa_lead_id, (SELECT id FROM users WHERE email = 'qalead@zoning.local' LIMIT 1)),
                handoff_holder = CASE WHEN qa_assignee_id IS NOT NULL THEN 'team_lead_qa' ELSE 'qa_team_lead' END
            WHERE status = 'ready_for_qa'
            """
        )
        conn.execute(
            """
            UPDATE update_tasks
            SET data_lead_id = COALESCE(data_lead_id, (SELECT id FROM users WHERE email = 'datalead@zoning.local' LIMIT 1)),
                qa_lead_id = COALESCE(qa_lead_id, (SELECT id FROM users WHERE email = 'qalead@zoning.local' LIMIT 1)),
                db_lead_id = COALESCE(db_lead_id, (SELECT id FROM users WHERE email = 'dblead@zoning.local' LIMIT 1)),
                db_assignee_id = COALESCE(db_assignee_id, (SELECT id FROM users WHERE email = 'dbteam@zoning.local' LIMIT 1)),
                handoff_holder = CASE WHEN db_updated = TRUE THEN 'admin' WHEN db_assignee_id IS NOT NULL THEN 'db_team' ELSE 'db_team_lead' END
            WHERE status = 'qa_completed'
            """
        )
    print(f"Schema applied and {len(DEFAULT_USERS)} role accounts seeded successfully.")
    if generated_count:
        print(
            f"NOTE: {generated_count} new accounts used random passwords (not printed). "
            "Set SEED_DEFAULT_PASSWORD or per-role SEED_*_PASSWORD env vars to supply known initial passwords."
        )


if __name__ == "__main__":
    main()
