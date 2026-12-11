import asyncio
import logging
import secrets
import time
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import quote, urlparse

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, RedirectResponse
from fastapi.security import HTTPBasic, HTTPBasicCredentials
from fastapi.templating import Jinja2Templates

from . import db, google, service
from .config import base_url, dry_run, env, is_local, load_dotenv
from .publishers import meta_auth, tiktok
from .targets import ACCOUNT_LABELS, TARGETS, default_targets

load_dotenv()
log = logging.getLogger("cliphub")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

BASE = Path(__file__).parent
templates = Jinja2Templates(directory=str(BASE / "templates"))
templates.env.filters["local"] = service.utc_to_local
security = HTTPBasic(auto_error=False)
_states: dict[str, tuple[str, float]] = {}  # OAuth state -> (platform, expiry)


async def scheduler_loop():
    while True:
        try:
            await asyncio.to_thread(service.run_due_jobs)
        except Exception:  # noqa: BLE001
            log.exception("scheduler error")
        await asyncio.sleep(15)


@asynccontextmanager
async def lifespan(app: FastAPI):
    if not is_local() and not env("APP_PASSWORD"):
        raise RuntimeError("ต้องตั้ง APP_PASSWORD เมื่อเปิดใช้งานผ่านอินเทอร์เน็ต (BASE_URL ไม่ใช่ localhost)")
    db.init()
    n = service.recover_stuck()
    if n:
        log.warning("พบงานค้าง %d งาน ตั้งเป็น failed แล้ว", n)
    task = asyncio.create_task(scheduler_loop())
    yield
    task.cancel()


app = FastAPI(title="ClipHub", lifespan=lifespan)


def require_auth(request: Request, creds: HTTPBasicCredentials | None = Depends(security)):
    pw = env("APP_PASSWORD")
    if pw:
        ok = creds is not None and secrets.compare_digest(creds.password.encode(), pw.encode())
        if not ok:
            raise HTTPException(401, "ต้องล็อกอิน", headers={"WWW-Authenticate": 'Basic realm="ClipHub"'})
    if request.method == "POST":  # กัน CSRF: Origin ต้องตรงกับ Host ของเรา
        origin = request.headers.get("origin")
        if origin and urlparse(origin).netloc != request.headers.get("host"):
            raise HTTPException(403, "Origin ไม่ตรง")


def render(request: Request, name: str, **ctx):
    ctx.update(msg=request.query_params.get("msg", ""), dry_run=dry_run(), targets=TARGETS)
    return templates.TemplateResponse(request, name, ctx)


def back(path: str, msg: str = "") -> RedirectResponse:
    sep = "&" if "?" in path else "?"
    return RedirectResponse(f"{path}{sep}msg={quote(msg)}" if msg else path, status_code=303)


# ---------------- หน้าหลัก / ตั้งค่า ----------------
@app.get("/", response_class=HTMLResponse, dependencies=[Depends(require_auth)])
def index(request: Request):
    accounts = {p: {"label": db.account_label(p), "connected": db.account_get(p) is not None,
                    "configured": _configured(p)} for p in ACCOUNT_LABELS}
    meta = db.account_get("meta") or {}
    upcoming = db.q("SELECT j.*, v.name FROM jobs j JOIN videos v ON v.id=j.video_id "
                    "WHERE j.status IN ('scheduled','publishing') ORDER BY j.scheduled_at LIMIT 8")
    return render(request, "index.html", accounts=accounts, account_labels=ACCOUNT_LABELS,
                  drive_folder=db.kv_get("drive_folder"), style_notes=db.kv_get("style_notes"),
                  meta_pages=meta.get("pages", []), meta_current=meta.get("page_id"), upcoming=upcoming,
                  provider=env("CAPTION_PROVIDER", "gemini"))


def _configured(platform: str) -> bool:
    keys = {"google": ("GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"), "meta": ("META_APP_ID", "META_APP_SECRET"),
            "tiktok": ("TIKTOK_CLIENT_KEY", "TIKTOK_CLIENT_SECRET")}[platform]
    return all(env(k) for k in keys)


@app.post("/settings", dependencies=[Depends(require_auth)])
async def save_settings(request: Request):
    f = await request.form()
    db.kv_set("drive_folder", google.parse_folder_id(str(f.get("drive_folder", ""))))
    db.kv_set("style_notes", str(f.get("style_notes", "")).strip())
    return back("/", "บันทึกการตั้งค่าแล้ว")


# ---------------- OAuth ----------------
OAUTH = {"google": google, "meta": meta_auth, "tiktok": tiktok}


@app.get("/connect/{platform}", dependencies=[Depends(require_auth)])
def connect(platform: str):
    if platform not in OAUTH:
        raise HTTPException(404)
    if not _configured(platform):
        return back("/", f"ยังไม่ได้ตั้งค่า client id/secret ของ {ACCOUNT_LABELS[platform]} ในไฟล์ .env")
    now = time.time()
    for k in [k for k, (_, exp) in _states.items() if exp < now]:
        _states.pop(k)
    state = secrets.token_urlsafe(24)
    _states[state] = (platform, now + 900)
    return RedirectResponse(OAUTH[platform].auth_url(state))


@app.get("/connect/{platform}/callback", dependencies=[Depends(require_auth)])
def connect_callback(platform: str, state: str = "", code: str = "", error: str = "", error_description: str = ""):
    st = _states.pop(state, None)
    if platform not in OAUTH or not st or st[0] != platform or st[1] < time.time():
        return back("/", "state ไม่ถูกต้องหรือหมดอายุ ลองกดเชื่อมต่อใหม่")
    if error or not code:
        return back("/", f"เชื่อมต่อไม่สำเร็จ: {error_description or error}")
    try:
        OAUTH[platform].exchange_code(code)
    except Exception as e:  # noqa: BLE001
        return back("/", f"เชื่อมต่อไม่สำเร็จ: {e}")
    return back("/", f"เชื่อมต่อ {ACCOUNT_LABELS[platform]} สำเร็จ")


@app.post("/disconnect/{platform}", dependencies=[Depends(require_auth)])
def disconnect(platform: str):
    if platform in OAUTH:
        db.account_delete(platform)
    return back("/", "ตัดการเชื่อมต่อแล้ว")


@app.post("/meta/select", dependencies=[Depends(require_auth)])
async def meta_select(request: Request):
    meta_auth.select_page(str((await request.form()).get("page_id", "")))
    return back("/", "เปลี่ยน Page แล้ว")


# ---------------- คลัง / คลิป ----------------
@app.post("/sync", dependencies=[Depends(require_auth)])
def sync():
    try:
        n = service.sync_drive()
    except Exception as e:  # noqa: BLE001
        return back("/library", f"ซิงก์ไม่สำเร็จ: {e}")
    return back("/library", f"ซิงก์แล้ว พบคลิป {n} ไฟล์")


@app.get("/library", response_class=HTMLResponse, dependencies=[Depends(require_auth)])
def library(request: Request, show: str = "all"):
    where = {"horizontal": "WHERE v.orientation='horizontal'", "vertical": "WHERE v.orientation='vertical'",
             "unknown": "WHERE v.orientation='unknown'"}.get(show, "")
    videos = db.q(f"""SELECT v.*,
        (SELECT COUNT(*) FROM jobs j WHERE j.video_id=v.id AND j.status='done') AS n_done,
        (SELECT COUNT(*) FROM jobs j WHERE j.video_id=v.id AND j.status IN ('scheduled','publishing')) AS n_sched,
        (SELECT COUNT(*) FROM jobs j WHERE j.video_id=v.id AND j.status='draft') AS n_draft
        FROM videos v {where} ORDER BY v.modified DESC""")
    return render(request, "library.html", videos=videos, show=show)


@app.get("/video/{vid}", response_class=HTMLResponse, dependencies=[Depends(require_auth)])
def video_page(request: Request, vid: str):
    v = db.one("SELECT * FROM videos WHERE id=?", (vid,))
    if not v:
        raise HTTPException(404, "ไม่พบคลิป")
    jobs = {}
    for t in TARGETS:
        rows = db.q("SELECT * FROM jobs WHERE video_id=? AND target=? ORDER BY id DESC", (vid, t))
        editable = next((r for r in rows if r["status"] in ("draft", "scheduled", "failed")), None)
        done = next((r for r in rows if r["status"] == "done"), None)
        jobs[t] = {"edit": editable, "done": done}
    return render(request, "video.html", v=v, jobs=jobs, defaults=default_targets(v["orientation"]),
                  tz=env("TIMEZONE", "Asia/Bangkok"))


@app.post("/video/{vid}/orientation", dependencies=[Depends(require_auth)])
async def set_orientation(vid: str, request: Request):
    o = str((await request.form()).get("orientation", ""))
    if o in ("horizontal", "vertical", "unknown"):
        db.run("UPDATE videos SET orientation=? WHERE id=?", (o, vid))
    return back(f"/video/{vid}")


@app.post("/video/{vid}/transcript", dependencies=[Depends(require_auth)])
async def set_transcript(vid: str, request: Request):
    db.run("UPDATE videos SET transcript=? WHERE id=?", (str((await request.form()).get("transcript", "")), vid))
    return back(f"/video/{vid}", "บันทึก transcript แล้ว")


@app.post("/video/{vid}/captions", dependencies=[Depends(require_auth)])
async def make_captions(vid: str, request: Request):
    f = await request.form()
    ts = [t for t in TARGETS if f.get(f"use_{t}")]
    if not ts:
        return back(f"/video/{vid}", "เลือกปลายทางอย่างน้อย 1 ที่ก่อน")
    db.run("UPDATE videos SET ai_status='running' WHERE id=?", (vid,))
    service.start_caption_job(vid, ts)
    return back(f"/video/{vid}", "กำลังถอดเสียงและเขียนแคปชั่น (คลิปยาวอาจใช้เวลาหลายนาที) — รีเฟรชหน้านี้เพื่อดูผล")


@app.post("/video/{vid}/save", dependencies=[Depends(require_auth)])
async def save_jobs(vid: str, request: Request):
    f = await request.form()
    action = str(f.get("action", "draft"))
    n, problems = 0, []
    for t in TARGETS:
        if not f.get(f"use_{t}"):
            continue
        title, caption = str(f.get(f"title_{t}", "")).strip(), str(f.get(f"caption_{t}", "")).strip()
        if TARGETS[t]["has_title"] and not title and action != "draft":
            problems.append(f"{TARGETS[t]['label']}: ยังไม่มีชื่อคลิป")
            continue
        if action == "now":
            when, status = db.now_iso(), "scheduled"
        elif action == "schedule":
            raw = str(f.get(f"when_{t}", "")).strip()
            if not raw:
                problems.append(f"{TARGETS[t]['label']}: ยังไม่ได้เลือกเวลา")
                continue
            when, status = service.local_to_utc_iso(raw), "scheduled"
        else:
            raw = str(f.get(f"when_{t}", "")).strip()
            when, status = (service.local_to_utc_iso(raw) if raw else None), "draft"
        service.save_job(vid, t, title, caption, when, status)
        n += 1
    msg = f"บันทึก {n} รายการ" + (" | ข้าม: " + "; ".join(problems) if problems else "")
    return back("/queue" if n and action != "draft" else f"/video/{vid}", msg)


# ---------------- คิว ----------------
@app.get("/queue", response_class=HTMLResponse, dependencies=[Depends(require_auth)])
def queue(request: Request):
    jobs = db.q("SELECT j.*, v.name FROM jobs j JOIN videos v ON v.id=j.video_id "
                "ORDER BY CASE j.status WHEN 'publishing' THEN 0 WHEN 'scheduled' THEN 1 WHEN 'failed' THEN 2 "
                "WHEN 'draft' THEN 3 ELSE 4 END, j.scheduled_at, j.id DESC")
    return render(request, "queue.html", jobs=jobs)


@app.post("/job/{jid}/{action}", dependencies=[Depends(require_auth)])
def job_action(jid: int, action: str):
    j = db.one("SELECT * FROM jobs WHERE id=?", (jid,))
    if not j:
        raise HTTPException(404)
    if action == "retry" and j["status"] == "failed":
        db.run("UPDATE jobs SET status='scheduled', scheduled_at=?, error='', updated_at=? WHERE id=?",
               (db.now_iso(), db.now_iso(), jid))
    elif action == "cancel" and j["status"] == "scheduled":
        db.run("UPDATE jobs SET status='draft', updated_at=? WHERE id=?", (db.now_iso(), jid))
    elif action == "delete" and j["status"] in ("draft", "failed", "done", "scheduled"):
        db.run("DELETE FROM jobs WHERE id=?", (jid,))
    return back("/queue")
