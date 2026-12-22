"""Initialize database schema and seed 1 Admin, 5 Data Team, 5 QA Lead, and 3 Database Team accounts."""

from pathlib import Path
from app.db import get_conn
from app.security import hash_password

SCHEMA_PATH = Path(__file__).resolve().parent.parent / "database" / "schema.sql"

DEFAULT_USERS = [
    # 1 Administrator
    ("System Admin", "admin@zoning.local", "Admin@123", "admin"),
    # 3 Team Leads
    ("Data Team Lead", "datalead@zoning.local", "DataLead@123", "data_team_lead"),
    ("QA Team Lead", "qalead@zoning.local", "QaLead@123", "qa_team_lead"),
    ("Database Team Lead", "dblead@zoning.local", "DbLead@123", "db_team_lead"),
    # 5 Data Team Members
    ("Ahmed Khan", "akhan@zoning.local", "Data@123", "data_team"),
    ("Saad Ali", "sali@zoning.local", "Data@123", "data_team"),
    ("Muhammad Bilal", "data3@zoning.local", "Data3@123", "data_team"),
    ("Hassan Raza", "data4@zoning.local", "Data4@123", "data_team"),
    ("Zainab Tariq", "data5@zoning.local", "Data5@123", "data_team"),
    # 5 Team Lead / QA Members
    ("Tariq Ahmed", "tahmed@zoning.local", "Qa@12345", "team_lead_qa"),
    ("Nadia Malik", "qa2@zoning.local", "Qa2@12345", "team_lead_qa"),
    ("Faisal Iqbal", "qa3@zoning.local", "Qa3@12345", "team_lead_qa"),
    ("Usman Farooq", "qa4@zoning.local", "Qa4@12345", "team_lead_qa"),
    ("Kamran Mahmood", "qa5@zoning.local", "Qa5@12345", "team_lead_qa"),
    # 3 Database Team Members
    ("Bilal Qureshi", "dbteam@zoning.local", "Db@12345", "db_team"),
    ("Rehan Siddiqui", "db2@zoning.local", "Db2@12345", "db_team"),
    ("Waqas Sheikh", "db3@zoning.local", "Db3@12345", "db_team"),
]


def main() -> None:
    sql = SCHEMA_PATH.read_text(encoding="utf-8")
    with get_conn() as conn:
        conn.execute(sql)
        for name, email, pwd, role in DEFAULT_USERS:
            conn.execute(
                """
                INSERT INTO users (name, email, password_hash, role)
                VALUES (%s, %s, %s, %s)
                ON CONFLICT (email) DO UPDATE SET
                    name = EXCLUDED.name,
                    password_hash = EXCLUDED.password_hash,
                    role = EXCLUDED.role,
                    is_active = TRUE
                """,
                (name, email, hash_password(pwd), role),
            )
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


if __name__ == "__main__":
    main()
