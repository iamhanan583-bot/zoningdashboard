"""Authentication and user management endpoints."""

from fastapi import APIRouter, Depends, HTTPException, Request, status
import psycopg

from ..db import get_db
from ..schemas import CreateUserRequest, LoginRequest, UpdateUserRequest
from ..security import (
    LEAD_FOR_MEMBER_ROLE,
    check_login_rate_limit,
    clear_failed_logins,
    create_access_token,
    get_current_user,
    hash_password,
    record_failed_login,
    require_roles,
    validate_password_policy,
    verify_password,
)

router = APIRouter(prefix="/api/auth", tags=["auth"])


def _validate_lead_link(conn: psycopg.Connection, user_id: int | None, role: str, lead_id: int | None) -> None:
    if lead_id is None:
        return
    if user_id is not None and lead_id == user_id:
        raise HTTPException(status_code=400, detail="A user cannot be their own Lead")
    expected_lead_role = LEAD_FOR_MEMBER_ROLE.get(role)
    if not expected_lead_role:
        raise HTTPException(status_code=400, detail=f"Role '{role}' cannot be linked to a Lead")
    lead = conn.execute(
        "SELECT id, role, is_active, lead_id FROM users WHERE id = %s",
        (lead_id,),
    ).fetchone()
    if not lead or not lead["is_active"] or lead["role"] != expected_lead_role:
        raise HTTPException(
            status_code=400,
            detail=f"Linked Lead must be an active user with role '{expected_lead_role}'",
        )
    # Cycle protection
    seen = {user_id} if user_id is not None else set()
    cur = lead
    while cur and cur["lead_id"] is not None:
        if cur["id"] in seen:
            raise HTTPException(status_code=400, detail="Circular Lead reference detected")
        seen.add(cur["id"])
        cur = conn.execute("SELECT id, lead_id FROM users WHERE id = %s", (cur["lead_id"],)).fetchone()


def _ensure_not_last_active_admin(conn: psycopg.Connection, target_user_id: int) -> None:
    cnt = conn.execute(
        "SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND is_active = TRUE AND id <> %s",
        (target_user_id,),
    ).fetchone()["cnt"]
    if cnt == 0:
        raise HTTPException(status_code=400, detail="Cannot deactivate or demote the last active Admin")


@router.post("/login")
def login(payload: LoginRequest, request: Request, conn: psycopg.Connection = Depends(get_db)):
    client_ip = request.client.host if request.client else "unknown"
    rate_key = f"{client_ip}:{payload.email.strip().lower()}"
    check_login_rate_limit(rate_key)

    user = conn.execute(
        "SELECT id, name, email, password_hash, role, lead_id, is_active, COALESCE(token_version, 0) AS token_version FROM users WHERE LOWER(email) = LOWER(%s)",
        (payload.email,),
    ).fetchone()
    if not user or not verify_password(payload.password, user["password_hash"]):
        record_failed_login(rate_key)
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid email or password")
    if not user["is_active"]:
        record_failed_login(rate_key)
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Account is disabled")
    if payload.expected_role and user["role"] != payload.expected_role:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"Access denied: this account belongs to '{user['role']}', not '{payload.expected_role}' portal.",
        )

    clear_failed_logins(rate_key)
    token = create_access_token(user["id"], user["role"], user["name"], user["token_version"])
    return {
        "access_token": token,
        "token_type": "bearer",
        "user": {
            "id": user["id"],
            "name": user["name"],
            "email": user["email"],
            "role": user["role"],
            "lead_id": user["lead_id"],
        },
    }


@router.post("/logout")
def logout(user: dict = Depends(get_current_user), conn: psycopg.Connection = Depends(get_db)):
    conn.execute("UPDATE users SET token_version = COALESCE(token_version, 0) + 1 WHERE id = %s", (user["id"],))
    return {"ok": True}


@router.get("/me")
def me(user: dict = Depends(get_current_user)):
    return user


@router.get("/users")
def list_users(
    role: str | None = None,
    _: dict = Depends(require_roles("admin")),
    conn: psycopg.Connection = Depends(get_db),
):
    if role:
        rows = conn.execute(
            "SELECT id, name, email, role, lead_id, is_active, created_at FROM users WHERE role = %s ORDER BY name",
            (role,),
        ).fetchall()
    else:
        rows = conn.execute(
            "SELECT id, name, email, role, lead_id, is_active, created_at FROM users ORDER BY role, name"
        ).fetchall()
    return [dict(r) for r in rows]


@router.post("/users", status_code=status.HTTP_201_CREATED)
def create_user(
    payload: CreateUserRequest,
    _: dict = Depends(require_roles("admin")),
    conn: psycopg.Connection = Depends(get_db),
):
    validate_password_policy(payload.password)
    existing = conn.execute("SELECT id FROM users WHERE LOWER(email) = LOWER(%s)", (payload.email,)).fetchone()
    if existing:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Email already exists")
    _validate_lead_link(conn, None, payload.role, payload.lead_id)

    row = conn.execute(
        """
        INSERT INTO users (name, email, password_hash, role, lead_id)
        VALUES (%s, %s, %s, %s, %s)
        RETURNING id, name, email, role, lead_id, is_active, created_at
        """,
        (payload.name.strip(), payload.email.lower(), hash_password(payload.password), payload.role, payload.lead_id),
    ).fetchone()
    return dict(row)


@router.patch("/users/{user_id}")
def update_user(
    user_id: int,
    payload: UpdateUserRequest,
    admin: dict = Depends(require_roles("admin")),
    conn: psycopg.Connection = Depends(get_db),
):
    target = conn.execute("SELECT id, name, email, role, lead_id, is_active FROM users WHERE id = %s", (user_id,)).fetchone()
    if not target:
        raise HTTPException(status_code=404, detail="User not found")

    next_role = payload.role if payload.role is not None else target["role"]
    next_active = payload.is_active if payload.is_active is not None else target["is_active"]
    next_lead_id = payload.lead_id if "lead_id" in payload.model_fields_set else target["lead_id"]

    if user_id == admin["id"]:
        if next_active is False:
            raise HTTPException(status_code=400, detail="Admin cannot deactivate their own account")
        if next_role != "admin":
            raise HTTPException(status_code=400, detail="Admin cannot demote their own account")

    if target["role"] == "admin" and (next_role != "admin" or next_active is False):
        _ensure_not_last_active_admin(conn, user_id)

    _validate_lead_link(conn, user_id, next_role, next_lead_id)

    fields = []
    values = []
    if payload.name is not None:
        fields.append("name = %s")
        values.append(payload.name.strip())
    if payload.role is not None:
        fields.append("role = %s")
        values.append(payload.role)
    if "lead_id" in payload.model_fields_set:
        fields.append("lead_id = %s")
        values.append(payload.lead_id)
    if payload.is_active is not None:
        fields.append("is_active = %s")
        values.append(payload.is_active)
        if payload.is_active is False:
            fields.append("token_version = COALESCE(token_version, 0) + 1")
    if payload.password:
        validate_password_policy(payload.password)
        fields.append("password_hash = %s")
        values.append(hash_password(payload.password))
        fields.append("token_version = COALESCE(token_version, 0) + 1")

    if not fields:
        raise HTTPException(status_code=400, detail="No fields to update")

    values.append(user_id)
    row = conn.execute(
        f"UPDATE users SET {', '.join(fields)} WHERE id = %s RETURNING id, name, email, role, lead_id, is_active",
        values,
    ).fetchone()
    return dict(row)
