import json

import httpx
import pytest

from app import captions
from app.http import set_transport


def test_parse_json_handles_code_fence():
    assert captions.parse_json('```json\n{"a": 1}\n```') == {"a": 1}
    assert captions.parse_json('บางอย่าง {"a": {"b": 2}} จบ') == {"a": {"b": 2}}
    with pytest.raises(captions.CaptionError):
        captions.parse_json("ไม่มี json")


def test_prompt_contains_rules_and_style():
    p = captions.build_prompt("[00:01] สวัสดี", ["youtube", "tiktok"], "a.mp4", "ลงท้ายด้วยครับ")
    assert '"youtube"' in p and '"tiktok"' in p and "ลงท้ายด้วยครับ" in p and "สวัสดี" in p
    assert "instagram_reels" not in p


def test_gemini_generate(monkeypatch):
    monkeypatch.setenv("CAPTION_PROVIDER", "gemini")
    monkeypatch.setenv("GEMINI_API_KEY", "k")
    out = {"youtube": {"title": "ก" * 300, "caption": "desc"}, "tiktok": {"title": "ignored", "caption": "cap"}}

    def h(req: httpx.Request):
        assert req.headers["x-goog-api-key"] == "k" and "key=" not in str(req.url)
        return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": json.dumps(out)}]}}]})

    set_transport(httpx.MockTransport(h))
    r = captions.generate("[00:01] x", ["youtube", "tiktok"], "clip.mp4")
    assert len(r["youtube"]["title"]) == 100  # ตัดตามข้อจำกัด YouTube
    assert r["tiktok"]["title"] == "" and r["tiktok"]["caption"] == "cap"  # TikTok ไม่มี title


def test_anthropic_generate(monkeypatch):
    monkeypatch.setenv("CAPTION_PROVIDER", "anthropic")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "k")
    body = {"youtube": {"title": "t", "caption": "c"}}

    def h(req: httpx.Request):
        assert req.headers["x-api-key"] == "k"
        return httpx.Response(200, json={"content": [{"type": "text", "text": json.dumps(body)}]})

    set_transport(httpx.MockTransport(h))
    assert captions.generate("x", ["youtube"], "a.mp4")["youtube"] == {"title": "t", "caption": "c"}


def test_provider_none_uses_filename_and_style(monkeypatch):
    monkeypatch.setenv("CAPTION_PROVIDER", "none")
    r = captions.generate("", ["youtube", "tiktok"], "my_trip_day1.mp4", "ติดตามช่องได้เลย")
    assert r["youtube"] == {"title": "my trip day1", "caption": "ติดตามช่องได้เลย"}
    assert r["tiktok"]["title"] == ""


def test_missing_key_is_clear_error(monkeypatch):
    monkeypatch.setenv("CAPTION_PROVIDER", "gemini")
    monkeypatch.setenv("GEMINI_API_KEY", "")
    with pytest.raises(captions.CaptionError, match="GEMINI_API_KEY"):
        captions.generate("x", ["youtube"], "a.mp4")
