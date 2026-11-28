/* Cloudflare entry point.
   - /ws      -> the Lobby Durable Object, which holds every room in memory (like the single Node instance)
   - /healthz -> "ok"
   - anything else -> the static front end in public/ (served by Workers Static Assets) */
import { createHub } from "../server/protocol.js";
import { RoomManager } from "../server/game.js";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
      const lobby = env.LOBBY.get(env.LOBBY.idFromName("main"));
      return lobby.fetch(request);
    }
    if (url.pathname === "/healthz") return new Response("ok", { headers: { "Content-Type": "text/plain" } });
    return env.ASSETS.fetch(request);
  }
};

/* One instance runs the whole game, so every player shares the same rooms.
   Sockets are accepted without hibernation on purpose: rooms, clocks and scores live in
   memory and must stay put while anyone is connected. */
export class Lobby {
  constructor(state, env) {
    this.state = state;
    this.manager = new RoomManager();
    this.hub = createHub(this.manager);
  }

  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    let open = true;
    const conn = this.hub.connect(text => server.send(text), () => open);
    server.addEventListener("message", event => {
      if (typeof event.data === "string") conn.message(event.data);
    });
    const closed = () => { if (!open) return; open = false; conn.close(); };
    server.addEventListener("close", () => { closed(); try { server.close(1000, "bye"); } catch { /* already closed */ } });
    server.addEventListener("error", closed);
    return new Response(null, { status: 101, webSocket: client });
  }
}
