// Per-transfer on-chain history sources for the asset detail sheet (see activity.js).
//   * Binplorer (BSC): keyless free-key API with native + token transfers for an address.
//   * Balance-bisection scanner (Base, and the fallback for Ethereum/BSC when an explorer is down): finds every block where
//     the address's native or token balance changed with eth_getBalance / balanceOf at historical blocks (archive RPCs), then
//     reads that one block (transactions or Transfer logs). Resumable: progress lives in KV, so each request spends a small
//     RPC budget (Workers allow few subrequests) and the next request continues until the whole history is covered.
//   * mempool.space (Bitcoin): one row per transaction touching the self-custody address.
import { TOKENS, CHAINS } from "./wallet.js";

const UA = "dap-otp-activity/1.0 (+https://digitalassetpro.io)";
const lc = (a) => String(a || "").toLowerCase();
const FINITE = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const round = (n, dp) => { const f = 10 ** dp; return Math.round(Number(n) * f) / f; };
export const TX_URL = { eth: "https://etherscan.io/tx/", bsc: "https://bscscan.com/tx/", base: "https://basescan.org/tx/", solana: "https://solscan.io/tx/", bitcoin: "https://mempool.space/tx/" };
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const pad32 = (a) => "0x" + lc(a).replace(/^0x/, "").padStart(64, "0");
const unpad = (t) => "0x" + String(t || "").slice(-40);

function tokenMeta(chain, contract) {
  const want = lc(contract);
  for (const [sym, t] of Object.entries(TOKENS)) if (t.addrs && t.addrs[chain] && lc(t.addrs[chain]) === want) return { symbol: sym, decimals: t.decimals };
  return null;
}
function usd(qty, px) { const p = FINITE(px); if (p == null) return { price: null, value: null }; const v = qty * p; return { price: p, value: Math.abs(v) < 0.01 ? round(v, 6) : round(v, 2) }; }
function mkRow({ chain, hash, symbol, dir, qty, ts, counterparty, prices, idx = "" }) {
  const { price, value } = usd(qty, prices && prices[symbol]);
  return {
    id: `onchain:${chain}:${hash}:${dir}:${symbol}:${idx}`, symbol, type: dir === "in" ? "deposit" : "withdraw", dir, at: new Date(ts * 1000).toISOString(),
    qty, price, value, status: "confirmed", venue: "hot_wallet", source: "onchain", chain, txHash: hash, explorerUrl: TX_URL[chain] + hash, counterparty: counterparty || null,
  };
}

/* ------------------------------ Binplorer (BSC) ------------------------------ */
const BINPLORER = "https://api.binplorer.com";
async function bpJson(path) {
  const r = await fetch(BINPLORER + path, { headers: { Accept: "application/json", "User-Agent": UA }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) { const e = new Error("binplorer_http_" + r.status); throw e; }
  return r.json();
}
export function rowsFromBinplorer({ address, ops = [], txs = [], prices = {} }) {
  const me = lc(address), out = [];
  for (const o of ops) {
    if (!o || o.type !== "transfer" || !o.tokenInfo) continue;
    const meta = tokenMeta("bsc", o.tokenInfo.address);
    if (!meta) continue;
    const from = lc(o.from), to = lc(o.to);
    if (from !== me && to !== me) continue;
    const raw = BigInt(String(o.value || "0").split(".")[0] || "0");
    if (raw <= 0n) continue;
    const dec = Number.isFinite(Number(o.tokenInfo.decimals)) ? Number(o.tokenInfo.decimals) : meta.decimals;
    const dir = to === me ? "in" : "out";
    out.push(mkRow({ chain: "bsc", hash: o.transactionHash, symbol: meta.symbol, dir, qty: Number(raw) / 10 ** dec, ts: Number(o.timestamp), counterparty: dir === "in" ? from : to, prices, idx: o.priority != null ? o.priority : "" }));
  }
  for (const t of txs) {
    if (!t || t.success === false) continue;
    const raw = BigInt(String(t.rawValue != null ? t.rawValue : "0"));
    if (raw <= 0n) continue;
    const from = lc(t.from), to = lc(t.to);
    if (from !== me && to !== me) continue;
    const dir = to === me ? "in" : "out";
    out.push(mkRow({ chain: "bsc", hash: t.hash, symbol: "BNB", dir, qty: Number(raw) / 1e18, ts: Number(t.timestamp), counterparty: dir === "in" ? from : to, prices }));
  }
  return out;
}
export async function fetchBinplorerBsc(address, prices) {
  const a = lc(address);
  const ops = [];
  let before = null;
  for (let page = 0; page < 3; page++) {   // newest first, 100 per page; the history endpoint keeps ~a month of operations
    const d = await bpJson(`/getAddressHistory/${a}?apiKey=freekey&type=transfer&limit=100` + (before ? `&timestamp=${before}` : ""));
    const list = (d && d.operations) || [];
    ops.push(...list);
    if (list.length < 100) break;
    before = Math.min(...list.map((o) => Number(o.timestamp))) - 1;
  }
  const txs = await bpJson(`/getAddressTransactions/${a}?apiKey=freekey&limit=100`);
  return rowsFromBinplorer({ address, ops, txs: Array.isArray(txs) ? txs : [], prices });
}

/* ------------------------------ Bitcoin (mempool.space) ------------------------------ */
export function rowsFromEsplora({ address, txs = [], price = null }) {
  const out = [];
  for (const tx of txs) {
    if (!tx || !tx.txid || !tx.status || !tx.status.confirmed || !tx.status.block_time) continue;
    let rec = 0, spent = 0, counter = null;
    for (const o of tx.vout || []) { if (o.scriptpubkey_address === address) rec += Number(o.value) || 0; }
    for (const i of tx.vin || []) { if (i.prevout && i.prevout.scriptpubkey_address === address) spent += Number(i.prevout.value) || 0; }
    const net = rec - spent;
    if (!net) continue;
    const dir = net > 0 ? "in" : "out";
    if (dir === "in") { const i = (tx.vin || []).find((x) => x.prevout && x.prevout.scriptpubkey_address && x.prevout.scriptpubkey_address !== address); counter = i ? i.prevout.scriptpubkey_address : null; }
    else { const o = (tx.vout || []).find((x) => x.scriptpubkey_address && x.scriptpubkey_address !== address); counter = o ? o.scriptpubkey_address : null; }
    const qty = Math.abs(net) / 1e8;
    const r = mkRow({ chain: "bitcoin", hash: tx.txid, symbol: "BTC", dir, qty, ts: tx.status.block_time, counterparty: counter, prices: price ? { BTC: price } : {} });
    r.id = `onchain:bitcoin:${tx.txid}:${dir}:BTC:`;
    out.push(r);
  }
  return out;
}
export async function fetchBitcoinRows(address, price) {
  let lastErr;
  for (const base of ["https://mempool.space/api", "https://blockstream.info/api"]) {
    try {
      const r = await fetch(`${base}/address/${address}/txs`, { headers: { Accept: "application/json", "User-Agent": UA }, signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error("btc_http_" + r.status);
      return rowsFromEsplora({ address, txs: await r.json(), price });
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

/* ------------------------------ balance-bisection scanner ------------------------------ */
const ARCHIVE_RPCS = {
  base: ["https://base-rpc.publicnode.com", "https://mainnet.base.org", "https://base.drpc.org"],
  eth: ["https://ethereum-rpc.publicnode.com", "https://eth.drpc.org", "https://1rpc.io/eth"],
  bsc: ["https://bsc-mainnet.public.blastapi.io"],
};
const SCAN_KEY = (chain, addr) => "activity:scan:v1:" + chain + ":" + lc(addr);
const REORG_SAFE = 12;

export function makeRpc(chain, budget, fetchImpl = fetch) {
  const ctx = { calls: 0, budget };
  ctx.call = async (method, params) => {
    let lastErr = new Error("rpc_failed");
    for (const url of ARCHIVE_RPCS[chain] || []) {
      if (ctx.calls >= ctx.budget) { const e = new Error("budget"); e.budget = true; throw e; }
      ctx.calls++;
      try {
        const r = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", "User-Agent": UA }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(9000) });
        if (!r.ok) { lastErr = new Error("rpc_http_" + r.status); continue; }
        const d = await r.json();
        if (d && d.error) { lastErr = new Error("rpc_" + String(d.error.message || d.error.code).slice(0, 60)); continue; }
        return d.result;
      } catch (e) { if (e && e.budget) throw e; lastErr = e; }
    }
    throw lastErr;
  };
  return ctx;
}

function scanAssets(chain) {
  const list = [{ key: "native", kind: "native", symbol: (CHAINS[chain] && CHAINS[chain].native) || "ETH", decimals: 18 }];
  for (const [sym, t] of Object.entries(TOKENS)) if (t.addrs && t.addrs[chain]) list.push({ key: lc(t.addrs[chain]), kind: "erc20", symbol: sym, decimals: t.decimals, contract: t.addrs[chain] });
  return list;
}
const BAL_DATA = (addr) => "0x70a08231" + lc(addr).replace(/^0x/, "").padStart(64, "0");
async function balanceAt(ctx, asset, addr, block) {
  const tag = "0x" + block.toString(16);
  if (asset.kind === "native") return BigInt(await ctx.call("eth_getBalance", [addr, tag]));
  try {
    const out = await ctx.call("eth_call", [{ to: asset.contract, data: BAL_DATA(addr) }, tag]);
    return BigInt(out && out !== "0x" ? out : "0x0");
  } catch (e) {
    if (e && e.budget) throw e;
    if (/rpc_/.test(String(e && e.message)) && block < 1000) return 0n;   // contract not deployed yet
    throw e;
  }
}

export async function advanceScan({ chain, address, prices = {}, budget = 28, env, fetchImpl, state: given }) {
  const ctx = makeRpc(chain, budget, fetchImpl);
  const key = SCAN_KEY(chain, address);
  let state = given;
  if (!state) { try { state = JSON.parse((await env.OTP_KV.get(key)) || "null"); } catch { state = null; } }
  state = state && state.assets ? state : { assets: {}, rows: [], doneAt: null };
  const assets = scanAssets(chain);
  let error = null;
  const save = async () => { if (env) { try { await env.OTP_KV.put(key, JSON.stringify(state), { expirationTtl: 180 * 86400 }); } catch { /* best effort */ } } };
  try {
    const head = parseInt(await ctx.call("eth_blockNumber", []), 16);
    const H = head - REORG_SAFE;
    // 1) compare each asset's balance at the safe head with where we last looked; any difference becomes a queued interval.
    for (const a of assets) {
      const st = (state.assets[a.key] = state.assets[a.key] || { cur: { block: 0, bal: "0" }, queue: [], changes: [] });
      if (st.cur.block < H) {
        const bh = await balanceAt(ctx, a, address, H);
        if (bh.toString() !== st.cur.bal) st.queue.push([st.cur.block, H, st.cur.bal, bh.toString()]);
        st.cur = { block: H, bal: bh.toString() };
      }
    }
    // 2) bisect every queued interval down to single blocks where the balance changed.
    for (const a of assets) {
      const st = state.assets[a.key];
      while (st.queue.length) {
        const [lo, hi, bl, bh] = st.queue[st.queue.length - 1];
        if (hi - lo <= 1) { st.queue.pop(); st.changes.push({ block: hi, before: bl, after: bh }); continue; }
        const mid = Math.floor((lo + hi) / 2);
        const bm = (await balanceAt(ctx, a, address, mid)).toString();
        st.queue.pop();
        if (bm !== bh) st.queue.push([mid, hi, bm, bh]);
        if (bm !== bl) st.queue.push([lo, mid, bl, bm]);
      }
    }
    // 3) read each changed block once and turn it into one row per transfer.
    const me = lc(address);
    for (const a of assets) {
      const st = state.assets[a.key];
      while (st.changes.length) {
        const ch = st.changes[st.changes.length - 1];
        const tag = "0x" + ch.block.toString(16);
        const rows = [];
        if (a.kind === "native") {
          const blk = await ctx.call("eth_getBlockByNumber", [tag, true]);
          const ts = parseInt(blk.timestamp, 16);
          for (const t of blk.transactions || []) {
            const from = lc(t.from), to = lc(t.to);
            if (from !== me && to !== me) continue;
            const wei = BigInt(t.value || "0x0");
            if (wei <= 0n) continue;
            const dir = to === me ? "in" : "out";
            rows.push(mkRow({ chain, hash: t.hash, symbol: a.symbol, dir, qty: Number(wei) / 1e18, ts, counterparty: dir === "in" ? from : to, prices, idx: "tx" }));
          }
        } else {
          const rose = BigInt(ch.after) > BigInt(ch.before);
          const topics = rose ? [TRANSFER_TOPIC, null, pad32(address)] : [TRANSFER_TOPIC, pad32(address)];
          const logs = await ctx.call("eth_getLogs", [{ fromBlock: tag, toBlock: tag, address: a.contract, topics }]);
          const blk = (logs || []).length ? await ctx.call("eth_getBlockByNumber", [tag, false]) : null;
          for (const l of logs || []) {
            if (l.removed) continue;
            const from = unpad(l.topics[1]), to = unpad(l.topics[2]);
            const raw = BigInt(l.data || "0x0");
            if (raw <= 0n) continue;
            const dir = lc(to) === me ? "in" : "out";
            rows.push(mkRow({ chain, hash: l.transactionHash, symbol: a.symbol, dir, qty: Number(raw) / 10 ** a.decimals, ts: parseInt(blk.timestamp, 16), counterparty: dir === "in" ? lc(from) : lc(to), prices, idx: parseInt(l.logIndex, 16) }));
          }
        }
        if (a.kind === "native" && !rows.length) state.unmatched = (state.unmatched || 0) + 1;   // balance moved by an internal (contract) transfer; no plain tx to list
        state.rows = state.rows.filter((r) => !rows.some((x) => x.id === r.id)).concat(rows);
        st.changes.pop();
      }
    }
    state.doneAt = new Date().toISOString();
  } catch (e) {
    if (!(e && e.budget)) error = String((e && e.message) || e).slice(0, 80);
  }
  const partial = assets.some((a) => { const st = state.assets[a.key]; return !st || st.queue.length || st.changes.length || st.cur.block === 0; });
  if (partial) state.doneAt = null;
  await save();
  return { rows: state.rows.map((r) => ({ ...r })), partial, error, calls: ctx.calls, unmatched: state.unmatched || 0 };
}
