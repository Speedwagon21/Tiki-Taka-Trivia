/* Tiki-Taka admin page. Talks to the same /ws endpoint as the game; the server only answers
   "admin" requests from accounts named in ADMIN_USERS. Signs in with the game's saved session. */
"use strict";

const $ = id => document.getElementById(id);
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } }
};
const SC = 100;                                    // Sweeps Coins are counted in cents on the server
const fmt = n => Number(n).toLocaleString("en");
const fmtSC = cents => (cents / SC).toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const when = iso => iso ? new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "never";

/* Builds an element: el("div", { class: "x", onclick }, child, "text", ...) — text is always set as text, never HTML */
function el(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (k === "class") n.className = v;
    else n.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) n.append(kid instanceof Node ? kid : String(kid));
  return n;
}

let toastTimer;
function toast(text, bad = false) {
  const t = $("toast");
  t.textContent = text;
  t.className = "show" + (bad ? " bad" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = ""; }, 3500);
}

/* ---------- connection ---------- */
// Its own client key, so this tab never pushes the game tab off the server
const key = "adm" + Array.from(crypto.getRandomValues(new Uint8Array(20)), b => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");
const net = { ws: null, retry: 0, ready: false };
let me = null;                                     // the signed-in account
let currentPlayer = null;

function setNet(cls, label) { $("net").className = "net " + cls; $("net").querySelector("span").textContent = label; }

function connect() {
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  net.ws = ws;
  setNet("connecting", net.retry ? "Reconnecting…" : "Connecting…");
  ws.onopen = () => ws.send(JSON.stringify({ type: "hello", key, session: store.get("tt-session") }));
  ws.onmessage = e => { let m; try { m = JSON.parse(e.data); } catch { return; } handle(m); };
  ws.onclose = () => { net.ready = false; setNet("offline", "Offline"); setTimeout(connect, Math.min(8000, 500 * 2 ** net.retry++)); };
}
const send = msg => { if (net.ready && net.ws.readyState === WebSocket.OPEN) net.ws.send(JSON.stringify(msg)); else toast("Not connected yet. Try again in a moment.", true); };
const ask = (op, data = {}) => send({ type: "admin", op, ...data });

let signInTimer;
function handle(m) {
  switch (m.type) {
    case "hello":
      net.ready = true; net.retry = 0;
      setNet("online", "Online");
      if (!m.coins) { showSignIn("Accounts are switched off on this server (no database), so there's nothing to manage."); return; }
      // No account message arrives when there's no saved session; give the server a moment, then ask to sign in
      clearTimeout(signInTimer);
      signInTimer = setTimeout(() => { if (!me) showSignIn(); }, 1200);
      return;
    case "account":
      clearTimeout(signInTimer);
      if (m.token) store.set("tt-session", m.token);
      me = m.account;
      if (!me) return showSignIn();
      if (!me.admin) return showSignIn(`${me.username} isn't an admin account. Sign in with one that is.`);
      $("signin").hidden = true;
      $("app").hidden = false;
      $("me").textContent = me.username;
      return refreshTab();
    case "admin": return onAdmin(m);
    case "error":
      if (m.about === "auth") { $("signinNote").textContent = m.message; $("signinNote").className = "bad"; }
      else toast(m.message, true);
      return;
    default: return;
  }
}

function showSignIn(note) {
  $("app").hidden = true;
  $("signin").hidden = false;
  $("signinNote").className = note ? "bad" : "muted";
  $("signinNote").textContent = note || "Use your Tiki-Taka account. Only admin accounts can use this page.";
}

$("signinForm").addEventListener("submit", e => {
  e.preventDefault();
  send({ type: "login", username: $("username").value.trim(), password: $("password").value });
  $("password").value = "";
});
$("signout").addEventListener("click", () => {
  send({ type: "logout", session: store.get("tt-session") });
  store.set("tt-session", "");
  me = null;
  showSignIn();
});

/* ---------- tabs ---------- */
let tab = "overview";
function show(name) {
  tab = name;
  document.querySelectorAll(".tab").forEach(s => { s.hidden = s.id !== "tab-" + name; });
  document.querySelectorAll("[data-tab]").forEach(b => b.setAttribute("aria-selected", String(b.dataset.tab === name || (name === "player" && b.dataset.tab === "players"))));
}
function refreshTab() {
  if (tab === "overview") ask("overview");
  else if (tab === "players") ask("players", { search: $("search").value });
  else if (tab === "player" && currentPlayer) ask("player", { id: currentPlayer });
  else if (tab === "cashouts") ask("cashouts", { all: $("allCashouts").checked });
}
document.querySelectorAll("[data-tab]").forEach(b => b.addEventListener("click", () => { show(b.dataset.tab); refreshTab(); }));
$("refreshOverview").addEventListener("click", () => ask("overview"));
$("backToPlayers").addEventListener("click", () => { show("players"); refreshTab(); });
$("allCashouts").addEventListener("change", () => ask("cashouts", { all: $("allCashouts").checked }));
let searchTimer;
$("search").addEventListener("input", () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => ask("players", { search: $("search").value }), 250); });

/* ---------- rendering ---------- */
function onAdmin(m) {
  if (m.done) toast(m.done);
  if (m.overview) renderOverview(m.overview, m.live);
  if (m.players) renderPlayers(m.players);
  if (m.player) renderPlayer(m.player);
  if (m.cashouts) renderCashouts(m.cashouts);
}

function stat(label, value) { return el("div", { class: "stat" }, el("b", {}, value), el("span", {}, label)); }

function renderOverview(o, live) {
  $("stats").replaceChildren(
    stat("players", fmt(o.players)), stat("new this week", fmt(o.newThisWeek)), stat("active this week", fmt(o.activeThisWeek)),
    stat("Gold Coins held", fmt(o.GC)), stat("Sweeps Coins held", fmtSC(o.SC)), stat("cash-outs waiting", fmt(o.pendingCashouts)),
    stat("packs sold", fmt(o.purchases)), stat("pack revenue", "$" + (o.revenueCents / 100).toFixed(2))
  );
  const rooms = live.rooms.length
    ? live.rooms.map(r => el("div", { class: "row" },
        el("div", {}, el("b", {}, r.code || "Matched game"), " · ", r.mode === "h2h" ? "head to head" : "group", " · ", r.stake, " ", r.currency),
        el("div", { class: "muted" }, r.phase, " · ", r.players.map(p => p.name + (p.connected ? "" : " (away)")).join(", ") || "empty")))
    : [el("p", { class: "muted" }, "No rooms open.")];
  $("live").replaceChildren(el("p", { class: "muted" }, `${live.connections} connected · ${live.searching} looking for an opponent`), ...rooms);
}

function badges(p) {
  return [
    p.verified && el("span", { class: "tag ok" }, "verified"),
    p.closed && el("span", { class: "tag bad" }, "closed"),
    p.pausedUntil && el("span", { class: "tag warn" }, p.pauseKind === "exclusion" ? "self-excluded" : "on a break")
  ];
}

function renderPlayers(list) {
  $("players").replaceChildren(...(list.length ? list.map(p => el("button", {
    class: "row clickable", onclick: () => { currentPlayer = p.id; show("player"); ask("player", { id: p.id }); }
  },
    el("div", {}, el("b", {}, p.username), " ", badges(p)),
    el("div", { class: "muted" }, `${fmt(p.GC)} GC · ${fmtSC(p.SC)} SC · ${p.matches} matches · seen ${when(p.lastSeen)}`)
  )) : [el("p", { class: "muted" }, "No players found.")]));
}

function renderPlayer(p) {
  currentPlayer = p.id;
  const amount = el("input", { type: "number", step: "any", placeholder: "e.g. 500 or -500", inputmode: "decimal" });
  const currency = el("select", {}, el("option", { value: "GC" }, "Gold Coins"), el("option", { value: "SC" }, "Sweeps Coins"));
  const note = el("input", { type: "text", maxlength: "120", placeholder: "Why (shows in their history)" });
  const adjust = el("form", { class: "card", onsubmit: e => {
    e.preventDefault();
    const n = Number(amount.value);
    if (!n) return toast("Enter an amount (negative to take coins back).", true);
    const what = `${n > 0 ? "Give" : "Take back"} ${Math.abs(n)} ${currency.value === "GC" ? "Gold" : "Sweeps"} Coins ${n > 0 ? "to" : "from"} ${p.username}?`;
    if (!confirm(what)) return;
    ask("adjust", { id: p.id, currency: currency.value, amount: n, note: note.value });
  } }, el("h3", {}, "Give or take back coins"), el("div", { class: "fields" }, amount, currency), note, el("button", { class: "btn primary", type: "submit" }, "Apply"));

  const verify = el("button", { class: "btn", onclick: () => {
    if (confirm(p.verified ? `Mark ${p.username} as NOT verified?` : `Mark ${p.username} as identity- and age-verified? Only do this after checking their ID.`)) {
      ask("verify", { id: p.id, verified: !p.verified });
    }
  } }, p.verified ? "Remove verification" : "Mark verified");

  const ledger = p.ledger.length
    ? el("table", {}, el("thead", {}, el("tr", {}, el("th", {}, "When"), el("th", {}, "Change"), el("th", {}, "Why"))),
        el("tbody", {}, p.ledger.map(l => el("tr", {},
          el("td", {}, when(l.at)),
          el("td", { class: l.delta > 0 ? "ok" : "bad" }, (l.delta > 0 ? "+" : "") + (l.currency === "SC" ? fmtSC(l.delta) : fmt(l.delta)) + " " + l.currency),
          el("td", {}, l.reason, l.ref && l.reason === "admin-adjust" ? el("div", { class: "muted" }, l.ref) : null)))))
    : el("p", { class: "muted" }, "No coin history yet.");

  $("player").replaceChildren(
    el("h2", {}, p.username, " ", badges(p)),
    el("div", { class: "stats" },
      stat("Gold Coins", fmt(p.GC)), stat("Sweeps Coins", fmtSC(p.SC)), stat("can cash out", fmtSC(p.redeemable)),
      stat("matches", fmt(p.matches)), stat("wins", fmt(p.wins)), stat("joined", when(p.joined))),
    p.closed ? el("p", { class: "muted" }, "This account was closed by the player.") : [adjust, el("div", { class: "card" }, el("h3", {}, "Identity"), el("p", { class: "muted" }, "Players need to be verified before they can cash out Sweeps Coins."), verify)],
    el("h3", {}, "Items"), el("p", { class: p.items.length ? "" : "muted" }, p.items.join(", ") || "None"),
    p.purchases.length ? [el("h3", {}, "Purchases"), ...p.purchases.map(b => el("p", {}, `${when(b.at)} · ${b.pack} · $${(b.usdCents / 100).toFixed(2)}`))] : null,
    p.cashouts.length ? [el("h3", {}, "Cash-outs"), ...p.cashouts.map(c => el("p", {}, `${when(c.at)} · ${fmtSC(c.amount)} SC · ${c.status}`))] : null,
    el("h3", {}, "Coin history (latest 40)"), ledger
  );
}

function renderCashouts(list) {
  if (!list.length) return $("cashouts").replaceChildren(el("p", { class: "muted" }, "No cash-outs waiting. (Cashing out is switched off until it's legally cleared.)"));
  $("cashouts").replaceChildren(...list.map(c => {
    const actions = c.status === "pending" ? el("div", { class: "fields" },
      el("button", { class: "btn primary", onclick: () => {
        const sig = prompt(`Send ${fmtSC(c.amount)} USDC to ${c.wallet} yourself first. Then paste the transaction signature:`);
        if (sig) ask("resolve", { id: c.id, status: "paid", note: sig });
      } }, "Mark paid"),
      el("button", { class: "btn", onclick: () => {
        const why = prompt("Why are you rejecting it? (The coins go back to the player.)");
        if (why) ask("resolve", { id: c.id, status: "rejected", note: why });
      } }, "Reject")) : el("p", { class: "muted" }, c.status, c.note ? " · " + c.note : "");
    return el("div", { class: "card" },
      el("div", {}, el("b", {}, `#${c.id} · ${c.username}`), " ", c.verified ? el("span", { class: "tag ok" }, "verified") : el("span", { class: "tag bad" }, "NOT verified")),
      el("p", {}, `${fmtSC(c.amount)} SC to `, el("code", {}, c.wallet)),
      el("p", { class: "muted" }, `${when(c.at)}${c.country ? " · from " + c.country : ""}`),
      actions);
  }));
}

connect();
