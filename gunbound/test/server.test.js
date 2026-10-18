'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const WebSocket = require('ws');
const { server } = require('../server.js');

let port;
test.before(async () => { await new Promise(r => server.listen(0, r)); port = server.address().port; });
test.after(() => { server.close(); server.closeAllConnections && server.closeAllConnections(); setTimeout(() => process.exit(0), 50).unref(); });

class Client {
  constructor(name) {
    this.name = name; this.log = []; this.waiters = [];
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    this.ws.on('message', raw => {
      const m = JSON.parse(raw); this.log.push(m);
      this.waiters = this.waiters.filter(w => !(w.pred(m) && (w.res(m), true)));
    });
    this.open = new Promise(r => this.ws.on('open', r));
  }
  async ready() { await this.open; this.send({ t: 'hello', name: this.name }); await this.wait(m => m.t === 'hello'); return this; }
  send(o) { this.ws.send(JSON.stringify(o)); }
  wait(pred, ms = 8000) {
    const hit = this.log.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('timeout waiting; got: ' + this.log.map(m => m.t).join(','))), ms);
      this.waiters.push({ pred, res: m => { clearTimeout(t); res(m); } });
    });
  }
  next(type, ms) { const seen = this.log.length; return this.wait(m => m.t === type && this.log.indexOf(m) >= seen, ms); }
  close() { this.ws.close(); }
}

const get = p => new Promise(r => http.get({ port, path: p }, res => { let b = ''; res.on('data', d => b += d); res.on('end', () => r({ status: res.statusCode, body: b })); }));

test('serves the game page, shared core, and refuses path traversal', async () => {
  assert.equal((await get('/healthz')).status, 200);
  assert.equal((await get('/shared/game.js')).status, 200);
  assert.equal((await get('/nope')).status, 404);
  assert.notEqual((await get('/../server.js')).status, 200);
  assert.notEqual((await get('/shared/../server.js')).status, 200);
  assert.notEqual((await get('/%2e%2e/server.js')).status, 200);
  assert.equal((await get('/%zz')).status, 400);
});

test('two humans: lobby -> room -> identical match state, only the active player may shoot', async () => {
  const a = await new Client('Alice').ready(), b = await new Client('Bob').ready();
  a.send({ t: 'createRoom', name: 'duel', max: 2 });
  const joined = await a.wait(m => m.t === 'joined');
  assert.equal(joined.room.hostId, joined.you);

  const rooms = await b.wait(m => m.t === 'rooms' && m.rooms.some(r => r.id === joined.room.id));
  assert.equal(rooms.rooms.find(r => r.id === joined.room.id).count, 1);
  b.send({ t: 'joinRoom', roomId: joined.room.id });
  const bj = await b.wait(m => m.t === 'joined');
  assert.equal(bj.room.members.length, 2);
  assert.notEqual(bj.room.members[0].team, bj.room.members[1].team, 'auto-balanced teams');

  b.send({ t: 'start' });                              // non-host: ignored
  await new Promise(r => setTimeout(r, 150));
  assert.ok(!a.log.some(m => m.t === 'start'));

  a.send({ t: 'setMobile', mobile: 'armor' }); b.send({ t: 'setMobile', mobile: 'raon' });
  a.send({ t: 'start' });
  const [sa, sb] = await Promise.all([a.wait(m => m.t === 'start'), b.wait(m => m.t === 'start')]);
  assert.equal(sa.seed, sb.seed);
  assert.deepEqual(sa.players, sb.players);

  const [ta] = await Promise.all([a.wait(m => m.t === 'turn'), b.wait(m => m.t === 'turn')]);
  const [shooter, other] = ta.id === sa.players.find(p => p.name === 'Alice').id ? [a, b] : [b, a];

  other.send({ t: 'fire', shot: 0, angle: 45, power: 60 });   // not your turn
  await new Promise(r => setTimeout(r, 200));
  assert.ok(!a.log.some(m => m.t === 'shot'), 'out-of-turn fire must be ignored');

  shooter.send({ t: 'fire', shot: 2, angle: 45, power: 60 });  // SS gauge not full
  await new Promise(r => setTimeout(r, 200));
  assert.ok(!a.log.some(m => m.t === 'shot'), 'SS without a full gauge must be ignored');

  shooter.send({ t: 'fire', shot: 0, angle: 45, power: 35 });  // short shot: always lands on terrain
  const [ra, rb] = await Promise.all([a.wait(m => m.t === 'shot'), b.wait(m => m.t === 'shot')]);
  assert.deepEqual(ra, rb, 'both clients get the same replay');
  assert.equal(ra.shooter, ta.id);
  assert.ok(ra.frames > 10 && ra.projs[0].pts.length > 10);
  assert.ok(ra.craters.length >= 1);

  shooter.send({ t: 'fire', shot: 0, angle: 45, power: 60 });  // second shot in the same turn
  await new Promise(r => setTimeout(r, 200));
  assert.equal(a.log.filter(m => m.t === 'shot').length, 1, 'only one shot per turn');

  const t2 = await a.next('turn', 15000);
  assert.notEqual(t2.id, ta.id, 'turn passes to the other player');
  a.close(); b.close();
});

test('movement is validated and broadcast; garbage input never crashes the server', async () => {
  const a = await new Client('Mover').ready();
  a.send({ t: 'createRoom', name: 'solo', max: 2, practice: true });
  const j = await a.wait(m => m.t === 'joined');
  await a.wait(m => m.t === 'room' && m.room.members.some(x => x.bot));
  a.send({ t: 'start' });
  const st = await a.wait(m => m.t === 'start');
  const me = st.players.find(p => !p.bot);
  const t = await a.wait(m => m.t === 'turn');
  if (t.id === me.id) {
    a.send({ t: 'move', dir: 1 });
    const pos = await a.wait(m => m.t === 'pos');
    assert.ok(pos.x >= me.x && pos.x <= me.x + 2);
  }
  // hostile input
  a.ws.send('not json'); a.ws.send(JSON.stringify(null)); a.ws.send(JSON.stringify({ t: 5 }));
  a.send({ t: 'fire', shot: 'x', angle: 'NaN', power: {} });
  a.send({ t: 'fire', shot: 0, angle: Infinity, power: 1e999 });
  a.send({ t: 'setMobile', mobile: '__proto__' });
  a.send({ t: 'joinRoom', roomId: { a: 1 } });
  a.send({ t: 'chat', text: '<img src=x onerror=alert(1)>' });
  const chat = await a.wait(m => m.t === 'chat');
  assert.ok(!/[<>]/.test(chat.text), 'angle brackets are stripped from chat');
  a.send({ t: 'listRooms' });
  await a.wait(m => m.t === 'rooms');                  // still alive
  a.close();
});

test('oversized frames are rejected by the socket layer', async () => {
  const a = await new Client('Big').ready();
  const closed = new Promise(r => a.ws.on('close', r));
  a.ws.send('x'.repeat(10000));
  await closed;
});

test('practice vs bot: the bot takes its turn and fires without any human action', async () => {
  const a = await new Client('Solo').ready();
  a.send({ t: 'createRoom', name: 'bot-room', max: 2, practice: true });
  const j = await a.wait(m => m.t === 'joined');
  const room = await a.wait(m => m.t === 'room' && m.room.members.some(x => x.bot));
  const bot = room.room.members.find(x => x.bot), human = room.room.members.find(x => !x.bot);
  assert.notEqual(bot.team, human.team, 'bot must be on the opposing team');
  a.send({ t: 'start' });
  const st = await a.wait(m => m.t === 'start');
  const hum = st.players.find(p => !p.bot);

  // play the human's turn(s) by skipping, until the bot has shot
  let botShot = null;
  const deadline = Date.now() + 40000;
  while (!botShot && Date.now() < deadline) {
    const seen = a.log.length;
    const turn = await a.wait(m => m.t === 'turn' && a.log.indexOf(m) >= seen, 20000);
    if (turn.id === hum.id) a.send({ t: 'skip' });
    else botShot = await a.wait(m => m.t === 'shot' && m.shooter === turn.id, 10000);
  }
  assert.ok(botShot, 'bot fired');
  assert.ok(botShot.projs[0].pts.length > 4);
  a.close();
});

test('leaving a room mid-match gives the win to the remaining team', async () => {
  const a = await new Client('Stay').ready(), b = await new Client('Quit').ready();
  a.send({ t: 'createRoom', name: 'walkout', max: 2 });
  const j = await a.wait(m => m.t === 'joined');
  b.send({ t: 'joinRoom', roomId: j.room.id });
  await b.wait(m => m.t === 'joined');
  a.send({ t: 'start' });
  await a.wait(m => m.t === 'start');
  b.send({ t: 'leaveRoom' });
  const over = await a.wait(m => m.t === 'over', 6000);
  assert.ok(over.winnerTeam === 'A' || over.winnerTeam === 'B');
  const room = await a.wait(m => m.t === 'room' && m.room.state === 'waiting' && m.room.members.length === 1);
  assert.equal(room.room.members.length, 1);
  a.close(); b.close();
});
