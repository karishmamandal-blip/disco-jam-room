'use strict';
/**
 * Disco Jam Room — realtime sync server.
 *
 * The server owns one timeline per room: { track, playing, position, anchor }.
 * "position" is the playback position (seconds) at server time "anchor" (ms).
 * While playing, every client computes:
 *     expected = position + (serverNow - anchor) / 1000
 * Clients estimate serverNow with an NTP-style ping exchange, so what they hear
 * lines up with the room clock regardless of each person's network latency.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { performance } = require('perf_hooks');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const PLAY_LEAD_MS = 300;          // play/seek start slightly in the future so everyone starts together
const TRACK_LEAD_MS = 1500;        // new tracks start 1.5s ahead so all players can buffer first
const RECONNECT_GRACE_MS = Number(process.env.JAM_GRACE_MS) || 20000;  // keep a dropped member (and their DJ role) this long
const EMPTY_ROOM_TTL_MS = 10 * 60 * 1000;
const MAX_MEMBERS = 50;
const MAX_QUEUE = 200;
const CHAT_HISTORY = 50;
const REACTIONS = ['🔥', '💃', '🙌', '❤️', '🪩', '😂', '🕺', '🎉'];
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I

const now = () => performance.timeOrigin + performance.now();
const randId = (bytes = 6) => crypto.randomBytes(bytes).toString('hex');

/* ------------------------------------------------------------------ */
/* Static files                                                        */
/* ------------------------------------------------------------------ */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

const server = http.createServer((req, res) => {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch {
    res.writeHead(400).end('Bad request');
    return;
  }
  if (pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
    return;
  }
  if (pathname === '/' || /^\/r\/[A-Za-z0-9]{1,12}\/?$/.test(pathname)) pathname = '/index.html';

  const file = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(404).end('Not found');
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
  });
});

/* ------------------------------------------------------------------ */
/* Rooms                                                               */
/* ------------------------------------------------------------------ */
const rooms = new Map();

function newCode() {
  for (;;) {
    let code = '';
    const bytes = crypto.randomBytes(6);
    for (let i = 0; i < 6; i++) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    if (!rooms.has(code)) return code;
  }
}

function createRoom() {
  const room = {
    code: newCode(),
    members: new Map(), // publicId -> { id, key, name, ws, removeTimer }
    djId: null,
    track: null,        // { uid, id, title, addedBy, addedById }
    seq: 0,             // increments on every track change
    playing: false,
    position: 0,
    anchor: now(),
    duration: 0,
    queue: [],
    chat: [],
    advanceTimer: null,
    emptyTimer: null,
  };
  rooms.set(room.code, room);
  return room;
}

function expectedPos(room, t = now()) {
  return room.playing ? room.position + (t - room.anchor) / 1000 : room.position;
}

function publicState(room) {
  return {
    code: room.code,
    djId: room.djId,
    members: [...room.members.values()].map((m) => ({ id: m.id, name: m.name, online: !!m.ws })),
    track: room.track,
    seq: room.seq,
    playing: room.playing,
    position: room.position,
    anchor: room.anchor,
    duration: room.duration,
    queue: room.queue,
    serverTime: now(),
  };
}

function send(ws, msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function broadcast(room, msg) {
  const data = JSON.stringify(msg);
  for (const m of room.members.values()) {
    if (m.ws && m.ws.readyState === WebSocket.OPEN) m.ws.send(data);
  }
}

function sendState(room) {
  scheduleAdvance(room);
  broadcast(room, { type: 'state', state: publicState(room) });
}

function pushChat(room, entry) {
  room.chat.push(entry);
  if (room.chat.length > CHAT_HISTORY) room.chat.shift();
  broadcast(room, { type: 'chat', msg: entry });
}

function systemChat(room, text) {
  pushChat(room, { id: randId(4), system: true, text, ts: Date.now() });
}

/** Server-side auto-advance once the current track's duration is known. */
function scheduleAdvance(room) {
  clearTimeout(room.advanceTimer);
  room.advanceTimer = null;
  if (!room.track || !room.playing || !(room.duration > 0)) return;
  const remainingMs = (room.duration - expectedPos(room)) * 1000;
  const seq = room.seq;
  room.advanceTimer = setTimeout(() => {
    if (rooms.get(room.code) === room && room.seq === seq) advance(room);
  }, Math.max(0, remainingMs) + 400);
}

function advance(room) {
  const next = room.queue.shift();
  room.seq++;
  room.duration = 0;
  if (next) {
    room.track = next;
    room.playing = true;
    room.position = 0;
    room.anchor = now() + TRACK_LEAD_MS;
  } else {
    room.track = null;
    room.playing = false;
    room.position = 0;
    room.anchor = now();
  }
  sendState(room);
}

function pickNewDj(room) {
  const list = [...room.members.values()];
  const online = list.find((m) => m.ws);
  const pick = online || list[0] || null;
  room.djId = pick ? pick.id : null;
  if (pick) systemChat(room, `🎧 ${pick.name} is now the DJ`);
}

function removeMember(room, m) {
  if (m.ws || room.members.get(m.id) !== m) return;
  room.members.delete(m.id);
  systemChat(room, `${m.name} left the party`);
  if (room.djId === m.id) pickNewDj(room);
  if (room.members.size === 0) {
    clearTimeout(room.emptyTimer);
    room.emptyTimer = setTimeout(() => {
      if (room.members.size === 0) {
        clearTimeout(room.advanceTimer);
        rooms.delete(room.code);
      }
    }, EMPTY_ROOM_TTL_MS);
  }
  sendState(room);
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */
function cleanText(value, max) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/**
 * Look the video up through YouTube's public oEmbed endpoint (no API key needed).
 * 401 = owner disabled embedding, 400/404 = missing or private.
 * Any other failure (network, rate limit) is not treated as a rejection;
 * the player's own error handler still skips unplayable videos.
 */
async function lookupVideo(id) {
  const url = `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + id)}`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (res.status === 401) return { ok: false, reason: 'not-embeddable' };
    if (res.status === 400 || res.status === 404) return { ok: false, reason: 'not-found' };
    if (!res.ok) return { ok: true, title: null };
    const data = await res.json();
    return { ok: true, title: cleanText(data.title, 140) || null, author: cleanText(data.author_name, 80) || null };
  } catch {
    return { ok: true, title: null };
  }
}

/* ------------------------------------------------------------------ */
/* WebSocket                                                           */
/* ------------------------------------------------------------------ */
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  let room = null;
  let member = null;
  const bucket = { tokens: 40, last: now() };

  const isDj = () => room && member && room.djId === member.id;
  const fail = (code, text) => send(ws, { type: 'error', code, text });

  ws.on('message', async (raw, isBinary) => {
    if (isBinary) return;

    // token bucket: 40 burst, 20 msgs/sec sustained
    const t = now();
    bucket.tokens = Math.min(40, bucket.tokens + ((t - bucket.last) / 1000) * 20);
    bucket.last = t;
    if (bucket.tokens < 1) return;
    bucket.tokens -= 1;

    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'ping') {
      if (typeof msg.t0 === 'number' && Number.isFinite(msg.t0)) send(ws, { type: 'pong', t0: msg.t0, ts: now() });
      return;
    }

    if (msg.type === 'create' || msg.type === 'join') {
      if (room) return;
      const key = typeof msg.key === 'string' && /^[a-f0-9]{32}$/.test(msg.key) ? msg.key : null;
      if (!key) return fail('bad-request', 'Missing client key.');
      const name = cleanText(msg.name, 24) || 'Guest';

      let r;
      if (msg.type === 'create') {
        r = createRoom();
      } else {
        r = rooms.get(cleanText(msg.room, 12).toUpperCase());
        if (!r) return fail('room-not-found', 'That room does not exist (rooms close after everyone leaves).');
      }

      let m = [...r.members.values()].find((x) => x.key === key);
      let isNew = false;
      if (m) {
        clearTimeout(m.removeTimer);
        if (m.ws && m.ws !== ws) { try { m.ws.close(4000, 'replaced'); } catch { /* ignore */ } }
        m.ws = ws;
        m.name = name;
      } else {
        if (r.members.size >= MAX_MEMBERS) return fail('room-full', 'This room is full.');
        m = { id: randId(), key, name, ws, removeTimer: null };
        r.members.set(m.id, m);
        isNew = true;
      }
      if (!r.djId || !r.members.has(r.djId)) r.djId = m.id;
      clearTimeout(r.emptyTimer);
      r.emptyTimer = null;

      room = r;
      member = m;
      send(ws, { type: 'joined', you: m.id, code: r.code, chat: r.chat });
      if (isNew) systemChat(r, msg.type === 'create' ? `🪩 ${name} opened the room` : `${name} joined the party`);
      sendState(r);
      return;
    }

    if (!room || !member) return;

    switch (msg.type) {
      /* ---------- DJ-only controls ---------- */
      case 'play': {
        if (!isDj()) return fail('not-dj', 'Only the DJ can do that.');
        if (!room.track) { if (room.queue.length) advance(room); return; }
        if (room.playing) return;
        room.playing = true;
        room.anchor = now() + PLAY_LEAD_MS;
        sendState(room);
        return;
      }
      case 'pause': {
        if (!isDj()) return fail('not-dj', 'Only the DJ can do that.');
        if (!room.track || !room.playing) return;
        let pos = room.position + Math.max(0, now() - room.anchor) / 1000;
        if (room.duration > 0) pos = Math.min(pos, room.duration);
        room.position = pos;
        room.playing = false;
        room.anchor = now();
        sendState(room);
        return;
      }
      case 'seek': {
        if (!isDj()) return fail('not-dj', 'Only the DJ can do that.');
        if (!room.track) return;
        let pos = Number(msg.position);
        if (!Number.isFinite(pos)) return;
        pos = Math.max(0, pos);
        if (room.duration > 0) pos = Math.min(pos, Math.max(0, room.duration - 0.5));
        room.position = pos;
        room.anchor = room.playing ? now() + PLAY_LEAD_MS : now();
        sendState(room);
        return;
      }
      case 'next': {
        if (!isDj()) return fail('not-dj', 'Only the DJ can do that.');
        advance(room);
        return;
      }
      case 'playNow': {
        if (!isDj()) return fail('not-dj', 'Only the DJ can do that.');
        const i = room.queue.findIndex((q) => q.uid === msg.uid);
        if (i < 0) return;
        const [entry] = room.queue.splice(i, 1);
        room.queue.unshift(entry);
        advance(room);
        return;
      }
      case 'move': {
        if (!isDj()) return fail('not-dj', 'Only the DJ can do that.');
        const i = room.queue.findIndex((q) => q.uid === msg.uid);
        const j = msg.dir === 'up' ? i - 1 : i + 1;
        if (i < 0 || j < 0 || j >= room.queue.length) return;
        [room.queue[i], room.queue[j]] = [room.queue[j], room.queue[i]];
        sendState(room);
        return;
      }
      case 'remove': {
        const i = room.queue.findIndex((q) => q.uid === msg.uid);
        if (i < 0) return;
        if (!isDj() && room.queue[i].addedById !== member.id) return fail('not-dj', 'Only the DJ can remove other people’s tracks.');
        room.queue.splice(i, 1);
        sendState(room);
        return;
      }
      case 'setDj': {
        if (!isDj()) return fail('not-dj', 'Only the DJ can pass the aux.');
        const target = room.members.get(msg.id);
        if (!target || target.id === member.id) return;
        room.djId = target.id;
        systemChat(room, `🎧 ${member.name} passed the aux to ${target.name}`);
        sendState(room);
        return;
      }

      /* ---------- playback reports from clients ---------- */
      case 'duration': {
        const d = Number(msg.duration);
        if (msg.seq !== room.seq || !room.track || room.duration > 0) return;
        if (!Number.isFinite(d) || d <= 1 || d > 24 * 3600) return;
        room.duration = d;
        sendState(room);
        return;
      }
      case 'title': {
        if (msg.seq !== room.seq || !room.track || room.track.title !== `YouTube video ${room.track.id}`) return;
        const title = cleanText(msg.title, 140);
        if (!title) return;
        room.track.title = title;
        sendState(room);
        return;
      }
      case 'ended': {
        if (!isDj() || msg.seq !== room.seq || !room.track) return;
        if (room.duration > 0 && expectedPos(room) < room.duration - 3) return;
        advance(room);
        return;
      }
      case 'trackError': {
        if (!isDj() || msg.seq !== room.seq || !room.track) return;
        systemChat(room, `⏭ Skipped “${room.track.title}” — it can’t be played outside YouTube`);
        advance(room);
        return;
      }

      /* ---------- everyone ---------- */
      case 'add': {
        const id = typeof msg.videoId === 'string' ? msg.videoId : '';
        if (!VIDEO_ID_RE.test(id)) return fail('bad-video', 'That doesn’t look like a YouTube video link.');
        if (room.queue.length >= MAX_QUEUE) return fail('queue-full', 'The queue is full.');
        const r = room;
        const m = member;
        const info = await lookupVideo(id);
        if (rooms.get(r.code) !== r || !r.members.has(m.id)) return;
        if (!info.ok) {
          return fail(info.reason, info.reason === 'not-embeddable'
            ? 'The owner of that video doesn’t allow it to play outside YouTube. Try another one.'
            : 'That video is private or doesn’t exist.');
        }
        if (r.queue.length >= MAX_QUEUE) return fail('queue-full', 'The queue is full.');
        const entry = { uid: randId(), id, title: info.title || `YouTube video ${id}`, author: info.author || null, addedBy: m.name, addedById: m.id };
        r.queue.push(entry);
        send(ws, { type: 'added', title: entry.title });
        if (!r.track) advance(r); // nothing playing: start the party
        else sendState(r);
        return;
      }
      case 'chat': {
        const text = cleanText(msg.text, 300);
        if (!text) return;
        pushChat(room, { id: randId(4), name: member.name, from: member.id, text, ts: Date.now() });
        return;
      }
      case 'react': {
        if (!REACTIONS.includes(msg.emoji)) return;
        broadcast(room, { type: 'react', emoji: msg.emoji, from: member.id });
        return;
      }
      default:
    }
  });

  ws.on('close', () => {
    if (!room || !member || member.ws !== ws) return;
    const r = room;
    const m = member;
    m.ws = null;
    clearTimeout(m.removeTimer);
    m.removeTimer = setTimeout(() => removeMember(r, m), RECONNECT_GRACE_MS);
    sendState(r);
  });

  ws.on('error', () => { /* close follows */ });
});

// Detect dead connections (laptops sleeping, mobile networks dropping).
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch { /* ignore */ }
  }
}, 30000);
wss.on('close', () => clearInterval(heartbeat));

server.listen(PORT, () => {
  console.log(`🪩  Disco Jam Room running on http://localhost:${PORT}`);
});

module.exports = { server, rooms };
