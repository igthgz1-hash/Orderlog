"""TikTok Content Posting API (FILE_UPLOAD)

หมายเหตุ: แอปที่ยังไม่ผ่านการ audit ของ TikTok โพสต์ได้แค่โหมด SELF_ONLY (เห็นคนเดียว)
ระหว่างรอ audit ตั้ง TIKTOK_MODE=inbox เพื่อส่งคลิปเข้า draft ในแอป TikTok แล้วกดโพสต์เอง
"""
import os
import time
import urllib.parse
from pathlib import Path

from .. import db
from ..config import base_url, env
from ..http import client
from .base import PublishError, check

API = "https://open.tiktokapis.com"
SCOPES = "user.info.basic,video.publish,video.upload"
CHUNK = 10 * 1024 * 1024


def redirect_uri() -> str:
    return f"{base_url()}/connect/tiktok/callback"


def auth_url(state: str) -> str:
    q = {"client_key": env("TIKTOK_CLIENT_KEY"), "scope": SCOPES, "response_type": "code",
         "redirect_uri": redirect_uri(), "state": state}
    return f"https://www.tiktok.com/v2/auth/authorize/?{urllib.parse.urlencode(q)}"


def _store(js: dict) -> dict:
    if "access_token" not in js:
        raise PublishError(f"TikTok ไม่ส่ง token: {js}")
    data = {"access_token": js["access_token"], "refresh_token": js.get("refresh_token", ""),
            "open_id": js.get("open_id", ""), "expires_at": time.time() + int(js.get("expires_in", 86400)) - 120}
    db.account_set("tiktok", data, "")
    return data


def exchange_code(code: str) -> None:
    with client() as c:
        r = check(c.post(f"{API}/v2/oauth/token/", data={
            "client_key": env("TIKTOK_CLIENT_KEY"), "client_secret": env("TIKTOK_CLIENT_SECRET"),
            "code": code, "grant_type": "authorization_code", "redirect_uri": redirect_uri()}), "แลก token TikTok")
    _store(r.json())


def access_token() -> str:
    acc = db.account_get("tiktok")
    if not acc:
        raise PublishError("ยังไม่ได้เชื่อมต่อ TikTok")
    if acc["expires_at"] > time.time():
        return acc["access_token"]
    with client() as c:
        r = check(c.post(f"{API}/v2/oauth/token/", data={
            "client_key": env("TIKTOK_CLIENT_KEY"), "client_secret": env("TIKTOK_CLIENT_SECRET"),
            "grant_type": "refresh_token", "refresh_token": acc["refresh_token"]}), "refresh token TikTok")
    return _store(r.json())["access_token"]


def _plan_chunks(size: int) -> tuple[int, int]:
    """TikTok: chunk 5–64MB, ชิ้นสุดท้ายรวมเศษได้ถึง 128MB; ไฟล์เล็กกว่า 5MB ส่งทีเดียว"""
    if size <= CHUNK:
        return size, 1
    return CHUNK, size // CHUNK


def publish(job, path: Path, poll_seconds: float = 5.0, max_polls: int = 120) -> str:
    token = access_token()
    h = {"Authorization": f"Bearer {token}", "Content-Type": "application/json; charset=UTF-8"}
    size = os.path.getsize(path)
    chunk, count = _plan_chunks(size)
    mode = env("TIKTOK_MODE", "direct")
    source = {"source": "FILE_UPLOAD", "video_size": size, "chunk_size": chunk, "total_chunk_count": count}
    with client() as c:
        if mode == "inbox":
            r = check(c.post(f"{API}/v2/post/publish/inbox/video/init/", headers=h, json={"source_info": source}),
                      "เริ่มส่งคลิปเข้า draft TikTok")
        else:
            r = check(c.post(f"{API}/v2/post/publish/creator_info/query/", headers=h), "ถาม creator info TikTok")
            options = r.json().get("data", {}).get("privacy_level_options", ["SELF_ONLY"])
            want = env("TIKTOK_PRIVACY", "PUBLIC_TO_EVERYONE")
            privacy = want if want in options else options[0]
            r = check(c.post(f"{API}/v2/post/publish/video/init/", headers=h, json={
                "post_info": {"title": (job["caption"] or "")[:2200], "privacy_level": privacy,
                              "disable_duet": False, "disable_comment": False, "disable_stitch": False},
                "source_info": source}), "เริ่มโพสต์ TikTok")
        data = r.json().get("data") or {}
        err = r.json().get("error", {})
        if err.get("code", "ok") != "ok":
            raise PublishError(f"TikTok ปฏิเสธ: {err.get('code')} {err.get('message', '')}")
        publish_id, upload_url = data["publish_id"], data["upload_url"]
        with open(path, "rb") as f:
            for i in range(count):
                start = i * chunk
                n = chunk if i < count - 1 else size - start
                body = f.read(n)
                check(c.put(upload_url, content=body, headers={
                    "Content-Type": "video/mp4", "Content-Length": str(len(body)),
                    "Content-Range": f"bytes {start}-{start + len(body) - 1}/{size}"}), "ส่งไฟล์ขึ้น TikTok")
        for _ in range(max_polls):
            r = check(c.post(f"{API}/v2/post/publish/status/fetch/", headers=h, json={"publish_id": publish_id}),
                      "เช็กสถานะ TikTok")
            d = r.json().get("data", {})
            st = d.get("status")
            if st == "PUBLISH_COMPLETE":
                return f"tiktok:{publish_id}"
            if st == "SEND_TO_USER_INBOX":
                return f"tiktok:{publish_id} (อยู่ใน draft ของแอป TikTok — เปิดแอปแล้วกดโพสต์)"
            if st == "FAILED":
                raise PublishError(f"TikTok โพสต์ไม่สำเร็จ: {d.get('fail_reason', 'unknown')}")
            time.sleep(poll_seconds)
    raise PublishError("TikTok ประมวลผลนานเกินไป เช็กสถานะในแอป TikTok")
