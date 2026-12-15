"""PostgreSQL database connection helpers using psycopg3."""

from contextlib import contextmanager
from typing import Iterator
import psycopg
from psycopg.rows import dict_row

from .config import settings


@contextmanager
def get_conn() -> Iterator[psycopg.Connection]:
    """Yield a PostgreSQL connection with dict_row factory and automatic transaction handling."""
    conn = psycopg.connect(settings.database_url, row_factory=dict_row)
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def get_db() -> Iterator[psycopg.Connection]:
    """FastAPI dependency yielding a database connection."""
    with get_conn() as conn:
        yield conn
