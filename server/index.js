/* HTTP server for the static front end plus a WebSocket endpoint at /ws for rooms. */
const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");
const { createHub, cleanName, cleanStake, cleanWallet } = require("./hub");

const { createEscrow } = require("./escrow");
const { createCoins } = require("./coins");

const PUBLIC_DIR = path.join(__dirname, "..", "public");
const WEB3_BUNDLE = path.join(__dirname, "..", "node_modules", "@solana", "web3.js", "lib", "index.iife.min.js");
const MIME = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
  ".ico": "image/x-icon", ".json": "application/json", ".webmanifest": "application/manifest+json"
};
const BASE_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
  "Strict-Transport-Security": "max-age=31536000"
};
/* Only our own script, our own socket and the Solana devnet RPC. Matters on a page that talks to a wallet. */
const headersFor = (req, rpc = "https://api.devnet.solana.com") => ({
  ...BASE_HEADERS,
  "Content-Security-Policy": [
    "default-src 'self'", `script-src 'self' ${INLINE_SCRIPTS}`, "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com", "img-src 'self' data: blob:", "worker-src 'self' blob:",
    `connect-src 'self' wss://${req.headers.host} ws://${req.headers.host} ${new URL(rpc).origin}`,
    "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'"
  ].join("; ")
});
/* The landing page's two one-line head scripts (they must run before first paint) are allowed by hash, nothing else inline */
const INLINE_SCRIPTS = (fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8").match(/<script>([\s\S]*?)<\/script>/g) || [])
  .map(tag => `'sha256-${crypto.createHash("sha256").update(tag.slice(8, -9)).digest("base64")}'`).join(" ");
function serveStatic(req, res, rpc) {
  const SECURITY_HEADERS = headersFor(req, rpc);
  if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405, SECURITY_HEADERS); return res.end(); }
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/healthz") {
    res.writeHead(200, { "Content-Type": "text/plain", ...SECURITY_HEADERS });
    return res.end("ok");
  }
  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch { rel = "/"; }
  // The game lives at /play/. Old invite links (/?room=CODE) and /play without the slash still land there.
  if (rel === "/play" || (rel === "/" && url.searchParams.has("room"))) {
    res.writeHead(302, { Location: "/play/" + url.search, ...SECURITY_HEADERS });
    return res.end();
  }
  if (rel === "/admin") { res.writeHead(302, { Location: "/admin/", ...SECURITY_HEADERS }); return res.end(); }
  if (rel.endsWith("/")) rel += "index.html";
  // The Solana library the page needs to build a stake payment, served from our own origin
  const file = rel === "/vendor/web3.js" ? WEB3_BUNDLE : path.normalize(path.join(PUBLIC_DIR, rel));
  if (file !== WEB3_BUNDLE && !file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403, SECURITY_HEADERS); return res.end(); }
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

/* escrow: when given, SOL rooms take and pay real stakes on-chain; without it SOL stakes are simulated.
   coins: when given, players can make accounts and play for Gold and Sweeps Coins. */
function createServer(gameOpts = {}, limits = {}, escrow = null, coins = null) {
  const hub = createHub(gameOpts, limits, escrow, coins);
  const server = http.createServer((req, res) => serveStatic(req, res, escrow ? escrow.rpcUrl : undefined));
  const wss = new WebSocketServer({
    server, path: "/ws", maxPayload: 4096,
    verifyClient: ({ req, origin }) => hub.canConnect(req, origin)
  });
  wss.on("connection", (ws, req) => hub.connect(ws, req));

  // Drop sockets that stop answering pings (phones going to sleep, dead proxies)
  const heartbeat = setInterval(hub.heartbeat, 25000);
  heartbeat.unref();

  server.on("close", () => { clearInterval(heartbeat); hub.manager.shutdown(); });
  /* Stop accepting players and drop every open socket (used by tests and on shutdown) */
  const stop = () => new Promise(resolve => {
    wss.clients.forEach(ws => ws.terminate());
    wss.close();
    server.close(() => resolve());
    server.closeAllConnections();          // a half-read download must not hold the shutdown open
  }).then(() => escrow && escrow.idle());   // let refunds for anything still held go out (coin refunds are immediate)
  return { server, wss, manager: hub.manager, stop };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  // ESCROW_SECRET: the escrow wallet's secret key as a JSON array. Unset means simulated stakes.
  const escrow = process.env.ESCROW_SECRET ? createEscrow({ secret: process.env.ESCROW_SECRET, rpcUrl: process.env.SOLANA_RPC, usdcMint: process.env.USDC_MINT || undefined }) : null;
  console.log(escrow ? `Escrow wallet ${escrow.address} on ${escrow.rpcUrl}` : "No ESCROW_SECRET set: all stakes are simulated");
  // DATABASE_URL: the Postgres database for accounts and coins. Unset means no accounts and no coin games.
  (async () => {
    let coins = null;
    if (process.env.DATABASE_URL) {
      const { Pool } = require("pg");
      const url = process.env.DATABASE_URL;
      coins = await createCoins(new Pool({ connectionString: url, ssl: /render\.com/.test(url) ? { rejectUnauthorized: false } : undefined }));
    }
    console.log(coins ? "Accounts and coins are on" : "No DATABASE_URL set: no accounts or coin games");
    // CRYPTO_STAKES=1 brings back SOL and USDC rooms next to the coins (only where a lawyer has cleared them)
    // REDEMPTION=1 opens cashing out Sweeps Coins (only once a lawyer has cleared it)
    const { server, stop } = createServer({ cryptoStakes: process.env.CRYPTO_STAKES === "1", redemption: process.env.REDEMPTION === "1" }, {}, escrow, coins);
    server.listen(port, () => console.log(`Tiki-Taka Trivia running on http://localhost:${port}`));
    // Hosting platforms send SIGTERM on redeploy: close sockets cleanly so clients reconnect fast
    process.on("SIGTERM", () => stop().then(() => process.exit(0)));
  })();
}

module.exports = { createServer, cleanName, cleanStake, cleanWallet };
