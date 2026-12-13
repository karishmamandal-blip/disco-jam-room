# 🪩 Disco Jam Room

Start a room, share the link, and everyone listens to the same YouTube track at the same moment. No sign-up, no accounts.

- **One DJ, everyone else listens.** The DJ plays, pauses, seeks, skips and reorders. Anyone can add tracks to the queue.
- **Pass the aux.** The DJ can hand control to anyone in the crowd. If the DJ leaves, someone else takes over automatically.
- **Live crowd.** Chat, floating emoji reactions, and a list of who's online.
- **Tight sync.** Each listener's player locks to a shared room clock. The *Sync* meter in the top bar shows how far your playback is from it.

## Run it locally

Requires Node.js 18 or newer.

```bash
npm install
npm start
# open http://localhost:3000
```

To try it with friends on the same Wi-Fi, have them open `http://<your-computer's-LAN-IP>:3000`.

## Deploy it (so friends anywhere can join)

The server keeps a WebSocket open to every listener, so it needs a host that runs a **long-lived Node process**. Any of these work:

| Host | Setup |
|---|---|
| **Render** | New → Web Service → connect the repo. Build: `npm install`. Start: `npm start`. |
| **Railway** | New project → deploy from repo. It detects `npm start` automatically. |
| **Fly.io** | `fly launch`, then `fly deploy`. |
| **Any VPS** | `npm install && PORT=80 npm start` (or run it behind nginx/Caddy for HTTPS). |

Vercel and Netlify *serverless functions* won't work, because they can't keep WebSockets open.

Pick the server region closest to most of your friends (e.g. Mumbai/Singapore for India). That keeps ping low and makes play/pause feel instant.

The app reads the `PORT` environment variable and serves a health check at `/health`.

## How the sync works

1. **Shared clock.** Every 2 seconds each browser exchanges NTP-style pings with the server. It keeps the sample with the lowest round-trip time and uses it to estimate the server clock to within a few milliseconds.
2. **One timeline.** The server stores `{ position, anchor }`, meaning "the track was at `position` seconds at server time `anchor`". Every listener computes the same expected position from that, so network latency doesn't push anyone behind.
3. **Synchronised starts.** Play, seek and new tracks are scheduled slightly in the future (0.3 s, or 1.5 s for a new track so it can buffer first). Everyone starts on the same beat, and each device learns its own start-up delay so it fires a little early.
4. **Continuous correction.** Ten times a second, each player compares where it is with where it should be:
   - more than 20 ms off: it speeds up or slows down by 5–25% until it's back within 6 ms. YouTube preserves pitch, so this is barely noticeable.
   - more than 1 s off (after a stall or a slow connection): it seeks, and learns how much to seek ahead on that connection.

### What "under 50 ms" means here

Measured in testing with a simulated YouTube player that has realistic buffering delays and random network stalls:

- **Steady state:** listeners hold within ~2–20 ms of each other. That's well under 50 ms, and well under what ears can detect across separate rooms.
- **Right after play, seek, skip or a network stall:** players are briefly 100–400 ms apart, then converge in about 1–2 seconds.

Things no web app can fix:

- **Bluetooth headphones and speakers** add their own 100–300 ms of audio delay. Wired audio or device speakers sync best.
- **YouTube buffering** on a slow connection causes stalls. The app recovers automatically.
- **Button-to-sound delay** (how fast everyone reacts when the DJ presses play) depends on your distance from the server. It's roughly one ping plus 0.3 s, and it's the same for everyone, so you stay in sync.

## Notes & limits

- Paste YouTube links (`youtube.com/watch?v=…`, `youtu.be/…`, Shorts, Music links). If you type words instead, the app opens a YouTube search in a new tab so you can copy a link. In-app search would need a YouTube Data API key.
- Some videos have embedding disabled by their owner. The app rejects them when they're added, or skips them automatically if the player refuses them.
- Browsers block sound until you interact with a page. Joining requires one click, and if a phone still blocks audio, a "Tap to hear the music" button appears.
- Rooms live in server memory. They close 10 minutes after the last person leaves, and restarting the server clears them. Up to 50 people per room and 200 tracks in the queue.
- Each person's volume and mute are local to them.
- The video stays visible, as YouTube's terms require.

## Project layout

```
server.js          HTTP + WebSocket server, rooms, timeline, queue
public/index.html  markup
public/style.css   retro disco theme
public/app.js      clock sync, YouTube player control, drift correction, UI
public/fonts/      Poppins (self-hosted, SIL Open Font License)
test/sync-test.js  end-to-end protocol test (npm test)
```
