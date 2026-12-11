"""ตรรกะหลัก: sync Drive, สร้างแคปชั่น, ตั้งเวลา, รันคิวโพสต์"""
import logging
import shutil
import tempfile
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from . import captions, db, google
from .config import data_dir, dry_run, env
from .publishers import dispatch
from .targets import TARGETS, classify

log = logging.getLogger("cliphub")
_lock = threading.Lock()  # โพสต์ทีละงาน กันกินแบนด์วิดท์/โควตาพร้อมกัน


# ---------- เวลา ----------
def local_to_utc_iso(local_str: str) -> str:
    """'2026-12-12T18:30' (เวลาท้องถิ่นตาม TIMEZONE) -> ISO UTC"""
    dt = datetime.fromisoformat(local_str).replace(tzinfo=ZoneInfo(env("TIMEZONE", "Asia/Bangkok")))
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def utc_to_local(iso: str | None, fmt: str = "%d/%m/%Y %H:%M") -> str:
    if not iso:
        return ""
    dt = datetime.strptime(iso, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    return dt.astimezone(ZoneInfo(env("TIMEZONE", "Asia/Bangkok"))).strftime(fmt)


# ---------- Drive ----------
def sync_drive() -> int:
    folder = db.kv_get("drive_folder")
    if not folder:
        raise google.GoogleError("ยังไม่ได้ตั้งโฟลเดอร์ Drive")
    files = google.list_videos(folder)
    for f in files:
        m = f.get("videoMediaMetadata") or {}
        w, h = m.get("width"), m.get("height")
        db.run(
            "INSERT INTO videos(id,name,mime,size,width,height,duration_ms,orientation,modified,created_at) "
            "VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, size=excluded.size, "
            "width=excluded.width, height=excluded.height, duration_ms=excluded.duration_ms, modified=excluded.modified, "
            "orientation=CASE WHEN videos.orientation='unknown' THEN excluded.orientation ELSE videos.orientation END",
            (f["id"], f["name"], f["mimeType"], int(f.get("size", 0) or 0), w, h,
             int(m.get("durationMillis", 0) or 0), classify(w, h), f.get("modifiedTime"), db.now_iso()))
    return len(files)


@contextmanager
def video_file(video_id: str):
    """ดาวน์โหลดคลิปจาก Drive มาไฟล์ชั่วคราว แล้วลบทิ้งเมื่อใช้เสร็จ"""
    v = db.one("SELECT * FROM videos WHERE id=?", (video_id,))
    if not v:
        raise RuntimeError("ไม่พบคลิปในระบบ")
    if dry_run():
        yield Path(v["name"])
        return
    tmp = Path(tempfile.mkdtemp(prefix="cliphub-", dir=data_dir()))
    try:
        suffix = Path(v["name"]).suffix or ".mp4"
        yield google.download(video_id, tmp / f"video{suffix}")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


# ---------- แคปชั่น ----------
def generate_captions(video_id: str, targets: list[str]) -> None:
    """รันใน background thread; สถานะอยู่ที่ videos.ai_status"""
    try:
        db.run("UPDATE videos SET ai_status='running' WHERE id=?", (video_id,))
        v = db.one("SELECT * FROM videos WHERE id=?", (video_id,))
        transcript = v["transcript"] or ""
        if not transcript.strip():
            with video_file(video_id) as path:
                transcript = captions.transcribe(path) if not dry_run() else "(dry-run)"
            db.run("UPDATE videos SET transcript=? WHERE id=?", (transcript, video_id))
        result = captions.generate(transcript, targets, v["name"], db.kv_get("style_notes"))
        for t, item in result.items():
            upsert_draft(video_id, t, item["title"], item["caption"])
        db.run("UPDATE videos SET ai_status='done' WHERE id=?", (video_id,))
    except Exception as e:  # noqa: BLE001 - แสดงให้ผู้ใช้เห็นในหน้าเว็บ
        log.exception("generate_captions failed")
        db.run("UPDATE videos SET ai_status=? WHERE id=?", (f"error: {e}", video_id))


def start_caption_job(video_id: str, targets: list[str]) -> None:
    threading.Thread(target=generate_captions, args=(video_id, targets), daemon=True).start()


# ---------- งานโพสต์ ----------
def upsert_draft(video_id: str, target: str, title: str, caption: str) -> int:
    """เขียนร่างจาก AI — ถ้ามีงานที่ตั้งเวลา/กำลังโพสต์อยู่แล้วของปลายทางนี้ จะไม่แตะต้องและไม่สร้างซ้ำ"""
    locked = db.one("SELECT id FROM jobs WHERE video_id=? AND target=? AND status IN ('scheduled','publishing')",
                    (video_id, target))
    if locked:
        return locked["id"]
    row = db.one("SELECT id,status FROM jobs WHERE video_id=? AND target=? AND status IN ('draft','failed')",
                 (video_id, target))
    now = db.now_iso()
    if row:
        db.run("UPDATE jobs SET title=?, caption=?, status='draft', error='', updated_at=? WHERE id=?",
               (title, caption, now, row["id"]))
        return row["id"]
    return db.run("INSERT INTO jobs(video_id,target,title,caption,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)",
                  (video_id, target, title, caption, "draft", now, now))


def save_job(video_id: str, target: str, title: str, caption: str, when_utc: str | None, status: str) -> int:
    """status: draft | scheduled — บันทึกเป็นงานใหม่ (หรืออัปเดตงานที่ยังไม่ได้โพสต์)"""
    assert target in TARGETS and status in ("draft", "scheduled")
    row = db.one("SELECT id FROM jobs WHERE video_id=? AND target=? AND status IN ('draft','scheduled','failed')",
                 (video_id, target))
    now = db.now_iso()
    if row:
        db.run("UPDATE jobs SET title=?, caption=?, scheduled_at=?, status=?, error='', updated_at=? WHERE id=?",
               (title, caption, when_utc, status, now, row["id"]))
        return row["id"]
    return db.run("INSERT INTO jobs(video_id,target,title,caption,scheduled_at,status,created_at,updated_at) "
                  "VALUES(?,?,?,?,?,?,?,?)", (video_id, target, title, caption, when_utc, status, now, now))


def _claim(job_id: int) -> bool:
    with db.conn() as c:
        cur = c.execute("UPDATE jobs SET status='publishing', updated_at=? WHERE id=? AND status='scheduled'",
                        (db.now_iso(), job_id))
        return cur.rowcount == 1


def run_due_jobs() -> int:
    """โพสต์งานที่ถึงเวลาแล้ว คืนจำนวนงานที่ประมวลผล"""
    if not _lock.acquire(blocking=False):
        return 0
    try:
        due = db.q("SELECT * FROM jobs WHERE status='scheduled' AND scheduled_at<=? ORDER BY scheduled_at, id",
                   (db.now_iso(),))
        by_video: dict[str, list] = {}
        for j in due:
            by_video.setdefault(j["video_id"], []).append(j)
        done = 0
        for vid, jobs in by_video.items():
            claimed = [j for j in jobs if _claim(j["id"])]
            if not claimed:
                continue
            try:
                with video_file(vid) as path:  # ดาวน์โหลดครั้งเดียว ใช้กับทุกปลายทางของคลิปนี้
                    for j in claimed:
                        _publish_one(j, path)
                        done += 1
            except Exception as e:  # noqa: BLE001 - ดาวน์โหลดพัง
                for j in claimed:
                    if db.one("SELECT status FROM jobs WHERE id=?", (j["id"],))["status"] == "publishing":
                        db.run("UPDATE jobs SET status='failed', error=?, updated_at=? WHERE id=?",
                               (str(e), db.now_iso(), j["id"]))
        return done
    finally:
        _lock.release()


def _publish_one(job, path: Path) -> None:
    try:
        url = dispatch.publish(job, path)
        db.run("UPDATE jobs SET status='done', result_url=?, error='', updated_at=? WHERE id=?",
               (url, db.now_iso(), job["id"]))
        log.info("job %s (%s) โพสต์สำเร็จ: %s", job["id"], job["target"], url)
    except Exception as e:  # noqa: BLE001
        log.exception("job %s failed", job["id"])
        db.run("UPDATE jobs SET status='failed', error=?, updated_at=? WHERE id=?",
               (str(e)[:1000], db.now_iso(), job["id"]))


def recover_stuck() -> int:
    """งานที่ค้างสถานะ publishing ตอนแอปดับ — ไม่ลองใหม่เอง (กันโพสต์ซ้ำ) ให้ผู้ใช้เช็กแล้วกดลองใหม่"""
    rows = db.q("SELECT id FROM jobs WHERE status='publishing'")
    for r in rows:
        db.run("UPDATE jobs SET status='failed', error=?, updated_at=? WHERE id=?",
               ("แอปหยุดทำงานระหว่างโพสต์ — เช็กที่แพลตฟอร์มก่อนว่าคลิปขึ้นแล้วหรือยัง ถ้ายังค่อยกดลองใหม่", db.now_iso(), r["id"]))
    return len(rows)
