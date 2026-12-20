/* The Lobby Durable Object: one instance runs the whole game, like the single Node process did.
   Rooms, clocks and scores live in its memory; accounts and coins live in Postgres (DATABASE_URL).
   Sockets are accepted without hibernation on purpose, so that memory stays put while anyone is connected. */
import { createHub } from "../server/hub.js";

/* Wraps a Workers WebSocket in the small `ws`-style interface server/hub.js expects */
export function adaptSocket(sock) {
  const handlers = { message: [], close: [], pong: [] };
  let closed = false;
  const ws = {
    readyState: 1,
    isAlive: true,
    on(event, fn) { (handlers[event] ||= []).push(fn); },
    send(text) { if (ws.readyState === 1) sock.send(text); },
    close(code, reason) { try { sock.close(code, reason); } catch { /* already closed */ } finish(); },
    terminate() { ws.close(1001, "Gone"); },
    // Cloudflare answers protocol pings itself and reports a dead connection as a close, so nothing to do here
    ping() { ws.isAlive = true; }
  };
  function finish() {
    if (closed) return;
    closed = true;
    ws.readyState = 3;
    handlers.close.forEach(fn => fn());
  }
  sock.addEventListener("message", e => {
    if (typeof e.data === "string" && e.data.length <= 4096) handlers.message.forEach(fn => fn(e.data));
  });
  sock.addEventListener("close", () => { finish(); try { sock.close(1000, "Bye"); } catch { /* already closed */ } });
  sock.addEventListener("error", finish);
  return ws;
}

export class Lobby {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.hub = null;
    this.ready = null;
  }

  // Connects to the database and the escrow once, on the first request
  setup() {
    if (!this.ready) {
      this.ready = (async () => {
        const env = this.env;
        // The game reads its settings from process.env (as on Node); copy the Worker's text settings there
        for (const [k, v] of Object.entries(env)) if (typeof v === "string" && process.env[k] === undefined) process.env[k] = v;
        let coins = null, escrow = null;
        if (env.DATABASE_URL) {
          const { default: pg } = await import("pg");
          const { createCoins } = await import("../server/coins.js");
          coins = await createCoins(new pg.Pool({ connectionString: env.DATABASE_URL, max: 5 }));
        }
        if (env.ESCROW_SECRET) {
          const { createEscrow } = await import("../server/escrow.js");
          escrow = createEscrow({ secret: env.ESCROW_SECRET, rpcUrl: env.SOLANA_RPC || undefined, usdcMint: env.USDC_MINT || undefined });
        }
        this.hub = createHub({ cryptoStakes: env.CRYPTO_STAKES === "1", redemption: env.REDEMPTION === "1" }, {}, escrow, coins);
        console.log(`Lobby ready: ${coins ? "accounts and coins on" : "no DATABASE_URL, no accounts"}, ${escrow ? "escrow on" : "stakes simulated"}`);
      })().catch(err => { this.ready = null; throw err; });   // let the next request try again
    }
    return this.ready;
  }

  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
    try { await this.setup(); }
    catch (err) { console.error("Lobby setup failed:", err); return new Response("The game is starting up. Try again in a moment.", { status: 503 }); }
    const req = { headers: Object.fromEntries(request.headers), socket: { remoteAddress: null } };
    if (!this.hub.canConnect(req, request.headers.get("Origin"))) return new Response("Too many connections", { status: 403 });
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    this.hub.connect(adaptSocket(server), req);
    return new Response(null, { status: 101, webSocket: client });
  }
}
