/* Cloudflare entry point.
   - /ws      -> the Lobby Durable Object (worker/lobby.js), which runs every room
   - /healthz -> "ok"
   - /play and old invite links (/?room=CODE) -> redirect to /play/
   - anything else -> the static front end in public/ (Workers Static Assets) */
import SANCTIONS from "../data/sanctioned-wallets.txt";
import { setSanctionsList } from "../server/compliance.js";
export { Lobby } from "./lobby.js";

setSanctionsList(SANCTIONS);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
      return env.LOBBY.get(env.LOBBY.idFromName("main")).fetch(request);
    }
    if (url.pathname === "/healthz") return new Response("ok", { headers: { "Content-Type": "text/plain" } });
    if (url.pathname === "/play" || (url.pathname === "/" && url.searchParams.has("room"))) {
      return Response.redirect(new URL("/play/" + url.search, url).toString(), 302);
    }
    return env.ASSETS.fetch(request);
  }
};
