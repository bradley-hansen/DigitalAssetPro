// SPL token decimals that differ from TOKENS[sym].decimals (BabyDoge on Solana = 1, BSC/ETH/TON = 9). Mocks only; no network, no keys.
import assert from "node:assert";
import { TOKENS, solDecimals, solBalancesMulti, associatedTokenAddress, SPL_TOKEN } from "../worker/dap-otp/wallet.js";
import { rowsFromSolTx } from "../worker/dap-otp/activity.js";
import { computeCostBasis } from "../worker/dap-otp/costbasis.js";
let n = 0; const ok = (m) => { n++; console.log("ok", n, m); };
const OWNER = "J7wg1Qaq2uxWEXtu6V6PoUxSK4QJyMuA9oZMK49cqcWf";
const BD_MINT = "7dUKUopcNWW6CcU4eRxCHh1uiMh32zDrmGf6ufqhxann";
const SIG = "2g53vuZmppSBPcytFPjuHdxdCjFK7v4HaUkeDwP4TiH6WZEJbbB5BXyeToZP1Reqvpyfhmo2orpi6DsMAuePM8qG";
const AT = 1797040007;
const tb = (mint, amount, decimals) => ({ accountIndex: 2, mint, owner: OWNER, uiTokenAmount: { amount, decimals, uiAmount: Number(amount) / 10 ** decimals } });
const mkTx = (pre, post, extra = {}) => ({ blockTime: AT, meta: { err: null, fee: 5000, preBalances: [1000000, 1], postBalances: [1000000, 1], preTokenBalances: pre, postTokenBalances: post, loadedAddresses: { writable: [], readonly: [] } },
  transaction: { signatures: [SIG], message: { accountKeys: ["Sender11111111111111111111111111111111111", OWNER] } }, ...extra });

// 1) config: BabyDoge keeps 9 decimals for BSC/ETH/TON but 1 on Solana
assert.strictEqual(TOKENS.BABYDOGE.decimals, 9);
assert.strictEqual(solDecimals(TOKENS.BABYDOGE), 1);
assert.strictEqual(solDecimals(TOKENS.USDAILY), 6);
ok("TOKENS.BABYDOGE.decimals stays 9; Solana mint decimals = 1; USDAILY = 6");

// 2) the real deposit: the transaction's own decimals (1) win
{
  const rows = rowsFromSolTx(mkTx([], [tb(BD_MINT, "24746358483", 1)]), OWNER, {});
  const r = rows.find((x) => x.symbol === "BABYDOGE");
  assert.ok(r, JSON.stringify(rows));
  assert.strictEqual(r.qty, 2474635848.3);
  assert.strictEqual(r.type, "deposit"); assert.strictEqual(r.chain, "solana"); assert.strictEqual(r.txHash, SIG); assert.strictEqual(r.at, new Date(AT * 1000).toISOString());
  ok("BabyDoge on Solana deposit: qty 2,474,635,848.3 (not 24.746358483), deposit, chain solana, signature + time kept");
}
// 3) a tx slimmed without decimals falls back to the Solana decimals (1), never the EVM 9
{
  const b = tb(BD_MINT, "24746358483", 1); delete b.uiTokenAmount.decimals;
  const r = rowsFromSolTx(mkTx([], [b]), OWNER, {}).find((x) => x.symbol === "BABYDOGE");
  assert.strictEqual(r.qty, 2474635848.3);
  ok("missing tx decimals -> falls back to solDecimals (1)");
}
// 4) withdraw + USDAILY (6) unchanged
{
  const w = rowsFromSolTx(mkTx([tb(BD_MINT, "24746358483", 1)], [tb(BD_MINT, "14746358483", 1)]), OWNER, {}).find((x) => x.symbol === "BABYDOGE");
  assert.strictEqual(w.type, "withdraw"); assert.strictEqual(w.qty, 1000000000);
  const u = rowsFromSolTx(mkTx([], [tb(TOKENS.USDAILY.solana, "35293992095", 6)]), OWNER, {}).find((x) => x.symbol === "USDAILY");
  assert.strictEqual(u.qty, 35293.992095);
  ok("BabyDoge withdraw uses 1 decimal; USDAILY (6 decimals) unchanged: 35,293.992095");
}
// 5) wallet balance read (getMultipleAccounts, base64 so no decimals in the reply) uses the Solana decimals
{
  const realFetch = globalThis.fetch;
  const raw = 24746358483n;
  const acct = new Uint8Array(165); for (let i = 0; i < 8; i++) acct[64 + i] = Number((raw >> BigInt(8 * i)) & 0xffn);
  let bin = ""; for (const b of acct) bin += String.fromCharCode(b);
  const bdAta = await associatedTokenAddress(OWNER, BD_MINT, SPL_TOKEN);
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    assert.strictEqual(body.method, "getMultipleAccounts");
    const val = body.params[0].map((k) => (k === OWNER ? { lamports: 31680000, data: ["", "base64"] } : k === bdAta ? { lamports: 2039280, data: [btoa(bin), "base64"] } : null));
    const out = { jsonrpc: "2.0", id: body.id, result: { value: val } };
    return { ok: true, status: 200, json: async () => out, text: async () => JSON.stringify(out) };
  };
  try {
    const r = await solBalancesMulti(OWNER, [{ mint: BD_MINT, decimals: solDecimals(TOKENS.BABYDOGE) }, { mint: TOKENS.USDAILY.solana, decimals: solDecimals(TOKENS.USDAILY) }]);
    assert.strictEqual(r.qty[0], 2474635848.3); assert.strictEqual(r.qty[1], 0);
  } finally { globalThis.fetch = realFetch; }
  ok("Solana balance read: BabyDoge 2,474,635,848.3 (was 24.746)");
}
// 6) cost basis: the Solana receive counts on its own key, BSC/TON BabyDoge keys are unaffected
{
  const store = { prices: {}, dirty: false };
  const bsc = { id: "b", symbol: "BABYDOGE", chain: "bsc", source: "onchain", type: "deposit", qty: 93433216388.22997, at: "2026-12-08T02:08:43.000Z", txHash: "0xde25", status: "confirmed" };
  const sol = rowsFromSolTx(mkTx([], [tb(BD_MINT, "24746358483", 1)]), OWNER, {}).find((x) => x.symbol === "BABYDOGE");
  const minute = (at) => { const t = Math.floor(Date.parse(at) / 1000); return t - (t % 60); };
  store.prices["BABYDOGE|" + minute(bsc.at)] = { price: 2.1289e-10, exact: true, source: "kv" };
  store.prices["BABYDOGE|" + minute(sol.at)] = { price: 2.13e-10, exact: true, source: "kv" };
  const cb = await computeCostBasis([bsc, sol], { store });
  const s = cb.keys["BABYDOGE@solana"], b = cb.keys["BABYDOGE@bsc"];
  assert.ok(s && s.unpriced === 0 && s.remainingQty === 2474635848.3, JSON.stringify(s));
  assert.ok(Math.abs(s.remainingCostUsd - 2474635848.3 * 2.13e-10) < 1e-5, String(s.remainingCostUsd));
  assert.ok(b && Math.abs(b.remainingCostUsd - 93433216388.22997 * 2.1289e-10) < 1e-4);
  ok("cost basis: BABYDOGE@solana = 2,474,635,848.3 coins at the receive price; BABYDOGE@bsc unchanged");
}
console.log("all " + n + " passed");

