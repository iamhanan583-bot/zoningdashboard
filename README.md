# Zoning Data Workflow Dashboard

Python (FastAPI) + PostgreSQL (pgAdmin 4) + Role-Based Web Dashboard for tracking zoning-data updates across cities.

## Setup Instructions

1. **Create Database & Structure in pgAdmin 4**
   - Open pgAdmin 4, right-click **Databases** -> **Create** -> **Database...**
   - Name: `zoning_dashboard` -> Click **Save**.
   - Open **Query Tool** on `zoning_dashboard`, load `database/schema.sql`, and execute it.
   - *(Note: `database/schema.sql` creates the database tables and structure only.)*

2. **Configure `.env`**
   - Copy `backend/.env.example` to `backend/.env`.
   - Update `DATABASE_URL`, `JWT_SECRET_KEY`, and `STORAGE_DIR` for your server:
     ```env
     DATABASE_URL=postgresql://postgres:YOUR_PASSWORD@localhost:5432/zoning_dashboard
     JWT_SECRET_KEY=replace-with-a-long-random-secret-key
     ACCESS_TOKEN_EXPIRE_MINUTES=720
     STORAGE_DIR=/path/to/zoning-workflow-dashboard/storage
     ```

3. **Create Virtual Environment & Install Dependencies**
   ```powershell
   cd backend
   python -m venv .venv
   .\.venv\Scripts\activate
   pip install -r requirements.txt
   ```

4. **Create Default Users**
   ```powershell
   python seed.py
   ```
   *(Optional: run `python seed_demo_data.py` only if you want sample demo cities/tasks; otherwise log in as Admin and upload your Master Cities CSV from the Imports tab.)*

5. **Start the Server**
   ```powershell
   uvicorn app.main:app --host 0.0.0.0 --port 8000
   ```
   Open **http://localhost:8000** (or `http://<SERVER-IP>:8000`) in your browser.

## Default Accounts (After Running `seed.py`)
| Role | Email | Password |
| :--- | :--- | :--- |
| Administrator | `admin@zoning.local` | `Admin@123` |
| Data Team | `akhan@zoning.local` | `Data@123` |
| Data Team | `sali@zoning.local` | `Data@123` |
| Team Lead / QA | `tahmed@zoning.local` | `Qa@12345` |
| Database Team | `dbteam@zoning.local` | `Db@12345` |
