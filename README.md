# Zoning Data Workflow Dashboard

Role-based Zoning Data Workflow Dashboard built with **FastAPI (Python)**, **PostgreSQL 14+**, and **HTML/CSS/JS**.

---

## Requirements
- **Python 3.11+**
- **PostgreSQL 14+** (any PostgreSQL instance: local server, pgAdmin 4, AWS RDS, Neon, Supabase, DigitalOcean, etc.)

---

## 1. Database Setup (Works With Any PostgreSQL 14+ Server)
1. Create an empty PostgreSQL database (for example, `zoning_dashboard`).
2. Run `database/schema.sql` against that database (via `psql`, pgAdmin 4 Query Tool, or your database provider's SQL console).
   - `database/schema.sql` creates the tables, indexes, and schema structure only.

---

## 2. Environment Configuration
Copy `backend/.env.example` to `backend/.env` and configure the values for your environment:

```env
DATABASE_URL=postgresql://USER:PASSWORD@HOST:5432/zoning_dashboard
JWT_SECRET_KEY=replace-with-a-long-random-secret-key
ACCESS_TOKEN_EXPIRE_MINUTES=720
STORAGE_DIR=/absolute/path/to/storage
```

- For managed cloud PostgreSQL providers that require SSL, append `?sslmode=require` to `DATABASE_URL`.
- Optional: set `GOOGLE_CREDENTIALS_PATH`, `GOOGLE_SHEET_ID`, and `GOOGLE_SHEET_TAB` if enabling Google Sheets sync.

---

## 3. Install & Seed Initial Users
**Windows (PowerShell):**
```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\activate
pip install -r requirements.txt
python seed.py
```

**Linux / macOS:**
```bash
cd backend
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
python seed.py
```

- `seed.py` creates the initial role accounts.
- *(Optional)* Run `python seed_demo_data.py` only if you want sample demo cities and tasks; for production, log in as Admin and upload your Master Cities CSV from the **Imports** tab.

---

## 4. Running the Application

### Local / Development
```bash
cd backend
uvicorn app.main:app --host 0.0.0.0 --port 8000
```
Open **http://localhost:8000** (or `http://<SERVER-IP>:8000`).

### Production (Own Server / VPS / Cloud Platform)
- **Working / Root Directory:** `backend`
- **Build Command:** `pip install -r requirements.txt`
- **Start Command:** `uvicorn app.main:app --host 0.0.0.0 --port $PORT` (or `--port 8000` behind Nginx / a reverse proxy)
- Ensure `STORAGE_DIR` points to a persistent directory on the server so uploaded city ZIP packages persist across restarts.

---

## Default Accounts (Created by `seed.py`)
| Role | Email | Password |
| :--- | :--- | :--- |
| Administrator | `admin@zoning.local` | `Admin@123` |
| Data Team | `akhan@zoning.local` | `Data@123` |
| Data Team | `sali@zoning.local` | `Data@123` |
| Team Lead / QA | `tahmed@zoning.local` | `Qa@12345` |
| Database Team | `dbteam@zoning.local` | `Db@12345` |

*Change all default passwords immediately after first login in production.*
