# 🎬 ClipHub — โพสต์คลิปทุกแพลตฟอร์มจากที่เดียว (ฟรี)

เว็บแอปส่วนตัวสำหรับครีเอเตอร์ที่ตัดคลิปเยอะ ๆ:

| คลิปแนวนอน / ยาว | คลิปแนวตั้ง |
|---|---|
| YouTube · Facebook Page | TikTok · Instagram Reels · YouTube Shorts |

- **ดึงคลิปจาก Google Drive** ให้เอง (แยกแนวนอน/แนวตั้งอัตโนมัติจากขนาดภาพ — แค่ให้โปรแกรมตัดต่อ export ลงโฟลเดอร์ที่ซิงก์กับ Drive)
- **AI เขียนแคปชั่น** จากเสียงในคลิป (ถอดเสียงด้วย Whisper ในเครื่อง + Gemini ที่มี free tier หรือ Claude) แยกสไตล์ตามแพลตฟอร์ม และแก้ไขได้ก่อนโพสต์
- **ตั้งเวลาโพสต์ล่วงหน้า** หลายปลายทางจากหน้าเดียว มีคิว สถานะ และปุ่มลองใหม่
- เปิดใช้จากที่ไหนก็ได้ (เว็บ ใช้บนมือถือได้) — ไม่ต้องจ่ายค่าบริการรายเดือน

> ⚠️ **สถานะ:** logic ของทุกแพลตฟอร์มทดสอบกับ mock server แล้ว (36 เทสต์) แต่ **ยังไม่เคยยิงเข้า API จริง** เพราะต้องใช้บัญชีของคุณ
> แนะนำให้ทดลองกับคลิปสั้น ๆ ตั้ง "ส่วนตัว/ซ่อน" ก่อนใช้งานจริง และถ้า API ตัวไหนเปลี่ยนไป ข้อความ error จะแสดงในหน้า "คิวโพสต์"

---

## เริ่มใช้งานเร็ว ๆ (ลองบนเครื่องตัวเอง)

```bash
cd cliphub
python -m venv .venv && source .venv/bin/activate     # Windows: .venv\Scripts\activate
pip install -r requirements.txt
pip install faster-whisper          # ตัวเลือก: ถอดเสียงในเครื่อง (ฟรี)
cp .env.example .env                # แล้วแก้ค่าในไฟล์ .env
uvicorn app.main:app --port 8000
```

เปิด <http://localhost:8000> — ตั้ง `DRY_RUN=1` ใน `.env` ไว้ก่อนเพื่อลองใช้ทั้งระบบโดย **ไม่โพสต์จริง**

ติดตั้งต่อทีละแพลตฟอร์มตามหัวข้อด้านล่าง (ทำเฉพาะที่ต้องใช้ก็ได้ เริ่มจาก Google ก่อน)

---

## 1) Google — Drive + YouTube

1. เข้า [Google Cloud Console](https://console.cloud.google.com/) → สร้างโปรเจกต์ใหม่
2. **APIs & Services → Library** เปิดใช้ *Google Drive API* และ *YouTube Data API v3*
3. **OAuth consent screen** → External → ใส่ชื่อแอปกับอีเมล → เพิ่มอีเมลตัวเองใน Test users
4. **Credentials → Create credentials → OAuth client ID → Web application**
   - Authorized redirect URI: `{BASE_URL}/connect/google/callback` (เช่น `http://localhost:8000/connect/google/callback`)
5. ใส่ `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` ใน `.env` แล้วกด "เชื่อมต่อ" ที่หน้าหลัก

**สองเรื่องที่ต้องรู้:**

- **Token หมดอายุใน 7 วัน** ถ้าแอปอยู่สถานะ *Testing* → ไปที่ OAuth consent screen แล้วกด **Publish app** (ขึ้นสถานะ In production) ไม่ต้องรอ verify สำหรับใช้คนเดียว จะเห็นหน้าเตือน "unverified app" ตอนเชื่อมต่อ กดดำเนินการต่อได้
- **YouTube บังคับวิดีโอที่อัปผ่าน API เป็น private** สำหรับโปรเจกต์ใหม่ที่ยังไม่ผ่าน audit → กรอกฟอร์ม *YouTube API Services – Audit and Quota Extension* (ฟรี) แล้วรอผล
  ระหว่างนั้นคลิปจะขึ้นเป็น private ให้คุณกด Public เองใน YouTube Studio ได้
  โควตาเริ่มต้น 10,000 หน่วย/วัน การอัปโหลด 1 คลิปกิน ~1,600 หน่วย ≈ **ประมาณ 6 คลิปต่อวัน** (นับรวม Shorts)

**โฟลเดอร์ Drive:** วางลิงก์โฟลเดอร์ในหน้าหลัก ระบบหาในโฟลเดอร์ย่อยให้ (เช่น `/Horizontal`, `/Vertical`)
ถ้า Drive ยังประมวลผลคลิปไม่เสร็จ จะยังไม่รู้ขนาดภาพ → ตั้งแนวคลิปเองได้ในหน้าคลิป

## 2) Meta — Facebook Page + Instagram Reels

1. [developers.facebook.com](https://developers.facebook.com/) → My Apps → Create App (ประเภท Business)
2. เพิ่มผลิตภัณฑ์ **Facebook Login** → ใส่ Valid OAuth Redirect URI: `{BASE_URL}/connect/meta/callback`
3. ใส่ `META_APP_ID` / `META_APP_SECRET` ใน `.env`
4. คงแอปไว้ในโหมด **Development** แล้วใช้บัญชีที่เป็นแอดมินของแอปเชื่อมต่อ — **ไม่ต้องส่ง App Review** เมื่อโพสต์ลง Page/IG ของตัวเอง
5. Instagram ต้องเป็นบัญชี **Business หรือ Creator** และ **ผูกกับ Facebook Page** ที่จะใช้ (ตั้งค่าในแอป Instagram → Accounts Center)
6. ตอนกดเชื่อมต่อ ให้ติ๊กเลือก Page (และ Instagram) ที่ต้องการให้แอปเข้าถึงทั้งหมด

> Meta ปรับชื่อ permission/หน้าตาคอนโซลบ่อย หากเชื่อมต่อแล้ว error เรื่อง permission ให้ดูรายชื่อ scope ที่ `app/publishers/meta_auth.py`
> Meta ต้องการ HTTPS สำหรับ redirect ยกเว้น `localhost` (ดูหัวข้อ "เปิดใช้จากที่ไหนก็ได้")

## 3) TikTok

1. [developers.tiktok.com](https://developers.tiktok.com/) → Manage apps → Create app
2. เพิ่ม **Login Kit** และ **Content Posting API** (เปิด Direct Post) → ใส่ Redirect URI: `{BASE_URL}/connect/tiktok/callback` (TikTok บังคับ https)
3. ใส่ `TIKTOK_CLIENT_KEY` / `TIKTOK_CLIENT_SECRET` ใน `.env`
4. **ข้อจำกัดสำคัญ:** แอปที่ยัง **ไม่ผ่านการ audit** ของ TikTok จะโพสต์ได้เฉพาะโหมด "เห็นคนเดียว" (SELF_ONLY) → ส่งคำขอ audit ในหน้าแอป (ฟรี แต่ใช้เวลา)
   ระหว่างรอ ตั้ง `TIKTOK_MODE=inbox` — ระบบจะส่งคลิป + แคปชั่นเข้า **draft ในแอป TikTok** แล้วคุณเปิดแอปกดโพสต์เอง (ยังประหยัดเวลากว่าอัปเอง)

## 4) สร้างแคปชั่น

| ขั้นตอน | ตัวเลือกฟรี | หมายเหตุ |
|---|---|---|
| ถอดเสียง | `pip install faster-whisper` (รันในเครื่อง) | ตั้ง `WHISPER_MODEL` = `tiny/base/small/medium` ยิ่งใหญ่ยิ่งแม่นแต่ช้า คลิปยาวบน CPU อาจนานหลายนาที |
| เขียนแคปชั่น | **Gemini** — สร้าง API key ที่ [Google AI Studio](https://aistudio.google.com/apikey) | free tier มีโควตา/อัตราจำกัดและเปลี่ยนได้ — ตั้งชื่อรุ่นใน `GEMINI_MODEL` |
| | Claude (`CAPTION_PROVIDER=anthropic`) | เสียเงินตามการใช้งาน (เช็กราคาปัจจุบันที่หน้า pricing ของ Anthropic) |
| | `CAPTION_PROVIDER=none` | ไม่ใช้ AI — ใส่ชื่อไฟล์เป็นชื่อคลิป + ข้อความท้ายคลิปตามที่ตั้งไว้ |

- ใส่ **ข้อกำหนดสไตล์ของช่อง** ที่หน้าหลัก (โทนเสียง คำลงท้าย ลิงก์ท้ายคำอธิบาย) AI จะทำตามทุกครั้ง
- Whisper ถอดชื่อเฉพาะ/คำแสลงผิดได้ → **ตรวจแคปชั่นก่อนโพสต์เสมอ** และแก้ transcript ในหน้าคลิปได้ถ้าจะให้ AI เขียนใหม่
- ไม่อยากถอดเสียง: วาง transcript เองในหน้าคลิป AI จะใช้อันนั้น

---

## เปิดใช้จากที่ไหนก็ได้ (ฟรี)

แอป **ต้องเปิดค้างไว้ตอนถึงเวลาโพสต์** (ตัวตั้งเวลาอยู่ในแอป) เลือกอย่างใดอย่างหนึ่ง:

1. **คอมที่บ้านเปิดค้าง + [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/)** (ฟรี ได้ https) — ง่ายสุด
2. **VPS ฟรีแบบไม่หลับ** เช่น Oracle Cloud Always Free — รันด้วย `docker compose up -d`
3. ❌ บริการฟรีที่ "หลับเมื่อไม่มีคนเข้า" (Render/Heroku ฟรี ฯลฯ) **ใช้ไม่ได้** เพราะจะพลาดเวลาโพสต์

เมื่อเปิดผ่านอินเทอร์เน็ต ให้ตั้ง `BASE_URL=https://โดเมนของคุณ` และ **`APP_PASSWORD` (บังคับ)** — แอปจะไม่ยอมเริ่มทำงานถ้าลืมตั้ง
แล้วเพิ่ม redirect URI ของทุกแพลตฟอร์มให้เป็นโดเมนใหม่

```bash
cp .env.example .env   # แก้ค่า
docker compose up -d --build
```

## วิธีใช้งานประจำวัน

1. Export คลิปลงโฟลเดอร์ที่ซิงก์กับ Drive
2. **คลังคลิป → ซิงก์จาก Google Drive** → เปิดคลิป
3. ระบบติ๊กปลายทางให้ตามแนวคลิป → กด **✨ ให้ AI เขียนแคปชั่น** → แก้ข้อความ → เลือกเวลา
4. กด **📅 ตั้งเวลาโพสต์** (หรือ **▶ โพสต์เลย**) → ดูสถานะที่หน้า **คิวโพสต์**

## ความปลอดภัยและข้อจำกัด

- Token ของแต่ละแพลตฟอร์มเก็บใน `data/cliphub.db` (SQLite) **แบบไม่เข้ารหัส** — อย่าแชร์โฟลเดอร์ `data/` และตั้งสิทธิ์ไฟล์ให้เหมาะสม
- ออกแบบสำหรับ **ผู้ใช้คนเดียว** (รหัสผ่านเดียว) ไม่ใช่ระบบหลายผู้ใช้
- งานที่ล้มเหลว **ไม่ลองใหม่เอง** เพื่อกันโพสต์ซ้ำ — กด "ลองใหม่" ที่หน้าคิวหลังเช็กว่าคลิปไม่ได้ขึ้นไปแล้ว
- ถ้าแอปดับกลางทางตอนกำลังอัปโหลด งานนั้นจะถูกตั้งเป็น "ล้มเหลว" พร้อมคำเตือนให้เช็กที่แพลตฟอร์มก่อน
- โพสต์ทีละงาน (ไม่ขนาน) เพื่อไม่ให้กินแบนด์วิดท์และโควตาพร้อมกัน — คลิปที่ลงหลายปลายทางจะดาวน์โหลดจาก Drive ครั้งเดียว
- คลิปยาวมากต้องมีที่ว่างบนดิสก์เท่าขนาดไฟล์ชั่วคราว (ลบเองหลังโพสต์เสร็จ)
- ข้อจำกัดของแต่ละแพลตฟอร์ม (ความยาว/ขนาดไฟล์สูงสุดของ Reels, Shorts, TikTok) เปลี่ยนได้ — ระบบไม่ตรวจล่วงหน้า ถ้าไม่ผ่านจะเห็นเหตุผลจากแพลตฟอร์มในหน้าคิว

## พัฒนา / ทดสอบ

```bash
pip install pytest
pytest -q          # 36 เทสต์ ใช้ mock ไม่ยิง API จริง
```

โครงสร้าง: `app/main.py` (เว็บ + ตัวตั้งเวลา) · `app/service.py` (คิวงาน, sync Drive) · `app/captions.py` (ถอดเสียง + AI) · `app/google.py` (OAuth + Drive) · `app/publishers/*` (YouTube, Facebook, Instagram, TikTok)
