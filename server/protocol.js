/* The room protocol, independent of the WebSocket library underneath.
   Node (server/index.js, using `ws`) and Cloudflare (worker/, using a Durable Object)
   both feed raw messages in here, so the game behaves the same on either host. */

const MAX_PAYLOAD = 4096;

/* ----- input cleaning: everything from a client is untrusted ----- */
const cleanName = v => {
  const s = String(v ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 20);
  return s || "Player";
};
const cleanWallet = v => (typeof v === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v) ? v : null);
const cleanKey = v => (typeof v === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(v) ? v : null);
const cleanRecent = v => (Array.isArray(v) ? v.filter(x => typeof x === "string" && x.length < 20).slice(0, 60) : []);
function cleanStake(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0.01 || n > 1000) return null;
  return Math.round(n * 100) / 100;
}

/* One hub per RoomManager. `connect(send, isOpen)` is called for each new socket and
   returns { message(raw), close() } for the transport to call. */
function createHub(manager) {
  const liveByKey = new Map();          // client key -> the connection currently using it

  function connect(rawSend, isOpen) {
    const conn = { key: null, isOpen };
    const send = msg => { if (isOpen()) { try { rawSend(JSON.stringify(msg)); } catch { /* socket went away */ } } };
    const fail = message => send({ type: "error", message });

    // Simple flood guard: at most 20 messages per second per socket
    let windowStart = Date.now(), count = 0;

    function message(raw) {
      if (typeof raw !== "string") raw = String(raw);
      if (raw.length > MAX_PAYLOAD) return;
      const now = Date.now();
      if (now - windowStart > 1000) { windowStart = now; count = 0; }
      if (++count > 20) return;

      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (!msg || typeof msg.type !== "string") return;

      if (msg.type === "hello") {
        const k = cleanKey(msg.key);
        if (!k) return fail("Bad client key.");
        const other = liveByKey.get(k);
        if (other && other !== conn && other.isOpen()) return send({ type: "rekey" });
        conn.key = k;
        liveByKey.set(k, conn);
        const entry = manager.find(k);
        if (entry) entry.room.reconnect(entry.player, send);
        return send({ type: "hello", resumed: Boolean(entry) });
      }
      const key = conn.key;
      if (!key) return fail("Say hello first.");

      const who = () => ({
        key, send, name: cleanName(msg.name), wallet: cleanWallet(msg.wallet), recent: cleanRecent(msg.recent)
      });
      const entry = manager.find(key);

      switch (msg.type) {
        case "create": {
          const stake = cleanStake(msg.stake);
          const currency = msg.currency === "USDC" ? "USDC" : "SOL";
          const w = who();
          if (!w.wallet) return fail("Connect a wallet before creating a room.");
          if (stake === null) return fail("Enter a stake between 0.01 and 1000.");
          const r = manager.create(w, { stake, currency });
          if (r.error) fail(r.error);
          return;
        }
        case "practice": {
          const r = manager.practice(who());
          if (r.error) fail(r.error);
          return;
        }
        case "lookup": {
          const r = manager.lookup(msg.code);
          return send(r.error ? { type: "error", message: r.error, about: "lookup" } : { type: "lookup", room: r });
        }
        case "join": {
          const w = who();
          if (!w.wallet) return fail("Connect a wallet before joining.");
          const r = manager.join(w, msg.code);
          if (r.error) send({ type: "error", message: r.error, about: "join" });
          return;
        }
        case "start": {
          if (!entry) return fail("You are not in a room.");
          const err = entry.room.start(entry.player);
          if (err) fail(err);
          return;
        }
        case "answer":
          if (entry) entry.room.answer(entry.player, msg.index, msg.choice);
          return;
        case "leave":
          if (entry) entry.room.removePlayer(entry.player);
          return send({ type: "left" });
        default:
          return;
      }
    }

    function close() {
      const key = conn.key;
      if (!key || liveByKey.get(key) !== conn) return;   // a newer socket already took over
      liveByKey.delete(key);
      const entry = manager.find(key);
      if (entry) entry.room.disconnect(entry.player);
    }

    return { message, close };
  }

  return { connect };
}

module.exports = { createHub, cleanName, cleanStake, cleanWallet, cleanKey, MAX_PAYLOAD };
