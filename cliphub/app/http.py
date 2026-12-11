"""จุดเดียวที่สร้าง HTTP client — ไว้สลับเป็น mock transport ตอนทดสอบ"""
import httpx

_transport: httpx.BaseTransport | None = None


def set_transport(t: httpx.BaseTransport | None) -> None:
    global _transport
    _transport = t


def client() -> httpx.Client:
    return httpx.Client(
        transport=_transport,
        timeout=httpx.Timeout(60.0, read=600.0),
        follow_redirects=True,
    )
