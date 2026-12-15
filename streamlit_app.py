import csv
import io
import os
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path

import matplotlib.pyplot as plt
import pandas as pd
import psycopg
import streamlit as st
from dotenv import load_dotenv
from passlib.context import CryptContext
from psycopg.rows import dict_row

st.set_page_config(page_title="Zoning Data Workflow Dashboard", layout="wide")

BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / "backend" / ".env")
STORAGE_DIR = Path(os.getenv("STORAGE_DIR", str(BASE_DIR / "storage")))
STORAGE_DIR.mkdir(parents=True, exist_ok=True)

pwd_ctx = CryptContext(schemes=["bcrypt"], deprecated="auto")

STATUS_LABELS = {
    "monthly_required": "Monthly Update Required",
    "shp_received": "SHP Received",
    "assigned": "Assigned (Not Started)",
    "in_process": "In Process",
    "ready_for_qa": "Ready for QA",
    "qa_completed": "QA Completed / Ready for DB",
}


def get_database_url() -> str:
    try:
        if "DATABASE_URL" in st.secrets:
            return str(st.secrets["DATABASE_URL"])
    except Exception:
        pass
    return os.getenv("DATABASE_URL", "")


@contextmanager
def get_conn():
    db_url = get_database_url()
    if not db_url:
        raise RuntimeError("DATABASE_URL is not configured in Streamlit Secrets or backend/.env")
    conn = psycopg.connect(db_url, row_factory=dict_row)
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def authenticate(email: str, password: str):
    with get_conn() as conn:
        user = conn.execute(
            "SELECT id, name, email, password_hash, role, is_active FROM users WHERE LOWER(email) = LOWER(%s)",
            (email.strip(),),
        ).fetchone()
    if not user or not user["is_active"]:
        return None
    if not pwd_ctx.verify(password, user["password_hash"]):
        return None
    return {k: user[k] for k in ("id", "name", "email", "role")}


def save_zip_record(conn, task_id: int, city_id: str, stage_type: str, filename: str, raw_bytes: bytes, uploaded_by: int):
    city_dir = STORAGE_DIR / "cities" / city_id / f"task_{task_id}"
    city_dir.mkdir(parents=True, exist_ok=True)
    row = conn.execute(
        "SELECT COALESCE(MAX(version_no), 0) + 1 AS v FROM task_files WHERE task_id = %s AND stage_type = %s",
        (task_id, stage_type),
    ).fetchone()
    version_no = row["v"]
    conn.execute(
        "UPDATE task_files SET is_latest = FALSE WHERE task_id = %s AND stage_type = %s",
        (task_id, stage_type),
    )
    safe_name = Path(filename or f"{stage_type}.zip").name
    dest = city_dir / f"{stage_type}_v{version_no}_{safe_name}"
    dest.write_bytes(raw_bytes)
    conn.execute(
        """
        INSERT INTO task_files (task_id, stage_type, version_no, original_folder_name, zip_filename, zip_path, file_size_bytes, is_latest, uploaded_by)
        VALUES (%s, %s, %s, %s, %s, %s, %s, TRUE, %s)
        """,
        (task_id, stage_type, version_no, Path(safe_name).stem, safe_name, str(dest), len(raw_bytes), uploaded_by),
    )


def fetch_tasks(user: dict, search: str = "", state: str = "", db_filter: str = ""):
    where = ["1=1"]
    params = []
    if user["role"] == "data_team":
        where.append("t.data_assignee_id = %s")
        params.append(user["id"])
    elif user["role"] == "team_lead_qa":
        where.append("t.qa_assignee_id = %s")
        params.append(user["id"])
    elif user["role"] == "db_team":
        where.append("t.status = 'qa_completed'")

    if search.strip():
        where.append("(LOWER(c.city_id) LIKE %s OR LOWER(c.city_name) LIKE %s)")
        q = f"%{search.strip().lower()}%"
        params.extend([q, q])
    if state:
        where.append("c.state = %s")
        params.append(state)
    if db_filter == "Yes":
        where.append("t.db_updated = TRUE")
    elif db_filter == "No":
        where.append("t.db_updated = FALSE")

    sql = f"""
        SELECT t.*, c.city_name, c.county, c.state, c.overlay_status, c.latest_modified_date,
               du.name AS data_assignee_name, qu.name AS qa_assignee_name,
               (SELECT qr.decision FROM qa_reviews qr WHERE qr.task_id = t.id ORDER BY qr.created_at DESC LIMIT 1) AS latest_qa_decision,
               (SELECT qr.comments FROM qa_reviews qr WHERE qr.task_id = t.id ORDER BY qr.created_at DESC LIMIT 1) AS latest_qa_comment,
               (SELECT COUNT(*) FROM task_errors te WHERE te.task_id = t.id AND te.is_resolved = FALSE) AS open_errors_count
        FROM update_tasks t
        JOIN cities c ON c.city_id = t.city_id
        LEFT JOIN users du ON du.id = t.data_assignee_id
        LEFT JOIN users qu ON qu.id = t.qa_assignee_id
        WHERE {' AND '.join(where)}
        ORDER BY t.id DESC
    """
    with get_conn() as conn:
        return conn.execute(sql, tuple(params)).fetchall()


def render_login():
    st.markdown("### Zoning Data Workflow Dashboard")
    with st.form("login_form"):
        email = st.text_input("Email", autocomplete="off")
        password = st.text_input("Password", type="password", autocomplete="new-password")
        submitted = st.form_submit_button("Sign In")
        if submitted:
            try:
                user = authenticate(email, password)
            except Exception as exc:
                st.error(f"Database error: {exc}")
                return
            if not user:
                st.error("Invalid email or password.")
            else:
                st.session_state["user"] = user
                st.rerun()


def render_admin_tabs(user: dict, tasks: list):
    tab_tracker, tab_cities, tab_workload, tab_chart, tab_imports = st.tabs(
        ["City Update Tracker", "Master Cities", "Team Workload", "Progress Chart", "Imports"]
    )

    with get_conn() as conn:
        data_users = conn.execute("SELECT id, name FROM users WHERE role='data_team' AND is_active=TRUE ORDER BY name").fetchall()
        qa_users = conn.execute("SELECT id, name FROM users WHERE role='team_lead_qa' AND is_active=TRUE ORDER BY name").fetchall()
        cities = conn.execute(
            """
            SELECT c.*,
                   (SELECT COUNT(*) FROM update_tasks t WHERE t.city_id = c.city_id) AS total_tasks
            FROM cities c ORDER BY c.city_id
            """
        ).fetchall()

    with tab_tracker:
        st.subheader(f"All City Update Tasks ({len(tasks)})")
        for t in tasks:
            stage_txt = "Database Updated" if t["db_updated"] else ("At Hold" if t["is_on_hold"] else STATUS_LABELS.get(t["status"], t["status"]))
            with st.expander(f"Task #{t['id']} — {t['city_name']}, {t['state']} (ID: {t['city_id']}) | {t['reporting_month']} | {stage_txt}"):
                c1, c2, c3, c4 = st.columns(4)
                c1.write(f"**Overlay:** {t['overlay_status'] or 'No/NA'}")
                c2.write(f"**Data Assignee:** {t['data_assignee_name'] or '—'}")
                c3.write(f"**QA Assignee:** {t['qa_assignee_name'] or '—'}")
                c4.write(f"**DB Updated:** {'Yes' if t['db_updated'] else 'No'}")
                st.write(f"**Zones:** City {t['city_zones']} + Applied {t['applied_zones']} = **Total {t['zones_covered']}** | **Data Acc:** {t['data_accuracy_pct'] or '—'}% | **QA Acc:** {t['qa_accuracy_pct'] or '—'}%")
                if t["latest_qa_decision"] == "returned_for_correction" and t["latest_qa_comment"]:
                    st.warning(f"QA Return: {t['latest_qa_comment']}")
                if t["db_notes"]:
                    st.info(f"DB Comment: {t['db_notes']}")

                col_a, col_b = st.columns(2)
                if t["status"] in ("monthly_required", "shp_received", "assigned", "in_process") and data_users:
                    with col_a:
                        names = {u["name"]: u["id"] for u in data_users}
                        sel_d = st.selectbox("Assign Data Member", list(names.keys()), key=f"adm_d_{t['id']}")
                        if st.button("Save Data Assignee", key=f"btn_d_{t['id']}"):
                            uid = names[sel_d]
                            with get_conn() as conn:
                                blk = conn.execute(
                                    "SELECT task_id FROM task_errors te JOIN update_tasks ut ON ut.id=te.task_id WHERE ut.data_assignee_id=%s AND te.target_role='data_team' AND te.is_resolved=FALSE AND ut.id<>%s LIMIT 1",
                                    (uid, t["id"]),
                                ).fetchone()
                                if blk:
                                    st.error(f"Blocked: {sel_d} has an unresolved error on Task #{blk['task_id']}.")
                                else:
                                    new_st = "assigned" if t["status"] in ("monthly_required", "shp_received") else t["status"]
                                    conn.execute("UPDATE update_tasks SET data_assignee_id=%s, status=%s, updated_at=NOW() WHERE id=%s", (uid, new_st, t["id"]))
                                    st.rerun()
                if t["status"] == "ready_for_qa" and qa_users:
                    with col_b:
                        qnames = {u["name"]: u["id"] for u in qa_users}
                        sel_q = st.selectbox("Assign QA Lead", list(qnames.keys()), key=f"adm_q_{t['id']}")
                        if st.button("Save QA Assignee", key=f"btn_q_{t['id']}"):
                            qid = qnames[sel_q]
                            with get_conn() as conn:
                                blk = conn.execute(
                                    "SELECT task_id FROM task_errors te JOIN update_tasks ut ON ut.id=te.task_id WHERE ut.qa_assignee_id=%s AND te.target_role='team_lead_qa' AND te.is_resolved=FALSE AND ut.id<>%s LIMIT 1",
                                    (qid, t["id"]),
                                ).fetchone()
                                if blk:
                                    st.error(f"Blocked: {sel_q} has an unresolved QA error on Task #{blk['task_id']}.")
                                else:
                                    conn.execute("UPDATE update_tasks SET qa_assignee_id=%s, updated_at=NOW() WHERE id=%s", (qid, t["id"]))
                                    st.rerun()

    with tab_cities:
        ov_filter = st.selectbox("Overlay Filter", ["All", "Yes/Done", "Yes/Pending", "No/NA", "No Active Task"])
        filtered_c = cities
        if ov_filter == "No Active Task":
            filtered_c = [c for c in cities if c["total_tasks"] == 0]
        elif ov_filter != "All":
            filtered_c = [c for c in cities if (c["overlay_status"] or "No/NA") == ov_filter]
        st.dataframe(pd.DataFrame(filtered_c)[["city_id", "city_name", "county", "state", "overlay_status", "latest_modified_date", "total_tasks"]] if filtered_c else pd.DataFrame(), use_container_width=True)

    with tab_workload:
        with get_conn() as conn:
            d_rows = conn.execute(
                """
                SELECT u.name AS "Member",
                       COUNT(t.id) AS "Assigned",
                       COUNT(t.id) FILTER (WHERE t.status='in_process' AND NOT t.is_on_hold) AS "In Process",
                       COUNT(t.id) FILTER (WHERE t.is_on_hold) AS "At Hold",
                       COUNT(t.id) FILTER (WHERE t.status='ready_for_qa') AS "In QA",
                       COUNT(t.id) FILTER (WHERE t.status='qa_completed') AS "Cities Done",
                       COALESCE(SUM(t.city_zones),0) AS "City Zones",
                       COALESCE(SUM(t.applied_zones),0) AS "Applied Zones",
                       COALESCE(SUM(t.city_zones + t.applied_zones),0) AS "Total Zones Covered",
                       ROUND(AVG(t.data_accuracy_pct),1) AS "Accuracy (%)"
                FROM users u LEFT JOIN update_tasks t ON t.data_assignee_id=u.id
                WHERE u.role='data_team' AND u.is_active=TRUE GROUP BY u.id, u.name ORDER BY "Accuracy (%)" DESC NULLS LAST, u.name
                """
            ).fetchall()
            q_rows = conn.execute(
                """
                SELECT u.name AS "QA Lead",
                       COUNT(t.id) FILTER (WHERE t.status='ready_for_qa') AS "Assigned for QA",
                       COUNT(t.id) FILTER (WHERE t.status='qa_completed') AS "QA Approved",
                       COALESCE(SUM(t.city_zones),0) AS "City Zones",
                       COALESCE(SUM(t.applied_zones),0) AS "Applied Zones",
                       COALESCE(SUM(t.city_zones + t.applied_zones),0) AS "Total Zones Covered",
                       ROUND(AVG(t.qa_accuracy_pct),1) AS "Accuracy (%)"
                FROM users u LEFT JOIN update_tasks t ON t.qa_assignee_id=u.id
                WHERE u.role='team_lead_qa' AND u.is_active=TRUE GROUP BY u.id, u.name ORDER BY "Accuracy (%)" DESC NULLS LAST, u.name
                """
            ).fetchall()
            db_rows = conn.execute(
                """
                SELECT u.name AS "DB Member",
                       COUNT(t.id) FILTER (WHERE t.db_downloaded_by=u.id) AS "Downloaded",
                       COUNT(t.id) FILTER (WHERE t.db_updated_by=u.id AND t.db_updated=TRUE) AS "DB Confirmed"
                FROM users u WHERE u.role='db_team' AND u.is_active=TRUE
                LEFT JOIN update_tasks t ON (t.db_downloaded_by=u.id OR t.db_updated_by=u.id)
                GROUP BY u.id, u.name ORDER BY "DB Confirmed" DESC, u.name
                """
            ).fetchall() if False else conn.execute(
                """
                SELECT u.name AS "DB Member",
                       (SELECT COUNT(*) FROM update_tasks t WHERE t.db_downloaded_by=u.id) AS "Downloaded",
                       (SELECT COUNT(*) FROM update_tasks t WHERE t.db_updated_by=u.id AND t.db_updated=TRUE) AS "DB Confirmed"
                FROM users u WHERE u.role='db_team' AND u.is_active=TRUE ORDER BY u.name
                """
            ).fetchall()

        team_choice = st.selectbox("Select Team", ["Data Team Workload", "Team Lead / QA Workload", "Database Team Progress"])
        active_df = pd.DataFrame(d_rows if team_choice == "Data Team Workload" else q_rows if team_choice == "Team Lead / QA Workload" else db_rows)
        st.dataframe(active_df, use_container_width=True)
        st.download_button("Download Excel (CSV)", active_df.to_csv(index=False).encode("utf-8-sig"), file_name=f"{team_choice.lower().replace(' ', '_')}.csv", mime="text/csv")

    with tab_chart:
        counts = {
            "Monthly Update Required": sum(1 for t in tasks if t["status"] == "monthly_required"),
            "SHP Received": sum(1 for t in tasks if t["status"] == "shp_received"),
            "Assigned": sum(1 for t in tasks if t["status"] == "assigned" and not t["is_on_hold"]),
            "In Process": sum(1 for t in tasks if t["status"] == "in_process" and not t["is_on_hold"]),
            "At Hold": sum(1 for t in tasks if t["is_on_hold"]),
            "Ready for QA": sum(1 for t in tasks if t["status"] == "ready_for_qa"),
            "QA Completed (Pending DB)": sum(1 for t in tasks if t["status"] == "qa_completed" and not t["db_updated"]),
            "Database Updated": sum(1 for t in tasks if t["db_updated"]),
        }
        non_zero = {k: v for k, v in counts.items() if v > 0}
        if non_zero:
            fig, ax = plt.subplots(figsize=(5, 4))
            ax.pie(list(non_zero.values()), labels=list(non_zero.keys()), autopct="%1.0f%%", startangle=90)
            ax.axis("equal")
            st.pyplot(fig)
            buf = io.BytesIO()
            fig.savefig(buf, format="png", bbox_inches="tight")
            st.download_button("Download Chart Image (PNG)", buf.getvalue(), file_name="workflow_progress_chart.png", mime="image/png")
        st.table(pd.DataFrame([{"Stage": k, "Tasks": v} for k, v in counts.items()]))

    with tab_imports:
        st.subheader("Upload Master Cities CSV")
        m_file = st.file_uploader("Master Cities CSV (City ID, City Name, County, State, Overlay)", type=["csv"], key="m_csv")
        if m_file and st.button("Upload Master CSV"):
            reader = csv.DictReader(io.StringIO(m_file.getvalue().decode("utf-8-sig")))
            cnt = 0
            with get_conn() as conn:
                for r in reader:
                    cid = (r.get("City ID") or r.get("city_id") or "").strip()
                    cname = (r.get("City Name") or r.get("city_name") or "").strip()
                    county = (r.get("County") or r.get("county") or "").strip()
                    state = (r.get("State") or r.get("state") or "").strip()
                    ov = (r.get("Overlay") or r.get("overlay_status") or "No/NA").strip() or "No/NA"
                    if cid and cname and state:
                        conn.execute(
                            """
                            INSERT INTO cities (city_id, city_name, county, state, overlay_status)
                            VALUES (%s, %s, %s, %s, %s)
                            ON CONFLICT (city_id) DO UPDATE SET city_name=EXCLUDED.city_name, county=EXCLUDED.county, state=EXCLUDED.state, overlay_status=EXCLUDED.overlay_status
                            """,
                            (cid, cname, county, state, ov),
                        )
                        cnt += 1
            st.success(f"Imported {cnt} cities.")


def render_data_team(user: dict, tasks: list):
    st.subheader(f"My Assigned Tasks ({len(tasks)})")
    for t in tasks:
        with st.expander(f"Task #{t['id']} — {t['city_name']}, {t['state']} (ID: {t['city_id']}) | {t['status']}"):
            if t["latest_qa_decision"] == "returned_for_correction" and t["latest_qa_comment"]:
                acc = f" (Accuracy: {t['data_accuracy_pct']}%)" if t["data_accuracy_pct"] is not None else ""
                st.error(f"QA Return: {t['latest_qa_comment']}{acc}")
            if t["status"] == "assigned" and not t["is_on_hold"]:
                if st.button("Start", key=f"start_{t['id']}"):
                    with get_conn() as conn:
                        conn.execute("UPDATE update_tasks SET status='in_process', updated_at=NOW() WHERE id=%s", (t["id"],))
                    st.rerun()
            if t["status"] in ("assigned", "in_process"):
                cz = st.number_input("City Zones", min_value=0, value=int(t["city_zones"] or 0), key=f"d_cz_{t['id']}")
                az = st.number_input("Applied Zones", min_value=0, value=int(t["applied_zones"] or 0), key=f"d_az_{t['id']}")
                st.write(f"**Total Zones:** {cz + az}")
                zfile = st.file_uploader("Upload Updated ZIP", type=["zip"], key=f"d_zip_{t['id']}")
                if st.button("Submit QA", key=f"d_sub_{t['id']}"):
                    if not zfile:
                        st.error("Please select a .zip file.")
                    else:
                        with get_conn() as conn:
                            save_zip_record(conn, t["id"], t["city_id"], "data_team_submission", zfile.name, zfile.getvalue(), user["id"])
                            conn.execute(
                                "UPDATE update_tasks SET status='ready_for_qa', is_on_hold=FALSE, city_zones=%s, applied_zones=%s, zones_covered=%s, updated_at=NOW() WHERE id=%s",
                                (cz, az, cz + az, t["id"]),
                            )
                        st.rerun()


def render_qa_team(user: dict, tasks: list):
    st.subheader(f"QA Review Queue ({len(tasks)})")
    for t in tasks:
        with st.expander(f"Task #{t['id']} — {t['city_name']}, {t['state']} (ID: {t['city_id']}) | {t['status']}"):
            if t["db_is_qa_mistake"] and t["db_notes"]:
                acc = f" (QA Accuracy: {t['qa_accuracy_pct']}%)" if t["qa_accuracy_pct"] is not None else ""
                st.error(f"DB Return: {t['db_notes']}{acc}")
            c1, c2, c3 = st.columns(3)
            c1.metric("City Zones", int(t["city_zones"] or 0))
            c2.metric("Applied Zones", int(t["applied_zones"] or 0))
            c3.metric("Total Zones", int(t["city_zones"] or 0) + int(t["applied_zones"] or 0))
            if t["status"] == "ready_for_qa":
                acc_val = st.text_input("Data Team Accuracy (%)", value="", key=f"qa_acc_{t['id']}")
                notes = st.text_area("QA Comments", value="", key=f"qa_notes_{t['id']}")
                qzip = st.file_uploader("QA-Approved ZIP (for Approve)", type=["zip"], key=f"qa_zip_{t['id']}")
                col1, col2 = st.columns(2)
                if col1.button("Return for Correction", key=f"qa_ret_{t['id']}"):
                    if len(notes.strip()) < 3:
                        st.error("Please enter QA Comments before returning.")
                    else:
                        pct = float(acc_val) if acc_val.strip() else None
                        with get_conn() as conn:
                            conn.execute(
                                "INSERT INTO qa_reviews (task_id, qa_user_id, decision, city_zones, applied_zones, zones_covered, comments) VALUES (%s,%s,'returned_for_correction',%s,%s,%s,%s)",
                                (t["id"], user["id"], t["city_zones"], t["applied_zones"], t["zones_covered"], notes.strip()),
                            )
                            conn.execute("INSERT INTO task_errors (task_id, city_id, created_by, target_role, comment) VALUES (%s,%s,%s,'data_team',%s)", (t["id"], t["city_id"], user["id"], notes.strip()))
                            conn.execute("UPDATE update_tasks SET status='in_process', qa_mistakes_notes=%s, data_accuracy_pct=COALESCE(%s, data_accuracy_pct), updated_at=NOW() WHERE id=%s", (notes.strip(), pct, t["id"]))
                        st.rerun()
                if col2.button("Approve", key=f"qa_app_{t['id']}"):
                    if not qzip:
                        st.error("Please select QA-Approved ZIP.")
                    else:
                        pct = float(acc_val) if acc_val.strip() else None
                        with get_conn() as conn:
                            save_zip_record(conn, t["id"], t["city_id"], "qa_approved", qzip.name, qzip.getvalue(), user["id"])
                            conn.execute("UPDATE task_errors SET is_resolved=TRUE, resolved_by=%s, resolved_at=NOW() WHERE task_id=%s AND is_resolved=FALSE", (user["id"], t["id"]))
                            conn.execute("UPDATE update_tasks SET status='qa_completed', qa_completed_at=NOW(), data_accuracy_pct=COALESCE(%s, data_accuracy_pct), db_is_qa_mistake=FALSE, updated_at=NOW() WHERE id=%s", (pct, t["id"]))
                        st.rerun()


def render_db_team(user: dict, tasks: list):
    st.subheader(f"QA-Approved Packages ({len(tasks)})")
    for t in tasks:
        with st.expander(f"Task #{t['id']} — {t['city_name']}, {t['state']} (ID: {t['city_id']}) | DB Updated: {'Yes' if t['db_updated'] else 'No'}"):
            if not t["db_updated"]:
                mode = st.radio("Action", ["Confirm DB", "Return to QA"], horizontal=True, key=f"db_mode_{t['id']}")
                comment = st.text_area("Comment", value="", key=f"db_c_{t['id']}")
                if mode == "Return to QA":
                    qa_acc = st.text_input("QA Team Accuracy (%)", value="", key=f"db_acc_{t['id']}")
                    if st.button("Return to QA", key=f"db_ret_{t['id']}"):
                        if len(comment.strip()) < 2 or not qa_acc.strip():
                            st.error("Enter both Comment and QA Team Accuracy (%).")
                        else:
                            with get_conn() as conn:
                                conn.execute("UPDATE update_tasks SET status='ready_for_qa', db_notes=%s, db_is_qa_mistake=TRUE, qa_accuracy_pct=%s, updated_at=NOW() WHERE id=%s", (comment.strip(), float(qa_acc), t["id"]))
                                conn.execute("INSERT INTO task_errors (task_id, city_id, created_by, target_role, comment) VALUES (%s,%s,%s,'team_lead_qa',%s)", (t["id"], t["city_id"], user["id"], comment.strip()))
                            st.rerun()
                else:
                    if st.button("Confirm DB Updated", key=f"db_ok_{t['id']}"):
                        with get_conn() as conn:
                            conn.execute("UPDATE update_tasks SET db_updated=TRUE, db_updated_by=%s, db_updated_at=NOW(), db_notes=COALESCE(%s, db_notes), updated_at=NOW() WHERE id=%s", (user["id"], comment.strip() or None, t["id"]))
                        st.rerun()


def main():
    user = st.session_state.get("user")
    if not user:
        render_login()
        return

    top1, top2 = st.columns([4, 1])
    top1.title(f"Zoning Data Workflow — {user['name']} ({user['role']})")
    if top2.button("Logout"):
        st.session_state.pop("user", None)
        st.rerun()

    f1, f2, f3 = st.columns(3)
    search = f1.text_input("Search by City ID or City Name...")
    state = f2.text_input("Filter State (e.g. TX)")
    db_filter = f3.selectbox("DB Status", ["Any", "Yes", "No"])

    tasks = fetch_tasks(user, search=search, state=state.upper().strip(), db_filter=db_filter)

    if user["role"] == "admin":
        render_admin_tabs(user, tasks)
    elif user["role"] == "data_team":
        render_data_team(user, tasks)
    elif user["role"] == "team_lead_qa":
        render_qa_team(user, tasks)
    elif user["role"] == "db_team":
        render_db_team(user, tasks)


if __name__ == "__main__":
    main()
