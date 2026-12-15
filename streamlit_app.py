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


def _secret(key: str) -> str:
    try:
        if key in st.secrets:
            return str(st.secrets[key]).strip()
    except Exception:
        pass
    return os.getenv(key, "").strip()


SUPABASE_URL = _secret("SUPABASE_URL").rstrip("/")
if "/rest/v1" in SUPABASE_URL:
    SUPABASE_URL = SUPABASE_URL.split("/rest/v1")[0].rstrip("/")
if not SUPABASE_URL:
    db_url = _secret("DATABASE_URL")
    m = re.search(r"postgres\.([a-z0-9]+)[:@]", db_url)
    if m:
        SUPABASE_URL = f"https://{m.group(1)}.supabase.co"

SUPABASE_KEY = _secret("SUPABASE_KEY")

if not SUPABASE_URL or not SUPABASE_KEY:
    st.error("Missing SUPABASE_URL or SUPABASE_KEY in Streamlit Secrets.")
    st.stop()

BASE_DIR = Path(__file__).resolve().parent
html_text = (BASE_DIR / "frontend" / "index.html").read_text(encoding="utf-8")
css_text = (BASE_DIR / "frontend" / "styles.css").read_text(encoding="utf-8")
vendor_js = (BASE_DIR / "frontend" / "vendor-offline.js").read_text(encoding="utf-8")
shim_js = (BASE_DIR / "streamlit_shim.js").read_text(encoding="utf-8")
app_js = (BASE_DIR / "frontend" / "app.js").read_text(encoding="utf-8")

cfg_script = f"<script>window.__SB_CFG__ = {json.dumps({'url': SUPABASE_URL, 'key': SUPABASE_KEY})};</script>"
html_text = html_text.replace('<link rel="stylesheet" href="/static/styles.css" />', f"<style>{css_text}</style>")
html_text = html_text.replace('<script src="/static/vendor-offline.js"></script>', f"<script>{vendor_js}</script>\n{cfg_script}\n<script>{shim_js}</script>")
html_text = html_text.replace('<script src="/static/app.js"></script>', f"<script>{app_js}</script>")

components.html(html_text, height=900, scrolling=True)
