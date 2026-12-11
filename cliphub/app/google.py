"""Google OAuth + Google Drive (ใช้ REST ตรง ๆ ไม่พึ่ง SDK)"""
import re
import time
import urllib.parse
from pathlib import Path

from . import db
from .config import base_url, env
from .http import client

AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_URL = "https://oauth2.googleapis.com/token"
SCOPES = [
    "https://www.googleapis.com/auth/drive.readonly",
    "https://www.googleapis.com/auth/youtube.upload",
]
DRIVE = "https://www.googleapis.com/drive/v3"


class GoogleError(RuntimeError):
    pass


def redirect_uri() -> str:
    return f"{base_url()}/connect/google/callback"


def auth_url(state: str) -> str:
    params = {
        "client_id": env("GOOGLE_CLIENT_ID"), "redirect_uri": redirect_uri(),
        "response_type": "code", "scope": " ".join(SCOPES),
        "access_type": "offline", "prompt": "consent", "state": state,
        "include_granted_scopes": "true",
    }
    return f"{AUTH_URL}?{urllib.parse.urlencode(params)}"


def _save_token_response(js: dict, old: dict | None = None) -> dict:
    data = dict(old or {})
    data["access_token"] = js["access_token"]
    data["expires_at"] = time.time() + int(js.get("expires_in", 3600)) - 60
    if js.get("refresh_token"):
        data["refresh_token"] = js["refresh_token"]
    db.account_set("google", data, "")
    return data


def exchange_code(code: str) -> None:
    with client() as c:
        r = c.post(TOKEN_URL, data={
            "code": code, "client_id": env("GOOGLE_CLIENT_ID"),
            "client_secret": env("GOOGLE_CLIENT_SECRET"),
            "redirect_uri": redirect_uri(), "grant_type": "authorization_code"})
    if r.status_code != 200:
        raise GoogleError(f"แลก token ไม่สำเร็จ: {r.text}")
    _save_token_response(r.json())


def access_token() -> str:
    acc = db.account_get("google")
    if not acc:
        raise GoogleError("ยังไม่ได้เชื่อมต่อ Google")
    if acc.get("expires_at", 0) > time.time():
        return acc["access_token"]
    if not acc.get("refresh_token"):
        raise GoogleError("ไม่มี refresh token — ให้เชื่อมต่อ Google ใหม่")
    with client() as c:
        r = c.post(TOKEN_URL, data={
            "client_id": env("GOOGLE_CLIENT_ID"), "client_secret": env("GOOGLE_CLIENT_SECRET"),
            "refresh_token": acc["refresh_token"], "grant_type": "refresh_token"})
    if r.status_code != 200:
        raise GoogleError(f"refresh token ไม่สำเร็จ (ถ้าเป็นโหมด Testing token จะหมดอายุใน 7 วัน): {r.text}")
    return _save_token_response(r.json(), acc)["access_token"]


def _auth() -> dict:
    return {"Authorization": f"Bearer {access_token()}"}


# ---------------- Drive ----------------
def parse_folder_id(value: str) -> str:
    """รับได้ทั้ง URL เต็มหรือ ID เปล่า ๆ"""
    value = value.strip()
    m = re.search(r"/folders/([A-Za-z0-9_-]+)", value) or re.search(r"[?&]id=([A-Za-z0-9_-]+)", value)
    return m.group(1) if m else value


def _list(c, q: str, fields: str) -> list[dict]:
    out, token = [], None
    while True:
        params = {"q": q, "fields": f"nextPageToken,files({fields})", "pageSize": 200,
                  "orderBy": "modifiedTime desc", "supportsAllDrives": "true",
                  "includeItemsFromAllDrives": "true"}
        if token:
            params["pageToken"] = token
        r = c.get(f"{DRIVE}/files", params=params, headers=_auth())
        if r.status_code != 200:
            raise GoogleError(f"อ่าน Drive ไม่สำเร็จ: {r.text}")
        js = r.json()
        out += js.get("files", [])
        token = js.get("nextPageToken")
        if not token:
            return out


def list_videos(folder_id: str, max_depth: int = 3) -> list[dict]:
    """ไล่หาไฟล์วิดีโอในโฟลเดอร์ (รวมโฟลเดอร์ย่อย)"""
    fields = "id,name,mimeType,size,modifiedTime,videoMediaMetadata(width,height,durationMillis)"
    videos, level = [], [folder_id]
    with client() as c:
        for _ in range(max_depth + 1):
            nxt = []
            for fid in level:
                files = _list(c, f"'{fid}' in parents and trashed=false", fields)
                for f in files:
                    if f["mimeType"] == "application/vnd.google-apps.folder":
                        nxt.append(f["id"])
                    elif f["mimeType"].startswith("video/"):
                        videos.append(f)
            level = nxt
            if not level:
                break
    return videos


def download(file_id: str, dest: Path) -> Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    with client() as c:
        with c.stream("GET", f"{DRIVE}/files/{file_id}",
                      params={"alt": "media", "supportsAllDrives": "true"}, headers=_auth()) as r:
            if r.status_code != 200:
                raise GoogleError(f"ดาวน์โหลดจาก Drive ไม่สำเร็จ ({r.status_code}): {r.read().decode(errors='ignore')[:300]}")
            with open(dest, "wb") as f:
                for chunk in r.iter_bytes(1024 * 1024):
                    f.write(chunk)
    return dest
