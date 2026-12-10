// $MISSION (MissionPawsible on TON) price reads done in the BROWSER, from the MISSION/TON GeckoTerminal pool: the only live venue (exchanges don't list it).
// The Worker reads the same pool, but GeckoTerminal limits requests per source IP and the Worker's IPs are shared, so its read can come back 429.
// When that happens the dashboard and the tax page fill the gap here, with the same rules as worker/dap-otp/costbasis.js:
//   price now      = the pool's last trade;
//   price at a receive = the 1-minute candle containing it, else the pool's last trade before it.
// Public data only, no keys. Nothing is guessed: no trade found = null (the caller keeps its dash and says why).
export const MISSION_POOL = "EQBiHr4_yylDbQKB4LwhJ4Y5VL8hosIMZcBF_FqAFDYq03_6";
export const MISSION_MASTER = "EQDDhgqmuh16lpAaTvAqzQ-zo7_HqjrUNJxmIhFeXwVUSUAe";
const GT = "https://api.geckoterminal.com/api/v2/networks/ton/pools/" + MISSION_POOL;
const KEY = "dap:mission-receive-prices:v1";
const fin = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const iso = (t) => new Date(t * 1000).toISOString();
async function gj(url, fetchImpl) {
  for (let i = 0; i < 2; i++) {
    try {
      const r = await fetchImpl(url, { headers: { Accept: "application/json" } });
      if (r.ok) return await r.json();
      if (r.status !== 429) return null;
    } catch { /* retry once */ }
    await new Promise((ok) => setTimeout(ok, 1500));
  }
  return null;
}
/** { price, asOf (ISO of the trade), kind: "trade" | "candle" } or null. */
export async function missionLastTrade(fetchImpl = fetch, pool = MISSION_POOL, master = MISSION_MASTER) {
  const GT = "https://api.geckoterminal.com/api/v2/networks/ton/pools/" + pool, MISSION_MASTER_ = master;
  const d = await gj(GT + "/trades", fetchImpl);
  const list = (d && Array.isArray(d.data) ? d.data : []).map((x) => x && x.attributes).filter((a) => a && !a.is_anomalous && Date.parse(a.block_timestamp) > 0)
    .sort((x, y) => Date.parse(y.block_timestamp) - Date.parse(x.block_timestamp));
  for (const a of list) {
    const px = a.to_token_address === MISSION_MASTER_ ? fin(a.price_to_in_usd) : a.from_token_address === MISSION_MASTER_ ? fin(a.price_from_in_usd) : null;
    if (px > 0) return { price: px, asOf: new Date(Date.parse(a.block_timestamp)).toISOString(), kind: "trade" };
  }
  const c = await gj(`${GT}/ohlcv/minute?aggregate=1&limit=1&currency=usd&token=base&before_timestamp=${Math.floor(Date.now() / 1000) + 60}`, fetchImpl);
  const l = c && c.data && c.data.attributes && c.data.attributes.ohlcv_list;
  const k = Array.isArray(l) ? l.filter((x) => fin(x[4]) > 0).sort((x, y) => y[0] - x[0])[0] : null;
  return k ? { price: Number(k[4]), asOf: iso(Number(k[0])), kind: "candle" } : null;
}
function readCache() { try { return JSON.parse(localStorage.getItem(KEY) || "{}") || {}; } catch { return {}; } }
function writeCache(o) { try { localStorage.setItem(KEY, JSON.stringify(o)); } catch { /* private mode */ } }
/** Price at the receive time `at` (ISO): { price, candleStart, exact, source } or null. Found prices are remembered (a past minute never changes). */
export async function missionPriceAt(at, fetchImpl = fetch, pool = MISSION_POOL, label = "GeckoTerminal MISSION/TON pool on TON, 1-minute candle") {
  const t = Math.floor(Date.parse(at) / 1000);
  if (!Number.isFinite(t)) return null;
  const GT = "https://api.geckoterminal.com/api/v2/networks/ton/pools/" + pool;
  const S = t - (t % 60), cache = readCache(), ck = pool === MISSION_POOL ? S : pool + "|" + S;
  if (cache[ck]) return cache[ck];
  const d = await gj(`${GT}/ohlcv/minute?aggregate=1&before_timestamp=${S + 59}&limit=3&currency=usd&token=base`, fetchImpl);
  const l = d && d.data && d.data.attributes && d.data.attributes.ohlcv_list;
  const c = Array.isArray(l) ? l.filter((x) => Number(x[0]) <= S + 59 && fin(x[4]) > 0).sort((x, y) => y[0] - x[0])[0] : null;
  if (!c) return null;
  const exact = Number(c[0]) === S;
  const p = { price: Number(c[4]), candleStart: iso(Number(c[0])), exact, source: label + (exact ? "" : " (last trade before the receive)") };
  cache[ck] = p; writeCache(cache);
  return p;
}
/** Re-price the unpriced receipts of one Worker cost-basis entry (MISSION@ton) and redo its average-cost arithmetic (same rules as costbasis.js). */
// BabyDoge on TON: same rules, its own STON.fi BabyDoge/TON pool (worker/dap-otp/costbasis.js GT_POOL_CHAIN "BABYDOGE@ton").
export const BABYDOGE_TON_POOL = "EQCBMaivtspMOH1xD4HeUUa86osOO1u9ReubYUgZ1knxHH8s";
export const BABYDOGE_TON_MASTER = "EQCWDj49HFInSwSk49eAo476E1YBywLoFuSZ6OO3x7jmP2jn";
const BABYDOGE_TON_LABEL = "GeckoTerminal BabyDoge/TON pool (STON.fi) on TON, 1-minute candle";
export const babyDogeTonLastTrade = (fetchImpl = fetch) => missionLastTrade(fetchImpl, BABYDOGE_TON_POOL, BABYDOGE_TON_MASTER);
export const fillBabyDogeTonEntry = (entry, fetchImpl = fetch) => fillMissionEntry(entry, fetchImpl, (at, f) => missionPriceAt(at, f, BABYDOGE_TON_POOL, BABYDOGE_TON_LABEL));
export async function fillMissionEntry(entry, fetchImpl = fetch, priceAt = missionPriceAt) {
  if (!entry || !(entry.unpriced > 0)) return entry;
  const receipts = [];
  for (const r of entry.receipts || []) {
    if (r.costUsd != null) { receipts.push(r); continue; }
    const p = await priceAt(r.at, fetchImpl);
    receipts.push(p ? { ...r, price: p.price, source: p.source, exact: p.exact, candleStart: p.candleStart, costUsd: Math.round(Number(r.qty) * p.price * 1e6) / 1e6 } : r);
  }
  const ev = [...receipts.map((r) => ({ k: "in", r })), ...(entry.sends || []).map((s) => ({ k: "out", r: s }))]
    .sort((a, b) => (a.r.at < b.r.at ? -1 : a.r.at > b.r.at ? 1 : a.k === "in" ? -1 : 1));
  let qty = 0, cost = 0, unpriced = 0;
  for (const e of ev) {
    const q = Number(e.r.qty);
    if (e.k === "in") { if (e.r.costUsd == null) { unpriced++; continue; } qty += q; cost += e.r.costUsd; }
    else { const take = Math.min(q, qty), removed = qty > 0 ? cost * (take / qty) : 0; qty -= take; cost -= removed; if (qty <= 1e-12) { qty = 0; cost = 0; } }
  }
  const remainingCostUsd = Math.round(cost * 1e6) / 1e6;
  return { ...entry, receipts, unpriced, remainingQty: Math.round(qty * 1e10) / 1e10, remainingCostUsd, avgCost: qty > 0 ? cost / qty : null, usd: unpriced ? null : remainingCostUsd };
}

/** Bad-print filter for a THIN pool's candles ([t,o,h,l,c], oldest first). Rule: a price is a bad print when it is more than 10x above or below the median
 *  close of the (up to) 5 candles on each side. A candle whose CLOSE is a bad print is removed. In a kept candle a bad open becomes the previous kept close
 *  (the first candle: its own close), and a bad high / low is clamped to the candle's own open-close range. Only real prices are ever used. */
export function cleanThinCandles(c) {
  if (!Array.isArray(c) || c.length < 4) return c;
  const med = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const bad = (v, ref) => !(v > ref / 10 && v < ref * 10);
  const out = [];
  for (let i = 0; i < c.length; i++) {
    const nb = []; for (let j = Math.max(0, i - 5); j <= Math.min(c.length - 1, i + 5); j++) if (j !== i) nb.push(c[j][4]);
    const ref = med(nb);
    const [t, o, h, l, cl] = c[i];
    if (bad(cl, ref)) continue;
    const op = bad(o, ref) ? (out.length ? out[out.length - 1][4] : cl) : o;
    const hi = Math.max(op, cl), lo = Math.min(op, cl);
    out.push([t, op, bad(h, ref) ? hi : Math.max(h, hi), bad(l, ref) ? lo : Math.min(l, lo), cl]);
  }
  return out;
}
