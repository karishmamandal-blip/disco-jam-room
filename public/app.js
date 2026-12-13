/* Disco Jam Room — client */
(() => {
  'use strict';

  /* ================================================================ */
  /* Utilities                                                        */
  /* ================================================================ */
  const $ = (s) => document.querySelector(s);
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const store = {
    get(k, area = localStorage) { try { return area.getItem(k); } catch { return null; } },
    set(k, v, area = localStorage) { try { area.setItem(k, v); } catch { /* private mode */ } },
  };
  const fmt = (sec) => {
    if (!Number.isFinite(sec) || sec < 0) sec = 0;
    sec = Math.floor(sec);
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
  };
  const randHex = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, '0')).join('');
  const AVATAR_COLORS = ['#ffd23f', '#ff8a1f', '#ff2fb4', '#2ff3ff', '#9b5cff', '#46ffa6'];
  const colorFor = (id) => { let h = 0; for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return AVATAR_COLORS[h % AVATAR_COLORS.length]; };
  const FUN_NAMES = ['Funky', 'Groovy', 'Boogie', 'Disco', 'Velvet', 'Neon', 'Glitter', 'Roller', 'Soul', 'Cosmic'];
  const FUN_NOUNS = ['Fox', 'Panda', 'Tiger', 'Llama', 'Comet', 'Star', 'Moon', 'Otter', 'Mango', 'Koala'];
  const REACTIONS = ['🔥', '💃', '🙌', '❤️', '🪩', '😂', '🕺', '🎉'];

  // One key per browser tab: lets a reloaded tab reclaim its spot (and DJ role).
  let key = store.get('jam.key', sessionStorage);
  if (!key || !/^[a-f0-9]{32}$/.test(key)) { key = randHex(16); store.set('jam.key', key, sessionStorage); }

  const routeMatch = location.pathname.match(/^\/r\/([A-Za-z0-9]{4,8})\/?$/);
  const inviteCode = routeMatch ? routeMatch[1].toUpperCase() : null;

  const app = {
    ws: null, you: null, code: null, st: null, name: '',
    wantRoom: null, inRoom: false,
    reconnectDelay: 500, reconnectTimer: null,
    activeTab: 'queue', unread: 0,
  };

  /* ================================================================ */
  /* Toasts                                                           */
  /* ================================================================ */
  function toast(text, ms = 3200) {
    const t = el('div', 'toast', text);
    $('#toasts').appendChild(t);
    setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 320); }, ms);
  }

  /* ================================================================ */
  /* Clock sync (NTP-style)                                           */
  /* ================================================================ */
  const clock = {
    offset: 0, synced: false, samples: [], timer: null,
    reset() { this.samples = []; clearTimeout(this.timer); },
    start() {
      this.reset();
      let n = 0;
      const tick = () => {
        if (!send({ type: 'ping', t0: performance.now() })) return;
        n++;
        this.timer = setTimeout(tick, n < 10 ? 120 : 2000);
      };
      tick();
    },
    onPong(m) {
      const t1 = performance.now();
      const rtt = t1 - m.t0;
      if (!(rtt >= 0 && rtt < 10000) || typeof m.ts !== 'number') return;
      this.samples.push({ rtt, off: m.ts - (m.t0 + rtt / 2) });
      if (this.samples.length > 20) this.samples.shift();
      // The sample with the smallest round trip has the least uncertainty.
      let best = this.samples[0];
      for (const s of this.samples) if (s.rtt < best.rtt) best = s;
      this.offset = best.off;
      this.synced = true;
      const p = $('#ping');
      p.textContent = Math.round(rtt) + 'ms';
      p.className = rtt < 80 ? 'good' : rtt < 200 ? 'ok' : 'bad';
    },
    rough(serverTime) { if (!this.synced) this.offset = serverTime - performance.now(); },
    now() { return performance.now() + this.offset; },
  };

  /* ================================================================ */
  /* Connection                                                       */
  /* ================================================================ */
  function send(obj) {
    if (app.ws && app.ws.readyState === WebSocket.OPEN) { app.ws.send(JSON.stringify(obj)); return true; }
    return false;
  }

  function setConn(on) { $('#conn-dot').classList.toggle('on', on); if (!on) { $('#ping').textContent = '–'; $('#ping').className = ''; } }

  function connect() {
    clearTimeout(app.reconnectTimer);
    const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    app.ws = ws;
    ws.onopen = () => {
      if (app.ws !== ws) return;
      app.reconnectDelay = 500;
      app.lostToast = false;
      setConn(true);
      clock.start();
      joinRoom();
    };
    ws.onmessage = (e) => {
      if (app.ws !== ws) return;
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      handle(msg);
    };
    ws.onclose = (e) => {
      if (app.ws !== ws) return;
      app.ws = null;
      clock.reset();
      setConn(false);
      if (e.code === 4000) {
        app.wantRoom = null;
        toast('You opened this room in another tab. This tab is now disconnected.', 6000);
        return;
      }
      if (app.wantRoom) {
        if (app.inRoom && !app.lostToast) { app.lostToast = true; toast('Connection lost. Reconnecting…', 2500); }
        app.reconnectTimer = setTimeout(connect, app.reconnectDelay);
        app.reconnectDelay = Math.min(8000, app.reconnectDelay * 2);
      } else {
        setBusy(false);
      }
    };
    ws.onerror = () => { /* onclose handles it */ };
  }

  function joinRoom() {
    const w = app.wantRoom;
    if (!w) return;
    if (w.mode === 'create' && !app.code) send({ type: 'create', name: app.name, key });
    else send({ type: 'join', room: app.code, name: app.name, key });
  }

  function handle(msg) {
    switch (msg.type) {
      case 'pong': clock.onPong(msg); break;
      case 'joined':
        app.you = msg.you;
        app.code = msg.code;
        enterRoom();
        renderChatHistory(msg.chat || []);
        break;
      case 'state':
        clock.rough(msg.state.serverTime);
        app.st = msg.state;
        render();
        sync();
        break;
      case 'chat': addChat(msg.msg, true); break;
      case 'react': spawnReaction(msg.emoji); break;
      case 'added': toast(`Added “${msg.title}” to the queue`); break;
      case 'error': onServerError(msg); break;
      default:
    }
  }

  function onServerError(msg) {
    if (msg.code === 'room-not-found') {
      app.wantRoom = null;
      if (app.inRoom) leaveToLanding('This room has closed. Start a new one!');
      else showLandingError(msg.text);
      return;
    }
    if (!app.inRoom) { app.wantRoom = null; showLandingError(msg.text); return; }
    toast(msg.text, 4200);
  }

  /* ================================================================ */
  /* YouTube player + sync engine                                     */
  /* ================================================================ */
  const PS = { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 };
  const START_BAND = 0.02;   // start nudging when > 20 ms off
  const STOP_BAND = 0.006;   // stop nudging when < 6 ms off
  let player = null;
  let playerReady = false;
  let ytApi = null;

  const S = {
    seq: null, vid: null,
    startTimer: null, startKey: null,
    seekComp: 0.35,          // learned: how far ahead to seek to land on time after buffering
    cooldownUntil: 0, calibrate: false,
    rate: 1, rateSetAt: 0,
    fine: true,              // custom rates like 1.05 honoured? (auto-detected)
    coarseUp: 1.25, coarseDown: 0.75, ratesOk: true,
    durSentSeq: null, errSeq: null,
    stuckSince: 0, driftAvg: null, lastPlayCall: 0, coarseChecked: false,
    startLead: 0.12,         // learned: how long playVideo() takes to produce sound
    firedKey: null, measureStart: false,
    volume: clamp(Number(store.get('jam.vol') ?? 80) || 0, 0, 100),
    muted: store.get('jam.muted') === '1',
  };

  function loadYTApi() {
    if (ytApi) return ytApi;
    ytApi = new Promise((resolve, reject) => {
      if (window.YT && window.YT.Player) { resolve(); return; }
      window.onYouTubeIframeAPIReady = () => resolve();
      const s = document.createElement('script');
      s.src = 'https://www.youtube.com/iframe_api';
      s.async = true;
      s.onerror = () => { ytApi = null; s.remove(); reject(new Error('yt')); };
      document.head.appendChild(s);
    });
    return ytApi;
  }

  function createPlayer() {
    if (player) return;
    player = new YT.Player('yt-player', {
      width: '100%',
      height: '100%',
      playerVars: {
        autoplay: 0, controls: 0, disablekb: 1, fs: 0, iv_load_policy: 3,
        modestbranding: 1, playsinline: 1, rel: 0, origin: location.origin,
      },
      events: {
        onReady: () => {
          playerReady = true;
          player.setVolume(S.volume);
          if (S.muted) player.mute(); else player.unMute();
          sync();
        },
        onStateChange: (e) => {
          if (e.data === PS.ENDED && isDj() && app.st && app.st.track) send({ type: 'ended', seq: app.st.seq });
          sync();
        },
        onError: (e) => {
          const st = app.st;
          if (!st || !st.track || S.errSeq === st.seq) return;
          S.errSeq = st.seq;
          const code = e.data;
          if (isDj()) send({ type: 'trackError', seq: st.seq, code });
          toast(code === 101 || code === 150
            ? 'This video’s owner blocks playback outside YouTube — skipping.'
            : code === 100 ? 'That video was removed or is private.' : 'This video can’t play here.', 4500);
        },
      },
    });
  }

  const call = (fn, ...args) => { try { return player[fn](...args); } catch { return undefined; } };

  function applyAudio() {
    const isMuted = call('isMuted');
    if (S.muted && !isMuted) call('mute');
    else if (!S.muted && isMuted) call('unMute');
  }

  function setRate(r) {
    if (Math.abs(S.rate - r) < 0.001) return;
    S.rate = r;
    S.rateSetAt = performance.now();
    call('setPlaybackRate', r);
  }

  function computeCoarseRates() {
    const rates = call('getAvailablePlaybackRates') || [];
    const up = rates.filter((r) => r > 1 && r <= 1.5).sort((a, b) => a - b)[0];
    const down = rates.filter((r) => r < 1 && r >= 0.5).sort((a, b) => b - a)[0];
    S.coarseUp = up || 1;
    S.coarseDown = down || 1;
    S.ratesOk = !!(up && down);
  }

  function correctionRate(drift) {
    const ad = Math.abs(drift);
    if (S.fine) {
      const maxD = document.hidden ? 0.05 : 0.25; // background tabs tick slowly: nudge gently
      const d = clamp(Math.round(ad * 20) / 20, 0.05, maxD);
      return drift > 0 ? 1 - d : 1 + d;
    }
    return drift > 0 ? S.coarseDown : S.coarseUp;
  }

  function clearStartTimer() { clearTimeout(S.startTimer); S.startTimer = null; S.startKey = null; }

  function hardSeek(expected, dur) {
    let target = expected + S.seekComp;
    if (dur > 0) target = Math.min(target, dur - 0.25);
    call('seekTo', Math.max(0, target), true);
    setRate(1);
    S.cooldownUntil = performance.now() + 1200;
    S.calibrate = true;
    S.driftAvg = null;
  }

  function setNeedTap(on) {
    $('#tap-audio').hidden = !on;
    // let taps reach YouTube's own play button (needed on iOS)
    $('#screen-shield').classList.toggle('off', on);
  }

  function reportDuration(st) {
    if (S.durSentSeq === st.seq) return;
    const vd = call('getVideoData');
    const d = call('getDuration');
    const sameVideo = vd && typeof vd.video_id === 'string' ? vd.video_id === st.track.id : performance.now() > S.cooldownUntil;
    if (sameVideo && d > 1) {
      S.durSentSeq = st.seq;
      if (!(st.duration > 0)) send({ type: 'duration', seq: st.seq, duration: d });
      // if the server couldn't look the title up, fill it in from the player
      if (vd && vd.title && st.track.title === `YouTube video ${st.track.id}`) send({ type: 'title', seq: st.seq, title: vd.title });
    }
  }

  /**
   * Runs every 100 ms and on every state change. Keeps the local YouTube
   * player locked to the room timeline: small drift is corrected by
   * nudging playback speed (inaudible, pitch preserved), large drift by seeking.
   */
  function sync() {
    if (!playerReady || !app.st) return;
    const st = app.st;

    if (!st.track) {
      clearStartTimer();
      if (S.seq !== st.seq) { S.seq = st.seq; S.vid = null; call('stopVideo'); }
      setNeedTap(false);
      return;
    }

    const t = clock.now();
    const elapsed = (t - st.anchor) / 1000;
    const expected = st.playing ? st.position + elapsed : st.position;
    const preroll = st.playing && elapsed < 0;

    // New track (or same video queued again)
    if (S.seq !== st.seq || S.vid !== st.track.id) {
      S.seq = st.seq;
      S.vid = st.track.id;
      S.durSentSeq = null;
      S.driftAvg = null;
      S.calibrate = false;
      S.cooldownUntil = performance.now() + 1500;
      S.rate = 1;
      S.stuckSince = 0;
      S.coarseChecked = false;
      clearStartTimer();
      if (!st.playing) {
        call('cueVideoById', { videoId: st.track.id, startSeconds: st.position });
      } else if (preroll) {
        call('mute'); // buffer silently, then hold at the start line
        call('loadVideoById', { videoId: st.track.id, startSeconds: st.position });
      } else {
        call('loadVideoById', { videoId: st.track.id, startSeconds: Math.max(0, expected + S.seekComp) });
      }
      return;
    }

    const ps = call('getPlayerState');
    const cur = call('getCurrentTime') || 0;
    const now = performance.now();
    if (ps === PS.PLAYING || ps === PS.PAUSED) reportDuration(st);
    const dur = st.duration || call('getDuration') || 0;

    // ---------- paused ----------
    if (!st.playing) {
      clearStartTimer();
      setNeedTap(false);
      setRate(1);
      applyAudio();
      if (ps === PS.PLAYING || ps === PS.BUFFERING) call('pauseVideo');
      else if (ps === PS.PAUSED && Math.abs(cur - st.position) > 0.15) call('seekTo', st.position, true);
      return;
    }

    // ---------- countdown to a synchronised start ----------
    if (preroll) {
      setNeedTap(false);
      const k = st.seq + ':' + st.anchor;
      if (S.firedKey === k) return; // started a hair early on purpose; let it run
      if (ps === PS.PLAYING) call('pauseVideo');
      else if (ps === PS.PAUSED && Math.abs(cur - st.position) > 0.05) call('seekTo', st.position, true);
      if (S.startKey !== k) {
        clearStartTimer();
        S.startKey = k;
        S.startTimer = setTimeout(() => {
          S.startTimer = null;
          S.firedKey = k;
          S.measureStart = true;
          applyAudio();
          setRate(1);
          call('playVideo');
        }, Math.max(0, -elapsed * 1000 - S.startLead * 1000));
      }
      return;
    }

    if (S.startTimer) { clearTimeout(S.startTimer); S.startTimer = null; }
    applyAudio();

    // track is over; wait for the server to advance
    if (dur > 0 && expected >= dur - 0.05) { setNeedTap(false); return; }

    if (ps === PS.ENDED) {
      if (dur > 0 && expected < dur - 1 && now > S.cooldownUntil) hardSeek(expected, dur);
      return;
    }

    // ---------- should be playing but isn't ----------
    if (ps !== PS.PLAYING) {
      if (ps !== PS.BUFFERING) {
        if (now - S.lastPlayCall > 1000) { S.lastPlayCall = now; call('playVideo'); }
        if (!S.stuckSince) S.stuckSince = now;
        else if (now - S.stuckSince > 2500) setNeedTap(true); // autoplay blocked: needs a tap
        if (Math.abs(cur - expected) > 1 && now > S.cooldownUntil) hardSeek(expected, dur);
      }
      return;
    }
    S.stuckSince = 0;
    setNeedTap(false);

    // ---------- drift correction ----------
    const drift = cur - expected; // + ahead, - behind
    const ad = Math.abs(drift);
    S.driftAvg = S.driftAvg == null ? ad : S.driftAvg * 0.85 + ad * 0.15;
    if (S.measureStart) {
      // learn this device's start-up delay for the next synchronised start
      S.measureStart = false;
      S.startLead = clamp(S.startLead - drift * 0.7, 0, 1);
    }
    if (now < S.cooldownUntil) return;

    if (S.calibrate) {
      // learn how much buffering after a seek costs on this connection
      S.seekComp = clamp(S.seekComp - drift * 0.7, 0.05, 3);
      S.calibrate = false;
    }

    // detect whether the player honoured a fine-grained rate
    if (S.rate !== 1 && S.fine && now - S.rateSetAt > 700) {
      const actual = call('getPlaybackRate');
      if (typeof actual === 'number' && Math.abs(actual - S.rate) > 0.01) {
        S.fine = false;
        computeCoarseRates();
        S.coarseChecked = true;
        S.rate = actual;
        setRate(1);
      }
    }
    if (!S.fine && !S.coarseChecked) { computeCoarseRates(); S.coarseChecked = true; }
    if (S.rate === 1 && now - S.rateSetAt > 700) {
      const actual = call('getPlaybackRate');
      if (typeof actual === 'number' && actual !== 1) call('setPlaybackRate', 1);
    }

    const canNudge = S.fine || (S.ratesOk && !document.hidden);
    const hard = canNudge ? 1.0 : 0.25;

    if (ad > hard) { hardSeek(expected, dur); return; }
    if (!canNudge) return;

    if (S.rate === 1) {
      if (ad > START_BAND) setRate(correctionRate(drift));
    } else if (ad < STOP_BAND || (S.rate > 1 && drift >= 0) || (S.rate < 1 && drift <= 0)) {
      setRate(1);
    }
  }

  /* ================================================================ */
  /* Rendering                                                        */
  /* ================================================================ */
  const isDj = () => !!(app.st && app.you && app.st.djId === app.you);
  let seeking = false;

  function render() {
    const st = app.st;
    if (!st) return;
    const amDj = isDj();
    const dj = st.members.find((m) => m.id === st.djId);
    document.body.classList.toggle('is-dj', amDj);
    document.body.classList.toggle('is-playing', !!(st.track && st.playing));

    $('#room-code').textContent = st.code;
    $('#guest-dj').textContent = dj ? dj.name : 'Nobody';
    $('#empty-screen').hidden = !!st.track;
    $('#seek').disabled = !amDj || !st.track;
    $('#next-btn').disabled = !st.track && !st.queue.length;
    $('#play-btn').disabled = !st.track && !st.queue.length;
    $('#play-btn').setAttribute('aria-label', st.playing ? 'Pause' : 'Play');

    const thumb = $('#now-thumb');
    if (st.track) {
      $('#now-title').textContent = st.track.title;
      $('#now-sub').textContent = `${st.track.author ? st.track.author + ' · ' : ''}requested by ${st.track.addedBy}`;
      const src = `https://i.ytimg.com/vi/${st.track.id}/mqdefault.jpg`;
      if (thumb.getAttribute('src') !== src) thumb.src = src;
      thumb.hidden = false;
      document.title = `${st.track.title} · Jam Room ${st.code}`;
    } else {
      $('#now-title').textContent = 'Nothing on the decks yet';
      $('#now-sub').textContent = st.queue.length ? 'Up next is ready to go' : 'Add a YouTube link to get the party started';
      thumb.hidden = true;
      thumb.removeAttribute('src');
      document.title = `Jam Room ${st.code}`;
    }

    renderQueue(st, amDj);
    renderCrowd(st, amDj);
    updateProgress();
  }

  function iconButton(label, text, onClick) {
    const b = el('button', null, text);
    b.type = 'button';
    b.title = label;
    b.setAttribute('aria-label', label);
    b.addEventListener('click', onClick);
    return b;
  }

  function renderQueue(st, amDj) {
    const list = $('#queue-list');
    list.textContent = '';
    st.queue.forEach((q, i) => {
      const li = el('li', 'q-item');
      li.appendChild(el('span', 'q-num', String(i + 1)));
      const img = el('img', 'q-thumb');
      img.alt = '';
      img.loading = 'lazy';
      img.addEventListener('error', () => { img.style.visibility = 'hidden'; }, { once: true });
      img.src = `https://i.ytimg.com/vi/${q.id}/mqdefault.jpg`;
      li.appendChild(img);
      const meta = el('div', 'q-meta');
      meta.appendChild(el('div', 'q-title', q.title));
      meta.appendChild(el('div', 'q-by', `added by ${q.addedBy}`));
      li.appendChild(meta);
      const actions = el('div', 'q-actions');
      if (amDj) {
        actions.appendChild(iconButton('Play now', '▶', () => send({ type: 'playNow', uid: q.uid })));
        if (i > 0) actions.appendChild(iconButton('Move up', '↑', () => send({ type: 'move', uid: q.uid, dir: 'up' })));
      }
      if (amDj || q.addedById === app.you) actions.appendChild(iconButton('Remove', '✕', () => send({ type: 'remove', uid: q.uid })));
      li.appendChild(actions);
      list.appendChild(li);
    });
    $('#queue-empty').hidden = st.queue.length > 0;
    $('#q-count').textContent = st.queue.length;
  }

  function renderCrowd(st, amDj) {
    const list = $('#crowd-list');
    list.textContent = '';
    const members = [...st.members].sort((a, b) => (b.id === st.djId) - (a.id === st.djId));
    for (const m of members) {
      const li = el('li', 'c-item' + (m.online ? '' : ' offline'));
      const av = el('div', 'avatar', (m.name.trim()[0] || '?').toUpperCase());
      av.style.background = colorFor(m.id);
      li.appendChild(av);
      li.appendChild(el('div', 'c-name', m.name + (m.online ? '' : ' (reconnecting)')));
      if (m.id === st.djId) li.appendChild(el('span', 'c-tag', '🎧 DJ'));
      if (m.id === app.you) li.appendChild(el('span', 'c-tag you', 'You'));
      if (amDj && m.id !== app.you) {
        const b = el('button', 'btn btn-small', 'Pass aux');
        b.type = 'button';
        b.addEventListener('click', () => send({ type: 'setDj', id: m.id }));
        li.appendChild(b);
      }
      list.appendChild(li);
    }
    $('#m-count').textContent = st.members.filter((m) => m.online).length;
  }

  function updateProgress() {
    const st = app.st;
    const seek = $('#seek');
    if (!st || !st.track) {
      $('#t-cur').textContent = '0:00';
      $('#t-dur').textContent = '0:00';
      if (!seeking) { seek.value = 0; seek.style.setProperty('--p', '0%'); }
      $('#drift').textContent = '–';
      $('#drift').className = '';
      return;
    }
    let dur = st.duration || 0;
    if (!dur && playerReady) {
      const vd = call('getVideoData');
      if (!vd || typeof vd.video_id !== 'string' || vd.video_id === st.track.id) dur = call('getDuration') || 0;
    }
    let pos = st.playing ? st.position + Math.max(0, clock.now() - st.anchor) / 1000 : st.position;
    if (dur) pos = Math.min(pos, dur);
    if (!seeking) {
      $('#t-cur').textContent = fmt(pos);
      const v = dur ? Math.round((pos / dur) * 1000) : 0;
      seek.value = v;
      seek.style.setProperty('--p', v / 10 + '%');
    }
    $('#t-dur').textContent = dur ? fmt(dur) : '–:––';

    const d = $('#drift');
    const playingNow = playerReady && st.playing && call('getPlayerState') === PS.PLAYING;
    if (playingNow && S.driftAvg != null) {
      const ms = Math.round(S.driftAvg * 1000);
      d.textContent = ms + 'ms';
      d.className = ms <= 50 ? 'good' : ms <= 150 ? 'ok' : 'bad';
    } else {
      d.textContent = '–';
      d.className = '';
    }
  }

  /* ================================================================ */
  /* Chat & reactions                                                 */
  /* ================================================================ */
  function addChat(m, live) {
    const list = $('#chat-list');
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
    const row = el('div', 'chat-msg' + (m.system ? ' system' : '') + (m.from && m.from === app.you ? ' mine' : ''));
    if (!m.system) row.appendChild(el('b', null, m.name));
    row.appendChild(el('span', null, m.text));
    list.appendChild(row);
    while (list.children.length > 200) list.firstChild.remove();
    if (nearBottom || !live) list.scrollTop = list.scrollHeight;
    if (live && !m.system && app.activeTab !== 'chat' && m.from !== app.you) {
      app.unread++;
      const b = $('#chat-badge');
      b.textContent = app.unread > 9 ? '9+' : app.unread;
      b.hidden = false;
    }
  }

  function renderChatHistory(items) {
    $('#chat-list').textContent = '';
    items.forEach((m) => addChat(m, false));
  }

  function spawnReaction(emoji) {
    if (!REACTIONS.includes(emoji)) return;
    const layer = $('#reactions-layer');
    if (layer.childElementCount > 40) return;
    const s = el('span', 'float-emoji', emoji);
    s.style.left = (6 + Math.random() * 86) + '%';
    s.style.fontSize = (26 + Math.random() * 22) + 'px';
    s.style.setProperty('--dx', (Math.random() * 120 - 60) + 'px');
    s.style.setProperty('--rot', (Math.random() * 60 - 30) + 'deg');
    s.style.setProperty('--dur', (2.2 + Math.random() * 1.2) + 's');
    s.addEventListener('animationend', () => s.remove());
    layer.appendChild(s);
  }

  /* ================================================================ */
  /* Screens                                                          */
  /* ================================================================ */
  function setBusy(on) {
    for (const b of document.querySelectorAll('#create-btn, #join-btn, #join-form button')) b.disabled = on;
  }

  function showLandingError(text) {
    setBusy(false);
    const e = $('#landing-error');
    e.textContent = text;
    e.hidden = false;
  }

  function getName() {
    let name = $('#name-input').value.trim().slice(0, 24);
    if (!name) {
      name = `${FUN_NAMES[Math.floor(Math.random() * FUN_NAMES.length)]} ${FUN_NOUNS[Math.floor(Math.random() * FUN_NOUNS.length)]}`;
      $('#name-input').value = name;
    }
    store.set('jam.name', name);
    return name;
  }

  function start(mode, code) {
    $('#landing-error').hidden = true;
    app.name = getName();
    app.wantRoom = { mode };
    app.code = code || null;
    setBusy(true);
    loadYTApi().catch(() => {});
    if (app.ws && app.ws.readyState === WebSocket.OPEN) joinRoom();
    else if (!app.ws) connect();
  }

  function enterRoom() {
    if (app.inRoom) return;
    app.inRoom = true;
    setBusy(false);
    $('#landing').hidden = true;
    $('#room').hidden = false;
    history.replaceState(null, '', '/r/' + app.code);
    window.scrollTo(0, 0);
    loadYTApi().then(createPlayer).catch(() => {
      toast('Couldn’t load the YouTube player. Check your connection or disable content blockers, then reload.', 8000);
    });
  }

  function leaveToLanding(errorText) {
    app.inRoom = false;
    app.st = null;
    app.code = null;
    S.seq = null;
    S.vid = null;
    clearStartTimer();
    if (playerReady) call('stopVideo');
    document.body.classList.remove('is-dj', 'is-playing');
    $('#room').hidden = true;
    $('#landing').hidden = false;
    $('#invite-block').hidden = true;
    $('#create-block').hidden = false;
    history.replaceState(null, '', '/');
    document.title = 'Disco Jam Room';
    if (errorText) showLandingError(errorText);
  }

  /* ================================================================ */
  /* YouTube link parsing                                             */
  /* ================================================================ */
  function parseVideoId(input) {
    const s = input.trim();
    if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
    let u;
    try { u = new URL(/^[a-z]+:\/\//i.test(s) ? s : 'https://' + s); } catch { return null; }
    const host = u.hostname.toLowerCase().replace(/^(www\.|m\.|music\.)/, '');
    let id = null;
    if (host === 'youtu.be') id = u.pathname.split('/')[1];
    else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      if (u.pathname === '/watch') id = u.searchParams.get('v');
      else {
        const m = u.pathname.match(/^\/(?:embed|shorts|live|v)\/([^/?#]+)/);
        if (m) id = m[1];
      }
    }
    return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
  }

  /* ================================================================ */
  /* Wiring                                                           */
  /* ================================================================ */
  $('#now-thumb').addEventListener('error', (e) => { e.target.hidden = true; });
  $('#name-input').value = store.get('jam.name') || '';

  if (inviteCode) {
    $('#create-block').hidden = true;
    $('#invite-block').hidden = false;
    $('#invite-code').textContent = inviteCode;
  }

  $('#create-btn').addEventListener('click', () => start('create'));
  $('#join-btn').addEventListener('click', () => start('join', inviteCode));
  $('#join-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const code = $('#code-input').value.trim().toUpperCase();
    if (!/^[A-Z0-9]{4,8}$/.test(code)) { showLandingError('Room codes are 6 letters/numbers, like K7M2QX.'); return; }
    start('join', code);
  });
  $('#name-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); (inviteCode ? $('#join-btn') : $('#create-btn')).click(); }
  });

  $('#copy-btn').addEventListener('click', async () => {
    const url = `${location.origin}/r/${app.code}`;
    if (navigator.share && window.matchMedia('(pointer: coarse)').matches) {
      try { await navigator.share({ title: 'Join my Jam Room 🪩', text: 'Come jam with me!', url }); return; }
      catch (err) { if (err && err.name === 'AbortError') return; }
    }
    try { await navigator.clipboard.writeText(url); toast('Invite link copied! Send it to your friends 🪩'); }
    catch { window.prompt('Copy this invite link:', url); }
  });

  $('#play-btn').addEventListener('click', () => send({ type: app.st && app.st.playing ? 'pause' : 'play' }));
  $('#next-btn').addEventListener('click', () => send({ type: 'next' }));

  const seekEl = $('#seek');
  seekEl.addEventListener('input', () => {
    seeking = true;
    const st = app.st;
    const dur = (st && st.duration) || (playerReady && call('getDuration')) || 0;
    $('#t-cur').textContent = fmt((seekEl.value / 1000) * dur);
    seekEl.style.setProperty('--p', seekEl.value / 10 + '%');
  });
  seekEl.addEventListener('change', () => {
    const st = app.st;
    const dur = (st && st.duration) || (playerReady && call('getDuration')) || 0;
    if (dur > 0 && isDj()) send({ type: 'seek', position: (seekEl.value / 1000) * dur });
    seeking = false;
  });

  const volEl = $('#vol');
  volEl.value = S.volume;
  volEl.style.setProperty('--p', S.volume + '%');
  $('#mute-btn').textContent = S.muted ? '🔇' : '🔊';
  volEl.addEventListener('input', () => {
    S.volume = Number(volEl.value);
    volEl.style.setProperty('--p', S.volume + '%');
    store.set('jam.vol', String(S.volume));
    if (playerReady) call('setVolume', S.volume);
    if (S.muted && S.volume > 0) { S.muted = false; store.set('jam.muted', '0'); $('#mute-btn').textContent = '🔊'; if (playerReady) applyAudio(); }
  });
  $('#mute-btn').addEventListener('click', () => {
    S.muted = !S.muted;
    store.set('jam.muted', S.muted ? '1' : '0');
    $('#mute-btn').textContent = S.muted ? '🔇' : '🔊';
    if (playerReady) applyAudio();
  });

  $('#tap-audio').addEventListener('click', () => {
    if (!playerReady) return;
    applyAudio();
    call('playVideo');
    S.stuckSince = 0;
    setNeedTap(false);
  });

  let lastReact = -Infinity;
  $('#react-bar').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-emoji]');
    if (!b) return;
    const t = performance.now();
    if (t - lastReact < 200) return;
    lastReact = t;
    send({ type: 'react', emoji: b.dataset.emoji });
  });

  let lastAdd = -Infinity;
  $('#add-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#add-input');
    const val = input.value.trim();
    if (!val) return;
    const id = parseVideoId(val);
    if (!id) {
      window.open('https://www.youtube.com/results?search_query=' + encodeURIComponent(val), '_blank', 'noopener');
      toast('Opened YouTube search in a new tab. Copy a video link and paste it here.', 5000);
      return;
    }
    const t = performance.now();
    if (t - lastAdd < 800) return;
    lastAdd = t;
    if (send({ type: 'add', videoId: id })) input.value = '';
    else toast('Not connected right now. Try again in a second.');
  });

  $('#chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#chat-input');
    const text = input.value.trim();
    if (!text) return;
    if (send({ type: 'chat', text })) input.value = '';
  });

  for (const tab of document.querySelectorAll('.tab')) {
    tab.addEventListener('click', () => {
      app.activeTab = tab.dataset.tab;
      for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t === tab);
      for (const p of document.querySelectorAll('.tab-panel')) p.hidden = p.id !== 'tab-' + app.activeTab;
      if (app.activeTab === 'chat') {
        app.unread = 0;
        $('#chat-badge').hidden = true;
        const list = $('#chat-list');
        list.scrollTop = list.scrollHeight;
        $('#chat-input').focus({ preventScroll: true });
      }
    });
  }

  // Space toggles play/pause for the DJ (when not typing)
  document.addEventListener('keydown', (e) => {
    if (e.code !== 'Space' || !app.inRoom || !isDj()) return;
    const tag = (document.activeElement && document.activeElement.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'BUTTON') return;
    e.preventDefault();
    $('#play-btn').click();
  });

  // Re-sync instantly when a backgrounded tab comes back
  document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });

  setInterval(sync, 100);
  setInterval(updateProgress, 250);
  loadYTApi().catch(() => {}); // warm up the YouTube API while the user types their name
})();
