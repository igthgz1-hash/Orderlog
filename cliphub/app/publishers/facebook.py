"""อัปโหลดวิดีโอขึ้น Facebook Page (resumable: start -> transfer -> finish) รองรับไฟล์ยาว/ใหญ่"""
import os
from pathlib import Path

from ..config import graph_version
from ..http import client
from . import meta_auth
from .base import PublishError, check

CHUNK = 20 * 1024 * 1024


def publish(job, path: Path) -> str:
    acc = meta_auth.account()
    page_id, token = acc["page_id"], acc["page_token"]
    base = f"https://graph-video.facebook.com/{graph_version()}/{page_id}/videos"
    size = os.path.getsize(path)
    with client() as c:
        r = check(c.post(base, data={"upload_phase": "start", "file_size": size, "access_token": token}),
                  "เริ่มอัปโหลด Facebook")
        js = r.json()
        session, video_id = js["upload_session_id"], js.get("video_id", "")
        start, end = int(js["start_offset"]), int(js["end_offset"])
        with open(path, "rb") as f:
            while start < end:
                f.seek(start)
                data = f.read(min(end - start, CHUNK))
                r = check(c.post(base, data={"upload_phase": "transfer", "upload_session_id": session,
                                             "start_offset": start, "access_token": token},
                                 files={"video_file_chunk": ("chunk", data, "application/octet-stream")}),
                          "ส่งไฟล์ขึ้น Facebook")
                js = r.json()
                start, end = int(js["start_offset"]), int(js["end_offset"])
        r = check(c.post(base, data={
            "upload_phase": "finish", "upload_session_id": session, "access_token": token,
            "title": (job["title"] or "")[:255], "description": job["caption"] or ""}),
            "ปิดงานอัปโหลด Facebook")
        if not r.json().get("success", True):
            raise PublishError(f"Facebook ไม่ยืนยันว่าสำเร็จ: {r.text[:300]}")
    return f"https://www.facebook.com/{page_id}/videos/{video_id}" if video_id else f"https://www.facebook.com/{page_id}"
