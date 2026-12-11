import logging
from pathlib import Path

from ..config import dry_run
from . import facebook, instagram, tiktok, youtube
from .base import PublishError

log = logging.getLogger("cliphub")


def publish(job, path: Path) -> str:
    target = job["target"]
    if dry_run():
        log.info("DRY_RUN: จำลองโพสต์ job %s -> %s (%s)", job["id"], target, job["title"])
        return f"dry-run://{target}/{job['id']}"
    if target == "youtube":
        return youtube.publish(job, path, shorts=False)
    if target == "youtube_shorts":
        return youtube.publish(job, path, shorts=True)
    if target == "facebook_page":
        return facebook.publish(job, path)
    if target == "instagram_reels":
        return instagram.publish(job, path)
    if target == "tiktok":
        return tiktok.publish(job, path)
    raise PublishError(f"ไม่รู้จักปลายทาง: {target}")
