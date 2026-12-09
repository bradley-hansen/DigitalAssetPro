// Premarket / after-hours prices for stocks (PUBLIC market data only, no keys, no account data).
// Source: Yahoo Finance chart API with includePrePost=true (1-minute bars) + the official daily close, the same upstream the
// dashboard's stock chart already uses. The Robinhood MCP quote (get_equity_quotes) also carries last_non_reg_trade_price, but only
// the box can call the MCP, never this Worker, so the website uses Yahoo.
// Session windows come from Yahoo's per-day tradingPeriods (so holidays and early closes are right):
//   premarket 4:00 to 9:30 AM ET, regular 9:30 AM to 4:00 PM ET, after hours 4:00 to 8:00 PM ET.
// Rule: show the newest extended-hours bar only if it is newer than the newest regular-session bar, so during regular hours
// nothing shows, and overnight / weekends show the last extended-hours price with its time. Nothing is ever estimated.

const YH = "https://query1.finance.yahoo.com/v8/finance/chart";
const YH_HEADERS = { "User-Agent": "Mozilla/5.0 (compatible; dap-otp-chart/1.0)", Accept: "application/json" };
const ET_DATE = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
export const etDate = (sec) => ET_DATE.format(new Date(sec * 1000));
const round4 = (n) => Math.round(n * 1e4) / 1e4;

function periodsOf(meta) {
  const tp = (meta && meta.tradingPeriods) || {};
  const flat = (a) => (Array.isArray(a) ? a.flat().filter((p) => p && Number.isFinite(p.start) && Number.isFinite(p.end)) : []);
  return { pre: flat(tp.pre), regular: flat(tp.regular), post: flat(tp.post) };
}
const within = (list, t) => list.some((p) => t >= p.start && t < p.end);

/** Market session at nowSec from a chart result's tradingPeriods: premarket | regular | after_hours | closed. */
export function sessionAt(meta, nowSec) {
  const p = periodsOf(meta);
  if (within(p.pre, nowSec)) return "premarket";
  if (within(p.regular, nowSec)) return "regular";
  if (within(p.post, nowSec)) return "after_hours";
  return "closed";
}

/**
 * chart: Yahoo result[0] for range=2d&interval=1m&includePrePost=true. daily: Yahoo result[0] for range=1mo&interval=1d (official closes).
 * Returns {session, ext: null | {kind:"premarket"|"after_hours", price, time, close, closeDate, change, changePct, live}}.
 */
export function buildExt(chart, daily, nowSec) {
  const meta = chart && chart.meta;
  const ts = (chart && chart.timestamp) || [];
  const q = (chart && chart.indicators && chart.indicators.quote && chart.indicators.quote[0]) || {};
  const closes = q.close || [];
  const p = periodsOf(meta);
  const session = sessionAt(meta, nowSec);
  let lastReg = -1, lastExt = -1, extKind = null;
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i], c = Number(closes[i]);
    if (!(c > 0) || t > nowSec) continue;
    if (within(p.regular, t)) { if (t > lastReg) lastReg = t; }
    else if (within(p.pre, t)) { if (t > lastExt) { lastExt = t; extKind = "premarket"; } }
    else if (within(p.post, t)) { if (t > lastExt) { lastExt = t; extKind = "after_hours"; } }
  }
  if (lastExt < 0 || lastExt < lastReg) return { session, ext: null };
  // 1-minute bar: its start time is the quote time (to the minute); the price is that bar's close
  const idx = ts.indexOf(lastExt);
  const price = Number(closes[idx]);
  // baseline: official regular-session close of the newest regular day before this extended bar
  let closeDate = null, close = null;
  const regBefore = p.regular.filter((r) => r.end <= lastExt + 1).sort((a, b) => b.end - a.end)[0];
  if (regBefore) {
    closeDate = etDate(regBefore.start);
    const dts = (daily && daily.timestamp) || [], dcl = (daily && daily.indicators && daily.indicators.quote && daily.indicators.quote[0] && daily.indicators.quote[0].close) || [];
    for (let i = 0; i < dts.length; i++) if (etDate(dts[i]) === closeDate && Number(dcl[i]) > 0) close = Number(dcl[i]);
    if (close == null) {   // official close unavailable: the last regular 1-minute bar of that day, labeled as such by the caller
      for (let i = ts.length - 1; i >= 0; i--) if (ts[i] >= regBefore.start && ts[i] < regBefore.end && Number(closes[i]) > 0) { close = Number(closes[i]); break; }
    }
  }
  const change = close > 0 ? round4(price - close) : null;
  const changePct = close > 0 ? round4(((price - close) / close) * 100) : null;
  return { session, ext: { kind: extKind, price: round4(price), time: lastExt, close: close != null ? round4(close) : null, closeDate, change, changePct, live: session === extKind } };
}

async function yget(url) {
  const r = await fetch(url, { headers: YH_HEADERS });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("upstream_" + r.status);
  const d = await r.json();
  return (d && d.chart && d.chart.result && d.chart.result[0]) || null;
}

const memExt = new Map();   // symbol -> {at, value}
export const EXT_TTL_MS = 45000;

/** Live fetch for one stock symbol (cached 45s per isolate). Returns {session, ext} or throws. */
export async function loadExt(symbol, nowMs = Date.now()) {
  const hit = memExt.get(symbol);
  if (hit && nowMs - hit.at < EXT_TTL_MS) return hit.value;
  const enc = encodeURIComponent(symbol.replace(".", "-"));   // Yahoo writes BRK.B as BRK-B
  const chart = await yget(`${YH}/${enc}?range=2d&interval=1m&includePrePost=true`);
  if (!chart || !Array.isArray(chart.timestamp)) { const e = new Error("no_stock"); e.unsupported = true; throw e; }
  const nowSec = Math.floor(nowMs / 1000);
  let value = buildExt(chart, null, nowSec);
  if (value.ext) {
    let daily = null;
    try { daily = await yget(`${YH}/${enc}?range=1mo&interval=1d&includePrePost=false`); } catch { /* fall back to the last regular bar */ }
    value = buildExt(chart, daily, nowSec);
  }
  memExt.set(symbol, { at: nowMs, value });
  return value;
}
