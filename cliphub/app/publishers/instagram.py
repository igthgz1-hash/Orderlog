"""โพสต์ Instagram Reels ผ่าน Instagram Graph API (resumable upload — ไม่ต้องมี URL สาธารณะของไฟล์)
ต้องเป็นบัญชี Instagram แบบ Business/Creator ที่ผูกกับ Facebook Page"""
import os
import time
from pathlib import Path

from ..http import client
from . import meta_auth
from .base import PublishError, check


def publish(job, path: Path, poll_seconds: float = 5.0, max_polls: int = 120) -> str:
    acc = meta_auth.account()
    ig, token = acc.get("ig_user_id"), acc["page_token"]
    if not ig:
        raise PublishError("Page ที่เลือกไม่มี Instagram Business/Creator ผูกอยู่")
    g = meta_auth.graph()
    size = os.path.getsize(path)
    with client() as c:
        r = check(c.post(f"{g}/{ig}/media", data={
            "media_type": "REELS", "upload_type": "resumable",
            "caption": (job["caption"] or "")[:2200], "access_token": token}), "สร้าง container Instagram")
        js = r.json()
        container, uri = js["id"], js.get("uri")
        if not uri:
            raise PublishError(f"Instagram ไม่ส่ง upload URI: {r.text[:300]}")
        with open(path, "rb") as f:
            r = check(c.post(uri, content=f, headers={
                "Authorization": f"OAuth {token}", "offset": "0", "file_size": str(size)}),
                "ส่งไฟล์ขึ้น Instagram")
        for _ in range(max_polls):
            r = check(c.get(f"{g}/{container}", params={"fields": "status_code,status", "access_token": token}),
                      "เช็กสถานะ Instagram")
            code = r.json().get("status_code")
            if code == "FINISHED":
                break
            if code in ("ERROR", "EXPIRED"):
                raise PublishError(f"Instagram ประมวลผลคลิปไม่สำเร็จ: {r.text[:300]}")
            time.sleep(poll_seconds)
        else:
            raise PublishError("Instagram ประมวลผลนานเกินไป ลองใหม่ภายหลัง")
        r = check(c.post(f"{g}/{ig}/media_publish", data={"creation_id": container, "access_token": token}),
                  "สั่งเผยแพร่ Instagram")
        media_id = r.json()["id"]
        r = c.get(f"{g}/{media_id}", params={"fields": "permalink", "access_token": token})
        return r.json().get("permalink", f"instagram media {media_id}") if r.status_code == 200 else f"instagram media {media_id}"
