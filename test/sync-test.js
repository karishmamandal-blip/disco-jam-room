'use strict';
/* End-to-end protocol test: starts the server and drives it with several WebSocket clients. */
process.env.PORT = process.env.PORT || '3999';
process.env.JAM_GRACE_MS = '1500';
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const WebSocket = require('ws');
const { server } = require('../server');

const PORT = Number(process.env.PORT);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const ok = (name) => { passed++; console.log('  ✓ ' + name); };

class Client {
  constructor(name, key = crypto.randomBytes(16).toString('hex')) {
    this.name = name; this.key = key; this.msgs = []; this.state = null; this.waiters = [];
  }
  open() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(`ws://localhost:${PORT}/ws`);
      this.ws.on('open', resolve);
      this.ws.on('error', reject);
      this.ws.on('message', (d) => {
        const m = JSON.parse(d.toString());
        this.msgs.push(m);
        if (m.type === 'state') this.state = m.state;
        if (m.type === 'joined') this.you = m.you;
        this.waiters = this.waiters.filter((w) => { if (w.pred(m)) { w.resolve(m); return false; } return true; });
      });
    });
  }
  send(o) { this.ws.send(JSON.stringify(o)); }
  wait(pred, ms = 6000, label = 'message') {
    const hit = this.msgs.find(pred);
    if (hit) { this.msgs.splice(this.msgs.indexOf(hit), 1); return Promise.resolve(hit); }
    return new Promise((resolve, reject) => {
      const w = { pred, resolve: (m) => { clearTimeout(t); this.msgs.splice(this.msgs.indexOf(m), 1); resolve(m); } };
      const t = setTimeout(() => reject(new Error(`${this.name}: timeout waiting for ${label}`)), ms);
      this.waiters.push(w);
    });
  }
  waitState(pred, ms, label) { return this.wait((m) => m.type === 'state' && pred(m.state), ms, label || 'state'); }
  clear() { this.msgs = []; }
  close() { this.ws.close(); }
}

function get(path) {
  return new Promise((resolve) => {
    http.get({ host: 'localhost', port: PORT, path }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body, type: res.headers['content-type'] }));
    });
  });
}

(async () => {
  await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
  console.log('Static files');
  assert.strictEqual((await get('/')).status, 200); ok('GET / serves app');
  const roomPage = await get('/r/ABC234');
  assert.strictEqual(roomPage.status, 200); assert.ok(roomPage.body.includes('JAM')); ok('GET /r/CODE serves app');
  assert.ok((await get('/app.js')).type.includes('javascript')); ok('JS served with correct MIME');
  assert.strictEqual((await get('/../server.js')).status, 404);
  assert.strictEqual((await get('/%2e%2e/server.js')).status, 404); ok('path traversal blocked');

  console.log('Rooms & clock');
  const dj = new Client('Alice');
  const guest = new Client('Bob');
  await dj.open(); await guest.open();

  const t0 = performance.now();
  dj.send({ type: 'ping', t0 });
  const pong = await dj.wait((m) => m.type === 'pong');
  assert.strictEqual(pong.t0, t0); assert.ok(typeof pong.ts === 'number');
  const offset = pong.ts - (t0 + (performance.now() - t0) / 2);
  assert.ok(Math.abs(performance.timeOrigin + performance.now() - (performance.now() + offset)) < 20); ok('clock sync ping/pong + offset estimate');

  dj.send({ type: 'create', name: 'Alice', key: dj.key });
  const joined = await dj.wait((m) => m.type === 'joined');
  assert.ok(/^[A-Z2-9]{6}$/.test(joined.code)); ok('room created: ' + joined.code);
  const code = joined.code;
  await dj.waitState((s) => s.djId === dj.you); ok('creator is the DJ');

  guest.send({ type: 'join', room: code.toLowerCase(), name: 'Bob', key: guest.key });
  const gj = await guest.wait((m) => m.type === 'joined');
  assert.ok(gj.chat.length >= 1); ok('guest joins (case-insensitive code) and gets chat history');
  await dj.waitState((s) => s.members.length === 2); ok('DJ sees 2 members');

  const lost = new Client('Lost'); await lost.open();
  lost.send({ type: 'join', room: 'ZZZZZZ', name: 'x', key: lost.key });
  assert.strictEqual((await lost.wait((m) => m.type === 'error')).code, 'room-not-found'); ok('unknown room rejected');
  lost.close();

  console.log('Permissions & validation');
  guest.send({ type: 'play' });
  assert.strictEqual((await guest.wait((m) => m.type === 'error')).code, 'not-dj'); ok('guest cannot control playback');
  guest.send({ type: 'add', videoId: 'bad id!' });
  assert.strictEqual((await guest.wait((m) => m.type === 'error')).code, 'bad-video'); ok('invalid video id rejected');

  console.log('Queue & timeline');
  dj.clear(); guest.clear();
  guest.send({ type: 'add', videoId: 'dQw4w9WgXcQ' });
  const s1 = (await dj.waitState((s) => !!s.track, 8000, 'auto-start')).state;
  assert.strictEqual(s1.track.id, 'dQw4w9WgXcQ'); assert.strictEqual(s1.playing, true);
  const lead = s1.anchor - s1.serverTime;
  assert.ok(lead > 1300 && lead <= 1500, 'lead ' + lead); ok(`first add auto-starts with synchronised ${Math.round(lead)}ms countdown (title: "${s1.track.title}")`);

  guest.send({ type: 'add', videoId: 'kJQP7kiw5Fk' });
  const s2 = (await dj.waitState((s) => s.queue.length === 1, 8000)).state;
  const queued = s2.queue[0];
  assert.strictEqual(queued.addedBy, 'Bob'); ok('second add goes to queue');

  await sleep(1700);
  dj.send({ type: 'pause' });
  const s3 = (await dj.waitState((s) => !s.playing)).state;
  assert.ok(s3.position > 0.05 && s3.position < 0.6, 'pos ' + s3.position); ok(`pause freezes position at ${s3.position.toFixed(3)}s`);

  dj.send({ type: 'seek', position: 42.5 });
  const s4 = (await dj.waitState((s) => s.position === 42.5)).state;
  assert.strictEqual(s4.playing, false); ok('seek while paused');

  guest.clear();
  dj.send({ type: 'play' });
  const s5 = (await guest.waitState((s) => s.playing)).state;
  const pl = s5.anchor - s5.serverTime;
  assert.ok(pl > 200 && pl <= 300, 'play lead ' + pl); ok(`play schedules start ${Math.round(pl)}ms ahead so everyone starts together`);

  // DJ and guest receive the identical timeline, so they compute identical positions
  await sleep(50);
  assert.strictEqual(dj.state.anchor, guest.state.anchor);
  assert.strictEqual(dj.state.position, guest.state.position); ok('timeline identical on every client');

  const stranger = new Client('Eve'); await stranger.open();
  stranger.send({ type: 'join', room: code, name: 'Eve', key: stranger.key });
  await stranger.wait((m) => m.type === 'joined');
  stranger.send({ type: 'remove', uid: queued.uid });
  assert.strictEqual((await stranger.wait((m) => m.type === 'error')).code, 'not-dj'); ok('non-DJ cannot remove someone else’s track');
  stranger.close();

  console.log('Auto-advance');
  dj.clear();
  dj.send({ type: 'duration', seq: s5.seq, duration: 44 });  // ~1.5s left from 42.5
  const s6 = (await dj.waitState((s) => s.seq === s5.seq + 1, 6000, 'auto advance')).state;
  assert.strictEqual(s6.track.id, 'kJQP7kiw5Fk'); assert.strictEqual(s6.queue.length, 0); assert.strictEqual(s6.position, 0);
  ok('server auto-advances to next track when duration elapses');
  dj.send({ type: 'duration', seq: s5.seq, duration: 100 });
  dj.send({ type: 'ended', seq: s5.seq });
  await sleep(300);
  assert.strictEqual(dj.state.seq, s6.seq); ok('stale duration/ended reports ignored');

  dj.send({ type: 'next' });
  const s7 = (await dj.waitState((s) => !s.track)).state;
  assert.strictEqual(s7.playing, false); ok('skip with empty queue stops cleanly');

  console.log('Reactions, chat, DJ handoff, reconnect');
  guest.clear();
  dj.send({ type: 'react', emoji: '🔥' });
  dj.send({ type: 'react', emoji: '<script>' });
  assert.strictEqual((await guest.wait((m) => m.type === 'react')).emoji, '🔥');
  await sleep(150);
  assert.ok(!guest.msgs.some((m) => m.type === 'react')); ok('reactions broadcast, unknown ones dropped');

  dj.send({ type: 'chat', text: '  hello\n<b>there</b>  ' });
  const c = await guest.wait((m) => m.type === 'chat' && !m.msg.system);
  assert.strictEqual(c.msg.text, 'hello <b>there</b>'); ok('chat normalised (client renders as text, never HTML)');

  dj.send({ type: 'setDj', id: guest.you });
  await guest.waitState((s) => s.djId === guest.you); ok('DJ passes the aux');
  dj.send({ type: 'next' });
  assert.strictEqual((await dj.wait((m) => m.type === 'error')).code, 'not-dj'); ok('old DJ loses controls');

  // Guest (now DJ) drops and reconnects with the same key inside the grace window
  const oldId = guest.you;
  guest.close();
  await dj.waitState((s) => s.members.some((m) => m.id === oldId && !m.online)); ok('dropped member shown as reconnecting');
  const guest2 = new Client('Bob', guest.key); await guest2.open();
  guest2.send({ type: 'join', room: code, name: 'Bob', key: guest.key });
  const rj = await guest2.wait((m) => m.type === 'joined');
  assert.strictEqual(rj.you, oldId);
  const s8 = (await guest2.waitState(() => true)).state;
  assert.strictEqual(s8.djId, oldId); ok('reconnect keeps identity and DJ role');

  // Same key from a second tab replaces the first connection
  const dup = new Client('Bob', guest.key); await dup.open();
  const closed = new Promise((r) => guest2.ws.on('close', (c2) => r(c2)));
  dup.send({ type: 'join', room: code, name: 'Bob', key: guest.key });
  assert.strictEqual(await closed, 4000); ok('duplicate tab replaces old connection (code 4000)');

  // DJ leaves for good -> role moves to someone online
  dup.close();
  await dj.waitState((s) => s.djId === dj.you && s.members.length === 1, 5000, 'dj handoff'); ok('DJ role passes on when the DJ leaves');

  console.log('Rate limiting');
  dj.clear();
  for (let i = 0; i < 120; i++) dj.send({ type: 'chat', text: 'spam ' + i });
  await sleep(500);
  const chats = dj.msgs.filter((m) => m.type === 'chat' && !m.msg.system).length;
  assert.ok(chats < 60, 'chats ' + chats); ok(`flood limited (${chats}/120 accepted)`);

  dj.close();
  console.log(`\nAll ${passed} checks passed ✅`);
  process.exit(0);
})().catch((e) => { console.error('\n❌', e); process.exit(1); });
