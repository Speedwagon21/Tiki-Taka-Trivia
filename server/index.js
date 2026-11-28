/* HTTP server for the static front end plus a WebSocket endpoint at /ws for rooms. */
const http = require("http");
const fs = require("fs");
const path = require("path");
const { WebSocketServer, WebSocket } = require("ws");
const { RoomManager } = require("./game");
const { createHub, cleanName, cleanStake, cleanWallet, MAX_PAYLOAD } = require("./protocol");

const PUBLIC_DIR = path.join(__dirname, "..", "public");
const MIME = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
  ".ico": "image/x-icon", ".json": "application/json", ".webmanifest": "application/manifest+json"
};
const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY"
};

function serveStatic(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405, SECURITY_HEADERS); return res.end(); }
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/healthz") {
    res.writeHead(200, { "Content-Type": "text/plain", ...SECURITY_HEADERS });
    return res.end("ok");
  }
  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch { rel = "/"; }
  if (rel.endsWith("/")) rel += "index.html";
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403, SECURITY_HEADERS); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { "Content-Type": "text/plain", ...SECURITY_HEADERS }); return res.end("Not found"); }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file)] || "application/octet-stream",
      "Cache-Control": file.endsWith(".html") ? "no-cache" : "public, max-age=300",
      ...SECURITY_HEADERS
    });
    res.end(req.method === "HEAD" ? undefined : data);
  });
}

function createServer(gameOpts = {}) {
  const manager = new RoomManager(gameOpts);
  const server = http.createServer(serveStatic);
  const wss = new WebSocketServer({ server, path: "/ws", maxPayload: MAX_PAYLOAD });
  const hub = createHub(manager);

  wss.on("connection", ws => {
    ws.isAlive = true;
    ws.on("pong", () => { ws.isAlive = true; });
    const conn = hub.connect(text => ws.send(text), () => ws.readyState === WebSocket.OPEN);
    ws.on("message", raw => conn.message(raw.toString()));
    ws.on("close", () => conn.close());
  });

  // Drop sockets that stop answering pings (phones going to sleep, dead proxies)
  const heartbeat = setInterval(() => {
    wss.clients.forEach(ws => {
      if (!ws.isAlive) return ws.terminate();
      ws.isAlive = false;
      ws.ping();
    });
  }, 25000);

  heartbeat.unref();

  server.on("close", () => { clearInterval(heartbeat); manager.shutdown(); });
  /* Stop accepting players and drop every open socket (used by tests and on shutdown) */
  const stop = () => new Promise(resolve => {
    wss.clients.forEach(ws => ws.terminate());
    wss.close();
    server.close(() => resolve());
  });
  return { server, wss, manager, stop };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const { server, stop } = createServer();
  server.listen(port, () => console.log(`Tiki-Taka Trivia running on http://localhost:${port}`));
  // Hosting platforms send SIGTERM on redeploy: close sockets cleanly so clients reconnect fast
  process.on("SIGTERM", () => stop().then(() => process.exit(0)));
}

module.exports = { createServer, cleanName, cleanStake, cleanWallet };
