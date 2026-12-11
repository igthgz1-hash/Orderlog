import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app import db  # noqa: E402
from app.http import set_transport  # noqa: E402


@pytest.fixture(autouse=True)
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("BASE_URL", "http://localhost:8000")
    monkeypatch.setenv("APP_PASSWORD", "")
    monkeypatch.setenv("DRY_RUN", "0")
    monkeypatch.setenv("TIMEZONE", "Asia/Bangkok")
    for k in ("GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "META_APP_ID", "META_APP_SECRET",
              "TIKTOK_CLIENT_KEY", "TIKTOK_CLIENT_SECRET"):
        monkeypatch.setenv(k, "x")
    db.init()
    yield
    set_transport(None)


@pytest.fixture
def google_account():
    db.account_set("google", {"access_token": "gtok", "refresh_token": "r", "expires_at": time.time() + 3000}, "ok")


@pytest.fixture
def video_file(tmp_path):
    p = tmp_path / "clip.mp4"
    p.write_bytes(b"0123456789" * 1000)  # 10,000 bytes
    return p
