"""ปลายทางการโพสต์ทั้ง 5 แบบ และกติกาว่าคลิปแบบไหนไปลงที่ไหน"""

TARGETS = {
    "youtube": {
        "label": "YouTube (คลิปยาว)", "account": "google", "orientation": "horizontal",
        "title_max": 100, "caption_max": 5000, "has_title": True,
    },
    "facebook_page": {
        "label": "Facebook Page", "account": "meta", "orientation": "horizontal",
        "title_max": 255, "caption_max": 60000, "has_title": True,
    },
    "youtube_shorts": {
        "label": "YouTube Shorts", "account": "google", "orientation": "vertical",
        "title_max": 100, "caption_max": 5000, "has_title": True,
    },
    "tiktok": {
        "label": "TikTok", "account": "tiktok", "orientation": "vertical",
        "title_max": 0, "caption_max": 2200, "has_title": False,
    },
    "instagram_reels": {
        "label": "Instagram Reels", "account": "meta", "orientation": "vertical",
        "title_max": 0, "caption_max": 2200, "has_title": False,
    },
}

ACCOUNT_LABELS = {"google": "Google (Drive + YouTube)", "meta": "Meta (Facebook + Instagram)", "tiktok": "TikTok"}


def default_targets(orientation: str) -> list[str]:
    if orientation in ("horizontal", "vertical"):
        return [k for k, v in TARGETS.items() if v["orientation"] == orientation]
    return []


def classify(width: int | None, height: int | None) -> str:
    if not width or not height:
        return "unknown"
    if height > width:
        return "vertical"
    return "horizontal"  # สี่เหลี่ยมจัตุรัสนับเป็นแนวนอน ปรับเองได้ในหน้าคลิป
