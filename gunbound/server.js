'use strict';
/*
 * HTTP (static files) + WebSocket (rooms, lobby, matches) in one process.
 * The server is authoritative: clients send intents (move / aim / fire / item),
 * the server validates them, simulates the shot with shared/game.js and
 * broadcasts the result for every client to replay.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const GB = require('./shared/game.js');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const SHARED_DIR = path.join(__dirname, 'shared');
const MAX_ROOMS = 100;
const MAX_CLIENTS = 500;
const BOT_NOISE = Number(process.env.BOT_NOISE || 1.4);   // 0 = perfect aim
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};

// ------------------------------------------------------------- static files
const server = http.createServer((req, res) => {
  let pathname;
  try { pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); }
  catch { res.writeHead(400); return res.end('Bad request'); }
  if (pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  if (pathname === '/') pathname = '/index.html';
  const isShared = pathname.startsWith('/shared/');
  const root = isShared ? SHARED_DIR : PUBLIC_DIR;
  const file = path.resolve(root, '.' + (isShared ? pathname.slice(7) : pathname));
  if (file !== root && !file.startsWith(root + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
});

// --------------------------------------------------------------- bookkeeping
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });
const clients = new Map();   // ws -> { id, name, room, ws, msgs, moveAt }
const rooms = new Map();     // id -> Room
let roomSeq = 1, botSeq = 1;

const uid = () => crypto.randomBytes(4).toString('hex');
const clean = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, max);
const send = (ws, obj) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); };

function roomSnapshot(r) {
  return {
    id: r.id, name: r.name, hostId: r.hostId, max: r.max, state: r.state,
    members: [...r.members.values()].map(m => ({ id: m.id, name: m.name, team: m.team, mobile: m.mobile, bot: m.bot })),
  };
}
const lobbyList = () => [...rooms.values()].map(r => ({
  id: r.id, name: r.name, count: r.members.size, max: r.max, state: r.state,
  host: (r.members.get(r.hostId) || {}).name || '',
}));
function pushLobby() {
  const list = lobbyList();
  for (const c of clients.values()) if (!c.room) send(c.ws, { t: 'rooms', rooms: list });
}
function toRoom(r, obj) {
  const msg = JSON.stringify(obj);
  for (const m of r.members.values()) if (!m.bot && m.ws.readyState === 1) m.ws.send(msg);
}
const pushRoom = r => toRoom(r, { t: 'room', room: roomSnapshot(r) });

// -------------------------------------------------------------------- rooms
function createRoom(c, name, max) {
  if (rooms.size >= MAX_ROOMS) return send(c.ws, { t: 'error', msg: 'เซิร์ฟเวอร์มีห้องเต็มแล้ว ลองใหม่ภายหลัง' });
  const r = {
    id: 'r' + (roomSeq++), name: clean(name, 24) || (c.name + "'s room"),
    max: [2, 4, 6, 8].includes(max) ? max : 4, hostId: c.id, state: 'waiting',
    members: new Map(), match: null,
  };
  rooms.set(r.id, r);
  joinRoom(c, r.id);
  return r;
}

function pickTeam(r) {
  let a = 0, b = 0;
  for (const m of r.members.values()) m.team === 'A' ? a++ : b++;
  return a <= b ? 'A' : 'B';
}

function joinRoom(c, roomId) {
  const r = rooms.get(roomId);
  if (!r) return send(c.ws, { t: 'error', msg: 'ไม่พบห้องนี้' });
  if (c.room) leaveRoom(c);
  if (r.state !== 'waiting') return send(c.ws, { t: 'error', msg: 'ห้องนี้กำลังแข่งอยู่' });
  if (r.members.size >= r.max) return send(c.ws, { t: 'error', msg: 'ห้องเต็มแล้ว' });
  r.members.set(c.id, {
    id: c.id, name: c.name, ws: c.ws, bot: false, team: pickTeam(r),
    mobile: GB.MOBILE_IDS[Math.floor(Math.random() * GB.MOBILE_IDS.length)],
  });
  c.room = r;
  send(c.ws, { t: 'joined', room: roomSnapshot(r), you: c.id });
  toRoom(r, { t: 'sys', text: c.name + ' เข้าห้อง' });
  pushRoom(r);
  pushLobby();
}

function leaveRoom(c) {
  const r = c.room;
  if (!r) return;
  c.room = null;
  const m = r.members.get(c.id);
  r.members.delete(c.id);
  send(c.ws, { t: 'left' });
  if (![...r.members.values()].some(x => !x.bot)) return destroyRoom(r);
  if (r.hostId === c.id) r.hostId = [...r.members.values()].find(x => !x.bot).id;
  toRoom(r, { t: 'sys', text: (m ? m.name : 'ผู้เล่น') + ' ออกจากห้อง' });
  if (r.match) playerGone(r, c.id);
  pushRoom(r);
  pushLobby();
}

function destroyRoom(r) {
  if (r.match) clearTimers(r.match);
  rooms.delete(r.id);
  pushLobby();
}

// ------------------------------------------------------------------- matches
function clearTimers(mt) {
  clearTimeout(mt.turnTimer); clearTimeout(mt.nextTimer); clearTimeout(mt.botTimer);
}

function startMatch(r) {
  const members = [...r.members.values()];
  const teams = new Set(members.map(m => m.team));
  if (teams.size < 2) return toRoom(r, { t: 'error', msg: 'ต้องมีอย่างน้อย 2 ทีม (กด "เพิ่มบอท" เพื่อฝึกซ้อม)' });
  r.state = 'playing';
  const seed = crypto.randomBytes(4).readUInt32LE(0);
  const state = GB.createState(members, seed);
  r.match = { state, phase: 'starting', turnTimer: null, nextTimer: null, botTimer: null, turnEndsAt: 0 };
  toRoom(r, {
    t: 'start', seed, W: GB.W, H: GB.H, wind: state.wind,
    players: state.players.map(GB.publicPlayer),
  });
  pushLobby();
  r.match.nextTimer = setTimeout(() => beginTurn(r), 2500);
}

function beginTurn(r) {
  const mt = r.match;
  if (!mt) return;
  const st = mt.state;
  const w = GB.winner(st);
  if (w.over) return endMatch(r, w.team);
  const p = GB.nextTurn(st);
  mt.phase = 'aim';
  mt.turnEndsAt = Date.now() + GB.TURN_SECONDS * 1000;
  toRoom(r, {
    t: 'turn', id: p.id, limit: GB.TURN_SECONDS, wind: st.wind, turnNo: st.turnNo,
    stamina: p.stamina, ss: p.ss,
    delays: Object.fromEntries(st.players.map(q => [q.id, q.delay])),
  });
  clearTimeout(mt.turnTimer);
  mt.turnTimer = setTimeout(() => timeoutTurn(r, p.id), GB.TURN_SECONDS * 1000 + 400);
  if (p.bot) {
    mt.botTimer = setTimeout(() => botAct(r, p), 1100 + Math.random() * 900);
  }
}

function timeoutTurn(r, pid) {
  const mt = r.match;
  if (!mt || mt.phase !== 'aim' || mt.state.current !== pid) return;
  const p = GB.playerById(mt.state, pid);
  GB.skipTurn(mt.state, p);
  mt.phase = 'between';
  toRoom(r, { t: 'skip', id: pid, wind: mt.state.wind, delay: p.delay });
  mt.nextTimer = setTimeout(() => beginTurn(r), 900);
}

function botAct(r, p) {
  const mt = r.match;
  if (!mt || mt.phase !== 'aim' || mt.state.current !== p.id || !p.alive) return;
  const plan = GB.botPlan(mt.state, p, Math.random, BOT_NOISE);
  p.facing = plan.facing; p.angle = plan.angle;
  toRoom(r, { t: 'aim', id: p.id, angle: plan.angle, facing: plan.facing, shot: plan.shotIdx });
  mt.botTimer = setTimeout(() => doFire(r, p, plan.shotIdx, plan.angle, plan.power), 900);
}

function doFire(r, p, shotIdx, angle, power) {
  const mt = r.match;
  if (!mt || mt.phase !== 'aim' || mt.state.current !== p.id) return;
  mt.phase = 'flying';
  clearTimeout(mt.turnTimer); clearTimeout(mt.botTimer);
  const result = GB.fire(mt.state, p, shotIdx, angle, power);
  toRoom(r, { t: 'shot', ...result });
  const animMs = (result.frames / GB.FPS) * 1000 + 2600;
  mt.nextTimer = setTimeout(() => beginTurn(r), animMs);
}

function endMatch(r, team) {
  const mt = r.match;
  if (mt) clearTimers(mt);
  r.match = null; r.state = 'waiting';
  toRoom(r, { t: 'over', winnerTeam: team });
  pushRoom(r);
  pushLobby();
}

function playerGone(r, id) {
  const mt = r.match;
  if (!mt) return;
  const p = GB.playerById(mt.state, id);
  if (!p || !p.alive) return;
  p.alive = false; p.hp = 0;
  toRoom(r, { t: 'gone', id });
  const w = GB.winner(mt.state);
  if (w.over && mt.phase !== 'flying') return endMatch(r, w.team);
  if (mt.state.current === id && mt.phase === 'aim') {
    clearTimeout(mt.turnTimer); clearTimeout(mt.botTimer);
    mt.phase = 'between';
    mt.nextTimer = setTimeout(() => beginTurn(r), 600);
  }
}

// ---------------------------------------------------------------- messages
const num = (v, lo, hi) => { v = Number(v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : null; };

function handle(c, msg) {
  switch (msg.t) {
    case 'listRooms': return send(c.ws, { t: 'rooms', rooms: lobbyList() });
    case 'createRoom': {
      if (c.room) return;
      const r = createRoom(c, msg.name, msg.max);
      if (r && msg.practice) addBot(r);
      return;
    }
    case 'joinRoom': return joinRoom(c, String(msg.roomId));
    case 'leaveRoom': return leaveRoom(c);
    case 'chat': {
      const text = clean(msg.text, 120);
      if (!text) return;
      const out = { t: 'chat', from: c.name, id: c.id, text };
      if (c.room) toRoom(c.room, out);
      return;
    }
  }
  const r = c.room;
  if (!r) return;
  const me = r.members.get(c.id);
  switch (msg.t) {
    case 'setMobile':
      if (r.state !== 'waiting' || !GB.MOBILES[msg.mobile]) return;
      me.mobile = msg.mobile; return pushRoom(r);
    case 'setTeam': {
      if (r.state !== 'waiting' || (msg.team !== 'A' && msg.team !== 'B')) return;
      const target = msg.botId ? r.members.get(String(msg.botId)) : me;
      if (!target || (target.bot && r.hostId !== c.id)) return;
      target.team = msg.team; return pushRoom(r);
    }
    case 'addBot': return r.hostId === c.id && r.state === 'waiting' ? addBot(r) : undefined;
    case 'kickBot': {
      const b = r.members.get(String(msg.botId));
      if (r.hostId !== c.id || r.state !== 'waiting' || !b || !b.bot) return;
      r.members.delete(b.id); pushRoom(r); return pushLobby();
    }
    case 'start':
      if (r.hostId === c.id && r.state === 'waiting') startMatch(r);
      return;
  }

  // ---- in-match intents: only the player whose turn it is, only while aiming
  const mt = r.match;
  if (!mt || mt.phase !== 'aim' || mt.state.current !== c.id) return;
  const p = GB.playerById(mt.state, c.id);
  if (!p || !p.alive) return;
  switch (msg.t) {
    case 'move': {
      const now = Date.now();
      if (now - c.moveAt < 20) return;                // ~50 msgs/s ceiling
      c.moveAt = now;
      if (GB.move(mt.state, p, msg.dir < 0 ? -1 : 1, 2)) {
        toRoom(r, { t: 'pos', id: p.id, x: p.x, y: p.y, facing: p.facing, stamina: p.stamina });
      }
      return;
    }
    case 'aim': {
      const a = num(msg.angle, 0, 90);
      if (a === null) return;
      p.angle = a;
      toRoom(r, { t: 'aim', id: p.id, angle: a, facing: p.facing, shot: msg.shot === 1 ? 1 : msg.shot === 2 ? 2 : 0 });
      return;
    }
    case 'item':
      if (GB.useItem(mt.state, p, msg.name)) {
        toRoom(r, { t: 'item', id: p.id, name: msg.name, hp: p.hp, items: p.items, delay: p.delay, dualArmed: p.dualArmed });
      }
      return;
    case 'fire': {
      const angle = num(msg.angle, 0, 90), power = num(msg.power, 1, 100), si = msg.shot | 0;
      if (angle === null || power === null || !GB.validShot(p, si)) return;
      return doFire(r, p, si, angle, power);
    }
    case 'skip':
      return timeoutTurn(r, p.id);
  }
}

function addBot(r) {
  if (r.members.size >= r.max) return;
  const mobile = GB.MOBILE_IDS[Math.floor(Math.random() * GB.MOBILE_IDS.length)];
  const id = 'bot' + botSeq++;
  r.members.set(id, { id, name: 'Bot-' + GB.MOBILES[mobile].name, ws: null, bot: true, team: pickTeam(r), mobile });
  pushRoom(r);
  pushLobby();
}

wss.on('connection', ws => {
  if (clients.size >= MAX_CLIENTS) { ws.close(1013, 'server full'); return; }
  const c = { id: uid(), name: 'Player' + Math.floor(Math.random() * 900 + 100), room: null, ws, msgs: 0, moveAt: 0 };
  clients.set(ws, c);
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  send(ws, { t: 'welcome', id: c.id, name: c.name, mobiles: Object.fromEntries(GB.MOBILE_IDS.map(id => [id, summarize(id)])) });

  ws.on('message', raw => {
    if (++c.msgs > 150) return;                       // per-second flood guard (reset by the sweep below)
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg.t !== 'string') return;
    if (msg.t === 'hello') {
      c.name = clean(msg.name, 14) || c.name;
      send(ws, { t: 'hello', id: c.id, name: c.name });
      return send(ws, { t: 'rooms', rooms: lobbyList() });
    }
    try { handle(c, msg); } catch (e) { console.error('handler error', msg.t, e); }
  });
  ws.on('close', () => { leaveRoom(c); clients.delete(ws); });
  ws.on('error', () => {});
});

function summarize(id) {
  const m = GB.MOBILES[id];
  return {
    name: m.name, color: m.color, hp: m.hp, def: m.def, move: m.move, desc: m.desc,
    // dmg = damage per shell that actually lands (a splitter's children, not its parent); n = shells per shot
    shots: m.shots.map(s => ({
      name: s.name, dmg: s.split ? s.split.dmg : s.dmg, r: s.split ? s.split.r : s.r, delay: s.delay,
      n: s.proj.length * (s.split ? s.split.count : 1),
    })),
  };
}

let tick = 0;
setInterval(() => {
  tick++;
  for (const [ws, c] of clients) {
    c.msgs = 0;                                       // per-second flood counter
    if (tick % 20 === 0) {                            // keep-alive ping every 20s
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false; ws.ping();
    }
  }
}, 1000).unref();

if (require.main === module) {
  server.listen(PORT, () => console.log(`GunBound web server on http://localhost:${PORT}`));
}
module.exports = { server, wss };
