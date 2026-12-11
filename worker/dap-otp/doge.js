// Dogecoin wallet (VIEW ONLY). Balance, price and on-chain history for the owner's Dogecoin address.
// There is NO key, NO signing and NO send path here, and nothing in this module reads or stores a secret. The address is public.
// Sources (each with a fallback so one explorer being down or rate-limited never blanks the card):
//   balance : SoChain v3 -> Blockcypher -> Dogechain
//   price   : Coinbase Exchange DOGE-USD -> Coinbase spot -> CoinGecko
//   history : Blockcypher (address with full transactions) -> Blockchair (address + transactions dashboards)
// Blockchair answers 430 from some IPs, so it is only the fallback.

export const DOGE_ADDRESS = "DNM51eJjEFvgpGkrUvJLuKzxQSBLy4ifNL";
export const DOGE_TX_URL = "https://dogechain.info/tx/";
export const DOGE_ADDR_URL = "https://dogechain.info/address/";
const UA = "DigitalAssetPro/1.0 (+https://digitalassetpro.io)";
const SATS = 1e8;
const MAX_PAGES = 4;                 // Blockcypher: 50 transactions per page
const PAGE = 50;
const lc = (s) => String(s || "").toLowerCase();
const FINITE = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const round = (n, dp) => { const f = 10 ** dp; return Math.round(Number(n) * f) / f; };

/* ------------------------------ address check (base58check, mainnet P2PKH 0x1e / P2SH 0x16) ------------------------------ */
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export async function isValidDogeAddress(addr, subtle = globalThis.crypto && globalThis.crypto.subtle) {
  const s = String(addr || "");
  if (!/^[1-9A-HJ-NP-Za-km-z]{26,35}$/.test(s)) return false;
  let n = 0n;
  for (const c of s) n = n * 58n + BigInt(B58.indexOf(c));
  let hex = n.toString(16); if (hex.length % 2) hex = "0" + hex;
  const bytes = []; for (let i = 0; i < hex.length; i += 2) bytes.push(parseInt(hex.slice(i, i + 2), 16));
  for (const c of s) { if (c === "1") bytes.unshift(0); else break; }
  if (bytes.length !== 25 || (bytes[0] !== 0x1e && bytes[0] !== 0x16)) return false;
  const body = new Uint8Array(bytes.slice(0, 21));
  const h1 = new Uint8Array(await subtle.digest("SHA-256", body));
  const h2 = new Uint8Array(await subtle.digest("SHA-256", h1));
  return [0, 1, 2, 3].every((i) => h2[i] === bytes[21 + i]);
}

async function getJson(url, fetchImpl = fetch, timeoutMs = 9000) {
  const r = await fetchImpl(url, { headers: { Accept: "application/json", "User-Agent": UA }, signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error("http_" + r.status);
  return r.json();
}

/* ------------------------------ balance ------------------------------ */
// Each parser returns { confirmed, unconfirmed } in DOGE (never invented: a source that doesn't answer is skipped).
export function parseSochainBalance(d) {
  const x = d && d.data; const c = FINITE(x && x.confirmed), u = FINITE(x && x.unconfirmed);
  if (!d || d.status !== "success" || c == null) return null;
  return { confirmed: c, unconfirmed: u == null ? 0 : u };
}
export function parseBlockcypherBalance(d) {
  const c = FINITE(d && d.balance), f = FINITE(d && d.final_balance);
  if (c == null) return null;
  return { confirmed: c / SATS, unconfirmed: f == null ? 0 : (f - c) / SATS };
}
export function parseDogechainBalance(d) {
  const c = FINITE(d && d.confirmed), u = FINITE(d && d.unconfirmed);
  if (!d || d.success !== 1 || c == null) return null;
  return { confirmed: c, unconfirmed: u == null ? 0 : u };
}
export async function fetchDogeBalance(address = DOGE_ADDRESS, fetchImpl = fetch) {
  const srcs = [
    ["sochain", `https://sochain.com/api/v3/balance/DOGE/${address}`, parseSochainBalance],
    ["blockcypher", `https://api.blockcypher.com/v1/doge/main/addrs/${address}/balance`, parseBlockcypherBalance],
    ["dogechain", `https://dogechain.info/api/v1/address/balance/${address}`, parseDogechainBalance],
  ];
  const errors = [];
  for (const [name, url, parse] of srcs) {
    try { const b = parse(await getJson(url, fetchImpl)); if (b) return { ...b, source: name, errors }; errors.push(name + "_bad_reply"); }
    catch (e) { errors.push(name + "_" + String((e && e.message) || e).slice(0, 30)); }
  }
  throw Object.assign(new Error("doge_balance_unavailable"), { errors });
}

/* ------------------------------ price ------------------------------ */
export async function fetchDogePrice(fetchImpl = fetch) {
  const tries = [
    ["coinbase", "https://api.exchange.coinbase.com/products/DOGE-USD/ticker", (d) => FINITE(d && d.price)],
    ["coinbase-spot", "https://api.coinbase.com/v2/prices/DOGE-USD/spot", (d) => FINITE(d && d.data && d.data.amount)],
    ["coingecko", "https://api.coingecko.com/api/v3/simple/price?ids=dogecoin&vs_currencies=usd", (d) => FINITE(d && d.dogecoin && d.dogecoin.usd)],
  ];
  for (const [name, url, pick] of tries) {
    try { const p = pick(await getJson(url, fetchImpl, 6000)); if (p != null && p > 0) return { price: p, source: name }; } catch { /* next */ }
  }
  return { price: null, source: null };
}

/* ------------------------------ history ------------------------------ */
// Common shape: { hash, time (unix s), confirmed (bool), inputs: [{ addr, value }], outputs: [{ addr, value }] } with values in satoshis.
export function txsFromBlockcypher(d) {
  return ((d && d.txs) || []).map((t) => ({
    hash: t.hash, time: t.confirmed ? Math.floor(Date.parse(t.confirmed) / 1000) : null, confirmed: !!t.confirmed && t.block_height > 0,
    inputs: (t.inputs || []).map((i) => ({ addr: (i.addresses || [])[0] || null, value: Number(i.output_value) || 0 })),
    outputs: (t.outputs || []).map((o) => ({ addr: (o.addresses || [])[0] || null, value: Number(o.value) || 0 })),
  }));
}
export function txsFromBlockchair(d) {
  const out = [];
  for (const [hash, t] of Object.entries((d && d.data) || {})) {
    const tx = t.transaction || {};
    const time = tx.time ? Math.floor(Date.parse(String(tx.time).replace(" ", "T") + "Z") / 1000) : null;
    out.push({
      hash, time, confirmed: Number(tx.block_id) > 0,
      inputs: (t.inputs || []).map((i) => ({ addr: i.recipient || null, value: Number(i.value) || 0 })),
      outputs: (t.outputs || []).map((o) => ({ addr: o.recipient || null, value: Number(o.value) || 0 })),
    });
  }
  return out;
}
// One row per on-chain transfer (same row shape as the BTC rows in chainhist.js). Net = what the address received minus what it spent in that tx
// (an outgoing row therefore includes the network fee, exactly like BTC). A transaction that nets to zero (sent to itself) has no transfer to list.
export function rowsFromDogeTxs({ address = DOGE_ADDRESS, txs = [], price = null }) {
  const out = [];
  for (const tx of txs) {
    if (!tx || !tx.hash || !tx.confirmed || !tx.time) continue;
    let rec = 0, spent = 0;
    for (const o of tx.outputs) if (o.addr === address) rec += o.value;
    for (const i of tx.inputs) if (i.addr === address) spent += i.value;
    const net = rec - spent;
    if (!net) continue;
    const dir = net > 0 ? "in" : "out";
    let counter = null;
    if (dir === "in") { const i = tx.inputs.find((x) => x.addr && x.addr !== address); counter = i ? i.addr : null; }
    else { const o = tx.outputs.find((x) => x.addr && x.addr !== address); counter = o ? o.addr : null; }
    const qty = Math.abs(net) / SATS;
    const value = price != null ? (Math.abs(qty * price) < 0.01 ? round(qty * price, 6) : round(qty * price, 2)) : null;
    out.push({
      id: `onchain:doge:${tx.hash}:${dir}:DOGE:`, symbol: "DOGE", type: dir === "in" ? "deposit" : "withdraw", dir, at: new Date(tx.time * 1000).toISOString(),
      qty, price, value, status: "confirmed", venue: "hot_wallet", source: "onchain", chain: "doge", txHash: tx.hash, explorerUrl: DOGE_TX_URL + tx.hash, counterparty: counter,
    });
  }
  return out;
}
async function blockcypherTxs(address, fetchImpl) {
  const all = []; let before = null;
  for (let p = 0; p < MAX_PAGES; p++) {
    const d = await getJson(`https://api.blockcypher.com/v1/doge/main/addrs/${address}/full?limit=${PAGE}&txlimit=500` + (before ? `&before=${before}` : ""), fetchImpl, 12000);
    const txs = txsFromBlockcypher(d);
    all.push(...txs);
    const heights = ((d && d.txs) || []).map((t) => Number(t.block_height)).filter((h) => h > 0);
    if (!d || !d.hasMore || !heights.length) break;
    before = Math.min(...heights) + 1;   // "before" is exclusive: +1 keeps the rest of the boundary block; repeats collapse below
    if (txs.length < PAGE) break;
  }
  const seen = new Set();
  return all.filter((t) => (seen.has(t.hash) ? false : (seen.add(t.hash), true)));
}
async function blockchairTxs(address, fetchImpl) {
  const a = await getJson(`https://api.blockchair.com/dogecoin/dashboards/address/${address}?limit=100`, fetchImpl, 12000);
  const hashes = ((a && a.data && a.data[address] && a.data[address].transactions) || []).slice(0, 100);
  const all = [];
  for (let i = 0; i < hashes.length; i += 10) {
    all.push(...txsFromBlockchair(await getJson(`https://api.blockchair.com/dogecoin/dashboards/transactions/${hashes.slice(i, i + 10).join(",")}`, fetchImpl, 12000)));
  }
  return all;
}
// Returns rows for the address. Tries Blockcypher then Blockchair; throws only if both fail.
// dogechain.info lists each tx with the address's net change (no inputs/outputs), so rows from it have no counterparty.
// It is the last fallback: Blockcypher (429) and Blockchair (430) refuse Cloudflare Worker IPs (tested Dec 9 2026).
export function rowsFromDogechain({ address = DOGE_ADDRESS, d, price = null }) {
  if (!d || !d.success || !Array.isArray(d.transactions)) throw new Error("dogechain_bad_response");
  const out = [];
  for (const t of d.transactions) {
    const net = Number(t && t.value);
    if (!t || !t.hash || !Number.isFinite(net) || !net || !(Number(t.block) > 0) || !t.time) continue;
    const dir = net > 0 ? "in" : "out", qty = Math.abs(net);
    const value = price != null ? (Math.abs(qty * price) < 0.01 ? round(qty * price, 6) : round(qty * price, 2)) : null;
    out.push({
      id: `onchain:doge:${t.hash}:${dir}:DOGE:`, symbol: "DOGE", type: dir === "in" ? "deposit" : "withdraw", dir, at: new Date(Number(t.time) * 1000).toISOString(),
      qty, price, value, status: "confirmed", venue: "hot_wallet", source: "onchain", chain: "doge", txHash: t.hash, explorerUrl: DOGE_TX_URL + t.hash, counterparty: null,
      ...(dir === "out" ? { sendOut: true } : {}),   // dogechain.info gives no recipient; it is still a send out of the wallet (removes its share of the cost basis)
    });
  }
  return out;
}
/** Net DOGE of on-chain rows (receives minus sends, fees included in sends). */
export function dogeRowsNet(rows) {
  let n = 0;
  for (const r of rows || []) if (r && r.symbol === "DOGE" && r.source === "onchain") n += (r.dir === "in" ? 1 : r.dir === "out" ? -1 : 0) * Number(r.qty || 0);
  return Math.round(n * SATS) / SATS;
}
export async function fetchDogeRows(address = DOGE_ADDRESS, price = null, fetchImpl = fetch) {
  let lastErr;
  for (const read of [blockcypherTxs, blockchairTxs]) {
    try { return rowsFromDogeTxs({ address, txs: await read(address, fetchImpl), price }); } catch (e) { lastErr = e; }
  }
  try { return rowsFromDogechain({ address, d: await getJson(`https://dogechain.info/api/v1/address/transactions/${address}`, fetchImpl, 12000), price }); } catch (e) { lastErr = e; }
  throw lastErr || new Error("doge_history_unavailable");
}

/* ------------------------------ card view for the dashboard ------------------------------ */
export const DOGE_VIEW_KEY = "wallet:doge-last";
const CACHE_KEY = DOGE_VIEW_KEY;
const CACHE_TTL_MS = 45 * 1000;
export async function readDogeView(env, fetchImpl = fetch) {
  let cached = null;
  try { cached = JSON.parse((await env.OTP_KV.get(CACHE_KEY)) || "null"); } catch { cached = null; }
  if (cached && cached.address === DOGE_ADDRESS && Date.now() - Date.parse(cached.asOf || 0) < CACHE_TTL_MS) return cached;
  const errors = [];
  const [bal, px] = await Promise.all([
    fetchDogeBalance(DOGE_ADDRESS, fetchImpl).catch((e) => { errors.push(...((e && e.errors) || ["balance"])); return null; }),
    fetchDogePrice(fetchImpl),
  ]);
  const prevOk = cached && cached.address === DOGE_ADDRESS && cached.qty != null;
  const qty = bal ? bal.confirmed : (prevOk ? cached.qty : null);
  const priceUsd = px.price != null ? px.price : (prevOk ? cached.priceUsd : null);
  const view = {
    configured: true, chain: "doge", symbol: "DOGE", name: "Dogecoin", address: DOGE_ADDRESS, heldAt: "Self-custody",
    qty, pending: bal ? bal.unconfirmed : (prevOk ? cached.pending : 0), priceUsd,
    valueUsd: qty != null && priceUsd != null ? round(qty * priceUsd, 2) : (qty === 0 ? 0 : null),
    balanceSource: bal ? bal.source : (prevOk ? cached.balanceSource : null), priceSource: px.source || (prevOk ? cached.priceSource : null),
    stale: !bal && prevOk, errors: [...new Set(errors)], asOf: new Date().toISOString(), sendEnabled: false,
  };
  if (bal || px.price != null) { try { await env.OTP_KV.put(CACHE_KEY, JSON.stringify(view), { expirationTtl: 30 * 86400 }); } catch { /* best effort */ } }
  return view;
}

export function createDogeRoutes({ json }) {
  async function handle(request, url, env, cors, auth) {
    if (url.pathname.startsWith("/bot/")) {   // read-only copy of the same public view for the owner's bot (sync token)
      if (request.method !== "GET" || !(await auth.bot(request))) return json({ error: "unauthorized" }, 401, cors);
    } else {
      const a = await auth.user(request);
      if (a.response) return a.response;
    }
    const corsNs = { ...cors, "Cache-Control": "private, no-store, no-cache" };
    if (request.method !== "GET") return json({ error: "not_found" }, 404, cors);   // read-only: no POST of any kind
    return json(await readDogeView(env), 200, corsNs);
  }
  return { handle };
}
