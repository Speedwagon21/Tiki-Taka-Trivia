/* The escrow's on-chain check, with the Solana network replaced by made-up parsed transactions */
const test = require("node:test");
const assert = require("node:assert/strict");
const web3 = require("@solana/web3.js");
const { createEscrow } = require("../server/escrow");

const SIG = "5".repeat(88);
function escrowWith(tx) {
  const secret = JSON.stringify(Array.from(web3.Keypair.generate().secretKey));
  return createEscrow({ secret, conn: { getParsedTransaction: async () => tx } });
}
const memo = ref => ({ program: "spl-memo", parsed: ref });
const usdc = (e, over = {}) => ({ program: "spl-token", parsed: { type: "transferChecked", info: {
  mint: e.usdcMint, destination: e.usdcAccount, authority: "PayerWa11et", tokenAmount: { amount: "4990000", decimals: 6 }, ...over } } });

async function attempt(build) {
  let steps = [];
  const e = escrowWith({ meta: { err: null }, transaction: { message: { get instructions() { return steps; } } } });
  const intent = e.intent("player-1", 4990000, "USDC");
  steps = build(e, intent.ref);
  return { e, intent, result: e.verify("player-1", intent.ref, SIG) };
}

test("escrow: a USDC pack payment is accepted only with the right token, amount, destination and memo", async () => {
  const ok = await attempt((e, ref) => [usdc(e), memo(ref)]);
  assert.equal(ok.intent.currency, "USDC");
  assert.equal(ok.intent.units, 4990000);
  assert.equal(ok.intent.account, ok.e.usdcAccount);
  assert.deepEqual(await ok.result, { payer: "PayerWa11et", currency: "USDC", units: 4990000 });

  const refusals = {
    "another token": (e, ref) => [usdc(e, { mint: "So11111111111111111111111111111111111111112" }), memo(ref)],
    "too little": (e, ref) => [usdc(e, { tokenAmount: { amount: "4989999", decimals: 6 } }), memo(ref)],
    "someone else's account": (e, ref) => [usdc(e, { destination: "SomeoneE1se" }), memo(ref)],
    "an unchecked transfer": (e, ref) => [{ program: "spl-token", parsed: { type: "transfer", info: { destination: e.usdcAccount, authority: "PayerWa11et", amount: "4990000" } } }, memo(ref)],
    "no memo": e => [usdc(e)],
    "SOL instead of USDC": (e, ref) => [{ program: "system", parsed: { type: "transfer", info: { destination: e.address, source: "PayerWa11et", lamports: 1e9 } } }, memo(ref)]
  };
  for (const [why, build] of Object.entries(refusals)) {
    const { result } = await attempt(build);
    await assert.rejects(result, /isn't the USDC payment/, why);
  }
});

test("escrow: a payment is used once, and SOL stakes still work as before", async () => {
  const { e, intent, result } = await attempt((e, ref) => [usdc(e), memo(ref)]);
  await result;
  await assert.rejects(e.verify("player-1", intent.ref, SIG), /expired/, "the same payment can't buy twice");

  let steps = [];
  const s = escrowWith({ meta: { err: null }, transaction: { message: { get instructions() { return steps; } } } });
  const stake = s.intent("player-2", 2e9);
  assert.equal(stake.lamports, 2e9);
  steps = [{ program: "system", parsed: { type: "transfer", info: { destination: s.address, source: "Staker", lamports: 2e9 } } }, memo(stake.ref)];
  assert.deepEqual(await s.verify("player-2", stake.ref, SIG), { payer: "Staker", currency: "SOL", lamports: 2e9 });
});
