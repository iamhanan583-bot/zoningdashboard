"""Authentication, JWT token management (PyJWT), rate limiting, and RBAC."""

import re
import threading
import time
from collections import defaultdict, deque
from datetime import datetime, timedelta, timezone
from typing import Callable

import bcrypt
import jwt
import psycopg
from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from .config import settings
from .db import get_db

ALGORITHM = "HS256"
bearer_scheme = HTTPBearer(auto_error=False)

VALID_ROLES = (
    "admin",
    "data_team_lead",
    "data_team",
    "qa_team_lead",
    "team_lead_qa",
    "db_team_lead",
    "db_team",
)

LEAD_FOR_MEMBER_ROLE = {
    "data_team": "data_team_lead",
    "team_lead_qa": "qa_team_lead",
    "db_team": "db_team_lead",
}

_login_lock = threading.Lock()
_failed_logins: dict[str, deque[float]] = defaultdict(deque)


def check_login_rate_limit(key: str) -> None:
    now = time.monotonic()
    cutoff = now - settings.login_lockout_seconds
    with _login_lock:
        dq = _failed_logins[key]
        while dq and dq[0] < cutoff:
            dq.popleft()
        if len(dq) >= settings.login_max_attempts:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="Too many failed login attempts. Please wait before trying again.",
            )


def record_failed_login(key: str) -> None:
    now = time.monotonic()
    with _login_lock:
        _failed_logins[key].append(now)


def clear_failed_logins(key: str) -> None:
    with _login_lock:
        _failed_logins.pop(key, None)


def validate_password_policy(password: str) -> None:
    min_len = settings.min_password_length
    if not password or len(password) < min_len:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Password must be at least {min_len} characters long.",
        )
    if not re.search(r"[A-Za-z]", password) or not re.search(r"\d", password):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Password must contain at least one letter and one number.",
        )


def hash_password(password: str) -> str:
    """Hash a plaintext password using bcrypt."""
    return bcrypt.hashpw(password.encode("utf-8"), bcrypt.gensalt()).decode("utf-8")


def verify_password(plain_password: str, password_hash: str) -> bool:
    """Verify a plaintext password against a stored bcrypt hash."""
    try:
        return bcrypt.checkpw(plain_password.encode("utf-8"), password_hash.encode("utf-8"))
    except ValueError:
        return False


def create_access_token(user_id: int, role: str, name: str, token_version: int = 0) -> str:
    """Create a signed JWT access token bound to token_version."""
    now = datetime.now(timezone.utc)
    expire = now + timedelta(minutes=settings.access_token_expire_minutes)
    payload = {
        "sub": str(user_id),
        "role": role,
        "name": name,
        "tv": int(token_version),
        "iat": int(now.timestamp()),
        "exp": int(expire.timestamp()),
    }
    return jwt.encode(payload, settings.jwt_secret_key, algorithm=ALGORITHM)


def get_current_user(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
    conn: psycopg.Connection = Depends(get_db),
) -> dict:
    """Resolve and validate the authenticated user from Bearer JWT."""
    if not credentials:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Authentication required")

    try:
        payload = jwt.decode(credentials.credentials, settings.jwt_secret_key, algorithms=[ALGORITHM])
        user_id = int(payload["sub"])
        token_ver = int(payload.get("tv", 0))
    except (jwt.PyJWTError, KeyError, ValueError) as exc:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid or expired token") from exc

    row = conn.execute(
        "SELECT id, name, email, role, lead_id, is_active, COALESCE(token_version, 0) AS token_version FROM users WHERE id = %s",
        (user_id,),
    ).fetchone()
    if not row or not row["is_active"]:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="User inactive or not found")
    if int(row["token_version"]) != token_ver:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Session invalidated. Please sign in again.")
    return {
        "id": row["id"],
        "name": row["name"],
        "email": row["email"],
        "role": row["role"],
        "lead_id": row["lead_id"],
        "is_active": row["is_active"],
    }


def require_roles(*allowed_roles: str) -> Callable:
    """Return a FastAPI dependency enforcing that the current user holds one of allowed_roles."""

    def _checker(user: dict = Depends(get_current_user)) -> dict:
        if user["role"] not in allowed_roles:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"Requires one of roles: {', '.join(allowed_roles)}",
            )
        return user

    return _checker
