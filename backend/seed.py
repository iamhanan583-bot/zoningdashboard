"""Initialize database schema and seed 1 Admin, 5 Data Team, 5 QA Lead, and 3 Database Team accounts."""

from pathlib import Path
from app.db import get_conn
from app.security import hash_password

SCHEMA_PATH = Path(__file__).resolve().parent.parent / "database" / "schema.sql"

DEFAULT_USERS = [
    # 1 Administrator
    ("System Admin", "admin@zoning.local", "Admin@123", "admin"),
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
    print(f"Schema applied and {len(DEFAULT_USERS)} role accounts seeded successfully.")


if __name__ == "__main__":
    main()
