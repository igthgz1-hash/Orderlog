import json
import time

import httpx
import pytest

from app import db
from app.http import set_transport
from app.publishers import facebook, instagram, tiktok, youtube
from app.publishers.base import PublishError

JOB = {"id": 1, "title": "ชื่อคลิป", "caption": "คำอธิบาย #ทดสอบ", "target": "x"}


def mock(handler):
    set_transport(httpx.MockTransport(handler))


def test_youtube_resumable_upload(google_account, video_file, monkeypatch):
    monkeypatch.setattr(youtube, "CHUNK", 4096)
    seen = []

    def h(req: httpx.Request):
        seen.append((req.method, str(req.url), dict(req.headers)))
        if req.method == "POST":
            body = json.loads(req.content)
            assert body["snippet"]["title"] == "ชื่อคลิป"
            assert "#Shorts" in body["snippet"]["description"]
            assert req.headers["authorization"] == "Bearer gtok"
            return httpx.Response(200, headers={"Location": "https://upload.example/u1"})
        rng = req.headers["content-range"]
        if rng.endswith("-9999/10000"):
            return httpx.Response(200, json={"id": "VID123"})
        return httpx.Response(308)

    mock(h)
    url = youtube.publish(JOB, video_file, shorts=True)
    assert url == "https://youtu.be/VID123"
    puts = [s for s in seen if s[0] == "PUT"]
    assert len(puts) == 3 and puts[0][2]["content-range"] == "bytes 0-4095/10000"


def test_youtube_longform_has_no_shorts_tag():
    from app.publishers.youtube import build_metadata
    assert "#Shorts" not in build_metadata("t", "d", False)["snippet"]["description"]
    assert build_metadata("t" * 200, "d", False)["snippet"]["title"] == "t" * 100


def test_youtube_error_is_reported(google_account, video_file):
    mock(lambda req: httpx.Response(403, text="quotaExceeded"))
    with pytest.raises(PublishError, match="quotaExceeded"):
        youtube.publish(JOB, video_file)


def test_facebook_resumable(video_file, monkeypatch):
    monkeypatch.setattr(facebook, "CHUNK", 6000)
    db.account_set("meta", {"page_id": "P1", "page_token": "ptok"}, "x")
    phases = []

    def h(req: httpx.Request):
        assert "graph-video.facebook.com" in str(req.url) and "/P1/videos" in str(req.url)
        body = req.content.decode("latin1")
        if "upload_phase\"\r\n\r\nstart" in body or "upload_phase=start" in body:
            phases.append("start")
            return httpx.Response(200, json={"upload_session_id": "S", "video_id": "V9",
                                             "start_offset": "0", "end_offset": "6000"})
        if "transfer" in body:
            phases.append("transfer")
            return httpx.Response(200, json={"start_offset": "6000", "end_offset": "10000"} if len(phases) == 2
                                  else {"start_offset": "10000", "end_offset": "10000"})
        phases.append("finish")
        assert "upload_phase=finish" in body and "title=" in body
        return httpx.Response(200, json={"success": True})

    mock(h)
    url = facebook.publish(JOB, video_file)
    assert phases == ["start", "transfer", "transfer", "finish"]
    assert url == "https://www.facebook.com/P1/videos/V9"


def test_instagram_reels_flow(video_file):
    db.account_set("meta", {"page_id": "P1", "page_token": "ptok", "ig_user_id": "IG1"}, "x")
    calls = []

    def h(req: httpx.Request):
        u = str(req.url)
        calls.append((req.method, u.split("?")[0].split("/")[-1]))
        if u.endswith("/IG1/media"):
            return httpx.Response(200, json={"id": "C1", "uri": "https://rupload.facebook.com/ig-api-upload/v21.0/C1"})
        if "rupload" in u:
            assert req.headers["offset"] == "0" and req.headers["file_size"] == "10000"
            assert req.headers["authorization"] == "OAuth ptok"
            assert len(req.content) == 10000
            return httpx.Response(200, json={"success": True})
        if u.split("?")[0].endswith("/C1"):
            n = sum(1 for c in calls if c[1] == "C1")
            return httpx.Response(200, json={"status_code": "IN_PROGRESS" if n == 1 else "FINISHED"})
        if u.endswith("/IG1/media_publish"):
            return httpx.Response(200, json={"id": "M1"})
        return httpx.Response(200, json={"permalink": "https://instagram.com/reel/abc"})

    mock(h)
    assert instagram.publish(JOB, video_file, poll_seconds=0) == "https://instagram.com/reel/abc"


def test_instagram_requires_linked_account(video_file):
    db.account_set("meta", {"page_id": "P1", "page_token": "t", "ig_user_id": ""}, "x")
    with pytest.raises(PublishError, match="Instagram"):
        instagram.publish(JOB, video_file)


def test_tiktok_chunk_plan():
    assert tiktok._plan_chunks(1000) == (1000, 1)
    assert tiktok._plan_chunks(10 * 1024 * 1024) == (10 * 1024 * 1024, 1)
    assert tiktok._plan_chunks(25 * 1024 * 1024) == (10 * 1024 * 1024, 2)  # เศษ 5MB รวมเข้าชิ้นสุดท้าย


@pytest.mark.parametrize("mode", ["direct", "inbox"])
def test_tiktok_flow(video_file, monkeypatch, mode):
    monkeypatch.setenv("TIKTOK_MODE", mode)
    db.account_set("tiktok", {"access_token": "tt", "refresh_token": "r", "expires_at": time.time() + 999}, "x")
    seen = []

    def h(req: httpx.Request):
        u = str(req.url)
        seen.append(u)
        if u.endswith("creator_info/query/"):
            return httpx.Response(200, json={"data": {"privacy_level_options": ["SELF_ONLY"]}, "error": {"code": "ok"}})
        if u.endswith("/video/init/") or u.endswith("/inbox/video/init/"):
            body = json.loads(req.content)
            assert body["source_info"]["video_size"] == 10000
            if mode == "direct":  # แอปยังไม่ audit: ขอ PUBLIC แต่มีแค่ SELF_ONLY -> ต้องถอยไปใช้ SELF_ONLY
                assert body["post_info"]["privacy_level"] == "SELF_ONLY"
            return httpx.Response(200, json={"data": {"publish_id": "PID", "upload_url": "https://up.tiktok/x"},
                                             "error": {"code": "ok"}})
        if "up.tiktok" in u:
            assert req.headers["content-range"] == "bytes 0-9999/10000"
            return httpx.Response(201)
        return httpx.Response(200, json={"data": {"status": "PUBLISH_COMPLETE" if mode == "direct" else "SEND_TO_USER_INBOX"}})

    mock(h)
    out = tiktok.publish(JOB, video_file, poll_seconds=0)
    assert out.startswith("tiktok:PID")
    assert any("inbox" in s for s in seen) == (mode == "inbox")


def test_tiktok_failure_reason(video_file):
    db.account_set("tiktok", {"access_token": "tt", "refresh_token": "r", "expires_at": time.time() + 999}, "x")

    def h(req):
        u = str(req.url)
        if u.endswith("creator_info/query/"):
            return httpx.Response(200, json={"data": {"privacy_level_options": ["PUBLIC_TO_EVERYONE"]}})
        if u.endswith("/video/init/"):
            return httpx.Response(200, json={"data": {"publish_id": "P", "upload_url": "https://up.tiktok/x"}, "error": {"code": "ok"}})
        if "up.tiktok" in u:
            return httpx.Response(201)
        return httpx.Response(200, json={"data": {"status": "FAILED", "fail_reason": "duration_check_failed"}})

    mock(h)
    with pytest.raises(PublishError, match="duration_check_failed"):
        tiktok.publish(JOB, video_file, poll_seconds=0)
