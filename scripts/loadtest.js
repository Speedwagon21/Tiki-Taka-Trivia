#!/usr/bin/env node
/* Load test: N simulated players play full group matches (rooms of 4) against a running game server.
     node scripts/loadtest.js --url ws://127.0.0.1:8787/ws --players 400
   Each player connects, the room's host creates a simulated SOL room (no database, no wallet needed),
   three join, the host starts, and everyone answers each question at a random moment.
   Reports connection failures, drops, and how long the server takes to answer:
     - join:    "join" sent -> the room update that shows the player seated
     - answer:  "answer" sent -> the server's "answered" echo for that player
     - lag:     how late each question arrives (its time limit minus the time left when it lands)
   Point it at a local server (`npx wrangler dev`, or `node server/index.js` with CRYPTO_STAKES=1), not the
   live game: it opens many sockets and plays real matches. Each player sends a made-up cf-connecting-ip
   so the per-address limit (20) doesn't stop the test; that only works where the server trusts the header.
   --coins signs every player up first (password hashing is the heaviest thing the server does) and plays
   10 Gold Coin rooms, so stakes, wins and balance updates all go through the database. */
const WebSocket = require("ws");

const arg = (name, dflt) => { const i = process.argv.indexOf("--" + name); return i > 0 ? process.argv[i + 1] : dflt; };
const URL = arg("url", "ws://127.0.0.1:8787/ws");
const PLAYERS = Math.max(4, Number(arg("players", 100)));
const RAMP_MS = Number(arg("ramp", 5000));            // spread the connections over this long
const ROOM = 4;
const COINS = process.argv.includes("--coins");      // sign every player up and play Gold Coin rooms (needs DATABASE_URL)
const RUN = Math.random().toString(36).slice(2, 8);   // fresh player ids each run: the server keeps old seats for reconnects

const stats = { connected: 0, refused: 0, dropped: 0, errors: [], matches: 0, join: [], answer: [], lag: [], signup: [] };
const wallet = i => (String(i).padStart(4, "0") + "1".repeat(40)).slice(0, 44).replace(/0/g, "2");
const pct = (a, p) => { if (!a.length) return "-"; const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]); };

function player(i) {
  return new Promise(resolve => {
    const ws = new WebSocket(URL, { headers: { "cf-connecting-ip": `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}` } });
    const p = { i, ws, inbox: [], waiters: [], done: false, send: m => ws.readyState === 1 && ws.send(JSON.stringify(m)) };
    p.next = (pred, ms = 60000, label = "a reply") => new Promise((res, rej) => {
      const hit = p.inbox.findIndex(pred);
      if (hit >= 0) return res(p.inbox.splice(hit, 1)[0]);
      const t = setTimeout(() => rej(new Error("timed out waiting for " + label)), ms);
      p.waiters.push({ pred, res: m => { clearTimeout(t); res(m); } });
    });
    ws.on("message", raw => {
      const m = JSON.parse(raw);
      if (m.type === "room" && m.you) p.you = m.you;      // this player's id in the room
      const w = p.waiters.findIndex(x => x.pred(m));
      if (w >= 0) p.waiters.splice(w, 1)[0].res(m); else p.inbox.push(m);
      if (p.inbox.length > 200) p.inbox.splice(0, 100);
    });
    ws.on("open", () => { stats.connected++; p.send({ type: "hello", key: `${RUN}x${String(i).padStart(7, "0")}`.padEnd(16, "0") }); resolve(p); });
    ws.on("unexpected-response", (_, res) => { stats.refused++; resolve(null); });
    ws.on("error", err => { if (ws.readyState !== 1) { stats.refused++; resolve(null); } });
    ws.on("close", () => { if (!p.done) stats.dropped++; });
  });
}

async function signUp(p) {
  const t = Date.now();
  p.send({ type: "register", username: `lt${RUN}${p.i}`, password: "loadtest-password", acceptTerms: true });
  const r = await p.next(m => (m.type === "account" && m.token) || (m.type === "error" && m.about === "auth"), 120000, "sign-up");
  if (r.type === "error") throw new Error("sign-up refused: " + r.message);
  stats.signup.push(Date.now() - t);
}

async function playRoom(group) {
  const [host, ...guests] = group;
  await Promise.all(group.map(p => p.next(m => m.type === "hello", 60000, "hello")));
  if (COINS) await Promise.all(group.map(signUp));
  const stake = COINS ? { stake: 10, currency: "GC" } : { stake: 0.01, currency: "SOL" };
  host.send({ type: "create", name: "P" + host.i, wallet: wallet(host.i), ...stake });
  const room = await host.next(m => m.type === "room" || m.type === "error", 60000, "the new room");
  if (room.type === "error") throw new Error("create refused: " + room.message);
  await Promise.all(guests.map(async g => {
    const t = Date.now();
    g.send({ type: "join", name: "P" + g.i, wallet: wallet(g.i), code: room.code });   // coin rooms take the stake from the account
    const seated = await g.next(m => (m.type === "room" && m.players.some(x => x.name === "P" + g.i)) || m.type === "error", 60000, "a seat");
    if (seated.type === "error") throw new Error("join refused: " + seated.message);
    stats.join.push(Date.now() - t);
  }));
  await host.next(m => m.type === "room" && m.players.length === ROOM, 60000, "a full room");
  host.send({ type: "start" });
  for (let q = 0; q < 3; q++) {
    await Promise.all(group.map(async p => {
      const msg = await p.next(m => m.type === "question" && m.index === q, 60000, "question " + (q + 1));
      stats.lag.push(msg.durationMs - msg.timeLeftMs);
      await new Promise(r => setTimeout(r, 1500 + Math.random() * 5000));       // thinking time
      const t = Date.now();
      p.send({ type: "answer", index: q, choice: Math.floor(Math.random() * 4) });
      await p.next(m => m.type === "answered" && m.index === q && m.id === p.you, 60000, "the answer echo");
      stats.answer.push(Date.now() - t);
    }));
  }
  await Promise.all(group.map(p => p.next(m => m.type === "results", 60000, "the results")));
  stats.matches++;
}

(async () => {
  const t0 = Date.now();
  const players = await Promise.all(Array.from({ length: PLAYERS }, (_, i) =>
    new Promise(r => setTimeout(r, (i / PLAYERS) * RAMP_MS)).then(() => player(i))));
  const live = players.filter(Boolean);
  const rooms = [];
  for (let i = 0; i + ROOM <= live.length; i += ROOM) rooms.push(live.slice(i, i + ROOM));
  const results = await Promise.allSettled(rooms.map(playRoom));
  results.filter(r => r.status === "rejected").forEach(r => stats.errors.push(r.reason.message));
  const count = {}; stats.errors.forEach(e => { count[e] = (count[e] || 0) + 1; });
  live.forEach(p => { p.done = true; p.ws.close(); });
  const failed = results.filter(r => r.status === "rejected").length;
  console.log(JSON.stringify({
    players: PLAYERS, connected: stats.connected, refused: stats.refused, droppedMidGame: stats.dropped,
    rooms: rooms.length, matchesFinished: stats.matches, roomsFailed: failed,
    ...(COINS ? { signupMs: { p50: pct(stats.signup, 0.5), p95: pct(stats.signup, 0.95), max: pct(stats.signup, 1) } } : {}),
    joinMs: { p50: pct(stats.join, 0.5), p95: pct(stats.join, 0.95), max: pct(stats.join, 1) },
    answerEchoMs: { p50: pct(stats.answer, 0.5), p95: pct(stats.answer, 0.95), max: pct(stats.answer, 1) },
    questionLagMs: { p50: pct(stats.lag, 0.5), p95: pct(stats.lag, 0.95), max: pct(stats.lag, 1) },
    errors: count, seconds: Math.round((Date.now() - t0) / 1000)
  }));
  process.exit(0);
})();
