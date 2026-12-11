"""อัปโหลดขึ้น YouTube ด้วย Data API v3 (resumable upload) — ใช้ทั้งคลิปยาวและ Shorts

หมายเหตุ: โปรเจกต์ Google Cloud ใหม่ ๆ ที่ยังไม่ผ่านการ audit จะถูกบังคับให้วิดีโอที่อัปผ่าน API เป็น private
ต้องกรอกฟอร์ม YouTube API Services Audit (ฟรี) ถึงจะโพสต์สาธารณะได้ ดูขั้นตอนใน README
"""
import os
import time
from pathlib import Path

from .. import google
from ..http import client
from .base import PublishError, check, mime_of

UPLOAD = "https://www.googleapis.com/upload/youtube/v3/videos"
CHUNK = 8 * 1024 * 1024  # ต้องเป็นผลคูณของ 256KB


def build_metadata(title: str, caption: str, shorts: bool) -> dict:
    title = (title or "").strip()[:100] or "Untitled"
    desc = (caption or "").strip()
    if shorts and "#shorts" not in desc.lower() and "#shorts" not in title.lower():
        desc = (desc + "\n\n#Shorts").strip()
    return {
        "snippet": {"title": title, "description": desc[:5000], "categoryId": "22"},
        "status": {"privacyStatus": "public", "selfDeclaredMadeForKids": False},
    }


def publish(job, path: Path, shorts: bool = False) -> str:
    size = os.path.getsize(path)
    meta = build_metadata(job["title"], job["caption"], shorts)
    headers = {**google._auth(), "X-Upload-Content-Type": mime_of(path),
               "X-Upload-Content-Length": str(size)}
    with client() as c:
        r = check(c.post(UPLOAD, params={"uploadType": "resumable", "part": "snippet,status"},
                         json=meta, headers=headers), "เริ่มอัปโหลด YouTube")
        loc = r.headers.get("Location")
        if not loc:
            raise PublishError("YouTube ไม่ส่ง upload URL กลับมา")
        start = 0
        with open(path, "rb") as f:
            while start < size:
                data = f.read(CHUNK)
                end = start + len(data) - 1
                for attempt in range(4):
                    r = c.put(loc, content=data, headers={
                        "Content-Length": str(len(data)),
                        "Content-Range": f"bytes {start}-{end}/{size}"})
                    if r.status_code < 500:
                        break
                    time.sleep(2 ** attempt)
                if r.status_code in (200, 201):
                    return f"https://youtu.be/{r.json()['id']}"
                if r.status_code != 308:
                    check(r, "ส่งไฟล์ขึ้น YouTube")
                start = end + 1
    raise PublishError("อัปโหลดจบแต่ YouTube ไม่ตอบรับว่าเสร็จ")
