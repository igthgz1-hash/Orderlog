"""ตั้งค่าทั้งหมดอ่านจาก environment variables (หรือไฟล์ .env) — อ่านใหม่ทุกครั้งที่เรียก เพื่อให้ทดสอบง่าย"""
import os
from pathlib import Path


def load_dotenv(path: str = ".env") -> None:
    p = Path(path)
    if not p.exists():
        return
    for line in p.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


def env(name: str, default: str = "") -> str:
    return os.environ.get(name, default)


def base_url() -> str:
    return env("BASE_URL", "http://localhost:8000").rstrip("/")


def data_dir() -> Path:
    d = Path(env("DATA_DIR", "./data"))
    d.mkdir(parents=True, exist_ok=True)
    return d


def is_local() -> bool:
    return base_url().startswith(("http://localhost", "http://127.0.0.1"))


def dry_run() -> bool:
    return env("DRY_RUN", "0") == "1"


def graph_version() -> str:
    return env("META_GRAPH_VERSION", "v21.0")
