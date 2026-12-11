import httpx
import pytest
from fastapi.testclient import TestClient

from app import db, service
from app.http import set_transport
from app.main import app


@pytest.fixture
def web():
    with TestClient(app, follow_redirects=False) as c:
        yield c


def add_video(vid="v1", w=1080, h=1920):
    from app.targets import classify
    db.run("INSERT INTO videos(id,name,mime,width,height,orientation,duration_ms,modified,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
           (vid, "เที่ยวภูเก็ต.mp4", "video/mp4", w, h, classify(w, h), 90000, db.now_iso(), db.now_iso()))


def test_pages_render_empty(web):
    for path in ("/", "/library", "/queue"):
        assert web.get(path).status_code == 200


def test_password_protection(web, monkeypatch):
    monkeypatch.setenv("APP_PASSWORD", "secret")
    assert web.get("/").status_code == 401
    assert web.get("/", auth=("me", "wrong")).status_code == 401
    assert web.get("/", auth=("me", "secret")).status_code == 200


def test_refuses_to_start_public_without_password(monkeypatch):
    monkeypatch.setenv("BASE_URL", "https://clips.example.com")
    monkeypatch.setenv("APP_PASSWORD", "")
    with pytest.raises(RuntimeError, match="APP_PASSWORD"):
        with TestClient(app):
            pass


def test_csrf_blocks_foreign_origin(web):
    r = web.post("/settings", data={"drive_folder": "x"}, headers={"origin": "https://evil.example"})
    assert r.status_code == 403
    r = web.post("/settings", data={"drive_folder": "x"}, headers={"origin": "http://testserver"})
    assert r.status_code == 303


def test_settings_parse_drive_url(web):
    web.post("/settings", data={"drive_folder": "https://drive.google.com/drive/folders/1AbC_dEf-9?usp=sharing",
                                "style_notes": " โทนเป็นกันเอง "})
    assert db.kv_get("drive_folder") == "1AbC_dEf-9" and db.kv_get("style_notes") == "โทนเป็นกันเอง"


def test_oauth_redirect_and_state_check(web):
    r = web.get("/connect/google")
    assert r.status_code == 307 and r.headers["location"].startswith("https://accounts.google.com/")
    assert "access_type=offline" in r.headers["location"] and "youtube.upload" in r.headers["location"]
    state = r.headers["location"].split("state=")[1].split("&")[0]

    def h(req):
        assert req.url.host == "oauth2.googleapis.com"
        return httpx.Response(200, json={"access_token": "A", "refresh_token": "R", "expires_in": 3600})

    set_transport(httpx.MockTransport(h))
    bad = web.get("/connect/google/callback?state=forged&code=c")
    assert "state" in bad.headers["location"] and db.account_get("google") is None
    ok = web.get(f"/connect/google/callback?state={state}&code=c")
    assert db.account_get("google")["refresh_token"] == "R" and "msg=" in ok.headers["location"]
    assert web.get(f"/connect/google/callback?state={state}&code=c").headers["location"].count("state") >= 1  # ใช้ซ้ำไม่ได้


def test_meta_oauth_picks_pages(web):
    r = web.get("/connect/meta")
    assert r.headers["location"].startswith("https://www.facebook.com/")
    state = r.headers["location"].split("state=")[1].split("&")[0]

    def h(req):
        p = req.url.path
        if p.endswith("/oauth/access_token"):
            return httpx.Response(200, json={"access_token": "LONG"})
        return httpx.Response(200, json={"data": [
            {"id": "P1", "name": "เพจ A", "access_token": "pt1", "instagram_business_account": {"id": "I1", "username": "a_ig"}},
            {"id": "P2", "name": "เพจ B", "access_token": "pt2"}]})

    set_transport(httpx.MockTransport(h))
    web.get(f"/connect/meta/callback?state={state}&code=c")
    assert db.account_get("meta")["page_id"] == "P1" and db.account_get("meta")["ig_user_id"] == "I1"
    web.post("/meta/select", data={"page_id": "P2"})
    assert db.account_get("meta")["page_id"] == "P2" and db.account_get("meta")["ig_user_id"] == ""
    assert "เพจ A" in web.get("/").text  # หน้าหลักแสดงตัวเลือกเปลี่ยน Page


def test_video_page_prechecks_targets_by_orientation(web):
    add_video("vert", 1080, 1920)
    html = web.get("/video/vert").text
    for t in ("tiktok", "instagram_reels", "youtube_shorts"):
        assert f'name="use_{t}" checked' in html
    for t in ("youtube", "facebook_page"):
        assert f'name="use_{t}" checked' not in html


def test_schedule_flow_end_to_end(web, monkeypatch):
    monkeypatch.setenv("DRY_RUN", "1")
    add_video()
    r = web.post("/video/v1/save", data={
        "action": "schedule", "use_tiktok": "on", "caption_tiktok": "แคปชั่น #เที่ยว", "when_tiktok": "2999-01-01T09:00",
        "use_youtube_shorts": "on", "title_youtube_shorts": "", "caption_youtube_shorts": "x", "when_youtube_shorts": "2999-01-01T09:00"})
    assert r.status_code == 303 and "ข้าม" in __import__("urllib.parse").parse.unquote(r.headers["location"])  # Shorts ไม่มีชื่อ -> ข้าม
    jobs = db.q("SELECT * FROM jobs")
    assert len(jobs) == 1 and jobs[0]["target"] == "tiktok" and jobs[0]["status"] == "scheduled"
    assert jobs[0]["scheduled_at"] == "2999-01-01T02:00:00Z"  # 09:00 เวลาไทย = 02:00 UTC
    q = web.get("/queue").text
    assert "TikTok" in q and "ตั้งเวลาแล้ว" in q
    # ฟอร์มโหลดค่าที่บันทึกไว้กลับมาแสดง (เวลาแสดงเป็นเวลาไทย)
    v = web.get("/video/v1").text
    assert "แคปชั่น #เที่ยว" in v and 'value="2999-01-01T09:00"' in v


def test_post_now_then_queue_shows_done_and_cannot_double_post(web, monkeypatch):
    monkeypatch.setenv("DRY_RUN", "1")
    add_video()
    web.post("/video/v1/save", data={"action": "now", "use_tiktok": "on", "caption_tiktok": "hi"})
    assert service.run_due_jobs() == 1
    assert "dry-run://tiktok" in web.get("/queue").text
    v = web.get("/video/v1").text
    assert "โพสต์แล้ว" in v and 'name="use_tiktok" checked' not in v  # ไม่ติ๊กให้โพสต์ซ้ำโดยไม่ตั้งใจ


def test_job_actions(web):
    add_video()
    jid = service.save_job("v1", "tiktok", "", "c", "2999-01-01T00:00:00Z", "scheduled")
    web.post(f"/job/{jid}/cancel")
    assert db.one("SELECT status FROM jobs WHERE id=?", (jid,))["status"] == "draft"
    db.run("UPDATE jobs SET status='failed', error='x' WHERE id=?", (jid,))
    web.post(f"/job/{jid}/retry")
    assert db.one("SELECT status FROM jobs WHERE id=?", (jid,))["status"] == "scheduled"
    web.post(f"/job/{jid}/delete")
    assert db.one("SELECT 1 FROM jobs WHERE id=?", (jid,)) is None
