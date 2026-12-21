"""Authentication and user management endpoints."""

from fastapi import APIRouter, Depends, HTTPException, status
import psycopg

from ..db import get_db
from ..schemas import CreateUserRequest, LoginRequest, UpdateUserRequest
from ..security import create_access_token, get_current_user, hash_password, require_roles, verify_password

router = APIRouter(prefix="/api/auth", tags=["auth"])


@router.post("/login")
def login(payload: LoginRequest, conn: psycopg.Connection = Depends(get_db)):
    user = conn.execute(
        "SELECT id, name, email, password_hash, role, lead_id, is_active FROM users WHERE LOWER(email) = LOWER(%s)",
        (payload.email,),
    ).fetchone()
    if not user or not verify_password(payload.password, user["password_hash"]):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid email or password")
    if not user["is_active"]:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Account is disabled")
    if payload.expected_role and user["role"] != payload.expected_role:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"Access denied: this account belongs to '{user['role']}', not '{payload.expected_role}' portal.",
        )

    token = create_access_token(user["id"], user["role"], user["name"])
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
    existing = conn.execute("SELECT id FROM users WHERE LOWER(email) = LOWER(%s)", (payload.email,)).fetchone()
    if existing:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Email already exists")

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
    _: dict = Depends(require_roles("admin")),
    conn: psycopg.Connection = Depends(get_db),
):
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
    if payload.password:
        fields.append("password_hash = %s")
        values.append(hash_password(payload.password))

    if not fields:
        raise HTTPException(status_code=400, detail="No fields to update")

    values.append(user_id)
    row = conn.execute(
        f"UPDATE users SET {', '.join(fields)} WHERE id = %s RETURNING id, name, email, role, lead_id, is_active",
        values,
    ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="User not found")
    return dict(row)
