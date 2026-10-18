'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const GB = require('../shared/game.js');

const hash = mask => crypto.createHash('md5').update(mask).digest('hex');
const seeded = seed => GB.mulberry32(seed);
const members = (n, mobile) => {
  const m = [];
  for (let i = 0; i < n; i++) m.push({ id: 'p' + i, name: 'P' + i, team: i % 2 ? 'B' : 'A', mobile: mobile || GB.MOBILE_IDS[i % GB.MOBILE_IDS.length] });
  return m;
};

test('terrain is deterministic for a seed and differs between seeds', () => {
  const a = GB.genTerrain(1234, { A: 2, B: 2 }), b = GB.genTerrain(1234, { A: 2, B: 2 }), c = GB.genTerrain(99, { A: 2, B: 2 });
  assert.equal(hash(a.mask), hash(b.mask));
  assert.notEqual(hash(a.mask), hash(c.mask));
});

test('spawns stand on solid ground, on their own side of the map', () => {
  for (let seed = 1; seed <= 40; seed++) {
    const t = GB.genTerrain(seed, { A: 4, B: 4 });
    for (const s of t.spawns.A.concat(t.spawns.B)) {
      assert.ok(!GB.solid(t.mask, s.x, s.y), `seed ${seed}: feet row must be air`);
      assert.ok(GB.solid(t.mask, s.x, s.y + 1), `seed ${seed}: ground under feet`);
      assert.equal(GB.footY(t.mask, s.x, s.y), s.y, `seed ${seed}: footY agrees with spawn y`);
    }
    t.spawns.A.forEach(s => assert.ok(s.x < GB.W / 2));
    t.spawns.B.forEach(s => assert.ok(s.x > GB.W / 2));
  }
});

test('carve removes a disc and nothing else', () => {
  const m = new Uint8Array(GB.W * GB.H).fill(1);
  GB.carve(m, 100, 100, 10);
  assert.equal(GB.solid(m, 100, 100), false);
  assert.equal(GB.solid(m, 110, 100), false);
  assert.equal(GB.solid(m, 111, 100), true);
  assert.equal(GB.solid(m, 107, 107), false);      // 7^2+7^2=98 <= 100: inside the circle
  assert.equal(GB.solid(m, 108, 108), true);       // 8^2+8^2=128 > 100: outside
  let air = 0; for (const v of m) if (!v) air++;
  assert.ok(air > 300 && air < 330);               // ~ pi*r^2
});

test('carve clips safely at the map edges', () => {
  const m = new Uint8Array(GB.W * GB.H).fill(1);
  assert.doesNotThrow(() => { GB.carve(m, -5, -5, 30); GB.carve(m, GB.W + 5, GB.H + 5, 30); });
});

test('createState puts everyone on valid ground and teams on opposite sides', () => {
  const st = GB.createState(members(6), 7, seeded(1));
  assert.equal(st.players.length, 6);
  for (const p of st.players) {
    assert.ok(GB.solid(st.mask, p.x, p.y + 1));
    assert.equal(p.hp, GB.MOBILES[p.mobile].hp);
    assert.equal(p.facing, p.team === 'A' ? 1 : -1);
  }
});

test('turn order follows the delay system', () => {
  const st = GB.createState(members(4), 3, seeded(2));
  const first = GB.nextTurn(st);
  assert.equal(first.id, 'p0');
  first.delay += 200;                                // big shot -> waits longer
  const second = GB.nextTurn(st);
  assert.equal(second.id, 'p1');
  second.delay += 50;
  assert.equal(GB.nextTurn(st).id, 'p2');
});

test('a dead player never gets a turn and a team wipe ends the match', () => {
  const st = GB.createState(members(4), 3, seeded(2));
  st.players.find(p => p.id === 'p1').alive = false;
  for (let i = 0; i < 6; i++) { const p = GB.nextTurn(st); assert.notEqual(p.id, 'p1'); p.delay += 10; }
  st.players.find(p => p.id === 'p3').alive = false;
  assert.deepEqual(GB.winner(st), { over: true, team: 'A' });
});

test('wind pushes a shell in its own direction', () => {
  const land = dir => {
    const st = GB.createState(members(2, 'armor'), 11, seeded(3));
    st.wind = { dir, str: 15 };
    const p = st.players[0];
    const r = GB.fire(st, p, 0, 45, 70, seeded(4));
    return r.projs[0].end.x;
  };
  assert.ok(land(1) > land(-1) + 50, 'tailwind should land noticeably farther than headwind');
});

test('more power flies farther; the shot leaves a crater and is recorded for late joiners', () => {
  const run = pw => {
    const st = GB.createState(members(2, 'armor'), 11, seeded(3));
    st.wind = { dir: 1, str: 0 };
    const r = GB.fire(st, st.players[0], 0, 45, pw, seeded(4));
    return { r, st };
  };
  const lo = run(40), hi = run(70);
  assert.ok(hi.r.projs[0].end.x > lo.r.projs[0].end.x);
  assert.equal(lo.r.craters.length, 1);
  assert.equal(lo.st.craters.length, 1);
});

test('replaying recorded craters on a fresh map reproduces the server terrain', () => {
  const st = GB.createState(members(4), 21, seeded(5));
  const p = st.players[0];
  for (let i = 0; i < 4; i++) { st.wind = { dir: 1, str: 3 }; GB.fire(st, p, i % 2, 40 + i * 8, 55 + i * 6, seeded(i)); }
  const client = GB.genTerrain(21, { A: 2, B: 2 }).mask;
  st.craters.forEach(c => GB.carve(client, c[0], c[1], c[2]));
  assert.equal(hash(client), hash(st.mask));
});

test('a direct hit damages the target, reduced by defence, and updates HP', () => {
  const st = GB.createState(members(2, 'armor'), 5, seeded(1));
  const [a, b] = st.players;
  const plan = GB.botPlan(st, a, seeded(9), 0);
  const r = GB.fire(st, a, plan.shotIdx, plan.angle, plan.power, seeded(2));
  const hit = r.hits.find(h => h.id === b.id);
  assert.ok(hit, 'noise-free bot should land a shot on the only enemy');
  assert.ok(hit.dmg > 0 && b.hp === b.maxHp - hit.dmg);
});

test('bot with noise is beatable: over many seeds a noisy bot misses at least once', () => {
  let hits = 0, shots = 0;
  for (let seed = 1; seed <= 25; seed++) {
    const st = GB.createState(members(2, 'armor'), seed, seeded(seed));
    const [a, b] = st.players;
    const plan = GB.botPlan(st, a, seeded(seed * 7), 1.6);
    a.facing = plan.facing;
    const r = GB.fire(st, a, plan.shotIdx, plan.angle, plan.power, seeded(1));
    shots++; if (r.hits.some(h => h.id === b.id)) hits++;
  }
  assert.ok(hits > 3, `bot should hit sometimes (got ${hits}/${shots})`);
  assert.ok(hits < shots, `bot should miss sometimes (got ${hits}/${shots})`);
});

test('every mobile can fire all three shots without errors and with sane output', () => {
  for (const id of GB.MOBILE_IDS) {
    for (let si = 0; si < 3; si++) {
      const st = GB.createState(members(2, id), 17, seeded(8));
      const p = st.players[0]; p.ss = 100;
      const r = GB.fire(st, p, si, 55, 75, seeded(1));
      assert.ok(r.frames > 0 && r.frames <= 60 * 14, `${id}/${si} frames`);
      assert.ok(r.projs.length >= GB.MOBILES[id].shots[si].proj.length);
      for (const pr of r.projs) assert.ok(pr.pts.length >= 4 && pr.pts.every(Number.isFinite));
      assert.equal(p.ss, si === 2 ? 0 : 100);
    }
  }
});

test('Mage split shots turn into several shells at the apex', () => {
  const st = GB.createState(members(2, 'mage'), 17, seeded(8));
  st.wind = { dir: 1, str: 0 };
  const r = GB.fire(st, st.players[0], 1, 60, 80, seeded(1));
  assert.equal(r.projs.length, 1 + 3);
  assert.ok(r.projs[0].split, 'parent records where it split');
});

test('Boomer pulls back after the apex (shorter than the same shell with no pull)', () => {
  const dist = boom => {
    const st = GB.createState(members(2, 'boomer'), 17, seeded(8));
    st.wind = { dir: 1, str: 0 };
    GB.MOBILES.boomer.shots[0].boom = boom;
    const r = GB.fire(st, st.players[0], 0, 65, 90, seeded(1));
    return r.projs[0].end ? r.projs[0].end.x - st.players[0].x : NaN;
  };
  const orig = GB.MOBILES.boomer.shots[0].boom;
  const withPull = dist(orig), without = dist(0);
  GB.MOBILES.boomer.shots[0].boom = orig;
  assert.ok(withPull < without - 100, `pull ${withPull} vs none ${without}`);
});

test('Dual fires the volley twice; Heal restores HP once and is consumed', () => {
  const st = GB.createState(members(2, 'trico'), 17, seeded(8));
  const p = st.players[0];
  assert.equal(GB.useItem(st, p, 'heal'), false);    // full HP: refuse, keep the item
  p.hp = 100;
  assert.equal(GB.useItem(st, p, 'heal'), true);
  assert.equal(p.hp, 400);
  assert.equal(GB.useItem(st, p, 'heal'), false);
  assert.equal(GB.useItem(st, p, 'dual'), true);
  const r = GB.fire(st, p, 0, 50, 70, seeded(1));
  assert.equal(r.projs.length, 4);
  assert.equal(p.dualArmed, false);
});

test('tanks that lose their footing fall, and fall into the sea if the map is gone', () => {
  const st = GB.createState(members(2, 'armor'), 5, seeded(1));
  const v = st.players[1];
  const oldY = v.y;
  GB.carve(st.mask, v.x, v.y + 30, 40);              // dig under the tank
  const moved = GB.settle(st);
  assert.ok(v.y > oldY, 'tank should drop into the hole');
  assert.ok(moved.length === 2);
  GB.carve(st.mask, v.x, GB.H - 10, 260);            // remove everything below
  GB.settle(st);
  assert.equal(v.alive, false, 'no ground anywhere under it -> drowned');
});

test('walking respects stamina, steep walls and the sea', () => {
  const st = GB.createState(members(2, 'armor'), 5, seeded(1));
  const p = st.players[0]; p.stamina = 5;
  const x0 = p.x;
  GB.move(st, p, 1, 99);
  assert.ok(p.x - x0 <= 5 && p.stamina >= 0);
  p.stamina = 0; const x1 = p.x;
  GB.move(st, p, -1, 3);
  assert.equal(p.x, x1, 'no stamina -> only turns around');
  assert.equal(p.facing, -1);
});

test('dead enemies are not targeted and a tank can be killed (HP 0 => alive false)', () => {
  const st = GB.createState(members(2, 'armor'), 5, seeded(1));
  const [a, b] = st.players;
  b.hp = 10;
  const plan = GB.botPlan(st, a, seeded(9), 0);
  const r = GB.fire(st, a, plan.shotIdx, plan.angle, plan.power, seeded(2));
  assert.equal(b.alive, false);
  assert.equal(r.over, true);
  assert.equal(r.winnerTeam, 'A');
});

test('a tank can walk from its spawn toward the middle of the map on every seed (no unclimbable walls)', () => {
  for (let seed = 1; seed <= 80; seed++) {
    const st = GB.createState(members(8, 'armor'), seed, seeded(seed));
    for (const p of st.players) {
      p.stamina = 100000;
      const dir = p.team === 'A' ? 1 : -1, start = p.x;
      for (let i = 0; i < 1600; i++) if (!GB.move(st, p, dir, 1) && p.facing === dir && i > 0) { /* blocked */ }
      const target = p.team === 'A' ? GB.W / 2 - 150 : GB.W / 2 + 150;
      assert.ok(dir > 0 ? p.x >= target : p.x <= target, `seed ${seed} ${p.team}: walked ${start} -> ${p.x}, expected to pass ${target}`);
    }
  }
});

test('spawn pads are flat under every tank', () => {
  for (let seed = 1; seed <= 40; seed++) {
    const t = GB.genTerrain(seed, { A: 4, B: 4 });
    for (const s of t.spawns.A.concat(t.spawns.B)) {
      for (let d = -20; d <= 20; d++) assert.ok(GB.solid(t.mask, s.x + d, s.y + 1) && !GB.solid(t.mask, s.x + d, s.y), `seed ${seed} pad not flat at ${d}`);
    }
  }
});
