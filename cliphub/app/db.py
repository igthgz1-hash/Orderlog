import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone

from .config import data_dir

SCHEMA = """
CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS accounts(
  platform TEXT PRIMARY KEY, data TEXT NOT NULL, label TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS videos(
  id TEXT PRIMARY KEY, name TEXT, mime TEXT, size INTEGER,
  width INTEGER, height INTEGER, duration_ms INTEGER,
  orientation TEXT DEFAULT 'unknown', transcript TEXT DEFAULT '',
  ai_status TEXT DEFAULT '', modified TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS jobs(
  id INTEGER PRIMARY KEY AUTOINCREMENT, video_id TEXT NOT NULL, target TEXT NOT NULL,
  title TEXT DEFAULT '', caption TEXT DEFAULT '', scheduled_at TEXT,
  status TEXT DEFAULT 'draft', result_url TEXT DEFAULT '', error TEXT DEFAULT '',
  created_at TEXT, updated_at TEXT);
CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status, scheduled_at);
"""


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


@contextmanager
def conn():
    c = sqlite3.connect(data_dir() / "cliphub.db", timeout=30)
    c.row_factory = sqlite3.Row
    try:
        yield c
        c.commit()
    finally:
        c.close()


def init() -> None:
    with conn() as c:
        c.executescript(SCHEMA)


def q(sql: str, args: tuple = ()) -> list[sqlite3.Row]:
    with conn() as c:
        return c.execute(sql, args).fetchall()


def one(sql: str, args: tuple = ()):
    rows = q(sql, args)
    return rows[0] if rows else None


def run(sql: str, args: tuple = ()) -> int:
    with conn() as c:
        return c.execute(sql, args).lastrowid


# ---- key/value settings ----
def kv_get(k: str, default: str = "") -> str:
    r = one("SELECT v FROM kv WHERE k=?", (k,))
    return r["v"] if r else default


def kv_set(k: str, v: str) -> None:
    run("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", (k, v))


# ---- accounts (tokens) ----
def account_get(platform: str) -> dict | None:
    r = one("SELECT data FROM accounts WHERE platform=?", (platform,))
    return json.loads(r["data"]) if r else None


def account_label(platform: str) -> str | None:
    r = one("SELECT label FROM accounts WHERE platform=?", (platform,))
    return r["label"] if r else None


def account_set(platform: str, data: dict, label: str | None = None) -> None:
    if label is None:
        label = account_label(platform) or ""
    run(
        "INSERT INTO accounts(platform,data,label,updated_at) VALUES(?,?,?,?) "
        "ON CONFLICT(platform) DO UPDATE SET data=excluded.data,label=excluded.label,updated_at=excluded.updated_at",
        (platform, json.dumps(data), label, now_iso()),
    )


def account_delete(platform: str) -> None:
    run("DELETE FROM accounts WHERE platform=?", (platform,))
