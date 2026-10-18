/*
 * GunBound-style game core — shared by the server (authoritative) and tests.
 * The browser only loads the terrain helpers from here (genTerrain / carve) so
 * that it can rebuild the same map from a seed; every shot is simulated on the
 * server and replayed on clients from the trajectory it sends.
 *
 * Coordinates: x right, y DOWN, world is W x H pixels. A tank's (x, y) is the
 * centre of its feet, i.e. the air row just above the ground.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.GB = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const W = 1600, H = 720;
  const FPS = 60, DT = 1 / FPS;
  const G = 720;            // px/s^2
  const VMAX = 1050;        // px/s at power 100
  const WIND_K = 3.6;       // px/s^2 per wind point
  const TANK_R = 17;        // hit radius
  const TANK_CY = 10;       // hit-circle centre is this far above (x, y)
  const CLIMB = 3;          // max px a tank climbs per px walked
  const FOOT = 5;           // tank footprint half-width
  const TURN_SECONDS = 25;
  const MAX_FRAMES = FPS * 14;
  const SS_PER_TURN = 34;
  const SKIP_PENALTY = 120;

  // ---------------------------------------------------------------- terrain
  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Only + - * / and floor are used below, so the result is identical in every
  // JS engine (no sin/cos/pow). That lets clients rebuild the map from a seed.
  function makeNoise(rng, period) {
    const n = Math.ceil(W / period) + 2, v = [];
    for (let i = 0; i < n; i++) v.push(rng());
    return function (x) {
      const xf = x / period, xi = Math.floor(xf), f = xf - xi;
      const s = f * f * (3 - 2 * f);
      return v[xi] + (v[xi + 1] - v[xi]) * s;
    };
  }

  function solid(mask, x, y) {
    if (x < 0 || x >= W || y < 0 || y >= H) return false;
    return mask[y * W + x] === 1;
  }

  function carve(mask, cx, cy, r) {
    cx = Math.round(cx); cy = Math.round(cy); r = Math.round(r);
    const rr = r * r;
    const y0 = Math.max(0, cy - r), y1 = Math.min(H - 1, cy + r);
    const x0 = Math.max(0, cx - r), x1 = Math.min(W - 1, cx + r);
    for (let y = y0; y <= y1; y++) {
      const dy = y - cy;
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx;
        if (dx * dx + dy * dy <= rr) mask[y * W + x] = 0;
      }
    }
  }

  /**
   * counts = { A: n, B: m } players per team. Returns the solid mask and spawn
   * positions: spawns.A / spawns.B = [{x, y}], team A on the left, B on the right.
   */
  function genTerrain(seed, counts) {
    counts = counts || { A: 2, B: 2 };
    const rng = mulberry32(seed);
    const n1 = makeNoise(rng, 380), n2 = makeNoise(rng, 170), n3 = makeNoise(rng, 70);
    const hillX = W / 2 + (rng() - 0.5) * 260, hillW = 300 + rng() * 160, hillA = 70 + rng() * 120;
    const h = new Array(W);
    for (let x = 0; x < W; x++) {
      const n = n1(x) * 0.6 + n2(x) * 0.28 + n3(x) * 0.12;
      const u = (x - hillX) / hillW;
      const hill = Math.max(0, 1 - u * u) * hillA;
      h[x] = H * 0.64 + (n - 0.5) * 240 - hill;
    }
    // two smoothing passes keep slopes climbable
    for (let pass = 0; pass < 2; pass++) {
      const c = h.slice();
      for (let x = 0; x < W; x++) {
        let s = 0, k = 0;
        for (let d = -4; d <= 4; d++) { const xx = x + d; if (xx >= 0 && xx < W) { s += c[xx]; k++; } }
        h[x] = s / k;
      }
    }
    for (let x = 0; x < W; x++) h[x] = Math.round(Math.min(H * 0.86, Math.max(H * 0.3, h[x])));

    // Spawn pads are flat shelves. Pad levels are chosen so neighbours are reachable, then a
    // slope limiter reshapes everything between them so every tank can walk the whole map.
    const spawns = { A: [], B: [] };
    const zones = { A: [90, 640], B: [960, 1510] };
    const PAD = 22, MAX_SLOPE = 1;                    // px of height per px of width (45 degrees)
    const pads = [];
    for (const t of ['A', 'B']) {
      const cnt = counts[t] || 0, lo = zones[t][0], hi = zones[t][1];
      for (let i = 0; i < cnt; i++) {
        const sx = Math.round(lo + (i + 0.5) * (hi - lo) / cnt + (rng() - 0.5) * 30);
        pads.push({ t, x: sx, level: h[sx] });
      }
    }
    pads.sort((a, b) => a.x - b.x);
    for (let i = 1; i < pads.length; i++) {
      const lim = MAX_SLOPE * 0.85 * (pads[i].x - pads[i - 1].x - 2 * PAD);
      pads[i].level = Math.round(Math.min(pads[i - 1].level + lim, Math.max(pads[i - 1].level - lim, pads[i].level)));
    }
    const fixed = new Uint8Array(W);
    for (const pd of pads) for (let d = -PAD; d <= PAD; d++) { h[pd.x + d] = pd.level; fixed[pd.x + d] = 1; }
    for (let it = 0; it < 4; it++) {
      for (let x = 1; x < W; x++) if (!fixed[x]) h[x] = Math.min(h[x - 1] + MAX_SLOPE, Math.max(h[x - 1] - MAX_SLOPE, h[x]));
      for (let x = W - 2; x >= 0; x--) if (!fixed[x]) h[x] = Math.min(h[x + 1] + MAX_SLOPE, Math.max(h[x + 1] - MAX_SLOPE, h[x]));
    }
    for (let x = 0; x < W; x++) h[x] = Math.round(h[x]);
    for (const pd of pads) spawns[pd.t].push({ x: pd.x, y: pd.level - 1 });
    for (const t of ['A', 'B']) {
      // shuffle which pad a given team slot gets so teammates don't always sit in order
      for (let i = spawns[t].length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1)); [spawns[t][i], spawns[t][j]] = [spawns[t][j], spawns[t][i]];
      }
    }

    const mask = new Uint8Array(W * H);
    for (let x = 0; x < W; x++) for (let y = h[x]; y < H; y++) mask[y * W + x] = 1;

    // caves well below the surface
    const caves = 2 + Math.floor(rng() * 3);
    for (let i = 0; i < caves; i++) {
      const cx = 200 + Math.floor(rng() * (W - 400));
      const cy = h[cx] + 80 + Math.floor(rng() * 70);
      const rx = 40 + rng() * 55, ry = 16 + rng() * 18;
      if (cy + ry > H - 40) continue;
      for (let y = Math.floor(cy - ry); y <= cy + ry; y++) {
        for (let x = Math.floor(cx - rx); x <= cx + rx; x++) {
          const dx = (x - cx) / rx, dy = (y - cy) / ry;
          if (x >= 0 && x < W && y >= 0 && y < H && dx * dx + dy * dy <= 1) mask[y * W + x] = 0;
        }
      }
    }

    // floating islands, only where there is clear sky below them
    const isl = 2 + Math.floor(rng() * 2);
    for (let i = 0; i < isl; i++) {
      const cx = 260 + Math.floor(rng() * (W - 520));
      const cy = 140 + Math.floor(rng() * 120);
      const rx = 50 + rng() * 60, ry = 12 + rng() * 10;
      let top = H;
      for (let x = Math.max(0, Math.floor(cx - rx)); x <= Math.min(W - 1, cx + rx); x++) top = Math.min(top, h[x]);
      if (top - (cy + ry * 2) < 90) continue;
      for (let y = Math.floor(cy - ry); y <= cy + ry * 2; y++) {
        for (let x = Math.floor(cx - rx); x <= cx + rx; x++) {
          const dx = (x - cx) / rx, dy = (y - cy) / (y < cy ? ry : ry * 2);
          if (x >= 0 && x < W && y >= 0 && y < H && dx * dx + dy * dy <= 1) mask[y * W + x] = 1;
        }
      }
    }
    return { mask, spawns };
  }

  /** Row a tank would stand on at column x if it started at row y0, or -1 when y0 is inside rock. */
  function footY(mask, x, y0) {
    let best = H;
    for (const c of [x - FOOT, x, x + FOOT]) {
      const cx = Math.min(W - 1, Math.max(0, c));
      if (solid(mask, cx, y0)) return -1;
      let yy = Math.max(0, y0);
      while (yy < H && !solid(mask, cx, yy)) yy++;
      if (yy < best) best = yy;
    }
    return best - 1;
  }

  // ---------------------------------------------------------------- mobiles
  // Original, hand-tuned values (not the official game's). `shots` = [Shot 1, Shot 2, SS].
  // Shot fields: dmg, r (blast/crater radius), delay, speedMul, gravMul, windMul,
  // proj [{da: angle offset deg, df: start-frame offset, pm: power mul}],
  // boom (post-apex pull-back accel), split {count, spread[], dmg, r} at the apex.
  const one = [{ da: 0, df: 0, pm: 1 }];
  const MOBILES = {
    armor: {
      name: 'Armor', color: '#d9a441', hp: 1100, def: 15, move: 140,
      desc: 'ถึกและกระสุนหนัก หลุมใหญ่ ดีเลย์สูง',
      shots: [
        { name: 'Heavy Shell', dmg: 260, r: 38, delay: 110, proj: one },
        { name: 'Fast Shell', dmg: 200, r: 30, delay: 85, speedMul: 1.15, gravMul: 1.2, windMul: 0.6, proj: one },
        { name: 'Armageddon', dmg: 430, r: 72, delay: 175, proj: one },
      ],
    },
    mage: {
      name: 'Mage', color: '#9b6bff', hp: 850, def: 5, move: 170,
      desc: 'กระสุนแตกกลางอากาศเป็นหลายลูก',
      shots: [
        { name: 'Magic Bolt', dmg: 220, r: 34, delay: 90, proj: one },
        { name: 'Split Orb', dmg: 140, r: 26, delay: 125, proj: one, split: { count: 3, spread: [-90, 0, 90], dmg: 150, r: 28 } },
        { name: 'Meteor Rain', dmg: 140, r: 26, delay: 180, proj: one, split: { count: 5, spread: [-200, -100, 0, 100, 200], dmg: 200, r: 40 } },
      ],
    },
    trico: {
      name: 'Trico', color: '#4cc9a0', hp: 950, def: 10, move: 150,
      desc: 'ยิงหลายนัดพร้อมกันเป็นแพ',
      shots: [
        { name: 'Twin Shot', dmg: 150, r: 28, delay: 100, proj: [{ da: -2, df: 0, pm: 1 }, { da: 2, df: 0, pm: 1 }] },
        { name: 'Triple Shot', dmg: 125, r: 26, delay: 125, proj: [{ da: -6, df: 0, pm: 1 }, { da: 0, df: 0, pm: 1 }, { da: 6, df: 0, pm: 1 }] },
        { name: 'Penta Burst', dmg: 165, r: 32, delay: 175, proj: [-10, -5, 0, 5, 10].map(da => ({ da, df: 0, pm: 1 })) },
      ],
    },
    bigfoot: {
      name: 'Bigfoot', color: '#e0735a', hp: 1250, def: 20, move: 105,
      desc: 'เลือดเยอะที่สุด เดินช้า หลุมใหญ่มาก',
      shots: [
        { name: 'Stomp Shell', dmg: 280, r: 44, delay: 130, proj: one },
        { name: 'High Lob', dmg: 240, r: 40, delay: 105, windMul: 0.8, proj: one },
        { name: 'Earthquake', dmg: 390, r: 84, delay: 195, proj: one },
      ],
    },
    boomer: {
      name: 'Boomer', color: '#5aa9e6', hp: 800, def: 0, move: 185,
      desc: 'กระสุนโค้งถอยกลับหลังจุดสูงสุด เล็งยากแต่แรง',
      shots: [
        { name: 'Boomerang', dmg: 250, r: 30, delay: 95, boom: 300, proj: one },
        { name: 'Twin Boomerang', dmg: 180, r: 26, delay: 125, boom: 300, proj: [{ da: 0, df: 0, pm: 1 }, { da: 0, df: 14, pm: 0.92 }] },
        { name: 'Cyclone', dmg: 380, r: 52, delay: 180, boom: 300, proj: one },
      ],
    },
    raon: {
      name: 'Raon', color: '#f06fa5', hp: 900, def: 8, move: 160,
      desc: 'จรวดวิถีเรียบ ไวต่อลม ยิงรัวได้',
      shots: [
        { name: 'Rocket', dmg: 230, r: 32, delay: 95, speedMul: 0.9, gravMul: 0.55, windMul: 1.4, proj: one },
        { name: 'Rocket Pair', dmg: 170, r: 28, delay: 120, speedMul: 0.9, gravMul: 0.55, windMul: 1.4, proj: [{ da: 0, df: 0, pm: 1 }, { da: 0, df: 10, pm: 1 }] },
        { name: 'Barrage', dmg: 190, r: 34, delay: 175, speedMul: 0.9, gravMul: 0.55, windMul: 1.4, proj: [-2, -1, 1, 2].map((da, i) => ({ da, df: i * 8, pm: 1 })) },
      ],
    },
  };
  const MOBILE_IDS = Object.keys(MOBILES);

  const ITEMS = {
    heal: { name: 'Heal', heal: 300, delay: 40 },
    dual: { name: 'Dual', delay: 60 },
  };

  // ------------------------------------------------------------------ state
  function rollWind(rng) {
    return { dir: rng() < 0.5 ? -1 : 1, str: Math.floor(rng() * 16) };
  }

  /** members: [{id, name, team: 'A'|'B', mobile, bot}] */
  function createState(members, seed, rng) {
    rng = rng || Math.random;
    const counts = { A: 0, B: 0 };
    members.forEach(m => counts[m.team]++);
    const terr = genTerrain(seed, counts);
    const used = { A: 0, B: 0 };
    const byTeam = { A: [], B: [] };
    members.forEach(m => byTeam[m.team].push(m));
    // interleave teams so turns alternate A1 B1 A2 B2 ...
    const ordered = [];
    for (let i = 0; i < Math.max(byTeam.A.length, byTeam.B.length); i++) {
      if (byTeam.A[i]) ordered.push(byTeam.A[i]);
      if (byTeam.B[i]) ordered.push(byTeam.B[i]);
    }
    const players = ordered.map((m, i) => {
      const mob = MOBILES[m.mobile] || MOBILES.armor;
      const sp = terr.spawns[m.team][used[m.team]++];
      return {
        id: m.id, name: m.name, team: m.team, mobile: MOBILES[m.mobile] ? m.mobile : 'armor', bot: !!m.bot,
        x: sp.x, y: sp.y, facing: m.team === 'A' ? 1 : -1, angle: 45,
        hp: mob.hp, maxHp: mob.hp, alive: true,
        delay: i * 8, ss: 0, stamina: 0,
        items: { heal: 1, dual: 1 }, dualArmed: false,
      };
    });
    return {
      seed, mask: terr.mask, craters: [], wind: rollWind(rng), players,
      current: null, turnNo: 0, over: false, winnerTeam: null,
    };
  }

  const playerById = (state, id) => state.players.find(p => p.id === id);

  function publicPlayer(p) {
    return {
      id: p.id, name: p.name, team: p.team, mobile: p.mobile, bot: p.bot, x: p.x, y: p.y,
      facing: p.facing, angle: p.angle, hp: p.hp, maxHp: p.maxHp, alive: p.alive,
      delay: p.delay, ss: p.ss, stamina: p.stamina, items: p.items,
    };
  }

  function winner(state) {
    const teams = new Set(state.players.filter(p => p.alive).map(p => p.team));
    if (teams.size > 1) return { over: false, team: null };
    return { over: true, team: teams.size === 1 ? [...teams][0] : null };
  }

  function nextTurn(state) {
    const alive = state.players.filter(p => p.alive);
    if (!alive.length) return null;
    let best = alive[0];
    for (const p of alive) if (p.delay < best.delay) best = p;
    const m = best.delay;
    for (const p of alive) p.delay -= m;
    best.ss = Math.min(100, best.ss + SS_PER_TURN);
    best.stamina = MOBILES[best.mobile].move;
    best.dualArmed = false;
    state.current = best.id;
    state.turnNo++;
    return best;
  }

  function skipTurn(state, p, rng) {
    p.delay += SKIP_PENALTY;
    state.wind = rollWind(rng || Math.random);
  }

  // ----------------------------------------------------------------- moving
  /** Walk up to `steps` px. Returns true if x/y/facing changed. */
  function move(state, p, dir, steps) {
    dir = dir < 0 ? -1 : 1;
    let changed = p.facing !== dir;
    p.facing = dir;
    for (let i = 0; i < (steps || 1); i++) {
      if (p.stamina <= 0) break;
      const nx = p.x + dir;
      if (nx < 12 || nx > W - 12) break;
      const ny = footY(state.mask, nx, p.y - 20);
      if (ny < 0 || ny >= H - 6) break;               // wall taller than a tank, or would walk into the sea
      if (p.y - ny > CLIMB) break;                    // rises too steeply for one step
      if (ny - p.y > 14) break;                       // don't allow stepping off tall cliffs by walking
      p.x = nx; p.y = ny; p.stamina -= 1; changed = true;
    }
    return changed;
  }

  // ------------------------------------------------------------------ items
  function useItem(state, p, name) {
    const it = ITEMS[name];
    if (!it || !p.items[name] || p.items[name] < 1) return false;
    if (name === 'heal') {
      if (p.hp >= p.maxHp) return false;
      p.hp = Math.min(p.maxHp, p.hp + it.heal);
      p.items.heal--; p.delay += it.delay;
      return true;
    }
    if (name === 'dual') {
      if (p.dualArmed) return false;
      p.dualArmed = true; p.items.dual--;
      return true;
    }
    return false;
  }

  // ----------------------------------------------------------------- firing
  function tankAt(state, x, y, shooter, pr) {
    for (const q of state.players) {
      if (!q.alive) continue;
      if (q === shooter && pr.age < 20) continue;     // don't clip our own barrel
      const dx = x - q.x, dy = y - (q.y - TANK_CY);
      if (dx * dx + dy * dy <= TANK_R * TANK_R) return q;
    }
    return null;
  }

  function makeProj(p, shot, sp, angleDeg, power, start) {
    const a = (angleDeg + sp.da) * Math.PI / 180;
    const speed = VMAX * (power * sp.pm / 100) * (shot.speedMul || 1);
    const f = p.facing;
    const x = p.x + f * Math.cos(a) * 22, y = p.y - 14 - Math.sin(a) * 22;
    return {
      x, y, vx: f * Math.cos(a) * speed, vy: -Math.sin(a) * speed,
      start: start + (sp.df || 0), age: 0, dir: f, apex: false, done: false,
      gm: shot.gravMul || 1, wm: shot.windMul === undefined ? 1 : shot.windMul,
      boom: shot.boom || 0, split: shot.split || null, dmg: shot.dmg, r: shot.r,
      pts: [Math.round(x * 10) / 10, Math.round(y * 10) / 10], end: null, child: false,
    };
  }

  function explode(state, pr, hit, frame, out, dry) {
    if (hit.water) { pr.end = { x: hit.x, y: H, r: 0, water: true }; return; }
    pr.end = { x: hit.x, y: hit.y, r: pr.r, dmg: pr.dmg };
    if (dry) return;
    carve(state.mask, hit.x, hit.y, pr.r);
    const c = { x: Math.round(hit.x), y: Math.round(hit.y), r: pr.r, frame };
    out.craters.push(c);
    state.craters.push([c.x, c.y, c.r]);
    for (const q of state.players) {
      if (!q.alive) continue;
      const d = Math.hypot(hit.x - q.x, hit.y - (q.y - TANK_CY));
      const reach = pr.r + TANK_R;
      if (d >= reach) continue;
      const f = d <= TANK_R ? 1 : 1 - 0.75 * (d - TANK_R) / pr.r;
      const dmg = Math.max(1, Math.round(pr.dmg * f * (1 - MOBILES[q.mobile].def / 100)));
      q.hp = Math.max(0, q.hp - dmg);
      if (q.hp === 0) q.alive = false;
      out.hits.push({ id: q.id, dmg, hp: q.hp, dead: !q.alive, frame });
    }
  }

  /**
   * Steps every projectile frame by frame until all have exploded or left the map.
   * `dry` = trace only (no terrain/HP changes, no splitting) — used by the bot.
   */
  function runFlight(state, shooter, projs, dry) {
    const out = { projs, hits: [], craters: [], frames: 0 };
    const all = projs;
    let frame = 0;
    while (frame < MAX_FRAMES && all.some(pr => !pr.done)) {
      for (const pr of all) {
        if (pr.done || frame < pr.start) continue;
        const ax = state.wind.dir * state.wind.str * WIND_K * pr.wm
          + (pr.boom && pr.apex ? -pr.dir * pr.boom : 0);
        pr.vx += ax * DT;
        pr.vy += G * pr.gm * DT;
        const nx = pr.x + pr.vx * DT, ny = pr.y + pr.vy * DT;
        pr.age++;

        if (!pr.apex && pr.vy > 0) {
          pr.apex = true;
          if (pr.split && !dry && !pr.child && pr.age > 8) {
            const s = pr.split;
            pr.pts.push(r1(pr.x), r1(pr.y));
            pr.done = true; pr.end = null; pr.splitAt = { x: pr.x, y: pr.y, frame };
            for (let i = 0; i < s.count; i++) {
              const c = {
                x: pr.x, y: pr.y, vx: pr.vx + s.spread[i], vy: pr.vy * 0.3 + 40,
                start: frame + 1, age: 0, dir: pr.dir, apex: true, done: false, gm: pr.gm, wm: pr.wm,
                boom: 0, split: null, dmg: s.dmg, r: s.r, child: true, end: null,
                pts: [r1(pr.x), r1(pr.y)],
              };
              all.push(c);
            }
            continue;
          }
        }

        const dx = nx - pr.x, dy = ny - pr.y;
        const n = Math.max(1, Math.ceil(Math.hypot(dx, dy) / 2));
        let hit = null;
        for (let k = 1; k <= n; k++) {
          const px = pr.x + dx * k / n, py = pr.y + dy * k / n;
          if (py >= H) { hit = { x: px, y: H, water: true }; break; }
          if (solid(state.mask, Math.round(px), Math.round(py))) { hit = { x: px, y: py }; break; }
          const t = tankAt(state, px, py, shooter, pr);
          if (t) { hit = { x: px, y: py, id: t.id }; break; }
        }
        if (hit) {
          pr.pts.push(r1(hit.x), r1(hit.y));
          pr.done = true;
          explode(state, pr, hit, frame, out, dry);
          continue;
        }
        pr.x = nx; pr.y = ny;
        pr.pts.push(r1(nx), r1(ny));
        if (nx < -120 || nx > W + 120) { pr.done = true; pr.end = null; }
      }
      frame++;
    }
    for (const pr of all) if (!pr.done) pr.done = true;
    out.frames = frame;
    return out;
  }
  const r1 = v => Math.round(v * 10) / 10;

  /** Re-seat every living tank on the ground; those with no ground left drown. */
  function settle(state) {
    const moved = [];
    for (const q of state.players) {
      if (!q.alive) continue;
      const ny = footY(state.mask, q.x, q.y);
      if (ny < 0) continue;                         // embedded (shouldn't happen) — leave it
      q.y = ny;
      if (q.y >= H - 4) { q.alive = false; q.hp = 0; }
      moved.push({ id: q.id, x: q.x, y: q.y, alive: q.alive, hp: q.hp });
    }
    return moved;
  }

  function validShot(p, shotIdx) {
    if (!(shotIdx === 0 || shotIdx === 1 || shotIdx === 2)) return false;
    return shotIdx !== 2 || p.ss >= 100;
  }

  /** Resolves a shot completely and returns the replay data for clients. */
  function fire(state, p, shotIdx, angle, power, rng) {
    const mob = MOBILES[p.mobile], shot = mob.shots[shotIdx];
    angle = Math.min(90, Math.max(0, +angle));
    power = Math.min(100, Math.max(1, +power));
    p.angle = angle;
    const projs = [];
    const dual = p.dualArmed;
    for (const sp of shot.proj) projs.push(makeProj(p, shot, sp, angle, power, 0));
    if (dual) for (const sp of shot.proj) projs.push(makeProj(p, shot, sp, angle, power, 26 + (sp.df || 0)));
    const out = runFlight(state, p, projs, false);
    const settled = settle(state);

    p.delay += shot.delay + (dual ? ITEMS.dual.delay : 0);
    if (shotIdx === 2) p.ss = 0;
    p.dualArmed = false;
    state.wind = rollWind(rng || Math.random);
    const w = winner(state);
    state.over = w.over; state.winnerTeam = w.team;

    const delays = {}, ssMap = {};
    state.players.forEach(q => { delays[q.id] = q.delay; ssMap[q.id] = q.ss; });
    return {
      shooter: p.id, shotIdx, name: shot.name, angle, power, facing: p.facing, dual,
      projs: out.projs.map(pr => ({
        start: pr.start, pts: pr.pts, end: pr.end, child: !!pr.child, split: pr.splitAt || null,
      })),
      frames: out.frames, hits: out.hits, craters: out.craters, settle: settled,
      wind: state.wind, delays, ss: ssMap, over: state.over, winnerTeam: state.winnerTeam,
    };
  }

  // -------------------------------------------------------------------- bot
  /**
   * Brute-forces angle/power with dry-run traces against the nearest enemy, then
   * adds human-like error. `noise` scales that error (0 = perfect).
   */
  function botPlan(state, p, rng, noise) {
    rng = rng || Math.random;
    noise = noise === undefined ? 1 : noise;
    const foes = state.players.filter(q => q.alive && q.team !== p.team);
    if (!foes.length) return { shotIdx: 0, angle: 45, power: 50, facing: p.facing };
    let tgt = foes[0];
    for (const q of foes) if (Math.abs(q.x - p.x) < Math.abs(tgt.x - p.x)) tgt = q;
    const facing = tgt.x >= p.x ? 1 : -1;
    const mob = MOBILES[p.mobile];
    const saved = p.facing; p.facing = facing;

    const candidates = [0, 1];
    if (p.ss >= 100) candidates.push(2);
    const tx = tgt.x, ty = tgt.y - TANK_CY;
    const evalShot = (si, a, pw) => {
      const shot = mob.shots[si];
      // trace only the middle projectile of a volley; splitters are judged on their parent shell
      const pr = makeProj(p, shot, shot.proj[Math.floor(shot.proj.length / 2)], a, pw, 0);
      if (shot.split) pr.split = null;
      runFlight(state, p, [pr], true);
      const e = pr.end;
      if (!e || e.water) return Infinity;
      let score = Math.hypot(e.x - tx, e.y - ty);
      if (Math.hypot(e.x - p.x, e.y - (p.y - TANK_CY)) < shot.r + TANK_R + 25) score += 600;   // would hurt me
      for (const q of state.players) {
        if (q !== p && q.alive && q.team === p.team && Math.hypot(e.x - q.x, e.y - q.y) < shot.r + TANK_R) score += 400;
      }
      return score - (si === 2 ? 25 : 0);            // mild preference to use SS when it's available
    };
    // coarse grid first, then refine around the few most promising cells
    const coarse = [];
    for (const si of candidates) {
      for (let a = 5; a <= 88; a += 5) for (let pw = 12; pw <= 100; pw += 8) coarse.push({ si, a, pw, score: evalShot(si, a, pw) });
    }
    coarse.sort((x, y) => x.score - y.score);
    let best = null;
    for (const c of coarse.slice(0, 4)) {
      for (let a = Math.max(2, c.a - 5); a <= Math.min(89, c.a + 5); a++) {
        for (let pw = Math.max(5, c.pw - 8); pw <= Math.min(100, c.pw + 8); pw += 2) {
          const score = evalShot(c.si, a, pw);
          if (!best || score < best.score) best = { score, shotIdx: c.si, angle: a, power: pw };
        }
      }
    }
    p.facing = saved;
    if (!best || best.score === Infinity) return { shotIdx: 0, angle: 45, power: 60, facing };
    const g = () => (rng() + rng() + rng() - 1.5) / 1.5;   // roughly -1..1, bell-shaped
    return {
      shotIdx: best.shotIdx, facing,
      angle: Math.min(89, Math.max(2, best.angle + g() * 3.2 * noise)),
      power: Math.min(100, Math.max(5, best.power + g() * 6 * noise)),
    };
  }

  return {
    W, H, FPS, G, VMAX, WIND_K, TANK_R, TANK_CY, TURN_SECONDS, SKIP_PENALTY,
    MOBILES, MOBILE_IDS, ITEMS,
    mulberry32, genTerrain, carve, solid, footY,
    createState, publicPlayer, playerById, winner, nextTurn, skipTurn,
    move, useItem, validShot, fire, settle, botPlan, rollWind,
  };
});
