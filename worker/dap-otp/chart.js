// Price history for the dashboard coin/stock chart. Proxies PUBLIC market data only (no keys, no account data).
//   GET /chart?symbol=STRK&range=1d|7d|1m|1y|all[&asset=crypto|stock][&product=STRK]
// Auth (done in worker.js): signed-in owner (Firebase ID token + 2FA gate) or the bot Bearer sync token.
// Crypto: Coinbase Exchange candles (USD pair), then Kraken OHLC, then GeckoTerminal / DexScreener (for coins those
// exchanges do not list, including sub-penny tokens such as BABYDOGE), then CoinGecko market_chart / OHLC. Each is
// tried when the one before fails or throttles our shared Cloudflare IP.  Stocks: Yahoo chart API (includes OHLC).
// Responses are cached (per isolate and in KV) so repeated taps do not hit the upstream APIs.
// Returns {symbol, asset, range, source, points:[[unixSeconds, close], ...], candles:[[t,o,h,l,c], ...]|null, fetchedAt}.
// candles is null when the source has no real OHLC (never fabricated from line points).

import { loadExt } from "./exthours.js";

const CB = "https://api.exchange.coinbase.com";
const KR = "https://api.kraken.com/0/public/OHLC";
const KR_TICKER = "https://api.kraken.com/0/public/Ticker";
const CG = "https://api.coingecko.com/api/v3";
const GT = "https://api.geckoterminal.com/api/v2";
const DS = "https://api.dexscreener.com/latest/dex";
const YH = "https://query1.finance.yahoo.com/v8/finance/chart";
const UA = "dap-otp-chart/1.0 (+https://digitalassetpro.io)";

export const RANGES = ["1d", "7d", "1m", "1y", "all"];
// Coinbase granularity (seconds) per range; "all" walks back in 300-candle daily chunks.
const CB_PLAN = { "1d": { gran: 300, span: 86400 }, "7d": { gran: 3600, span: 7 * 86400 }, "1m": { gran: 3600, span: 30 * 86400 }, "1y": { gran: 86400, span: 365 * 86400 }, all: { gran: 86400, span: null } };
// Kraken OHLC: {interval minutes, span seconds (null = everything Kraken has)}; returns at most the newest 720 candles.
const KR_PLAN = { "1d": { iv: 5, span: 86400 }, "7d": { iv: 60, span: 7 * 86400 }, "1m": { iv: 240, span: 30 * 86400 }, "1y": { iv: 1440, span: 365 * 86400 }, all: { iv: 10080, span: null } };
const KR_ALIAS = { BTC: "XBT", DOGE: "XDG" };
const CG_DAYS = { "1d": "1", "7d": "7", "1m": "30", "1y": "365", all: "365" };  // public CoinGecko caps history at 365 days (days=max returns 401)
// GeckoTerminal OHLCV: {timeframe, aggregate, span seconds (null = paginate history)}.
const GT_PLAN = { "1d": { tf: "minute", agg: 15, span: 86400 }, "7d": { tf: "hour", agg: 1, span: 7 * 86400 }, "1m": { tf: "hour", agg: 4, span: 30 * 86400 }, "1y": { tf: "day", agg: 1, span: 365 * 86400 }, all: { tf: "day", agg: 1, span: null } };
// Coins Coinbase/Kraken often lack. Pool is the highest-liquidity USD-quoted venue (optional; looked up if omitted).
const DEX_TOKENS = {
  BABYDOGE: { network: "bsc", address: "0xc748673057861a797275cd8a068abb95a902e8de", pool: "0xc736ca3d9b1e90af4230bd8f9626528b3d4e0ee0" },
  SHIB: { network: "eth", address: "0x95ad61b0a150d79219dcf64e1e6cc01f0b64c4ce" },
  PEPE: { network: "eth", address: "0x6982508145454ce325ddbe47a25d4ec3d2311933" },
  USDAILY: { network: "solana", address: "CvbjdTr2JncrzyQG9i6wcFmwWRQZmjkZX6Tap6Mpmoon", pool: "en1WUCiM7UMmvuqEKdBybUGyNHAt4u8DkSuJ3RYK3zC" },
  // $MISSION on TON: its only live venue is the (tiny) MISSION/TON pool; exchanges don't list it and CoinGecko's quote is months old.
  MISSION: { network: "ton", address: "EQDDhgqmuh16lpAaTvAqzQ-zo7_HqjrUNJxmIhFeXwVUSUAe", pool: "EQBiHr4_yylDbQKB4LwhJ4Y5VL8hosIMZcBF_FqAFDYq03_6", thin: true },
};
const YH_PLAN = { "1d": ["1d", "5m"], "7d": ["5d", "30m"], "1m": ["1mo", "1h"], "1y": ["1y", "1d"], all: ["max", "1wk"] };
const TTL_SEC = { "1d": 60, "7d": 300, "1m": 900, "1y": 3600, all: 3600 };
const MAX_POINTS = 900;
const MAX_ALL_CHUNKS = 10;

// Known CoinGecko ids (others are looked up through CoinGecko search once and remembered).
const GECKO_IDS = { BTC: "bitcoin", ETH: "ethereum", SOL: "solana", ZEC: "zcash", XRP: "ripple", DOGE: "dogecoin", ADA: "cardano", LINK: "chainlink", STRK: "starknet", BABYDOGE: "baby-doge-coin", SHIB: "shiba-inu", PEPE: "pepe", BNB: "binancecoin", CBBTC: "coinbase-wrapped-btc", TON: "the-open-network", USDC: "usd-coin" };

const mem = new Map();   // per-isolate cache: key -> {at, body}

class Unsupported extends Error {}

async function getJson(url, init) {
  let r;
  // GeckoTerminal's free tier counts per source IP and the Worker's egress IPs are shared, so its 429s are often a busy moment rather than a block:
  // it gets more, longer-spaced tries (about 9 s in all) before the browser fallback in dashboard.js takes over.
  const gt = String(url).startsWith(GT);
  const tries = gt ? 5 : 3;
  for (let attempt = 0; attempt < tries; attempt++) {
    r = await fetch(url, { ...init, headers: { Accept: "application/json", "User-Agent": UA, ...((init && init.headers) || {}) } });
    // Shared Cloudflare egress IPs get throttled / bounced now and then: a couple of backoff retries on 429 and 5xx.
    if (attempt < tries - 1 && (r.status === 429 || r.status >= 500)) { await new Promise((ok) => setTimeout(ok, (r.status === 429 ? (gt ? 1200 : 800) : 350) * (attempt + 1) + Math.floor(Math.random() * 300))); continue; }
    break;
  }
  if (r.status === 404) throw new Unsupported("not_found");
  if (!r.ok) {
    const e = new Error("upstream_" + r.status); e.status = r.status;
    if (r.status === 429) { e.retryAfter = r.headers.get("retry-after") || null; try { e.snippet = (await r.text()).slice(0, 80); } catch { /* none */ } }
    throw e;
  }
  return r.json();
}

function downsample(pts, max = MAX_POINTS) {
  if (pts.length <= max) return pts;
  const out = [];
  const step = (pts.length - 1) / (max - 1);
  for (let i = 0; i < max; i++) out.push(pts[Math.round(i * step)]);
  return out;
}

function cleanPoints(pts) {
  const out = [];
  let lastT = -1;
  for (const p of pts) {
    const t = Math.round(Number(p[0])), v = Number(p[1]);
    if (!Number.isFinite(t) || !Number.isFinite(v) || v <= 0 || t <= lastT) continue;
    out.push([t, v]);
    lastT = t;
  }
  return out;
}

// Real OHLC only: [t, open, high, low, close]. High/low are sanitized to include the body, never invented.
/** Bad-print filter for a THIN pool's candles ([t,o,h,l,c], oldest first). Rule: a price is a bad print when it is more than 10x above or below the median
 *  close of the (up to) 5 candles on each side. A candle whose CLOSE is a bad print is removed. In a kept candle a bad open becomes the previous kept close
 *  (the first candle: its own close), and a bad high / low is clamped to the candle's own open-close range. Only real prices are ever used. */
function cleanThinCandles(c) {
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

function cleanCandles(rows) {
  const out = [];
  let lastT = -1;
  for (const r of rows) {
    const t = Math.round(Number(r[0]));
    const o = Number(r[1]), h = Number(r[2]), l = Number(r[3]), c = Number(r[4]);
    if (!Number.isFinite(t) || t <= lastT) continue;
    if (![o, h, l, c].every((v) => Number.isFinite(v) && v > 0)) continue;
    out.push([t, o, Math.max(o, h, l, c), Math.min(o, h, l, c), c]);
    lastT = t;
  }
  return out;
}

// Bucket adjacent real candles so highs and lows survive (do not skip bars).
function downsampleCandles(cands, max = MAX_POINTS) {
  if (!cands || cands.length <= max) return cands || [];
  const out = [];
  const step = cands.length / max;
  for (let i = 0; i < max; i++) {
    const a = Math.floor(i * step);
    const b = Math.max(Math.floor((i + 1) * step), a + 1);
    const slice = cands.slice(a, b);
    if (!slice.length) continue;
    let hi = slice[0][2], lo = slice[0][3];
    for (const c of slice) { if (c[2] > hi) hi = c[2]; if (c[3] < lo) lo = c[3]; }
    out.push([slice[0][0], slice[0][1], hi, lo, slice[slice.length - 1][4]]);
  }
  return out;
}

function packSeries(points, candles) {
  const cands = candles && candles.length ? downsampleCandles(candles) : null;
  return { points: downsample(points), candles: cands && cands.length ? cands : null };
}

function asSeries(value) {
  if (Array.isArray(value)) return { points: value, candles: null };
  return { points: value.points, candles: value.candles || null };
}

// Coinbase candles are [time, low, high, open, close, volume], newest first, at most 300 per request.
async function coinbaseCandles(product, range) {
  const plan = CB_PLAN[range];
  const nowSec = Math.floor(Date.now() / 1000);
  const chunkSec = 300 * plan.gran;
  const all = [];
  const fetchChunk = async (startSec, endSec) => {
    const qs = new URLSearchParams({ granularity: String(plan.gran), start: new Date(startSec * 1000).toISOString(), end: new Date(endSec * 1000).toISOString() });
    const rows = await getJson(`${CB}/products/${encodeURIComponent(product)}-USD/candles?${qs}`);
    if (!Array.isArray(rows)) throw new Error("bad_candles");
    for (const c of rows) all.push([Number(c[0]), Number(c[3]), Number(c[2]), Number(c[1]), Number(c[4])]);
    return rows.length;
  };
  if (plan.span) {
    const start = nowSec - plan.span;
    for (let s = start; s < nowSec; s += chunkSec) await fetchChunk(s, Math.min(s + chunkSec, nowSec));
  } else {
    let end = nowSec;
    for (let i = 0; i < MAX_ALL_CHUNKS; i++) {
      const n = await fetchChunk(end - chunkSec, end);
      if (!n) break;
      end -= chunkSec;
    }
  }
  const candles = cleanCandles(all.sort((a, b) => a[0] - b[0]));
  const pts = candles.map((c) => [c[0], c[4]]);
  if (pts.length < 2) throw new Unsupported("no_candles");
  return packSeries(pts, candles);
}

async function krakenSeries(symbol, range) {
  const plan = KR_PLAN[range];
  const qs = new URLSearchParams({ pair: (KR_ALIAS[symbol] || symbol) + "USD", interval: String(plan.iv) });
  if (plan.span) qs.set("since", String(Math.floor(Date.now() / 1000) - plan.span));
  const d = await getJson(`${KR}?${qs}`);
  if (d && Array.isArray(d.error) && d.error.length) {
    if (d.error.some((e) => /Unknown asset pair/i.test(e))) throw new Unsupported("kraken_unknown_pair");
    throw new Error("upstream_kraken:" + String(d.error[0]).slice(0, 40));
  }
  const res = d && d.result;
  const key = res && Object.keys(res).find((k) => k !== "last");
  const candles = cleanCandles(((key && res[key]) || []).map((c) => [Number(c[0]), Number(c[1]), Number(c[2]), Number(c[3]), Number(c[4])]));
  const pts = candles.map((c) => [c[0], c[4]]);
  if (pts.length < 2) throw new Unsupported("no_kraken_candles");
  return packSeries(pts, candles);
}

async function geckoId(env, symbol) {
  if (GECKO_IDS[symbol]) return GECKO_IDS[symbol];
  const key = "chart:gid:" + symbol;
  const cached = await env.OTP_KV.get(key);
  if (cached) return cached === "-" ? null : cached;
  const d = await getJson(`${CG}/search?query=${encodeURIComponent(symbol)}`);
  const hits = ((d && d.coins) || []).filter((c) => String(c.symbol).toUpperCase() === symbol);
  hits.sort((a, b) => (a.market_cap_rank || 1e9) - (b.market_cap_rank || 1e9));
  const id = hits[0] ? hits[0].id : null;
  await env.OTP_KV.put(key, id || "-", { expirationTtl: id ? 7 * 86400 : 3600 });
  return id;
}

async function geckoSeries(env, symbol, range) {
  const id = await geckoId(env, symbol);
  if (!id) throw new Unsupported("no_gecko_id");
  const days = CG_DAYS[range];
  const chartP = getJson(`${CG}/coins/${encodeURIComponent(id)}/market_chart?vs_currency=usd&days=${days}`);
  const ohlcP = getJson(`${CG}/coins/${encodeURIComponent(id)}/ohlc?vs_currency=usd&days=${days}`);
  const [chartR, ohlcR] = await Promise.allSettled([chartP, ohlcP]);
  let pts = [];
  if (chartR.status === "fulfilled") {
    pts = cleanPoints(((chartR.value && chartR.value.prices) || []).map((p) => [Number(p[0]) / 1000, Number(p[1])]));
  }
  let candles = null;
  if (ohlcR.status === "fulfilled" && Array.isArray(ohlcR.value)) {
    const raw = cleanCandles(ohlcR.value.map((c) => [Number(c[0]) / 1000, c[1], c[2], c[3], c[4]]));
    if (raw.length) candles = raw;
  }
  if (pts.length < 2 && candles && candles.length) pts = candles.map((c) => [c[0], c[4]]);
  if (pts.length < 2) {
    if (chartR.status === "rejected") throw chartR.reason;
    if (ohlcR.status === "rejected") throw ohlcR.reason;
    throw new Unsupported("no_prices");
  }
  return packSeries(pts, candles);
}

async function yahooSeries(symbol, range) {
  const [r, i] = YH_PLAN[range];
  const d = await getJson(`${YH}/${encodeURIComponent(symbol)}?range=${r}&interval=${i}&includePrePost=false`, { headers: { "User-Agent": "Mozilla/5.0 (compatible; dap-otp-chart/1.0)" } });
  const res = d && d.chart && d.chart.result && d.chart.result[0];
  if (!res || !Array.isArray(res.timestamp)) throw new Unsupported("no_stock");
  const q = (res.indicators && res.indicators.quote && res.indicators.quote[0]) || {};
  const opens = q.open || [], highs = q.high || [], lows = q.low || [], closes = q.close || [];
  const candles = cleanCandles(res.timestamp.map((t, k) => [t, opens[k], highs[k], lows[k], closes[k]]));
  const pts = cleanPoints(res.timestamp.map((t, k) => [t, closes[k]]));
  if (pts.length < 2) throw new Unsupported("no_prices");
  return packSeries(pts, candles);
}

function cryptoSources(env, symbol, product, kind, range) {
  const dexFirst = !!dexToken(symbol);
  const dex = kind === "series"
    ? [["geckoterminal", () => geckoTerminalSeries(env, symbol, range)]]
    : [["geckoterminal", () => geckoTerminalPrice(env, symbol)], ["dexscreener", () => dexScreenerPrice(env, symbol)]];
  const cg = kind === "series"
    ? [["coingecko", () => geckoSeries(env, symbol, range)]]
    : [["coingecko", () => geckoPrice(env, symbol)]];
  const exch = kind === "series"
    ? [["coinbase", () => coinbaseCandles(product, range)], ["kraken", () => krakenSeries(symbol, range)]]
    : [["coinbase", () => coinbasePrice(product)], ["kraken", () => krakenPrice(symbol)]];
  // Known DEX-only coins (BABYDOGE, SHIB, PEPE, …): skip Coinbase/Kraken 404s and try GeckoTerminal before
  // CoinGecko, whose shared-IP rate limit is what used to blank the chart.
  return dexFirst ? [...dex, ...cg] : [...exch, ...dex, ...cg];
}

async function firstSource(sources) {
  const errs = [];
  for (const [name, run] of sources) {
    try { return { source: name, value: await run() }; }
    catch (e) { errs.push([name, e instanceof Unsupported ? "unsupported" : String(e && e.message || e) + (e && e.status === 429 ? `(ra=${e.retryAfter || "-"} ${String(e.snippet || "").replace(/\s+/g, " ").slice(0, 50)})` : "")]); }
  }
  // Nobody has the coin: unsupported. Any source failing for another reason (blocked, rate limited, down): upstream trouble.
  if (errs.every(([, m]) => m === "unsupported")) throw new Unsupported("no_source");
  throw new Error("upstream " + errs.map(([n, m]) => `${n}=${m}`).join(" "));
}

export async function loadSeries(env, { symbol, asset, range, product }) {
  if (asset === "stock") {
    const s = await yahooSeries(symbol, range);
    return { source: "yahoo", points: s.points, candles: s.candles };
  }
  const s = await firstSource(cryptoSources(env, symbol, product || symbol, "series", range));
  const v = asSeries(s.value);
  return { source: s.source, points: v.points, candles: v.candles };
}


export async function loadQuote(env, { symbol, asset, product }) {
  if (asset === "stock") return { source: "yahoo", price: await yahooPrice(symbol) };
  const s = await firstSource(cryptoSources(env, symbol, product || symbol, "quote"));
  return { source: s.source, price: s.value };
}

async function coinbasePrice(product) {
  const d = await getJson(`${CB}/products/${encodeURIComponent(product)}-USD/ticker`);
  const p = Number(d && d.price);
  if (!(p > 0)) throw new Error("bad_ticker");
  return p;
}

async function krakenPrice(symbol) {
  const d = await getJson(`${KR_TICKER}?pair=${encodeURIComponent((KR_ALIAS[symbol] || symbol) + "USD")}`);
  if (d && Array.isArray(d.error) && d.error.length) {
    if (d.error.some((e) => /Unknown asset pair/i.test(e))) throw new Unsupported("kraken_unknown_pair");
    throw new Error("upstream_kraken:" + String(d.error[0]).slice(0, 40));
  }
  const res = d && d.result;
  const key = res && Object.keys(res)[0];
  const p = Number(key && res[key] && res[key].c && res[key].c[0]);
  if (!(p > 0)) throw new Unsupported("no_kraken_ticker");
  return p;
}

async function geckoPrice(env, symbol) {
  const id = await geckoId(env, symbol);
  if (!id) throw new Unsupported("no_gecko_id");
  // precision=18 keeps sub-penny coins (BABYDOGE ~1e-10) from rounding to 0.
  const d = await getJson(`${CG}/simple/price?ids=${encodeURIComponent(id)}&vs_currencies=usd&precision=18`);
  const p = Number(d && d[id] && d[id].usd);
  if (!(p > 0)) throw new Unsupported("no_gecko_price");
  return p;
}

function dexToken(symbol) {
  return DEX_TOKENS[symbol] || null;
}

async function geckoTerminalPool(env, symbol) {
  const tok = dexToken(symbol);
  if (!tok) throw new Unsupported("no_dex_token");
  if (tok.pool) return { network: tok.network, pool: tok.pool };
  const key = "chart:gtpool:" + symbol;
  const cached = await env.OTP_KV.get(key);
  if (cached) { try { return JSON.parse(cached); } catch { /* refetch */ } }
  const d = await getJson(`${GT}/networks/${encodeURIComponent(tok.network)}/tokens/${tok.address}/pools?page=1`);
  const pool = d && d.data && d.data[0] && d.data[0].attributes && d.data[0].attributes.address;
  if (!pool) throw new Unsupported("no_gt_pool");
  const info = { network: tok.network, pool: String(pool) };
  try { await env.OTP_KV.put(key, JSON.stringify(info), { expirationTtl: 7 * 86400 }); } catch { /* best effort */ }
  return info;
}

async function geckoTerminalSeries(env, symbol, range) {
  const info = await geckoTerminalPool(env, symbol);
  const plan = GT_PLAN[range];
  const nowSec = Math.floor(Date.now() / 1000);
  const all = [];
  let before = nowSec + 60;
  const maxPages = plan.span ? 4 : 8;
  for (let i = 0; i < maxPages; i++) {
    const qs = new URLSearchParams({ aggregate: String(plan.agg), limit: "1000", currency: "usd", before_timestamp: String(before) });
    let d;
    try {
      d = await getJson(`${GT}/networks/${encodeURIComponent(info.network)}/pools/${info.pool}/ohlcv/${plan.tf}?${qs}`);
    } catch (e) {
      // A later page getting throttled should not blank the chart if we already have candles.
      if (all.length) break;
      throw e;
    }
    const rows = (d && d.data && d.data.attributes && d.data.attributes.ohlcv_list) || [];
    if (!rows.length) break;
    for (const c of rows) all.push([Number(c[0]), Number(c[1]), Number(c[2]), Number(c[3]), Number(c[4])]);
    const oldest = Number(rows[rows.length - 1][0]);
    if (!Number.isFinite(oldest) || oldest >= before) break;
    if (plan.span && oldest <= nowSec - plan.span) break;
    before = oldest;
    if (i + 1 < maxPages) await new Promise((ok) => setTimeout(ok, 120));
  }
  let candles = cleanCandles(all.sort((a, b) => a[0] - b[0]));
  if (dexToken(symbol).thin) candles = cleanThinCandles(candles);   // MISSION/TON: a pool with cents of liquidity prints bad prices (see cleanThinCandles)
  if (plan.span) {
    const cut = nowSec - plan.span - 3600;
    const inRange = candles.filter((c) => c[0] >= cut);
    if (inRange.length) candles = inRange;
    else candles = [];   // do not invent bars for a quiet/new pool; the line may still be padded below
  }
  let pts = candles.map((c) => [c[0], c[4]]);
  if (plan.span && !pts.length && all.length) {
    // Last known close, used only for a flat line so the chart can render — never turned into candles.
    const last = cleanCandles(all.sort((a, b) => a[0] - b[0]));
    if (last.length) {
      const px = last[last.length - 1][4];
      pts = [[nowSec - plan.span, px], [nowSec, px]];
    }
  }
  // Brand-new or quiet pools may have only one candle; pad a flat second point so the line can render.
  if (pts.length === 1) {
    const t0 = pts[0][0], px = pts[0][1];
    pts = t0 < nowSec ? [[t0, px], [nowSec, px]] : [[t0 - 3600, px], [t0, px]];
  }
  if (pts.length < 2) throw new Unsupported("no_gt_candles");
  return packSeries(pts, candles);
}

async function geckoTerminalPrice(env, symbol) {
  const tok = dexToken(symbol);
  if (!tok) throw new Unsupported("no_dex_token");
  try {
    const d = await getJson(`${GT}/networks/${encodeURIComponent(tok.network)}/tokens/${tok.address}`);
    const p = Number(d && d.data && d.data.attributes && d.data.attributes.price_usd);
    if (p > 0) return p;
  } catch { /* some tokens (USDAILY) have no token-level price; use the pool. */ }
  const info = await geckoTerminalPool(env, symbol);
  const d = await getJson(`${GT}/networks/${encodeURIComponent(info.network)}/pools/${info.pool}`);
  const p = Number(d && d.data && d.data.attributes && d.data.attributes.base_token_price_usd);
  if (!(p > 0)) throw new Unsupported("no_gt_price");
  return p;
}

async function dexScreenerPrice(env, symbol) {
  const tok = dexToken(symbol);
  if (!tok) throw new Unsupported("no_dex_token");
  const d = await getJson(`${DS}/tokens/${tok.address}`);
  const pairs = ((d && d.pairs) || []).filter((p) => Number(p.priceUsd) > 0)
    .sort((a, b) => Number((b.liquidity && b.liquidity.usd) || 0) - Number((a.liquidity && a.liquidity.usd) || 0));
  const p = Number(pairs[0] && pairs[0].priceUsd);
  if (!(p > 0)) throw new Unsupported("no_dex_price");
  return p;
}

async function yahooPrice(symbol) {
  const d = await getJson(`${YH}/${encodeURIComponent(symbol)}?range=1d&interval=1m&includePrePost=true`, { headers: { "User-Agent": "Mozilla/5.0 (compatible; dap-otp-chart/1.0)" } });
  const res = d && d.chart && d.chart.result && d.chart.result[0];
  const meta = res && res.meta;
  let p = Number(meta && (meta.regularMarketPrice || meta.postMarketPrice || meta.previousClose));
  if (!(p > 0) && res) {
    const closes = (res.indicators && res.indicators.quote && res.indicators.quote[0] && res.indicators.quote[0].close) || [];
    for (let i = closes.length - 1; i >= 0; i--) { if (Number(closes[i]) > 0) { p = Number(closes[i]); break; } }
  }
  if (!(p > 0)) throw new Unsupported("no_stock_price");
  return p;
}

export function createChart({ json }) {
  async function handle(request, url, env, cors) {
    if (request.method !== "GET") return json({ error: "not_found" }, 404, cors);
    const symbol = String(url.searchParams.get("symbol") || "").trim().toUpperCase().replace(/-USD$/, "");
    const range = String(url.searchParams.get("range") || "7d").toLowerCase();
    const asset = String(url.searchParams.get("asset") || "crypto").toLowerCase();
    let product = String(url.searchParams.get("product") || "").trim().toUpperCase().replace(/-USD$/, "");
    if (!RANGES.includes(range)) return json({ error: "invalid_range", allowed: RANGES }, 400, cors);
    if (asset !== "crypto" && asset !== "stock") return json({ error: "invalid_asset" }, 400, cors);
    const symOk = asset === "stock" ? /^[A-Z]{1,5}([.-][A-Z]{1,2})?$/.test(symbol) : /^[A-Z0-9]{2,10}$/.test(symbol);
    if (!symOk) return json({ error: "invalid_symbol" }, 400, cors);
    if (product && !/^[A-Z0-9]{2,10}$/.test(product)) product = "";

    const key = `chart:v2:${asset}:${symbol}:${range}`;
    const ttl = TTL_SEC[range];
    const now = Date.now();
    const headers = { ...cors, "Content-Type": "application/json", "Cache-Control": `private, max-age=${Math.min(60, ttl)}` };
    const m = mem.get(key);
    if (m && now - m.at < ttl * 1000) return new Response(m.body, { status: 200, headers });
    let stale = m ? m.body : null;
    try {
      const raw = await env.OTP_KV.get(key);
      if (raw) {
        const o = JSON.parse(raw);
        if (now - Number(o.fetchedAt || 0) < ttl * 1000) { mem.set(key, { at: now, body: raw }); return new Response(raw, { status: 200, headers }); }
        stale = stale || raw;
      }
    } catch { /* cache is best effort */ }

    try {
      const s = await loadSeries(env, { symbol, asset, range, product });
      const body = JSON.stringify({ symbol, asset, range, source: s.source, points: s.points, candles: s.candles || null, fetchedAt: now });
      mem.set(key, { at: now, body });
      try { await env.OTP_KV.put(key, body, { expirationTtl: Math.max(3600, ttl * 4) }); } catch { /* best effort */ }
      return new Response(body, { status: 200, headers });
    } catch (e) {
      if (stale) return new Response(stale, { status: 200, headers });   // serve the last good copy if upstream is down
      if (e instanceof Unsupported) return json({ error: "unsupported", message: asset === "stock" ? "No price history is available for this stock." : "No price history is available for this coin." }, 404, cors);
      console.error("chart upstream", String(e && e.message || e));
      return json({ error: "upstream_error", detail: String(e && e.message || e).slice(0, 200), message: "Price history is temporarily unavailable. Try again shortly." }, 502, cors);
    }
  }

  async function handleQuotes(request, url, env, cors) {
    if (request.method !== "GET") return json({ error: "not_found" }, 404, cors);
    const raw = String(url.searchParams.get("symbols") || "").trim();
    const assetParam = String(url.searchParams.get("assets") || url.searchParams.get("asset") || "").trim();
    const parts = raw.split(",").map((s) => s.trim()).filter(Boolean).slice(0, 40);
    if (!parts.length) return json({ error: "invalid_symbols" }, 400, cors);
    const assetList = assetParam.split(",").map((s) => s.trim().toLowerCase());
    const items = [];
    for (let i = 0; i < parts.length; i++) {
      const bits = parts[i].split(":");
      const symbol = String(bits[0] || "").trim().toUpperCase().replace(/-USD$/, "");
      const asset = String(bits[1] || assetList[i] || "crypto").toLowerCase() === "stock" ? "stock" : "crypto";
      const symOk = asset === "stock" ? /^[A-Z]{1,5}([.-][A-Z]{1,2})?$/.test(symbol) : /^[A-Z0-9]{2,10}$/.test(symbol);
      if (!symOk) return json({ error: "invalid_symbol", symbol }, 400, cors);
      items.push({ symbol, asset, product: symbol });
    }
    const quotes = {};
    await Promise.all(items.map(async (it) => {
      try {
        const q = await loadQuote(env, it);
        quotes[it.symbol] = { price: q.price, source: q.source, asset: it.asset };
      } catch (e) {
        quotes[it.symbol] = { error: e instanceof Unsupported ? "unsupported" : "unavailable", asset: it.asset };
      }
    }));
    // ext=1: premarket / after-hours price for stocks (see exthours.js) and the market session. Capped to keep subrequests low.
    let session = null;
    if (url.searchParams.get("ext") === "1") {
      const stocks = items.filter((it) => it.asset === "stock").slice(0, 12);
      const refs = new Set(stocks.map((it) => it.symbol));
      if (!refs.has("SPY")) stocks.push({ symbol: "SPY", asset: "stock", ref: true });
      await Promise.all(stocks.map(async (it) => {
        try {
          const x = await loadExt(it.symbol);
          if (it.symbol === "SPY") session = x.session;
          if (it.ref) return;
          quotes[it.symbol] = { ...(quotes[it.symbol] || {}), session: x.session, ext: x.ext };
        } catch (e) {
          if (it.ref) return;
          quotes[it.symbol] = { ...(quotes[it.symbol] || {}), ext: null, extError: e && e.unsupported ? "unsupported" : "unavailable" };
        }
      }));
    }
    return json({ quotes, session, fetchedAt: new Date().toISOString() }, 200, cors);
  }

  return { handle, handleQuotes };
}
