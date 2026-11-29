/* Prepares public/ for Cloudflare. Runs automatically before `wrangler deploy` and `wrangler dev`.
   - copies the Solana library the page loads from /vendor/web3.js out of node_modules
   - writes public/_headers with the same security headers the Node server sends, including the
     hashes of the landing page's inline head scripts (the only inline scripts allowed) */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const root = path.join(__dirname, "..");
const pub = path.join(root, "public");

fs.mkdirSync(path.join(pub, "vendor"), { recursive: true });
fs.copyFileSync(path.join(root, "node_modules", "@solana", "web3.js", "lib", "index.iife.min.js"), path.join(pub, "vendor", "web3.js"));

const inline = (fs.readFileSync(path.join(pub, "index.html"), "utf8").match(/<script>([\s\S]*?)<\/script>/g) || [])
  .map(tag => `'sha256-${crypto.createHash("sha256").update(tag.slice(8, -9)).digest("base64")}'`).join(" ");
const rpc = new URL(process.env.SOLANA_RPC || "https://api.devnet.solana.com").origin;
const csp = [
  "default-src 'self'", `script-src 'self' ${inline}`, "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com", "img-src 'self' data: blob:", "worker-src 'self' blob:",
  `connect-src 'self' wss: ${rpc}`, "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'"
].join("; ");

fs.writeFileSync(path.join(pub, "_headers"), `/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  X-Frame-Options: DENY
  Strict-Transport-Security: max-age=31536000
  Content-Security-Policy: ${csp}
  Cache-Control: public, max-age=300

/
  Cache-Control: no-cache

/*.html
  Cache-Control: no-cache

/play/
  Cache-Control: no-cache

/admin/*
  Cache-Control: no-cache
  X-Robots-Tag: noindex, nofollow
`);
console.log("Prepared public/ for Cloudflare");
