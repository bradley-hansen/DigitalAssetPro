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

/* ------------------------------ NodeReal enhanced API (BSC + Ethereum) ------------------------------ */
// nr_getAssetTransfers lists native (external + internal) and BEP-20/ERC-20 transfers for an address in one call per direction.
// The key below is NodeReal's public endpoint published in the BNB Chain docs (not a secret). Tested from a Cloudflare Worker, Dec 9 2026.
const NODEREAL = {
  bsc: "https://bsc-mainnet.nodereal.io/v1/64a9df0874fb4a93b9d0a3849de012d3",
  eth: "https://eth-mainnet.nodereal.io/v1/64a9df0874fb4a93b9d0a3849de012d3",
};
export function rowsFromNodeReal({ chain, address, transfers = [], prices = {} }) {
  const me = lc(address), out = [];
  const nativeSym = chain === "bsc" ? "BNB" : "ETH";
  for (const t of transfers) {
    if (!t || !t.hash || Number(t.receiptsStatus) === 0) continue;
    const from = lc(t.from), to = lc(t.to);
    if (from !== me && to !== me) continue;
    if (from === me && to === me) continue;
    const dir = to === me ? "in" : "out";
    let raw;
    try { raw = BigInt(String(t.value || "0x0")); } catch { continue; }
    if (raw <= 0n) continue;
    const ts = Number(t.blockTimeStamp);
    if (!Number.isFinite(ts)) continue;
    if (t.category === "external" || t.category === "internal") {
      out.push(mkRow({ chain, hash: t.hash, symbol: nativeSym, dir, qty: Number(raw) / 1e18, ts, counterparty: dir === "in" ? from : to, prices, idx: t.category + (t.id != null ? t.id : "") }));
    } else if (t.category === "20") {
      const meta = tokenMeta(chain, t.contractAddress);
      const dec = Number.isFinite(Number(t.decimal)) ? Number(t.decimal) : (meta ? meta.decimals : 18);
      const qty = Number(raw) / 10 ** dec;
      if (meta) { out.push(mkRow({ chain, hash: t.hash, symbol: meta.symbol, dir, qty, ts, counterparty: dir === "in" ? from : to, prices, idx: t.id != null ? t.id : "" })); continue; }
      // Not a token this wallet tracks (airdropped spam, fake tickers): kept for the network's Requests folder only.
      const name = String(t.asset || t.name || "Unknown token").replace(/[\u0000-\u001f]/g, "").slice(0, 24);
      const r = mkRow({ chain, hash: t.hash, symbol: name, dir, qty, ts, counterparty: dir === "in" ? from : to, prices: {}, idx: t.id != null ? t.id : "" });
      r.unknownToken = true; r.contract = lc(t.contractAddress);
      out.push(r);
    }
  }
  return out;
}
export async function fetchNodeRealRows(chain, address, prices, fetchImpl = fetch) {
  const url = NODEREAL[chain];
  if (!url) throw new Error("nodereal_unsupported");
  const all = [];
  for (const side of ["toAddress", "fromAddress"]) {
    let pageKey = "";
    for (let page = 0; page < 2; page++) {
      const q = { category: ["external", "internal", "20"], [side]: address, order: "desc", excludeZeroValue: true, maxCount: "0x3e8" };
      if (pageKey) q.pageKey = pageKey;
      const r = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", "User-Agent": UA }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "nr_getAssetTransfers", params: [q] }), signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error("nodereal_http_" + r.status);
      const d = await r.json();
      if (d.error) throw new Error("nodereal_" + String(d.error.message || d.error.code).slice(0, 60));
      const res = d.result || {};
      all.push(...(res.transfers || []));
      pageKey = res.pageKey || "";
      if (!pageKey || (res.transfers || []).length < 1000) break;
    }
  }
  return rowsFromNodeReal({ chain, address, transfers: all, prices });
}

/* ------------------------------ Bitcoin (mempool.space) ------------------------------ */
/** One row per transaction touching the address. A confirmed tx is dated by its block time (status "confirmed"). An unconfirmed (mempool) tx is
 *  listed too, as status "pending", dated by its stable first-seen time (firstSeen: { txid: unixSeconds }, recorded once in KV, never "now" on each request);
 *  the row id is the same either way, so when it confirms it is the same lot/row (no duplicate). A pending tx with no first-seen time is skipped. */
export function rowsFromEsplora({ address, txs = [], price = null, firstSeen = {} }) {
  const out = [];
  for (const tx of txs) {
    if (!tx || !tx.txid || !tx.status) continue;
    const confirmed = !!(tx.status.confirmed && tx.status.block_time);
    const ts = confirmed ? tx.status.block_time : Number(firstSeen && firstSeen[tx.txid]);
    if (!(ts > 0)) continue;
    let rec = 0, spent = 0, counter = null;
    for (const o of tx.vout || []) { if (o.scriptpubkey_address === address) rec += Number(o.value) || 0; }
    for (const i of tx.vin || []) { if (i.prevout && i.prevout.scriptpubkey_address === address) spent += Number(i.prevout.value) || 0; }
    const net = rec - spent;
    if (!net) continue;
    const dir = net > 0 ? "in" : "out";
    if (dir === "in") { const i = (tx.vin || []).find((x) => x.prevout && x.prevout.scriptpubkey_address && x.prevout.scriptpubkey_address !== address); counter = i ? i.prevout.scriptpubkey_address : null; }
    else { const o = (tx.vout || []).find((x) => x.scriptpubkey_address && x.scriptpubkey_address !== address); counter = o ? o.scriptpubkey_address : null; }
    const qty = Math.abs(net) / 1e8;
    const r = mkRow({ chain: "bitcoin", hash: tx.txid, symbol: "BTC", dir, qty, ts, counterparty: counter, prices: price ? { BTC: price } : {} });
    r.id = `onchain:bitcoin:${tx.txid}:${dir}:BTC:`;
    if (!confirmed) { r.status = "pending"; r.pending = true; r.firstSeenAt = r.at; }
    out.push(r);
  }
  return out;
}
const FIRSTSEEN_KEY = (txid) => "btc:firstseen:v1:" + txid;
/** First-seen time (unix seconds) of each unconfirmed tx: KV first (stable), else mempool.space's own first-seen time, else now; recorded in KV the first time. */
export async function firstSeenFor(txids, env, fetchImpl = fetch, now = () => Math.floor(Date.now() / 1000)) {
  const out = {};
  const missing = [];
  for (const id of txids) {
    let v = null;
    try { v = env && env.OTP_KV ? Number(await env.OTP_KV.get(FIRSTSEEN_KEY(id))) : null; } catch { /* none */ }
    if (v > 0) out[id] = v; else missing.push(id);
  }
  if (missing.length) {
    let times = [];
    try {
      const q = missing.slice(0, 25).map((id) => "txId[]=" + encodeURIComponent(id)).join("&");
      const r = await fetchImpl(`https://mempool.space/api/v1/transaction-times?${q}`, { headers: { Accept: "application/json", "User-Agent": UA }, signal: AbortSignal.timeout(8000) });
      if (r.ok) times = await r.json();
    } catch { /* fall back to now */ }
    for (let i = 0; i < missing.length; i++) {
      const id = missing[i], t = Array.isArray(times) ? Number(times[i]) : 0;
      out[id] = t > 1.5e9 && t <= now() + 60 ? t : now();
      try { if (env && env.OTP_KV) await env.OTP_KV.put(FIRSTSEEN_KEY(id), String(out[id]), { expirationTtl: 400 * 86400 }); } catch { /* best effort */ }
    }
  }
  return out;
}
export async function fetchBitcoinRows(address, price, env = null, fetchImpl = fetch) {
  let lastErr;
  for (const base of ["https://mempool.space/api", "https://blockstream.info/api"]) {
    try {
      const r = await fetchImpl(`${base}/address/${address}/txs`, { headers: { Accept: "application/json", "User-Agent": UA }, signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error("btc_http_" + r.status);
      const txs = await r.json();
      const pend = (Array.isArray(txs) ? txs : []).filter((t) => t && t.txid && t.status && !t.status.confirmed).map((t) => t.txid);
      const firstSeen = pend.length ? await firstSeenFor(pend, env, fetchImpl) : {};
      return rowsFromEsplora({ address, txs, price, firstSeen });
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

/* ------------------------------ balance-bisection scanner ------------------------------ */
// Order = what answers archive reads from Cloudflare Workers IPs (tested from a Worker, Dec 9 2026): PublicNode refuses archive
// without a token (403) and the official Base RPC / 1RPC rate-limit the shared Worker IPs, so they are last-resort only.
const ARCHIVE_RPCS = {
  base: ["https://base.drpc.org", "https://api.zan.top/base-mainnet", "https://base-mainnet.public.blastapi.io", "https://mainnet.base.org"],
  eth: ["https://eth.drpc.org", "https://eth-mainnet.public.blastapi.io", "https://api.zan.top/eth-mainnet"],
  bsc: ["https://bsc-mainnet.public.blastapi.io", "https://api.zan.top/bsc-mainnet"],
};
const SCAN_KEY = (chain, addr) => "activity:scan:v1:" + chain + ":" + lc(addr);
const REORG_SAFE = 12;

export function makeRpc(chain, budget, fetchImpl = fetch) {
  const ctx = { calls: 0, budget };
  ctx.call = async (method, params) => {
    let lastErr = new Error("rpc_failed");
    for (let round = 0; round < 2; round++) {   // a rate-limited round (429 everywhere) waits a moment and tries once more
      let limited = 0;
      for (const url of ARCHIVE_RPCS[chain] || []) {
        if (ctx.calls >= ctx.budget) { const e = new Error("budget"); e.budget = true; throw e; }
        ctx.calls++;
        try {
          const r = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", "User-Agent": UA }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(9000) });
          if (!r.ok) { if (r.status === 429) limited++; lastErr = new Error("rpc_http_" + r.status); continue; }
          const d = await r.json();
          if (d && d.error) { if (/limit|rate|capacity|too many/i.test(String(d.error.message))) limited++; lastErr = new Error("rpc_" + String(d.error.message || d.error.code).slice(0, 60)); continue; }
          return d.result;
        } catch (e) { if (e && e.budget) throw e; lastErr = e; }
      }
      if (!limited) break;
      await new Promise((res) => setTimeout(res, 900));
    }
    throw lastErr;
  };
  return ctx;
}

function scanAssets(chain, symbols) {
  const list = [{ key: "native", kind: "native", symbol: (CHAINS[chain] && CHAINS[chain].native) || "ETH", decimals: 18 }];
  for (const [sym, t] of Object.entries(TOKENS)) if (t.addrs && t.addrs[chain]) list.push({ key: lc(t.addrs[chain]), kind: "erc20", symbol: sym, decimals: t.decimals, contract: t.addrs[chain] });
  return symbols && symbols.length ? list.filter((a) => symbols.includes(a.symbol)) : list;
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

export async function advanceScan({ chain, address, prices = {}, budget = 28, env, fetchImpl, state: given, symbols }) {
  const ctx = makeRpc(chain, budget, fetchImpl);
  const key = SCAN_KEY(chain, address);
  let state = given;
  if (!state) { try { state = JSON.parse((await env.OTP_KV.get(key)) || "null"); } catch { state = null; } }
  state = state && state.assets ? state : { assets: {}, rows: [], doneAt: null };
  const assets = scanAssets(chain, symbols);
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
