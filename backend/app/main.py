"""FastAPI entry point for the Zoning Data Workflow Dashboard."""

from contextlib import asynccontextmanager
from pathlib import Path
from apscheduler.schedulers.background import BackgroundScheduler
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from .config import settings
from .db import get_conn
from .routers import auth, cities, dashboard, imports, tasks
from .services.sheets_service import get_sheet_settings, sync_google_sheet

FRONTEND_DIR = Path(__file__).resolve().parent.parent.parent / "frontend"
scheduler = BackgroundScheduler()


def _scheduled_sheet_sync() -> None:
    try:
        with get_conn() as conn:
            cfg = get_sheet_settings(conn)
            if cfg.get("google_sheet_id"):
                sync_google_sheet(conn, synced_by=None)
    except Exception:
        pass


@asynccontextmanager
async def lifespan(app: FastAPI):
    interval_mins = 30
    try:
        with get_conn() as conn:
            interval_mins = get_sheet_settings(conn).get("google_sheet_sync_interval_minutes", 30)
    except Exception:
        pass

    scheduler.add_job(_scheduled_sheet_sync, "interval", minutes=max(5, interval_mins), id="sheet_sync", replace_existing=True)
    scheduler.start()
    try:
        yield
    finally:
        scheduler.shutdown(wait=False)


_is_prod = settings.app_env.lower() == "production"
app = FastAPI(
    title="Zoning Data Workflow Dashboard",
    version="1.0.0",
    lifespan=lifespan,
    docs_url=None if _is_prod else "/docs",
    redoc_url=None if _is_prod else "/redoc",
    openapi_url=None if _is_prod else "/openapi.json",
)

allowed_origins = settings.cors_origin_list()
app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_credentials=bool(allowed_origins),
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
)


@app.middleware("http")
async def security_headers_middleware(request: Request, call_next):
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    response.headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()"
    response.headers["Content-Security-Policy"] = (
        "default-src 'self'; "
        "script-src 'self' 'unsafe-inline'; "
        "style-src 'self' 'unsafe-inline'; "
        "img-src 'self' data: blob:; "
        "connect-src 'self'; "
        "frame-ancestors 'none'; "
        "base-uri 'self';"
    )
    return response


app.include_router(auth.router)
app.include_router(cities.router)
app.include_router(imports.router)
app.include_router(tasks.router)
app.include_router(dashboard.router)


@app.get("/api/health")
def health():
    return {"status": "ok"}


if FRONTEND_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(FRONTEND_DIR)), name="static")

    @app.get("/")
    def serve_index():
        return FileResponse(str(FRONTEND_DIR / "index.html"))
