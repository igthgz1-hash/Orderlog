"""ถอดเสียงจากคลิป (faster-whisper ในเครื่อง ฟรี) แล้วให้ AI เขียนแคปชั่นแยกตามแพลตฟอร์ม

ผู้ให้บริการ AI: gemini (มี free tier), anthropic (เสียเงิน), none (ใช้เทมเพลตง่าย ๆ)
"""
import json
import re
from pathlib import Path

from .config import env
from .http import client
from .targets import TARGETS

MAX_TRANSCRIPT_CHARS = 60000


class CaptionError(RuntimeError):
    pass


def _fmt_ts(sec: float) -> str:
    sec = int(sec)
    h, m, s = sec // 3600, sec % 3600 // 60, sec % 60
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m:02d}:{s:02d}"


def transcribe(path: Path) -> str:
    try:
        from faster_whisper import WhisperModel
    except ImportError as e:
        raise CaptionError("ยังไม่ได้ติดตั้ง faster-whisper (pip install faster-whisper) "
                           "— หรือวาง transcript เองในหน้าคลิปก็ได้") from e
    model = WhisperModel(env("WHISPER_MODEL", "small"), device="auto", compute_type="int8")
    lang = env("WHISPER_LANGUAGE", "th") or None
    segments, _ = model.transcribe(str(path), language=lang, vad_filter=True)
    return "\n".join(f"[{_fmt_ts(s.start)}] {s.text.strip()}" for s in segments if s.text.strip())


PLATFORM_RULES = {
    "youtube": "ชื่อคลิปไม่เกิน 100 ตัวอักษร ดึงดูดแต่ไม่หลอกลวง; คำอธิบายขึ้นต้นด้วยสรุปสั้น ๆ 2-3 บรรทัด "
               "ตามด้วยสารบัญเวลา (chapters) ถ้ามี timestamp ใน transcript และแฮชแท็ก 3-5 อัน",
    "facebook_page": "ชื่อเรื่องสั้นกระชับ; แคปชั่นเล่าเรื่องแบบเป็นกันเอง 3-6 บรรทัด จบด้วยคำถามชวนคอมเมนต์ "
                     "แฮชแท็กไม่เกิน 3 อัน",
    "youtube_shorts": "ชื่อคลิปไม่เกิน 100 ตัวอักษร มีฮุกใน 5 คำแรก; คำอธิบายสั้นมาก 1-2 บรรทัด + แฮชแท็ก 3 อัน",
    "tiktok": "แคปชั่นเดียว ไม่เกิน 150 ตัวอักษรก่อนแฮชแท็ก ขึ้นต้นด้วยฮุก + แฮชแท็ก 3-5 อัน (ไม่ต้องมี title)",
    "instagram_reels": "แคปชั่นเดียว ฮุกบรรทัดแรก 2-4 บรรทัดสั้น ๆ + แฮชแท็ก 5-8 อัน (ไม่ต้องมี title)",
}


def build_prompt(transcript: str, targets: list[str], video_name: str, style_notes: str) -> str:
    rules = "\n".join(f'- "{t}": {PLATFORM_RULES[t]}' for t in targets)
    keys = ", ".join(f'"{t}"' for t in targets)
    return f"""คุณเป็นผู้ช่วยเขียนแคปชั่นโซเชียลมีเดียภาษาไทยให้ครีเอเตอร์
ชื่อไฟล์คลิป: {video_name}

โทนและข้อกำหนดของช่อง (ทำตามอย่างเคร่งครัด):
{style_notes.strip() or '(ไม่มีข้อกำหนดพิเศษ — ใช้โทนเป็นกันเอง อ่านง่าย)'}

transcript ของคลิป (อาจมีคำผิดจากการถอดเสียง ให้เดาจากบริบท และห้ามแต่งเนื้อหาที่ไม่มีในคลิป):
\"\"\"
{transcript[:MAX_TRANSCRIPT_CHARS]}
\"\"\"

เขียนข้อความสำหรับแต่ละปลายทางตามกฎนี้:
{rules}

ตอบเป็น JSON เท่านั้น (ไม่มีข้อความอื่น) รูปแบบ:
{{{keys}: {{"title": "...", "caption": "..."}}}} — ปลายทางที่ไม่มี title ให้ title เป็น "" """


def parse_json(text: str) -> dict:
    text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text.strip(), flags=re.S)
    a, b = text.find("{"), text.rfind("}")
    if a < 0 or b < a:
        raise CaptionError(f"AI ตอบกลับมาไม่ใช่ JSON: {text[:200]}")
    try:
        return json.loads(text[a:b + 1])
    except json.JSONDecodeError as e:
        raise CaptionError(f"อ่าน JSON จาก AI ไม่ได้: {e}") from e


def _call_gemini(prompt: str) -> str:
    key = env("GEMINI_API_KEY")
    if not key:
        raise CaptionError("ยังไม่ได้ตั้ง GEMINI_API_KEY")
    model = env("GEMINI_MODEL", "gemini-2.5-flash")
    with client() as c:
        r = c.post(f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
                   headers={"x-goog-api-key": key},
                   json={"contents": [{"parts": [{"text": prompt}]}],
                         "generationConfig": {"responseMimeType": "application/json", "temperature": 0.7}})
    if r.status_code != 200:
        raise CaptionError(f"Gemini ตอบ {r.status_code}: {r.text[:300]}")
    try:
        return r.json()["candidates"][0]["content"]["parts"][0]["text"]
    except (KeyError, IndexError) as e:
        raise CaptionError(f"Gemini ไม่ส่งข้อความกลับมา: {r.text[:300]}") from e


def _call_anthropic(prompt: str) -> str:
    key = env("ANTHROPIC_API_KEY")
    if not key:
        raise CaptionError("ยังไม่ได้ตั้ง ANTHROPIC_API_KEY")
    with client() as c:
        r = c.post("https://api.anthropic.com/v1/messages",
                   headers={"x-api-key": key, "anthropic-version": "2023-06-01"},
                   json={"model": env("ANTHROPIC_MODEL", "claude-haiku-5-5"), "max_tokens": 4096,
                         "messages": [{"role": "user", "content": prompt}]})
    if r.status_code != 200:
        raise CaptionError(f"Anthropic ตอบ {r.status_code}: {r.text[:300]}")
    return "".join(b.get("text", "") for b in r.json().get("content", []))


def generate(transcript: str, targets: list[str], video_name: str, style_notes: str = "") -> dict[str, dict]:
    """คืน {target: {"title":..., "caption":...}}"""
    provider = env("CAPTION_PROVIDER", "gemini")
    base_title = re.sub(r"\.[A-Za-z0-9]{2,4}$", "", video_name).replace("_", " ").strip()
    if provider == "none" or not transcript.strip():
        return {t: {"title": base_title if TARGETS[t]["has_title"] else "", "caption": style_notes.strip()}
                for t in targets}
    prompt = build_prompt(transcript, targets, video_name, style_notes)
    raw = _call_gemini(prompt) if provider == "gemini" else _call_anthropic(prompt) if provider == "anthropic" else None
    if raw is None:
        raise CaptionError(f"ไม่รู้จัก CAPTION_PROVIDER={provider}")
    data = parse_json(raw)
    out = {}
    for t in targets:
        item = data.get(t) or {}
        out[t] = {"title": str(item.get("title", "") or "")[: TARGETS[t]["title_max"] or 0],
                  "caption": str(item.get("caption", "") or "")[: TARGETS[t]["caption_max"]]}
    return out
