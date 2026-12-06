// AI Invest dashboard. Protected: signed-out visitors are sent to signin.html.
// Watchlist calls come from the value engine (GET /recs): SEC EDGAR fundamentals + daily prices, run on the box.
// The Balance Growth chart plots real synced Robinhood MCP balance history. Crypto watchlist prices are live
// indicative USD quotes (Coinbase, CoinGecko fallback) — not Robinhood prices.
// Balance comes from the Robinhood MCP snapshot; the Trade ticket only queues orders that wait for approval in the Grok Bot chat.
import { watchUser, signOutUser } from "./auth.js?v=40";
import { requireSecondFactor, mfaHeaders, bounceAllowed } from "./twofa.js?v=40";

const API = "https://dap-otp.brad-g-hansen.workers.dev";
let currentUser = null;

const $ = (id) => document.getElementById(id);

/* ------------------------------ auth gate ------------------------------ */
let started = false;
watchUser(async (user) => {
  if (!user) {
    // Not signed in (or Firebase not configured yet): go to sign-in.
    window.location.replace("signin.html");
    return;
  }
  // Custom 2FA gate: if 2FA is on and this tab has no verified 2FA session, go to the code step.
  try {
    if (!(await requireSecondFactor(user, "dashboard.html"))) return;
  } catch (err) {
    $("loading").textContent = "Couldn't check your two-factor status (" + (err.code || "network") + "). Reload the page to try again.";
    return;
  }
  currentUser = user;
  $("loading").hidden = true;
  $("app").hidden = false;
  const label = user.displayName || user.email || "Account";
  $("user-email").textContent = user.email || label;
  $("avatar").textContent = label.trim().charAt(0).toUpperCase();
  if (!started) { started = true; init(); }
});

$("signout").addEventListener("click", async () => {
  try { await signOutUser(); } catch (_) { /* ignore */ }
  window.location.replace("signin.html");
});

/* ------------------------------ data ------------------------------ */

// Recommendation engine output (GET /recs). Never fall back to sample numbers.
let recsDoc = null;
let recsState = "loading"; // loading | ok | error
const openDetail = new Set();
let lastBuyingPower = null; // from /rh/balance; used for the Trade tab max-buy hint
let lastBalanceAsOf = null;
let lastBalanceRequestId = null;
const CRYPTO_BUY_BUFFER = 1.01;

/* ------------------------------ helpers ------------------------------ */
const money = (n) => "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function floorCents(n) {
  const x = Number(n);
  if (!Number.isFinite(x)) return null;
  return Math.floor((x + 1e-9) * 100) / 100;
}
function maxBuyUsd(buyingPower, assetClass) {
  const bp = Number(buyingPower);
  if (!Number.isFinite(bp) || bp < 0) return null;
  if (assetClass === "crypto") return floorCents(bp / CRYPTO_BUY_BUFFER);
  return floorCents(bp);
}
function holdingCostBasis(h) {
  const cost = Number(h && h.costBasis);
  if (Number.isFinite(cost)) return cost;
  const avg = Number(h && h.averageCost);
  const qty = Number(h && h.qty);
  if (Number.isFinite(avg) && Number.isFinite(qty)) return avg * qty;
  return null;
}
function holdingGain(h) {
  const cost = holdingCostBasis(h);
  if (cost == null) return null;
  const value = Number(h && h.value);
  if (!Number.isFinite(value)) return null;
  return value - cost;
}
function formatPct(p) {
  const abs = Math.abs(p);
  const d = abs !== 0 && abs < 1 ? 2 : 1;
  return abs.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
}
/** Unrealized P/L vs cost basis, e.g. "−$0.58 (−1.2%)". Missing basis -> muted em dash. */
function formatHoldingGain(h) {
  const cost = holdingCostBasis(h);
  const value = Number(h && h.value);
  if (cost == null || !Number.isFinite(cost) || cost <= 0 || !Number.isFinite(value)) {
    return { text: " —", cls: "na" };
  }
  const chg = value - cost;
  const pct = (chg / cost) * 100;
  const sign = chg >= 0 ? "+" : "−";
  return { text: ` ${sign}${money(Math.abs(chg))} (${sign}${formatPct(pct)}%)`, cls: chg >= 0 ? "up" : "down" };
}
function qtyLabel(n) {
  const x = Number(n);
  if (!Number.isFinite(x)) return String(n ?? "");
  return x.toLocaleString("en-US", { maximumFractionDigits: 8 });
}
function updateMaxHint() {
  const el = $("t-max");
  if (!el) return;
  const dollars = $("t-amount-type") && $("t-amount-type").value === "dollars";
  const max = maxBuyUsd(lastBuyingPower, ticket && ticket.asset);
  const show = ticket && ticket.side === "buy" && dollars && max != null;
  if (!show) { el.hidden = true; el.textContent = ""; return; }
  el.hidden = false;
  el.textContent = "Max you can buy: " + money(max);
}

/** Makes a watchlist name/icon open the price chart (mouse, touch and keyboard). */
function chartLink(node, symbol, asset) {
  node.dataset.chart = symbol; node.dataset.asset = asset;
  node.tabIndex = 0; node.setAttribute("role", "button"); node.setAttribute("aria-label", `${symbol} price chart`);
}

function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.h);
  toast.h = setTimeout(() => (t.hidden = true), 3200);
}

function addMsg(text, who = "ai", meta = "") {
  const d = document.createElement("div");
  d.className = "msg" + (who === "me" ? " me" : "");
  d.textContent = text;                       // textContent: never inject user text as HTML
  if (meta) { const s = document.createElement("small"); s.textContent = meta; d.appendChild(s); }
  $("chat").appendChild(d);
  $("chat").scrollTop = $("chat").scrollHeight;
}

/* ------------------------------ watchlist ------------------------------ */
function sparkSvg(pts, up) {
  const w = 100, h = 30;
  const min = Math.min(...pts), max = Math.max(...pts);
  const step = w / (pts.length - 1);
  const d = pts.map((p, i) => `${i ? "L" : "M"}${(i * step).toFixed(1)},${(h - 3 - ((p - min) / (max - min || 1)) * (h - 6)).toFixed(1)}`).join(" ");
  const c = up ? "#22e3a0" : "#ff5d6c";
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true"><path d="${d}" fill="none" stroke="${c}" stroke-width="1.6" vector-effect="non-scaling-stroke"/></svg>`;
}

const recFor = (sym, asset) => (recsDoc && Array.isArray(recsDoc.recs) ? recsDoc.recs.find((r) => r.symbol === sym && (!asset || r.assetClass === asset)) : null);
const stockRecs = () => (recsDoc && Array.isArray(recsDoc.recs) ? recsDoc.recs.filter((r) => r.assetClass === "stock") : []);
const pctTxt = (x, d = 0) => (x == null || !Number.isFinite(x) ? "—" : (x * 100).toFixed(d) + "%");

// Stock bands: Low <30%, Medium 30–60%, High >60%.
// Crypto bands are wider (365-day annualized, typically much higher): Low <60%, Medium 60–120%, High >120%.
function volBand(rec) {
  const v = rec && rec.volatility && rec.volatility.annualized;
  if (v == null || !Number.isFinite(v)) return null;
  const pct = v * 100;
  const crypto = rec.assetClass === "crypto";
  const low = crypto ? 60 : 30;
  const mid = crypto ? 120 : 60;
  const label = pct < low ? "Low" : pct <= mid ? "Medium" : "High";
  const cls = label === "Low" ? "vol-low" : label === "Medium" ? "vol-med" : "vol-high";
  return { label, cls, pct };
}

function volBadge(rec) {
  const b = volBand(rec);
  if (!b) {
    const s = el("span", "vol-badge vol-na", "Vol —");
    s.title = "Volatility unavailable";
    return s;
  }
  const s = el("span", "vol-badge " + b.cls, `Vol ${Math.round(b.pct)}%`);
  s.title = `${b.label} volatility (${b.pct.toFixed(0)}% annualized)`;
  return s;
}

function volLines(rec) {
  const v = rec && rec.volatility;
  if (!v || v.annualized == null || !Number.isFinite(v.annualized)) return null;
  const b = volBand(rec);
  const periods = v.periodsPerYear === 365 ? "365 calendar days a year" : "252 trading days a year";
  const days = v.sampleDays != null ? `${v.daysOver5Pct} of ${v.sampleDays - 1} daily moves` : String(v.daysOver5Pct);
  const move = (v.biggestMove >= 0 ? "+" : "") + pctTxt(v.biggestMove, 1) + (v.biggestDate ? ` on ${v.biggestDate}` : "");
  return {
    annualized: `${pctTxt(v.annualized, 0)} (${b ? b.label : "—"} · ${periods})`,
    daysOver5: days,
    biggest: move,
  };
}

function etShort(iso) {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(iso)) + " ET";
  } catch { return ""; }
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function verdictClass(v) {
  if (v === "BUY" || v === "HOLD" || v === "SELL") return v;
  if (v === "Bullish setup") return "BULL";
  if (v === "Bearish setup") return "BEAR";
  if (v === "Neutral") return "NEUTRAL";
  return "NA";
}

function badgeText(rec) {
  if (!rec) return "Recommendations unavailable";
  if (rec.assetClass === "crypto") {
    const base = rec.verdict === "Insufficient data" ? "Speculative: Insufficient data" : `Speculative: ${rec.verdict}`;
    return rec.tag === "Near bullish" ? base + " · Near bullish" : base;
  }
  return `AI recommendation: ${rec.verdict}` + (rec.tag === "Near buy" ? " · Near buy" : "");
}

function recBadge(rec, sym) {
  const b = el("button", "badge rec-badge " + (rec ? verdictClass(rec.verdict) : "soon"), badgeText(rec));
  b.type = "button";
  if (rec) {
    b.dataset.detail = sym;
    b.setAttribute("aria-expanded", String(openDetail.has(sym)));
    b.title = "Show the reasoning";
  } else {
    b.disabled = true;
  }
  return b;
}

// Expanded reasoning panel (all text via textContent).
function recDetail(rec) {
  const d = el("div", "rec-detail");
  const head = el("div", "rec-head");
  const when = recsDoc && recsDoc.generatedAt ? `Engine run ${etShort(recsDoc.generatedAt)}` : "";
  head.append(el("b", null, badgeText(rec)));
  if (rec.confidence) head.append(el("span", "rec-conf", `${rec.confidence} confidence`));
  if (rec.timing) head.append(el("span", "rec-timing", rec.timing));
  d.append(head);
  const kv = el("dl", "rec-kv");
  const add = (k, v) => { kv.append(el("dt", null, k), el("dd", null, v)); };
  if (rec.assetClass === "stock") {
    add("Price", rec.price != null ? money(rec.price) + (rec.priceDate ? ` (close ${rec.priceDate})` : "") : "—");
    add("Intrinsic value", rec.intrinsicValue != null ? money(rec.intrinsicValue) : "Insufficient data");
    add("Margin of safety", rec.marginOfSafety != null ? pctTxt(rec.marginOfSafety) : "—");
    if (rec.method) add("Method", rec.method);
  } else if (rec.price != null) {
    add("Price", (typeof moneyCrypto === "function" ? moneyCrypto(rec.price) : money(rec.price)) + (rec.priceDate ? ` (${rec.priceDate})` : ""));
  }
  const vol = volLines(rec);
  if (vol) {
    add("Annualized volatility", vol.annualized);
    add("Days with a move over 5%", vol.daysOver5);
    add("Biggest single-day move", vol.biggest);
  } else if (rec.price != null) {
    add("Annualized volatility", "Insufficient data");
  }
  if (kv.childNodes.length) d.append(kv);
  const sec = (title, items) => {
    if (!items || !items.length) return;
    d.append(el("div", "rec-sub", title));
    const ul = el("ul", "rec-list");
    items.forEach((t) => ul.append(el("li", null, t)));
    d.append(ul);
  };
  sec("Why", rec.reasons || []);
  sec("Quality checks" + (rec.quality && rec.quality.passed === true ? " (passed)" : rec.quality && rec.quality.passed === false && rec.assetClass === "stock" && rec.intrinsicValue != null ? " (not all passed)" : ""), (rec.quality && rec.quality.notes) || []);
  sec("Candlesticks (last 3 sessions)", (rec.candles || []).length ? rec.candles.map((c) => `${c.pattern} — ${c.bias}, ${c.date}`) : ["No classic pattern"]);
  if (rec.trend && (rec.trend.ma50 || rec.trend.ma200)) {
    const t = rec.trend;
    const f = rec.assetClass === "crypto" ? moneyCrypto : money;
    sec("Trend", [`${t.trend}${t.ma50 ? ` · 50-day ${f(t.ma50)}` : ""}${t.ma200 ? ` · 200-day ${f(t.ma200)}` : ""}`]);
  }
  const asOf = rec.dataAsOf || {};
  const bits = [];
  if (asOf.prices) bits.push(`prices through ${asOf.prices}`);
  if (asOf.fundamentals) bits.push(`fiscal year ending ${asOf.fundamentals}`);
  if (asOf.lastFiling) bits.push(`latest 10-K filed ${asOf.lastFiling}`);
  if (when) bits.push(when);
  d.append(el("p", "rec-foot", "Data: " + (bits.join(" · ") || "—") + ((rec.sources || []).length ? ". Sources: " + rec.sources.join("; ") + "." : "")));
  d.append(el("p", "rec-foot", "Not financial advice. A conservative value model; it can be wrong."));
  return d;
}

function unavailableBox(box, text) {
  const e = el("div", "empty", text);
  box.appendChild(e);
}

function renderRows(filter = "") {
  const q = (filter || "").trim().toLowerCase();
  const box = $("rows");
  box.replaceChildren();
  if (recsState === "loading") return unavailableBox(box, "Loading recommendations…");
  const all = stockRecs();
  if (recsState === "error" || !all.length) return unavailableBox(box, "Recommendations unavailable. The value engine hasn't published a run yet or it couldn't be loaded.");
  const list = all.filter((r) => !q || r.symbol.toLowerCase().includes(q) || String(r.name || "").toLowerCase().includes(q));
  if (!list.length) return unavailableBox(box, "No stocks match your search.");
  const heads = { watchlist: "Your watchlist", "scan BUY": "Found by the scan: BUY", "scan near buy": "Found by the scan: near buy (HOLD, close to a BUY)",
    "scan bullish": "Found by the scan: Bullish", "scan near bullish": "Found by the scan: near bullish" };
  const sectioned = !q && list.some((r) => r.listReason && r.listReason !== "watchlist");
  let lastReason = null;
  list.forEach((r) => {
    if (sectioned && r.listReason !== lastReason) {
      lastReason = r.listReason;
      if (heads[lastReason]) box.appendChild(el("div", "rows-head", heads[lastReason]));
    }
    const up = (r.change24h || 0) >= 0;
    const row = el("div", "row rec-row");
    row.dataset.detailRow = r.symbol;
    const main = el("div", "row-main");
    const sym = el("div", "sym has-chart");
    chartLink(sym, r.symbol, "stock");
    sym.append(el("span", "ico", r.symbol.replace(".", "").slice(0, 2)));
    const ident = el("div");
    ident.append(el("b", "ticker", r.symbol), el("small", null, r.name || ""));
    sym.append(ident);
    const price = el("div", "price");
    if (r.price != null) {
      price.append(document.createTextNode(money(r.price)));
      if (r.change24h != null) price.append(el("small", up ? "up" : "down", `${up ? "▲" : "▼"} ${Math.abs(r.change24h).toFixed(1)}%`));
    } else {
      price.append(document.createTextNode("—"), el("small", "unavail", "Price unavailable"));
    }
    const spark = el("div");
    if (Array.isArray(r.sparkline) && r.sparkline.length >= 2) spark.innerHTML = sparkSvg(r.sparkline, r.sparkline[r.sparkline.length - 1] >= r.sparkline[0]);
    main.append(sym, price, spark, volBadge(r));
    const actions = el("div", "row-actions");
    const buy = el("button", "buy", "Buy"); buy.type = "button"; buy.dataset.act = "buy"; buy.dataset.sym = r.symbol;
    const sell = el("button", "sell", "Sell"); sell.type = "button"; sell.dataset.act = "sell"; sell.dataset.sym = r.symbol;
    actions.append(buy, sell, recBadge(r, r.symbol));
    row.append(main, actions);
    if (openDetail.has(r.symbol)) { row.classList.add("open"); row.append(recDetail(r)); }
    box.appendChild(row);
  });
}

function toggleDetail(sym) {
  if (openDetail.has(sym)) openDetail.delete(sym); else openDetail.add(sym);
  renderWatch();
}

/* ------------------------------ AI Portfolio Manager (from engine output) ------------------------------ */
function renderPmSummary() {
  const chat = $("chat");
  chat.replaceChildren();
  if (recsState === "loading") return addMsg("Loading the latest value-engine run…", "ai");
  const stocks = stockRecs();
  if (recsState === "error" || !stocks.length) return addMsg("Recommendations unavailable. The value engine hasn't published a run yet or it couldn't be loaded.", "ai");
  const when = recsDoc.generatedAt ? etShort(recsDoc.generatedAt) : "";
  const meta = `value engine · ${when}`;
  const n = (v) => stocks.filter((r) => r.verdict === v);
  const buys = n("BUY").sort((a, b) => b.marginOfSafety - a.marginOfSafety);
  const sells = n("SELL").sort((a, b) => (a.marginOfSafety ?? 0) - (b.marginOfSafety ?? 0));
  const sc = recsDoc.scan;
  const num = (x) => (Number.isFinite(x) ? x.toLocaleString("en-US") : "—");
  if (sc && Number.isFinite(sc.universe)) {
    addMsg(`Scanned ${num(sc.universe)} US stocks (${(sc.indexes || []).join(", ")}): ${num(sc.valued)} valued, ${num(sc.insufficient)} without enough clean data, ${num(sc.skipped)} skipped (REITs and utilities, which this cash-flow model can't value, or no SEC match)` +
      (sc.pendingFundamentals ? `, ${num(sc.pendingFundamentals)} still waiting for SEC data` : "") + `. ${num(sc.buys)} meet the BUY rule` +
      (sc.nearBuyTotal != null ? `; ${num(sc.nearBuyTotal)} more pass quality and sit 10–25% below value (the closest ${num(sc.nearBuyShown)} are in the watchlist as near buys).` : "."), "ai", meta);
  }
  const wl = stocks.filter((r) => !r.listReason || r.listReason === "watchlist");
  const wn = (v) => wl.filter((r) => r.verdict === v).length;
  addMsg(`Your ${wl.length} watchlist names: ${wn("BUY")} BUY · ${wn("HOLD")} HOLD · ${wn("SELL")} SELL · ${wn("Insufficient data")} insufficient data.`, "ai", meta);
  if (buys.length) {
    addMsg("Top BUYs by margin of safety: " + buys.slice(0, 3).map((r) => `${r.symbol} (${pctTxt(r.marginOfSafety)} below value of ${money(r.intrinsicValue)})`).join(", ") + ".", "ai", meta);
  } else {
    const closest = stocks.filter((r) => r.marginOfSafety != null).sort((a, b) => b.marginOfSafety - a.marginOfSafety).slice(0, 3);
    addMsg("No stock meets the BUY rule (quality passes and price at least 25% below estimated value)." +
      (closest.length ? " Closest to value: " + closest.map((r) => `${r.symbol} ${pctTxt(r.marginOfSafety)}`).join(", ") + "." : ""), "ai", meta);
  }
  if (sells.length) addMsg("SELL calls (price over 10% above value, or fundamentals slipping): " + sells.map((r) => r.symbol).join(", ") + ". Tap a badge in the watchlist for the reasoning.", "ai", meta);
  const crypto = (recsDoc.recs || []).filter((r) => r.assetClass === "crypto");
  const cx = recsDoc.scan && recsDoc.scan.crypto;
  if (cx && Number.isFinite(cx.universe)) {
    addMsg(`Crypto scan (speculative, momentum only) of ${num(cx.universe)} coins Robinhood US lists as tradable` +
      (cx.sourceName ? ` (${cx.sourceName})` : "") +
      `: ${num(cx.priced)} priced on Coinbase, ${num(cx.skipped)} skipped (stablecoins or wrapped duplicates), ${num(cx.unpriced)} with no usable Coinbase USD history. ` +
      `${num(cx.bullish)} bullish setups` +
      (cx.nearBullishTotal != null ? `; ${num(cx.nearBullishTotal)} more are one point shy of bullish (the closest ${num(cx.nearBullishShown)} are in the watchlist as near bullish).` : "."), "ai", meta);
  }
  if (crypto.length) {
    const wl = crypto.filter((r) => !r.listReason || r.listReason === "watchlist");
    const c = (arr, v) => arr.filter((r) => r.verdict === v).length;
    addMsg(`Your ${wl.length} watchlist coins (speculative): ${c(wl, "Bullish setup")} bullish, ${c(wl, "Neutral")} neutral, ${c(wl, "Bearish setup")} bearish, ${c(wl, "Insufficient data")} insufficient data.`, "ai", meta);
  }
  chat.scrollTop = 0;
}

function aiReply(q) {
  const t = q.toLowerCase();
  if (recsState !== "ok") return "Recommendations unavailable right now, so I can't answer from real data.";
  const rec = (recsDoc.recs || []).find((r) => new RegExp(`\\b${r.symbol.toLowerCase().replace(".", "\\.")}\\b`).test(t) || (r.name && t.includes(String(r.name).toLowerCase().split(" ")[0])));
  if (rec) {
    const first = (rec.reasons || [])[0] || "";
    const val = rec.assetClass === "stock" && rec.intrinsicValue != null ? ` Estimated value ${money(rec.intrinsicValue)} vs price ${money(rec.price)} (margin of safety ${pctTxt(rec.marginOfSafety)}).` : "";
    return `${rec.symbol}: ${badgeText(rec)}.${val} ${first} Use Buy or Sell to send an order request (it waits for your approval in the Grok Bot chat).`;
  }
  return "Ask about any watchlist symbol (for example “KO” or “why SELL AAPL”) and I'll explain the value engine's call.";
}

async function loadRecs() {
  try {
    const r = await fetch(`${API}/recs`, { headers: await authHeaders() });
    if (!r.ok) throw new Error("http " + r.status);
    const d = await r.json();
    if (!d || !Array.isArray(d.recs) || !d.recs.length) throw new Error("empty");
    recsDoc = d;
    recsState = "ok";
  } catch (err) {
    console.warn("recs unavailable", err && err.message);
    recsState = "error";
  }
  renderPmSummary();
  renderWatch();
  syncWatchNote();
}

/* ------------------------------ growth chart (real synced history) ------------------------------ */
const CHART_RANGES = ["1w", "1m", "3m", "6m", "1y", "all"];
let histRange = "all";
let histPoints = [];
let histFirstAt = null;
let histState = "loading"; // loading | ok | empty | error

function formatEtDate(iso) {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric" }).format(new Date(iso));
  } catch { return ""; }
}
function formatEtDateTime(iso) {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric",
      hour: "numeric", minute: "2-digit",
    }).format(new Date(iso)) + " ET";
  } catch { return ""; }
}
function axisMoney(n) {
  const abs = Math.abs(n);
  if (abs >= 1000) return "$" + n.toLocaleString("en-US", { maximumFractionDigits: 0 });
  return "$" + n.toLocaleString("en-US", { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 });
}
function niceNum(span, count) {
  const raw = span / Math.max(count, 1);
  const exp = Math.floor(Math.log10(Math.max(raw, 1e-9)));
  const f = raw / Math.pow(10, exp);
  const nf = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
  return nf * Math.pow(10, exp);
}
function yScale(vals) {
  const min = Math.min(...vals), max = Math.max(...vals);
  let lo, hi;
  if (min === max) {
    if (min >= 0 && min <= 200) { lo = 0; hi = Math.max(min * 2, 10); }
    else {
      const pad = Math.max(Math.abs(min) * 0.12, 1);
      lo = min - pad; hi = max + pad;
    }
  } else {
    const pad = (max - min) * 0.1;
    lo = min - pad; hi = max + pad;
    if (min >= 0 && lo < 0) lo = 0;
  }
  const step = niceNum(hi - lo, 4);
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  if (hi === lo) hi = lo + step;
  const ticks = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
  return { lo, hi, ticks };
}

function setChartNote(text) {
  const n = $("chart-note");
  if (!text) { n.hidden = true; n.textContent = ""; return; }
  n.hidden = false;
  n.textContent = text;
}

function drawChart() {
  const svg = $("growth-chart");
  const tip = $("tip");
  tip.hidden = true;
  tip.replaceChildren();
  const W = 640, H = 300, R = 14, T = 12, B = 28;
  const pts = histPoints.filter((p) => Number.isFinite(p.total) && !Number.isNaN(new Date(p.t).getTime()));
  if (histState === "loading") {
    svg.innerHTML = "";
    svg.setAttribute("aria-label", "Loading balance history");
    setChartNote("Loading balance history…");
    return;
  }
  if (histState === "error") {
    svg.innerHTML = "";
    svg.setAttribute("aria-label", "Balance history unavailable");
    setChartNote("Balance history unavailable.");
    return;
  }
  if (!pts.length) {
    svg.innerHTML = "";
    svg.setAttribute("aria-label", "No balance history in this range");
    setChartNote(histFirstAt
      ? `No points in this range. History starts ${formatEtDate(histFirstAt)}. The chart fills in as your balance syncs.`
      : "No balance history yet. The chart fills in as your balance syncs.");
    return;
  }

  const times = pts.map((p) => new Date(p.t).getTime());
  let t0 = times[0], t1 = times[times.length - 1];
  if (t1 === t0) t1 = t0 + 1;
  const ys = yScale(pts.map((p) => p.total));
  const yLabel = axisMoney(ys.hi);
  const L = Math.max(56, 12 + yLabel.length * 7);
  const X = (t) => L + ((t - t0) / (t1 - t0)) * (W - L - R);
  const Y = (v) => T + (1 - (v - ys.lo) / (ys.hi - ys.lo)) * (H - T - B);
  const xy = pts.map((p) => [X(new Date(p.t).getTime()), Y(p.total)]);
  const line = xy.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ");
  const lastX = xy[xy.length - 1][0], firstX = xy[0][0];
  const area = pts.length === 1
    ? ""
    : `${line} L${lastX.toFixed(1)},${Y(ys.lo).toFixed(1)} L${firstX.toFixed(1)},${Y(ys.lo).toFixed(1)} Z`;

  let g = "";
  ys.ticks.forEach((v) => {
    g += `<line x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}" stroke="#223756" stroke-dasharray="4 4"/>` +
         `<text x="${L - 8}" y="${Y(v) + 4}" fill="#8a9bb5" font-size="11" text-anchor="end">${axisMoney(v)}</text>`;
  });
  const labelIdx = pts.length === 1 ? [0]
    : pts.length === 2 ? [0, pts.length - 1]
    : [0, Math.floor((pts.length - 1) / 2), pts.length - 1];
  const seenX = [];
  labelIdx.forEach((i) => {
    const x = xy[i][0];
    if (seenX.some((sx) => Math.abs(sx - x) < 50)) return;
    seenX.push(x);
    g += `<text x="${x.toFixed(1)}" y="${H - 8}" fill="#8a9bb5" font-size="11" text-anchor="middle">${formatEtDate(pts[i].t)}</text>`;
  });
  const dots = xy.map((p) => `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="${pts.length <= 2 ? 5 : 3}" fill="#22e3a0" stroke="#0e1a2f" stroke-width="2"/>`).join("");
  svg.setAttribute("aria-label", "Balance growth over time");
  svg.innerHTML = `
    <defs><linearGradient id="ag" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#22e3a0" stop-opacity=".55"/><stop offset="1" stop-color="#22e3a0" stop-opacity="0"/></linearGradient></defs>
    ${g}
    ${area ? `<path d="${area}" fill="url(#ag)"/>` : ""}
    ${pts.length > 1 ? `<path d="${line}" fill="none" stroke="#22e3a0" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/>` : ""}
    ${dots}
    <circle id="hover-dot" r="6" fill="#0e1a2f" stroke="#fff" stroke-width="2" visibility="hidden"/>`;

  if (pts.length <= 2 && histFirstAt) {
    setChartNote(`History starts ${formatEtDate(histFirstAt)}. The chart fills in as your balance syncs.`);
  } else {
    setChartNote("");
  }

  const dot = svg.querySelector("#hover-dot");
  function nearest(px) {
    let best = 0, bd = Infinity;
    xy.forEach((p, i) => { const d = Math.abs(p[0] - px); if (d < bd) { bd = d; best = i; } });
    return best;
  }
  function showTip(i) {
    const p = pts[i], [cx, cy] = xy[i];
    dot.setAttribute("cx", cx); dot.setAttribute("cy", cy); dot.setAttribute("visibility", "visible");
    tip.hidden = false;
    tip.replaceChildren();
    tip.append(document.createTextNode(formatEtDateTime(p.t)));
    tip.append(document.createElement("br"));
    const b = document.createElement("b");
    b.textContent = money(p.total);
    tip.append(b);
    const rect = svg.getBoundingClientRect();
    tip.style.left = (cx / W) * rect.width + "px";
    tip.style.top = (cy / H) * rect.height + "px";
  }
  function move(ev) {
    const rect = svg.getBoundingClientRect();
    const px = ((ev.clientX - rect.left) / rect.width) * W;
    showTip(nearest(px));
  }
  function leave() { tip.hidden = true; tip.replaceChildren(); dot.setAttribute("visibility", "hidden"); }
  svg.onpointermove = move;
  svg.onpointerdown = move;
  svg.onpointerleave = leave;
  $("chart-box").onpointercancel = leave;
}

async function loadHistory() {
  histState = "loading";
  drawChart();
  if (!currentUser || !currentUser.getIdToken) {
    histState = "error"; histPoints = []; histFirstAt = null; drawChart(); return;
  }
  try {
    const r = await fetch(`${API}/rh/history?range=${encodeURIComponent(histRange)}&t=${Date.now()}`, { headers: await authHeaders(), cache: "no-store" });
    if (r.status === 401) {
      const e = await r.json().catch(() => ({}));
      if (e.error === "mfa_required" && bounceAllowed()) {
        window.location.replace("signin.html?mfa=1&next=dashboard.html");
        return;
      }
    }
    if (!r.ok) throw new Error("http " + r.status);
    const d = await r.json();
    const pts = Array.isArray(d.points) ? d.points.filter((p) => p && Number.isFinite(Number(p.total)) && p.t) : [];
    histPoints = pts.map((p) => ({ t: p.t, total: Number(p.total), buyingPower: Number(p.buyingPower) }));
    histFirstAt = d.firstAt || (pts[0] && pts[0].t) || null;
    histState = histPoints.length ? "ok" : "empty";
  } catch {
    histState = "error";
    histPoints = [];
    histFirstAt = null;
  }
  drawChart();
}

function initChart() {
  $("chart-ranges").addEventListener("click", (e) => {
    const b = e.target.closest("[data-range]");
    if (!b || !CHART_RANGES.includes(b.dataset.range)) return;
    histRange = b.dataset.range;
    $("chart-ranges").querySelectorAll("[data-range]").forEach((x) => {
      const on = x.dataset.range === histRange;
      x.classList.toggle("on", on);
      x.setAttribute("aria-pressed", String(on));
    });
    loadHistory();
  });
  loadHistory();
}



/* ------------------------------ live Robinhood balance ------------------------------ */
function formatEt(iso) {
  try {
    const d = new Date(iso);
    const t = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      month: "short", day: "numeric", year: "numeric",
      hour: "numeric", minute: "2-digit",
    }).format(d);
    return `Updated ${t} ET`;
  } catch { return ""; }
}

function showNotSynced(msg) {
  lastBuyingPower = null;
  lastBalanceAsOf = null;
  lastBalanceRequestId = null;
  updateMaxHint();
  lastRhArgs = null;
  if (acctMode === "wallet") return;
  $("balance").textContent = "—";
  $("available").textContent = "—";
  $("balance-status").textContent = msg || "Not synced yet";
  $("balance-status").classList.add("err");
  $("balance-updated").textContent = "";
  $("holdings").hidden = true;
  $("holdings").innerHTML = "";
}

async function fetchBalanceJson() {
  if (!currentUser || !currentUser.getIdToken) return { error: "nosignin" };
  const headers = mfaHeaders(currentUser.uid, await currentUser.getIdToken());
  // cache:'no-store' + a busting query: GET /rh/balance had no Cache-Control, so browsers
  // (especially on phones) reused the first snapshot and the poller never saw the bot's push.
  const r = await fetch(API + "/rh/balance?t=" + Date.now(), { headers, cache: "no-store" });
  if (r.status === 401) {
    const e = await r.json().catch(() => ({}));
    if (e.error === "mfa_required") return { error: "mfa_required" };
  }
  if (r.status === 404 || r.status === 401 || r.status === 403) return { error: "not_synced", status: r.status };
  if (!r.ok) return { error: "load_failed", status: r.status };
  return { data: await r.json() };
}

function applyBalanceError(err) {
  if (err === "mfa_required") {
    if (bounceAllowed()) { window.location.replace("signin.html?mfa=1&next=dashboard.html"); return; }
    return showNotSynced("Two-factor check failed. Sign out and sign back in.");
  }
  if (err === "nosignin" || err === "not_synced") return showNotSynced("Not synced yet");
  return showNotSynced("Couldn't load your Robinhood balance.");
}

/** Render a /rh/balance payload. updatedText overrides the "Updated …" line when set. Does not blank the card first. */
function applyBalanceData(data, updatedText, opts) {
  const live = !!(opts && opts.live);
  const bp = Number(data.buyingPower);
  lastBuyingPower = Number.isFinite(bp) ? bp : null;
  // Live-price estimates must not overwrite the snapshot asOf/requestId the poller compares against.
  if (!live) {
    lastBalanceAsOf = data.asOf || null;
    lastBalanceRequestId = data.requestId || null;
  }
  lastRhArgs = [data, updatedText, opts];
  if (acctMode === "wallet") return;   // Wallet view is showing: keep the Robinhood numbers for when it switches back
  $("balance").textContent = money(Number(data.total) || 0);
  $("available").textContent = money(lastBuyingPower || 0);
  $("balance-status").textContent = "Robinhood MCP account";
  $("balance-status").classList.remove("err");
  $("balance-updated").textContent = updatedText != null ? updatedText : (data.asOf ? formatEt(data.asOf) : "");
  updateMaxHint();
  const list = $("holdings");
  list.replaceChildren();
  const holdings = Array.isArray(data.holdings) ? data.holdings : [];
  if (!holdings.length) {
    lastHoldings.clear();
    list.hidden = true;
  } else {
    lastHoldings.clear();
    holdings.forEach((h) => {
      const li = document.createElement("li");
      const hsym = String(h.symbol || "").toUpperCase();
      lastHoldings.set(hsym, h);
      if (hsym) {
        const assetK = String(h.assetClass || "").toLowerCase() === "crypto" ? "crypto" : "stock";
        li.className = "has-chart"; li.tabIndex = 0; li.setAttribute("role", "button"); li.setAttribute("aria-label", `${hsym} price chart`);
        li.addEventListener("click", () => openChart(hsym, assetK));
        li.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openChart(hsym, assetK); } });
      }
      const left = document.createElement("span");
      const sym = document.createElement("span");
      sym.className = "sym";
      const tick = document.createElement("span");
      tick.className = "ticker";
      tick.textContent = hsym || String(h.symbol || "");
      sym.append(tick);
      const qty = document.createElement("span");
      qty.className = "qty";
      const crypto = String(h.assetClass || "").toLowerCase() === "crypto";
      qty.textContent = crypto ? ` ${qtyLabel(h.qty)} coins` : ` ${qtyLabel(h.qty)} sh`;
      left.append(sym, qty);
      const right = document.createElement("span");
      const val = document.createElement("span");
      val.textContent = money(Number(h.value) || 0);
      right.append(val);
      // Unrealized P/L vs cost basis (average cost × qty), with percent. Do not use dayChange.
      const g = formatHoldingGain(h);
      const c2 = document.createElement("small");
      c2.className = g.cls;
      c2.textContent = g.text;
      right.append(c2);
      li.append(left, right);
      list.appendChild(li);
    });
    list.hidden = false;
  }
  if (cm.open) cmRenderPosition();
}

async function loadBalance() {
  showNotSynced("Loading…");
  $("balance-status").classList.remove("err");
  try {
    const res = await fetchBalanceJson();
    if (res.error) return applyBalanceError(res.error);
    const pending = loadPending();
    if (pending && snapshotIsFresh(res.data, pending.beforeAsOf, pending.requestId)) {
      finishRefreshSuccess(res.data);
      return;
    }
    // Don't overwrite "Updated just now" if a concurrent resume already landed this snap.
    if (alreadyShowingSnapshot(res.data)) return;
    applyBalanceData(res.data);
  } catch {
    showNotSynced("Couldn't load your Robinhood balance.");
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REFRESH_PENDING_KEY = "dap-bal-refresh";
const REFRESH_POLL_MS = 5000;
const REFRESH_TIMEOUT_MS = 300000;   // 5 min: the bot's Robinhood pull often takes 2–3 min
let refreshBusy = false;
let refreshTick = 0;
let refreshPoll = 0;


function showSyncDot(on) {
  const el = $("bal-sync");
  if (!el) return;
  el.hidden = !on || acctMode === "wallet";
}

/** Recompute holdings as qty × live price, total = buying power + sum(values). Returns true if at least one price applied. */
function applyLiveHoldings(quotes) {
  const holdings = [...lastHoldings.values()].map((h) => ({ ...h }));
  if (!holdings.length) return false;
  let priced = 0, sum = 0;
  for (const h of holdings) {
    const q = quotes[String(h.symbol || "").toUpperCase()];
    const px = q && Number(q.price);
    const qty = Number(h.qty);
    if (px > 0 && Number.isFinite(qty)) {
      h.value = qty * px;
      priced++;
    }
    sum += Number(h.value) || 0;
  }
  if (!priced) return false;
  const bp = Number(lastBuyingPower);
  const cash = Number.isFinite(bp) ? bp : 0;
  applyBalanceData({ total: cash + sum, buyingPower: cash, holdings, asOf: lastBalanceAsOf, requestId: lastBalanceRequestId }, "Updated just now (live prices)", { live: true });
  return true;
}

async function tryLiveQuotes() {
  const holdings = [...lastHoldings.values()];
  if (!holdings.length) return false;
  const specs = holdings.map((h) => ({
    sym: String(h.symbol || "").toUpperCase(),
    asset: String(h.assetClass || "").toLowerCase() === "crypto" ? "crypto" : "stock",
  })).filter((s) => s.sym);
  if (!specs.length) return false;
  const quotes = {};
  try {
    const qs = specs.map((s) => encodeURIComponent(s.sym) + ":" + s.asset).join(",");
    const r = await fetch(API + "/quotes?symbols=" + qs + "&t=" + Date.now(), { headers: await authHeaders(), cache: "no-store" });
    if (r.ok) {
      const d = await r.json();
      Object.assign(quotes, (d && d.quotes) || {});
    }
  } catch { /* browser fallback below */ }
  const missing = specs.filter((s) => !(quotes[s.sym] && Number(quotes[s.sym].price) > 0));
  if (missing.length) {
    await Promise.all(missing.map(async (s) => {
      if (s.asset !== "crypto") return;
      try {
        const rec = recFor(s.sym);
        const prod = (rec && rec.coinbaseProduct) || s.sym;
        const d = await getJson(`${CB_API}/products/${encodeURIComponent(prod)}-USD/ticker`);
        const px = Number(d && d.price);
        if (px > 0) quotes[s.sym] = { price: px, source: "coinbase", asset: "crypto" };
      } catch { /* leave missing */ }
    }));
  }
  return applyLiveHoldings(quotes);
}

function setBalanceUpdated(text) { if (acctMode === "wallet") return; $("balance-updated").textContent = text || ""; }

function refreshTiming() {
  const btn = $("bal-refresh");
  const pollMs = Math.max(200, Number(btn && btn.dataset.pollMs) || REFRESH_POLL_MS);
  const timeoutMs = Math.max(pollMs, Number(btn && btn.dataset.timeoutMs) || REFRESH_TIMEOUT_MS);
  return { pollMs, timeoutMs };
}

// Cloudflare KV caches each edge's reads for 30–60s, so a reload just after a bot push can
// still get the previous snapshot. Quietly re-fetch and apply only if asOf is newer.
const REVALIDATE_MS = [2000, 8000, 20000, 40000, 70000];
let revalidateTimers = [];
let balanceRevalidateReady = false;
function revalidateDelays() {
  let raw = $("bal-refresh") && $("bal-refresh").dataset.revalidateMs;
  if (!raw) {
    try { raw = sessionStorage.getItem("dap-bal-revalidate-ms") || ""; } catch { raw = ""; }
  }
  if (raw) return raw.split(",").map(Number).filter((n) => Number.isFinite(n) && n >= 50);
  return REVALIDATE_MS;
}
function stopBalanceRevalidate() {
  revalidateTimers.forEach(clearTimeout);
  revalidateTimers = [];
}
async function revalidateBalance() {
  if (refreshBusy) return;
  try {
    const res = await fetchBalanceJson();
    if (!res.data) return;
    const pending = loadPending();
    if (pending && snapshotIsFresh(res.data, pending.beforeAsOf, pending.requestId)) {
      finishRefreshSuccess(res.data);
      return;
    }
    const next = res.data.asOf && Date.parse(res.data.asOf);
    const prev = lastBalanceAsOf && Date.parse(lastBalanceAsOf);
    if (Number.isFinite(next) && Number.isFinite(prev) && next > prev) {
      applyBalanceData(res.data);
      loadHistory();
    }
  } catch { /* keep what's on screen */ }
}
function scheduleBalanceRevalidate() {
  balanceRevalidateReady = true;
  stopBalanceRevalidate();
  revalidateDelays().forEach((ms) => revalidateTimers.push(setTimeout(() => revalidateBalance(), ms)));
}

function formatElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}

function waitingText(startedAt) {
  return "Getting fresh numbers from Robinhood… (about 2–3 min) " + formatElapsed(Date.now() - startedAt);
}

function savePending(p) {
  try { sessionStorage.setItem(REFRESH_PENDING_KEY, JSON.stringify(p)); } catch { /* private mode */ }
}
function loadPending() {
  try {
    const p = JSON.parse(sessionStorage.getItem(REFRESH_PENDING_KEY) || "null");
    if (!p || !p.startedAt) return null;
    return p;
  } catch { return null; }
}
function clearPending() {
  try { sessionStorage.removeItem(REFRESH_PENDING_KEY); } catch { /* ignore */ }
}

function snapshotIsFresh(data, beforeAsOf, requestId) {
  if (!data) return false;
  if (requestId && data.requestId && data.requestId === requestId) return true;
  const next = data.asOf && Date.parse(data.asOf);
  const prev = beforeAsOf && Date.parse(beforeAsOf);
  if (Number.isFinite(next) && Number.isFinite(prev) && next > prev) return true;
  return false;
}

function alreadyShowingSnapshot(data) {
  if (!data) return false;
  if (lastBalanceRequestId && data.requestId && data.requestId === lastBalanceRequestId) return true;
  const next = data.asOf && Date.parse(data.asOf);
  const prev = lastBalanceAsOf && Date.parse(lastBalanceAsOf);
  return Number.isFinite(next) && Number.isFinite(prev) && next <= prev;
}

function setRefreshingUi(on, startedAt) {
  const btn = $("bal-refresh");
  if (!btn || acctMode === "wallet") return;
  if (on) {
    btn.disabled = true;
    btn.classList.add("spin");
    btn.setAttribute("aria-busy", "true");
    if (startedAt) setBalanceUpdated(waitingText(startedAt));
  } else {
    btn.disabled = false;
    btn.classList.remove("spin");
    btn.removeAttribute("aria-busy");
  }
}

function stopRefreshTimers() {
  clearInterval(refreshTick);
  clearTimeout(refreshPoll);
  refreshTick = 0;
  refreshPoll = 0;
}

function finishRefreshSuccess(data) {
  stopRefreshTimers();
  clearPending();
  refreshBusy = false;
  showSyncDot(false);
  applyBalanceData(data, "Updated just now");
  setRefreshingUi(false);
  loadHistory();
}

async function finishRefreshTimeout(pending) {
  stopRefreshTimers();
  // One last fetch: the bot's push can land right at the deadline.
  try {
    const cur = await fetchBalanceJson();
    if (cur.data && pending && snapshotIsFresh(cur.data, pending.beforeAsOf, pending.requestId)) {
      finishRefreshSuccess(cur.data);
      return;
    }
    clearPending();
    refreshBusy = false;
    showSyncDot(false);
    setRefreshingUi(false);
    // If live prices are already on screen, do not revert to a stale cached snapshot.
    if (pending && pending.silent) setBalanceUpdated("Still waiting on Robinhood — showing latest");
    else if (cur.data) applyBalanceData(cur.data, "Still waiting on Robinhood — showing latest");
    else setBalanceUpdated("Still waiting on Robinhood — showing latest");
  } catch {
    clearPending();
    refreshBusy = false;
    showSyncDot(false);
    setRefreshingUi(false);
    setBalanceUpdated("Still waiting on Robinhood — showing latest");
  }
  loadHistory();
}

async function pollRefreshOnce(pending) {
  const { timeoutMs } = refreshTiming();
  if (Date.now() - pending.startedAt >= timeoutMs) {
    await finishRefreshTimeout(pending);
    return "done";
  }
  try {
    const cur = await fetchBalanceJson();
    if (cur.data && snapshotIsFresh(cur.data, pending.beforeAsOf, pending.requestId)) {
      finishRefreshSuccess(cur.data);
      return "done";
    }
  } catch { /* keep waiting */ }
  return "wait";
}

function startRefreshWatch(pending) {
  stopRefreshTimers();
  refreshBusy = true;
  savePending(pending);
  if (pending.silent) {
    setRefreshingUi(false);
    showSyncDot(true);
  } else {
    showSyncDot(false);
    setRefreshingUi(true, pending.startedAt);
    refreshTick = setInterval(() => {
      if (refreshBusy && loadPending() && !loadPending().silent) setBalanceUpdated(waitingText(pending.startedAt));
    }, 1000);
  }
  const { pollMs, timeoutMs } = refreshTiming();
  const loop = async () => {
    const st = await pollRefreshOnce(pending);
    if (st !== "wait") return;
    const left = timeoutMs - (Date.now() - pending.startedAt);
    if (left <= 0) { await finishRefreshTimeout(pending); return; }
    refreshPoll = setTimeout(loop, Math.min(pollMs, Math.max(50, left)));
  };
  loop();
}

function abortRefreshUi() {
  stopRefreshTimers();
  refreshBusy = false;
  showSyncDot(false);
  setRefreshingUi(false);
}

async function refreshBalance() {
  const btn = $("bal-refresh");
  if (!btn) return;
  // Already waiting on a Robinhood pull: just refresh live prices again, do not re-POST.
  if (refreshBusy) {
    if (loadPending()) await tryLiveQuotes();
    return;
  }
  const startedAt = Date.now();
  const beforeAsOf = lastBalanceAsOf;
  btn.classList.add("spin");
  btn.disabled = true;
  btn.setAttribute("aria-busy", "true");
  let liveOk = false;
  try { liveOk = await tryLiveQuotes(); } catch { liveOk = false; }
  // Stop the button spinner immediately; hang it only if we have to wait on Robinhood with no live prices.
  if (liveOk) {
    btn.classList.remove("spin");
    btn.disabled = false;
    btn.removeAttribute("aria-busy");
    showSyncDot(true);
  } else {
    setRefreshingUi(true, startedAt);
  }

  refreshBusy = true;
  try {
    const r = await fetch(API + "/rh/refresh", { method: "POST", headers: await authHeaders(), cache: "no-store" });
    const d = await r.json().catch(() => ({}));
    if (r.status === 429) {
      if (liveOk) {
        refreshBusy = false;
        showSyncDot(false);
        return; // keep "Updated just now (live prices)"
      }
      abortRefreshUi();
      let left = Math.max(1, Number(d.retryAfterSec) || Number(d.cooldownSec) || 60);
      while (left > 0) {
        setBalanceUpdated("Try again in " + left + "s");
        await sleep(1000);
        left--;
      }
      setBalanceUpdated(lastBalanceAsOf ? formatEt(lastBalanceAsOf) : "");
      return;
    }
    if (!r.ok) {
      if (liveOk) { refreshBusy = false; showSyncDot(false); return; }
      abortRefreshUi();
      setBalanceUpdated(d.error === "webhook_setup" ? "Refresh isn't set up yet." : "Couldn't start a refresh. Try again shortly.");
      return;
    }
    startRefreshWatch({ requestId: d.requestId || null, startedAt, beforeAsOf: beforeAsOf || lastBalanceAsOf, silent: liveOk });
  } catch {
    if (liveOk) { refreshBusy = false; showSyncDot(false); return; }
    abortRefreshUi();
    setBalanceUpdated("Couldn't start a refresh. Try again shortly.");
  }
}

async function resumePendingRefresh() {
  const pending = loadPending();
  if (!pending || refreshBusy) return;
  try {
    const cur = await fetchBalanceJson();
    if (cur.data && snapshotIsFresh(cur.data, pending.beforeAsOf, pending.requestId)) {
      finishRefreshSuccess(cur.data);
      return;
    }
  } catch { /* continue */ }
  let liveOk = false;
  try { liveOk = await tryLiveQuotes(); } catch { liveOk = false; }
  startRefreshWatch({ ...pending, silent: !!(liveOk || pending.silent) });
}

function initBalanceRefresh() {
  const btn = $("bal-refresh");
  if (!btn) return;
  btn.addEventListener("click", () => (acctMode === "wallet" ? loadWallet() : refreshBalance()));
  // Background tabs throttle timers; poll as soon as the page is visible again.
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    const p = loadPending();
    if (p && refreshBusy) pollRefreshOnce(p);
    else if (balanceRevalidateReady) revalidateBalance();
  });
  window.addEventListener("pageshow", () => {
    if (!refreshBusy) resumePendingRefresh();
  });
}


/* ------------------------------ Hot wallet (Wallet account) ------------------------------ */
// Separate from Robinhood. Balances come from GET /wallet (public chain reads by the Worker). Buy/Sell only creates an
// approval request (POST /wallet/orders); nothing is signed until Bradley says yes in the Grok Bot chat.
const ACCT_KEY = "dap-acct";
let acctMode = "rh";
let lastRhArgs = null;
let walletView = null;
let walletSeq = 0;
let walletOrders = [];
const WALLET_TRADABLE = ["BABYDOGE", "SHIB", "PEPE"];
const WALLET_ORDER_ROW = ["BNB", "BABYDOGE", "ETH", "SHIB", "PEPE", "SOL", "USDAILY"];
const WALLET_CHAIN_KEY = "dap.walletChain";
const WALLET_CHAIN_OPTS = ["evm", "bsc", "eth", "base", "solana"];
let walletChain = "evm";
const WALLET_SETUP_MSG = "Your hot wallet isn't set up yet. Run the setup script on your PC, add HOT_WALLET_PK in Cloudflare, then send Grok Bot your wallet's public 0x address.";
const NET_EXPLORER_TX = { bsc: "https://bscscan.com/address/", eth: "https://etherscan.io/address/", base: "https://basescan.org/address/" };
const wd = { open: false, sym: null, chain: null, busy: false };

function coinQty(n, native) {
  const x = Number(n);
  if (!Number.isFinite(x)) return "—";
  return x.toLocaleString("en-US", { maximumFractionDigits: native ? 6 : x >= 1000 ? 0 : 4 });
}
function shortAddr(a) { const s = String(a || ""); return s.length > 14 ? s.slice(0, 6) + "…" + s.slice(-4) : s; }

function setAcctMode(mode, { save = true } = {}) {
  acctMode = mode === "wallet" ? "wallet" : "rh";
  if (save) { try { localStorage.setItem(ACCT_KEY, acctMode); } catch { /* private mode */ } }
  document.querySelectorAll("#acct-tabs button[data-acct]").forEach((b) => {
    const on = b.dataset.acct === acctMode; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on));
  });
  const btn = $("bal-refresh");
  if (acctMode === "wallet") {
    if (btn) { btn.classList.remove("spin"); btn.disabled = false; btn.removeAttribute("aria-busy"); btn.setAttribute("aria-label", "Refresh wallet"); btn.title = "Refresh wallet"; }
    $("bal-sync").hidden = true;
    if (walletView) renderWalletBalance(walletView); else showWalletLoading();
    loadWallet();
  } else {
    if (btn) { btn.setAttribute("aria-label", "Refresh balance"); btn.title = "Refresh balance"; }
    $("balance-source").textContent = "Robinhood MCP account";
    $("avail-label").textContent = "Buying power";
    const recv = $("wallet-recv"); if (recv) recv.hidden = true;
    if (lastRhArgs) applyBalanceData(...lastRhArgs);
    else loadBalance();
  }
}

function showWalletLoading() {
  $("balance-source").textContent = "Wallet account";
  $("balance").textContent = "—";
  $("balance-status").textContent = "Loading wallet…";
  $("balance-status").classList.remove("err");
  $("avail-label").textContent = "Available BNB";
  $("available").textContent = "—";
  $("holdings").hidden = true; $("holdings").replaceChildren();
  $("balance-updated").textContent = "";
  const recv = $("wallet-recv"); if (recv) recv.hidden = true;
}

function mergeNum(prev, next) {
  return next == null || !Number.isFinite(Number(next)) ? prev : next;
}

// Keep the last successful qty/price/value when a refresh returns null or omits a row.
function mergeWalletView(prev, next) {
  if (!next || !next.address) return prev || next;
  if (!prev || !prev.address) return next;
  const bySym = (list, key) => {
    const m = new Map();
    for (const x of list || []) if (x && x[key]) m.set(x[key], x);
    return m;
  };
  const mergeNet = (p, n) => {
    const pm = bySym(p, "chain"), nm = bySym(n, "chain");
    const chains = [...new Set([...nm.keys(), ...pm.keys()])];
    return chains.map((c) => {
      const a = nm.get(c) || {}, b = pm.get(c) || {};
      const qty = mergeNum(b.qty, a.qty);
      const value = mergeNum(b.value, a.value);
      return { ...b, ...a, qty, value, stale: a.qty == null && b.qty != null ? true : a.stale, priceStale: a.priceStale || (a.priceUsd == null && b.priceUsd != null) };
    });
  };
  const mergeAsset = (p, n) => {
    if (!n) return p;
    if (!p) return n;
    const qty = mergeNum(p.qty, n.qty);
    const priceUsd = mergeNum(p.priceUsd, n.priceUsd);
    let value = mergeNum(p.value, n.value);
    if (qty != null && priceUsd != null && (n.qty == null || n.priceUsd == null || n.value == null)) {
      const v = Math.round(qty * priceUsd * 100) / 100;
      if (Number.isFinite(v)) value = v;
    }
    const networks = (p.networks || n.networks) ? mergeNet(p.networks, n.networks) : n.networks;
    return { ...p, ...n, qty, priceUsd, value, networks, stale: n.stale || (n.qty == null && p.qty != null), priceStale: n.priceStale || (n.priceUsd == null && p.priceUsd != null) };
  };
  const pn = bySym(prev.natives, "symbol"), nn = bySym(next.natives, "symbol");
  const pt = bySym(prev.tokens, "symbol"), nt = bySym(next.tokens, "symbol");
  const natives = [...new Set([...nn.keys(), ...pn.keys()])].map((s) => mergeAsset(pn.get(s), nn.get(s)));
  const tokens = [...new Set([...nt.keys(), ...pt.keys()])].map((s) => mergeAsset(pt.get(s), nt.get(s)));
  const parts = [...natives.map((x) => x.value), ...tokens.map((x) => x.value)];
  const totalUsd = parts.every((v) => v == null) ? mergeNum(prev.totalUsd, next.totalUsd) : parts.reduce((s, v) => s + (Number(v) || 0), 0);
  const stale = next.stale || natives.some((x) => x.stale || x.priceStale) || tokens.some((x) => x.stale || x.priceStale);
  const errors = [...new Set([...(prev.errors || []), ...(next.errors || [])])];
  return { ...prev, ...next, natives, tokens, totalUsd: next.totalUsd == null ? (Math.round(totalUsd * 100) / 100) : next.totalUsd, stale, errors };
}

async function loadWallet() {
  const seq = ++walletSeq;
  const had = !!(walletView && walletView.address);
  if (acctMode === "wallet" && had) {
    const status = $("balance-status");
    if (status && !/Updating/.test(status.textContent)) status.dataset.prev = status.textContent;
    if (status) { status.textContent = "Updating…"; status.classList.remove("err"); }
  }
  try {
    const r = await fetch(API + "/wallet?t=" + Date.now(), { headers: await authHeaders(), cache: "no-store" });
    const d = await r.json().catch(() => ({}));
    if (seq !== walletSeq) return;
    if (!r.ok) throw new Error(d.error || String(r.status));
    walletView = mergeWalletView(walletView, d);
    if (acctMode === "wallet") renderWalletBalance(walletView);
    if (wd.open) renderWalletDetail();
  } catch {
    if (seq !== walletSeq || acctMode !== "wallet") return;
    if (walletView && walletView.address) {
      if (acctMode === "wallet") renderWalletBalance(walletView);
      const status = $("balance-status");
      if (status) { status.textContent = (status.dataset.prev || "Wallet account") + " · couldn't refresh, showing last balances"; }
      return;
    }
    showWalletLoading(); $("balance-status").textContent = "Couldn't load the wallet. Tap refresh to try again."; $("balance-status").classList.add("err");
  }
}


const CHAIN_BADGE = { bsc: "BSC", eth: "Ethereum", base: "Base", solana: "Solana" };
const HOME_CHAINS = { BNB: ["bsc"], ETH: ["eth"], SHIB: ["eth"], PEPE: ["eth"], BABYDOGE: ["bsc", "base"], SOL: ["solana"], USDAILY: ["solana"] };

function evmChainsOf(a) {
  if (a.native) return a.chain && a.chain !== "solana" ? [a.chain] : [];
  return (a.networks || []).filter((n) => n.supported && n.chain !== "solana" && n.chain !== "ton").map((n) => n.chain);
}
function assetOnWalletChain(a, chain) {
  if (chain === "solana") {
    if (a.symbol === "SOL" || a.symbol === "USDAILY") return true;
    return (a.networks || []).some((n) => n.chain === "solana");
  }
  if (chain === "evm") return evmChainsOf(a).length > 0;
  if (a.native) return a.chain === chain;
  return (a.networks || []).some((n) => n.chain === chain && n.supported);
}
function assetQtyOnChain(a, chain) {
  if (chain === "evm") {
    if (a.native) return a.chain !== "solana" ? a.qty : null;
    const nets = (a.networks || []).filter((n) => n.supported && n.chain !== "solana" && n.chain !== "ton");
    if (!nets.length) return null;
    if (nets.every((n) => n.qty == null)) return null;
    return nets.reduce((s, n) => s + (Number(n.qty) || 0), 0);
  }
  if (a.native) return a.chain === chain ? a.qty : null;
  const n = (a.networks || []).find((x) => x.chain === chain);
  return n ? n.qty : null;
}
function assetValueOnChain(a, chain, qty) {
  if (qty != null && a.priceUsd != null && Number.isFinite(Number(a.priceUsd))) {
    const v = Math.round(Number(qty) * Number(a.priceUsd) * 100) / 100;
    if (Number.isFinite(v)) return v;
  }
  if (chain === "evm") return a.value;
  if (a.native && a.chain === chain) return a.value;
  const n = (a.networks || []).find((x) => x.chain === chain);
  return n && n.value != null ? n.value : null;
}
function badgeChainsFor(a) {
  const held = [];
  if (a.native) {
    if (a.qty != null && Number(a.qty) > 0 && a.chain) held.push(a.chain);
  } else {
    for (const n of a.networks || []) {
      if (n.chain === "ton") continue;
      if (n.supported && n.qty != null && Number(n.qty) > 0) held.push(n.chain);
    }
  }
  const home = HOME_CHAINS[a.symbol] || [];
  const out = [];
  for (const c of [...held, ...home]) if (!out.includes(c)) out.push(c);
  if (walletChain === "solana" && (a.networks || []).some((n) => n.chain === "solana" && n.address) && !out.includes("solana")) out.push("solana");
  return out;
}

function walletAssets(v) {
  const out = [];
  for (const n of v.natives || []) out.push({ symbol: n.symbol, native: true, qty: n.qty, value: n.value, costBasis: null, chain: n.chain, note: n.note, name: n.name, priceUsd: n.priceUsd });
  for (const t of v.tokens || []) out.push({ symbol: t.symbol, native: false, qty: t.qty, value: t.value, costBasis: t.costBasis, name: t.name, title: t.title, networks: t.networks, tradeChain: t.tradeChain, priceUsd: t.priceUsd });
  return out.sort((a, b) => WALLET_ORDER_ROW.indexOf(a.symbol) - WALLET_ORDER_ROW.indexOf(b.symbol));
}

function renderWalletBalance(v) {
  $("balance-source").textContent = "Wallet account";
  $("avail-label").textContent = "Available BNB";
  const status = $("balance-status");
  status.classList.remove("err");
  const list = $("holdings");
  list.replaceChildren();
  if (!v || !v.address) {
    $("balance").textContent = "—";
    status.textContent = WALLET_SETUP_MSG;
    $("available").textContent = "—";
    list.hidden = true;
    $("balance-updated").textContent = "";
    renderWalletRecv(null);
    return;
  }
  $("balance").textContent = v.totalUsd == null ? "—" : money(v.totalUsd);
  renderWalletRecv(v);
  status.textContent = v.setup && v.setup.ready ? "Wallet account" : "Wallet account · " + ((v.setup && v.setup.message) || "trading not set up yet");
  const bnb = (v.natives || []).find((n) => n.symbol === "BNB");
  $("available").textContent = bnb && bnb.qty != null ? `${coinQty(bnb.qty, true)} BNB` + (bnb.value != null ? ` (${money(bnb.value)})` : "") : "—";
  const shown = walletAssets(v).filter((a) => assetOnWalletChain(a, walletChain));
  for (const a of shown) {
    const qtyN = assetQtyOnChain(a, walletChain);
    const valN = assetValueOnChain(a, walletChain, qtyN);
    const li = document.createElement("li");
    li.className = "has-chart"; li.tabIndex = 0; li.setAttribute("role", "button"); li.setAttribute("aria-label", `${a.symbol} wallet detail`);
    li.dataset.wallet = a.symbol;
    const left = document.createElement("span");
    const sym = document.createElement("span"); sym.className = "sym";
    const tick = document.createElement("span"); tick.className = "ticker"; tick.textContent = a.symbol; tick.dataset.walletChart = a.symbol;
    tick.setAttribute("role", "link"); tick.setAttribute("aria-label", `${a.symbol} price chart`);
    sym.append(tick);
    const qty = document.createElement("span"); qty.className = "qty"; qty.textContent = ` ${qtyN == null ? "—" : coinQty(qtyN, a.native)} coins`;
    const badges = document.createElement("div"); badges.className = "chain-badges";
    for (const c of badgeChainsFor(a)) {
      const b = document.createElement("span"); b.className = "chain-badge"; b.textContent = CHAIN_BADGE[c] || c;
      badges.append(b);
    }
    left.append(sym, qty, badges);
    const right = document.createElement("span");
    const val = document.createElement("span"); val.textContent = valN != null ? money(valN) : (a.priceUsd > 0 ? chartMoney(a.priceUsd) : "—");
    const g = a.native ? { text: " —", cls: "na" } : formatHoldingGain({ value: valN, costBasis: a.costBasis, qty: qtyN });
    const c2 = document.createElement("small"); c2.className = g.cls; c2.textContent = g.text;
    right.append(val, c2);
    li.append(left, right);
    list.appendChild(li);
  }
  list.hidden = false;
  const stale = v.stale || (v.natives || []).some((n) => n.stale || n.priceStale) || (v.tokens || []).some((n) => n.stale || n.priceStale);
  const note = stale ? " · last good balances" : (v.errors && v.errors.length ? " · some networks didn't answer" : "");
  $("balance-updated").textContent = v.asOf ? formatEt(v.asOf) + note : (note ? note.slice(3) : "");
}

function walletAsset(sym) { return walletView ? walletAssets(walletView).find((a) => a.symbol === sym) : null; }

function openWalletDetail(sym) {
  if (!walletView || !walletView.address) { toast(WALLET_SETUP_MSG); return; }
  const a = walletAsset(sym);
  if (!a) return;
  Object.assign(wd, { open: true, sym, chain: a.native ? a.chain : a.tradeChain || (a.networks && a.networks[0] && a.networks[0].chain) });
  $("wd-amount").value = "";
  $("wd-msg").hidden = true;
  renderWalletDetail();
  $("wd").hidden = false;
  document.body.classList.add("cm-lock");
  wd.opener = document.activeElement;
  $("wd-close").focus({ preventScroll: true });
  loadWalletOrders();
  loadTxHistory("wd", sym);
}
function closeWalletDetail() {
  if (!wd.open) return;
  wd.open = false;
  $("wd").hidden = true;
  document.body.classList.remove("cm-lock");
  if (wd.opener && wd.opener.focus) { try { wd.opener.focus({ preventScroll: true }); } catch { /* gone */ } }
}

function contractRow(label, address, explorerName, explorerUrl) {
  const li = document.createElement("li");
  li.append(el("span", "k", label));
  const code = el("code", null, shortAddr(address)); code.title = address;
  li.append(code);
  const acts = el("span", "acts");
  const copy = document.createElement("button");
  copy.type = "button"; copy.textContent = "Copy"; copy.dataset.copy = address; copy.setAttribute("aria-label", `Copy ${label} contract address`);
  const link = document.createElement("a");
  link.href = explorerUrl; link.target = "_blank"; link.rel = "noopener noreferrer"; link.textContent = explorerName + " ↗";
  acts.append(copy, link);
  li.append(acts);
  return li;
}

function renderWalletDetail() {
  const a = walletAsset(wd.sym);
  if (!a) return;
  const v = walletView;
  $("wd-ico").textContent = a.symbol.slice(0, 2);
  $("wd-title").textContent = a.native ? `${a.name || a.symbol} (${a.symbol})` : (a.title || a.symbol + " Wallet");
  if (a.native) $("wd-sub").textContent = "Native coin · " + (a.chain === "bsc" ? "BSC" : a.chain === "solana" ? "Solana" : "ETH");
  else if (a.tradeChain === "solana" || (a.networks || []).every((n) => n.chain === "solana")) {
    $("wd-sub").textContent = v.solAddress ? `${a.symbol} · Solana ${shortAddr(v.solAddress)}` : `${a.symbol} · Solana wallet not set up yet`;
  } else $("wd-sub").textContent = `${a.symbol} · Hot wallet ${shortAddr(v.address)}`;
  $("wd-total").textContent = a.value == null ? "—" : money(a.value);
  const g = a.native ? { text: "", cls: "na" } : formatHoldingGain({ value: a.value, costBasis: a.costBasis, qty: a.qty });
  const ge = $("wd-gain"); ge.className = g.cls; ge.textContent = a.native ? `${coinQty(a.qty, true)} ${a.symbol}` : `${coinQty(a.qty)} coins ·${g.text}`;
  // Network chips + per-network rows
  const nets = a.native ? [{ chain: a.chain, label: a.chain === "bsc" ? "BSC (BEP-20)" : "ETH (ERC-20)", qty: a.qty, value: a.value, supported: true }] : a.networks || [];
  const CHIP = { bsc: "BSC", eth: "ETH", base: "BASE", solana: "SOLANA" };
  const chips = $("wd-chips"); chips.replaceChildren();
  const chipNets = a.symbol === "BABYDOGE" ? ["bsc", "eth", "base", "solana"] : nets.map((n) => n.chain);
  for (const c of chipNets) {
    const b = document.createElement("button"); b.type = "button"; b.dataset.net = c; b.textContent = CHIP[c] || c.toUpperCase();
    b.classList.toggle("on", c === wd.chain); b.setAttribute("aria-pressed", String(c === wd.chain));
    chips.append(b);
  }
  const ul = $("wd-nets"); ul.replaceChildren();
  for (const n of nets) {
    const li = document.createElement("li"); li.dataset.net = n.chain; li.classList.toggle("on", n.chain === wd.chain);
    const l = el("span"); l.append(el("span", "net", n.label));
    if (!n.supported) l.append(el("div", "na", n.note || "Not supported in this wallet"));
    else if (n.note) l.append(el("div", "na", n.note));
    else if (n.tradable) l.append(el("div", "na", "Buy / Sell here"));
    const r = el("span", "r");
    r.append(el("span", null, `${coinQty(n.qty, a.native)} ${a.native ? a.symbol : "coins"}`), el("small", null, n.value == null ? "—" : money(n.value)));
    li.append(l, r); ul.append(li);
  }
  // Contract addresses (native coins have none)
  const cl = $("wd-contracts"); cl.replaceChildren();
  if (a.native) cl.append(el("li", "muted", "Native coin, no contract"));
  else {
    const CA_LABEL = { bsc: "BSC", eth: "Ethereum", base: "Base", solana: "Solana", ton: "TON" };
    for (const n of nets) if (n.address) cl.append(contractRow(CA_LABEL[n.chain] || n.label || n.chain, n.address, n.explorerName, n.explorerUrl));
  }
  // Trade box (BABYDOGE on BSC; SHIB/PEPE on Ethereum)
  const tradable = !a.native && WALLET_TRADABLE.includes(a.symbol);
  const tb = $("wd-trade"); tb.hidden = !tradable;
  if (tradable) {
    const onChain = a.tradeChain === "bsc" ? "BSC" : "Ethereum";
    const gasCoin = a.tradeChain === "bsc" ? "BNB" : "ETH";
    $("wd-trade-title").textContent = `Trade on ${onChain} (${a.tradeChain === "bsc" ? "PancakeSwap" : "Uniswap"})`;
    const caps = v.caps || {};
    const ready = v.setup && v.setup.ready;
    $("wd-caps").textContent = ready
      ? `Max ${money(caps.maxTradeUsd || 25)} per trade · ${money(caps.remainingTodayUsd ?? caps.maxDailyUsd ?? 50)} left today of ${money(caps.maxDailyUsd || 50)} · gas paid in ${gasCoin} · each trade waits for your yes in the Grok Bot chat`
      : (v.setup && v.setup.message) || WALLET_SETUP_MSG;
    $("wd-buy").disabled = !ready || wd.busy; $("wd-sell").disabled = !ready || wd.busy;
  }
  renderWalletOrders();
}

const WALLET_ERR = {
  wallet_not_set_up: "The wallet isn't set up yet.", exceeds_trade_cap: "That's over the per-trade limit.", exceeds_daily_cap: "That's over today's wallet limit.",
  insufficient_native: "Not enough gas coin for this buy (amount + gas + gas reserve).", insufficient_token: "You don't have that many coins on this network.",
  insufficient_gas: "Not enough gas coin to pay for the swap.", amount_too_small: "Minimum is $1.", invalid_amount: "Enter a dollar amount like 10 or 10.50.",
  too_many_pending: "Too many wallet requests are waiting. Approve or cancel some first.", rate_limited: "Too many requests. Try again later.", quote_unavailable: "Couldn't get a price right now. Try again.",
  no_liquidity_quote: "The DEX didn't return a price. Try again.",
};
async function submitWalletOrder(side) {
  const a = walletAsset(wd.sym);
  if (!a || wd.busy) return;
  const amt = $("wd-amount").value.trim();
  const msg = $("wd-msg");
  const show = (t, err) => { msg.textContent = t; msg.hidden = false; msg.classList.toggle("err", !!err); };
  if (!/^\d+(\.\d{1,2})?$/.test(amt) || Number(amt) < 1) return show(WALLET_ERR.invalid_amount, true);
  wd.busy = true; renderWalletDetail();
  try {
    const r = await fetch(API + "/wallet/orders", { method: "POST", headers: { ...(await authHeaders()), "Content-Type": "application/json" }, body: JSON.stringify({ symbol: a.symbol, side, amountType: "dollars", amount: Number(amt) }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      const p = (d.problems && d.problems[0]) || d;
      let t = WALLET_ERR[d.error] || "Couldn't create the request (" + (d.error || r.status) + ").";
      if (d.error === "exceeds_trade_cap" && (d.max || p.max)) t += ` Max ${money(d.max || p.max)}.`;
      if (d.error === "exceeds_daily_cap" && p.remainingTodayUsd != null) t += ` ${money(p.remainingTodayUsd)} left today.`;
      show(t, true);
    } else {
      const o = d.order, gas = o.gasEstimate || {};
      const out = o.quote ? ` ≈ ${coinQty(o.quote.expectedOut, o.side === "sell")} ${o.quote.outSymbol}` : "";
      show(`Sent for approval in the Grok Bot chat: ${side === "buy" ? "Buy" : "Sell"} ${money(Number(o.usdEstimate ?? o.amount) || 0)} of ${o.symbol}${out}. Est. gas ${gas.usd != null ? money(gas.usd) : "—"} (${gas.native != null ? Number(gas.native).toPrecision(2) : "—"} ${gas.symbol || ""}).`);
      $("wd-amount").value = "";
      walletOrders = [o, ...walletOrders.filter((x) => x.id !== o.id)];
      renderWalletOrders();
    }
  } catch { show("Couldn't reach the server. Try again.", true); }
  wd.busy = false; renderWalletDetail();
}

const WALLET_STATUS = {
  awaiting_approval: ["Waiting for your approval in chat", "wait"], approved: ["Approved", "ok"], executing: ["Sending…", "wait"], approving: ["Approving token…", "wait"],
  submitted: ["Submitted", "wait"], confirmed: ["Confirmed", "ok"], failed: ["Failed", "bad"], rejected: ["Rejected", "bad"], declined: ["Declined", "off"],
  canceled: ["Canceled", "off"], canceled_by_user: ["Canceled", "off"],
};
async function loadWalletOrders() {
  try {
    const r = await fetch(API + "/wallet/orders?t=" + Date.now(), { headers: await authHeaders(), cache: "no-store" });
    if (!r.ok) return;
    const d = await r.json();
    walletOrders = Array.isArray(d.orders) ? d.orders : [];
    renderWalletOrders();
  } catch { /* keep */ }
}
function renderWalletOrders() {
  const box = $("wd-orders-box"), ul = $("wd-orders");
  const mine = walletOrders.filter((o) => o.symbol === wd.sym).slice(0, 5);
  box.hidden = !mine.length;
  ul.replaceChildren();
  for (const o of mine) {
    const li = document.createElement("li");
    const main = el("div", "o-main"); main.append(el("b", null, `${o.side === "buy" ? "Buy" : "Sell"} ${money(Number(o.usdEstimate) || Number(o.amount) || 0)} ${o.symbol}`), el("span", "tag", (o.chain || "").toUpperCase()));
    const right = el("div", "o-right");
    const [label, cls] = WALLET_STATUS[o.status] || [o.status, "off"];
    right.append(el("span", "ost " + cls, label));
    if (o.status === "awaiting_approval") { const c = document.createElement("button"); c.type = "button"; c.className = "o-cancel"; c.dataset.wcancel = o.id; c.textContent = "Cancel"; right.append(c); }
    const bits = [formatEt(o.createdAt).replace(/^Updated /, "")];
    if (o.gasEstimate && o.gasEstimate.usd != null) bits.push(`est. gas ${money(o.gasEstimate.usd)}`);
    const swap = (o.txs || []).find((t) => t.kind === "swap");
    if (swap) bits.push("tx " + shortAddr(swap.hash));
    if (o.message) bits.push(o.message);
    li.append(main, right, el("div", "o-meta", bits.join(" · ")));
    ul.append(li);
  }
}

async function copyText(t) {
  try { await navigator.clipboard.writeText(t); return true; } catch { /* fallback */ }
  try { const ta = document.createElement("textarea"); ta.value = t; ta.style.position = "fixed"; ta.style.opacity = "0"; document.body.append(ta); ta.select(); const ok = document.execCommand("copy"); ta.remove(); return ok; } catch { return false; }
}


function renderWalletRecv(v) {
  const box = $("wallet-recv");
  if (!box) return;
  if (acctMode !== "wallet" || !v || !v.address) { box.hidden = true; return; }
  const sel = $("wallet-recv-net");
  if (sel && WALLET_CHAIN_OPTS.includes(walletChain) && sel.value !== walletChain) sel.value = walletChain;
  const code = $("wallet-recv-addr");
  const copy = $("wallet-recv-copy");
  const note = $("wallet-recv-note");
  const setup = $("wallet-recv-setup");
  if (walletChain === "solana") {
    const sol = v.solAddress || null;
    if (code) {
      if (sol) { code.hidden = false; code.textContent = shortAddr(sol); code.title = sol; code.dataset.full = sol; }
      else { code.hidden = true; code.textContent = ""; code.removeAttribute("title"); delete code.dataset.full; }
    }
    if (setup) { setup.hidden = !!sol; setup.textContent = "Solana wallet not set up yet"; }
    if (copy) copy.hidden = !sol;
    if (note) {
      note.hidden = !sol;
      if (sol) note.textContent = "Solana only. Don't send ETH, BNB, or Bitcoin here.";
    }
  } else {
    if (code) { code.hidden = false; code.textContent = shortAddr(v.address); code.title = v.address; code.dataset.full = v.address; }
    if (setup) setup.hidden = true;
    if (copy) copy.hidden = false;
    if (note) {
      note.hidden = false;
      note.textContent = "BNB Smart Chain and Base use the same address. Don't send Solana, TON, or Bitcoin here.";
    }
  }
  box.hidden = false;
}

const TX_TYPE = { buy: "Buy", sell: "Sell", swap: "Swap", deposit: "Deposit", withdraw: "Withdraw" };
const txCache = new Map();
let txSeq = 0;
function txStatusLabel(s) {
  const x = String(s || "").replace(/_/g, " ").trim();
  return x ? x.replace(/\b[a-z]/g, (c) => c.toUpperCase()) : "";
}
function mergeTxLists(prev, next) {
  if (!next) return prev || [];
  if (!prev || !prev.length) return next;
  const byId = new Map();
  for (const t of prev) if (t && t.id) byId.set(t.id, t);
  for (const t of next) if (t && t.id) byId.set(t.id, t);
  return [...byId.values()].sort((a, b) => (b.at < a.at ? -1 : b.at > a.at ? 1 : 0));
}
function txRow(t) {
  const li = document.createElement("li");
  const left = document.createElement("div");
  left.append(el("div", "tx-type", TX_TYPE[t.type] || t.type || "Transfer"), el("div", "tx-when", formatEtDateTime(t.at)));
  const right = document.createElement("div");
  const native = t.symbol === "ETH" || t.symbol === "BNB" || t.symbol === "BTC";
  const qty = t.qty == null ? "—" : `${coinQty(t.qty, native)} ${t.symbol}`;
  right.append(el("div", "tx-amt", qty));
  const bits = [];
  if (t.value != null && Number.isFinite(Number(t.value))) bits.push(money(t.value));
  if (t.price != null && Number.isFinite(Number(t.price))) bits.push((Number(t.price) < 1 ? chartMoney(t.price) : money(t.price)) + "/" + t.symbol);
  if (bits.length) right.append(el("div", "tx-usd", bits.join(" · ")));
  li.append(left, right);
  const foot = el("div", "tx-foot");
  const st = txStatusLabel(t.status) + (t.stale ? " · last good" : "");
  foot.append(el("span", "tx-status", st));
  if (t.explorerUrl) {
    const a = document.createElement("a");
    a.href = t.explorerUrl; a.target = "_blank"; a.rel = "noopener noreferrer";
    a.textContent = (t.chain === "bsc" ? "BscScan" : t.chain === "base" ? "BaseScan" : "Etherscan") + " ↗";
    foot.append(a);
  }
  li.append(foot);
  return li;
}
function renderTxList(prefix, payload) {
  const box = $(prefix + "-tx");
  if (box) box.hidden = false;
  const list = $(prefix + "-tx-list"), empty = $(prefix + "-tx-empty");
  if (!list || !empty) return;
  const txs = payload && Array.isArray(payload.txs) ? payload.txs : [];
  const failed = !!(payload && (payload.error || (payload.errors && payload.errors.length)));
  if (!txs.length) {
    list.hidden = true; list.replaceChildren();
    empty.hidden = false;
    empty.textContent = failed
      ? "Couldn't load transactions. Try again in a moment."
      : "No transactions yet.";
    return;
  }
  list.replaceChildren(...txs.map(txRow));
  list.hidden = false;
  empty.hidden = true;
}
async function loadTxHistory(prefix, symbol) {
  symbol = String(symbol || "").trim().toUpperCase().replace(/-USD$/, "");
  const seq = ++txSeq;
  const box = $(prefix + "-tx");
  if (box) box.hidden = false;
  const cached = txCache.get(symbol);
  if (cached && cached.txs && cached.txs.length) renderTxList(prefix, cached);
  else {
    const empty = $(prefix + "-tx-empty"), list = $(prefix + "-tx-list");
    if (empty) { empty.hidden = false; empty.textContent = "Loading transactions…"; }
    if (list) list.hidden = true;
  }
  const dialog = box && box.closest(".cm-dialog");
  if (box && dialog) {
    const need = box.offsetTop + Math.min(box.offsetHeight, 120) - dialog.clientHeight;
    if (need > dialog.scrollTop) dialog.scrollTop = Math.max(0, need);
  }
  try {
    const r = await fetch(API + "/activity?symbol=" + encodeURIComponent(symbol) + "&t=" + Date.now(), { headers: await authHeaders(), cache: "no-store" });
    const d = await r.json().catch(() => ({}));
    if (seq !== txSeq) return;
    if (!r.ok) throw new Error(d.error || String(r.status));
    const merged = { ...d, txs: mergeTxLists(cached && cached.txs, d.txs), error: false };
    txCache.set(symbol, merged);
    renderTxList(prefix, merged);
  } catch {
    if (seq !== txSeq) return;
    if (cached && cached.txs && cached.txs.length) renderTxList(prefix, { ...cached, stale: true });
    else renderTxList(prefix, { txs: [], error: true });
  }
}

function initWallet() {
  const tabs = $("acct-tabs");
  if (!tabs) return;
  tabs.addEventListener("click", (e) => { const b = e.target.closest("button[data-acct]"); if (b && b.dataset.acct !== acctMode) setAcctMode(b.dataset.acct); });
  let saved = "rh";
  try { saved = localStorage.getItem(ACCT_KEY) || "rh"; } catch { /* ignore */ }
  try {
    const ch = localStorage.getItem(WALLET_CHAIN_KEY);
    if (WALLET_CHAIN_OPTS.includes(ch)) walletChain = ch;
  } catch { /* ignore */ }
  const netSel = $("wallet-recv-net");
  if (netSel) {
    netSel.value = walletChain;
    netSel.addEventListener("change", () => {
      const next = netSel.value;
      if (!WALLET_CHAIN_OPTS.includes(next)) return;
      walletChain = next;
      try { localStorage.setItem(WALLET_CHAIN_KEY, walletChain); } catch { /* ignore */ }
      if (acctMode === "wallet" && walletView) renderWalletBalance(walletView);
    });
  }
  if (saved === "wallet") setAcctMode("wallet", { save: false });
  const list = $("holdings");
  const onRow = (e) => {
    if (acctMode !== "wallet") return;
    const t = e.target.closest("[data-wallet-chart]");
    if (t) {
      e.stopPropagation();
      const a = walletAsset(t.dataset.walletChart);
      return openChart(t.dataset.walletChart, "crypto", { wallet: true, name: a && (a.title || a.name) || "" });
    }
    const li = e.target.closest("li[data-wallet]");
    if (li) openWalletDetail(li.dataset.wallet);
  };
  list.addEventListener("click", onRow);
  list.addEventListener("keydown", (e) => { if ((e.key === "Enter" || e.key === " ") && e.target.closest("li[data-wallet]")) { e.preventDefault(); onRow(e); } });
  const m = $("wd");
  $("wd-close").addEventListener("click", closeWalletDetail);
  m.addEventListener("click", (e) => { if (e.target === m) closeWalletDetail(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && wd.open) closeWalletDetail(); });
  $("wd-chips").addEventListener("click", (e) => { const b = e.target.closest("button[data-net]"); if (b) { wd.chain = b.dataset.net; renderWalletDetail(); } });
  $("wd-contracts").addEventListener("click", async (e) => {
    const b = e.target.closest("button[data-copy]");
    if (!b) return;
    const ok = await copyText(b.dataset.copy);
    b.textContent = ok ? "Copied" : "Copy failed";
    setTimeout(() => { b.textContent = "Copy"; }, 1500);
  });
  const recvCopy = $("wallet-recv-copy");
  if (recvCopy) recvCopy.addEventListener("click", async () => {
    const el = $("wallet-recv-addr");
    const addr = (el && !el.hidden && (el.dataset.full || el.title)) || "";
    if (!addr || (walletChain === "solana" && /^0x/i.test(addr))) return;
    const ok = await copyText(addr);
    recvCopy.textContent = ok ? "Copied" : "Copy failed";
    setTimeout(() => { recvCopy.textContent = "Copy"; }, 1500);
  });
  $("wd-buy").addEventListener("click", () => submitWalletOrder("buy"));
  $("wd-sell").addEventListener("click", () => submitWalletOrder("sell"));
  $("wd-orders").addEventListener("click", async (e) => {
    const b = e.target.closest("button[data-wcancel]");
    if (!b) return;
    b.disabled = true;
    try { await fetch(API + "/wallet/orders/" + encodeURIComponent(b.dataset.wcancel) + "/cancel", { method: "POST", headers: await authHeaders() }); } catch { /* ignore */ }
    loadWalletOrders();
  });
}

/* ------------------------------ init ------------------------------ */
function init() {
  initWallet();
  syncTopbarOffset();
  window.addEventListener("resize", syncTopbarOffset);
  initBalanceRefresh();
  loadBalance().then(() => {
    scheduleBalanceRevalidate();
    resumePendingRefresh();
  });
  initTrading();
  initAi();
  initWatchlist();
  initChartModal();
  renderPmSummary();
  renderWatch();
  loadRecs();
  initChart();

  $("search").addEventListener("input", (e) => renderWatch(e.target.value));
  $("rows").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-act]");
    if (b) return prefillTicket(b.dataset.act, b.dataset.sym, b.dataset.asset);
    const nm = e.target.closest(".sym[data-chart]");
    if (nm) return openChart(nm.dataset.chart, nm.dataset.asset);
    const badge = e.target.closest("[data-detail]");
    if (badge) return toggleDetail(badge.dataset.detail);
    if (e.target.closest(".rec-detail, button, a, input")) return;
    const row = e.target.closest("[data-detail-row]");
    if (row && recFor(row.dataset.detailRow)) toggleDetail(row.dataset.detailRow);
  });
  $("rows").addEventListener("keydown", (e) => {
    const nm = e.target.closest && e.target.closest(".sym[data-chart]");
    if (nm && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openChart(nm.dataset.chart, nm.dataset.asset); }
  });
  $("ask-form").addEventListener("submit", (e) => { e.preventDefault(); askAi(); });

  // AI Auto-Trader switch: server-side setting (on = Gemini runs after each daily engine run; off = only Run now). Default ON.
  const toggle = $("auto-toggle");
  applyAuto(true);
  toggle.addEventListener("click", async () => {
    const on = toggle.getAttribute("aria-checked") !== "true";
    if (!currentUser) return;
    toggle.disabled = true;
    try {
      const r = await fetch(API + "/ai/config", { method: "POST", headers: { ...(await authHeaders()), "Content-Type": "application/json" }, body: JSON.stringify({ enabled: on }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || r.status);
      applyAuto(!!(d.config && d.config.enabled));
      toast(on ? "AI Auto-Trader ON: Gemini runs after each daily engine run (orders still need your approval)" : "AI Auto-Trader OFF: Gemini runs only when you press Run now");
      loadAiStatus();
    } catch { toast("Couldn't change the AI Auto-Trader setting."); }
    toggle.disabled = false;
  });
}

function applyAuto(on) {
  $("auto-toggle").setAttribute("aria-checked", String(on));
  $("status-text").textContent = on ? "ACTIVE" : "PAUSED";
  $("status-pill").classList.toggle("off", !on);
  $("auto-note").textContent = on ? "Gemini plans after each daily run and queues orders for your approval" : "Off: Gemini runs only when you press Run now in the AI tab";
}

/* ------------------------------ AI (Gemini): Ask AI box, AI tab/drawer ------------------------------ */
// Gemini only QUEUES orders (awaiting approval in the Grok Bot chat). The API key lives on the Worker, never here.
const AI_ERR = {
  ai_setup: "Gemini isn't set up yet.",
  guard_unavailable: "The AI safety guard isn't available right now.",
  ai_busy: "Gemini is busy right now. Try again in a minute.",
  ai_timeout: "Gemini took too long. Try again.",
  ai_unavailable: "Gemini is unavailable right now. Try again shortly.",
  ai_bad_request: "Gemini couldn't process that request.",
  rate_limited: "Too many AI requests this hour. Try again later.",
  run_in_progress: "A Gemini run is already in progress.",
  duplicate: "That run was already started.",
  already_ran_today: "The automatic run already happened today.",
  mfa_required: "Two-factor check needed. Sign out and sign back in.",
  empty_message: "Type a question first.",
};
const aiState = { history: [], busy: false, status: null, running: false };
function aiErr(d, status) { return AI_ERR[d && d.error] || (d && d.error === "too_soon" ? `Wait ${d.retryAfterSec || 60}s before running again.` : "Couldn't reach Gemini (" + ((d && d.error) || status) + ")."); }
const REJECT_TEXT = {
  over_per_order_cap: "over the per-order cap", over_daily_cap: "over today's Gemini budget", breaches_cash_reserve: "Auto-Trader paused: it keeps a cash reserve (your own trades aren't affected)",
  duplicate_pending: "an identical order is already waiting", duplicate_in_run: "duplicate in this run", not_held: "not held (no shorting)", exceeds_holding: "more than you hold",
  not_a_buy_signal: "not a BUY signal", not_a_bullish_setup: "not a Bullish setup", not_in_engine_data: "not in the engine data", below_min_quantity: "below the minimum size",
  quote_unavailable: "no fresh quote", quote_stale: "quote too old", spread_too_wide: "spread too wide", amount_too_small: "under the $1 minimum", no_balance_snapshot: "no balance snapshot",
  balance_snapshot_stale: "balance snapshot is stale", too_many_proposals_in_one_run: "too many proposals", market_not_trading: "market not trading", too_many_pending: "too many pending orders",
};
const rejWhy = (p) => REJECT_TEXT[p.rejected] || p.rejected || "rejected";

async function askAi() {
  const q = $("ask-input").value.trim();
  if (!q || aiState.busy) return;
  addMsg(q, "me");
  $("ask-input").value = "";
  if (!currentUser) return addMsg("Sign in first.", "ai");
  aiState.busy = true;
  const btn = document.querySelector("#ask-form button[type=submit]");
  if (btn) btn.disabled = true;
  addMsg("Thinking…", "ai", "Gemini");
  const pending = $("chat").lastElementChild;
  try {
    const r = await fetch(API + "/ai/chat", { method: "POST", headers: { ...(await authHeaders()), "Content-Type": "application/json" }, body: JSON.stringify({ message: q, history: aiState.history.slice(-6) }) });
    const d = await r.json().catch(() => ({}));
    pending.remove();
    if (!r.ok) {
      if (d.error === "ai_setup" || !d.error) addMsg(aiReply(q), "ai", "local value-engine answer (Gemini isn't available)");
      else addMsg(aiErr(d, r.status), "ai", "Gemini");
    } else {
      aiState.history.push({ role: "user", text: q }, { role: "model", text: d.reply || "" });
      addMsg(d.reply || "No answer.", "ai", "Gemini · uses only value-engine data");
      (d.orders || []).forEach((o) => addMsg(`Queued: ${o.side === "buy" ? "Buy" : "Sell"} ${money(o.notionalUsd)} of ${o.symbol}. Waiting for your approval in the Grok Bot chat.`, "ai", "order queued · Suggested by Gemini"));
      (d.rejected || []).forEach((o) => addMsg(`Not queued: ${o.side || ""} ${o.symbol || ""}: ${rejWhy(o)}.`, "ai", "guardrail"));
      loadOrders(); loadAiStatus();
    }
  } catch {
    pending.remove();
    addMsg(aiReply(q), "ai", "local value-engine answer (couldn't reach Gemini)");
  }
  aiState.busy = false;
  if (btn) btn.disabled = false;
}

function aiLi(html) { const li = document.createElement("li"); html.forEach((n) => li.append(n)); return li; }
const bold = (t) => { const b = document.createElement("b"); b.textContent = t; return b; };
const txt = (t) => document.createTextNode(t);

function renderAiOrders() {
  const ul = $("ai-orders"); if (!ul) return;
  ul.replaceChildren();
  const mine = ordersCache.filter((o) => o.source === "gemini");
  $("ai-orders-status").textContent = mine.length ? "" : "Nothing queued by Gemini yet.";
  mine.slice(0, 10).forEach((o) => ul.append(orderLi(o)));
}

function renderAi(st) {
  aiState.status = st;
  const plan = $("ai-plan");
  plan.replaceChildren();
  plan.classList.remove("muted");
  if (!st.configured) { plan.classList.add("muted"); plan.textContent = "Gemini isn't set up yet (the API key hasn't been added to the server)."; }
  else if (!st.last) { plan.classList.add("muted"); plan.textContent = "No plan yet. It runs after the next daily engine run, or press Run now."; }
  else {
    const w = document.createElement("span"); w.className = "ai-when";
    w.textContent = `${formatEt(st.last.at).replace(/^Updated /, "")} · ${st.last.model || "Gemini"} · ${st.last.trigger === "daily" ? "daily run" : st.last.trigger === "run_now" ? "Run now" : st.last.trigger}${st.last.ok ? "" : " · failed"}`;
    plan.append(w);
    plan.append(txt(st.last.summary || (st.last.error ? "The last run failed (" + st.last.error + ")." : "")));
    (st.last.proposals || []).forEach((p) => {
      const d = document.createElement("div"); d.className = "ai-prop";
      const amt = Number(p.notionalUsd || p.amountUsd || 0);
      d.append(bold(`${p.side === "buy" ? "Buy" : "Sell"} ${p.symbol}${amt > 0 ? " · " + money(amt) : ""} · ${p.result === "queued" ? "queued for your approval" : "not queued: " + rejWhy(p)}`));
      const s = document.createElement("small"); s.textContent = p.reason || ""; d.append(s);
      plan.append(d);
    });
  }
  const c = st.config || {};
  const L = $("ai-limits"); L.replaceChildren();
  const m = (n) => (n == null ? "?" : money(Number(n)));
  [
    [bold("Per order: "), txt(`max ${m(c.maxOrderUsd)}`)],
    [bold("Per day (ET): "), txt(`max ${m(c.maxDailyUsd)} queued · ${m(st.spentTodayUsd)} used · ${m(st.remainingTodayUsd)} left`)],
    [bold("Cash reserve: "), txt(`Gemini's auto-trades keep buying power above ${m(c.cashReserveUsd)}. Your own trades aren't affected.`)],
    [bold("Rules: "), txt("sell only what you hold · no margin or shorting · no duplicate pending orders · every order needs your approval in chat")],
    [bold("Automatic runs: "), txt(c.enabled ? "ON after each daily engine run" : "OFF (Run now only)")],
    [bold("Model: "), txt(c.model || "Gemini")],
  ].forEach((r) => L.append(aiLi(r)));
  applyAuto(c.enabled !== false);
  const R = $("ai-runs"); R.replaceChildren();
  (st.runs || []).slice(0, 6).forEach((r) => {
    const rej = (r.rejected || []).length ? ` · ${r.rejected.length} rejected` : "";
    R.append(aiLi([txt(`${formatEt(r.at).replace(/^Updated /, "")} · ${r.trigger}${r.q ? " “" + r.q + "”" : ""} · ${r.ok ? r.queued + " queued" + rej : "failed (" + r.error + ")"}`)]));
  });
  if (!(st.runs || []).length) R.append(aiLi([txt("No runs yet.")]));
  $("ai-run").disabled = aiState.running || !st.configured;
}

let aiLoading = false;
async function loadAiStatus() {
  if (!currentUser || aiLoading) return;
  aiLoading = true;
  try {
    const r = await fetch(API + "/ai/status", { headers: await authHeaders() });
    const d = await r.json().catch(() => ({}));
    if (r.ok) renderAi(d);
    else { $("ai-plan").classList.add("muted"); $("ai-plan").textContent = AI_ERR[d.error] || "Couldn't load the AI status."; }
  } catch { $("ai-plan").classList.add("muted"); $("ai-plan").textContent = "Couldn't load the AI status (network)."; }
  aiLoading = false;
}

function newIdemKey() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  return "k" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}
async function runAiNow() {
  if (aiState.running || !currentUser) return;
  aiState.running = true;
  $("ai-run").disabled = true;
  $("ai-run-note").textContent = "Running… this can take up to a minute.";
  try {
    const r = await fetch(API + "/ai/run", { method: "POST", headers: { ...(await authHeaders()), "Content-Type": "application/json" }, body: JSON.stringify({ idempotencyKey: newIdemKey() }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { $("ai-run-note").textContent = aiErr(d, r.status); toast(aiErr(d, r.status)); }
    else { $("ai-run-note").textContent = d.queued ? `Done: ${d.queued} order(s) queued for your approval.` : "Done: no trade proposed (HOLD)."; toast($("ai-run-note").textContent); }
  } catch { $("ai-run-note").textContent = "Network error."; }
  aiState.running = false;
  await Promise.all([loadAiStatus(), loadOrders()]);
}

let aiLastFocus = null;
function openAiDrawer() {
  if (!isWide()) return;
  const d = $("ai-drawer");
  if (!d) return;
  closeTradeDrawer();
  if (!d.classList.contains("open")) aiLastFocus = document.activeElement;
  d.classList.add("open");
  $("ai-tab").setAttribute("aria-expanded", "true");
  $("ai-backdrop").hidden = false;
  document.body.classList.add("ai-open");
  loadAiStatus();
  setTimeout(() => { try { $("ai-close").focus({ preventScroll: true }); } catch (_) { /* ignore */ } }, 50);
}
function closeAiDrawer() {
  const d = $("ai-drawer");
  if (!d) return;
  d.classList.remove("open");
  $("ai-tab").setAttribute("aria-expanded", "false");
  $("ai-backdrop").hidden = true;
  document.body.classList.remove("ai-open");
  if (aiLastFocus && typeof aiLastFocus.focus === "function") { try { aiLastFocus.focus({ preventScroll: true }); } catch (_) { /* ignore */ } }
}
function syncTabOffsets() {
  const t = $("trade-tab");
  if (t && t.offsetHeight) document.documentElement.style.setProperty("--trade-half", Math.round(t.offsetHeight / 2) + "px");
}
function initAi() {
  syncTabOffsets();
  window.addEventListener("resize", syncTabOffsets);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(syncTabOffsets);
  $("ai-tab").addEventListener("click", openAiDrawer);
  $("ai-close").addEventListener("click", closeAiDrawer);
  $("ai-backdrop").addEventListener("click", closeAiDrawer);
  $("ai-run").addEventListener("click", runAiNow);
  $("ai-orders").addEventListener("click", (e) => { const b = e.target.closest("button[data-cancel]"); if (b) cancelOrder(b.dataset.cancel, b); });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && $("ai-drawer").classList.contains("open")) { e.preventDefault(); closeAiDrawer(); }
  });
  window.matchMedia("(min-width: 1024px)").addEventListener("change", (ev) => { if (!ev.matches) closeAiDrawer(); });
  loadAiStatus();
  setInterval(() => { if (!document.hidden) loadAiStatus(); }, 60000);
}

/* ------------------------------ trade ticket + orders ------------------------------ */
// Orders are only QUEUED here. Nothing is placed until Bradley approves it in the Grok Bot chat.
const ticket = { asset: "stock", side: "buy", pending: null };
const STATUS_LABEL = {
  awaiting_approval: ["Awaiting approval", "wait"],
  approved: ["Approved", "prog"],
  awaiting_robinhood_app: ["Approve in Robinhood app", "wait"],
  placed: ["Placed", "prog"],
  partially_filled: ["Partially filled", "prog"],
  filled: ["Filled", "ok"],
  declined: ["Declined", "off"],
  rejected: ["Rejected", "bad"],
  failed: ["Failed", "bad"],
  canceled: ["Canceled", "off"],
  canceled_by_user: ["Canceled by you", "off"],
};
const ERR_TEXT = {
  invalid_symbol: "Enter a valid symbol (stocks: up to 5 letters like AAPL or BRK.B; crypto: like BTC, ETH, ZEC).",
  invalid_amount: "Enter a positive amount (dollars: up to 2 decimals).",
  amount_too_small: "The minimum is $1.",
  amount_too_large: "That's over the $10,000 per-order cap.",
  too_many_decimals: "Too many decimal places for that amount.",
  invalid_limit_price: "Enter a valid limit price.",
  stock_dollar_orders_market_only: "Robinhood only allows dollar-amount stock orders as market orders. Switch to shares for a limit order.",
  stock_limit_whole_shares: "Stock limit orders must be whole shares.",
  too_many_pending: "You already have 25 orders awaiting approval. Cancel some first.",
  rate_limited: "Too many orders this hour. Try again later.",
  mfa_required: "Two-factor check needed. Sign out and sign back in.",
};
function exceedsBuyText(max, asset) {
  if (asset === "crypto") return "That's more than you can buy right now (max " + money(max) + "). Robinhood can hold about 1% extra on a crypto market buy.";
  return "That's more than your buying power (max " + money(max) + ").";
}

function decs(s) { const i = String(s).indexOf("."); return i < 0 ? 0 : String(s).length - i - 1; }

function readTicket() {
  const asset = ticket.asset;
  let symbol = $("t-symbol").value.trim().toUpperCase();
  if (asset === "crypto") symbol = symbol.replace(/-USD$/, "");
  const amountType = $("t-amount-type").value;
  const amountRaw = $("t-amount").value.trim().replace(/[$,\s]/g, "");
  const orderType = $("t-order-type").value;
  const limitRaw = $("t-limit").value.trim().replace(/[$,\s]/g, "");
  const note = $("t-note").value.trim();
  const amount = Number(amountRaw);
  const limitPrice = orderType === "limit" ? Number(limitRaw) : null;
  const symOk = asset === "stock" ? /^[A-Z]{1,5}(\.[A-Z]{1,2})?$/.test(symbol) : /^[A-Z0-9]{2,10}$/.test(symbol);
  if (!symOk) return { error: ERR_TEXT.invalid_symbol };
  if (!amountRaw || !Number.isFinite(amount) || amount <= 0) return { error: ERR_TEXT.invalid_amount };
  if (orderType === "limit" && (!limitRaw || !Number.isFinite(limitPrice) || limitPrice <= 0)) return { error: ERR_TEXT.invalid_limit_price };
  if (amountType === "dollars") {
    if (decs(amountRaw) > 2) return { error: ERR_TEXT.invalid_amount };
    if (amount < 1) return { error: ERR_TEXT.amount_too_small };
    if (amount > 10000) return { error: ERR_TEXT.amount_too_large };
    if (ticket.side === "buy") {
      const max = maxBuyUsd(lastBuyingPower, asset);
      if (max != null && amount > max) return { error: exceedsBuyText(max, asset) };
    }
    if (asset === "stock" && orderType === "limit") return { error: ERR_TEXT.stock_dollar_orders_market_only };
  } else {
    if (decs(amountRaw) > (asset === "crypto" ? 8 : 6)) return { error: ERR_TEXT.too_many_decimals };
    if (asset === "stock" && orderType === "limit" && !Number.isInteger(amount)) return { error: ERR_TEXT.stock_limit_whole_shares };
    if (orderType === "limit" && amount * limitPrice > 10000) return { error: ERR_TEXT.amount_too_large };
  }
  return { order: { assetClass: asset, side: ticket.side, symbol, amountType, amount, orderType, limitPrice, note } };
}

function describe(o) {
  const unit = o.assetClass === "crypto" ? o.symbol : (o.amount === 1 ? "share" : "shares");
  const qty = o.amountType === "dollars" ? money(Number(o.amount)) + " of " + o.symbol : `${o.amount} ${unit}${o.assetClass === "crypto" ? "" : " of " + o.symbol}`;
  const how = o.orderType === "limit" ? `limit at ${money(Number(o.limitPrice))}` : "market";
  return `${o.side === "buy" ? "Buy" : "Sell"} ${qty} · ${how}`;
}

function syncTicketUi() {
  document.querySelectorAll("#ticket-form [data-asset]").forEach((b) => { const on = b.dataset.asset === ticket.asset; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); });
  document.querySelectorAll("#ticket-form [data-side]").forEach((b) => { const on = b.dataset.side === ticket.side; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); });
  const crypto = ticket.asset === "crypto";
  $("t-symbol").placeholder = crypto ? "BTC, ETH, ZEC" : "AAPL";
  $("t-sym-label").textContent = crypto ? "Coin" : "Symbol";
  $("t-units-opt").textContent = crypto ? "Coins" : "Shares";
  const dollars = $("t-amount-type").value === "dollars";
  $("t-amount-label").textContent = dollars ? "Amount ($)" : crypto ? "Coins" : "Shares";
  $("t-amount").placeholder = dollars ? "25.00" : crypto ? "0.05" : "1";
  const limit = $("t-order-type").value === "limit";
  $("t-limit-wrap").hidden = !limit;
  let hint = "";
  if (!crypto && dollars) hint = "Dollar-amount stock orders are market orders during regular hours (9:30–4:00 ET). Use shares for a limit order.";
  else if (!crypto && limit) hint = "Stock limit orders take whole shares.";
  else if (crypto) hint = "Crypto trades 24/7. Minimum size depends on the coin.";
  $("t-hint").textContent = hint;
  $("t-review-btn").textContent = ticket.side === "buy" ? "Review buy" : "Review sell";
  updateMaxHint();
}

function showTicketError(msg) { const e = $("t-error"); e.textContent = msg || ""; e.hidden = !msg; }

function resetReview() {
  ticket.pending = null;
  $("t-review").hidden = true;
  if ($("t-success")) $("t-success").hidden = true;
  $("t-submit").hidden = true;
  $("t-back").hidden = true;
  $("t-review-btn").hidden = false;
  document.querySelectorAll("#ticket-form input, #ticket-form select, #ticket-form [data-asset], #ticket-form [data-side]").forEach((el) => (el.disabled = false));
}

function reviewTicket() {
  showTicketError("");
  const r = readTicket();
  if (r.error) return showTicketError(r.error);
  ticket.pending = r.order;
  const box = $("t-review");
  box.replaceChildren();
  const head = document.createElement("div");
  head.innerHTML = `<b></b>`;
  head.querySelector("b").textContent = describe(r.order);
  const meta = document.createElement("div");
  meta.className = "muted small";
  meta.textContent = `${r.order.assetClass === "crypto" ? "Crypto" : "Stock"} · Robinhood MCP account${r.order.note ? " · Note: " + r.order.note : ""}`;
  const warn = document.createElement("div");
  warn.className = "warn";
  warn.textContent = "This sends a request to the Grok Bot chat. Nothing is placed in Robinhood until you approve it there.";
  box.append(head, meta, warn);
  box.hidden = false;
  $("t-review-btn").hidden = true;
  $("t-back").hidden = false;
  $("t-submit").hidden = false;
  document.querySelectorAll("#ticket-form input, #ticket-form select, #ticket-form [data-asset], #ticket-form [data-side]").forEach((el) => (el.disabled = true));
}

async function authHeaders() {
  return mfaHeaders(currentUser.uid, await currentUser.getIdToken());
}

async function submitTicket() {
  if (!ticket.pending || !currentUser) return;
  const btn = $("t-submit");
  btn.disabled = true; btn.textContent = "Sending…";
  try {
    const headers = { ...(await authHeaders()), "Content-Type": "application/json" };
    const r = await fetch(API + "/orders", { method: "POST", headers, body: JSON.stringify(ticket.pending) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      resetReview();
      if (d.error === "exceeds_buying_power") {
        const max = Number(d.max);
        return showTicketError(Number.isFinite(max) ? exceedsBuyText(max, ticket.pending && ticket.pending.assetClass) : "That's more than you can buy with your current buying power.");
      }
      return showTicketError(ERR_TEXT[d.error] || "Couldn't send the order (" + (d.error || r.status) + ").");
    }
    toast("Order sent. Approve it in the Grok Bot chat.");
    addMsg(`Order request: ${describe(d.order)}. Waiting for your approval in the Grok Bot chat.`, "ai", "order queued");
    resetReview();
    $("t-amount").value = ""; $("t-limit").value = ""; $("t-note").value = "";
    const ok = $("t-success");
    if (ok) {
      ok.textContent = "Request sent: " + describe(d.order) + ". Approve it in the Grok Bot chat. It also appears in your Orders list.";
      ok.hidden = false;
    }
    loadOrders();
    /* Drawer stays open on desktop so the confirmation remains visible. */
  } catch {
    resetReview();
    showTicketError("Network error. The order was not sent.");
  } finally {
    btn.disabled = false; btn.textContent = "Send for approval";
  }
}

function isWide() { return window.matchMedia("(min-width: 1024px)").matches; }

let tradeLastFocus = null;
function openTradeDrawer() {
  if (!isWide()) return;
  const d = $("trade-drawer");
  if (!d) return;
  if ($("ai-drawer") && $("ai-drawer").classList.contains("open")) closeAiDrawer();
  if (!d.classList.contains("open")) tradeLastFocus = document.activeElement;
  d.classList.add("open");
  $("trade-tab").setAttribute("aria-expanded", "true");
  const back = $("trade-backdrop");
  if (back) back.hidden = false;
  document.body.classList.add("trade-open");
  const el = $("ticket");
  el.classList.remove("flash");
  void el.offsetWidth;
  el.classList.add("flash");
  clearTimeout(openTradeDrawer._flash);
  openTradeDrawer._flash = setTimeout(() => el.classList.remove("flash"), 1400);
}
function closeTradeDrawer() {
  const d = $("trade-drawer");
  if (!d) return;
  d.classList.remove("open");
  $("trade-tab").setAttribute("aria-expanded", "false");
  const back = $("trade-backdrop");
  if (back) back.hidden = true;
  document.body.classList.remove("trade-open");
  if (tradeLastFocus && typeof tradeLastFocus.focus === "function") {
    try { tradeLastFocus.focus({ preventScroll: true }); } catch (_) { /* ignore */ }
  }
}

function prefillTicket(side, sym, asset) {
  ticket.asset = asset === "crypto" ? "crypto" : "stock"; ticket.side = side === "sell" ? "sell" : "buy";
  resetReview(); showTicketError("");
  $("t-symbol").value = sym;
  syncTicketUi();
  const el = $("ticket");
  if (isWide()) {
    openTradeDrawer();
  } else {
    el.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  setTimeout(() => $("t-amount").focus({ preventScroll: isWide() }), 300);
}

function syncTopbarOffset() {
  const bar = document.querySelector(".topbar");
  if (!bar) return;
  const h = Math.ceil(bar.getBoundingClientRect().height) + 12;
  document.documentElement.style.setProperty("--topbar-offset", h + "px");
}

function orderLi(o) {
  const li = document.createElement("li");
  const main = document.createElement("div");
  main.className = "o-main";
  const b = document.createElement("b");
  b.textContent = describe(o);
  main.append(b);
  const tag = document.createElement("span");
  tag.className = "tag"; tag.textContent = o.assetClass === "crypto" ? "Crypto" : "Stock";
  main.append(tag);
  if (o.source === "bot") { const t2 = document.createElement("span"); t2.className = "tag"; t2.textContent = "Suggested by Grok Bot"; main.append(t2); }
  if (o.source === "gemini") { const t2 = document.createElement("span"); t2.className = "tag"; t2.textContent = "Suggested by Gemini"; main.append(t2); }
  const right = document.createElement("div");
  right.className = "o-right";
  const [label, cls] = o.source === "gemini" && o.status === "awaiting_approval" ? ["Waiting for your approval in chat", "wait"] : (STATUS_LABEL[o.status] || [o.status, "off"]);
  const st = document.createElement("span");
  st.className = "ost " + cls; st.textContent = label;
  right.append(st);
  if (o.status === "awaiting_approval") {
    const c = document.createElement("button");
    c.type = "button"; c.className = "o-cancel"; c.dataset.cancel = o.id; c.textContent = "Cancel";
    right.append(c);
  }
  const meta = document.createElement("div");
  meta.className = "o-meta";
  const bits = [formatEt(o.createdAt).replace(/^Updated /, "")];
  if (o.timeInForce === "gtc") bits.push("Good till canceled");
  if (o.filledQty != null) bits.push(`Filled ${o.filledQty}${o.avgPrice != null ? " @ " + money(Number(o.avgPrice)) : ""}`);
  if (o.message) bits.push(o.message);
  if (o.note) bits.push((o.source === "gemini" ? "" : "Note: ") + o.note);
  meta.textContent = bits.filter(Boolean).join(" · ");
  li.append(main, right, meta);
  return li;
}

function renderOrders(list) {
  ordersCache = list;
  const ul = $("orders-list");
  ul.replaceChildren();
  renderAiOrders();
  if (!list.length) { $("orders-status").textContent = "No orders yet. Use the Trade ticket to request one."; return; }
  $("orders-status").textContent = "";
  list.slice(0, 30).forEach((o) => ul.append(orderLi(o)));
}

let ordersCache = [];
let ordersBusy = false;
async function loadOrders() {
  if (!currentUser || ordersBusy) return;
  ordersBusy = true;
  try {
    const r = await fetch(API + "/orders", { headers: await authHeaders() });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { $("orders-status").textContent = d.error === "mfa_required" ? ERR_TEXT.mfa_required : "Couldn't load orders."; return; }
    const list = Array.isArray(d.orders) ? d.orders : [];
    const prev = loadOrders.last || {};
    const changed = list.some((o) => prev[o.id] && prev[o.id] !== o.status && ["placed", "filled", "partially_filled"].includes(o.status));
    loadOrders.last = Object.fromEntries(list.map((o) => [o.id, o.status]));
    renderOrders(list);
    if (changed) loadBalance();
  } catch {
    $("orders-status").textContent = "Couldn't load orders (network).";
  } finally { ordersBusy = false; }
}

async function cancelOrder(id, btn) {
  if (!confirm("Cancel this order request?")) return;
  btn.disabled = true;
  try {
    const r = await fetch(API + "/orders/" + encodeURIComponent(id) + "/cancel", { method: "POST", headers: { ...(await authHeaders()), "Content-Type": "application/json" }, body: "{}" });
    const d = await r.json().catch(() => ({}));
    toast(r.ok ? "Order canceled." : d.error === "not_cancelable" ? "Too late to cancel here: it's already " + (STATUS_LABEL[d.status] || [d.status])[0] + "." : "Couldn't cancel the order.");
  } catch { toast("Network error."); }
  loadOrders();
}

function initTrading() {
  const form = $("ticket-form");
  form.addEventListener("click", (e) => {
    const a = e.target.closest("[data-asset]"), s = e.target.closest("[data-side]");
    if (a && !a.disabled) { ticket.asset = a.dataset.asset; if (ticket.asset === "stock" && $("t-amount-type").value === "dollars" && $("t-order-type").value === "limit") $("t-order-type").value = "market"; syncTicketUi(); }
    if (s && !s.disabled) { ticket.side = s.dataset.side; syncTicketUi(); }
  });
  $("t-amount-type").addEventListener("change", () => {
    if (ticket.asset === "stock" && $("t-amount-type").value === "dollars") $("t-order-type").value = "market";
    syncTicketUi();
  });
  $("t-order-type").addEventListener("change", () => {
    if (ticket.asset === "stock" && $("t-order-type").value === "limit") $("t-amount-type").value = "shares";
    syncTicketUi();
  });
  form.addEventListener("submit", (e) => { e.preventDefault(); reviewTicket(); });
  $("t-back").addEventListener("click", resetReview);
  $("t-submit").addEventListener("click", submitTicket);
  $("orders-refresh").addEventListener("click", loadOrders);
  $("orders-list").addEventListener("click", (e) => { const b = e.target.closest("button[data-cancel]"); if (b) cancelOrder(b.dataset.cancel, b); });
  $("trade-tab").addEventListener("click", () => openTradeDrawer());
  $("trade-close").addEventListener("click", () => closeTradeDrawer());
  $("trade-backdrop").addEventListener("click", () => closeTradeDrawer());
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && $("trade-drawer") && $("trade-drawer").classList.contains("open")) {
      e.preventDefault();
      closeTradeDrawer();
    }
  });
  window.matchMedia("(min-width: 1024px)").addEventListener("change", (ev) => {
    if (!ev.matches) closeTradeDrawer();
  });
  syncTicketUi();
  loadOrders();
  setInterval(() => { if (!document.hidden) loadOrders(); }, 30000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) loadOrders(); });
}

/* ------------------------------ crypto watchlist (live indicative prices) ------------------------------ */
const CB_API = "https://api.exchange.coinbase.com";
const CG_API = "https://api.coingecko.com/api/v3";
const COINS = [
  { sym: "BTC", name: "Bitcoin", gecko: "bitcoin" },
  { sym: "ETH", name: "Ethereum", gecko: "ethereum" },
  { sym: "SOL", name: "Solana", gecko: "solana" },
  { sym: "ZEC", name: "Zcash", gecko: "zcash" },
  { sym: "XRP", name: "XRP", gecko: "ripple" },
  { sym: "DOGE", name: "Dogecoin", gecko: "dogecoin" },
  { sym: "ADA", name: "Cardano", gecko: "cardano" },
  { sym: "LINK", name: "Chainlink", gecko: "chainlink" },
];

let watchTab = "stock";
let cryptoQuotes = {};
let cryptoInflight = null;
let cryptoTimer = 0;

function moneyCrypto(n) {
  if (!Number.isFinite(n)) return "—";
  const abs = Math.abs(n);
  const max = abs < 0.01 ? 6 : abs < 1 ? 4 : 2;
  return "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: max });
}

async function getJson(url) {
  const r = await fetch(url, { headers: { Accept: "application/json" } });
  if (!r.ok) throw new Error("http " + r.status);
  return r.json();
}

function listedCoins() {
  const recs = cryptoRecs();
  if (recs.length) return recs.map((r) => ({ sym: r.symbol, name: r.name, product: r.coinbaseProduct || r.symbol, gecko: (COINS.find((c) => c.sym === r.symbol) || {}).gecko }));
  return COINS.map((c) => ({ sym: c.sym, name: c.name, product: c.sym, gecko: c.gecko }));
}

async function mapPool(items, n, fn) {
  const ret = [];
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const k = i++;
      ret[k] = await fn(items[k]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return ret;
}

async function loadCryptoQuotes() {
  if (cryptoInflight) return cryptoInflight;
  const run = (async () => {
    const coins = listedCoins();
    const next = {};
    await mapPool(coins, 6, async (c) => {
      try {
        const prod = c.product || c.sym;
        const stats = await getJson(`${CB_API}/products/${encodeURIComponent(prod)}-USD/stats`);
        const last = Number(stats && stats.last);
        const open = Number(stats && stats.open);
        if (!Number.isFinite(last) || last <= 0) throw new Error("bad stats");
        const chg = Number.isFinite(open) && open > 0 ? ((last - open) / open) * 100 : null;
        next[c.sym] = { price: last, chg, spark: null };
      } catch {
        next[c.sym] = { error: true };
      }
    });
    const end = Math.floor(Date.now() / 1000);
    const start = end - 24 * 3600;
    await mapPool(coins, 6, async (c) => {
      if (!next[c.sym] || next[c.sym].error) return;
      try {
        const prod = c.product || c.sym;
        const candles = await getJson(`${CB_API}/products/${encodeURIComponent(prod)}-USD/candles?granularity=3600&start=${start}&end=${end}`);
        if (Array.isArray(candles) && candles.length >= 2) {
          const pts = candles.slice().sort((a, b) => a[0] - b[0]).map((x) => Number(x[4])).filter(Number.isFinite);
          if (pts.length >= 2) next[c.sym].spark = pts;
        }
      } catch { /* price still stands without a spark */ }
    });
    const missing = coins.filter((c) => next[c.sym] && next[c.sym].error && c.gecko);
    if (missing.length) {
      try {
        const ids = missing.map((c) => c.gecko).join(",");
        const data = await getJson(`${CG_API}/simple/price?ids=${encodeURIComponent(ids)}&vs_currencies=usd&include_24hr_change=true`);
        missing.forEach((c) => {
          const d = data && data[c.gecko];
          const price = d && Number(d.usd);
          if (!Number.isFinite(price) || price <= 0) return;
          const chg = Number(d.usd_24h_change);
          next[c.sym] = { price, chg: Number.isFinite(chg) ? chg : null, spark: null };
        });
      } catch { /* leave as unavailable */ }
    }
    cryptoQuotes = next;
    cryptoQuotes.at = Date.now();
    if (watchTab === "crypto") renderCryptoRows($("search").value);
  })();
  cryptoInflight = run.finally(() => { cryptoInflight = null; });
  return cryptoInflight;
}

const cryptoRecs = () => (recsDoc && Array.isArray(recsDoc.recs) ? recsDoc.recs.filter((r) => r.assetClass === "crypto") : []);

function renderCryptoRows(filter = "") {
  const q = (filter == null ? $("search").value : filter).trim().toLowerCase();
  const box = $("rows");
  box.replaceChildren();
  if (recsState === "loading") return unavailableBox(box, "Loading recommendations…");
  const all = cryptoRecs();
  if (recsState === "error" || !all.length) return unavailableBox(box, "Recommendations unavailable. The value engine hasn't published a run yet or it couldn't be loaded.");
  const list = all.filter((r) => !q || r.symbol.toLowerCase().includes(q) || String(r.name || "").toLowerCase().includes(q));
  if (!list.length) return unavailableBox(box, "No coins match your search.");
  const heads = { watchlist: "Your watchlist", "scan bullish": "Found by the scan: Bullish", "scan near bullish": "Found by the scan: near bullish" };
  const sectioned = !q && list.some((r) => r.listReason && r.listReason !== "watchlist");
  let lastReason = null;
  list.forEach((r) => {
    if (sectioned && r.listReason !== lastReason) {
      lastReason = r.listReason;
      if (heads[lastReason]) box.appendChild(el("div", "rows-head", heads[lastReason]));
    }
    const qte = cryptoQuotes[r.symbol];
    const live = qte && !qte.error && Number.isFinite(qte.price);
    const priceN = live ? qte.price : r.price;
    const chg = live && qte.chg != null && Number.isFinite(qte.chg) ? qte.chg : r.change24h;
    const ok = Number.isFinite(priceN);
    const up = ok && chg != null ? chg >= 0 : null;
    const row = el("div", "row rec-row");
    row.dataset.detailRow = r.symbol;
    const main = el("div", "row-main");
    const sym = el("div", "sym has-chart");
    chartLink(sym, r.symbol, "crypto");
    sym.append(el("span", "ico", r.symbol.slice(0, 2)));
    const ident = el("div");
    ident.append(el("b", "ticker", r.symbol), el("small", null, r.name || ""));
    sym.append(ident);
    const price = el("div", "price");
    if (ok) {
      price.append(document.createTextNode(moneyCrypto(priceN)));
      if (chg != null && Number.isFinite(chg)) price.append(el("small", up ? "up" : "down", `${up ? "▲" : "▼"} ${Math.abs(chg).toFixed(1)}%`));
    } else {
      price.append(document.createTextNode("—"), el("small", "unavail", "Price unavailable"));
    }
    const spark = el("div");
    const sparkPts = (live && qte.spark && qte.spark.length >= 2) ? qte.spark : (Array.isArray(r.sparkline) && r.sparkline.length >= 2 ? r.sparkline : null);
    if (sparkPts) spark.innerHTML = sparkSvg(sparkPts, up !== false);
    main.append(sym, price, spark, volBadge(r));
    const actions = el("div", "row-actions");
    const buy = el("button", "buy", "Buy"); buy.type = "button"; buy.dataset.act = "buy"; buy.dataset.sym = r.symbol; buy.dataset.asset = "crypto";
    const sell = el("button", "sell", "Sell"); sell.type = "button"; sell.dataset.act = "sell"; sell.dataset.sym = r.symbol; sell.dataset.asset = "crypto";
    actions.append(buy, sell, recBadge(r, r.symbol));
    row.append(main, actions);
    if (openDetail.has(r.symbol)) { row.classList.add("open"); row.append(recDetail(r)); }
    box.appendChild(row);
  });
}

function renderWatch(filter) {
  const q = filter == null ? $("search").value : filter;
  if (watchTab === "crypto") renderCryptoRows(q);
  else renderRows(q);
}

function setWatchTab(tab) {
  watchTab = tab === "crypto" ? "crypto" : "stock";
  document.querySelectorAll("#watch-tabs [data-watch]").forEach((b) => {
    const on = b.dataset.watch === watchTab;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
  });
  $("watch-col1").textContent = watchTab === "crypto" ? "Coin" : "Stock";
  syncWatchNote();
  $("search").placeholder = watchTab === "crypto" ? "Search coins…" : "Search to find stocks…";
  $("search").setAttribute("aria-label", watchTab === "crypto" ? "Search coins" : "Search stocks");
  renderWatch();
  if (watchTab === "crypto") loadCryptoQuotes();
}

function syncWatchNote() {
  const when = recsState === "ok" && recsDoc.generatedAt ? etShort(recsDoc.generatedAt) : "";
  $("watch-note").textContent = watchTab === "crypto"
    ? "Live indicative USD prices from Coinbase (CoinGecko fallback for a few names), not Robinhood's order price. Setups are speculative momentum reads" +
      (recsDoc && recsDoc.scan && recsDoc.scan.crypto && Number.isFinite(recsDoc.scan.crypto.universe) ? ` · scanned ${recsDoc.scan.crypto.universe.toLocaleString("en-US")} Robinhood US coins` : "") +
      (when ? ` · engine run ${when}.` : ".")
    : recsState === "ok"
      ? `Value-engine calls from SEC filings and daily closes · run ${when}` + (recsDoc.scan && Number.isFinite(recsDoc.scan.universe) ? ` · scanned ${recsDoc.scan.universe.toLocaleString("en-US")} stocks` : "") + `. Prices are the last close, not live. Tap a call for the reasoning.`
      : recsState === "loading" ? "Loading value-engine calls…" : "Recommendations unavailable.";
}

function initWatchlist() {
  $("watch-tabs").addEventListener("click", (e) => {
    const b = e.target.closest("[data-watch]");
    if (b) setWatchTab(b.dataset.watch);
  });
  const tick = () => {
    if (document.hidden) return;
    if (watchTab === "crypto" || cryptoQuotes.at) loadCryptoQuotes();
  };
  cryptoTimer = setInterval(tick, 60000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && watchTab === "crypto") loadCryptoQuotes();
  });
}

/* ------------------------------ price chart modal (CoinMarketCap-style) ------------------------------ */
// Tap a holding, or a coin/stock name in the watchlist -> price history for 1D / 7D / 1M / 1Y / All.
// Series come from the Worker's cached GET /chart (Coinbase / Kraken / CoinGecko for crypto, Yahoo for stocks).
// If the Worker's upstreams are throttled, crypto falls back to Coinbase straight from the browser.
// The change next to the price is ALWAYS the move across the selected range (last point - first point),
// never the position's gain/loss; that lives in the "Your position" block.
const lastHoldings = new Map();
const CM_RANGES = { "1d": "Past 24 hours", "7d": "Past week", "1m": "Past month", "1y": "Past year", all: "All time" };
const CM_CB_PLAN = { "1d": { gran: 300, span: 86400 }, "7d": { gran: 3600, span: 7 * 86400 }, "1m": { gran: 3600, span: 30 * 86400 }, "1y": { gran: 86400, span: 365 * 86400 }, all: { gran: 86400, span: null } };
const cmSeriesCache = new Map();   // key -> { at, data }
const cm = { open: false, sym: null, asset: "crypto", name: "", product: "", range: "7d", data: null, seq: 0, geo: null, hover: null };
const ET_FMT = (opts) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", ...opts });
const cmFmtAxis = {
  "1d": ET_FMT({ hour: "numeric", minute: "2-digit" }), "7d": ET_FMT({ month: "short", day: "numeric" }), "1m": ET_FMT({ month: "short", day: "numeric" }),
  "1y": ET_FMT({ month: "short", year: "2-digit" }), all: ET_FMT({ month: "short", year: "numeric" }),
};
const cmFmtTip = ET_FMT({ month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });

// Official contract addresses shown in the asset detail modal when the coin has one (BTC and other natives have none).
const CONTRACTS = {
  BABYDOGE: [
    { label: "BSC", address: "0xc748673057861a797275cd8a068abb95a902e8de", explorerName: "BscScan", explorerUrl: "https://bscscan.com/token/0xc748673057861a797275cd8a068abb95a902e8de" },
    { label: "Ethereum", address: "0xac57de9c1a09fec648e93eb98875b212db0d460b", explorerName: "Etherscan", explorerUrl: "https://etherscan.io/token/0xac57de9c1a09fec648e93eb98875b212db0d460b" },
    { label: "Base", address: "0x58ecef26335af7b04a998105a6603b0dc475af33", explorerName: "BaseScan", explorerUrl: "https://basescan.org/token/0x58ecef26335af7b04a998105a6603b0dc475af33" },
    { label: "Solana", address: "7dUKUopcNWW6CcU4eRxCHh1uiMh32zDrmGf6ufqhxann", explorerName: "Solscan", explorerUrl: "https://solscan.io/token/7dUKUopcNWW6CcU4eRxCHh1uiMh32zDrmGf6ufqhxann" },
    { label: "TON", address: "EQCWDj49HFInSwSk49eAo476E1YBywLoFuSZ6OO3x7jmP2jn", explorerName: "Tonviewer", explorerUrl: "https://tonviewer.com/EQCWDj49HFInSwSk49eAo476E1YBywLoFuSZ6OO3x7jmP2jn" },
  ],
  SHIB: [
    { label: "Ethereum", address: "0x95ad61b0a150d79219dcf64e1e6cc01f0b64c4ce", explorerName: "Etherscan", explorerUrl: "https://etherscan.io/token/0x95ad61b0a150d79219dcf64e1e6cc01f0b64c4ce" },
  ],
  PEPE: [
    { label: "Ethereum", address: "0x6982508145454ce325ddbe47a25d4ec3d2311933", explorerName: "Etherscan", explorerUrl: "https://etherscan.io/token/0x6982508145454ce325ddbe47a25d4ec3d2311933" },
  ],
  USDAILY: [
    { label: "Solana", address: "CvbjdTr2JncrzyQG9i6wcFmwWRQZmjkZX6Tap6Mpmoon", explorerName: "Solscan", explorerUrl: "https://solscan.io/token/CvbjdTr2JncrzyQG9i6wcFmwWRQZmjkZX6Tap6Mpmoon" },
  ],
};

/** Price with enough decimals for sub-dollar coins (STRK $0.0501, BABYDOGE ~1e-10); deltas keep two significant digits.
 *  compact: scientific notation for tight chart axis labels (the headline keeps the long decimal form). */
function chartMoney(n, delta = false, compact = false) {
  if (!Number.isFinite(n)) return "—";
  const abs = Math.abs(n);
  if (abs > 0 && abs < 0.0001) {
    if (compact) return (n < 0 ? "-$" : "$") + abs.toExponential(3).replace(/e\+?(-?)0*(\d+)/, "e$1$2");
    return (n < 0 ? "-$" : "$") + abs.toLocaleString("en-US", { maximumSignificantDigits: 4, minimumSignificantDigits: 4 }).replace(/^-/, "");
  }
  let max = abs >= 1 ? 2 : abs >= 0.01 ? 4 : 6;
  if (delta && abs > 0 && abs < 1) max = Math.min(8, Math.max(2, 1 - Math.floor(Math.log10(abs)) + 1));
  const min = !delta && abs < 1 ? max : Math.min(2, max);   // sub-dollar prices keep fixed decimals so axis labels line up
  return "$" + n.toLocaleString("en-US", { minimumFractionDigits: min, maximumFractionDigits: max });
}
function rangeChange(points) {
  if (!points || points.length < 2) return null;
  const first = points[0][1], last = points[points.length - 1][1];
  if (!(first > 0) || !Number.isFinite(last)) return null;
  return { first, last, abs: last - first, pct: ((last - first) / first) * 100 };
}

async function cmCoinbaseDirect(product, range) {
  const plan = CM_CB_PLAN[range];
  const now = Math.floor(Date.now() / 1000);
  const chunk = 300 * plan.gran;
  const pts = [];
  const grab = async (a, b) => {
    const rows = await getJson(`${CB_API}/products/${encodeURIComponent(product)}-USD/candles?granularity=${plan.gran}&start=${new Date(a * 1000).toISOString()}&end=${new Date(b * 1000).toISOString()}`);
    if (!Array.isArray(rows)) throw new Error("bad candles");
    rows.forEach((c) => pts.push([Number(c[0]), Number(c[4])]));
    return rows.length;
  };
  if (plan.span) { for (let s = now - plan.span; s < now; s += chunk) await grab(s, Math.min(s + chunk, now)); }
  else { let end = now; for (let i = 0; i < 8; i++) { if (!(await grab(end - chunk, end))) break; end -= chunk; } }
  const seen = new Set();
  const out = pts.filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]) && p[1] > 0 && !seen.has(p[0]) && seen.add(p[0])).sort((a, b) => a[0] - b[0]);
  if (out.length < 2) throw new Error("no candles");
  return { source: "coinbase", points: out };
}

const CM_GECKO = { BTC: "bitcoin", ETH: "ethereum", SOL: "solana", ZEC: "zcash", XRP: "ripple", DOGE: "dogecoin", ADA: "cardano", LINK: "chainlink", STRK: "starknet", BABYDOGE: "baby-doge-coin", SHIB: "shiba-inu", PEPE: "pepe", BNB: "binancecoin" };
const CM_CG_DAYS = { "1d": "1", "7d": "7", "1m": "30", "1y": "365", all: "365" };
const CM_DEX = {
  BABYDOGE: { network: "bsc", address: "0xc748673057861a797275cd8a068abb95a902e8de", pool: "0xc736ca3d9b1e90af4230bd8f9626528b3d4e0ee0" },
  SHIB: { network: "eth", address: "0x95ad61b0a150d79219dcf64e1e6cc01f0b64c4ce" },
  PEPE: { network: "eth", address: "0x6982508145454ce325ddbe47a25d4ec3d2311933" },
  USDAILY: { network: "solana", address: "CvbjdTr2JncrzyQG9i6wcFmwWRQZmjkZX6Tap6Mpmoon", pool: "en1WUCiM7UMmvuqEKdBybUGyNHAt4u8DkSuJ3RYK3zC" },
};
const CM_GT_PLAN = { "1d": { tf: "minute", agg: 15, span: 86400 }, "7d": { tf: "hour", agg: 1, span: 7 * 86400 }, "1m": { tf: "hour", agg: 4, span: 30 * 86400 }, "1y": { tf: "day", agg: 1, span: 365 * 86400 }, all: { tf: "day", agg: 1, span: null } };

function cmCleanPts(pts) {
  const out = []; let lastT = -1;
  for (const p of pts) {
    const tm = Math.round(Number(p[0])), v = Number(p[1]);
    if (!Number.isFinite(tm) || !Number.isFinite(v) || v <= 0 || tm <= lastT) continue;
    out.push([tm, v]); lastT = tm;
  }
  return out;
}

async function cmGeckoDirect(sym, range) {
  const id = CM_GECKO[sym];
  if (!id) throw new Error("no gecko id");
  const d = await getJson(`${CG_API}/coins/${encodeURIComponent(id)}/market_chart?vs_currency=usd&days=${CM_CG_DAYS[range] || "7"}`);
  const pts = cmCleanPts(((d && d.prices) || []).map((p) => [Number(p[0]) / 1000, Number(p[1])]));
  if (pts.length < 2) throw new Error("no gecko candles");
  return { source: "coingecko", points: pts };
}

async function cmGtDirect(sym, range) {
  const tok = CM_DEX[sym];
  if (!tok) throw new Error("no dex token");
  let pool = tok.pool;
  if (!pool) {
    const d = await getJson(`https://api.geckoterminal.com/api/v2/networks/${tok.network}/tokens/${tok.address}/pools?page=1`);
    pool = d && d.data && d.data[0] && d.data[0].attributes && d.data[0].attributes.address;
    if (!pool) throw new Error("no gt pool");
  }
  const plan = CM_GT_PLAN[range];
  const nowSec = Math.floor(Date.now() / 1000);
  const all = [];
  let before = nowSec + 60;
  const maxPages = plan.span ? 4 : 8;
  for (let i = 0; i < maxPages; i++) {
    const qs = new URLSearchParams({ aggregate: String(plan.agg), limit: "1000", currency: "usd", before_timestamp: String(before) });
    let d;
    try {
      d = await getJson(`https://api.geckoterminal.com/api/v2/networks/${tok.network}/pools/${pool}/ohlcv/${plan.tf}?${qs}`);
    } catch (e) {
      if (all.length) break;
      throw e;
    }
    const rows = (d && d.data && d.data.attributes && d.data.attributes.ohlcv_list) || [];
    if (!rows.length) break;
    for (const c of rows) all.push([Number(c[0]), Number(c[4])]);
    const oldest = Number(rows[rows.length - 1][0]);
    if (!Number.isFinite(oldest) || oldest >= before) break;
    if (plan.span && oldest <= nowSec - plan.span) break;
    before = oldest;
    if (i + 1 < maxPages) await new Promise((ok) => setTimeout(ok, 120));
  }
  let pts = cmCleanPts(all.sort((a, b) => a[0] - b[0]));
  if (plan.span) {
    const cut = nowSec - plan.span - 3600;
    const inRange = pts.filter((p) => p[0] >= cut);
    if (inRange.length) pts = inRange;
    else if (pts.length) {
      const px = pts[pts.length - 1][1];
      pts = [[nowSec - plan.span, px], [nowSec, px]];
    }
  }
  if (pts.length === 1) {
    const t0 = pts[0][0], px = pts[0][1];
    pts = t0 < nowSec ? [[t0, px], [nowSec, px]] : [[t0 - 3600, px], [t0, px]];
  }
  if (pts.length < 2) throw new Error("no gt candles");
  return { source: "geckoterminal", points: pts };
}

/** -> { points, source } or throws Error with .code "unsupported" | "unavailable" */
async function cmLoadSeries(sym, asset, range, product) {
  const key = `${asset}:${sym}:${range}`;
  const hit = cmSeriesCache.get(key);
  if (hit && Date.now() - hit.at < 60000) return hit.data;
  let data = null, unsupported = false;
  try {
    const qs = new URLSearchParams({ symbol: sym, range, asset });
    if (asset === "crypto" && product && product !== sym) qs.set("product", product);
    const r = await fetch(`${API}/chart?${qs}`, { headers: await authHeaders() });
    if (r.ok) { const d = await r.json(); if (Array.isArray(d.points) && d.points.length >= 2) data = { points: d.points, source: d.source }; }
    else if (r.status === 404) unsupported = true;
  } catch { /* try the browser fallback below */ }
  if (!data && asset === "crypto") {
    try { data = await cmGtDirect(sym, range); unsupported = false; } catch { /* next */ }
    if (!data) { try { data = await cmGeckoDirect(sym, range); unsupported = false; } catch { /* next */ } }
    if (!data) { try { data = await cmCoinbaseDirect(product || sym, range); unsupported = false; } catch { /* keep the Worker's verdict */ } }
  }
  if (!data) { const e = new Error(unsupported ? "unsupported" : "unavailable"); e.code = unsupported ? "unsupported" : "unavailable"; throw e; }
  cmSeriesCache.set(key, { at: Date.now(), data });
  return data;
}

function cmSetMsg(text) { const m = $("cm-msg"); m.textContent = text || ""; m.hidden = !text; }

function cmRenderHead() {
  const d = cm.data;
  const fmt = cm.asset === "stock" ? money : chartMoney;
  const ch = d ? rangeChange(d.points) : null;
  const priceEl = $("cm-price"), chEl = $("cm-change");
  if (!d || !ch) { priceEl.textContent = "—"; chEl.textContent = ""; chEl.className = ""; return; }
  priceEl.textContent = fmt(ch.last);
  const up = ch.abs >= 0;
  const sign = up ? "+" : "−";
  chEl.className = up ? "up" : "down";
  const dfmt = cm.asset === "stock" ? (n) => money(Math.abs(n)) : (n) => chartMoney(Math.abs(n), true);
  chEl.textContent = `${up ? "▲" : "▼"} ${sign}${dfmt(ch.abs)} (${sign}${formatPct(ch.pct)}%)`;
  chEl.append(el("small", null, CM_RANGES[cm.range]));
}

function cmRenderPosition() {
  const h = lastHoldings.get(cm.sym);
  const box = $("cm-pos");
  if (!h) { box.hidden = true; $("cm-sell").hidden = true; return; }
  const list = $("cm-pos-list"); list.replaceChildren();
  const crypto = String(h.assetClass || "").toLowerCase() === "crypto" || cm.asset === "crypto";
  const cost = holdingCostBasis(h);
  const g = formatHoldingGain(h);
  const row = (k, v, cls) => { const d = el("div"); d.append(el("dt", null, k), el("dd", cls || null, v)); list.append(d); };
  row(crypto ? "Coins" : "Shares", qtyLabel(h.qty));
  row("Value", money(Number(h.value) || 0));
  row("Cost basis", cost != null && Number.isFinite(cost) ? money(cost) : "—", cost == null ? "na" : null);
  row("Gain / loss", g.text.trim(), g.cls);
  box.hidden = false;
  $("cm-sell").hidden = false;
}

function cmDraw() {
  const box = $("cm-chart");
  box.querySelector("svg")?.remove();
  $("cm-tip").hidden = true;
  cm.geo = null;
  const d = cm.data;
  if (!d) return;
  const pts = d.points;
  const W = Math.max(260, box.clientWidth), H = Math.max(160, box.clientHeight);
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  const x0 = xs[0], x1 = xs[xs.length - 1];
  let lo = Math.min(...ys), hi = Math.max(...ys);
  if (hi === lo) { hi += Math.abs(hi) * 0.01 || 1; lo -= Math.abs(lo) * 0.01 || 1; }
  const pad = (hi - lo) * 0.08; lo -= pad; hi += pad;
  const fmt = cm.asset === "stock" ? money : chartMoney;
  const axisFmt = cm.asset === "stock" ? money : (n) => chartMoney(n, false, true);
  const padL = 6, padT = 10, padB = 22;
  const padR = Math.max(58, Math.min(96, 10 + Math.max(axisFmt(hi).length, axisFmt(lo).length) * 6.6));
  const sx = (t) => padL + ((t - x0) / (x1 - x0 || 1)) * (W - padL - padR);
  const sy = (v) => padT + (1 - (v - lo) / (hi - lo)) * (H - padT - padB);
  const ch = rangeChange(pts);
  const color = ch && ch.abs < 0 ? "#ff5d6c" : "#22e3a0";
  const line = pts.map((p, i) => `${i ? "L" : "M"}${sx(p[0]).toFixed(1)},${sy(p[1]).toFixed(1)}`).join("");
  const area = `${line}L${sx(x1).toFixed(1)},${H - padB}L${sx(x0).toFixed(1)},${H - padB}Z`;
  let g = "";
  for (let i = 0; i < 4; i++) {
    const v = hi - ((hi - lo) * (i + 0.5)) / 4 ;
    const y = sy(v);
    g += `<line class="cm-grid" x1="${padL}" x2="${W - padR}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}"/><text class="cm-axis" x="${W - padR + 6}" y="${(y + 3.5).toFixed(1)}">${axisFmt(v)}</text>`;
  }
  const af = cmFmtAxis[cm.range];
  for (let i = 0; i < 4; i++) {
    const t = x0 + ((x1 - x0) * (i + 0.5)) / 4;
    g += `<text class="cm-axis" text-anchor="middle" x="${sx(t).toFixed(1)}" y="${H - 5}">${af.format(new Date(t * 1000))}</text>`;
  }
  const gid = "cmg" + (++cm.seq);
  const svg = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${cm.sym} price, ${CM_RANGES[cm.range]}">
    <defs><linearGradient id="${gid}" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="${color}" stop-opacity=".32"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient></defs>
    ${g}<path d="${area}" fill="url(#${gid})"/><path d="${line}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
    <g id="cm-cross" hidden><line id="cm-vx" y1="${padT}" y2="${H - padB}" stroke="#8a9bb5" stroke-width="1" stroke-dasharray="3 3"/><circle id="cm-dot" r="4.5" fill="${color}" stroke="#0e1a2f" stroke-width="2"/></g>
  </svg>`;
  box.insertAdjacentHTML("afterbegin", svg);
  cm.geo = { pts, W, H, padL, padR, padT, padB, sx, sy, fmt, x0, x1 };
}

function cmHover(clientX) {
  const geo = cm.geo; if (!geo) return;
  const box = $("cm-chart"), svg = box.querySelector("svg"); if (!svg) return;
  const rect = svg.getBoundingClientRect();
  const x = ((clientX - rect.left) / rect.width) * geo.W;
  const t = geo.x0 + ((x - geo.padL) / (geo.W - geo.padL - geo.padR)) * (geo.x1 - geo.x0);
  let lo = 0, hi = geo.pts.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (geo.pts[mid][0] < t) lo = mid; else hi = mid; }
  const i = Math.abs(geo.pts[lo][0] - t) <= Math.abs(geo.pts[hi][0] - t) ? lo : hi;
  const p = geo.pts[i];
  const px = geo.sx(p[0]), py = geo.sy(p[1]);
  const cross = svg.querySelector("#cm-cross");
  cross.removeAttribute("hidden");
  const vx = svg.querySelector("#cm-vx"); vx.setAttribute("x1", px); vx.setAttribute("x2", px);
  const dot = svg.querySelector("#cm-dot"); dot.setAttribute("cx", px); dot.setAttribute("cy", py);
  const tip = $("cm-tip");
  tip.replaceChildren(el("b", null, geo.fmt(p[1])), el("span", null, cmFmtTip.format(new Date(p[0] * 1000)) + " ET"));
  tip.hidden = false;
  const scale = rect.width / geo.W;
  const tw = tip.offsetWidth;
  const left = Math.min(Math.max(px * scale - tw / 2, 0), rect.width - tw);
  tip.style.left = left + "px";
  tip.dataset.price = String(p[1]); tip.dataset.t = String(p[0]);
}
function cmHoverEnd() {
  const svg = $("cm-chart").querySelector("svg");
  if (svg) svg.querySelector("#cm-cross")?.setAttribute("hidden", "");
  $("cm-tip").hidden = true;
}

async function cmLoad() {
  const mine = ++cm.seq, sym = cm.sym, asset = cm.asset, range = cm.range;
  document.querySelectorAll("#cm-ranges button").forEach((b) => { const on = b.dataset.r === range; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); });
  cm.data = null; cmDraw(); cmRenderHead(); $("cm-src").textContent = "";
  cmSetMsg("Loading chart…");
  try {
    const data = await cmLoadSeries(sym, asset, range, cm.product);
    if (mine !== cm.seq || !cm.open) return;
    cm.data = data;
    cmSetMsg("");
    cmRenderHead(); cmDraw();
    const src = { coinbase: "Coinbase", kraken: "Kraken", coingecko: "CoinGecko", geckoterminal: "GeckoTerminal", dexscreener: "DexScreener", yahoo: "Yahoo Finance" }[data.source] || "";
    const last = data.points[data.points.length - 1][0];
    $("cm-src").textContent = `${src ? "Data: " + src + " · " : ""}updated ${cmFmtTip.format(new Date(last * 1000))} ET · indicative, not Robinhood's order price.`;
  } catch (e) {
    if (mine !== cm.seq || !cm.open) return;
    cmSetMsg(e.code === "unsupported" ? `No price history is available for ${sym}.` : "Price history is temporarily unavailable. Try again in a moment.");
  }
}

function cmRenderContracts() {
  const box = $("cm-contracts"), list = $("cm-ca-list");
  if (!box || !list) return;
  const rows = CONTRACTS[cm.sym] || [];
  list.replaceChildren();
  if (!rows.length) { box.hidden = true; return; }
  for (const r of rows) list.append(contractRow(r.label, r.address, r.explorerName, r.explorerUrl));
  box.hidden = false;
}

function openChart(sym, asset, opts = {}) {
  sym = String(sym || "").toUpperCase();
  if (!sym) return;
  const rec = recFor(sym);
  const h = lastHoldings.get(sym);
  asset = asset === "stock" ? "stock" : "crypto";
  Object.assign(cm, { open: true, sym, asset, name: opts.name || (rec && rec.name) || (COINS.find((c) => c.sym === sym) || {}).name || "", product: (rec && rec.coinbaseProduct) || sym, range: cm.range || "7d" });
  if (!CM_RANGES[cm.range]) cm.range = "7d";
  $("cm-ico").textContent = sym.slice(0, 2);
  $("cm-title").textContent = cm.name ? `${cm.name} (${sym})` : sym;
  $("cm-sub").textContent = asset === "crypto" ? "Crypto · USD" : "Stock · USD";
  $("cm-buy").dataset.sym = sym; $("cm-buy").dataset.asset = asset;
  $("cm-sell").dataset.sym = sym; $("cm-sell").dataset.asset = asset;
  const fromWallet = !!(opts.wallet && WALLET_TRADABLE.includes(sym));
  $("cm-buy").dataset.wallet = fromWallet ? "1" : ""; $("cm-sell").dataset.wallet = fromWallet ? "1" : "";
  cmRenderPosition();
  cmRenderContracts();
  if (opts.wallet) { $("cm-pos").hidden = true; $("cm-sell").hidden = !fromWallet; $("cm-buy").hidden = !fromWallet; } else $("cm-buy").hidden = false;
  $("cm").hidden = false;
  document.body.classList.add("cm-lock");
  cm.opener = document.activeElement;
  $("cm-close").focus({ preventScroll: true });
  cmLoad();
  loadTxHistory("cm", sym);
}
function closeChart() {
  if (!cm.open) return;
  cm.open = false; cm.seq++;
  $("cm").hidden = true;
  document.body.classList.remove("cm-lock");
  if (cm.opener && cm.opener.focus) { try { cm.opener.focus({ preventScroll: true }); } catch { /* element gone */ } }
}

function initChartModal() {
  const m = $("cm");
  if (!m) return;
  $("cm-close").addEventListener("click", closeChart);
  m.addEventListener("click", (e) => { if (e.target === m) closeChart(); });
  const caList = $("cm-ca-list");
  if (caList) caList.addEventListener("click", async (e) => {
    const b = e.target.closest("button[data-copy]");
    if (!b) return;
    const ok = await copyText(b.dataset.copy);
    b.textContent = ok ? "Copied" : "Copy failed";
    setTimeout(() => { b.textContent = "Copy"; }, 1500);
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && cm.open) closeChart(); });
  $("cm-ranges").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-r]");
    if (!b || b.dataset.r === cm.range) return;
    cm.range = b.dataset.r;
    cmLoad();
  });
  const box = $("cm-chart");
  box.addEventListener("pointermove", (e) => cmHover(e.clientX));
  box.addEventListener("pointerdown", (e) => cmHover(e.clientX));
  box.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") cmHoverEnd(); });
  let rz = 0;
  window.addEventListener("resize", () => { if (!cm.open) return; clearTimeout(rz); rz = setTimeout(cmDraw, 120); });
  for (const id of ["cm-buy", "cm-sell"]) {
    $(id).addEventListener("click", (e) => {
      const b = e.currentTarget, side = id === "cm-sell" ? "sell" : "buy";
      closeChart();
      if (b.dataset.wallet === "1") return openWalletDetail(b.dataset.sym);   // hot-wallet coin: wallet sheet
      prefillTicket(side, b.dataset.sym, b.dataset.asset);   // only fills the ticket; nothing is sent
    });
  }
}
