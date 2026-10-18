'use strict';
(() => {
  const { W, H } = GB;
  const $ = id => document.getElementById(id);
  const h = (tag, props = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v);
    }
    e.append(...kids);
    return e;
  };
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
  };

  // ------------------------------------------------------------------ state
  let ws = null, retry = 0;
  const me = { id: null, name: '' };
  let MOB = {}, room = null, G = null, entered = false, screen = 'login';

  function show(name) {
    screen = name;
    for (const s of ['login', 'lobby', 'room', 'game']) $('s-' + s).classList.toggle('active', s === name);
    if (name !== 'game') window.scrollTo(0, 0);
  }
  let toastT = 0;
  function toast(msg, err) {
    const t = $('toast');
    t.textContent = msg; t.className = 'show' + (err ? ' err' : '');
    clearTimeout(toastT); toastT = setTimeout(() => { t.className = ''; }, 3200);
  }

  // ------------------------------------------------------------------ audio
  const sfx = (() => {
    let ctx = null, muted = store.get('gb-mute') === '1';
    const ensure = () => {
      if (!ctx) { try { ctx = new (window.AudioContext || window.webkitAudioContext)(); } catch { ctx = false; } }
      if (ctx && ctx.state === 'suspended') ctx.resume();
      return ctx;
    };
    const noise = (c, dur) => {
      const b = c.createBuffer(1, Math.max(1, c.sampleRate * dur | 0), c.sampleRate), d = b.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / d.length);
      const s = c.createBufferSource(); s.buffer = b; return s;
    };
    const tone = (c, f0, f1, dur, vol, type) => {
      const o = c.createOscillator(), g = c.createGain(), t = c.currentTime;
      o.type = type || 'sine'; o.frequency.setValueAtTime(f0, t); o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
      g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
      o.connect(g).connect(c.destination); o.start(t); o.stop(t + dur);
    };
    const play = fn => { if (muted) return; const c = ensure(); if (c) try { fn(c); } catch { /* audio is optional */ } };
    return {
      unlock: ensure,
      get muted() { return muted; },
      toggle() { muted = !muted; store.set('gb-mute', muted ? '1' : '0'); return muted; },
      shoot: () => play(c => { tone(c, 420, 70, 0.22, 0.25, 'sawtooth'); const n = noise(c, 0.18), g = c.createGain(); g.gain.value = 0.18; n.connect(g).connect(c.destination); n.start(); }),
      boom: r => play(c => {
        const n = noise(c, 0.35 + r / 120), f = c.createBiquadFilter(), g = c.createGain();
        f.type = 'lowpass'; f.frequency.value = 500 + r * 4; g.gain.value = Math.min(0.9, 0.3 + r / 120);
        n.connect(f).connect(g).connect(c.destination); n.start(); tone(c, 120, 30, 0.35, 0.3);
      }),
      hit: () => play(c => tone(c, 240, 90, 0.12, 0.2, 'square')),
      turn: () => play(c => { tone(c, 660, 660, 0.12, 0.18); setTimeout(() => play(c2 => tone(c2, 990, 990, 0.18, 0.18)), 120); }),
      tick: () => play(c => tone(c, 880, 880, 0.05, 0.1, 'square')),
      splash: () => play(c => { const n = noise(c, 0.3), f = c.createBiquadFilter(), g = c.createGain(); f.type = 'bandpass'; f.frequency.value = 1200; g.gain.value = 0.25; n.connect(f).connect(g).connect(c.destination); n.start(); }),
    };
  })();
  document.addEventListener('pointerdown', () => sfx.unlock(), { once: true });
  document.addEventListener('keydown', () => sfx.unlock(), { once: true });

  // ---------------------------------------------------------------- network
  function connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws`);
    ws.onopen = () => { retry = 0; };
    ws.onmessage = e => { let m; try { m = JSON.parse(e.data); } catch { return; } onMsg(m); };
    ws.onclose = () => {
      $('btn-enter').disabled = true;
      $('conn').textContent = 'ขาดการเชื่อมต่อ — กำลังเชื่อมต่อใหม่…';
      if (entered) { toast('ขาดการเชื่อมต่อจากเซิร์ฟเวอร์', true); entered = false; room = null; G = null; show('login'); }
      setTimeout(connect, Math.min(5000, 800 * ++retry));
    };
  }
  const send = o => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };

  function onMsg(m) {
    switch (m.t) {
      case 'welcome':
        me.id = m.id; MOB = m.mobiles; buildMobileGrid();
        $('conn').textContent = 'เชื่อมต่อแล้ว'; $('btn-enter').disabled = false; break;
      case 'hello': me.name = m.name; $('lobby-name').textContent = m.name; entered = true; show('lobby'); break;
      case 'rooms': renderRooms(m.rooms); break;
      case 'joined': room = m.room; $('room-chat').replaceChildren(); show('room'); renderRoom(); break;
      case 'room': room = m.room; renderRoom(); break;
      case 'left': room = null; G = null; show('lobby'); send({ t: 'listRooms' }); break;
      case 'sys': addChat(null, m.text); break;
      case 'chat': addChat(m.from, m.text); break;
      case 'error': toast(m.msg, true); break;
      case 'start': startGame(m); break;
      case 'turn': onTurn(m); break;
      case 'aim': { const p = G && P(m.id); if (p && m.id !== me.id) { p.angle = m.angle; p.facing = m.facing; p.shotSel = m.shot; } break; }
      case 'pos': { const p = G && P(m.id); if (p) { p.x = m.x; p.y = m.y; p.facing = m.facing; p.stamina = m.stamina; } break; }
      case 'item': onItem(m); break;
      case 'skip': if (G) { finishAnim(); G.wind = m.wind; const p = P(m.id); if (p) p.delay = m.delay; G.phase = 'wait'; banner('ข้ามตา'); updateHud(); } break;
      case 'gone': { const p = G && P(m.id); if (p) { p.alive = false; p.hp = 0; burst(p.x, p.y - 10, 30); updateHud(); } break; }
      case 'shot': if (G) startShot(m); break;
      case 'over': onOver(m); break;
    }
  }

  const dmgText = s => s.dmg + (s.n > 1 ? '×' + s.n : '');

  // ------------------------------------------------------------------ lobby
  function renderRooms(list) {
    const ul = $('room-list'); ul.replaceChildren();
    $('room-empty').hidden = list.length > 0;
    for (const r of list) {
      const full = r.count >= r.max, playing = r.state !== 'waiting';
      const btn = h('button', { class: 'secondary small' }, 'เข้าร่วม');
      btn.disabled = full || playing;
      btn.addEventListener('click', () => send({ t: 'joinRoom', roomId: r.id }));
      ul.append(h('li', {},
        h('span', { class: 'grow' }, r.name, ' ', h('span', { class: 'muted small' }, '· โดย ' + r.host)),
        h('span', { class: 'tag' + (playing ? ' playing' : '') }, playing ? 'กำลังแข่ง' : `${r.count}/${r.max}`), btn));
    }
  }

  // ------------------------------------------------------------------- room
  function buildMobileGrid() {
    const grid = $('mobile-grid'); grid.replaceChildren();
    for (const [id, m] of Object.entries(MOB)) {
      const cv = h('canvas', { width: 160, height: 70 });
      drawTank(cv.getContext('2d'), 80, 58, { color: m.color, facing: 1, angle: 35, tilt: 0, scale: 1.6 });
      const card = h('div', { class: 'mcard', role: 'button', tabindex: '0', 'data-id': id },
        cv, h('b', {}, m.name), h('span', { class: 'desc' }, m.desc),
        h('div', { class: 'stats' }, h('span', {}, 'HP ' + m.hp), h('span', {}, 'DEF ' + m.def + '%'), h('span', {}, 'เดิน ' + m.move)),
        h('ul', {}, ...m.shots.map((s, i) => h('li', {}, (i === 2 ? 'SS ' : i + 1 + ' ') + s.name + ' (' + dmgText(s) + ')'))));
      const pick = () => send({ t: 'setMobile', mobile: id });
      card.addEventListener('click', pick);
      card.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
      grid.append(card);
    }
  }

  function renderRoom() {
    if (!room) return;
    $('room-title').textContent = room.name;
    const isHost = room.hostId === me.id;
    const mine = room.members.find(x => x.id === me.id);
    for (const t of ['A', 'B']) {
      const ul = $('team-' + t.toLowerCase()); ul.replaceChildren();
      for (const m of room.members.filter(x => x.team === t)) {
        const li = h('li', { class: m.id === me.id ? 'me' : '' },
          h('span', { class: 'grow' }, (m.bot ? '🤖 ' : '') + m.name, m.id === room.hostId ? h('span', { class: 'tag host' }, ' host') : ''),
          h('span', { class: 'mini' }, MOB[m.mobile] ? MOB[m.mobile].name : m.mobile));
        if (m.id === me.id || (m.bot && isHost)) {
          li.append(h('button', { class: 'ghost small', onclick: () => send({ t: 'setTeam', team: t === 'A' ? 'B' : 'A', botId: m.bot ? m.id : undefined }) }, 'สลับทีม'));
        }
        if (m.bot && isHost) li.append(h('button', { class: 'ghost small', onclick: () => send({ t: 'kickBot', botId: m.id }) }, 'เตะ'));
        ul.append(li);
      }
    }
    for (const c of $('mobile-grid').children) c.classList.toggle('sel', mine && c.dataset.id === mine.mobile);
    const teams = new Set(room.members.map(m => m.team));
    $('btn-start').disabled = !(isHost && teams.size === 2);
    $('btn-start').hidden = !isHost;
    $('btn-add-bot').hidden = !isHost;
    $('start-hint').textContent = !isHost ? 'รอ host เริ่มเกม…' : teams.size < 2 ? 'ต้องมีผู้เล่นอย่างน้อย 2 ทีม (กด "+ เพิ่มบอท" เพื่อฝึกซ้อม)' : '';
  }

  function addChat(from, text) {
    const line = from ? h('p', {}, h('b', {}, from + ': '), text) : h('p', { class: 'sys' }, text);
    for (const id of ['room-chat', 'game-chat-log']) {
      const log = $(id); log.append(line.cloneNode(true));
      while (log.children.length > 60) log.firstChild.remove();
      log.scrollTop = log.scrollHeight;
    }
  }

  // --------------------------------------------------------------- terrain
  const tcv = document.createElement('canvas'); tcv.width = W; tcv.height = H;
  const tctx = tcv.getContext('2d');
  let timg = null;

  function paintColumns(x0, x1) {
    x0 = Math.max(0, x0 | 0); x1 = Math.min(W - 1, x1 | 0);
    if (x1 < x0) return;
    const d = timg.data, mask = G.mask;
    for (let x = x0; x <= x1; x++) {
      let depth = 0, lit = true;
      for (let y = 0; y < H; y++) {
        const i = (y * W + x) * 4;
        if (!mask[y * W + x]) { if (depth) lit = false; depth = 0; d[i + 3] = 0; continue; }
        const nz = ((x * 73856093) ^ (y * 19349663)) & 15;
        let r, g, b;
        if (lit && depth < 5) { r = 84 + nz; g = 176 + nz; b = 70; }                 // sunlit grass
        else if (lit && depth < 9) { r = 56 + nz; g = 128 + nz; b = 52; }
        else if (depth < 3) { r = 128 + nz; g = 100 + nz; b = 76; }                  // cave edge
        else {
          const t = Math.min(1, y / H);
          r = 150 - t * 70 + nz; g = 106 - t * 50 + nz; b = 66 - t * 30 + nz;
          if (nz === 0 && ((x + y) & 7) === 0) { r += 30; g += 30; b += 30; }       // pebbles
        }
        d[i] = r; d[i + 1] = g; d[i + 2] = b; d[i + 3] = 255; depth++;
      }
    }
    tctx.putImageData(timg, 0, 0, x0, 0, x1 - x0 + 1, H);
  }

  // Dimmed copy of the pristine terrain, drawn behind it so craters and caves read as
  // pits dug into the earth instead of holes through to the sky.
  let wall = null;
  function makeWall(mask) {
    // sky = air reachable from the map edge; air that isn't (enclosed caves) belongs to the wall
    const sky = new Uint8Array(W * H), stack = new Int32Array(W * H);
    let sp = 0;
    const push = i => { if (!mask[i] && !sky[i]) { sky[i] = 1; stack[sp++] = i; } };
    for (let x = 0; x < W; x++) push(x);
    for (let y = 0; y < H; y++) { push(y * W); push(y * W + W - 1); }
    while (sp) {
      const i = stack[--sp], x = i % W, y = (i / W) | 0;
      if (x > 0) push(i - 1); if (x < W - 1) push(i + 1); if (y > 0) push(i - W); if (y < H - 1) push(i + W);
    }
    wall = document.createElement('canvas'); wall.width = W; wall.height = H;
    const wc = wall.getContext('2d'), img = wc.createImageData(W, H), d = img.data;
    for (let y = 0; y < H; y++) {
      const t = Math.min(1, y / H);
      for (let x = 0; x < W; x++) {
        if (sky[y * W + x]) continue;
        const i = (y * W + x) * 4, nz = ((x * 73856093) ^ (y * 19349663)) & 7;
        d[i] = 62 - t * 24 + nz; d[i + 1] = 44 - t * 18 + nz; d[i + 2] = 34 - t * 12 + nz; d[i + 3] = 255;
      }
    }
    wc.putImageData(img, 0, 0);
  }

  // background is static, so render it once per game
  let bg = null;
  function makeBackground() {
    bg = document.createElement('canvas'); bg.width = W; bg.height = H;
    const c = bg.getContext('2d');
    const sky = c.createLinearGradient(0, 0, 0, H);
    sky.addColorStop(0, '#2f6fd1'); sky.addColorStop(0.6, '#8cc8f4'); sky.addColorStop(1, '#d6efff');
    c.fillStyle = sky; c.fillRect(0, 0, W, H);
    const sun = c.createRadialGradient(1250, 130, 10, 1250, 130, 260);
    sun.addColorStop(0, '#fff7c0'); sun.addColorStop(0.15, '#ffe58a99'); sun.addColorStop(1, '#ffe58a00');
    c.fillStyle = sun; c.fillRect(0, 0, W, H);
    for (const [col, base, amp, f, ph] of [['#7ea6d8', 470, 70, 0.004, 1], ['#5f8cc2', 520, 55, 0.006, 4]]) {
      c.fillStyle = col; c.beginPath(); c.moveTo(0, H);
      for (let x = 0; x <= W; x += 8) c.lineTo(x, base - Math.abs(Math.sin(x * f + ph)) * amp - Math.sin(x * f * 2.3 + ph) * 14);
      c.lineTo(W, H); c.fill();
    }
  }

  // ---------------------------------------------------------------- tanks
  function rr(c, x, y, w, hh, r) { c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + hh, r); c.arcTo(x + w, y + hh, x, y + hh, r); c.arcTo(x, y + hh, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath(); }
  function shade(hex, k) {
    const n = parseInt(hex.slice(1), 16);
    const f = v => Math.max(0, Math.min(255, Math.round(v * k)));
    return `rgb(${f(n >> 16)},${f((n >> 8) & 255)},${f(n & 255)})`;
  }
  /** (x, y) = centre of the feet, like the server. o = {color, facing, angle(deg), tilt(rad), scale, kick} */
  function drawTank(c, x, y, o) {
    const s = o.scale || 1, f = o.facing || 1;
    c.save(); c.translate(x, y); c.scale(s, s);
    c.save(); c.rotate(o.tilt || 0); c.scale(f, 1);
    rr(c, -18, -9, 36, 9, 4); c.fillStyle = '#242a39'; c.fill();
    for (const wx of [-12, -4, 4, 12]) { c.beginPath(); c.arc(wx, -4.5, 3.4, 0, 6.3); c.fillStyle = '#586079'; c.fill(); c.beginPath(); c.arc(wx - 0.8, -5.3, 1.1, 0, 6.3); c.fillStyle = '#9aa3c0'; c.fill(); }
    c.beginPath(); c.moveTo(-15, -9); c.lineTo(-10, -18); c.lineTo(11, -18); c.lineTo(16, -9); c.closePath();
    c.fillStyle = o.color; c.fill(); c.lineWidth = 1.5; c.strokeStyle = shade(o.color, 0.55); c.stroke();
    c.beginPath(); c.arc(0, -18, 7.5, Math.PI, 0); c.fillStyle = shade(o.color, 1.2); c.fill(); c.stroke();
    c.restore();
    // barrel is drawn in world orientation (the server fires from the same pivot)
    c.save(); c.translate(0, -14); c.scale(f, 1); c.rotate(-(o.angle || 0) * Math.PI / 180);
    const kick = (o.kick || 0) * 4;
    rr(c, -2 - kick, -3, 26, 6, 2.5); c.fillStyle = '#2d3445'; c.fill();
    c.fillStyle = shade(o.color, 0.8); c.fillRect(19 - kick, -3.6, 5, 7.2);
    c.restore();
    c.restore();
  }

  function tiltAt(p) {
    const a = GB.footY(G.mask, Math.max(0, p.x - 10), p.y - 6), b = GB.footY(G.mask, Math.min(W - 1, p.x + 10), p.y - 6);
    if (a < 0 || b < 0) return 0;
    return Math.max(-0.7, Math.min(0.7, Math.atan2(b - a, 20)));
  }

  // ---------------------------------------------------------------- game
  const P = id => G && G.players.find(p => p.id === id);
  const teamColor = t => (t === 'A' ? '#4aa3ff' : '#ff5d6c');
  const myPlayer = () => P(me.id);
  const isMyTurn = () => G && G.phase === 'aim' && G.cur === me.id && myPlayer() && myPlayer().alive;

  function startGame(m) {
    const counts = { A: 0, B: 0 };
    m.players.forEach(p => counts[p.team]++);
    G = {
      mask: GB.genTerrain(m.seed, counts).mask,
      players: m.players.map(p => ({ ...p, dx: p.x, dy: p.y, shotSel: 0, kick: 0, fade: 1 })),
      wind: m.wind, cur: null, phase: 'wait', anim: null, parts: [], floaters: [], rings: [], shake: 0,
      endsAt: 0, charge: null, power: 0, shot: 0, lastAim: 0, lastMove: 0, lastTick: -1,
      clouds: Array.from({ length: 7 }, (_, i) => ({ x: i * 260 + Math.random() * 100, y: 40 + Math.random() * 200, s: 0.7 + Math.random() * 0.9, v: 4 + Math.random() * 8 })),
      t: 0, over: false,
    };
    timg = tctx.createImageData(W, H); tctx.clearRect(0, 0, W, H);
    paintColumns(0, W - 1); makeBackground(); makeWall(G.mask);
    $('game-chat-log').replaceChildren();
    $('result').hidden = true;
    $('hud-bottom').classList.add('off');
    show('game'); updateHud(); banner('READY');
    $('touch').hidden = !window.matchMedia('(pointer: coarse)').matches;
  }

  function onTurn(m) {
    if (!G) return;
    finishAnim();
    const p = P(m.id);
    G.cur = m.id; G.wind = m.wind; G.phase = 'aim'; G.endsAt = performance.now() + m.limit * 1000; G.lastTick = -1;
    for (const [id, d] of Object.entries(m.delays)) { const q = P(id); if (q) q.delay = d; }
    if (p) { p.stamina = m.stamina; p.ss = m.ss; }
    G.shot = 0; G.charge = null; G.power = 0;
    if (m.id === me.id) { banner('YOUR TURN'); sfx.turn(); }
    updateHud();
  }

  function onItem(m) {
    const p = G && P(m.id); if (!p) return;
    const healed = m.hp - p.hp;
    p.hp = m.hp; p.items = m.items; p.delay = m.delay; p.dualArmed = m.dualArmed;
    if (m.name === 'heal') { floater(p.x, p.y - 50, '+' + healed, '#4cd68a'); for (let i = 0; i < 14; i++) spark(p.x, p.y - 12, '#4cd68a'); }
    else floater(p.x, p.y - 50, 'DUAL', '#ffd23f');
    updateHud();
  }

  function onOver(m) {
    if (!G) return;
    finishAnim(); G.over = true; G.phase = 'wait';
    const mine = myPlayer();
    const title = m.winnerTeam === null ? 'DRAW' : mine && mine.team === m.winnerTeam ? 'VICTORY!' : 'DEFEAT';
    setTimeout(() => {
      $('result-title').textContent = title;
      $('result-title').style.color = title === 'VICTORY!' ? '#ffd23f' : title === 'DRAW' ? '#94a3d0' : '#ff5d6c';
      $('result-sub').textContent = m.winnerTeam ? 'ทีม ' + m.winnerTeam + ' ชนะ' : 'ไม่มีผู้ชนะ';
      $('result').hidden = false;
    }, 700);
    updateHud();
  }

  // ---- shot replay
  function startShot(m) {
    finishAnim();
    const sh = P(m.shooter);
    if (sh) { sh.angle = m.angle; sh.facing = m.facing; sh.kick = 1; }
    G.phase = 'anim'; G.charge = null; G.power = 0;
    G.anim = { m, t0: performance.now(), c: 0, hi: 0, splash: new Set(), split: new Set() };
    sfx.shoot();
    $('hud-bottom').classList.add('off');
  }

  function applyCrater(c) {
    GB.carve(G.mask, c.x, c.y, c.r);
    paintColumns(c.x - c.r - 1, c.x + c.r + 1);
    boom(c.x, c.y, c.r);
  }
  function applyHit(hit) {
    const p = P(hit.id); if (!p) return;
    p.hp = hit.hp;
    floater(p.x, p.y - 46, '-' + hit.dmg, '#ff5d6c');
    sfx.hit();
    if (hit.dead) { p.alive = false; burst(p.x, p.y - 10, 40); floater(p.x, p.y - 70, 'K.O.', '#ffd23f'); }
    updateHud();
  }
  function settleAll() {
    const a = G.anim; if (!a) return;
    const m = a.m;
    for (const s of m.settle) {
      const p = P(s.id); if (!p) continue;
      p.x = s.x; p.y = s.y; p.hp = s.hp;
      if (!s.alive && p.alive) { p.alive = false; splashFx(p.x); floater(p.x, p.y - 40, 'ตกทะเล!', '#8fd3ff'); }
    }
    for (const [id, d] of Object.entries(m.delays)) { const q = P(id); if (q) q.delay = d; }
    for (const [id, v] of Object.entries(m.ss)) { const q = P(id); if (q) q.ss = v; }
    G.wind = m.wind; G.anim = null; G.phase = 'wait';
    updateHud();
  }
  function finishAnim() {
    const a = G && G.anim; if (!a) return;
    while (a.c < a.m.craters.length) applyCrater(a.m.craters[a.c++]);
    while (a.hi < a.m.hits.length) applyHit(a.m.hits[a.hi++]);
    settleAll();
  }
  function stepAnim(now) {
    const a = G.anim; if (!a) return;
    const m = a.m, f = Math.floor((now - a.t0) / (1000 / 60));
    while (a.c < m.craters.length && f > m.craters[a.c].frame) applyCrater(m.craters[a.c++]);
    while (a.hi < m.hits.length && f > m.hits[a.hi].frame) applyHit(m.hits[a.hi++]);
    m.projs.forEach((pr, i) => {
      const k = f - pr.start + 1, n = pr.pts.length / 2;
      if (k < n - 1) return;
      if (pr.split && !a.split.has(i)) { a.split.add(i); for (let j = 0; j < 12; j++) spark(pr.split.x, pr.split.y, '#fff3b0'); }
      if (pr.end && pr.end.water && !a.splash.has(i)) { a.splash.add(i); splashFx(pr.end.x); }
    });
    if (f > m.frames + 24) settleAll();
  }

  // ---- effects
  function spark(x, y, color) { const a = Math.random() * 6.283, v = 60 + Math.random() * 200; G.parts.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 60, life: 0.5 + Math.random() * 0.5, max: 1, size: 2 + Math.random() * 3, color, g: 400 }); }
  function boom(x, y, r) {
    const n = 14 + (r * 0.8 | 0);
    for (let i = 0; i < n; i++) {
      const a = Math.random() * 6.283, v = (0.3 + Math.random()) * r * 5;
      G.parts.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v - r, life: 0.5 + Math.random() * 0.7, max: 1.2, size: 3 + Math.random() * (r / 8 + 2), color: ['#ffd23f', '#ff9a2f', '#ff5a2f', '#6b5a50'][i % 4], g: 300 });
    }
    G.rings.push({ x, y, r, t: 0 });
    G.shake = Math.min(18, G.shake + r / 5);
    sfx.boom(r);
  }
  function burst(x, y, r) { boom(x, y, r); }
  function splashFx(x) {
    for (let i = 0; i < 24; i++) G.parts.push({ x, y: H - 30, vx: (Math.random() - 0.5) * 220, vy: -200 - Math.random() * 260, life: 0.8, max: 0.8, size: 3 + Math.random() * 3, color: '#a8dcff', g: 700 });
    sfx.splash();
  }
  function floater(x, y, text, color) { G.floaters.push({ x, y, text, color, life: 1.6 }); }

  // ---- HUD (DOM)
  function updateHud() {
    if (!G) return;
    for (const t of ['A', 'B']) {
      const box = $('cards-' + t.toLowerCase()); box.replaceChildren();
      for (const p of G.players.filter(q => q.team === t)) {
        const pct = Math.max(0, p.hp / p.maxHp * 100);
        box.append(h('div', { class: 'pcard' + (p.id === G.cur ? ' active' : '') + (p.alive ? '' : ' dead') },
          h('div', { class: 'nm' }, h('span', {}, (p.bot ? '🤖 ' : '') + p.name + (p.id === me.id ? ' (คุณ)' : '')), h('span', {}, MOB[p.mobile] ? MOB[p.mobile].name : '')),
          h('div', { class: 'hp' + (pct < 30 ? ' low' : '') }, h('i', { style: `width:${pct}%` }))));
      }
    }
    const q = $('queue-list'); q.replaceChildren();
    G.players.filter(p => p.alive).sort((a, b) => (a.id === G.cur ? -1 : b.id === G.cur ? 1 : a.delay - b.delay))
      .forEach(p => q.append(h('li', { class: p.team.toLowerCase() + (p.id === G.cur ? ' cur' : '') }, h('span', {}, p.name), h('span', {}, p.id === G.cur ? 'ตานี้' : Math.round(p.delay)))));
    const wv = G.wind.dir * G.wind.str;
    $('wind-val').textContent = (wv > 0 ? '→ ' : wv < 0 ? '← ' : '') + G.wind.str;
    const fill = $('wind-fill');
    fill.style.left = wv >= 0 ? '50%' : (50 + wv / 15 * 50) + '%'; fill.style.width = Math.abs(wv) / 15 * 50 + '%';

    const p = myPlayer(), mob = p && MOB[p.mobile], mine = isMyTurn();
    $('hud-bottom').classList.toggle('off', !mine);
    document.querySelectorAll('.shot').forEach((b, i) => {
      const s = mob && mob.shots[i];
      b.querySelector('.s-name').textContent = s ? s.name : '';
      b.querySelector('.s-dmg').textContent = s ? `ดาเมจ ${dmgText(s)} · ดีเลย์ ${s.delay}` : '';
      b.classList.toggle('sel', G.shot === i);
      if (i === 2) { b.querySelector('.ss-fill').style.width = (p ? p.ss : 0) + '%'; b.classList.toggle('ready', !!p && p.ss >= 100); b.disabled = !p || p.ss < 100; }
    });
    if (p) {
      $('item-dual').querySelector('b').textContent = p.items.dual; $('item-dual').classList.toggle('sel', !!p.dualArmed);
      $('item-heal').querySelector('b').textContent = p.items.heal;
    }
  }
  let bannerT = 0;
  function banner(text) {
    const b = $('banner'); b.textContent = text; b.classList.remove('show'); void b.offsetWidth; b.classList.add('show');
    clearTimeout(bannerT); bannerT = setTimeout(() => b.classList.remove('show'), 1500);
  }

  // ---------------------------------------------------------------- input
  const held = new Set();
  function press(code) {
    if (!G || screen !== 'game') return;
    if (code === 'Space') {
      if (isMyTurn() && !G.charge) { G.charge = { t0: performance.now() }; G.power = 0; }
      return;
    }
    held.add(code);
    if (!isMyTurn()) return;
    if (code === 'Digit1' || code === 'Digit2' || code === 'Digit3') chooseShot(+code.slice(5) - 1);
    if (code === 'KeyQ') send({ t: 'item', name: 'dual' });
    if (code === 'KeyE') send({ t: 'item', name: 'heal' });
  }
  function release(code) {
    held.delete(code);
    if (code === 'Space' && G && G.charge) {
      const power = Math.round(G.power);
      G.charge = null;
      if (isMyTurn() && power >= 3) {
        const p = myPlayer();
        send({ t: 'fire', shot: G.shot, angle: Math.round(p.angle * 10) / 10, power });
        G.phase = 'wait';        // wait for the server's `shot`; blocks double-fire
        $('hud-bottom').classList.add('off');
      }
      G.power = 0;
    }
  }
  function chooseShot(i) {
    const p = myPlayer(); if (!p || (i === 2 && p.ss < 100)) return;
    G.shot = i; updateHud(); send({ t: 'aim', angle: p.angle, shot: i });
  }
  const KEYMAP = { ArrowLeft: 'ArrowLeft', KeyA: 'ArrowLeft', ArrowRight: 'ArrowRight', KeyD: 'ArrowRight', ArrowUp: 'ArrowUp', KeyW: 'ArrowUp', ArrowDown: 'ArrowDown', KeyS: 'ArrowDown', Space: 'Space', Digit1: 'Digit1', Digit2: 'Digit2', Digit3: 'Digit3', KeyQ: 'KeyQ', KeyE: 'KeyE' };

  window.addEventListener('keydown', e => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement && document.activeElement.tagName);
    if (screen === 'game' && e.code === 'Enter' && !typing) { $('game-chat-input').focus(); e.preventDefault(); return; }
    if (typing || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.code === 'Escape' && G && G.charge) { G.charge = null; G.power = 0; return; }
    const k = KEYMAP[e.code];
    if (k) { if (screen === 'game') e.preventDefault(); press(k); }
  });
  window.addEventListener('keyup', e => {
    const k = KEYMAP[e.code];
    if (!k) return;
    if (screen === 'game' && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement && document.activeElement.tagName)) e.preventDefault();
    release(k);
  });
  window.addEventListener('blur', () => { held.clear(); if (G) { G.charge = null; G.power = 0; } });

  document.querySelectorAll('#touch button').forEach(b => {
    const code = b.dataset.key === ' ' ? 'Space' : b.dataset.key;
    b.addEventListener('pointerdown', e => { e.preventDefault(); b.setPointerCapture(e.pointerId); press(code); });
    const up = () => release(code);
    b.addEventListener('pointerup', up); b.addEventListener('pointercancel', up);
  });

  // ------------------------------------------------------------- main loop
  const cv = $('cv'), ctx = cv.getContext('2d');
  let last = performance.now();

  function frame(now) {
    requestAnimationFrame(frame);
    const dt = Math.min(0.05, (now - last) / 1000); last = now;
    if (!G || screen !== 'game') return;
    G.t += dt;
    update(dt, now);
    draw(now);
  }

  function update(dt, now) {
    const p = myPlayer();
    if (isMyTurn() && p) {
      if (G.charge) G.power = Math.min(100, (now - G.charge.t0) / 15);
      if ((held.has('ArrowLeft') || held.has('ArrowRight')) && now - G.lastMove > 30) {
        G.lastMove = now; send({ t: 'move', dir: held.has('ArrowLeft') ? -1 : 1 });
      }
      const da = (held.has('ArrowUp') ? 1 : 0) - (held.has('ArrowDown') ? 1 : 0);
      if (da) {
        p.angle = Math.max(0, Math.min(90, p.angle + da * 45 * dt));
        if (now - G.lastAim > 100) { G.lastAim = now; send({ t: 'aim', angle: Math.round(p.angle * 10) / 10, shot: G.shot }); }
      }
    }
    // tween drawn positions toward authoritative ones
    const k = 1 - Math.exp(-dt * 14);
    for (const q of G.players) {
      q.dx += (q.x - q.dx) * k; q.dy += (q.y - q.dy) * (1 - Math.exp(-dt * 10));
      q.kick = Math.max(0, q.kick - dt * 5);
      if (!q.alive) q.fade = Math.max(0, q.fade - dt * 1.5);
    }
    if (G.anim) stepAnim(now);
    for (const c of G.clouds) { c.x += c.v * dt; if (c.x > W + 150) c.x = -200; }
    for (const q of G.parts) { q.vy += q.g * dt; q.x += q.vx * dt; q.y += q.vy * dt; q.life -= dt; }
    G.parts = G.parts.filter(q => q.life > 0);
    for (const f of G.floaters) { f.y -= 30 * dt; f.life -= dt; }
    G.floaters = G.floaters.filter(f => f.life > 0);
    for (const r of G.rings) r.t += dt;
    G.rings = G.rings.filter(r => r.t < 0.45);
    G.shake *= Math.exp(-dt * 7);

    // HUD numbers
    if (p) {
      $('angle-val').textContent = Math.round(p.angle);
      $('power-val').textContent = Math.round(G.power);
      $('stam-val').textContent = Math.max(0, p.stamina | 0);
    }
    $('gauge-fill').style.width = G.power + '%';
    const left = G.phase === 'aim' ? Math.max(0, Math.ceil((G.endsAt - now) / 1000)) : null;
    $('timer').textContent = left === null ? '' : left;
    $('timer').classList.toggle('warn', left !== null && left <= 5);
    if (left !== null && left <= 5 && left !== G.lastTick && G.cur === me.id) { G.lastTick = left; sfx.tick(); }
  }

  function draw(now) {
    const c = ctx;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, W, H);
    const sx = (Math.random() - 0.5) * G.shake, sy = (Math.random() - 0.5) * G.shake;
    c.translate(sx, sy);
    c.drawImage(bg, 0, 0);

    for (const cl of G.clouds) {   // clouds
      c.fillStyle = '#ffffffcc';
      for (const [dx, dy, r] of [[0, 0, 26], [28, -10, 32], [58, 0, 26], [28, 8, 28]]) { c.beginPath(); c.arc(cl.x + dx * cl.s, cl.y + dy * cl.s, r * cl.s, 0, 6.283); c.fill(); }
    }
    c.drawImage(wall, 0, 0);
    // sea over the wall so a hole dug to the bottom of the map shows the water that kills
    const wy = H - 34;
    const sea = c.createLinearGradient(0, wy, 0, H); sea.addColorStop(0, '#3aa0e8'); sea.addColorStop(1, '#0b3c8c');
    c.fillStyle = sea; c.beginPath(); c.moveTo(0, H);
    for (let x = 0; x <= W; x += 16) c.lineTo(x, wy + Math.sin(x * 0.03 + G.t * 2) * 4);
    c.lineTo(W, H); c.fill();

    c.drawImage(tcv, 0, 0);

    // tanks
    for (const p of G.players) {
      if (p.fade <= 0.01) continue;
      c.globalAlpha = p.fade;
      const mob = MOB[p.mobile] || { color: '#999' };
      const tilt = tiltAt({ x: p.dx, y: p.dy });
      drawTank(c, p.dx, p.dy, { color: mob.color, facing: p.facing, angle: p.angle, tilt, kick: p.kick });
      if (p.alive) {
        const top = p.dy - 40;
        c.fillStyle = '#000a'; c.fillRect(p.dx - 21, top, 42, 6);
        c.fillStyle = p.hp / p.maxHp < 0.3 ? '#ff5d6c' : '#4cd68a'; c.fillRect(p.dx - 20, top + 1, 40 * Math.max(0, p.hp / p.maxHp), 4);
        c.strokeStyle = teamColor(p.team); c.lineWidth = 1.5; c.strokeRect(p.dx - 21, top, 42, 6);
        c.font = '600 12px Sarabun, sans-serif'; c.textAlign = 'center'; c.lineWidth = 3; c.strokeStyle = '#000a'; c.fillStyle = '#fff';
        c.strokeText(p.name, p.dx, top - 5); c.fillText(p.name, p.dx, top - 5);
        if (p.id === G.cur && G.phase !== 'anim') {   // bouncing marker + aim guide
          const by = top - 24 + Math.sin(G.t * 6) * 3;
          c.fillStyle = '#ffd23f'; c.beginPath(); c.moveTo(p.dx - 7, by); c.lineTo(p.dx + 7, by); c.lineTo(p.dx, by + 10); c.closePath(); c.fill();
          const a = p.angle * Math.PI / 180;
          c.setLineDash([3, 6]); c.strokeStyle = '#ffffffaa'; c.lineWidth = 2; c.beginPath();
          c.moveTo(p.dx + p.facing * Math.cos(a) * 28, p.dy - 14 - Math.sin(a) * 28);
          c.lineTo(p.dx + p.facing * Math.cos(a) * 88, p.dy - 14 - Math.sin(a) * 88); c.stroke(); c.setLineDash([]);
        }
        if (p.id === me.id && G.charge) {   // power ring while charging
          c.lineWidth = 6; c.lineCap = 'round';
          c.strokeStyle = '#0008'; c.beginPath(); c.arc(p.dx, p.dy - 14, 38, 0, 6.283); c.stroke();
          const g = G.power; c.strokeStyle = g < 60 ? '#4cd68a' : g < 85 ? '#ffd23f' : '#ff5d6c';
          c.beginPath(); c.arc(p.dx, p.dy - 14, 38, -Math.PI / 2, -Math.PI / 2 + g / 100 * 6.283); c.stroke(); c.lineCap = 'butt';
        }
      }
      c.globalAlpha = 1;
    }

    // projectiles
    if (G.anim) {
      const a = G.anim, m = a.m, f = Math.floor((now - a.t0) / (1000 / 60));
      const mob = MOB[(P(m.shooter) || {}).mobile] || { color: '#ffd23f' };
      for (const pr of m.projs) {
        const k = f - pr.start + 1, n = pr.pts.length / 2;
        if (k < 0 || k >= n - 1) continue;
        c.lineCap = 'round';
        for (let j = Math.max(1, k - 14); j <= k; j++) {
          c.globalAlpha = (j - (k - 14)) / 16; c.strokeStyle = '#fff'; c.lineWidth = 1 + (j - (k - 14)) / 5;
          c.beginPath(); c.moveTo(pr.pts[2 * j - 2], pr.pts[2 * j - 1]); c.lineTo(pr.pts[2 * j], pr.pts[2 * j + 1]); c.stroke();
        }
        c.globalAlpha = 1;
        const x = pr.pts[2 * k], y = pr.pts[2 * k + 1];
        const gr = c.createRadialGradient(x, y, 1, x, y, 13); gr.addColorStop(0, '#fff'); gr.addColorStop(0.4, mob.color); gr.addColorStop(1, mob.color + '00');
        c.fillStyle = gr; c.beginPath(); c.arc(x, y, 13, 0, 6.283); c.fill();
        c.lineCap = 'butt';
      }
    }
    // explosions
    for (const r of G.rings) {
      const t = r.t / 0.45;
      c.globalAlpha = 1 - t; c.fillStyle = '#fff4b8'; c.beginPath(); c.arc(r.x, r.y, r.r * (0.5 + t * 0.9), 0, 6.283); c.fill();
      c.strokeStyle = '#ff9a2f'; c.lineWidth = 4; c.beginPath(); c.arc(r.x, r.y, r.r * (0.8 + t * 1.1), 0, 6.283); c.stroke();
    }
    c.globalAlpha = 1;
    for (const q of G.parts) { c.globalAlpha = Math.max(0, Math.min(1, q.life / q.max)); c.fillStyle = q.color; c.beginPath(); c.arc(q.x, q.y, q.size, 0, 6.283); c.fill(); }
    c.globalAlpha = 1;
    c.font = '900 26px Impact, sans-serif'; c.textAlign = 'center'; c.lineWidth = 5;
    for (const f of G.floaters) { c.globalAlpha = Math.min(1, f.life); c.strokeStyle = '#000c'; c.strokeText(f.text, f.x, f.y); c.fillStyle = f.color; c.fillText(f.text, f.x, f.y); }
    c.globalAlpha = 1;
  }

  // ------------------------------------------------------------ wire the UI
  const nameInput = $('name');
  nameInput.value = store.get('gb-name') || '';
  function enter() {
    const name = nameInput.value.trim();
    if (!name) { nameInput.focus(); return toast('กรุณาใส่ชื่อผู้เล่น', true); }
    store.set('gb-name', name); send({ t: 'hello', name });
  }
  $('btn-enter').addEventListener('click', enter);
  nameInput.addEventListener('keydown', e => { if (e.key === 'Enter') enter(); });
  $('btn-refresh').addEventListener('click', () => send({ t: 'listRooms' }));
  $('btn-practice').addEventListener('click', () => send({ t: 'createRoom', name: me.name + ' vs Bot', max: 2, practice: true }));
  $('btn-create').addEventListener('click', () => send({ t: 'createRoom', name: $('room-name').value, max: +$('room-max').value }));
  $('btn-leave').addEventListener('click', () => send({ t: 'leaveRoom' }));
  $('btn-add-bot').addEventListener('click', () => send({ t: 'addBot' }));
  $('btn-start').addEventListener('click', () => send({ t: 'start' }));
  $('btn-back').addEventListener('click', () => { G = null; show('room'); renderRoom(); });
  $('room-chat-form').addEventListener('submit', e => {
    e.preventDefault(); const i = $('room-chat-input'); if (i.value.trim()) send({ t: 'chat', text: i.value }); i.value = '';
  });
  $('game-chat-input').addEventListener('keydown', e => {
    if (e.key === 'Enter') { const i = e.target; if (i.value.trim()) send({ t: 'chat', text: i.value }); i.value = ''; i.blur(); }
    if (e.key === 'Escape') e.target.blur();
  });
  document.querySelectorAll('.shot').forEach((b, i) => b.addEventListener('click', () => { b.blur(); if (isMyTurn()) chooseShot(i); }));
  $('item-dual').addEventListener('click', e => { e.currentTarget.blur(); if (isMyTurn()) send({ t: 'item', name: 'dual' }); });
  $('item-heal').addEventListener('click', e => { e.currentTarget.blur(); if (isMyTurn()) send({ t: 'item', name: 'heal' }); });
  const muteBtn = $('btn-mute');
  muteBtn.textContent = sfx.muted ? '🔇' : '🔊';
  muteBtn.addEventListener('click', () => { muteBtn.textContent = sfx.toggle() ? '🔇' : '🔊'; });

  // test/debug hook (read-only view of state)
  window.__gb = { get state() { return G; }, get room() { return room; }, me };

  connect();
  requestAnimationFrame(frame);
})();
