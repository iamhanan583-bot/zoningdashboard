"""Audit trail and exception logging helpers."""

from typing import Any
import json
import psycopg


def log_event(
    conn: psycopg.Connection,
    *,
    event_type: str,
    actor_id: int | None = None,
    task_id: int | None = None,
    city_id: str | None = None,
    old_value: str | None = None,
    new_value: str | None = None,
    metadata: dict[str, Any] | None = None,
) -> None:
    """Insert an immutable audit event into task_events."""
    conn.execute(
        """
        INSERT INTO task_events (task_id, city_id, actor_id, event_type, old_value, new_value, metadata)
        VALUES (%s, %s, %s, %s, %s, %s, %s::jsonb)
        """,
        (task_id, city_id, actor_id, event_type, old_value, new_value, json.dumps(metadata or {})),
    )


def log_exception(
    conn: psycopg.Connection,
    *,
    source_type: str,
    error_reason: str,
    reference_id: str | None = None,
    raw_identifier: str | None = None,
    details: dict[str, Any] | None = None,
) -> None:
    """Record a data-matching or synchronization exception for admin review."""
    conn.execute(
        """
        INSERT INTO exceptions_log (source_type, reference_id, raw_identifier, error_reason, details)
        VALUES (%s, %s, %s, %s, %s::jsonb)
        """,
        (source_type, reference_id, raw_identifier, error_reason, json.dumps(details or {})),
    )
