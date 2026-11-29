/* Runs the Cloudflare Lobby Durable Object (worker/lobby.js) in Node against a small stand-in for the
   Workers WebSocketPair API, and plays a two-player match through it. No database: simulated stakes. */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createHub } = require("../server/hub.js");

/* ----- minimal Workers runtime stand-ins ----- */
class FakeSocket {
  constructor() { this.listeners = {}; this.peer = null; this.closed = false; }
  accept() {}
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  emit(type, event) { (this.listeners[type] || []).forEach(fn => fn(event)); }
  send(data) { if (this.closed) throw new Error("closed"); queueMicrotask(() => this.peer.emit("message", { data })); }
  close() {
    if (this.closed) return;
    this.closed = true;
    queueMicrotask(() => { if (!this.peer.closed) { this.peer.closed = true; this.peer.emit("close", {}); } });
  }
}
globalThis.WebSocketPair = function () {
  const a = new FakeSocket(), b = new FakeSocket();
  a.peer = b; b.peer = a;
  return { 0: a, 1: b };
};
const RealResponse = globalThis.Response;
globalThis.Response = class extends RealResponse {
  constructor(body, init = {}) {
    const { status, webSocket, ...rest } = init;
    super(body, status === 101 ? rest : init);   // Node's Response refuses status 101
    if (status === 101) { Object.defineProperty(this, "status", { value: 101 }); this.webSocket = webSocket; }
  }
};

const { Lobby } = await import("../worker/lobby.js");
const FAST = { questionMs: 400, revealMs: 60, countdownMs: 30, graceMs: 200 };
const WALLET_A = "7xQ9" + "a".repeat(40);
const WALLET_B = "9bQ7" + "b".repeat(40);
const HOST = "tiki-taka-trivia.example.workers.dev";

async function makeLobby() {
  const lobby = new Lobby({}, {});
  await lobby.setup();                       // no DATABASE_URL or ESCROW_SECRET: no accounts, simulated stakes
  lobby.hub.manager.shutdown();
  lobby.hub = createHub(FAST);               // the same hub, with short clocks so the test runs fast
  return lobby;
}

async function connect(lobby, key, headers = {}) {
  const res = await lobby.fetch(new Request(`https://${HOST}/ws`, { headers: { Upgrade: "websocket", Host: HOST, ...headers } }));
  if (res.status !== 101) return res;
  const ws = res.webSocket, inbox = [], waiters = [];
  ws.addEventListener("message", e => {
    const m = JSON.parse(e.data);
    inbox.push(m);
    for (let i = waiters.length - 1; i >= 0; i--) if (waiters[i].match(m)) { m._used = true; waiters[i].resolve(m); waiters.splice(i, 1); }
  });
  const c = {
    ws,
    send: m => ws.send(JSON.stringify(m)),
    next(type, pred = () => true, ms = 3000) {
      const match = m => m.type === type && !m._used && pred(m);
      const found = inbox.find(match);
      if (found) { found._used = true; return Promise.resolve(found); }
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("timed out waiting for " + type)), ms);
        waiters.push({ match, resolve: m => { clearTimeout(t); resolve(m); } });
      });
    }
  };
  c.send({ type: "hello", key: key.padEnd(16, "0") });
  await c.next("hello");
  return c;
}

test("non-WebSocket requests are refused, other sites can't open a socket", async () => {
  const lobby = await makeLobby();
  assert.equal((await lobby.fetch(new Request(`https://${HOST}/ws`))).status, 426);
  const res = await connect(lobby, "evil-key", { Origin: "https://evil.example" });
  assert.equal(res.status, 403);
  lobby.hub.manager.shutdown();
});

test("two players create, join and finish a match through the Durable Object", async () => {
  const lobby = await makeLobby();
  const host = await connect(lobby, "host-key-123", { Origin: `https://${HOST}` });
  const guest = await connect(lobby, "guest-key-456");

  host.send({ type: "create", name: "Ana", wallet: WALLET_A, stake: 1, currency: "USDC" });
  const created = await host.next("room");
  assert.equal(created.code.length, 5);

  guest.send({ type: "lookup", code: created.code });
  assert.equal((await guest.next("lookup")).room.host, "Ana");

  guest.send({ type: "join", code: created.code, name: "Ben", wallet: WALLET_B });
  await host.next("room", m => m.players.length === 2);

  host.send({ type: "start" });
  for (let i = 0; i < 3; i++) {
    await host.next("question", m => m.index === i);
    host.send({ type: "answer", index: i, choice: 0 });
    guest.send({ type: "answer", index: i, choice: 1 });
  }
  const results = await host.next("results", () => true, 10000);
  assert.equal(results.pot, 2);

  // a dropped socket is noticed by the room
  guest.ws.close();
  await new Promise(r => setTimeout(r, 20));
  const seat = lobby.hub.manager.find("guest-key-456".padEnd(16, "0"));
  assert.ok(!seat || seat.player.connected === false);
  lobby.hub.manager.shutdown();
});
