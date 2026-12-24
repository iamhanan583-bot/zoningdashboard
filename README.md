# Zoning Data Workflow Dashboard

Role-based Zoning Data Workflow Dashboard supporting two deployment modes:
- **FastAPI Backend + PostgreSQL + HTML/CSS/JS** (full server-side auth, disk storage, up to configured `MAX_UPLOAD_MB`).
- **Streamlit Demo + Supabase Auth & Private Storage** (browser-side `streamlit_shim.js` using only the Supabase **publishable/anon** key, private bucket `zoning-task-files`, configured `STREAMLIT_MAX_UPLOAD_MB` default **50 MiB**).

---

## Requirements
- **Python 3.11+**
- **PostgreSQL 14+** (local server, pgAdmin 4, AWS RDS, Neon, Supabase, etc.)

---

## 1. Database Setup
1. Create an empty PostgreSQL database (for example, `zoning_dashboard`).
2. Run `database/schema.sql`.
3. For **Supabase / Streamlit** deployments, also run `database/supabase_rls_and_storage.sql` in the Supabase SQL Editor to enable Row Level Security, CHECK constraints, unique latest-file index, and create the private `zoning-task-files` Storage bucket with least-privilege policies.

---

## 2. Environment Configuration
Copy `backend/.env.example` to `backend/.env` and set real values (never commit `.env` or secret keys):

```env
APP_ENV=production
DATABASE_URL=postgresql://DB_USER:STRONG_PASSWORD@HOST:5432/zoning_dashboard
JWT_SECRET_KEY=<32+ random characters>
CORS_ORIGINS=https://your-domain.example
STORAGE_DIR=/persistent/path/to/storage
MAX_UPLOAD_MB=500
```

- In `APP_ENV=production`, the FastAPI app **refuses to start** if `JWT_SECRET_KEY` is missing/default/short or `DATABASE_URL` contains predictable default credentials.
- For **Streamlit Cloud**, set only the following in **App Settings → Secrets** (or environment variables):
  - `SUPABASE_URL`
  - `SUPABASE_ANON_KEY` (publishable/anon key ONLY — **never** `service_role` or `sb_secret_`)
  - `SUPABASE_STORAGE_BUCKET=zoning-task-files`
  - `STREAMLIT_MAX_UPLOAD_MB=50`

---

## 3. Install & Seed Initial Users (No Hardcoded Passwords)
**Windows (PowerShell):**
```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\activate
pip install -r requirements.txt
# Supply initial passwords via env vars (min 12 chars):
$env:SEED_DEFAULT_PASSWORD="<STRONG_INITIAL_PASSWORD>"
python seed.py
```

**Linux / macOS:**
```bash
cd backend
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
SEED_DEFAULT_PASSWORD="<STRONG_INITIAL_PASSWORD>" python seed.py
```

For development/testing tools (`pytest`, `httpx`), install `backend/requirements-dev.txt`.

---

## 4. Running the Application

### FastAPI Backend
```bash
cd backend
uvicorn app.main:app --host 0.0.0.0 --port 8000
```
Open **http://localhost:8000**.

### Streamlit Demo
```bash
streamlit run streamlit_app.py
```

Users must exist in **Supabase Auth** (with `users.auth_user_id` matching their Supabase Auth UUID, or matching email backfilled by `database/supabase_rls_and_storage.sql`).

---

## Upload Limits (Separate by Mode)
- **FastAPI Backend:** Default `500 MiB` (`MAX_UPLOAD_MB`). Enforced on disk with ZIP bomb and path-traversal validation.
- **Streamlit Demo:** Default `50 MiB` (`STREAMLIT_MAX_UPLOAD_MB`), aligned with the Supabase Storage bucket `file_size_limit`. Browser uploads real ZIP bytes directly to the private bucket with SHA-256 metadata and no dummy ZIP fallback.
