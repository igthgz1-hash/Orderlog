"""Meta (Facebook + Instagram) OAuth — เชื่อมต่อ Page และบัญชี Instagram ที่ผูกกับ Page"""
import urllib.parse

from .. import db
from ..config import base_url, env, graph_version
from ..http import client
from .base import PublishError, check

SCOPES = ["pages_show_list", "pages_read_engagement", "pages_manage_posts",
          "instagram_basic", "instagram_content_publish", "business_management"]


def graph() -> str:
    return f"https://graph.facebook.com/{graph_version()}"


def redirect_uri() -> str:
    return f"{base_url()}/connect/meta/callback"


def auth_url(state: str) -> str:
    q = {"client_id": env("META_APP_ID"), "redirect_uri": redirect_uri(), "state": state,
         "scope": ",".join(SCOPES), "response_type": "code"}
    return f"https://www.facebook.com/{graph_version()}/dialog/oauth?{urllib.parse.urlencode(q)}"


def exchange_code(code: str) -> list[dict]:
    """แลก code -> long-lived user token -> รายชื่อ Page (แต่ละ Page มี page token ที่ไม่หมดอายุ)"""
    with client() as c:
        r = check(c.get(f"{graph()}/oauth/access_token", params={
            "client_id": env("META_APP_ID"), "client_secret": env("META_APP_SECRET"),
            "redirect_uri": redirect_uri(), "code": code}), "แลก token Meta")
        short = r.json()["access_token"]
        r = check(c.get(f"{graph()}/oauth/access_token", params={
            "grant_type": "fb_exchange_token", "client_id": env("META_APP_ID"),
            "client_secret": env("META_APP_SECRET"), "fb_exchange_token": short}), "ขอ long-lived token")
        long_tok = r.json()["access_token"]
        r = check(c.get(f"{graph()}/me/accounts", params={
            "fields": "id,name,access_token,instagram_business_account{id,username}",
            "access_token": long_tok, "limit": 100}), "อ่านรายชื่อ Page")
    pages = []
    for p in r.json().get("data", []):
        ig = p.get("instagram_business_account") or {}
        pages.append({"page_id": p["id"], "page_name": p["name"], "page_token": p["access_token"],
                      "ig_user_id": ig.get("id", ""), "ig_username": ig.get("username", "")})
    if not pages:
        raise PublishError("ไม่พบ Page ที่คุณเป็นแอดมิน (ตอนกด Allow ต้องเลือก Page ให้แอปด้วย)")
    db.account_set("meta", {"pages": pages, **pages[0]}, _label(pages[0]))
    return pages


def _label(p: dict) -> str:
    s = f"Page: {p['page_name']}"
    s += f" · IG: @{p['ig_username']}" if p.get("ig_username") else " · (ไม่พบ Instagram ที่ผูกกับ Page นี้)"
    return s


def select_page(page_id: str) -> None:
    acc = db.account_get("meta") or {}
    for p in acc.get("pages", []):
        if p["page_id"] == page_id:
            db.account_set("meta", {"pages": acc["pages"], **p}, _label(p))
            return


def account() -> dict:
    acc = db.account_get("meta")
    if not acc:
        raise PublishError("ยังไม่ได้เชื่อมต่อ Meta")
    return acc
