import base64
import json
import os
import re
from pathlib import Path

import streamlit as st
import streamlit.components.v1 as components

st.set_page_config(
    page_title="Zoning Data Workflow Dashboard",
    layout="wide",
    initial_sidebar_state="collapsed",
)

st.markdown(
    """
    <style>
        #MainMenu {visibility: hidden;}
        header {visibility: hidden;}
        footer {visibility: hidden;}
        .block-container { padding: 0rem !important; margin: 0rem !important; max-width: 100% !important; }
        iframe { position: fixed; top: 0; left: 0; width: 100vw !important; height: 100vh !important; border: none; margin: 0; padding: 0; overflow: hidden; z-index: 999999; }
    </style>
    """,
    unsafe_allow_html=True,
)


def _secret(key: str, default: str = "") -> str:
    try:
        if key in st.secrets:
            return str(st.secrets[key]).strip()
    except Exception:
        pass
    return os.getenv(key, default).strip()


def _is_privileged_supabase_key(key: str) -> bool:
    if key.startswith("sb_secret_"):
        return True
    parts = key.split(".")
    if len(parts) == 3:
        try:
            pad = "=" * (-len(parts[1]) % 4)
            payload = json.loads(base64.urlsafe_b64decode(parts[1] + pad).decode("utf-8"))
            return payload.get("role") == "service_role"
        except Exception:
            return False
    return False


SUPABASE_URL = _secret("SUPABASE_URL").rstrip("/")
if "/rest/v1" in SUPABASE_URL:
    SUPABASE_URL = SUPABASE_URL.split("/rest/v1")[0].rstrip("/")
if not SUPABASE_URL:
    db_url = _secret("DATABASE_URL")
    m = re.search(r"postgres\.([a-z0-9]+)[:@]", db_url)
    if m:
        SUPABASE_URL = f"https://{m.group(1)}.supabase.co"

SUPABASE_ANON_KEY = _secret("SUPABASE_ANON_KEY") or _secret("SUPABASE_KEY")
SUPABASE_STORAGE_BUCKET = _secret("SUPABASE_STORAGE_BUCKET", "zoning-task-files")
try:
    MAX_UPLOAD_MB = max(1, int(_secret("MAX_UPLOAD_MB", "50")))
except ValueError:
    MAX_UPLOAD_MB = 50

if not SUPABASE_URL or not SUPABASE_ANON_KEY:
    st.error("Missing SUPABASE_URL or SUPABASE_ANON_KEY in Streamlit Secrets.")
    st.stop()

if _is_privileged_supabase_key(SUPABASE_ANON_KEY):
    st.error(
        "Security block: a Supabase service_role/secret key must NEVER be exposed to the browser. "
        "Set SUPABASE_ANON_KEY to your publishable/anon key only and rotate the leaked secret key."
    )
    st.stop()

BASE_DIR = Path(__file__).resolve().parent
html_text = (BASE_DIR / "frontend" / "index.html").read_text(encoding="utf-8")
css_text = (BASE_DIR / "frontend" / "styles.css").read_text(encoding="utf-8")
vendor_js = (BASE_DIR / "frontend" / "vendor-offline.js").read_text(encoding="utf-8")
shim_js = (BASE_DIR / "streamlit_shim.js").read_text(encoding="utf-8")
app_js = (BASE_DIR / "frontend" / "app.js").read_text(encoding="utf-8")

cfg = {
    "url": SUPABASE_URL,
    "anonKey": SUPABASE_ANON_KEY,
    "bucket": SUPABASE_STORAGE_BUCKET,
    "maxUploadMb": MAX_UPLOAD_MB,
}
cfg_script = f"<script>window.__SB_CFG__ = {json.dumps(cfg)};</script>"
html_text = html_text.replace('<link rel="stylesheet" href="/static/styles.css" />', f"<style>{css_text}</style>")
html_text = html_text.replace(
    '<script src="/static/vendor-offline.js"></script>',
    f"<script>{vendor_js}</script>\n{cfg_script}\n<script>{shim_js}</script>",
)
html_text = html_text.replace('<script src="/static/app.js"></script>', f"<script>{app_js}</script>")

components.html(html_text, height=900, scrolling=True)
