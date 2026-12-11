import httpx
import pytest

from app import db, service
from app.http import set_transport
from app.publishers import dispatch
from app.targets import classify, default_targets


def add_video(vid="v1", w=1920, h=1080, name="a.mp4"):
    db.run("INSERT INTO videos(id,name,mime,width,height,orientation,created_at) VALUES(?,?,?,?,?,?,?)",
           (vid, name, "video/mp4", w, h, classify(w, h), db.now_iso()))


def test_classify_and_defaults():
    assert classify(1920, 1080) == "horizontal" and classify(1080, 1920) == "vertical"
    assert classify(None, None) == "unknown"
    assert default_targets("horizontal") == ["youtube", "facebook_page"]
    assert set(default_targets("vertical")) == {"youtube_shorts", "tiktok", "instagram_reels"}
    assert default_targets("unknown") == []


def test_timezone_roundtrip():
    # 18:30 เวลาไทย = 11:30 UTC
    assert service.local_to_utc_iso("2026-12-12T18:30") == "2026-12-12T11:30:00Z"
    assert service.utc_to_local("2026-12-12T11:30:00Z", "%H:%M") == "18:30"


def test_sync_drive_walks_subfolders_and_keeps_manual_orientation(google_account):
    db.kv_set("drive_folder", "ROOT")

    def h(req: httpx.Request):
        q = req.url.params["q"]
        if "'ROOT' in parents" in q:
            return httpx.Response(200, json={"files": [
                {"id": "SUB", "name": "Vertical", "mimeType": "application/vnd.google-apps.folder"},
                {"id": "A", "name": "long.mp4", "mimeType": "video/mp4", "size": "100",
                 "videoMediaMetadata": {"width": 1920, "height": 1080, "durationMillis": "600000"}},
                {"id": "N", "name": "notes.txt", "mimeType": "text/plain"}]})
        if "'SUB' in parents" in q:
            return httpx.Response(200, json={"files": [
                {"id": "B", "name": "short.mp4", "mimeType": "video/mp4", "size": "50",
                 "videoMediaMetadata": {"width": 1080, "height": 1920, "durationMillis": "30000"}},
                {"id": "C", "name": "processing.mp4", "mimeType": "video/mp4", "size": "50"}]})
        return httpx.Response(400)

    set_transport(httpx.MockTransport(h))
    assert service.sync_drive() == 3
    o = {r["id"]: r["orientation"] for r in db.q("SELECT id, orientation FROM videos")}
    assert o == {"A": "horizontal", "B": "vertical", "C": "unknown"}
    db.run("UPDATE videos SET orientation='vertical' WHERE id='A'")  # ผู้ใช้แก้เอง
    service.sync_drive()
    assert db.one("SELECT orientation FROM videos WHERE id='A'")["orientation"] == "vertical"


def test_run_due_jobs_dry_run(monkeypatch):
    monkeypatch.setenv("DRY_RUN", "1")
    add_video()
    j_due = service.save_job("v1", "youtube", "t", "c", "2020-01-01T00:00:00Z", "scheduled")
    j_future = service.save_job("v1", "facebook_page", "t", "c", "2999-01-01T00:00:00Z", "scheduled")
    j_draft = service.save_job("v1", "tiktok", "", "c", "2020-01-01T00:00:00Z", "draft")
    assert service.run_due_jobs() == 1
    st = {r["id"]: r["status"] for r in db.q("SELECT id,status FROM jobs")}
    assert st == {j_due: "done", j_future: "scheduled", j_draft: "draft"}
    assert db.one("SELECT result_url FROM jobs WHERE id=?", (j_due,))["result_url"].startswith("dry-run://")
    assert service.run_due_jobs() == 0  # ไม่โพสต์ซ้ำ


def test_failure_is_recorded_and_not_reposted(monkeypatch):
    monkeypatch.setenv("DRY_RUN", "1")
    add_video()
    calls = []

    def boom(job, path):
        calls.append(job["id"])
        raise RuntimeError("quota")

    monkeypatch.setattr(dispatch, "publish", boom)
    jid = service.save_job("v1", "youtube", "t", "c", "2020-01-01T00:00:00Z", "scheduled")
    service.run_due_jobs()
    service.run_due_jobs()
    row = db.one("SELECT * FROM jobs WHERE id=?", (jid,))
    assert row["status"] == "failed" and "quota" in row["error"] and calls == [jid]


def test_one_failure_does_not_block_other_targets(monkeypatch):
    monkeypatch.setenv("DRY_RUN", "1")
    add_video()
    real = dispatch.publish

    def flaky(job, path):
        if job["target"] == "youtube":
            raise RuntimeError("no")
        return real(job, path)

    monkeypatch.setattr(dispatch, "publish", flaky)
    a = service.save_job("v1", "youtube", "t", "c", "2020-01-01T00:00:00Z", "scheduled")
    b = service.save_job("v1", "facebook_page", "t", "c", "2020-01-01T00:00:00Z", "scheduled")
    service.run_due_jobs()
    assert db.one("SELECT status FROM jobs WHERE id=?", (a,))["status"] == "failed"
    assert db.one("SELECT status FROM jobs WHERE id=?", (b,))["status"] == "done"


def test_recover_stuck_marks_failed_not_retried():
    add_video()
    jid = service.save_job("v1", "youtube", "t", "c", "2020-01-01T00:00:00Z", "scheduled")
    db.run("UPDATE jobs SET status='publishing' WHERE id=?", (jid,))
    assert service.recover_stuck() == 1
    assert db.one("SELECT status FROM jobs WHERE id=?", (jid,))["status"] == "failed"


def test_save_job_updates_existing_instead_of_duplicating():
    add_video()
    a = service.save_job("v1", "youtube", "t1", "c", None, "draft")
    b = service.save_job("v1", "youtube", "t2", "c", "2999-01-01T00:00:00Z", "scheduled")
    assert a == b and db.one("SELECT title FROM jobs WHERE id=?", (a,))["title"] == "t2"


def test_generate_captions_background_path(monkeypatch):
    monkeypatch.setenv("DRY_RUN", "1")
    monkeypatch.setenv("CAPTION_PROVIDER", "none")
    add_video()
    service.generate_captions("v1", ["youtube", "tiktok"])
    assert db.one("SELECT ai_status FROM videos WHERE id='v1'")["ai_status"] == "done"
    assert {r["target"] for r in db.q("SELECT target FROM jobs")} == {"youtube", "tiktok"}
    # ไม่เขียนทับงานที่ตั้งเวลาไว้แล้ว
    j = service.save_job("v1", "youtube", "keep", "keep", "2999-01-01T00:00:00Z", "scheduled")
    service.generate_captions("v1", ["youtube"])
    assert db.one("SELECT title,status FROM jobs WHERE id=?", (j,))["title"] == "keep"
    assert db.one("SELECT COUNT(*) n FROM jobs WHERE target='youtube'")["n"] == 1  # ไม่สร้างร่างซ้ำ
