import mimetypes
from pathlib import Path


class PublishError(RuntimeError):
    pass


def mime_of(path: Path) -> str:
    return mimetypes.guess_type(str(path))[0] or "video/mp4"


def check(r, what: str):
    if r.status_code >= 400:
        raise PublishError(f"{what} ล้มเหลว ({r.status_code}): {r.text[:500]}")
    return r
