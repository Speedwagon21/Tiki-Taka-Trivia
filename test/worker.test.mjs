/* Runs the Cloudflare Worker + Lobby Durable Object in Node against a small stand-in for
   the Workers WebSocketPair API, and plays a two-player match through it. */
import test from "node:test";
import assert from "node:assert/strict";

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
    queueMicrotask(() => { this.peer.closed = true; this.peer.emit("close", {}); });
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

const worker = await import("../worker/index.js");
const { Lobby } = worker;
const { RoomManager } = await import("../server/game.js");
const { createHub } = await import("../server/protocol.js");
const FAST = { questionMs: 400, revealMs: 60, countdownMs: 30, graceMs: 200 };

function makeEnv() {
  const lobby = new Lobby({}, {});
  lobby.manager = new RoomManager(FAST);          // short clocks so the test runs fast
  lobby.hub = createHub(lobby.manager);
  return {
    LOBBY: { idFromName: () => "main", get: () => lobby },
    ASSETS: { fetch: () => new Response("asset") }
  };
}

async function connect(env, key) {
  const res = await worker.default.fetch(
    new Request("https://x/ws", { headers: { Upgrade: "websocket" } }), env);
  assert.equal(res.status, 101);
  const ws = res.webSocket;
  const inbox = [];
  const waiters = [];
  ws.addEventListener("message", e => {
    const m = JSON.parse(e.data);
    inbox.push(m);
    for (let i = waiters.length - 1; i >= 0; i--) if (waiters[i].match(m)) { waiters[i].resolve(m); waiters.splice(i, 1); }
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
        waiters.push({ match, resolve: m => { clearTimeout(t); m._used = true; resolve(m); } });
      });
    }
  };
  c.send({ type: "hello", key });
  await c.next("hello");
  return c;
}

const WALLET_A = "7xQ9" + "a".repeat(40);
const WALLET_B = "9bQ7" + "b".repeat(40);

test("non-/ws paths go to static assets, /healthz answers ok", async () => {
  const env = makeEnv();
  assert.equal(await (await worker.default.fetch(new Request("https://x/"), env)).text(), "asset");
  assert.equal(await (await worker.default.fetch(new Request("https://x/healthz"), env)).text(), "ok");
  assert.equal((await worker.default.fetch(new Request("https://x/ws"), env)).status, 426);
});

test("two players create, join and finish a match through the Durable Object", async () => {
  const env = makeEnv();
  const a = await connect(env, "player-aaaa");
  const b = await connect(env, "player-bbbb");

  a.send({ type: "create", name: "Ana", wallet: WALLET_A, stake: 1, currency: "SOL" });
  const state = await a.next("room");
  const code = state.code;
  assert.match(code, /^[A-Z2-9]{5}$/);

  b.send({ type: "lookup", code });
  const look = await b.next("lookup");
  assert.equal(look.room.host, "Ana");

  b.send({ type: "join", name: "Ben", wallet: WALLET_B, code });
  await a.next("room", m => m.players.length === 2);

  a.send({ type: "start" });
  await a.next("countdown");
  await a.next("question");
  const results = await a.next("results", () => true, 10000);
  assert.ok(results);

  // dropping a socket is noticed by the room
  b.ws.close();
  await new Promise(r => setTimeout(r, 20));
  const env2Lobby = env.LOBBY.get();
  const entry = env2Lobby.manager.find("player-bbbb");
  assert.ok(entry && entry.player.connected === false);
  env2Lobby.manager.shutdown();
});
