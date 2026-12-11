// Receive-time cost basis for the self-custody wallet (Bradley, 2026-12-09):
//   "Every asset if the wallet received crypto the cost basis starts when it received the crypto."
//   "If you send crypto out of the wallet to a new address that wipes out that cost basis."
// Method: average cost per coin per network. Each receive (History bucket only; Requests/dust is never counted) adds amount x the USD price
// at the receive time (Coinbase Exchange 1-minute candle containing it; GeckoTerminal pool candles for DEX-only coins). Each send out removes the
// cost of the amount sent in proportion (average cost); sending everything leaves no cost basis, and a later receive starts a fresh one at its own
// receive-time price. A receive that matches a recorded wallet buy uses what that buy paid. A price that can't be loaded stays null: never guessed.
const UA = "DigitalAssetPro/1.0 (+https://digitalassetpro.io)";
const CB = "https://api.exchange.coinbase.com/products/";
// cbBTC is priced from BTC everywhere in this app (priceAs BTC), so its receive-time price is the BTC-USD candle.
export const CB_PRODUCT = { BNB: "BNB-USD", ETH: "ETH-USD", SOL: "SOL-USD", BTC: "BTC-USD", DOGE: "DOGE-USD", SHIB: "SHIB-USD", PEPE: "PEPE-USD", XRP: "XRP-USD", CBBTC: "BTC-USD", TON: "TON-USD" };
// DEX-only coins: the deepest pool. BABYDOGE is one asset in this app (one price on every network), so the liquid BSC BabyDoge/WBNB pool prices it everywhere;
// the Base BabyDoge pools are thin ($3k to $14k) and disagree with each other.
const GT_POOL = {
  BABYDOGE: { network: "bsc", pool: "0xc736ca3d9b1e90af4230bd8f9626528b3d4e0ee0", label: "GeckoTerminal BabyDoge/WBNB pool on BSC, 1-minute candle" },
  USDAILY: { network: "solana", pool: "en1WUCiM7UMmvuqEKdBybUGyNHAt4u8DkSuJ3RYK3zC", token: "CvbjdTr2JncrzyQG9i6wcFmwWRQZmjkZX6Tap6Mpmoon", label: "GeckoTerminal USDAILY pool on Solana, 1-minute candle" },
  // $MISSION: the MISSION/TON pool (tiny, trades rarely), so a receive is priced at the 1-minute candle containing it or the pool's last trade before it
  MISSION: { network: "ton", pool: "EQBiHr4_yylDbQKB4LwhJ4Y5VL8hosIMZcBF_FqAFDYq03_6", token: "EQDDhgqmuh16lpAaTvAqzQ-zo7_HqjrUNJxmIhFeXwVUSUAe", label: "GeckoTerminal MISSION/TON pool on TON, 1-minute candle" },
};
// A coin whose receives on one network are priced from that network's own pool (key "SYM@chain"): BabyDoge on TON is a separate jetton with its own
// STON.fi BabyDoge/TON pool, so a receive on TON is priced at that pool's 1-minute candle containing it, or the pool's last trade before it (USDAILY / $MISSION rule).
const GT_POOL_CHAIN = {
  "BABYDOGE@ton": { network: "ton", pool: "EQCBMaivtspMOH1xD4HeUUa86osOO1u9ReubYUgZ1knxHH8s", token: "EQCWDj49HFInSwSk49eAo476E1YBywLoFuSZ6OO3x7jmP2jn", label: "GeckoTerminal BabyDoge/TON pool (STON.fi) on TON, 1-minute candle" },
};
const GECKO_ID = { BABYDOGE: "baby-doge-coin", USDC: "usd-coin" };
export const COST_METHOD = "Average cost. Each receive costs its amount x the USD price at the receive time; a send out removes the cost of the amount sent in proportion (sending everything wipes it out); Requests dust isn't counted.";
const iso = (t) => new Date(t * 1000).toISOString();
const num = (x) => (x != null && Number.isFinite(Number(x)) ? Number(x) : null);
const r6 = (x) => Math.round(x * 1e6) / 1e6;
async function getJson(url, ms = 12000) {
  const tries = String(url).startsWith("https://api.geckoterminal.com") ? 4 : 2;   // GeckoTerminal counts per (shared) source IP: a few longer-spaced tries
  for (let attempt = 0; attempt < tries; attempt++) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms);
    try {
      const r = await fetch(url, { headers: { Accept: "application/json", "User-Agent": UA }, signal: ctl.signal });
      if (r.ok) return await r.json();
      if (r.status !== 429 && r.status < 500) return null;
    } catch { /* retry once */ } finally { clearTimeout(t); }
    await new Promise((res) => setTimeout(res, 1500 * (attempt + 1)));
  }
  return null;
}
/** Coinbase Exchange 1-minute candle containing t (close). If that minute had no trade, the latest earlier candle within 2 hours (flagged not exact). */
async function coinbasePrice(prod, t) {
  const S = t - (t % 60);
  const one = await getJson(`${CB}${prod}/candles?granularity=60&start=${iso(S)}&end=${iso(S + 60)}`);
  const hit = Array.isArray(one) ? one.find((c) => Number(c[0]) === S && Number(c[4]) > 0) : null;
  if (hit) return { price: Number(hit[4]), candleStart: iso(S), exact: true, source: `Coinbase Exchange ${prod} 1-minute candle close` };
  const back = await getJson(`${CB}${prod}/candles?granularity=60&start=${iso(S - 7200)}&end=${iso(S + 60)}`);
  const prev = Array.isArray(back) ? back.filter((c) => Number(c[0]) <= S && Number(c[4]) > 0).sort((a, b) => b[0] - a[0])[0] : null;
  if (prev) return { price: Number(prev[4]), candleStart: iso(Number(prev[0])), exact: Number(prev[0]) === S, source: `Coinbase Exchange ${prod} 1-minute candle close (last trade before the receive)` };
  return null;
}
/** GeckoTerminal pool: the 1-minute candle containing t, or the pool's last trade before it (the price in force at that moment). */
async function poolPrice(cfg, t) {
  const S = t - (t % 60);
  const d = await getJson(`https://api.geckoterminal.com/api/v2/networks/${cfg.network}/pools/${cfg.pool}/ohlcv/minute?aggregate=1&before_timestamp=${S + 59}&limit=3&currency=usd&token=base`);
  const list = d && d.data && d.data.attributes && d.data.attributes.ohlcv_list;
  const c = Array.isArray(list) ? list.filter((x) => Number(x[0]) <= S + 59 && Number(x[4]) > 0).sort((a, b) => b[0] - a[0])[0] : null;
  if (!c) return null;
  const exact = Number(c[0]) === S;
  return { price: Number(c[4]), candleStart: iso(Number(c[0])), exact, source: cfg.label + (exact ? "" : " (last trade before the receive)") };
}
async function geckoHourly(id, t) {
  const d = await getJson(`https://api.coingecko.com/api/v3/coins/${id}/market_chart/range?vs_currency=usd&from=${t - 4 * 3600}&to=${t + 3600}`);
  const p = d && Array.isArray(d.prices) ? d.prices.filter((x) => x[0] / 1000 <= t && x[1] > 0).sort((a, b) => b[0] - a[0])[0] : null;
  if (!p) return null;
  return { price: Number(p[1]), candleStart: iso(Math.floor(p[0] / 1000)), exact: false, source: "CoinGecko hourly price (nearest hour before the receive)" };
}
/** USD price at ISO time for a coin symbol, or null (never guessed). */
export async function priceAtReceive(symbol, at, chain) {
  const t = Math.floor(Date.parse(at) / 1000);
  if (!Number.isFinite(t)) return null;
  const s = String(symbol).toUpperCase();
  const own = chain ? GT_POOL_CHAIN[`${s}@${chain}`] : null;
  if (own) return poolPrice(own, t);   // never falls back to another network's price
  if (CB_PRODUCT[s]) return coinbasePrice(CB_PRODUCT[s], t);
  if (GT_POOL[s]) return (await poolPrice(GT_POOL[s], t)) || (GECKO_ID[s] ? await geckoHourly(GECKO_ID[s], t) : null);
  if (s === "USDC") return geckoHourly(GECKO_ID.USDC, t);   // Coinbase Exchange has no USDC-USD book: CoinGecko hourly price at the receive time
  return null;
}
// Price-cache key: "SYM|minute", or "SYM@chain|minute" for a network with its own pool (so BabyDoge on TON never reuses a BSC price, and the old keys stay valid).
const minuteKey = (sym, at, chain) => { const t = Math.floor(Date.parse(at) / 1000); const S = String(sym).toUpperCase(); return `${chain && GT_POOL_CHAIN[`${S}@${chain}`] ? `${S}@${chain}` : S}|${t - (t % 60)}`; };
export const COST_KEY = (sym) => "wallet:costbasis:prices:v1:" + String(sym).toUpperCase();
export async function loadPriceStore(env, sym) {
  try { const s = JSON.parse((await env.OTP_KV.get(COST_KEY(sym))) || "null"); if (s && s.prices) return { prices: s.prices, dirty: false }; } catch { /* none */ }
  return { prices: {}, dirty: false };
}
export async function savePriceStore(env, sym, store) {
  if (!store.dirty) return;
  // A price read while the receive's minute was still trading (candle not closed yet) is used for this answer but not kept, so the stored price is the final close.
  const keep = {}; let n = 0;
  for (const [k, v] of Object.entries(store.prices)) if (v && !v.provisional) { keep[k] = v; n++; }
  if (!n) return;
  try { await env.OTP_KV.put(COST_KEY(sym), JSON.stringify({ prices: keep, at: new Date().toISOString() }), { expirationTtl: 400 * 86400 }); } catch { /* best effort */ }
}
const isCounted = (r) => r && r.source === "onchain" && r.txHash && r.symbol && r.chain && num(r.qty) > 0 && !r.unknownToken;
/**
 * rows: /activity rows tagged by applyRequests (bucket "history" | "requests"). recorded: { lc(txHash): usdPaid } from filled wallet buys.
 * store: price cache from loadPriceStore (mutated). Returns { method, keys: { "SYM@chain": entry } }.
 * entry = { symbol, chain, remainingQty, remainingCostUsd, avgCost, usd (= remainingCostUsd, null when any receive is unpriced), receipts, sends, unpriced }
 */
export async function computeCostBasis(rows, { recorded = {}, store = { prices: {}, dirty: false }, maxFetch = 24 } = {}) {
  // Solana rows (SOL, USDAILY) carry type "deposit"/"withdraw" but no dir; read the direction from type when dir is missing.
  const withDir = (r) => (r && r.dir == null && (r.type === "deposit" || r.type === "withdraw")) ? { ...r, dir: r.type === "withdraw" ? "out" : "in" } : r;
  const list = (Array.isArray(rows) ? rows : []).map(withDir).filter(isCounted);
  const ins = list.filter((r) => r.dir === "in" && r.bucket !== "requests");
  const need = new Map();
  for (const r of ins) {
    if (recorded[String(r.txHash).toLowerCase()] > 0) continue;
    const k = minuteKey(r.symbol, r.at, r.chain);
    if (!store.prices[k] && !need.has(k)) need.set(k, r);
  }
  const todo = [...need.entries()].slice(0, maxFetch);
  for (let i = 0; i < todo.length; i += 8) {
    await Promise.all(todo.slice(i, i + 8).map(async ([k, r]) => {
      const p = await priceAtReceive(r.symbol, r.at, r.chain);
      if (p) {
        const S = Number(k.split("|")[1]);
        store.prices[k] = Date.now() / 1000 < S + 90 ? { ...p, provisional: true } : p;   // candle not closed yet: re-read next time
        store.dirty = true;
      }
    }));
  }
  const groups = new Map();
  for (const r of list) {
    if (r.dir === "in" && r.bucket === "requests") continue;
    if (r.dir !== "in" && r.dir !== "out") continue;
    if (r.dir === "out" && !r.counterparty && !r.sendOut) continue;   // a fee-only or self entry is not a send to another address (sendOut: a source that gives no recipient)
    const k = `${String(r.symbol).toUpperCase()}@${r.chain}`;
    (groups.get(k) || groups.set(k, []).get(k)).push(r);
  }
  const keys = {};
  for (const [k, g] of groups) {
    g.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : (a.dir === "in" ? -1 : 1)));
    const e = { symbol: g[0].symbol, chain: g[0].chain, remainingQty: 0, remainingCostUsd: 0, avgCost: null, usd: null, receipts: [], sends: [], unpriced: 0 };
    let qty = 0, cost = 0;
    for (const r of g) {
      const q = Number(r.qty);
      if (r.dir === "in") {
        const paid = recorded[String(r.txHash).toLowerCase()];
        const px = store.prices[minuteKey(r.symbol, r.at, r.chain)];
        let c = null, pr = null, src = null, exact = null, cs = null;
        if (paid > 0) { c = r6(paid); pr = r6(paid / q); src = "recorded wallet buy (what it paid)"; exact = true; }
        else if (px) { c = r6(q * px.price); pr = px.price; src = px.source; exact = px.exact; cs = px.candleStart; }
        e.receipts.push({ at: r.at, qty: q, price: pr, source: src, exact, candleStart: cs, costUsd: c, txHash: r.txHash, ...(r.status === "pending" ? { pending: true } : {}) });
        if (c == null) { e.unpriced++; continue; }
        qty += q; cost += c;
      } else {
        const take = Math.min(q, qty);
        const removed = qty > 0 ? cost * (take / qty) : 0;
        e.sends.push({ at: r.at, qty: q, to: r.counterparty || null, txHash: r.txHash, costRemovedUsd: r6(removed), allOfBalance: qty > 0 && take >= qty - 1e-12, ...(r.status === "pending" ? { pending: true } : {}) });
        qty -= take; cost -= removed;
        if (qty <= 1e-12) { qty = 0; cost = 0; }   // everything sent: the cost basis is wiped out; the next receive starts a new one
      }
    }
    e.remainingQty = Math.round(qty * 1e10) / 1e10; e.remainingCostUsd = r6(cost);   // quantity kept to 10 places (BTC has 8; r6 would round 0.00032603 to 0.000326)
    e.avgCost = qty > 0 ? cost / qty : null;
    e.usd = e.unpriced ? null : e.remainingCostUsd;
    keys[k] = e;
  }
  return { method: COST_METHOD, keys };
}
