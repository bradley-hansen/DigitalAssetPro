// AI Invest dashboard. Protected: signed-out visitors are sent to signin.html.
// Watchlist calls come from the value engine (GET /recs): SEC EDGAR fundamentals + daily prices, run on the box.
// The Balance Growth chart plots real synced Robinhood MCP balance history. Crypto watchlist prices are live
// indicative USD quotes (Coinbase, CoinGecko fallback) — not Robinhood prices.
// Balance comes from the Robinhood MCP snapshot; the Trade ticket only queues orders that wait for approval in the Grok Bot chat.
import { watchUser, signOutUser } from "./auth.js?v=55";
import { requireSecondFactor, mfaHeaders, bounceAllowed, mfaApi, passkeySupported, passkeySecondFactor } from "./twofa.js?v=55";
import { initCoinbase } from "./coinbase-pay.js?v=55";
import { loadAvatar } from "./account.js?v=55";
import { missionLastTrade, fillMissionEntry, cleanThinCandles, babyDogeTonLastTrade, fillBabyDogeTonEntry } from "./mission-price.js?v=3";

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
  loadAvatar(user, $("avatar"));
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
// A real but sub-cent holding/transfer reads "<$0.01" instead of a misleading $0.00.
const moneySmall = (n) => (Number(n) > 0 && Number(n) < 0.005 ? "<$0.01" : money(n));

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

function toast(msg, ms) {
  const t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.h);
  toast.h = setTimeout(() => (t.hidden = true), ms || 3200);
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
  if (rec.assetClass === "stock") d.append(extSlot(rec.symbol, false));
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
      if (r.assetClass !== "crypto") price.append(extSlot(r.symbol, true));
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
    return `${rec.symbol}: ${badgeText(rec)}.${val} ${first} Use Buy or Sell to send an order request (it waits for your approval: 2FA code on the website, or yes in chat).`;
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
  if (recsState === "ok") loadExt();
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
  setWalletListChrome(false);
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
  hideBalanceBreakdown();
  $("balance").textContent = money(Number(data.total) || 0);
  $("available").textContent = money(lastBuyingPower || 0);
  $("balance-status").textContent = "Robinhood MCP account";
  $("balance-status").classList.remove("err");
  $("balance-updated").textContent = updatedText != null ? updatedText : (data.asOf ? formatEt(data.asOf) : "");
  updateMaxHint();
  setWalletListChrome(false);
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
      if (hsym && !crypto) right.append(extSlot(hsym, true));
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
const WALLET_ORDER_ROW = ["BNB", "BABYDOGE", "ETH", "SHIB", "PEPE", "SOL", "BTC", "CBBTC", "DOGE", "XRP", "TON", "MISSION", "USDAILY", "USDC"];
// Coinbase Wrapped BTC on Base is a token (not native Bitcoin); the code key is upper-case, the display name is cbBTC.
const SYM_LABEL = { CBBTC: "cbBTC" };
// XRP: three separate versions, labeled exactly like this everywhere (Bradley, 2026-12-09).
const XRP_LABEL = { hot: "XRP Hot Wallet", vault: "XRP Vault", coinbase: "XRP on Coinbase (view-only)" };
const XRP_SEND_OFF = "XRP sends aren't turned on yet";
const XRP_RECV_WARN = "Only send XRP on the XRP Ledger. No memo or destination tag is needed.";
const symDp = (s) => (s === "CBBTC" || s === "DOGE" ? 8 : s === "XRP" || s === "TON" ? 6 : 0);   // coins shown to 8 decimals (cbBTC, DOGE); XRP to 6 (drops)
const symLabel = (s) => SYM_LABEL[s] || s;
const WALLET_CHAIN_KEY = "dap.walletChain";
const WALLET_CHAIN_OPTS = ["all", "evm", "bsc", "eth", "base", "solana", "bitcoin", "doge", "xrpl", "ton"];
let walletChain = "all";     // default: All networks (was All EVM, which is still in the list)
const WALLET_LIST_TAB_KEY = "dap.walletListTab";
const WALLET_STARS_KEY = "dap.walletWatchlist";
let walletListTab = "holdings";
let walletStars = [];
let walletQuotes = {};
let walletQuotesInflight = null;
const WALLET_GECKO = { BNB: "binancecoin", ETH: "ethereum", SOL: "solana", BABYDOGE: "baby-doge-coin", SHIB: "shiba-inu", PEPE: "pepe", BTC: "bitcoin", CBBTC: "coinbase-wrapped-btc", DOGE: "dogecoin", XRP: "ripple", TON: "the-open-network", USDC: "usd-coin" };
const WALLET_SETUP_MSG = "Your hot wallet isn't set up yet. Run the setup script on your PC, add HOT_WALLET_PK in Cloudflare, then send Grok Bot your wallet's public 0x address.";
const NET_EXPLORER_TX = { bsc: "https://bscscan.com/address/", eth: "https://etherscan.io/address/", base: "https://basescan.org/address/" };
const wd = { open: false, sym: null, chain: null, busy: false };

function coinQty(n, native, dp) {
  const x = Number(n);
  if (!Number.isFinite(x)) return "—";
  // Show the exact token amount (e.g. 35,293.992095); only huge meme-coin balances drop the decimals. dp lets an 8-decimal coin (cbBTC) show all 8.
  if (x > 0 && x < 0.000001) return x.toLocaleString("en-US", { maximumSignificantDigits: 4, maximumFractionDigits: 18 });   // dust: never rounds to "0"
  return x.toLocaleString("en-US", { maximumFractionDigits: dp || (native ? 6 : x >= 1e6 ? 0 : 6) });
}
function shortAddr(a) { const s = String(a || ""); return s.length > 14 ? s.slice(0, 6) + "…" + s.slice(-4) : s; }

function setAcctMode(mode, { save = true } = {}) {
  acctMode = mode === "wallet" ? "wallet" : "rh";
  if (save) { try { localStorage.setItem(ACCT_KEY, acctMode); } catch { /* private mode */ } }
  document.querySelectorAll("#acct-tabs button[data-acct]").forEach((b) => {
    const on = b.dataset.acct === acctMode; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on));
  });
  const btn = $("bal-refresh");
  syncCoinCards();
  if (acctMode === "wallet") {
    if (btn) { btn.classList.remove("spin"); btn.disabled = false; btn.removeAttribute("aria-busy"); btn.setAttribute("aria-label", "Refresh wallet"); btn.title = "Refresh wallet"; }
    $("bal-sync").hidden = true;
    if (walletView) renderWalletBalance(walletView); else showWalletLoading();
    loadWallet();
  } else {
    if (btn) { btn.setAttribute("aria-label", "Refresh balance"); btn.title = "Refresh balance"; }
    $("balance-source").textContent = "Robinhood MCP account";
    $("avail-label").textContent = "Buying power";
    renderGasAvail();
    hideBalanceBreakdown();
    const recv = $("wallet-recv"); if (recv) recv.hidden = true;
    if (lastRhArgs) applyBalanceData(...lastRhArgs);
    else loadBalance();
  }
}

function showWalletLoading() {
  $("balance-source").textContent = "Wallet account";
  $("balance").textContent = "—";
  hideBalanceBreakdown();
  $("balance-status").textContent = "Loading wallet…";
  $("balance-status").classList.remove("err");
  $("avail-label").textContent = "Available BNB";
  $("available").textContent = "—";
  renderGasAvail();
  $("holdings").hidden = true; $("holdings").replaceChildren();
  setWalletListChrome(false);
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
  const pn = bySym((prev.natives || []).map((x) => ({ ...x, nkey: x.key || x.symbol })), "nkey"), nn = bySym((next.natives || []).map((x) => ({ ...x, nkey: x.key || x.symbol })), "nkey");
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
  if (acctMode === "wallet") { loadBtc(); loadXrp(); loadXrpHot(); loadXrpUsdc(); loadDoge(); loadTon(); loadCash(); loadRequestSenders(); }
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
    const prevQty = {};
    if (walletView) for (const a of walletAssets(walletView)) prevQty[a.symbol] = a.qty;
    walletView = mergeWalletView(walletView, d);
    if (d.serverNow) serverSkewMs = Date.parse(d.serverNow) - Date.now();
    if (sw.open) swRender();
    if (sn.open) snRender();
    if (tr.open) trRender();
    if (tb.open) tbRender();
    { const bb = $("btc-buy"); if (bb && !bb.hidden) { const rt = thorBuyRoute(); bb.disabled = !rt.ok; bb.title = rt.ok ? "" : rt.reason; } }
    if (acctMode === "wallet") renderWalletBalance(walletView);
    if (wd.open) renderWalletDetail();
    if (cm.open && cm.wallet) cmRenderPosition();
    prefetchWalletCost();
    // A new deposit shows up in the balance first; refetch history for any coin whose qty changed.
    if (walletView) {
      for (const a of walletAssets(walletView)) {
        if (prevQty[a.symbol] === a.qty) continue;
        txCache.delete(a.symbol); costPayloads.delete(a.btcMerge ? "BTC" : a.symbol); costRetry.delete(a.btcMerge ? "BTC" : a.symbol);
        if (wd.open && wd.sym === a.symbol) loadTxHistory("wd", a.symbol);
        if (cm.open && cm.wallet && cm.sym === a.symbol) loadTxHistory("cm", a.symbol);
      }
    }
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


const CHAIN_BADGE = { bsc: "BSC", eth: "Ethereum", base: "Base", solana: "Solana", bitcoin: "BTC", btc: "BTC", doge: "DOGE", xrpl: "XRP", ton: "TON" };   // tiny network tags (network names, never tickers; "BTC" is the BTC coin's native tag by the owner's decision)
const NET_FULL_NAME = { bsc: "BNB Smart Chain (BSC)", eth: "Ethereum", base: "Base", solana: "Solana", bitcoin: "Bitcoin", btc: "Bitcoin", doge: "Dogecoin", xrpl: "XRP Ledger", ton: "TON" };   // long names: Receive picker, tooltips, Send dropdown
function netLabelLong(c, sym) { return (sym === "BTC" && btcNetLabel(c, "long")) || NET_FULL_NAME[c] || (CHAIN_INFO[c] && CHAIN_INFO[c].label) || c; }
function netTagLabel(c, sym) { return (sym === "BTC" && btcNetLabel(c, "tag")) || CHAIN_BADGE[c] || c; }
// BTC-coin network labels (Bradley, final 2026-12-07). ONE place to swap:
//   tag  = tiny network tags: Holdings/Watchlist chips, history row chips
//   long = longer places: Receive picker, Send dropdown, Send/Receive titles, detail-sheet balance split
// The Bitcoin coin has only two networks: native Bitcoin and cbBTC on Base. No Ethereum/Solana/BSC BTC, no Arbitrum.
const BTC_NET_LABEL = {
  bitcoin: { tag: "BTC", long: "BTC" },
  btc: { tag: "BTC", long: "BTC" },
  base: { tag: "Base", long: "Base (cbBTC)" },
};
const BTC_BASE_RECV_WARN = "Send only cbBTC or ETH on the Base network. Don't send real Bitcoin to this 0x address.";
function btcNetLabel(chain, kind) { const e = BTC_NET_LABEL[chain]; return e ? e[kind === "tag" ? "tag" : "long"] : ""; }
const HOME_CHAINS = { BNB: ["bsc"], ETH: ["eth"], SHIB: ["eth"], PEPE: ["eth"], BABYDOGE: ["bsc", "base"], SOL: ["solana"], USDAILY: ["solana"], USDC: ["eth"], BTC: ["bitcoin"], CBBTC: ["base"], DOGE: ["doge"], XRP: ["xrpl"], TON: ["ton"], MISSION: ["ton"] };
// TON network: the TON coin and the $MISSION jetton. Bradley has no TON wallet yet, so both are view-only rows that say "No TON wallet yet" until an address is set in the Worker.
const isTonAsset = (a) => !!a && (a.symbol === "TON" || a.symbol === "MISSION");
const TON_NO_WALLET = "No TON wallet yet";
// BabyDoge on TON (2026-12-10): BABYDOGE's TON network (a jetton) is read from the TON wallet (tonView.babydoge) and joins the coin as one more network.
// View only: no send, sell, swap or buy on TON. hasTonNet = the asset lives on the TON network (TON, $MISSION, or a coin with a supported TON network row).
const hasTonNet = (a) => isTonAsset(a) || !!(a && (a.networks || []).some((n) => n.chain === "ton" && n.supported));
const BABYDOGE_TON_MASTER = "EQCWDj49HFInSwSk49eAo476E1YBywLoFuSZ6OO3x7jmP2jn";

function evmChainsOf(a) {
  if (a.native && a.perChain) return Object.keys(a.perChain);        // ETH on Ethereum and on Base
  if (a.native) return a.chain && a.chain !== "solana" && a.chain !== "bitcoin" && a.chain !== "btc" && a.chain !== "doge" && a.chain !== "xrpl" && a.chain !== "ton" ? [a.chain] : [];
  return (a.networks || []).filter((n) => n.supported && n.chain !== "solana" && n.chain !== "ton").map((n) => n.chain);
}
function assetOnWalletChain(a, chain) {
  if (a.symbol === "BTC" || a.chain === "bitcoin" || a.chain === "btc") return chain === "bitcoin" || chain === "all";
  if (a.symbol === "DOGE" || a.chain === "doge") return chain === "doge" || chain === "all";   // Dogecoin: its own network, never an EVM/Solana/BTC view
  if (isTonAsset(a)) return chain === "ton" || chain === "all";   // TON and $MISSION: their own network, never an EVM/Solana/BTC view
  if (a.symbol === "XRP" || a.chain === "xrpl") return chain === "xrpl" || chain === "all";   // XRP Hot Wallet: its own network (XRP Ledger)
  if (chain === "ton") return hasTonNet(a);   // BabyDoge on TON
  if (chain === "bitcoin" || chain === "doge" || chain === "xrpl") return false;
  if (chain === "all") return true;                              // every spendable chain: EVM, Base, Solana (+ self-custody BTC above)
  if (chain === "solana") {
    if (a.symbol === "SOL" || a.symbol === "USDAILY") return true;
    return (a.networks || []).some((n) => n.chain === "solana");
  }
  if (chain === "evm") return evmChainsOf(a).length > 0;
  if (a.native && a.perChain) return !!a.perChain[chain];
  if (a.native) return a.chain === chain;
  return (a.networks || []).some((n) => n.chain === chain && n.supported);
}
function assetQtyOnChain(a, chain) {
  if (isTonAsset(a)) return chain === "ton" || chain === "all" ? a.qty : null;   // null = no TON wallet yet (never an invented balance)
  if (chain === "evm" || chain === "all") {
    if (chain === "evm" && a.native) return (a.chain !== "solana" && a.chain !== "bitcoin" && a.chain !== "btc" && a.chain !== "doge" && a.chain !== "xrpl") ? a.qty : null;
    if (chain === "all" && a.native) return a.qty;
    const nets = (a.networks || []).filter((n) => n.supported && (chain === "all" || (n.chain !== "solana" && n.chain !== "ton")));
    if (!nets.length) return null;
    if (nets.every((n) => n.qty == null)) return null;
    return nets.reduce((s, n) => s + (Number(n.qty) || 0), 0);
  }
  if (a.native && a.perChain) return a.perChain[chain] ? a.perChain[chain].qty : null;
  if (a.native) return a.chain === chain ? a.qty : null;
  const n = (a.networks || []).find((x) => x.chain === chain);
  return n ? n.qty : null;
}
function assetValueOnChain(a, chain, qty) {
  if (chain === "ton" && !isTonAsset(a)) { const n = (a.networks || []).find((x) => x.chain === "ton" && x.supported); return n && n.value != null ? n.value : null; }   // BabyDoge on TON: its own pool's price, never the BSC price
  if (chain === "all" && !isTonAsset(a) && qty != null) {   // All networks: the TON part at its own value, the rest at the coin's price
    const n = (a.networks || []).find((x) => x.chain === "ton" && x.supported && Number(x.qty) > 0);
    if (n) {
      if (n.value == null) return null;
      const restQ = Math.max(0, Number(qty) - Number(n.qty));
      const restV = a.priceUsd != null && Number(a.priceUsd) > 0 ? restQ * Number(a.priceUsd) : (a.value != null ? Number(a.value) - Number(n.value) : null);
      return restV == null ? null : Math.round((restV + Number(n.value)) * 100) / 100;
    }
  }
  if ((a.symbol === "BTC" || a.chain === "bitcoin" || a.chain === "btc") && a.value != null && Number.isFinite(Number(a.value))) return a.value;
  if (qty != null && a.priceUsd != null && Number.isFinite(Number(a.priceUsd))) {
    const v = Math.round(Number(qty) * Number(a.priceUsd) * 100) / 100;
    if (Number.isFinite(v)) return v;
  }
  if (chain === "evm") return evmChainsOf(a).length ? a.value : null;
  if (chain === "all") return a.value;
  if (a.native && a.perChain) return a.perChain[chain] ? a.perChain[chain].value : null;
  if (a.native && a.chain === chain) return a.value;
  const n = (a.networks || []).find((x) => x.chain === chain);
  return n && n.value != null ? n.value : null;
}
function badgeChainsFor(a) { return badgeInfoFor(a).chains; }
// Rule (Bradley, 2026-12-07): every coin row shows a tag for EVERY network the DAP wallet supports for that coin (verified native form or contract).
// Networks where qty > 0 are bright and solid; networks where he holds 0 are faded (gray, dashed, small "0"). The Receive picker lists the SAME networks in the SAME order
// (recvNetsForAsset = supportedChainsFor), so the two cannot drift apart. TON stays out (unsupported). Balances are read-only; the merged row sums them.
function normChain(c) { return c === "btc" ? "bitcoin" : c; }
function supportedChainsFor(a) {
  const out = [];
  const add = (c) => { c = normChain(c); if (c && !out.includes(c) && (c !== "ton" || hasTonNet(a))) out.push(c); };
  if (a.btcMerge) { add("bitcoin"); add("base"); }
  else if (a.native && a.perChain) { for (const c of Object.keys(a.perChain)) add(c); }
  else if (a.native) { add(a.chain); }
  else { for (const n of a.networks || []) if (n.supported !== false) add(n.chain); }
  if (!out.length) for (const c of HOME_CHAINS[a.symbol] || []) add(c);
  const v = walletView;
  return out.filter((c) => !(c === "solana" && v && !v.solAddress));   // Receive needs a Solana address; no address, no Solana tag/option
}
function heldChainsFor(a) {
  const held = [];
  const has = (q) => q != null && Number(q) > 0;
  const add = (c) => { c = normChain(c); if (c && !held.includes(c)) held.push(c); };
  if (a.btcMerge) {
    if (has(a.btcMerge.btc.qty)) add("bitcoin");
    if (has(a.btcMerge.cb.qty)) add("base");
  } else if (a.native && a.perChain) {
    for (const [c, x] of Object.entries(a.perChain)) if (has(x.qty)) add(c);
  } else if (a.native) {
    if (has(a.qty) && a.chain) add(a.chain);
  } else {
    for (const n of a.networks || []) if ((n.chain !== "ton" || hasTonNet(a)) && n.supported && has(n.qty)) add(n.chain);
  }
  return held;
}
// Which networks the Wallet network selector is showing. "all" = every network (full tag set, zero tags faded). Any other view is a single network
// (or the EVM group): only coins held there, amounts/values for that view only, and only that view's tag(s), never faded.
const EVM_VIEW_CHAINS = ["bsc", "eth", "base"];
function viewChainsList() { return walletChain === "all" ? null : walletChain === "evm" ? EVM_VIEW_CHAINS : [walletChain]; }
function badgeInfoFor(a) {
  const held = heldChainsFor(a), vc = viewChainsList();
  if (!vc) { const chains = supportedChainsFor(a); return { chains, held, empty: !held.length, all: true }; }
  const inView = vc.filter((c) => supportedChainsFor(a).includes(c) || (c === "bitcoin" && (a.symbol === "BTC" || a.chain === "bitcoin")));
  return { chains: inView, held: held.filter((c) => inView.includes(c)), empty: false, all: false };
}
function appendChainBadges(badges, a) {
  const info = badgeInfoFor(a);
  for (const c of info.chains) {
    const isHeld = info.held.includes(c);
    const faded = info.all && !isHeld && !a.noWallet;   // no TON wallet yet: the tag stays plain "TON" (a faded "0" would claim a zero balance)
    const b = document.createElement("span"); b.className = "chain-badge" + (faded ? " empty" : " held"); b.dataset.net = c;
    b.textContent = netTagLabel(c, a.symbol);
    if (!faded) b.title = `${isHeld ? "Held" : "Available"} on ${netLabelLong(c, a.symbol)}`;
    else { const z = document.createElement("small"); z.className = "chain-zero"; z.textContent = "0"; b.append(z); b.title = `Available on ${netLabelLong(c, a.symbol)}, you hold 0`; }
    badges.append(b);
  }
}

function isExchangeHeldEntry(e) {
  return !!(e && (/coinbase/i.test(e.heldAt || "") || /robinhood/i.test(e.heldAt || "")));
}
function selfCustodyBtcEntry() {
  const list = coinEntries(btcView).filter((e) => e && e.address && !isExchangeHeldEntry(e));
  if (!list.length) return null;
  return list.find((e) => /self-custody/i.test((e.heldAt || e.heldAtLabel || ""))) || list[0];
}
function entryUsd(e, view) {
  if (!e) return null;
  if (e.valueUsd != null && Number.isFinite(Number(e.valueUsd))) return Math.round(Number(e.valueUsd) * 100) / 100;
  const qty = e.balance && (e.balance.btc != null ? e.balance.btc : e.balance.xrp);
  const px = e.priceUsd != null ? e.priceUsd : (view && view.priceUsd);
  if (qty != null && px != null && Number.isFinite(Number(qty)) && Number(px) > 0) return Math.round(Number(qty) * Number(px) * 100) / 100;
  if (qty === 0) return 0;
  return null;
}
function selfCustodyBtcAsset() {
  const e = selfCustodyBtcEntry();
  if (!e) return null;
  const qty = e.balance && e.balance.btc != null && Number.isFinite(Number(e.balance.btc)) ? Number(e.balance.btc) : (e.balance && e.balance.btc == null ? null : 0);
  const usd = entryUsd(e, btcView);
  const px = e.priceUsd != null ? e.priceUsd : (btcView && btcView.priceUsd);
  return { symbol: "BTC", native: true, qty: qty == null ? 0 : qty, value: usd, costBasis: null, chain: "bitcoin", name: "Bitcoin", priceUsd: px, address: e.address, heldAt: e.heldAt || "" };
}

function selfCustodyDogeAsset() {
  const d = dogeView;
  if (!d || !d.address || d.qty == null || !Number.isFinite(Number(d.qty))) return null;   // never invent a balance: no answer yet = no row
  const px = d.priceUsd != null && Number.isFinite(Number(d.priceUsd)) ? Number(d.priceUsd) : null;
  const value = d.valueUsd != null && Number.isFinite(Number(d.valueUsd)) ? Number(d.valueUsd) : (px != null ? Math.round(Number(d.qty) * px * 100) / 100 : null);
  return { symbol: "DOGE", native: true, qty: Number(d.qty), value, costBasis: null, chain: "doge", name: "Dogecoin", priceUsd: px, address: d.address, heldAt: d.heldAt || "", stale: !!d.stale };
}
// XRP Hot Wallet (self custody, view-only). The wallet row is the XRP Hot Wallet only; XRP on Coinbase (view-only) stays in its own
// card and balance line, and the XRP Vault isn't set up yet. All three are listed in the XRP detail (XRP_VERSIONS below).
function selfCustodyXrpAsset() {
  const d = xrpHotView;
  if (!d || !d.address || d.qty == null || !Number.isFinite(Number(d.qty))) return null;   // no answer yet = no row (never a made-up balance)
  const px = d.priceUsd != null && Number.isFinite(Number(d.priceUsd)) ? Number(d.priceUsd) : null;
  const value = d.valueUsd != null && Number.isFinite(Number(d.valueUsd)) ? Number(d.valueUsd) : (px != null ? Math.round(Number(d.qty) * px * 100) / 100 : null);
  return { symbol: "XRP", native: true, qty: Number(d.qty), value, costBasis: null, chain: "xrpl", name: "XRP", priceUsd: px, address: d.address, heldAt: d.heldAt || "", stale: !!d.stale };
}
// TON network (view-only): the TON coin and the $MISSION jetton always have a row. With no TON wallet the amount is null ("No TON wallet yet"), never a made-up number.
function tonAssets() {
  const d = tonView;
  if (!d) return [];
  const noWallet = !d.address;
  const qn = (x) => (!noWallet && x != null && Number.isFinite(Number(x)) ? Number(x) : null);
  const pn = (x) => (x != null && Number.isFinite(Number(x)) && Number(x) > 0 ? Number(x) : null);
  const vn = (x) => (x != null && Number.isFinite(Number(x)) ? Number(x) : null);
  const t = d.ton || {}, m = d.mission || {};
  const master = m.master || "EQDDhgqmuh16lpAaTvAqzQ-zo7_HqjrUNJxmIhFeXwVUSUAe";
  return [
    { symbol: "TON", native: true, qty: qn(t.qty), value: noWallet ? null : vn(t.valueUsd), costBasis: null, chain: "ton", name: "Toncoin", priceUsd: pn(t.priceUsd), address: d.address, heldAt: d.heldAt || "", noWallet, stale: !!d.stale },
    { symbol: "MISSION", native: false, qty: qn(m.qty), value: noWallet ? null : vn(m.valueUsd), costBasis: null, name: "MissionPawsible", title: "MissionPawsible ($MISSION)", priceUsd: pn(m.priceUsd), priceStale: !!m.priceStale, priceAsOf: m.priceAsOf || null, poolReserveUsd: m.poolReserveUsd != null ? m.poolReserveUsd : null, thin: m.thin !== false,
      tradeChain: "ton", noWallet, stale: !!d.stale, address: d.address,
      networks: [{ chain: "ton", supported: true, sendable: false, qty: qn(m.qty), value: noWallet ? null : vn(m.valueUsd), address: master, explorerName: "Tonviewer", explorerUrl: "https://tonviewer.com/" + master, label: "TON" }] },
  ];
}
// BABYDOGE: the Worker lists its TON network as "not in this EVM wallet"; with the TON wallet loaded it becomes a real network row: balance of the TON wallet,
// value at the STON.fi BabyDoge/TON pool's last trade. The coin's amount and value add it in. No balance read yet = the row stays as the Worker sent it.
function withTonNetwork(a) {
  if (a.symbol !== "BABYDOGE") return a;
  const d = tonView, b = d && d.address ? d.babydoge : null;
  const qty = b && b.qty != null && Number.isFinite(Number(b.qty)) ? Number(b.qty) : null;
  if (qty == null) return a;
  const px = b.priceUsd != null && Number(b.priceUsd) > 0 ? Number(b.priceUsd) : null;
  const value = b.valueUsd != null && Number.isFinite(Number(b.valueUsd)) ? Number(b.valueUsd) : (px != null ? Math.round(qty * px * 100) / 100 : null);
  const master = b.master || BABYDOGE_TON_MASTER;
  const old = (a.networks || []).find((n) => n.chain === "ton") || {};
  const ton = { ...old, chain: "ton", label: old.label || "TON", address: master, explorerName: "Tonviewer", explorerUrl: "https://tonviewer.com/" + master,
    qty, value, priceUsd: px, priceAsOf: b.priceAsOf || null, supported: true, tradable: false, sendable: false, note: undefined, tonWallet: d.address };
  const networks = (a.networks || []).some((n) => n.chain === "ton") ? a.networks.map((n) => (n.chain === "ton" ? ton : n)) : [...(a.networks || []), ton];
  const addN = (x, y) => (x == null && y == null ? null : (Number(x) || 0) + (Number(y) || 0));
  return { ...a, networks, qty: addN(a.qty, qty), value: a.value == null && value == null ? null : Math.round(addN(a.value, value) * 100) / 100 };
}
function walletAssets(v) {
  const out = [];
  const addN = (x, y) => (x == null && y == null ? null : (Number(x) || 0) + (Number(y) || 0));
  for (const n of v.natives || []) {
    const ex = n.chain !== "solana" ? out.find((x) => x.native && x.symbol === n.symbol) : null;
    if (ex) {      // the same coin on a second EVM network (ETH on Base): one asset, with per-network amounts
      ex.perChain = ex.perChain || { [ex.chain]: { qty: ex.qty, value: ex.value } };
      ex.perChain[n.chain] = { qty: n.qty, value: n.value };
      ex.qty = addN(ex.qty, n.qty); ex.value = n.value == null && ex.value == null ? null : Math.round(addN(ex.value, n.value) * 100) / 100;
      continue;
    }
    out.push({ symbol: n.symbol, native: true, qty: n.qty, value: n.value, costBasis: null, chain: n.chain, note: n.note, name: n.name, priceUsd: n.priceUsd });
  }
  for (const t of v.tokens || []) out.push(withTonNetwork({ symbol: t.symbol, native: false, qty: t.qty, value: t.value, costBasis: t.costBasis, name: t.name, title: t.title, networks: t.networks, tradeChain: t.tradeChain, priceUsd: t.priceUsd }));
  const btc = selfCustodyBtcAsset();
  if (btc && !out.some((a) => a.symbol === "BTC")) out.push(btc);
  const doge = selfCustodyDogeAsset();
  if (doge && !out.some((a) => a.symbol === "DOGE")) out.push(doge);
  const xrpHot = selfCustodyXrpAsset();
  if (xrpHot && !out.some((a) => a.symbol === "XRP")) out.push(xrpHot);
  for (const t of tonAssets()) if (!out.some((a) => a.symbol === t.symbol)) out.push(t);
  if (walletChain === "all") {
    const cb = out.find((a) => a.symbol === "CBBTC");
    if (cb) {                                   // All networks: one BTC row (self-custody Bitcoin + cbBTC on Base)
      out.splice(out.indexOf(cb), 1);
      const cbPart = { symbol: "CBBTC", chain: "base", qty: cb.qty, value: cb.value, priceUsd: cb.priceUsd, networks: cb.networks };
      let b = out.find((a) => a.symbol === "BTC");
      if (!b) { b = { symbol: "BTC", native: true, qty: 0, value: 0, costBasis: null, chain: "bitcoin", name: "Bitcoin", priceUsd: cb.priceUsd }; out.push(b); }
      b.btcMerge = { btc: { qty: b.qty, value: b.value }, cb: cbPart };
      b.qty = addN(b.qty, cb.qty);
      b.value = b.value == null && cb.value == null ? null : Math.round(addN(b.value, cb.value) * 100) / 100;
    }
  }
  return out.sort((a, b) => WALLET_ORDER_ROW.indexOf(a.symbol) - WALLET_ORDER_ROW.indexOf(b.symbol));
}


function setWalletListChrome(show) {
  const tabs = $("wallet-list-tabs");
  const empty = $("watchlist-empty");
  if (tabs) tabs.hidden = !show;
  if (!show && empty) empty.hidden = true;
}
function syncWalletListTabs() {
  document.querySelectorAll("#wallet-list-tabs button[data-wlist]").forEach((b) => {
    const on = b.dataset.wlist === walletListTab;
    b.classList.toggle("on", on);
    b.setAttribute("aria-selected", String(on));
  });
}
function setWalletListTab(tab, { save = true } = {}) {
  walletListTab = tab === "watchlist" ? "watchlist" : "holdings";
  if (save) { try { localStorage.setItem(WALLET_LIST_TAB_KEY, walletListTab); } catch { /* private mode */ } }
  syncWalletListTabs();
  if (acctMode === "wallet" && walletView) renderWalletBalance(walletView);
}
function isStarred(sym) { return walletStars.includes(String(sym || "").toUpperCase()); }
function readLocalStars() {
  try {
    const raw = JSON.parse(localStorage.getItem(WALLET_STARS_KEY) || "[]");
    return Array.isArray(raw) ? raw.map((s) => String(s).toUpperCase()).filter((s) => WALLET_ORDER_ROW.includes(s)) : [];
  } catch { return []; }
}
function writeLocalStars(syms) {
  try { localStorage.setItem(WALLET_STARS_KEY, JSON.stringify(syms)); } catch { /* private mode */ }
}
function syncStarButton(btn, sym) {
  if (!btn) return;
  const s = String(sym || "").toUpperCase();
  if (!s || !WALLET_ORDER_ROW.includes(s)) { btn.hidden = true; return; }
  btn.hidden = false;
  btn.dataset.sym = s;
  const on = isStarred(s);
  btn.setAttribute("aria-pressed", String(on));
  btn.setAttribute("aria-label", on ? "Remove from Watchlist" : "Add to Watchlist");
  btn.title = on ? "Remove from Watchlist" : "Add to Watchlist";
}
function syncStarButtons() {
  if (wd.open) syncStarButton($("wd-star"), wd.sym);
  const cmEl = $("cm");
  if (cmEl && !cmEl.hidden) syncStarButton($("cm-star"), walletAsset(cm.sym) ? cm.sym : null);
}
async function loadWalletStars() {
  walletStars = readLocalStars();
  syncStarButtons();
  try {
    const r = await fetch(API + "/wallet/watchlist?t=" + Date.now(), { headers: await authHeaders(), cache: "no-store" });
    const d = await r.json().catch(() => ({}));
    if (r.ok && Array.isArray(d.symbols)) {
      walletStars = d.symbols.map((s) => String(s).toUpperCase()).filter((s) => WALLET_ORDER_ROW.includes(s));
      writeLocalStars(walletStars);
    }
  } catch { /* keep the local cache */ }
  syncStarButtons();
  if (acctMode === "wallet" && walletView) renderWalletBalance(walletView);
}
async function toggleWalletStar(sym) {
  sym = String(sym || "").toUpperCase();
  if (!WALLET_ORDER_ROW.includes(sym)) return;
  const starred = !isStarred(sym);
  const before = walletStars.slice();
  walletStars = walletStars.filter((s) => s !== sym);
  if (starred) walletStars.push(sym);
  writeLocalStars(walletStars);
  syncStarButtons();
  if (acctMode === "wallet" && walletView) renderWalletBalance(walletView);
  try {
    const r = await fetch(API + "/wallet/watchlist", { method: "POST", headers: { ...(await authHeaders()), "Content-Type": "application/json" }, body: JSON.stringify({ symbol: sym, starred }) });
    const d = await r.json().catch(() => ({}));
    if (r.ok && Array.isArray(d.symbols)) {
      walletStars = d.symbols.map((s) => String(s).toUpperCase()).filter((s) => WALLET_ORDER_ROW.includes(s));
      writeLocalStars(walletStars);
    } else if (!r.ok && r.status !== 401 && r.status !== 403 && r.status < 500) {
      // The server refused the change: put the star back the way it was and say so, instead of dropping it silently later.
      walletStars = before;
      writeLocalStars(walletStars);
      toast(`Couldn't ${starred ? "add" : "remove"} ${sym} ${starred ? "to" : "from"} your watchlist (${d.error || r.status}).`);
    }
  } catch { /* offline: local cache already updated */ }
  syncStarButtons();
  if (acctMode === "wallet" && walletView) renderWalletBalance(walletView);
}
async function loadWalletQuotes() {
  if (walletQuotesInflight) return walletQuotesInflight;
  const run = (async () => {
    const next = { ...walletQuotes };
    const ids = Object.values(WALLET_GECKO).join(",");
    try {
      const data = await getJson(`${CG_API}/simple/price?ids=${encodeURIComponent(ids)}&vs_currencies=usd&include_24hr_change=true`);
      for (const [sym, id] of Object.entries(WALLET_GECKO)) {
        const d = data && data[id];
        const price = d && Number(d.usd);
        const chg = d && Number(d.usd_24h_change);
        if (Number.isFinite(price) && price > 0) next[sym] = { price, chg: Number.isFinite(chg) ? chg : null };
      }
    } catch { /* keep whatever we already have */ }
    const usd = (walletView && walletAssets(walletView).find((a) => a.symbol === "USDAILY")) || {};
    const mint = ((usd.networks || []).find((n) => n.chain === "solana" && n.address) || {}).address || "CvbjdTr2JncrzyQG9i6wcFmwWRQZmjkZX6Tap6Mpmoon";
    try {
      const data = await getJson("https://api.dexscreener.com/latest/dex/tokens/" + encodeURIComponent(mint));
      const pairs = (data && data.pairs) || [];
      const best = pairs.filter((x) => Number(x.priceUsd) > 0).sort((a, b) => Number(b.liquidity && b.liquidity.usd || 0) - Number(a.liquidity && a.liquidity.usd || 0))[0];
      const price = best && Number(best.priceUsd);
      const chg = best && best.priceChange && Number(best.priceChange.h24);
      if (Number.isFinite(price) && price > 0) next.USDAILY = { price, chg: Number.isFinite(chg) ? chg : null };
    } catch { /* USDAILY change is optional */ }
    next.at = Date.now();
    walletQuotes = next;
    if (acctMode === "wallet" && walletListTab === "watchlist" && walletView) renderWalletBalance(walletView);
  })();
  walletQuotesInflight = run.finally(() => { walletQuotesInflight = null; });
  return walletQuotesInflight;
}
// XRP list rows (Watchlist + Holdings, Wallet view): the whole XRP position = XRP Hot Wallet + XRP Vault, live from the same /wallet/xrp/hot read
// (Coinbase XRP excluded). Vault balance not loaded = qty and value null (shown as a dash / hidden), never the Hot Wallet alone as if it were the total.
function xrpListTotals(a, qtyN, valN) {
  if (!a || a.symbol !== "XRP" || a.chain !== "xrpl" || qtyN == null) return { qty: qtyN, value: valN };
  if (walletChain !== "all" && walletChain !== "xrpl") return { qty: qtyN, value: valN };
  const num = (x) => (x != null && Number.isFinite(Number(x)) ? Number(x) : null);
  const h = xrpHotView || {};
  const v = h.vault && h.vault.address === XRP_VAULT_ADDRESS ? h.vault : null;
  const hq = num(h.qty);
  const vq = v ? (v.activated === false ? 0 : num(v.qty)) : null;
  if (hq == null || vq == null) return { qty: null, value: null };
  const qty = Math.round((hq + vq) * 1e6) / 1e6;
  const px = num(h.priceUsd) > 0 ? num(h.priceUsd) : (v && num(v.priceUsd) > 0 ? num(v.priceUsd) : (num(a.priceUsd) > 0 ? num(a.priceUsd) : null));
  return { qty, value: px ? Math.round(qty * px * 100) / 100 : null };
}
function walletWatchRow(a) {
  const single = walletChain !== "all" && !!a.symbol && (a.networks || a.native || a.btcMerge);
  let qtyN = single ? assetQtyOnChain(a, walletChain) : a.qty;   // single-network view: that network's amount only
  let valN = single ? assetValueOnChain(a, walletChain, qtyN) : (a.value != null ? a.value : (qtyN != null && a.priceUsd != null ? Math.round(Number(qtyN) * Number(a.priceUsd) * 100) / 100 : null));
  ({ qty: qtyN, value: valN } = xrpListTotals(a, qtyN, valN));
  const held = qtyN != null && Number(qtyN) > 0;
  const qte = walletQuotes[a.symbol];
  const priceN = (a.priceUsd != null && Number.isFinite(Number(a.priceUsd))) ? Number(a.priceUsd) : (qte && Number.isFinite(qte.price) ? qte.price : null);
  const chg = qte && Number.isFinite(qte.chg) ? qte.chg : null;
  const li = document.createElement("li");
  li.className = "has-chart"; li.tabIndex = 0; li.setAttribute("role", "button"); li.setAttribute("aria-label", `${a.symbol} wallet detail`);
  li.dataset.wallet = a.symbol;
  const left = document.createElement("span");
  const sym = document.createElement("span"); sym.className = "sym";
  const tick = document.createElement("span"); tick.className = "ticker"; tick.textContent = symLabel(a.symbol); tick.dataset.walletChart = a.symbol;
  tick.setAttribute("role", "link"); tick.setAttribute("aria-label", `${a.symbol} price chart`);
  sym.append(tick);
  left.append(sym);
  if (held) {
    const qty = document.createElement("span"); qty.className = "qty"; qty.textContent = ` ${coinQty(qtyN, a.native, symDp(a.symbol))} coins`;
    left.append(qty);
  } else if (a.noWallet) {
    const qty = document.createElement("span"); qty.className = "qty"; qty.textContent = " " + TON_NO_WALLET;
    left.append(qty);
  }
  const badges = document.createElement("div"); badges.className = "chain-badges";
  appendChainBadges(badges, a);
  if (badges.childNodes.length) left.append(badges);
  const right = document.createElement("span"); right.className = "r";
  const px = document.createElement("span"); px.className = "px"; px.textContent = priceN != null ? (a.symbol === "MISSION" ? moneyTiny(priceN) : moneyCrypto(priceN)) : "—";
  right.append(px);
  if (chg != null) {
    const up = chg >= 0;
    const c2 = document.createElement("span"); c2.className = "chg " + (up ? "up" : "down");
    c2.textContent = `${up ? "▲" : "▼"} ${Math.abs(chg).toFixed(1)}%`;
    right.append(c2);
  }
  if (held && valN != null) {
    const val = document.createElement("span"); val.className = "val"; val.textContent = moneySmall(valN);
    right.append(val);
  }
  li.append(left, right);
  return li;
}
function renderWalletWatchlist(list, v) {
  const empty = $("watchlist-empty");
  const assets = walletAssets(v);
  const stars = walletChain === "all" && assets.some((a) => a.btcMerge)        // All networks: BTC and cbBTC share one BTC row
    ? [...new Set(walletStars.map((x) => (x === "CBBTC" ? "BTC" : x)))] : walletStars;
  const rows = stars
    .slice()
    .sort((a, b) => WALLET_ORDER_ROW.indexOf(a) - WALLET_ORDER_ROW.indexOf(b))
    .map((sym) => assets.find((a) => a.symbol === sym) || { symbol: sym, native: ["BNB", "ETH", "SOL"].includes(sym), qty: null, value: null, priceUsd: null, networks: [] });
  if (!rows.length) {
    list.hidden = true;
    if (empty) empty.hidden = false;
    return;
  }
  if (empty) empty.hidden = true;
  for (const a of rows) list.appendChild(walletWatchRow(a));
  list.hidden = false;
  if (!walletQuotes.at || Date.now() - walletQuotes.at > 60 * 1000) loadWalletQuotes();
}


function hideBalanceBreakdown() {
  const line = $("balance-breakdown");
  if (line) { line.hidden = true; line.textContent = ""; }
}
function viewOnlyPlace(kind, v) {
  const name = kind === "btc" ? "BTC" : "XRP";
  if (!v) return name;
  if (kind === "xrp" && (v.balanceSource === "coinbase" || /coinbase/i.test((v.heldAt || "") + " " + (v.balanceLabel || "")))) return XRP_LABEL.coinbase;
  if (v.balanceSource === "coinbase" || (v.balanceSource === "combined" && /coinbase/i.test(v.balanceLabel || v.heldAt || ""))) return name + " (Coinbase)";
  if (v.balanceSource === "entered") return name + " (entered)";
  const held = (v.heldAt && String(v.heldAt).trim()) || "";
  if (/coinbase/i.test(held)) return name + " (Coinbase)";
  if (held && v.balanceSource !== "ledger") return name + " (" + held + ")";
  return name;
}
function viewOnlyCoinUsd(kind, view) {
  if (!coinConfigured(view)) return null;
  const entries = coinEntries(view);
  if (kind === "btc") {
    let usd = 0, any = false;
    for (const e of entries) {
      if (!e || !isExchangeHeldEntry(e) || e.includedInCoinbaseTotal) continue;
      const part = entryUsd(e, view);
      if (part == null) continue;
      usd += part; any = true;
    }
    if (any) return Math.round(usd * 100) / 100;
    // Single-entry card with no per-row USD: use the card total only if it is exchange-held.
    if (entries.length && entries.every(isExchangeHeldEntry)) {
      const card = view.valueUsd;
      if (card != null && Number.isFinite(Number(card)) && Number(card) !== 0) return Math.round(Number(card) * 100) / 100;
    }
    return null;
  }
  // All XRP is view-only (not in the spendable wallet).
  if (view.valueUsd != null && Number.isFinite(Number(view.valueUsd))) {
    const n = Math.round(Number(view.valueUsd) * 100) / 100;
    return n === 0 ? null : n;
  }
  const qty = view.balance && (view.balance.xrp != null ? view.balance.xrp : view.balance.btc);
  if (qty != null && view.priceUsd > 0) {
    const n = Math.round(Number(qty) * Number(view.priceUsd) * 100) / 100;
    return n === 0 ? null : n;
  }
  return null;
}
// My Balance "Wallet" portion, XRP part: the whole self-custody XRP position = XRP Hot Wallet + XRP Vault, live from /wallet/xrp/hot
// (same rule as the XRP list rows, xrpListTotals; Coinbase XRP stays in its own line). Vault balance not loaded = null, never the Hot Wallet alone.
function xrpPositionUsd() {
  const num = (x) => (x != null && Number.isFinite(Number(x)) ? Number(x) : null);
  const h = xrpHotView || {};
  const v = h.vault && h.vault.address === XRP_VAULT_ADDRESS ? h.vault : null;
  const hq = num(h.qty);
  const vq = v ? (v.activated === false ? 0 : num(v.qty)) : null;
  if (hq == null || vq == null) return null;
  const qty = Math.round((hq + vq) * 1e6) / 1e6;
  const px = num(h.priceUsd) > 0 ? num(h.priceUsd) : (v && num(v.priceUsd) > 0 ? num(v.priceUsd) : null);
  return px ? Math.round(qty * px * 100) / 100 : null;
}
// My Balance "Wallet" portion, TON-network part: TON + $MISSION + BabyDoge on TON, the same values the TON rows / BabyDoge TON network row show
// (tonAssets values, withTonNetwork value). BabyDoge on BSC/Base is already in the EVM total, so only the TON-wallet BabyDoge is added here.
// No TON wallet / nothing read yet = null (left out, never invented); a part that isn't loaded is left out on its own.
function tonPositionUsd() {
  const d = tonView;
  if (!d || !d.address) return null;
  const vn = (x) => (x != null && Number.isFinite(Number(x)) ? Number(x) : null);
  const t = d.ton || {}, m = d.mission || {}, b = d.babydoge || {};
  const bq = vn(b.qty), bpx = vn(b.priceUsd) > 0 ? vn(b.priceUsd) : null;
  const bUsd = bq == null ? null : (vn(b.valueUsd) != null ? vn(b.valueUsd) : (bpx != null ? Math.round(bq * bpx * 100) / 100 : null));
  const parts = [vn(t.valueUsd), vn(m.valueUsd), bUsd].filter((n) => n != null);
  if (!parts.length) return null;
  return Math.round(parts.reduce((s, n) => s + n, 0) * 100) / 100;
}
function spendableWalletUsd() {
  const evm = walletView && walletView.totalUsd != null && Number.isFinite(Number(walletView.totalUsd)) ? Math.round(Number(walletView.totalUsd) * 100) / 100 : null;
  const btcA = selfCustodyBtcAsset();
  const btcUsd = btcA && btcA.value != null && Number.isFinite(Number(btcA.value)) ? Math.round(Number(btcA.value) * 100) / 100 : null;
  const dogeA = selfCustodyDogeAsset();
  const dogeUsd = dogeA && dogeA.value != null ? Math.round(Number(dogeA.value) * 100) / 100 : null;
  const xrpUsd = xrpPositionUsd();   // XRP Hot Wallet + XRP Vault; null (left out) when the Vault balance isn't loaded, never the Hot Wallet alone
  const tonUsd = tonPositionUsd();   // TON + $MISSION + BabyDoge on TON (the TON wallet); BSC/Base BabyDoge is already in evm
  const parts = [evm, btcUsd, dogeUsd, xrpUsd, tonUsd].filter((n) => n != null);
  if (!parts.length) return evm;
  return Math.round(parts.reduce((s, n) => s + n, 0) * 100) / 100;
}
function paintDisplayedBalance() {
  renderGasAvail();
  if (acctMode !== "wallet") return;
  const el = $("balance");
  const line = $("balance-breakdown");
  if (!el) return;
  const wallet = spendableWalletUsd();
  const xrp = viewOnlyCoinUsd("xrp", xrpView);
  const btc = viewOnlyCoinUsd("btc", btcView);
  const hasAny = wallet != null || xrp != null || btc != null;
  if (!hasAny) {
    if (!(walletView && walletView.address)) el.textContent = "—";
    hideBalanceBreakdown();
    return;
  }
  const sum = Math.round(((wallet || 0) + (xrp || 0) + (btc || 0)) * 100) / 100;
  el.textContent = money(sum);
  const bits = [];
  if (wallet != null && wallet !== 0) bits.push("Wallet " + money(wallet));
  if (xrp != null) bits.push(viewOnlyPlace("xrp", xrpView) + " " + money(xrp));
  if (btc != null) bits.push(viewOnlyPlace("btc", btcView) + " " + money(btc));
  if (line) {
    const show = xrp != null || btc != null;
    if (!show) { line.hidden = true; line.textContent = ""; }
    else { line.hidden = false; line.textContent = bits.join(" · "); }
  }
}

// Gas-coin dropdown next to the Cash tab (Wallet only): each option shows what's available net of that coin's gas reserve, never below 0.
// Add a coin later with one line here (TON: { id: "ton", symbol: "TON", chain: "ton", reserve: 0 } once a TON wallet balance is live).
const GAS_COINS = [
  { id: "bnb-bsc", symbol: "BNB", chain: "bsc", reserve: 0.002 },
  { id: "eth-eth", symbol: "ETH", chain: "eth", reserve: 0.002 },
  { id: "eth-base", symbol: "ETH", chain: "base", reserve: 0.0005 },
  { id: "sol-solana", symbol: "SOL", chain: "solana", reserve: 0.005 },
  { id: "xrp-xrpl", symbol: "XRP", chain: "xrpl", reserve: 1 },
  { id: "doge-doge", symbol: "DOGE", chain: "doge", reserve: 0 },
];
const GAS_AVAIL_KEY = "dap-gas-avail";
let gasAvailPick = null;
function gasAvailSelected() {
  if (gasAvailPick == null) { try { gasAvailPick = localStorage.getItem(GAS_AVAIL_KEY); } catch { /* private mode */ } }
  return GAS_COINS.some((c) => c.id === gasAvailPick) ? gasAvailPick : GAS_COINS[0].id;
}
// Balance of a gas coin from the data the dashboard already loaded; null = not loaded (shown as —, never invented).
function gasCoinBalance(c) {
  const num = (x) => (x != null && Number.isFinite(Number(x)) ? Number(x) : null);
  if (c.chain === "xrpl") {   // XRP Hot Wallet (self custody): the Worker already gives spendable = balance − reserve
    const h = xrpHotView || {};
    const s = num(h.spendableXrp);
    if (s != null) return { avail: Math.max(0, s) };
    const q = num(h.qty);
    return q == null ? null : { avail: Math.max(0, q - c.reserve) };
  }
  if (c.chain === "doge") { const q = num((dogeView || {}).qty); return q == null ? null : { avail: q }; }
  if (c.chain === "ton") { const d = tonView || {}, q = d.address ? num((d.ton || {}).qty) : null; return q == null ? null : { avail: Math.max(0, q - c.reserve) }; }
  const n = ((walletView || {}).natives || []).find((x) => x.chain === c.chain && x.symbol === c.symbol);
  const q = n ? num(n.qty) : null;
  if (q == null) return null;
  const caps = (walletView || {}).caps || {};
  const reserve = c.chain === "solana" ? SOL_RESERVE : (gasReserveFor(caps, c.chain) || c.reserve);   // server-set reserve when known, else the set amount
  return { avail: Math.max(0, q - reserve) };
}
function gasCoinOptionText(c) {
  const b = gasCoinBalance(c);
  const amt = b ? coinQty(Math.floor(b.avail * 1e8) / 1e8, true, 6) : "—";
  return `${c.symbol} · ${sendNetName(c.chain)} — ${amt} available`;
}
function renderGasAvail() {
  const dd = $("gas-dd"); if (!dd) return;
  const wallet = acctMode === "wallet";
  dd.hidden = !wallet;
  $("avail-label").hidden = wallet;
  if (!wallet) { $("available").hidden = false; return; }
  const pick = gasAvailSelected(), cur = GAS_COINS.find((c) => c.id === pick);
  $("gas-dd-name").textContent = `${cur.symbol} · ${sendNetName(cur.chain)}`;
  const b = gasCoinBalance(cur);
  $("available").hidden = false;
  $("available").textContent = b ? `${coinQty(Math.floor(b.avail * 1e8) / 1e8, true, 6)} ${cur.symbol}` : "—";
  const menu = $("gas-dd-menu");
  const want = GAS_COINS.map((c) => [c.id, gasCoinOptionText(c)]);
  const have = [...menu.children].map((o) => [o.dataset.id, o.textContent]);
  if (JSON.stringify(want) !== JSON.stringify(have)) {
    menu.replaceChildren();
    for (const [id, text] of want) {
      const o = document.createElement("button"); o.type = "button"; o.className = "gas-dd-opt"; o.dataset.id = id; o.setAttribute("role", "option");
      o.setAttribute("aria-selected", String(id === pick)); o.textContent = text; menu.append(o);
    }
  } else for (const o of menu.children) o.setAttribute("aria-selected", String(o.dataset.id === pick));
}
// Put the option list right under the button (top layer, so the card's overflow:hidden never clips it).
function placeGasMenu() {
  const btn = $("gas-dd-btn"), menu = $("gas-dd-menu"); if (!btn || !menu) return;
  const r = btn.getBoundingClientRect();
  const mh = menu.offsetHeight, mw = menu.offsetWidth;
  const below = r.bottom + 4, above = r.top - 4 - mh;
  const top = below + mh <= window.innerHeight - 8 || above < 8 ? below : above;   // open upward if it wouldn't fit below
  menu.style.top = `${Math.round(Math.max(8, top))}px`;
  menu.style.left = `${Math.round(Math.max(8, Math.min(r.left, window.innerWidth - mw - 8)))}px`;
}
function renderWalletBalance(v) {
  renderGasAvail();
  $("balance-source").textContent = "Wallet account";
  $("avail-label").textContent = "Available BNB";
  const status = $("balance-status");
  status.classList.remove("err");
  const list = $("holdings");
  list.replaceChildren();
  if (!v || !v.address) {
    paintDisplayedBalance();
    if (!(selfCustodyBtcEntry() || (xrpView && coinConfigured(xrpView)))) status.textContent = WALLET_SETUP_MSG;
    list.hidden = true;
    setWalletListChrome(false);
    $("balance-updated").textContent = "";
    renderWalletRecv(v);
    return;
  }
  paintDisplayedBalance();
  renderWalletRecv(v);
  status.textContent = v.setup && v.setup.ready ? "Wallet account" : "Wallet account · " + ((v.setup && v.setup.message) || "trading not set up yet");
  setWalletListChrome(true);
  syncWalletListTabs();
  const empty = $("watchlist-empty"); if (empty) empty.hidden = true;
  if (walletListTab === "watchlist") {
    renderWalletWatchlist(list, v);
    queueTopRowSync();
    const staleW = v.stale || (v.natives || []).some((n) => n.stale || n.priceStale) || (v.tokens || []).some((n) => n.stale || n.priceStale);
    const noteW = staleW ? " · last good balances" : (v.errors && v.errors.length ? " · some networks didn't answer" : "");
    $("balance-updated").textContent = v.asOf ? formatEt(v.asOf) + noteW : (noteW ? noteW.slice(3) : "");
    return;
  }
  const singleView = walletChain !== "all";
  const shown = walletAssets(v).filter((a) => assetOnWalletChain(a, walletChain)).filter((a) => !singleView || Number(assetQtyOnChain(a, walletChain)) > 0 || (a.noWallet && walletChain === "ton"));   // single-network view: only coins held on that network
  if (!shown.length && singleView) {
    const li = document.createElement("li"); li.className = "muted"; li.style.cursor = "default";
    li.textContent = `No coins held on ${walletChain === "evm" ? "the EVM networks" : netLabelLong(walletChain)} yet.`;
    list.appendChild(li);
  }
  for (const a of shown) {
    let qtyN = assetQtyOnChain(a, walletChain);
    let valN = assetValueOnChain(a, walletChain, qtyN);
    ({ qty: qtyN, value: valN } = xrpListTotals(a, qtyN, valN));
    const li = document.createElement("li");
    li.className = "has-chart"; li.tabIndex = 0; li.setAttribute("role", "button"); li.setAttribute("aria-label", `${a.symbol} wallet detail`);
    li.dataset.wallet = a.symbol;
    const left = document.createElement("span");
    const sym = document.createElement("span"); sym.className = "sym";
    const tick = document.createElement("span"); tick.className = "ticker"; tick.textContent = symLabel(a.symbol); tick.dataset.walletChart = a.symbol;
    tick.setAttribute("role", "link"); tick.setAttribute("aria-label", `${a.symbol} price chart`);
    sym.append(tick);
    const qty = document.createElement("span"); qty.className = "qty"; qty.textContent = a.noWallet ? " " + TON_NO_WALLET : ` ${qtyN == null ? "—" : coinQty(qtyN, a.native, symDp(a.symbol))} coins`;
    const badges = document.createElement("div"); badges.className = "chain-badges";
    appendChainBadges(badges, a);
    left.append(sym, qty, badges);
    const right = document.createElement("span");
    const val = document.createElement("span"); val.textContent = valN != null ? moneySmall(valN) : "—"; // holding value only (qty × price); never the per-coin price
    const rcv = walletReceiveCost(a);   // receive-time cost basis for the network picked above (All networks = the whole coin)
    // XRP row: same Hot Wallet + Vault receive-time cost basis as the XRP window's "Your position" (was always a dash before v117)
    const xrpPos = a.symbol === "XRP" && a.chain === "xrpl" && (walletChain === "all" || walletChain === "xrpl") ? xrpCombinedPositionArgs(a) : null;
    const g = xrpPos ? (xrpPos.cost > 0 && valN != null ? formatHoldingGain({ value: valN, costBasis: xrpPos.cost, qty: qtyN }) : { text: " —", cls: "na" })
      : rcv.cost != null && rcv.cost > 0 ? formatHoldingGain({ value: valN, costBasis: rcv.cost, qty: qtyN }) : a.native ? { text: " —", cls: "na" } : formatHoldingGain({ value: valN, costBasis: a.costBasis, qty: qtyN });
    const c2 = document.createElement("small"); c2.className = g.cls; c2.textContent = g.text;
    const noWhy = xrpPos ? xrpPos.noCostWhy : rcv.why;
    if (g.cls === "na" && noWhy) c2.title = "No cost basis: " + noWhy;
    right.append(val, c2);
    li.append(left, right);
    list.appendChild(li);
  }
  list.hidden = false;
  const stale = v.stale || (v.natives || []).some((n) => n.stale || n.priceStale) || (v.tokens || []).some((n) => n.stale || n.priceStale);
  const note = stale ? " · last good balances" : (v.errors && v.errors.length ? " · some networks didn't answer" : "");
  $("balance-updated").textContent = v.asOf ? formatEt(v.asOf) + note : (note ? note.slice(3) : "");
  queueTopRowSync();
}

function walletAsset(sym) { return walletView ? walletAssets(walletView).find((a) => a.symbol === sym) : null; }

function openWalletDetail(sym) {
  if (!walletView || !walletView.address) { toast(WALLET_SETUP_MSG); return; }
  const a = walletAsset(sym);
  if (!a) return;
  const viewChain = a.native && a.perChain && a.perChain[walletChain] ? walletChain : walletChain === "ton" && !isTonAsset(a) && hasTonNet(a) ? "ton" : null;     // open ETH on the network picked in the Wallet dropdown; BabyDoge on TON in the TON view
  Object.assign(wd, { open: true, sym, chain: viewChain || (a.native ? a.chain : a.tradeChain || (a.networks && a.networks[0] && a.networks[0].chain)) });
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
  syncStarButton($("wd-star"), a.symbol);
  const v = walletView;
  $("wd-ico").textContent = a.symbol.slice(0, 2);
  $("wd-title").textContent = a.symbol === "XRP" ? "XRP" : a.symbol === "TON" ? "Toncoin (TON)" : a.native ? `${a.name || a.symbol} (${a.symbol})` : (a.title || symLabel(a.symbol) + " Wallet");
  if (a.native) $("wd-sub").textContent = "Native coin · " + (a.perChain ? (wd.chain === "base" ? "Base" : "Ethereum") : a.chain === "bsc" ? "BSC" : a.chain === "solana" ? "Solana" : a.chain === "bitcoin" || a.chain === "btc" ? "Bitcoin" : a.chain === "doge" ? "Dogecoin" : a.chain === "xrpl" ? "XRP Ledger" : a.chain === "ton" ? "TON network" : "ETH");
  else if (isTonAsset(a)) $("wd-sub").textContent = a.noWallet ? `MISSION · jetton on TON · ${TON_NO_WALLET}` : `MISSION · jetton on TON · Wallet ${shortAddr(a.address)}`;
  else if (a.tradeChain === "solana" || (a.networks || []).every((n) => n.chain === "solana")) {
    $("wd-sub").textContent = v.solAddress ? `${a.symbol} · Solana ${shortAddr(v.solAddress)}` : `${a.symbol} · Solana wallet not set up yet`;
  } else if (a.symbol === "CBBTC") $("wd-sub").textContent = `cbBTC · Coinbase Wrapped BTC on Base (a token, not native Bitcoin) · Hot wallet ${shortAddr(v.address)}`;
  else $("wd-sub").textContent = `${a.symbol} · Hot wallet ${shortAddr(v.address)}`;
  $("wd-total").textContent = a.value == null ? "—" : money(a.value);
  const g = a.native ? { text: "", cls: "na" } : formatHoldingGain({ value: a.value, costBasis: a.costBasis, qty: a.qty });
  const ge = $("wd-gain"); ge.className = g.cls; ge.textContent = a.noWallet ? TON_NO_WALLET : a.native ? "" : g.text.trim();   // the coin amount lives only in "Your position"
  if (!a.noWallet && a.symbol !== "XRP") paintWdGain(a);   // receive-time cost basis for the network view, when there is one
  const posBox = $("wd-pos"); if (posBox) posBox.hidden = !!a.noWallet;   // TON / $MISSION with no wallet: no position to show ("No TON wallet yet" is in the header and network row)
  if (a.noWallet) $("wd-pos-list").replaceChildren(); else renderPositionRows($("wd-pos-list"), walletPositionArgs(a));
  // Network chips + per-network rows
  const NATIVE_NET_LABEL = { eth: "Ethereum", base: "Base" };
  const nets = a.btcMerge ? [
      { chain: "bitcoin", label: btcNetLabel("bitcoin", "long"), qty: a.btcMerge.btc.qty, value: a.btcMerge.btc.value, supported: true },
      { chain: "base", label: btcNetLabel("base", "long"), qty: a.btcMerge.cb.qty, value: a.btcMerge.cb.value, supported: true },
    ]
    : a.native && a.perChain ? Object.entries(a.perChain).map(([c, x]) => ({ chain: c, label: NATIVE_NET_LABEL[c] || c, qty: x.qty, value: x.value, supported: true }))
    : a.symbol === "XRP" ? xrpVersionRows()
    : a.native ? [{ chain: a.chain, label: a.chain === "bsc" ? "BSC (BEP-20)" : a.chain === "solana" ? "Solana" : a.chain === "bitcoin" || a.chain === "btc" ? btcNetLabel("bitcoin", "long") : a.chain === "doge" ? "Dogecoin" : a.chain === "ton" ? "TON" : "ETH (ERC-20)", qty: a.qty, value: a.value, supported: true }] : a.networks || [];
  const CHIP = { bsc: "BSC", eth: "Ethereum", base: "Base", solana: "Solana", bitcoin: "BTC", btc: "BTC", doge: "DOGE", xrpl: "XRP", ton: "TON" };   // detail-sheet network chips = tiny tag labels
  const chips = $("wd-chips"); chips.replaceChildren();
  chips.hidden = !!a.btcMerge;
  const chipNets = isTonAsset(a) ? ["ton"] : a.symbol === "BABYDOGE" ? ["bsc", "eth", "base", "solana", ...(hasTonNet(a) ? ["ton"] : [])] : a.symbol === "XRP" ? ["xrpl"] : nets.map((n) => n.chain);
  for (const c of chipNets) {
    const b = document.createElement("button"); b.type = "button"; b.dataset.net = c; b.textContent = CHIP[c] || c.toUpperCase();
    b.classList.toggle("on", c === wd.chain); b.setAttribute("aria-pressed", String(c === wd.chain));
    chips.append(b);
  }
  const ul = $("wd-nets"); ul.replaceChildren();
  const posArgs = walletPositionArgs(a), posQty = posArgs.qtyText;
  for (const n of nets) {
    const li = document.createElement("li"); li.dataset.net = n.chain; li.classList.toggle("on", n.chain === wd.chain);
    if (n.version) { li.dataset.version = n.version; li.classList.add("xrp-version"); }
    const l = el("span"); l.append(el("span", "net", n.label));
    if (!n.supported) l.append(el("div", "na", n.note || "Not supported in this wallet"));
    else if (n.version === "vault") { const vst = xrpVaultStatus(); l.append(xrpVaultAddrLine("xv-addr"), el("div", "na xv-status", vst.status)); const vc = xrpVaultCostText(); if (vc) l.append(el("div", "na xv-cost", vc)); }
    else if (n.note) l.append(el("div", "na", n.note));
    else if (n.tradable) l.append(el("div", "na", "Buy / Sell here"));
    const r = el("span", "r");
    if (n.version) {   // XRP versions: real numbers only; a dash (never a made-up figure) when there is none
      if (n.version === "vault") { const vr = xrpVaultStatus().right; if (vr) r.append(el("span", null, vr)); }
      else if (n.qty == null) r.append(el("span", null, "—"));
      else { if (coinQty(n.qty, true, 6) !== posQty) r.append(el("span", null, `${coinQty(n.qty, true, 6)} XRP`)); r.append(el("small", null, n.value == null ? "—" : money(n.value))); }   // the Hot Wallet amount is shown once, in "Your position"
      li.append(l, r); ul.append(li); continue;
    }
    if (a.noWallet) { r.append(el("span", null, TON_NO_WALLET)); li.append(l, r); ul.append(li); continue; }   // TON / $MISSION: no wallet, so no amount
    const netQty = coinQty(n.qty, a.native, symDp(a.symbol));
    if (netQty !== posQty || (a.symbol === "BABYDOGE" && n.chain === "ton" && n.qty != null)) r.append(el("span", null, `${netQty} ${a.native || a.symbol === "CBBTC" ? symLabel(a.symbol) : "coins"}`));   // an amount equal to "Your position" is shown only there
    r.append(el("small", null, n.value == null ? "—" : money(n.value)));
    li.append(l, r); ul.append(li);
  }
  // Contract addresses (native coins have none)
  const cl = $("wd-contracts"); cl.replaceChildren();
  if (a.native) cl.append(el("li", "muted", "Native coin, no contract"));
  else {
    const CA_LABEL = { bsc: "BSC", eth: "Ethereum", base: "Base", solana: "Solana", ton: "TON" };
    for (const n of nets) if (n.address) cl.append(contractRow(CA_LABEL[n.chain] || n.label || n.chain, n.address, n.explorerName, n.explorerUrl));
  }
  // Trade box: Buy / Sell / Swap for every wallet asset. Routes that don't exist are shown disabled with the reason.
  const routes = walletRoutes(a, wd.chain);
  const tb = $("wd-trade"); tb.hidden = false;
  const isMission = a.symbol === "MISSION";   // $MISSION is on TON and buys through STON.fi in its own Buy sheet
  const direct = !a.native && routes.buy.ok && !isMission;
  const swapOnly = a.native && routes.swap.ok;
  $("wd-amount").hidden = !direct; $("wd-amt-label").hidden = !direct;
  if (direct) {
    const onChain = a.tradeChain === "bsc" ? "BSC" : a.tradeChain === "base" ? "Base" : "Ethereum";
    $("wd-trade-title").textContent = `Trade on ${onChain} (${a.tradeChain === "bsc" ? "PancakeSwap" : a.tradeChain === "base" ? "Uniswap V3" : "Uniswap"})`;
  } else $("wd-trade-title").textContent = isMission ? "Buy $MISSION (STON.fi on TON)" : isBtcAsset(a) ? "Buy BTC with BNB or ETH (THORChain)" : swapOnly ? `Trade ${a.symbol} (${a.chain === "bsc" ? "PancakeSwap on BSC" : wd.chain === "base" && a.perChain ? "Uniswap V3 on Base" : "Uniswap on Ethereum"})` : "Trade";
  const caps = v.caps || {};
  if (direct) {
    const gasCoin = a.tradeChain === "bsc" ? "BNB" : "ETH";
    $("wd-caps").textContent = `Max ${money(caps.maxTradeUsd || 25)} per trade · ${money(caps.remainingTodayUsd ?? caps.maxDailyUsd ?? 50)} left today of ${money(caps.maxDailyUsd || 50)} · gas paid in ${gasCoin} · each trade waits for your approval (2FA on the website, or yes in chat)`;
  } else if (swapOnly) {
    $("wd-caps").textContent = `Max ${money(caps.maxTradeUsd || 25)} per swap · ${money(caps.remainingTodayUsd ?? caps.maxDailyUsd ?? 50)} left today of ${money(caps.maxDailyUsd || 50)} · each swap waits for your approval (2FA on the website, or yes in chat)`;
  } else if (isBtcAsset(a) && routes.buy.ok) {
    $("wd-caps").textContent = `Max ${money(caps.maxTradeUsd || 25)} per trade · ${money(caps.remainingTodayUsd ?? caps.maxDailyUsd ?? 50)} left today of ${money(caps.maxDailyUsd || 50)} · BTC goes only to your own Bitcoin wallet · each buy waits for your approval (2FA on the website, or yes in chat)`;
  } else $("wd-caps").textContent = "";
  if (a.symbol === "MISSION") {   // price = last trade in the (tiny) MISSION/TON pool: say when, and that it is not a sale value
    const when = a.priceAsOf ? formatEt(a.priceAsOf).replace(/^Updated\s*/i, "") : "";
    const liq = a.poolReserveUsd != null && Number.isFinite(Number(a.poolReserveUsd)) ? ` The pool holds only ${money(Number(a.poolReserveUsd))}` : " The pool is tiny";
    $("wd-caps").textContent = a.priceUsd == null ? "No price available for MISSION right now (no trade found in its TON pool)."
      : `Last trade price ${moneyTiny(a.priceUsd)}${when ? " · last trade " + when : ""}.${a.thin === false ? "" : liq + ", so this is the last trade price, not an amount you could sell it for."}`;
  }
  $("wd-caps").hidden = !$("wd-caps").textContent;
  $("wd-buy").textContent = isBtcAsset(a) ? "Buy BTC (THORChain)" : "Buy";
  setActBtn($("wd-buy"), routes.buy, wd.busy);
  setActBtn($("wd-sell"), routes.sell, wd.busy);
  setActBtn($("wd-swap"), routes.swap, wd.busy);
  setActBtn($("wd-send"), routes.send, wd.busy);
  setActBtn($("wd-recv"), routes.receive, wd.busy);
  const note = $("wd-act-note"), why = wdNoteFor(a, routes);
  note.textContent = why; note.hidden = !why;
  wd.routes = routes;
  renderWalletOrders();
  renderXrpVaultWindowHistory("wd");
  renderXrpUsdc("wd", a.symbol === "XRP");
}

const WALLET_ERR = {
  wallet_not_set_up: "The wallet isn't set up yet.", exceeds_trade_cap: "That's over the per-trade limit.", exceeds_daily_cap: "That's over today's wallet limit.",
  insufficient_native: "Not enough gas coin for this buy (amount + gas + gas reserve).", insufficient_token: "You don't have that many coins on this network.",
  insufficient_gas: "Not enough gas coin to pay for the swap.", amount_too_small: "Minimum is $1.", invalid_amount: "Enter a dollar amount like 10 or 10.50.",
  too_many_pending: "Too many wallet requests are waiting. Approve or cancel some first.", rate_limited: "Too many requests. Try again later.", quote_unavailable: "Couldn't get a price right now. Try again.",
  no_liquidity_quote: "The DEX didn't return a price. Try again.",
  price_impact_high: "The pool's price is too far from the market price right now. Try again in a bit or with a smaller amount.",
  robinhood_entry_transfer_only: "That's a Robinhood deposit address. Use the Transfer button to send to it.",
  recipient_not_allowlisted: "That address isn't on your Allow list. Add it in Security → Allow list first.", recipient_pending: "That address is still in its 48-hour hold.",
  wrong_network_address: "That's not an EVM address (for example a Solana address).", bad_checksum: "The address checksum doesn't match.", invalid_address: "That isn't a valid address.",
  recipient_is_wallet: "That's this wallet's own address.", recipient_is_contract: "That's a token or router contract, not a wallet.", gas_estimate_failed: "Couldn't estimate the network fee, so the transfer may fail.",
  invalid_chain: "That network isn't supported for sending.", invalid_symbol: "That asset can't be sent here.", insufficient_native: "Not enough gas coin (amount + network fee + gas reserve).",
  sol_send_not_set_up: "Solana sends aren't switched on yet.", recipient_off_curve: "That address is a program account, not a wallet.", recipient_not_wallet: "That address is a program or token account, not a wallet.",
  insufficient_sol_reserve: "Not enough SOL: 0.005 SOL must stay in the wallet after the network fee (and any token-account rent).", below_rent_minimum: "A brand-new Solana address needs at least about 0.00089 SOL.",
  too_many_decimals: "Too many decimal places for this coin.", recipient_token_account_invalid: "The recipient's token account looks wrong. Double-check the address.", recipient_token_account_frozen: "The recipient's token account is frozen.",
  sol_accounts_unavailable: "Couldn't read Solana right now. Try again.",
  robinhood_unsupported_asset: "Robinhood doesn't support this coin.",
  not_robinhood_destination: "That address isn't a Robinhood MCP deposit address.",
  send_execution_not_enabled: "Sending on that network isn't available yet.",
  invalid_purpose: "That transfer type isn't supported.",
  below_thor_minimum: "That's below THORChain's minimum for this swap.", thor_fees_too_high: "Fees would eat most of this amount. Try a bigger amount.",
  thor_chain_halted: "THORChain has paused trading on that network right now.", thor_btc_halted: "THORChain has paused Bitcoin trading right now.",
  btc_destination_not_set: "Add your own Bitcoin wallet address in Security first.", btc_destination_mismatch: "Your saved Bitcoin wallet doesn't match the locked address. Nothing was created.",
  btc_destination_changed: "Your Bitcoin wallet address changed. Create a new request.", thor_quote_error: "THORChain couldn't quote this swap right now.",
  thor_status_unavailable: "Couldn't check THORChain right now. Try again.", thor_router_unknown: "THORChain's router changed. Buying is paused until it's reviewed.",
  thor_router_mismatch: "THORChain's router changed. Buying is paused until it's reviewed.", thor_memo_rejected: "THORChain's quote didn't match your wallet. Nothing was created.",
  thor_quote_expired: "The quote expired. Try again.", invalid_chain: "Pick BNB or ETH.",
};
function solProblemText(p) {
  if (!p) return "";
  if (p.error === "recipient_pending" && p.usableAt) return `Pending, usable in ${fmtLeft(Date.parse(p.usableAt) - nowMs())}: ${p.label || "this address"} was added less than 48 hours ago.`;
  if (p.error === "insufficient_sol_reserve" && p.need != null) return `Not enough SOL: this needs ${p.need} SOL (${p.note}) and the wallet has ${p.have} SOL.`;
  if (p.error === "insufficient_token" && p.have != null) return `You only have ${fmtCoins(p.have)} ${p.symbol || ""} on Solana.`;
  if (p.error === "exceeds_trade_cap" && p.max) return `Over the ${money(p.max)} per-transaction limit.`;
  if (p.error === "exceeds_daily_cap" && p.remainingTodayUsd != null) return `Over today's limit: ${money(p.remainingTodayUsd)} left.`;
  if (p.error === "wrong_network_address") return "That's an 0x (EVM) address. Solana needs a Solana address.";
  return WALLET_ERR[p.error] || `Can't send (${p.error}).`;
}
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
      show(`Sent for approval (Approve with 2FA below, or say yes in chat): ${side === "buy" ? "Buy" : "Sell"} ${money(Number(o.usdEstimate ?? o.amount) || 0)} of ${o.symbol}${out}. Est. gas ${gas.usd != null ? money(gas.usd) : "—"} (${gas.native != null ? Number(gas.native).toPrecision(2) : "—"} ${gas.symbol || ""}).`);
      $("wd-amount").value = "";
      walletOrders = [o, ...walletOrders.filter((x) => x.id !== o.id)];
      renderWalletOrders();
    }
  } catch { show("Couldn't reach the server. Try again.", true); }
  wd.busy = false; renderWalletDetail();
}

/* ------------------------------ Buy / Sell / Swap / Send routes ------------------------------ */
// A route is {ok, reason}. Routes that don't exist stay visible but disabled, with the reason as a tooltip and a small note.
const CHAIN_INFO = {
  bsc: { label: "BSC", native: "BNB", dex: "PancakeSwap", wrapped: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", reserveKey: "BNB", explorer: "https://bscscan.com/tx/",
    rpcs: ["https://bsc-rpc.publicnode.com", "https://bsc-dataseed.bnbchain.org", "https://bsc-dataseed1.defibit.io", "https://1rpc.io/bnb"] },
  eth: { label: "Ethereum", native: "ETH", dex: "Uniswap", wrapped: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", reserveKey: "ETH", explorer: "https://etherscan.io/tx/",
    rpcs: ["https://ethereum-rpc.publicnode.com", "https://1rpc.io/eth", "https://cloudflare-eth.com", "https://eth.drpc.org"] },
  base: { label: "Base", native: "ETH", dex: "Uniswap", wrapped: "0x4200000000000000000000000000000000000006", reserveKey: "BASE", explorer: "https://basescan.org/tx/",
    rpcs: ["https://mainnet.base.org", "https://base-rpc.publicnode.com", "https://1rpc.io/base"] },
  // Solana sends are signed by the Worker (fees/rent come from POST /wallet/sol-quote); there is no Solana trade route.
  solana: { label: "Solana", native: "SOL", dex: null, wrapped: null, reserveKey: "SOL", explorer: "https://solscan.io/tx/", rpcs: [] },
  // XRP Hot Wallet sends are signed by the Worker (fee/reserve/limits from POST /wallet/xrp-quote); there is no XRP trade route.
  xrpl: { label: "XRP Ledger", native: "XRP", dex: null, wrapped: null, reserveKey: "XRP", explorer: "https://xrpscan.com/tx/", rpcs: [] },
};
const SOL_NO_ROUTE = "Solana trading isn't available: there's no Solana swap route.";
const SOL_RESERVE = 0.005;      // SOL the server always keeps for fees (enforced server-side too)
function solSendRoute(sym, qty) {
  const v = walletView || {}, ss = v.solSend || {};
  if (!v.solAddress) return { ok: false, reason: "Solana wallet not set up yet." };
  if (!ss.ready) return { ok: false, reason: ss.message || "Solana sends aren't switched on yet." };
  if (!(Number(qty) > 0)) return { ok: false, reason: `You don't hold any ${sym} on Solana.` };
  if (sym === "SOL" && Number(qty) <= SOL_RESERVE) return { ok: false, reason: `Your SOL is the ${SOL_RESERVE} SOL kept for network fees.` };
  return { ok: true };
}
// XRP Hot Wallet sends (Worker-signed with the Cloudflare secret XRP_WALLET_SEED). The XRP Vault is always a one-tap recipient.
const XRP_FEE_BUFFER = 0.01;    // XRP kept on top of the ledger reserve for fees (enforced server-side too)
const XRP_ADDR_RE = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;
function xrpSendRoute() {
  const h = xrpHotView || {};
  if (!h.address) return { ok: false, reason: "The XRP Hot Wallet didn't load. Tap refresh to try again." };
  if (!h.sendEnabled) return { ok: false, reason: (h.send && h.send.message) || h.sendNote || XRP_SEND_OFF };
  if (h.activated === false) return { ok: false, reason: "Your XRP Hot Wallet isn't activated on the XRP Ledger yet." };
  if (h.spendableXrp != null && !(Number(h.spendableXrp) > XRP_FEE_BUFFER)) return { ok: false, reason: "Nothing to send: the XRP in your XRP Hot Wallet is its ledger reserve." };
  return { ok: true };
}
const xrpKeep = () => (Number((xrpHotView || {}).reserveXrp) || 1) + XRP_FEE_BUFFER;
function xrpProblemText(p) {
  if (!p) return "";
  const e = p.error;
  if (e === "recipient_pending" && p.usableAt) return `Pending, usable in ${fmtLeft(Date.parse(p.usableAt) - nowMs())}: ${p.label || "this address"} was added less than 48 hours ago.`;
  if (e === "insufficient_xrp_reserve") return `Not enough XRP: your XRP Hot Wallet has ${p.haveXrp} XRP and must keep ${p.keepXrp} XRP (${p.reserveXrp} XRP ledger reserve + 0.01 XRP for fees). You can send up to ${p.maxXrp} XRP.`;
  if (e === "xrp_destination_not_activated") return `That XRP address isn't activated yet. The first payment to a new XRP account must be at least ${p.minXrp} XRP.`;
  if (e === "exceeds_trade_cap") return `Over the ${money(p.max || 25)} per-send limit${p.usd != null ? ` (this is about ${money(p.usd)})` : ""}.`;
  if (e === "exceeds_daily_cap") return p.remainingTodayUsd != null ? `Over today's limit: ${money(p.remainingTodayUsd)} left of ${money(p.maxDailyUsd || 50)}.` : "Over today's limit.";
  const m = {
    recipient_not_allowlisted: "That XRP address isn't on your Allow list. Add it in Security → Allow list first (new addresses are usable after 48 hours). Your XRP Vault doesn't need this.",
    recipient_is_wallet: "That's your XRP Hot Wallet itself. Pick a different address.", invalid_xrp_address: "That isn't a valid XRP address (it should start with r).",
    xrp_xaddress: "Use the classic r-address and put the destination tag in its own field.", invalid_xrp_memo: "The destination tag must be digits only, from 0 to 4294967295.",
    xrp_memo_mismatch: "The destination tag in the address and in the tag field don't match.", coinbase_memo_required: "Enter your Coinbase destination tag for that address. Without it Coinbase can't credit the XRP.",
    coinbase_memo_mismatch: "That destination tag doesn't match the one saved for this Coinbase address.", xrp_destination_tag_required: "That XRP account requires a destination tag. Enter it and try again.",
    xrp_destination_deposit_auth: "That XRP account only accepts payments from senders it pre-approved, so this send would fail.", xrp_destination_disallows_xrp: "That XRP account says it doesn't accept XRP.",
    xrp_fee_too_high: "The XRP Ledger network fee is unusually high right now. Try again in a few minutes.", too_many_decimals: "XRP has at most 6 decimal places.",
    invalid_amount: "Enter an amount like 1 or 0.5.", xrp_key_missing: "XRP sends need your XRP Hot Wallet seed. Add it in Cloudflare as the secret XRP_WALLET_SEED on the dap-otp Worker, then try again.",
    quote_unavailable: "Couldn't reach the XRP Ledger just now. Try again.",
  };
  return m[e] || p.message || WALLET_ERR[e] || `Can't send (${e}).`;
}
const SEND_CHAIN_KEYS = ["bsc", "eth", "base"];
// Native gas the wallet keeps on a network (server-enforced): BNB on BSC, ETH on Ethereum, a smaller ETH reserve on Base.
function gasReserveFor(caps, chain) { return Number(((caps || {}).gasReserve || {})[chain === "base" ? "BASE" : (CHAIN_INFO[chain] || {}).native]) || 0; }

function setActBtn(btn, route, busy) {
  if (!btn) return;
  btn.disabled = !route.ok || !!busy;
  btn.title = route.ok ? "" : route.reason;
  btn.setAttribute("aria-disabled", String(btn.disabled));
}
function actNote(routes) {
  const reasons = [...new Set(["buy", "sell", "swap", "send", "receive"].map((k) => routes[k]).filter((r) => r && !r.ok).map((r) => r.reason))];
  return [routes.info, ...reasons].filter(Boolean).join(" ");
}
// $MISSION detail/chart windows: Buy (STON.fi) is on, so the note under the buttons lists only selling and sends.
function wdNoteFor(a, routes) {
  if (a && a.symbol === "MISSION") return [...new Set([routes.sell, routes.send].filter((r) => r && !r.ok).map((r) => r.reason))].join(" ");
  return actNote(routes);
}
// The swap sheet tells assets apart by id: ETH on Base is "ETH@base" (same symbol as ETH on Ethereum).
const swId = (x) => (x.native && x.chain === "base" ? x.symbol + "@base" : x.symbol);
function swapAssetList() {
  const v = walletView; if (!v) return [];
  const out = [];
  for (const n of v.natives || []) if (n.chain === "bsc" || n.chain === "eth" || n.chain === "base") out.push({ symbol: n.symbol, chain: n.chain, native: true, address: null, decimals: 18, qty: n.qty, priceUsd: n.priceUsd });
  for (const t of v.tokens || []) {
    if (t.tradeChain !== "bsc" && t.tradeChain !== "eth" && t.tradeChain !== "base") continue;
    const net = (t.networks || []).find((x) => x.chain === t.tradeChain);
    if (net && net.address) out.push({ symbol: t.symbol, chain: t.tradeChain, native: false, address: net.address, decimals: t.decimals, qty: net.qty, priceUsd: t.priceUsd });
  }
  for (const x of out) x.id = swId(x);
  return out;
}
function sendAssetList() {
  const v = walletView; if (!v) return [];
  const out = [];
  for (const n of v.natives || []) if ((n.chain === "bsc" || n.chain === "eth") && Number(n.qty) > 0) out.push({ symbol: n.symbol, chain: n.chain, native: true, address: null, decimals: 18, qty: n.qty, priceUsd: n.priceUsd });
  for (const t of v.tokens || []) for (const net of t.networks || []) {
    if (!SEND_CHAIN_KEYS.includes(net.chain) || !net.supported || net.sendable === false || !net.address || !(Number(net.qty) > 0) || t.symbol === "CBBTC") continue;   // sendable:false = receive-and-track only (PEPE on BSC)
    out.push({ symbol: t.symbol, chain: net.chain, native: false, address: net.address, decimals: t.decimals, qty: net.qty, priceUsd: t.priceUsd });
  }
  if (v.solAddress && v.solSend && v.solSend.ready) {
    for (const n of v.natives || []) if (n.chain === "solana" && Number(n.qty) > SOL_RESERVE) out.push({ symbol: n.symbol, chain: "solana", native: true, address: null, decimals: 9, qty: n.qty, priceUsd: n.priceUsd });
    for (const t of v.tokens || []) for (const net of t.networks || []) {
      if (net.chain !== "solana" || t.tradeChain !== "solana" || !net.address || !(Number(net.qty) > 0)) continue;
      out.push({ symbol: t.symbol, chain: "solana", native: false, address: net.address, decimals: t.decimals, qty: net.qty, priceUsd: t.priceUsd });
    }
  }
  const xh = xrpHotView;
  if (xh && xh.address && xh.sendEnabled && Number(xh.qty) > 0) out.push({ symbol: "XRP", chain: "xrpl", native: true, address: null, decimals: 6, qty: Number(xh.qty), priceUsd: Number(xh.priceUsd) || 0 });
  return out;
}
function walletRoutes(a, chain) {
  const v = walletView || {};
  const no = (reason) => ({ ok: false, reason });
  const ready = !!(v.setup && v.setup.ready);
  const yes = { ok: true };
  const recvFor = (c) => {
    if (c === "solana") return v.solAddress ? yes : no("Solana wallet not set up yet.");
    if (c === "bitcoin" || c === "btc") return selfCustodyBtcEntry() ? yes : no("Add a Bitcoin address in Security.");
    if (c === "doge") return dogeView && dogeView.address ? yes : no("The Dogecoin address didn't load. Tap refresh to try again.");
    if (c === "ton") return tonView && tonView.address ? yes : no(TON_NO_WALLET);
    if (c === "xrpl") return xrpHotView && xrpHotView.address ? yes : no("The XRP Hot Wallet address didn't load. Tap refresh to try again.");
    return v.address ? yes : no("The wallet address isn't set up yet.");
  };
  if (isTonAsset(a)) {   // TON and $MISSION: Receive works once there is a TON wallet; $MISSION Buy (STON.fi, pays TON) opens its sheet; nothing else moves or trades
    const m = no(`${a.symbol === "TON" ? "TON" : "MISSION"} trading isn't turned on yet.`);
    const buy = a.symbol === "MISSION" ? missionBuyRoute() : m;
    return { buy, sell: a.symbol === "MISSION" ? no("Selling MISSION isn't turned on yet.") : m, swap: m, send: no(`${a.symbol === "TON" ? "TON" : "MISSION"} sends aren't turned on yet.`), receive: recvFor("ton") };
  }
  if (a.symbol === "BABYDOGE" && chain === "ton") {   // BabyDoge on TON: view only (balance, value, cost basis, history); Receive to the TON wallet; nothing moves or trades it
    const m = no("BabyDoge trading on TON isn't turned on yet.");
    return { buy: m, sell: m, swap: m, send: no("BabyDoge sends on TON aren't turned on yet."), receive: recvFor("ton") };
  }
  if (a.symbol === "USDC") {   // USDC on Ethereum: held and received only; no trade route and no send route yet
    const m = no("USDC trading isn't turned on yet.");
    return { buy: m, sell: m, swap: m, send: no("USDC sends aren't turned on yet."), receive: recvFor("eth") };
  }
  if (a.native && a.chain === "xrpl") {   // XRP Hot Wallet: Receive and Send (Worker-signed, 2FA-approved); no XRP trading
    const m = no("XRP trading isn't turned on yet.");
    return { buy: m, sell: m, swap: m, send: xrpSendRoute(), receive: recvFor("xrpl") };
  }
  if (a.native && a.chain === "doge") {   // Dogecoin is view-only: Receive works, everything that moves or trades coins is off
    const m = no("Dogecoin trading isn't turned on yet.");
    return { buy: m, sell: m, swap: m, send: no("Dogecoin sends aren't turned on yet."), receive: recvFor("doge") };
  }
  if (a.native && a.chain === "solana") { const m = no(SOL_NO_ROUTE); return { buy: m, sell: m, swap: m, send: solSendRoute(a.symbol, a.qty), receive: recvFor("solana") }; }
  if (!ready) {
    const m = (v.setup && v.setup.message) || WALLET_SETUP_MSG;
    const recvChain = a.native ? a.chain : (chain || a.tradeChain);
    const solNet = !a.native && recvChain === "solana" ? (a.networks || []).find((n) => n.chain === "solana") : null;
    return { buy: no(m), sell: no(m), swap: no(m), send: solNet && a.tradeChain === "solana" ? solSendRoute(a.symbol, solNet.qty) : no(m), receive: recvFor(recvChain === "solana" ? "solana" : "evm") };
  }
  if (a.native) {
    if (a.chain === "bitcoin" || a.chain === "btc") { const m = no("Bitcoin sends coming after you add your key"); return { buy: thorBuyRoute(), sell: m, swap: m, send: m, receive: recvFor("bitcoin") }; }
    const nc = a.perChain && chain && a.perChain[chain] ? chain : a.chain;          // ETH is held on Ethereum and on Base: use the network picked in the detail
    if (nc !== "bsc" && nc !== "eth" && nc !== "base") { const m = no(SOL_NO_ROUTE); return { buy: m, sell: m, swap: m, send: m, receive: recvFor(a.chain) }; }
    const ci = CHAIN_INFO[nc];
    const partners = swapAssetList().filter((x) => !x.native && x.chain === nc).map((x) => symLabel(x.symbol));
    const qtyHere = a.perChain ? (a.perChain[nc] || {}).qty : a.qty;
    const held = Number(qtyHere) > 0;
    const send = nc === "base" ? no("Sending ETH from the Base network isn't available yet.") : (held ? yes : no(`You don't hold any ${a.symbol} to send.`));
    return { buy: yes, sell: yes, swap: yes, send, receive: recvFor(nc),
      info: `${a.symbol} trades as a swap with ${partners.join(" or ")} on ${ci.dex}${nc === "base" ? " V3 (Base)" : ""}.` };
  }
  const tc = a.tradeChain;
  const trade = tc === "bsc" || tc === "eth" || tc === "base"
    ? (chain === tc || !chain ? yes : no(`No trade route on ${CHAIN_INFO[chain] ? CHAIN_INFO[chain].label : chain}: ${a.symbol} trades on ${CHAIN_INFO[tc].label}.`))
    : no(`No trade route: ${a.symbol} is on Solana, and there's no Solana swap route.`);
  let send;
  const net = (a.networks || []).find((n) => n.chain === chain);
  if (a.symbol === "CBBTC") send = no("Sending cbBTC from this wallet isn't available yet.");
  else if (chain === "solana") send = tc === "solana" && net ? solSendRoute(a.symbol, net.qty) : no(`${a.symbol} can't be sent on Solana from this wallet.`);
  else if (!SEND_CHAIN_KEYS.includes(chain) || !net || !net.supported) send = no(`${a.symbol} can't be sent on that network from this wallet.`);
  else if (!(Number(net.qty) > 0)) send = no(`You don't hold any ${a.symbol} on ${CHAIN_INFO[chain].label}.`);
  else send = yes;
  return { buy: trade, sell: trade, swap: trade, send, receive: recvFor(chain || tc) };
}

/* ------------------------------ amounts, public RPC reads, address checks ------------------------------ */
function parseUnitsStr(str, dec) {
  const s = String(str || "").trim();
  if (!/^\d*\.?\d*$/.test(s) || s === "" || s === ".") return null;
  const [i, f = ""] = s.split(".");
  if (f.length > dec) return null;
  return BigInt(i || "0") * 10n ** BigInt(dec) + BigInt((f + "0".repeat(dec)).slice(0, dec) || "0");
}
function formatUnitsStr(big, dec, maxDp = 8) {
  const neg = big < 0n; if (neg) big = -big;
  const base = 10n ** BigInt(dec);
  const i = big / base; let f = (big % base).toString().padStart(dec, "0").slice(0, maxDp).replace(/0+$/, "");
  return (neg ? "-" : "") + i.toLocaleString("en-US") + (f ? "." + f : "");
}
function fmtCoins(n, max = 6) {
  const x = Number(n); if (!Number.isFinite(x)) return "—";
  return x.toLocaleString("en-US", { maximumFractionDigits: x >= 1000 ? 0 : x >= 1 ? 4 : max });
}
async function publicRpc(chain, method, params) {
  const urls = (CHAIN_INFO[chain] || {}).rpcs || [];
  const one = async (url) => {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 6000);
    try {
      const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: ctrl.signal });
      const d = await r.json();
      if (d.error) { const e = new Error(String(d.error.message || "rpc_error")); e.rpc = true; throw e; }
      return d.result;
    } finally { clearTimeout(t); }
  };
  try { return await Promise.any(urls.map(one)); }
  catch (agg) { const e = new Error((agg && agg.errors && agg.errors.find((x) => x && x.rpc)?.message) || "rpc_unavailable"); throw e; }
}
const hex32 = (h) => String(h).replace(/^0x/, "").toLowerCase().padStart(64, "0");
async function routerAmountsOut(chain, router, amountIn, path) {
  const data = "0xd06ca61f" + hex32(amountIn.toString(16)) + hex32("40") + hex32("2") + hex32(path[0]) + hex32(path[1]);
  const out = await publicRpc(chain, "eth_call", [{ to: router, data }, "latest"]);
  const h = String(out || "").replace(/^0x/, "");
  if (h.length < 64 * 4) throw new Error("no_quote");
  return BigInt("0x" + h.slice(-64));
}

// Uniswap V3 QuoterV2.quoteExactInputSingle((tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96)) via eth_call; returns the best fee tier.
const V3_QUOTE_SELECTOR = "0xc6a5026a";
async function v3QuoteBest(tokenIn, tokenOut, amountIn, b) {
  if (!b || !b.quoter) throw new Error("no_quoter");
  const tiers = await Promise.all((b.fees || [500]).map(async (fee) => {
    try {
      const data = V3_QUOTE_SELECTOR + hex32(tokenIn) + hex32(tokenOut) + hex32(amountIn.toString(16)) + hex32(fee.toString(16)) + hex32("0");
      const out = await publicRpc("base", "eth_call", [{ to: b.quoter, data }, "latest"]);
      const h = String(out || "").replace(/^0x/, "");
      if (h.length < 64) return null;
      const amt = BigInt("0x" + h.slice(0, 64));
      return amt > 0n ? { fee, out: amt } : null;
    } catch { return null; }              // no pool at that tier
  }));
  const ok = tiers.filter(Boolean).sort((x, y) => (y.out > x.out ? 1 : y.out < x.out ? -1 : 0));
  if (!ok.length) throw new Error("no_quote");
  return ok[0];
}

// Keccak-256 (for EIP-55 address checksums). Verified against known vectors in the headless tests.
const KECCAK_RC = (() => {
  const out = []; let R = 1;
  const rc = (t) => { if (t % 255 === 0) return 1; let r = 1; for (let i = 1; i <= t % 255; i++) { r <<= 1; if (r & 0x100) r ^= 0x171; } return r & 1; };
  for (let ir = 0; ir < 24; ir++) { let c = 0n; for (let j = 0; j < 7; j++) if (rc(j + 7 * ir)) c |= 1n << BigInt((1 << j) - 1); out.push(c); }
  return out;
})();
const KECCAK_ROT = [[0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61], [28, 55, 25, 21, 56], [27, 20, 39, 8, 14]];
function keccak256Hex(bytes) {
  const M = (1n << 64n) - 1n, rotl = (v, n) => n === 0 ? v : ((v << BigInt(n)) | (v >> BigInt(64 - n))) & M;
  const st = new Array(25).fill(0n), rate = 136;
  const padded = new Uint8Array(Math.ceil((bytes.length + 1) / rate) * rate); padded.set(bytes); padded[bytes.length] ^= 0x01; padded[padded.length - 1] ^= 0x80;
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) { let v = 0n; for (let b = 7; b >= 0; b--) v = (v << 8n) | BigInt(padded[off + i * 8 + b]); st[i] ^= v; }
    for (let r = 0; r < 24; r++) {
      const C = [0, 1, 2, 3, 4].map((x) => st[x] ^ st[x + 5] ^ st[x + 10] ^ st[x + 15] ^ st[x + 20]);
      for (let x = 0; x < 5; x++) { const D = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1); for (let y = 0; y < 5; y++) st[x + 5 * y] ^= D; }
      const B = new Array(25).fill(0n);
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(st[x + 5 * y], KECCAK_ROT[x][y]);
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) st[x + 5 * y] = B[x + 5 * y] ^ ((~B[(x + 1) % 5 + 5 * y] & M) & B[(x + 2) % 5 + 5 * y]);
      st[0] ^= KECCAK_RC[r];
    }
  }
  let hex = "";
  for (let i = 0; i < 4; i++) { let v = st[i]; for (let b = 0; b < 8; b++) { hex += Number(v & 0xffn).toString(16).padStart(2, "0"); v >>= 8n; } }
  return hex;
}
function toChecksumAddress(addr) {
  const a = addr.toLowerCase().replace(/^0x/, "");
  const h = keccak256Hex(new TextEncoder().encode(a));
  let out = "0x"; for (let i = 0; i < 40; i++) out += parseInt(h[i], 16) >= 8 ? a[i].toUpperCase() : a[i];
  return out;
}
// Returns {address} (checksummed) or {error}. chain picks the wording for wrong-network pastes.
function checkEvmRecipient(raw, chain) {
  const a = String(raw || "").trim();
  const label = (CHAIN_INFO[chain] || {}).label || "this network";
  if (!a) return {};
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a) && !/^0x/i.test(a)) return { error: `That looks like a Solana address. ${label} needs an 0x address.` };
  if (/^(bc1|tb1)/i.test(a) || /^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(a)) return { error: `That looks like a Bitcoin address. ${label} needs an 0x address.` };
  if (/^(EQ|UQ)[\w-]{40,}$/.test(a)) return { error: `That looks like a TON address. ${label} needs an 0x address.` };
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) return { error: `That isn't a valid ${label} address (0x followed by 40 hex characters).` };
  const body = a.slice(2);
  const mixed = body !== body.toLowerCase() && body !== body.toUpperCase();
  const cs = toChecksumAddress(a);
  if (mixed && cs !== a) return { error: "The address checksum doesn't match. Check it for typos." };
  return { address: cs };
}
// Solana recipient: base58 public key (32 bytes), never an 0x address. The server re-checks on-curve, programs and the mint.
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58len(s) { const out = []; for (const c of s) { let v = B58.indexOf(c); if (v < 0) return -1; for (let i = 0; i < out.length; i++) { const x = out[i] * 58 + v; out[i] = x & 0xff; v = x >> 8; } while (v > 0) { out.push(v & 0xff); v >>= 8; } } let z = 0; for (const c of s) { if (c === "1") z++; else break; } return out.length + z; }
function checkSolRecipient(raw) {
  const a = String(raw || "").trim();
  if (!a) return {};
  if (/^0x[0-9a-fA-F]{40}$/.test(a)) return { error: "That's an 0x (EVM) address. Solana needs a Solana address." };
  if (/^(bc1|tb1)/i.test(a)) return { error: "That looks like a Bitcoin address. Solana needs a Solana address." };
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a) || b58len(a) !== 32) return { error: "That isn't a valid Solana address." };
  return { address: a };
}
const fmtLeft = (ms) => {
  const m = Math.max(0, Math.ceil(ms / 60000)); const h = Math.floor(m / 60);
  return h >= 1 ? `${h}h ${m % 60}m` : `${m % 60}m`;
};
let serverSkewMs = 0;
const nowMs = () => Date.now() + serverSkewMs;
function allowEntries(chain) {
  const list = (walletView && walletView.allowlist) || [];
  return list.filter((e) => (!chain || e.chain === chain) && !requestSenders.has(String(e.address || "").toLowerCase())).map((e) => ({ ...e, left: Date.parse(e.usableAt) - nowMs() }));
}

const feeUsd = (n) => (Number(n) < 0.01 ? "$" + Number(n).toFixed(4) : money(Number(n)));
const usdSmall = (n) => (Number(n) > 0 && Number(n) < 1 ? "$" + Number(n).toFixed(4).replace(/0+$/, "").replace(/\.$/, "") : money(Number(n)));

/* ------------------------------ order list (buy / sell / swap / send) ------------------------------ */
function orderTitle(o) {
  if (o.purpose === "transfer_to_robinhood") return `Transfer to Robinhood: ${fmtCoins(o.amount)} ${o.symbol}`;
  if (o.side === "send" && o.chain === "xrpl") return `Send ${fmtCoins(o.amount)} XRP to ${o.to === XRP_VAULT_ADDRESS ? XRP_LABEL.vault : shortAddr(o.to)}${o.destinationTag ? ` (tag ${o.destinationTag})` : ""}`;
  if (o.side === "send") return `Send ${fmtCoins(o.amount)} ${o.symbol} to ${shortAddr(o.to)}`;
  const nat = (CHAIN_INFO[o.chain] || {}).native || "";
  if (o.kind === "thorchain") return `Buy ${money(Number(o.usdEstimate) || Number(o.amount) || 0)} BTC with ${nat} · THORChain`;
  if (o.kind === "stonfi") return `Buy ${money(Number(o.usdEstimate) || Number(o.amount) || 0)} MISSION with TON · STON.fi`;
  if (o.kind === "swap") return o.side === "buy" ? `Swap ${nat} → ${symLabel(o.symbol)}` : `Swap ${symLabel(o.symbol)} → ${nat}`;
  return `${o.side === "buy" ? "Buy" : "Sell"} ${money(Number(o.usdEstimate) || Number(o.amount) || 0)} ${symLabel(o.symbol)}`;
}
// $MISSION buy requests: plain-English status for the Buy MISSION sheet (never the raw "http_429" text).
const MB_OPEN_STATES = ["awaiting_approval", "approved", "executing", "checking", "submitted"];
function stonfiMsg(o) {
  const m = String(o.message || "");
  const sentTx = (o.txs || []).some((t) => t && (t.status === "sent" || t.hash));
  if (o.status === "failed" && o.execution && o.execution.final === "expired") return m;   // the Worker's own plain sentence: didn't go through, nothing sent, request again
  if (o.status === "failed") {
    const http = /^http_(\d{3})\b/.exec(m);
    const tail = sentTx ? " Check the transaction link before trying again." : " Nothing was sent.";
    if (http && !sentTx) return http[1] === "429" ? "Didn't go through: the TON network was busy (rate limited), so the buy was never accepted. Nothing was sent and no TON moved. Request it again." : `Didn't go through: a TON network service returned an error (HTTP ${http[1]}). Nothing was sent and no TON moved. Request it again.`;
    if (http) return `Failed: a TON network service returned an error (HTTP ${http[1]}).` + tail;
    return m ? `Failed: ${m.replace(/^Failed:\s*/i, "")}${/[.!?]$/.test(m) ? "" : "."}${tail}` : "Failed." + tail;
  }
  if (o.status === "unconfirmed") return m || "Not confirmed: the TON wallet couldn't be read. It won't be sent or retried. Check your wallet before requesting again.";
  if (o.status === "confirmed") return o.filledQty != null ? `Received ${fmtCoins(o.filledQty)} MISSION in your TON wallet.` : (m || "Confirmed.");
  if (o.status === "submitted") return m || "Sent to STON.fi; waiting for the MISSION to arrive.";
  return m;
}
function stonfiStatus(o) {
  if (o.status === "failed" && o.execution && o.execution.final === "expired") return ["Didn't go through", "bad"];
  if (o.status === "failed" && /^http_\d{3}\b/.test(String(o.message || "")) && !(o.txs || []).some((t) => t && (t.status === "sent" || t.hash))) return ["Didn't go through", "bad"];
  const retrying = !!(o.execution && o.execution.nextRetryAt);   // the Worker is retrying it by itself after a busy TON data service
  if (o.status === "unconfirmed") return ["Not confirmed, no send seen", "bad"];   // final: the check window ran out while the TON services stayed rate limited
  if (o.status === "checking") return ["Checking if it went out…", "wait"];   // signed, the network's answer was unclear: the Worker reads the chain, never resends
  if (o.status === "approved" && o.execution && o.execution.unsent) return retrying && o.execution.nextKind !== "expire" ? ["Approved with 2FA, retrying…", "prog"] : ["Approved with 2FA, not sent yet", "wait"];
  if (o.status === "awaiting_approval") return apState(o) === "active" ? [retrying ? "Approved with 2FA, retrying…" : "Approved with 2FA, buying…", "prog"] : null;
  if (o.status === "approved" || o.status === "executing") return ["Approved with 2FA, buying…", "prog"];
  if (o.status === "submitted") return ["Sent, waiting for MISSION…", "wait"];
  return null;
}
// XRP sends: plain-English status row (approved, sending, done, didn't go through, failed).
function xrpSendStatus(o) {
  if (o.status === "confirmed") return ["Done, sent", "ok"];
  if (o.status === "submitted" || o.status === "executing") return ["Sending…", "prog"];
  if (o.status === "failed" && o.xrp && o.xrp.final === "expired") return ["Didn't go through", "bad"];
  if (o.status === "failed") return ["Failed, not sent", "bad"];
  if (o.status === "rejected") return ["Didn't send", "bad"];
  return null;
}
function fillOrderList(ul, orders) {
  ul.replaceChildren();
  for (const o of orders) {
    const li = document.createElement("li");
    const main = el("div", "o-main"); main.append(el("b", null, orderTitle(o)), el("span", "tag", (o.chain || "").toUpperCase()));
    const right = el("div", "o-right");
    let [label, cls] = WALLET_STATUS[o.status] || [o.status, "off"];
    const held = o.hold && o.status === "awaiting_approval" && Date.parse(o.hold.until) > nowMs();
    if (held) { label = `On hold · ${fmtLeft(Date.parse(o.hold.until) - nowMs())} left`; cls = "wait"; }
    if (o.kind === "stonfi") { const sf = stonfiStatus(o); if (sf) [label, cls] = sf; }
    if (o.side === "send" && o.chain === "xrpl") { const xs = xrpSendStatus(o); if (xs) [label, cls] = xs; }
    right.append(el("span", "ost " + cls, label));
    if (o.status === "awaiting_approval") {
      const ap = apState(o);
      if (ap === "active" && o.kind !== "stonfi") { label = o.chain === "xrpl" ? (o.message && /^Not sent yet/.test(o.message) ? "Approved with 2FA, not sent yet" : "Approved with 2FA, sending…") : "Approved with 2FA"; cls = "prog"; }
      right.querySelector(".ost").className = "ost " + cls; right.querySelector(".ost").textContent = label;
      if (!held) right.append(approveBtn("wallet", o));
      const c = document.createElement("button"); c.type = "button"; c.className = "o-cancel"; c.dataset.wcancel = o.id; c.textContent = "Reject"; right.append(c);
    }
    const bits = [formatEt(o.createdAt).replace(/^Updated /, "")];
    if (o.status === "awaiting_approval") { const t = apNote(o); if (t) bits.push(t); }
    if (o.side === "send" && o.usdEstimate != null) bits.push(`≈ ${money(o.usdEstimate)}`);
    if (o.gasEstimate && o.gasEstimate.usd != null) bits.push(`est. gas ${o.kind === "thorchain" ? feeUsd(o.gasEstimate.usd) : money(o.gasEstimate.usd)}`);
    if (held) bits.push(`over your ${money(o.hold.thresholdUsd)} daily threshold; can't be approved until ${formatEt(o.hold.until).replace(/^Updated /, "")}`);
    const swap = (o.txs || []).find((t) => t.kind === "swap");
    if (swap) bits.push("tx " + shortAddr(swap.hash));
    const sent = (o.txs || []).find((t) => t.kind === "send" && t.hash);
    const thorDep = o.kind === "thorchain" ? (o.txs || []).find((t) => t.kind === "thor_deposit" && t.hash) : null;
    const btcOut = o.kind === "thorchain" ? (o.txs || []).find((t) => t.kind === "btc_out" && t.hash) : null;
    if (o.kind === "thorchain") {
      const q = o.quote || {};
      if (o.filledQty != null) bits.push(`got ${btcQty(o.filledQty)} BTC`);
      else if (q.expectedOut != null) bits.push(`≈ ${btcQty(q.expectedOut)} BTC`);
      if (o.to) bits.push(`to ${shortAddr(o.to)}`);
    }
    if (o.kind === "stonfi") { const sm = stonfiMsg(o); if (sm) bits.push(sm); }
    else if (o.message && !(sent && o.status === "confirmed") && !(o.kind === "thorchain" && o.status === "confirmed")) bits.push(o.message);
    const meta = el("div", "o-meta", bits.join(" · "));
    if (thorDep) {
      const link = (href, text) => { const a = document.createElement("a"); a.href = href; a.target = "_blank"; a.rel = "noopener"; a.className = "addr-text"; a.textContent = text; return a; };
      const scan = o.chain === "eth" ? "Etherscan" : "BscScan";
      meta.append(document.createTextNode(" · "), link(thorDep.explorer || ((CHAIN_INFO[o.chain] || {}).explorer || "") + thorDep.hash, `${scan} ↗`));
      meta.append(document.createTextNode(" · "), link(thorDep.tracker || "https://track.thorchain.org/" + String(thorDep.hash).replace(/^0x/, ""), "THORChain tracker ↗"));
      if (btcOut) meta.append(document.createTextNode(" · "), link(btcOut.explorer || "https://mempool.space/tx/" + btcOut.hash, "BTC tx ↗"));
    }
    const tonTx = o.kind === "stonfi" ? (o.txs || []).find((t) => t && /^https:\/\/tonviewer\.com\//.test(String(t.url || ""))) : null;
    if (tonTx) { const a = document.createElement("a"); a.href = tonTx.url; a.target = "_blank"; a.rel = "noopener"; a.className = "addr-text"; a.textContent = "Tonviewer ↗"; meta.append(document.createTextNode(" · "), a); }
    if (sent) {
      const a = document.createElement("a"); a.href = sent.explorer || ((CHAIN_INFO[o.chain] || {}).explorer || "") + sent.hash; a.target = "_blank"; a.rel = "noopener";
      a.className = "addr-text"; a.textContent = o.chain === "xrpl" ? `TXID ${shortAddr(sent.hash)} · XRPSCAN ↗` : `Signature ${shortAddr(sent.hash)} · Solscan ↗`;
      meta.append(document.createTextNode(bits.length ? " · " : ""), a);
    }
    li.append(main, right, meta);
    ul.append(li);
  }
}
function cancelWalletOrder(ul) {
  ul.addEventListener("click", async (e) => {
    const b = e.target.closest("button[data-wcancel]");
    if (!b) return;
    b.disabled = true;
    try { await fetch(API + "/wallet/orders/" + encodeURIComponent(b.dataset.wcancel) + "/cancel", { method: "POST", headers: await authHeaders() }); } catch { /* ignore */ }
    await loadWalletOrders();
    renderSwapOrders(); renderSendOrders(); renderThorOrders();
  });
}
function openSheet(id, focusId) {
  $(id).hidden = false; document.body.classList.add("cm-lock");
  const o = document.activeElement; if (focusId) $(focusId).focus({ preventScroll: true });
  return o;
}
function closeSheet(id) {
  $(id).hidden = true;
  if (document.querySelectorAll(".cm-backdrop:not([hidden])").length === 0) document.body.classList.remove("cm-lock");
}

/* ------------------------------ Swap sheet (DEX quote; creates an approval request only) ------------------------------ */
const sw = { open: false, from: null, to: null, seq: 0, busy: false, quote: null, timer: 0, opener: null };
function swapPair(fromId) {
  const list = swapAssetList(); const f = list.find((x) => x.id === fromId); if (!f) return [];
  return list.filter((x) => x.chain === f.chain && x.native !== f.native);
}
function openSwap(sym, side, chain) {
  const list = swapAssetList(); const a = list.find((x) => x.symbol === sym && (!chain || x.chain === chain));
  if (!a) return;
  const partner = list.find((x) => !x.native && x.chain === a.chain && Number(x.qty) > 0) || list.find((x) => !x.native && x.chain === a.chain);
  let from = a, to;
  if (a.native) { to = partner; if (side === "buy") { from = partner; to = a; } }
  else to = list.find((x) => x.native && x.chain === a.chain);
  if (!from || !to) return;
  Object.assign(sw, { open: true, from: from.id, to: to.id, quote: null, busy: false });
  $("sw-amount").value = ""; $("sw-msg").hidden = true;
  swFillSelects(); swRender(); loadWalletOrders().then(renderSwapOrders);
  sw.opener = openSheet("sw", "sw-close");
}
function closeSwap() { if (!sw.open) return; sw.open = false; sw.seq++; closeSheet("sw"); if (sw.opener && sw.opener.focus) { try { sw.opener.focus({ preventScroll: true }); } catch { /* gone */ } } }
function swFillSelects() {
  const list = swapAssetList();
  const fs = $("sw-from"); fs.replaceChildren();
  for (const x of list) { const o = document.createElement("option"); o.value = x.id; o.textContent = `${symLabel(x.symbol)} · ${CHAIN_INFO[x.chain].label}`; fs.append(o); }
  fs.value = sw.from;
  const ts = $("sw-to"); ts.replaceChildren();
  for (const x of swapPair(sw.from)) { const o = document.createElement("option"); o.value = x.id; o.textContent = `${symLabel(x.symbol)} · ${CHAIN_INFO[x.chain].label}`; ts.append(o); }
  if (!swapPair(sw.from).some((x) => x.id === sw.to)) sw.to = (swapPair(sw.from)[0] || {}).id;
  ts.value = sw.to;
}
function swCheck() {
  const list = swapAssetList(); const f = list.find((x) => x.id === sw.from), t = list.find((x) => x.id === sw.to);
  const v = walletView || {}, caps = v.caps || {};
  if (!f || !t) return { err: "Pick a supported pair." };
  const raw = $("sw-amount").value.trim();
  if (!raw) return { empty: true, f, t };
  const base = parseUnitsStr(raw, f.decimals);
  if (base == null || base <= 0n) return { err: f.decimals && /\./.test(raw) && raw.split(".")[1].length > f.decimals ? `${f.symbol} has at most ${f.decimals} decimals.` : "Enter an amount like 0.01.", f, t };
  const nat = CHAIN_INFO[f.chain].native;
  const reserve = gasReserveFor(caps, f.chain);
  const bal = parseUnitsStr(String(f.qty == null ? 0 : Number(f.qty).toFixed(Math.min(f.decimals, 18))), f.decimals) || 0n;
  if (f.native) {
    const keep = parseUnitsStr(reserve.toFixed(8), 18) || 0n;
    if (base > bal - keep) return { err: `Keep ${reserve} ${nat} for gas. You can swap up to ${bal > keep ? formatUnitsStr(bal - keep, 18, 6) : "0"} ${nat}.`, f, t };
  } else if (base > bal) return { err: `You only have ${fmtCoins(f.qty, f.decimals === 8 ? 8 : 6)} ${symLabel(f.symbol)}.`, f, t };
  const usd = Number(raw) * Number(f.priceUsd);
  if (!(usd > 0)) return { err: "No price for that asset right now. Try again.", f, t };
  if (usd < 1) return { err: `Minimum is $1 (this is about ${money(usd)}).`, f, t, usd };
  if (usd > Number(caps.maxTradeUsd || 25) + 0.005) return { err: `Over the ${money(caps.maxTradeUsd || 25)} per-swap limit (this is about ${money(usd)}).`, f, t, usd };
  const left = caps.remainingTodayUsd;
  if (left != null && usd > Number(left) + 0.005) return { err: `Over today's limit: ${money(left)} left of ${money(caps.maxDailyUsd || 50)}.`, f, t, usd };
  return { ok: true, f, t, base, usd, raw, nat, reserve };
}
function swRender() {
  const c = swCheck(); const f = c.f, t = c.t;
  const v = walletView || {}, caps = v.caps || {};
  const ci = f ? CHAIN_INFO[f.chain] : null;
  $("sw-sub").textContent = ci ? `${ci.dex} on ${ci.label}` : "";
  if (f) {
    const nat = ci.native, reserve = gasReserveFor(caps, f.chain);
    $("sw-bal").textContent = `Balance: ${fmtCoins(f.qty, f.decimals === 8 ? 8 : 6)} ${symLabel(f.symbol)}` + (f.native ? ` · keeps ${reserve} ${nat} for gas` : "");
    $("sw-reserve").textContent = `${reserve} ${nat}`;
    $("sw-slip").textContent = `${caps.slippagePct != null ? caps.slippagePct : 3}%`;
  }
  const lim = `Max ${money(caps.maxTradeUsd || 25)} per swap · ${money(caps.remainingTodayUsd ?? caps.maxDailyUsd ?? 50)} left today of ${money(caps.maxDailyUsd || 50)}`;
  const capsEl = $("sw-caps");
  capsEl.classList.toggle("err", !!c.err);
  capsEl.textContent = c.err || ((c.usd ? `≈ ${money(c.usd)} · ` : "") + lim);
  const ready = !!(c.ok && sw.quote && sw.quote.key === swKey(c) && sw.quote.out != null) && !sw.busy;
  $("sw-submit").disabled = !ready;
  if (!c.ok) { sw.quote = null; swShowQuote(null, c); }
  else swQueueQuote(c);
}
const swKey = (c) => `${c.f && c.f.id}>${c.t && c.t.id}:${c.raw}`;
function swShowQuote(q, c) {
  const caps = (walletView || {}).caps || {};
  if (!q || q.out == null) {
    $("sw-out").textContent = q && q.error ? "—" : (c && c.ok ? "Getting a live quote…" : "—"); $("sw-min").textContent = "—"; $("sw-rate").textContent = q && q.error ? q.error : "";
    return;
  }
  const slipBps = BigInt(Math.round((caps.slippagePct != null ? caps.slippagePct : 3) * 100));
  const min = q.out * (10000n - slipBps) / 10000n;
  const td = c.t.decimals;
  const tdp = td === 8 ? 8 : 6, tsym = symLabel(c.t.symbol);
  $("sw-out").textContent = `≈ ${formatUnitsStr(q.out, td, tdp)} ${tsym}`;
  $("sw-min").textContent = `${formatUnitsStr(min, td, tdp)} ${tsym}`;
  const perOne = q.unit != null ? `1 ${symLabel(c.f.symbol)} ≈ ${formatUnitsStr(q.unit, td, tdp)} ${tsym} · ` : "";
  $("sw-rate").textContent = c.f.chain === "base"
    ? `${perOne}live Uniswap V3 quote on Base${q.fee ? ` (${q.fee / 10000}% pool fee, best of the fee tiers)` : ""} via public RPC. Network fee is a few cents.`
    : `${perOne}live ${CHAIN_INFO[c.f.chain].dex} V2 router quote (getAmountsOut via public RPC).`;
}
function swQueueQuote(c) {
  clearTimeout(sw.timer);
  const key = swKey(c);
  if (sw.quote && sw.quote.key === key && sw.quote.out != null) { swShowQuote(sw.quote, c); $("sw-submit").disabled = sw.busy; return; }
  swShowQuote(null, c);
  $("sw-submit").disabled = true;
  const mine = ++sw.seq;
  sw.timer = setTimeout(async () => {
    try {
      const ci = CHAIN_INFO[c.f.chain], router = ((walletView || {}).routers || {})[c.f.chain];
      if (!router) throw new Error("no_router");
      const path = c.f.native ? [ci.wrapped, c.t.address] : [c.f.address, ci.wrapped];
      let out, unit = null, fee = null;
      if (c.f.chain === "base") {        // Uniswap V3: QuoterV2 across the fee tiers the Worker also uses; keep the best
        const b = (walletView || {}).base || {};
        const best = await v3QuoteBest(path[0], path[1], c.base, b);
        out = best.out; fee = best.fee;
        try { unit = (await v3QuoteBest(path[0], path[1], 10n ** BigInt(c.f.decimals), { ...b, fees: [best.fee] })).out; } catch { /* optional */ }
      } else {
        out = await routerAmountsOut(c.f.chain, router, c.base, path);
        try { unit = await routerAmountsOut(c.f.chain, router, 10n ** BigInt(c.f.decimals), path); } catch { /* optional */ }
      }
      if (mine !== sw.seq || !sw.open) return;
      if (out <= 0n) throw new Error("zero");
      sw.quote = { key, out, unit, fee };
      swShowQuote(sw.quote, c); $("sw-submit").disabled = sw.busy;
    } catch {
      if (mine !== sw.seq || !sw.open) return;
      sw.quote = null; swShowQuote({ error: "Couldn't get a live quote right now. Try again in a moment." }, c); $("sw-submit").disabled = true;
    }
  }, 350);
}
function renderSwapOrders() {
  const mine = (walletOrders || []).filter((o) => o.kind === "swap").slice(0, 5);
  $("sw-orders-box").hidden = !mine.length;
  fillOrderList($("sw-orders"), mine);
}
async function submitSwap() {
  const c = swCheck();
  if (!c.ok || sw.busy || !sw.quote) return;
  const msg = $("sw-msg"); const show = (t, err) => { msg.textContent = t; msg.hidden = false; msg.classList.toggle("err", !!err); };
  sw.busy = true; $("sw-submit").disabled = true;
  const note = `Swap ${c.raw} ${symLabel(c.f.symbol)} → ${symLabel(c.t.symbol)} on ${CHAIN_INFO[c.f.chain].dex}${c.f.chain === "base" ? " V3 (Base)" : ""} (swap sheet)`;
  const body = c.f.native
    ? { symbol: c.t.symbol, side: "buy", amountType: "dollars", amount: Number(c.usd.toFixed(2)), kind: "swap", note }
    : { symbol: c.f.symbol, side: "sell", amountType: "coins", amount: Number(c.raw), kind: "swap", note };
  try {
    const r = await fetch(API + "/wallet/orders", { method: "POST", headers: { ...(await authHeaders()), "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      const p = (d.problems && d.problems[0]) || d;
      let t = WALLET_ERR[d.error] || `Couldn't create the request (${d.error || r.status}).`;
      if (d.error === "exceeds_trade_cap" && (d.max || p.max)) t += ` Max ${money(d.max || p.max)}.`;
      if (d.error === "exceeds_daily_cap" && p.remainingTodayUsd != null) t += ` ${money(p.remainingTodayUsd)} left today.`;
      show(t, true);
    } else {
      const o = d.order, gas = o.gasEstimate || {};
      walletOrders = [o, ...walletOrders.filter((x) => x.id !== o.id)];
      show(`Swap request sent for approval (Approve with 2FA below, or say yes in chat): ${orderTitle(o)} (≈ ${money(o.usdEstimate)}). Est. gas ${gas.usd != null ? money(gas.usd) : "—"}. Pending: nothing is swapped until you say yes.`);
      $("sw-amount").value = ""; sw.quote = null;
      renderSwapOrders(); loadWallet();
    }
  } catch { show("Couldn't reach the server. Try again.", true); }
  sw.busy = false; swRender();
}

/* ------------------------------ Buy BTC sheet (THORChain; creates an approval request only) ------------------------------ */
// The Worker quotes THORChain (THORNode) and locks the BTC destination to your saved self-custody address. This page never
// sends an address; it only asks for a review quote and creates a request that waits for your approval.
const tb = { open: false, chain: "bsc", seq: 0, busy: false, quote: null, timer: 0, opener: null };
function isBtcAsset(a) { return !!(a && (a.chain === "bitcoin" || a.chain === "btc")); }
function btcQty(n) { return Number.isFinite(Number(n)) ? Number(n).toFixed(8).replace(/0+$/, "").replace(/\.$/, "") : "—"; }
function thorBuyRoute() {
  const v = walletView || {};
  if (!selfCustodyBtcEntry()) return { ok: false, reason: "Add your own Bitcoin wallet address in Security first." };
  if (!(v.setup && v.setup.ready)) return { ok: false, reason: (v.setup && v.setup.message) || WALLET_SETUP_MSG };
  return { ok: true };
}
function thorFromList() {
  const v = walletView || {};
  return (v.natives || []).filter((n) => n.chain === "bsc" || n.chain === "eth").map((n) => ({ chain: n.chain, symbol: n.symbol, qty: Number(n.qty) || 0, priceUsd: Number(n.priceUsd) || 0 }));
}
function openThorBuy() {
  const list = thorFromList();
  Object.assign(tb, { open: true, chain: "bsc", quote: null, busy: false });   // BNB is the working THORChain route; ETH can be picked in the sheet
  $("tb-amount").value = ""; $("tb-msg").hidden = true;
  const fs = $("tb-from"); fs.replaceChildren();
  for (const x of [{ chain: "bsc", symbol: "BNB" }, { chain: "eth", symbol: "ETH" }]) { const o = document.createElement("option"); o.value = x.chain; o.textContent = `${x.symbol} · ${CHAIN_INFO[x.chain].label}`; fs.append(o); }
  fs.value = tb.chain;
  tbRender(); loadWalletOrders().then(renderThorOrders);
  tb.opener = openSheet("tb", "tb-close");
}
function closeThorBuy() { if (!tb.open) return; tb.open = false; tb.seq++; clearTimeout(tb.timer); closeSheet("tb"); if (tb.opener && tb.opener.focus) { try { tb.opener.focus({ preventScroll: true }); } catch { /* gone */ } } }
function tbCheck() {
  const caps = (walletView || {}).caps || {};
  const f = thorFromList().find((x) => x.chain === tb.chain) || { chain: tb.chain, symbol: CHAIN_INFO[tb.chain].native, qty: 0, priceUsd: 0 };
  const reserve = Number((caps.gasReserve || {})[f.symbol]) || 0;
  const raw = $("tb-amount").value.trim();
  if (!raw) return { empty: true, f, reserve };
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) return { err: "Enter a dollar amount like 10 or 10.50.", f, reserve };
  const usd = Number(raw);
  if (usd < 1) return { err: "Minimum is $1.", f, reserve };
  if (usd > Number(caps.maxTradeUsd || 25) + 0.005) return { err: `Over the ${money(caps.maxTradeUsd || 25)} per-trade limit.`, f, reserve };
  const left = caps.remainingTodayUsd;
  if (left != null && usd > Number(left) + 0.005) return { err: `Over today's limit: ${money(left)} left of ${money(caps.maxDailyUsd || 50)}.`, f, reserve };
  if (f.priceUsd > 0 && usd / f.priceUsd > f.qty - reserve) return { err: `Not enough ${f.symbol}: you have ${fmtCoins(f.qty)} ${f.symbol} and ${reserve} ${f.symbol} stays for gas.`, f, reserve, usd, raw };
  return { ok: true, f, reserve, usd, raw };
}
const tbKey = (c) => `${tb.chain}:${c.raw}`;
function thorProblemText(p) {
  if (!p) return "";
  if (p.error === "below_thor_minimum" && p.minUsd != null) return `Below THORChain's minimum: at least ${fmtCoins(p.minNative)} ${p.symbol} (~${money(p.minUsd)}) is needed for this swap.`;
  if (p.error === "thor_fees_too_high" && p.feeBps) return `Fees would be about ${(p.feeBps / 100).toFixed(0)}% of this amount, so it's blocked. Try a bigger amount.`;
  if ((p.error === "thor_chain_halted" || p.error === "thor_btc_halted") && p.message) return p.message;
  if (p.error === "exceeds_daily_cap" && p.remainingTodayUsd != null) return `Over today's limit: ${money(p.remainingTodayUsd)} left.`;
  if (p.error === "exceeds_trade_cap" && p.max) return `Over the ${money(p.max)} per-trade limit.`;
  if (p.error === "insufficient_native" && p.need != null) return `Not enough ${p.symbol}: this needs ${Number(p.need).toPrecision(3)} ${p.symbol} (amount + gas + gas reserve) and the wallet has ${Number(p.have).toPrecision(3)}.`;
  return WALLET_ERR[p.error] || `Can't buy right now (${p.error}).`;
}
function fmtSecs(s) {
  const n = Number(s); if (!(n > 0)) return "—";
  if (n < 90) return `~${Math.round(n)} sec`;
  if (n < 5400) return `~${Math.round(n / 60)} min`;
  return `~${(n / 3600).toFixed(1)} hr`;
}
function tbRender() {
  const c = tbCheck(), caps = (walletView || {}).caps || {};
  const e = selfCustodyBtcEntry();
  $("tb-dest").textContent = e ? shortAddr(e.address) : "—"; $("tb-dest").title = e ? e.address : "";
  $("tb-dest-label").textContent = e ? `${e.heldAt || "Your Bitcoin wallet"} · locked by the server` : "Add your Bitcoin wallet in Security";
  $("tb-bal").textContent = `Balance: ${fmtCoins(c.f.qty)} ${c.f.symbol} · keeps ${c.reserve} ${c.f.symbol} for gas`;
  $("tb-reserve").textContent = `${c.reserve} ${c.f.symbol}`;
  const lim = `Max ${money(caps.maxTradeUsd || 25)} per trade · ${money(caps.remainingTodayUsd ?? caps.maxDailyUsd ?? 50)} left today of ${money(caps.maxDailyUsd || 50)}`;
  const capsEl = $("tb-caps");
  capsEl.classList.toggle("err", !!c.err); capsEl.textContent = c.err || lim;
  if (!c.ok) { tb.quote = null; tbShowQuote(null, c); $("tb-submit").disabled = true; tbNoFundsNote(c); return; }
  tbQueueQuote(c);
}
// With no spendable BNB/ETH to pay with, say so as soon as the sheet opens (before an amount is typed).
function tbNoFundsNote(c) {
  if (!c.empty || !(c.f.qty - c.reserve <= 0)) return;
  const rate = $("tb-rate");
  rate.textContent = `You need ${c.f.symbol} on ${CHAIN_INFO[c.f.chain].label} in your hot wallet to buy BTC. It has ${fmtCoins(c.f.qty)} ${c.f.symbol}, and ${c.reserve} ${c.f.symbol} is kept for gas.`;
  rate.classList.add("err");
}
function tbShowQuote(res, c) {
  const ids = ["tb-out", "tb-min", "tb-gas", "tb-liq", "tb-outfee", "tb-fees", "tb-slip", "tb-time", "tb-minin"];
  const rate = $("tb-rate"); rate.classList.remove("err");
  if (!res || !res.quote || res.quote.expectedOut == null) {
    for (const id of ids) $(id).textContent = "—";
    if (res && res.quote && res.quote.minAmountIn) $("tb-minin").textContent = `${fmtCoins(res.quote.minAmountIn)} ${res.quote.amountInSymbol}`;
    if (c && c.ok && !res) $("tb-out").textContent = "Getting a live THORChain quote…";
    const prob = res && res.problems && res.problems[0];
    rate.textContent = prob ? thorProblemText(prob) : (res && res.error ? thorProblemText(res) : "");
    if (prob || (res && res.error)) rate.classList.add("err");
    return;
  }
  const q = res.quote, f = q.fees || {}, sym = q.amountInSymbol;
  const usd = (n) => (n == null ? "" : ` (~${feeUsd(n)})`);
  $("tb-out").textContent = `≈ ${btcQty(q.expectedOut)} BTC${q.expectedOutUsd != null ? ` (~${money(q.expectedOutUsd)})` : ""}`;
  $("tb-min").textContent = `${btcQty(q.minOut)} BTC`;
  $("tb-gas").textContent = `${Number(f.inboundGasNative).toPrecision(2)} ${sym}${usd(f.inboundGasUsd)}`;
  $("tb-liq").textContent = `${Number(f.liquiditySats).toLocaleString("en-US")} sats${usd(f.liquidityUsd)}`;
  $("tb-outfee").textContent = `${Number(f.outboundSats).toLocaleString("en-US")} sats${usd(f.outboundUsd)}`;
  $("tb-fees").textContent = `${f.totalUsd != null ? "~" + money(f.totalUsd) + " · " : ""}${(Number(f.shareBps || f.totalBps) / 100).toFixed(2)}% of the trade`;
  $("tb-slip").textContent = `${(Number(q.swapSlippageBps) / 100).toFixed(2)}% est. · refunds if worse than ${q.slippagePct}%`;
  $("tb-time").textContent = `${fmtSecs(q.estSeconds)} after the deposit confirms`;
  $("tb-minin").textContent = `${fmtCoins(q.minAmountIn)} ${sym}${q.minAmountInUsd != null ? ` (~${money(q.minAmountInUsd)})` : ""}`;
  const prob = res.problems && res.problems[0];
  const warn = (q.warnings || []).join(" ");
  rate.textContent = prob ? thorProblemText(prob) : `${warn ? warn + " " : ""}Live THORChain quote (${fmtCoins(q.amountIn)} ${sym} in). It's re-checked when the buy runs: if BTC out drops more than 2%, it's cancelled.`;
  if (prob) rate.classList.add("err");
}
function tbQueueQuote(c) {
  clearTimeout(tb.timer);
  const key = tbKey(c);
  if (tb.quote && tb.quote.key === key) { tbShowQuote(tb.quote.res, c); $("tb-submit").disabled = tb.busy || !tb.quote.res.ok; return; }
  tbShowQuote(null, c); $("tb-submit").disabled = true;
  const mine = ++tb.seq;
  tb.timer = setTimeout(async () => {
    let res;
    try {
      const r = await fetch(API + "/wallet/thor-quote", { method: "POST", headers: { ...(await authHeaders()), "Content-Type": "application/json" }, body: JSON.stringify({ chain: tb.chain, amount: c.raw }) });
      res = await r.json().catch(() => ({ ok: false, error: "quote_unavailable" }));
      if (!r.ok && !res.error) res = { ok: false, error: r.status === 429 ? "rate_limited" : "quote_unavailable" };
    } catch { res = { ok: false, error: "quote_unavailable" }; }
    if (mine !== tb.seq || !tb.open) return;
    tb.quote = { key, res, at: Date.now() };
    tbShowQuote(res, c); $("tb-submit").disabled = tb.busy || !res.ok;
  }, 800);
}
function renderThorOrders() {
  const mine = (walletOrders || []).filter((o) => o.kind === "thorchain").slice(0, 5);
  $("tb-orders-box").hidden = !mine.length;
  fillOrderList($("tb-orders"), mine);
}
async function submitThorBuy() {
  const c = tbCheck();
  if (!c.ok || tb.busy || !tb.quote || !tb.quote.res.ok || tb.quote.key !== tbKey(c)) return;
  const msg = $("tb-msg"); const show = (t, err) => { msg.textContent = t; msg.hidden = false; msg.classList.toggle("err", !!err); };
  tb.busy = true; $("tb-submit").disabled = true;
  try {
    const body = { kind: "thorchain", symbol: "BTC", side: "buy", chain: tb.chain, amountType: "dollars", amount: Number(c.raw), note: `Buy BTC with ${c.f.symbol} via THORChain (Buy BTC sheet)` };
    const r = await fetch(API + "/wallet/orders", { method: "POST", headers: { ...(await authHeaders()), "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) show(thorProblemText((d.problems && d.problems[0]) || d) || `Couldn't create the request (${d.error || r.status}).`, true);
    else {
      const o = d.order, q = o.quote || {};
      walletOrders = [o, ...walletOrders.filter((x) => x.id !== o.id)];
      show(`Buy request sent for approval (Approve with 2FA below, or say yes in chat): ${money(o.usdEstimate)} of ${c.f.symbol} → ≈ ${btcQty(q.expectedOut)} BTC to your wallet ${shortAddr(o.to)}. Nothing moves until you approve.`);
      $("tb-amount").value = ""; tb.quote = null;
      renderThorOrders(); loadWallet();
    }
  } catch { show("Couldn't reach the server. Try again.", true); }
  tb.busy = false; tbRender();
}

/* ------------------------------ Buy $MISSION sheet (STON.fi on TON, pays TON; creates an approval request only) ------------------------------ */
const mb = { open: false, seq: 0, busy: false, quote: null, timer: 0, opener: null, tick: 0, ticks: 0 };
const MB_KEY_OFF = "The TON key isn't added yet, so $MISSION buys can't be requested. The quote below is live and read-only.";
function missionBuyRoute() {
  if (!(tonView && tonView.address)) return { ok: false, reason: TON_NO_WALLET };
  return { ok: true };   // the sheet opens either way; its Request button stays off until the TON key is added
}
function openMissionBuy() {
  Object.assign(mb, { open: true, quote: null, busy: false });
  $("mb-amount").value = ""; $("mb-msg").hidden = true;
  mbRender(); loadWalletOrders().then(renderMissionOrders);
  mb.opener = openSheet("mb", "mb-close");
  // keep the request list live while the sheet is open: every 6s while a MISSION request is waiting/approved/sending/submitted, every ~30s otherwise
  clearInterval(mb.tick); mb.ticks = 0;
  mb.tick = setInterval(() => {
    if (!mb.open) return;
    mb.ticks++;
    const live = (walletOrders || []).some((o) => o.kind === "stonfi" && MB_OPEN_STATES.includes(o.status));
    if (live || mb.ticks % 5 === 0) loadWalletOrders().then(renderMissionOrders); else renderMissionOrders();
  }, 6000);
}
function closeMissionBuy() { if (!mb.open) return; mb.open = false; mb.seq++; clearTimeout(mb.timer); clearInterval(mb.tick); closeSheet("mb"); if (mb.opener && mb.opener.focus) { try { mb.opener.focus({ preventScroll: true }); } catch { /* gone */ } } }
const mbKeyReady = () => !!(tonView && tonView.buyReady);
function mbCheck() {
  const caps = (walletView || {}).caps || {};
  const raw = $("mb-amount").value.trim();
  if (!raw) return { empty: true };
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) return { err: "Enter a dollar amount like 5 or 5.50." };
  const usd = Number(raw);
  if (usd < 1) return { err: "Minimum is $1." };
  if (usd > Number(caps.maxTradeUsd || 25) + 0.005) return { err: `Over the ${money(caps.maxTradeUsd || 25)} per-trade limit.` };
  const left = caps.remainingTodayUsd;
  if (left != null && usd > Number(left) + 0.005) return { err: `Over today's limit: ${money(left)} left of ${money(caps.maxDailyUsd || 50)}.` };
  return { ok: true, usd, raw };
}
function mbProblemText(p) {
  if (!p) return "";
  if (p.error === "insufficient_ton") return `Not enough TON: this needs ${Number(p.needTon).toFixed(3)} TON (amount + STON.fi gas + 0.05 TON kept) and the wallet has ${Number(p.haveTon).toFixed(3)} TON.`;
  if (p.error === "ton_key_missing") return MB_KEY_OFF;
  if (p.error === "exceeds_daily_cap") return `Over today's limit of ${money(p.max || 50)} (${money(p.spentTodayUsd || 0)} used).`;
  if (p.error === "exceeds_trade_cap") return `Over the ${money(p.max || 25)} per-trade limit.`;
  if (p.error === "ton_balance_unavailable") return "Couldn't read the TON balance after 3 tries (the TON data services are busy). No request was created and nothing was sent. Press Request again in a minute.";
  if (p.error === "quote_unavailable") return "STON.fi didn't return a quote. No request was created. Try again in a minute.";
  return WALLET_ERR[p.error] || `Can't buy right now (${p.error}).`;
}
function mbRender() {
  const c = mbCheck(), caps = (walletView || {}).caps || {};
  const t = (tonView && tonView.ton) || {};
  $("mb-bal").textContent = `TON wallet ${tonView && tonView.address ? shortAddr(tonView.address) : "—"}: ${t.qty != null ? fmtCoins(t.qty) : "—"} TON${t.valueUsd != null ? ` (~${money(t.valueUsd)})` : ""} · keeps 0.05 TON`;
  const key = $("mb-key"); key.hidden = mbKeyReady(); key.textContent = MB_KEY_OFF;
  const lim = `Max ${money(caps.maxTradeUsd || 25)} per trade · ${money(caps.remainingTodayUsd ?? caps.maxDailyUsd ?? 50)} left today of ${money(caps.maxDailyUsd || 50)}`;
  const capsEl = $("mb-caps"); capsEl.classList.toggle("err", !!c.err); capsEl.textContent = c.err || lim;
  if (!c.ok) { mb.quote = null; mbShowQuote(null, c); $("mb-submit").disabled = true; return; }
  clearTimeout(mb.timer);
  if (mb.quote && mb.quote.key === c.raw) { mbShowQuote(mb.quote.res, c); $("mb-submit").disabled = mb.busy || !mb.quote.res.ok || !mbKeyReady(); return; }
  mbShowQuote(null, c); $("mb-submit").disabled = true;
  const mine = ++mb.seq;
  mb.timer = setTimeout(async () => {
    let res;
    try {
      const r = await fetch(API + "/wallet/ton-quote", { method: "POST", headers: { ...(await authHeaders()), "Content-Type": "application/json" }, body: JSON.stringify({ amount: c.raw }) });
      res = await r.json().catch(() => ({ ok: false, error: "quote_unavailable" }));
      if (!r.ok && !res.error) res = { ok: false, error: r.status === 429 ? "rate_limited" : "quote_unavailable" };
    } catch { res = { ok: false, error: "quote_unavailable" }; }
    if (mine !== mb.seq || !mb.open) return;
    if (tonView && typeof res.keyReady === "boolean") { tonView.buyReady = res.keyReady; $("mb-key").hidden = res.keyReady; }
    mb.quote = { key: c.raw, res, at: Date.now() };
    mbShowQuote(res, c); $("mb-submit").disabled = mb.busy || !res.ok || !mbKeyReady();
  }, 700);
}
function mbShowQuote(res, c) {
  const ids = ["mb-pay", "mb-out", "mb-min", "mb-impact", "mb-worth", "mb-send", "mb-fwd", "mb-reserve"];
  const warn = $("mb-warn"), rate = $("mb-rate");
  rate.classList.remove("err");
  if (!res || !res.quote) {
    for (const id of ids) $(id).textContent = "—";
    $("mb-reserve").textContent = "0.05 TON";
    warn.hidden = true;
    if (c && c.ok && !res) $("mb-out").textContent = "Getting a live STON.fi quote…";
    const prob = res && ((res.problems && res.problems[0]) || (res.error ? res : null));
    rate.textContent = prob ? mbProblemText(prob) : "";
    if (prob) rate.classList.add("err");
    return;
  }
  const q = res.quote, g = res.gasEstimate || {};
  $("mb-pay").textContent = `${Number(q.offerTon).toFixed(4)} TON (~${money(res.usdEstimate)})`;
  $("mb-out").textContent = `≈ ${fmtCoins(q.expectedMission)} MISSION`;
  $("mb-min").textContent = `${fmtCoins(q.minMission)} MISSION (${q.slippagePct}% slippage)`;
  $("mb-impact").textContent = `${(Number(q.priceImpact) * 100).toFixed(1)}%`;
  $("mb-impact").classList.toggle("neg", Number(q.priceImpact) >= 0.05);
  $("mb-worth").textContent = q.worthAtSpotUsd != null ? `~${usdSmall(q.worthAtSpotUsd)}` : "—";
  $("mb-send").textContent = `${g.sendTon} TON`;
  $("mb-fwd").textContent = `${g.forwardGasTon} TON (unused part comes back)`;
  $("mb-reserve").textContent = `${g.reserveTon} TON`;
  const w = res.warnings || [];
  warn.hidden = !w.length; warn.textContent = w.length ? "⚠ " + w.join(" ") : "";
  const prob = res.problems && res.problems[0];
  rate.textContent = prob ? mbProblemText(prob) : "Live STON.fi quote (read-only). It's re-checked when the buy runs; if it would give more than 2% fewer MISSION, it's cancelled.";
  if (prob) rate.classList.add("err");
}
function renderMissionOrders() {
  const mine = (walletOrders || []).filter((o) => o.kind === "stonfi").slice(0, 5);
  $("mb-orders-box").hidden = !mine.length;
  fillOrderList($("mb-orders"), mine);
}
async function submitMissionBuy() {
  const c = mbCheck();
  if (!c.ok || mb.busy || !mbKeyReady() || !mb.quote || !mb.quote.res.ok || mb.quote.key !== c.raw) return;
  const msg = $("mb-msg"); const show = (t, err) => { msg.textContent = t; msg.hidden = false; msg.classList.toggle("err", !!err); };
  mb.busy = true; $("mb-submit").disabled = true;
  try {
    const body = { kind: "stonfi", symbol: "MISSION", side: "buy", amountType: "dollars", amount: Number(c.raw), note: "Buy $MISSION with TON via STON.fi (Buy MISSION sheet)" };
    // A TON data service can be rate limited for a moment: retry the request itself (up to 3 tries in all, 2s then 4s apart) before showing a red line. Each try is a
    // fresh request, and nothing else is retried (a different problem, like not enough TON or a cap, shows at once).
    let r, d;
    for (let attempt = 0; attempt < 3; attempt++) {
      r = await fetch(API + "/wallet/orders", { method: "POST", headers: { ...(await authHeaders()), "Content-Type": "application/json" }, body: JSON.stringify(body) });
      d = await r.json().catch(() => ({}));
      const transient = !r.ok && (d.error === "ton_balance_unavailable" || d.error === "quote_unavailable");
      if (!transient || attempt === 2) break;
      show(`The TON data service is busy, trying again (${attempt + 2} of 3)…`);
      await new Promise((res) => setTimeout(res, 2000 * (attempt + 1)));
      if (!mb.open) break;
    }
    if (!r.ok) show(mbProblemText((d.problems && d.problems[0]) || d) || `Couldn't create the request (${d.error || r.status}).`, true);
    else {
      const o = d.order, q = o.quote || {};
      walletOrders = [o, ...walletOrders.filter((x) => x.id !== o.id)];
      show(`Buy request sent for approval (Approve with 2FA below, or say yes in chat): ${money(o.usdEstimate)} of TON → ≈ ${fmtCoins(q.expectedMission)} MISSION to your TON wallet. Nothing moves until you approve.`);
      $("mb-amount").value = ""; mb.quote = null;
      renderMissionOrders(); loadWallet();
    }
  } catch { show("Couldn't reach the server. Try again.", true); }
  mb.busy = false; mbRender();
}

/* ------------------------------ Send sheet (allowlisted recipients only; creates an approval request only) ------------------------------ */
const sn = { open: false, key: null, step: "form", gas: null, seq: 0, busy: false, timer: 0, opener: null, tick: 0 };
const snKey = (a) => `${a.symbol}|${a.chain}`;
function openSend(sym, chain) {
  const list = sendAssetList();
  const a = list.find((x) => x.symbol === sym && x.chain === chain) || list.find((x) => x.symbol === sym) || list[0];
  if (!a) return;
  Object.assign(sn, { open: true, key: snKey(a), step: "form", gas: null, busy: false });
  $("sn-to").value = ""; $("sn-amount").value = ""; $("sn-msg").hidden = true; if ($("sn-tag")) $("sn-tag").value = "";
  snFillAssets(); snShowStep(); snRender(); loadWalletOrders().then(renderSendOrders);
  sn.opener = openSheet("sn", "sn-close");
  clearInterval(sn.tick); sn.tick = setInterval(() => { if (sn.open) { snRenderAllow(); renderSendOrders(); } }, 30000);
}
function closeSend() { if (!sn.open) return; sn.open = false; sn.seq++; clearInterval(sn.tick); closeSheet("sn"); if (sn.opener && sn.opener.focus) { try { sn.opener.focus({ preventScroll: true }); } catch { /* gone */ } } }
function snAsset() { return sendAssetList().find((x) => snKey(x) === sn.key) || null; }
function snFillAssets() {
  const sel = $("sn-asset"); sel.replaceChildren();
  for (const x of sendAssetList()) { const o = document.createElement("option"); o.value = snKey(x); o.textContent = `${x.symbol} · ${sendNetName(x.chain)} — ${sendAvail(x)} available`; sel.append(o); }
  sel.value = sn.key;
}
// Network name for Send titles/options, and the amount that can actually go out: a native coin keeps its gas reserve behind.
function sendNetName(chain) { return NET_FULL_NAME[chain] || (CHAIN_INFO[chain] || {}).label || chain; }
function sendAvail(x) {
  const caps = (walletView || {}).caps || {};
  const reserve = x.native ? (x.chain === "solana" ? SOL_RESERVE : x.chain === "xrpl" ? xrpKeep() : gasReserveFor(caps, x.chain)) : 0;
  const n = Math.max(0, Number(x.qty) - reserve);
  return coinQty(Math.floor(n * 1e8) / 1e8, x.native, x.native ? 6 : 0);
}
function snShowStep() { $("sn-form").hidden = sn.step !== "form"; $("sn-confirm").hidden = sn.step !== "confirm"; }
function snRenderAllow() {
  const a = snAsset(); const box = $("sn-allow"); if (!box) return;
  box.replaceChildren();
  const entries = a ? allowEntries(a.chain).filter((e) => !e.instant && !(a.chain === "xrpl" && e.address === XRP_VAULT_ADDRESS)) : [];   // Robinhood MCP addresses are Transfer-only
  if (a && a.chain === "xrpl") {
    // His own XRP Vault: one tap, no Allow-list entry and no 48-hour wait (the Worker allows exactly this address).
    const v = document.createElement("button"); v.type = "button"; v.className = "sn-chip"; v.dataset.addr = XRP_VAULT_ADDRESS;
    v.append(el("b", null, XRP_LABEL.vault), el("span", "muted small", ` ${shortAddr(XRP_VAULT_ADDRESS)}`), el("small", "muted", " Your own vault · no wait"));
    box.append(v);
    for (const e of entries) {
      const b = document.createElement("button"); b.type = "button"; b.className = "sn-chip"; b.dataset.addr = e.address;
      const pend = e.left > 0; b.disabled = pend; b.setAttribute("aria-disabled", String(pend));
      b.append(el("b", null, e.label), el("span", "muted small", ` ${shortAddr(e.address)}`));
      if (pend) b.append(el("small", "sn-pend", `Pending, usable in ${fmtLeft(e.left)}`));
      box.append(b);
    }
    const l = document.createElement("a"); l.href = "security.html#allowlist"; l.className = "small"; l.textContent = entries.length ? "Manage Allow list" : "Other XRP addresses: add them in Security → Allow list (48-hour hold)"; box.append(l);
    return;
  }
  if (!entries.length) {
    const p = el("p", "muted small", `No ${a ? CHAIN_INFO[a.chain].label : ""} addresses on your Allow list yet. `);
    const l = document.createElement("a"); l.href = "security.html#allowlist"; l.textContent = "Add one in Security → Allow list"; p.append(l, document.createTextNode(". New addresses can be used after a 48-hour hold."));
    box.append(p); return;
  }
  for (const e of entries) {
    const b = document.createElement("button"); b.type = "button"; b.className = "sn-chip"; b.dataset.addr = e.address;
    const pend = e.left > 0;
    b.disabled = pend; b.setAttribute("aria-disabled", String(pend));
    b.append(el("b", null, e.label), el("span", "muted small", ` ${shortAddr(e.address)}`));
    if (pend) b.append(el("small", "sn-pend", `Pending, usable in ${fmtLeft(e.left)}`));
    box.append(b);
  }
  const l = document.createElement("a"); l.href = "security.html#allowlist"; l.className = "small"; l.textContent = "Manage Allow list"; box.append(l);
}
function snCheck() {
  const a = snAsset(); const v = walletView || {}, caps = v.caps || {};
  const r = { a };
  if (!a) return { ...r, addrErr: "Nothing to send on this network." };
  const toRaw = $("sn-to").value.trim();
  if (a.chain === "xrpl") {
    const tag = ($("sn-tag") && $("sn-tag").value.trim()) || "";
    if (tag && (!/^\d+$/.test(tag) || Number(tag) > 4294967295)) r.addrErr = "The destination tag must be digits only, from 0 to 4294967295.";
    r.tag = tag;
  }
  if (r.addrErr) { /* tag problem shown first */ }
  else if (toRaw && a.chain === "xrpl") {
    if (/^[XT][1-9A-HJ-NP-Za-km-z]{20,}$/.test(toRaw)) r.addrErr = "Use the classic r-address and put the destination tag in its own field.";
    else if (!XRP_ADDR_RE.test(toRaw)) r.addrErr = "That isn't a valid XRP address (it should start with r).";
    else if (toRaw === (xrpHotView || {}).address) r.addrErr = "That's your XRP Hot Wallet itself. Pick a different address.";
    else if (toRaw === XRP_VAULT_ADDRESS) { r.to = toRaw; r.entry = { label: XRP_LABEL.vault, address: toRaw, vault: true }; }
    else {
      r.to = toRaw;
      const ent = allowEntries("xrpl").find((e) => e.address === toRaw);      // XRP addresses are case-sensitive: exact match
      if (!ent) r.addrErr = "not_allowlisted";
      else if (ent.instant) r.addrErr = "robinhood_only";
      else if (ent.left > 0) { r.addrErr = "pending"; r.left = ent.left; r.entry = ent; }
      else r.entry = ent;
    }
  } else if (toRaw && a.chain === "solana") {
    const c = checkSolRecipient(toRaw);
    if (c.error) r.addrErr = c.error;
    else if (c.address === v.solAddress) r.addrErr = "That's this wallet's own address.";
    else if (((v.tokens || []).some((t) => (t.networks || []).some((n) => n.chain === "solana" && n.address === c.address)))) r.addrErr = "That's a token mint, not a wallet. Sending there would lose the funds.";
    else {
      r.to = c.address;
      const ent = allowEntries("solana").find((e) => e.address === c.address);      // base58 is case-sensitive: exact match
      if (!ent) r.addrErr = "not_allowlisted";
      else if (ent.instant) r.addrErr = "robinhood_only";
      else if (ent.left > 0) { r.addrErr = "pending"; r.left = ent.left; r.entry = ent; }
      else r.entry = ent;
    }
  } else if (toRaw) {
    const c = checkEvmRecipient(toRaw, a.chain);
    if (c.error) r.addrErr = c.error;
    else if (lcs(c.address) === lcs(v.address)) r.addrErr = "That's this wallet's own address.";
    else if (isContractAddr(c.address, a.chain)) r.addrErr = "That's a token or router contract, not a wallet. Sending there would lose the funds.";
    else {
      r.to = c.address;
      const ent = allowEntries(a.chain).find((e) => lcs(e.address) === lcs(c.address));
      if (!ent) r.addrErr = "not_allowlisted";
      else if (ent.left > 0) { r.addrErr = "pending"; r.left = ent.left; r.entry = ent; }
      else r.entry = ent;
    }
  }
  const raw = $("sn-amount").value.trim();
  if (raw) {
    const base = parseUnitsStr(raw, a.decimals);
    if (base == null || base <= 0n) r.amtErr = "Enter an amount like 0.01.";
    else {
      r.base = base; r.raw = raw;
      const bal = parseUnitsStr(String(Number(a.qty).toFixed(Math.min(a.decimals, 18))), a.decimals) || 0n;
      const nat = CHAIN_INFO[a.chain].native, reserveN = a.chain === "solana" ? SOL_RESERVE : a.chain === "xrpl" ? xrpKeep() : gasReserveFor(caps, a.chain);
      const nd = a.chain === "solana" ? 9 : a.chain === "xrpl" ? 6 : 18;
      const keep = parseUnitsStr(reserveN.toFixed(Math.min(8, nd)), nd) || 0n;
      if (a.chain === "xrpl" && base > bal - keep) r.amtErr = `Your XRP Hot Wallet must keep ${reserveN} XRP (ledger reserve + 0.01 XRP for fees). Max is ${bal > keep ? formatUnitsStr(bal - keep, 6, 6) : "0"} XRP before the network fee.`;
      else if (a.native && base > bal - keep) r.amtErr = `Keep ${reserveN} ${nat} for ${a.chain === "solana" ? "network fees" : "gas"}. Max is ${bal > keep ? formatUnitsStr(bal - keep, nd, 6) : "0"} ${nat} before the network fee.`;
      else if (!a.native && base > bal) r.amtErr = `You only have ${fmtCoins(a.qty)} ${a.symbol} on ${CHAIN_INFO[a.chain].label}.`;
      else {
        r.usd = Number(raw) * Number(a.priceUsd);
        if (!(r.usd > 0)) r.amtErr = "No price for that asset right now. Try again.";
        else if (r.usd < 1 && a.chain !== "solana" && a.chain !== "xrpl") r.amtErr = `Minimum is $1 (this is about ${money(r.usd)}).`;
        else if (r.usd > Number(caps.maxTradeUsd || 25) + 0.005) r.amtErr = `Over the ${money(caps.maxTradeUsd || 25)} per-transaction limit (this is about ${money(r.usd)}).`;
        else if (caps.remainingTodayUsd != null && r.usd > Number(caps.remainingTodayUsd) + 0.005) r.amtErr = `Over today's limit: ${money(caps.remainingTodayUsd)} left of ${money(caps.maxDailyUsd || 50)}.`;
      }
    }
  }
  return r;
}
const lcs = (x) => String(x || "").toLowerCase();
function isContractAddr(addr, chain) {
  const v = walletView || {}; const l = lcs(addr);
  if (lcs((v.routers || {})[chain]) === l || lcs((CHAIN_INFO[chain] || {}).wrapped) === l) return true;
  for (const t of v.tokens || []) for (const n of t.networks || []) if (n.chain === chain && lcs(n.address) === l) return true;
  return false;
}
function snRender() {
  const c = snCheck(); const a = c.a;
  snRenderAllow();
  const v = walletView || {}, caps = v.caps || {};
  const toMsg = $("sn-to-msg");
  let m = c.addrErr || "";
  if (m === "not_allowlisted") m = a && a.chain === "xrpl" ? "That XRP address isn't on your Allow list. Add it in Security → Allow list first (new addresses are usable after 48 hours). Your XRP Vault doesn't need this." : "That address isn't on your Allow list. Add it in Security → Allow list first (new addresses are usable after 48 hours).";
  if (m === "pending") m = `Pending, usable in ${fmtLeft(c.left)}: ${c.entry.label} was added less than 48 hours ago.`;
  if (m === "robinhood_only") m = "That's a Robinhood deposit address. Use the Transfer button to send to it.";
  toMsg.textContent = m; toMsg.hidden = !m;
  if (a) {
    const xr = a.chain === "xrpl";
    const nat = CHAIN_INFO[a.chain].native, reserveN = a.chain === "solana" ? SOL_RESERVE : xr ? xrpKeep() : gasReserveFor(caps, a.chain);
    $("sn-bal").textContent = xr ? `Balance: ${coinQty(a.qty, true, 6)} XRP in your XRP Hot Wallet` : `Balance: ${fmtCoins(a.qty)} ${a.symbol} on ${CHAIN_INFO[a.chain].label}`;
    $("sn-reserve").textContent = `${reserveN} ${nat}`;
    if ($("sn-reserve-label")) $("sn-reserve-label").textContent = xr ? "XRP kept (reserve + fees)" : "Gas reserve kept";
    $("sn-title").textContent = `Send ${a.symbol} on ${sendNetName(a.chain)}`;
    $("sn-sub").textContent = xr ? `From your ${XRP_LABEL.hot} · XRP Ledger` : `From your hot wallet · ${CHAIN_INFO[a.chain].label}`;
    $("sn-to").placeholder = a.chain === "solana" ? "Solana address…" : xr ? "XRP address (starts with r)…" : "0x…";
    if ($("sn-tag-box")) $("sn-tag-box").hidden = !xr;
    if ($("sn-to-label")) $("sn-to-label").textContent = xr ? "Recipient (your XRP Vault, or an address on your Allow list)" : "Recipient (must be on your Allow list)";
  }
  $("sn-usd").textContent = c.usd ? `≈ ${usdSmall(c.usd)}` : "—";
  $("sn-caps").textContent = `${money(caps.maxTradeUsd || 25)} per tx · ${money(caps.remainingTodayUsd ?? caps.maxDailyUsd ?? 50)} left today`;
  const g = sn.gas && sn.gas.key === snGasKey(c) ? sn.gas : null;
  $("sn-gas").textContent = g ? (g.error ? "Unavailable" : `${g.nativeText} ${CHAIN_INFO[a.chain].native}${g.usd != null ? ` (~${feeUsd(g.usd)})` : ""}`) : (c.to && c.base && !c.amtErr && !c.addrErr ? "Estimating…" : "—");
  const rentRow = $("sn-rent-row");
  if (rentRow) { const has = !!(g && !g.error && g.rent > 0); rentRow.hidden = !has; if (has) $("sn-rent").textContent = `${g.rent} SOL (~${feeUsd(g.rentUsd)}), one time`; }
  const err = $("sn-err"); const e2 = c.amtErr || (g && g.error) || "";
  err.textContent = e2; err.hidden = !e2;
  $("sn-review").disabled = !(c.to && !c.addrErr && c.base && !c.amtErr && g && !g.error);
  if (c.to && !c.addrErr && c.base && !c.amtErr && !g) snQueueGas(c);
}
const snGasKey = (c) => c.a && c.to && c.raw ? `${snKey(c.a)}>${c.to}:${c.raw}${c.tag ? "#" + c.tag : ""}` : "";
function snQueueGas(c) {
  clearTimeout(sn.timer);
  const key = snGasKey(c), mine = ++sn.seq;
  sn.timer = setTimeout(async () => {
    if (c.a.chain === "xrpl") {
      // The Worker checks the live balance, XRPL reserve, network fee, limits and the recipient (XRP Vault or Allow list).
      try {
        const r = await fetch(API + "/wallet/xrp-quote", { method: "POST", headers: { ...(await authHeaders()), "Content-Type": "application/json" }, body: JSON.stringify({ symbol: "XRP", to: c.to, amount: c.raw, destinationTag: c.tag || undefined }) });
        const d = await r.json().catch(() => ({}));
        if (mine !== sn.seq || !sn.open) return;
        const p = (d.problems && d.problems[0]) || (d.error ? d : null);
        const ge = d.gasEstimate || {};
        const keyMsg = d.setup && !d.setup.ready ? d.setup.message : null;
        if (!d.gasEstimate) sn.gas = { key, error: keyMsg || (p ? xrpProblemText(p) : "Couldn't get the XRP network fee. Try again.") };
        else sn.gas = { key, nativeText: String(ge.native ?? "—"), usd: ge.usd, usdEstimate: d.usdEstimate, reserve: d.reserve, destActivated: d.destActivated, vaultShortcut: d.vaultShortcut,
          error: p ? xrpProblemText(p) : keyMsg };
      } catch { if (mine !== sn.seq || !sn.open) return; sn.gas = { key, error: "Couldn't reach the server for a fee estimate. Try again." }; }
      snRender();
      return;
    }
    if (c.a.chain === "solana") {
      // The Worker plans the exact transaction it would sign: fee, token-account rent, reserve, allow list, caps.
      try {
        const r = await fetch(API + "/wallet/sol-quote", { method: "POST", headers: { ...(await authHeaders()), "Content-Type": "application/json" }, body: JSON.stringify({ symbol: c.a.symbol, to: c.to, amount: c.raw }) });
        const d = await r.json().catch(() => ({}));
        if (mine !== sn.seq || !sn.open) return;
        const p = (d.problems && d.problems[0]) || (d.error ? d : null);
        const ge = d.gasEstimate || {};
        if (!r.ok && !d.gasEstimate) sn.gas = { key, error: WALLET_ERR[d.error] || "Couldn't get a network fee estimate. Try again." };
        else sn.gas = { key, nativeText: String(ge.native ?? "—"), usd: ge.usd, rent: Number(ge.ataRent) || 0, rentUsd: Number(ge.ataRentUsd) || 0, usdEstimate: d.usdEstimate,
          error: p ? solProblemText(p) : null };
      } catch { if (mine !== sn.seq || !sn.open) return; sn.gas = { key, error: "Couldn't reach the server for a fee estimate. Try again." }; }
      snRender();
      return;
    }
    try {
      const a = c.a, from = walletView.address;
      const tx = a.native ? { from, to: c.to, value: "0x" + c.base.toString(16) }
        : { from, to: a.address, data: "0xa9059cbb" + hex32(c.to) + hex32(c.base.toString(16)) };
      const [gu, gp] = await Promise.all([publicRpc(a.chain, "eth_estimateGas", [tx]), publicRpc(a.chain, "eth_gasPrice", [])]);
      if (mine !== sn.seq || !sn.open) return;
      const units = BigInt(gu), priceWei = BigInt(gp) * 12n / 10n, wei = units * priceWei;
      const nPx = a.native ? Number(a.priceUsd) : Number(((walletView.natives || []).find((n) => n.symbol === CHAIN_INFO[a.chain].native) || {}).priceUsd);
      sn.gas = { key, units: Number(units), wei, nativeText: formatUnitsStr(wei, 18, 6), usd: Number.isFinite(nPx) ? Number(wei) / 1e18 * nPx : null };
    } catch (e) {
      if (mine !== sn.seq || !sn.open) return;
      sn.gas = { key, error: "Couldn't get a network fee estimate (the transfer may fail). Try again." };
    }
    snRender();
  }, 450);
}
async function snMax() {
  const c = snCheck(); const a = c.a; if (!a) return;
  const caps = (walletView || {}).caps || {};
  const nat = CHAIN_INFO[a.chain].native, reserveN = gasReserveFor(caps, a.chain);
  const bal = parseUnitsStr(String(Number(a.qty).toFixed(Math.min(a.decimals, 18))), a.decimals) || 0n;
  let max = bal;
  if (a.native && a.chain === "solana") {
    const keep = parseUnitsStr(SOL_RESERVE.toFixed(9), 9) + 20000n;          // reserve + a generous network fee
    max = bal > keep ? bal - keep : 0n;
  } else if (a.chain === "xrpl") {
    const keep = (parseUnitsStr(xrpKeep().toFixed(6), 6) || 0n) + 5000n;     // reserve + 0.01 XRP buffer + up to 0.005 XRP network fee
    max = bal > keep ? bal - keep : 0n;
  } else if (a.native) {
    let feeWei = 0n;
    try {
      const gu = await publicRpc(a.chain, "eth_estimateGas", [{ from: walletView.address, to: c.to || "0x000000000000000000000000000000000000dEaD", value: "0x1" }]);
      const gp = await publicRpc(a.chain, "eth_gasPrice", []);
      feeWei = BigInt(gu) * BigInt(gp) * 12n / 10n;
    } catch { $("sn-err").textContent = "Couldn't estimate the network fee for Max. Enter an amount instead."; $("sn-err").hidden = false; return; }
    const keep = (parseUnitsStr(reserveN.toFixed(8), 18) || 0n) + feeWei;
    max = bal > keep ? bal - keep : 0n;
  }
  const capUsd = Math.min(Number(caps.maxTradeUsd || 25), caps.remainingTodayUsd != null ? Number(caps.remainingTodayUsd) : Infinity);
  const capCoins = capUsd / Number(a.priceUsd);
  if (Number.isFinite(capCoins) && capCoins > 0) {
    const capBase = BigInt(Math.floor(capCoins * 10 ** Math.min(a.decimals, 9) * 0.995)) * 10n ** BigInt(Math.max(0, a.decimals - 9));
    if (capBase < max) max = capBase;
  }
  $("sn-amount").value = max > 0n ? formatUnitsStr(max, a.decimals, a.decimals).replace(/,/g, "") : "0";
  sn.gas = null; snRender();
}
function snReview() {
  const c = snCheck(); const g = sn.gas;
  if (!(c.to && c.base && !c.addrErr && !c.amtErr && g && !g.error)) return;
  const a = c.a, v = walletView || {};
  const list = $("sn-review-list"); list.replaceChildren();
  const row = (k, val, cls) => { const d = el("div"); d.append(el("dt", null, k), el("dd", cls || null, val)); list.append(d); };
  const sol = a.chain === "solana", xr = a.chain === "xrpl";
  $("sn-confirm-title").textContent = `Review: send ${a.symbol} on ${sendNetName(a.chain)}`;
  row("Asset", `${a.symbol}${a.native ? " (native)" : ""}`);
  row("Network", sendNetName(a.chain));
  row("From", xr ? `${XRP_LABEL.hot}\n${(xrpHotView || {}).address || ""}` : sol ? v.solAddress : v.address, "addr");
  row("To", `${c.entry.label}\n${c.to}`, "addr");
  if (xr) row("Destination tag", c.tag || "None");
  row("Amount", `${c.raw} ${a.symbol} on ${sendNetName(a.chain)}`);
  row("USD value", `≈ ${usdSmall(c.usd)}`);
  row("Est. network fee", `${g.nativeText} ${CHAIN_INFO[a.chain].native}${g.usd != null ? ` (~${feeUsd(g.usd)})` : ""}`);
  if (sol && g.rent > 0) row("Token account rent", `${g.rent} SOL (~${feeUsd(g.rentUsd)}), one time. The recipient has no ${a.symbol} account yet, so this send creates it.`);
  if (sol) row("SOL kept for fees", `${SOL_RESERVE} SOL always stays in the wallet`);
  if (xr) row("XRP kept", `${xrpKeep()} XRP stays in your XRP Hot Wallet (XRP Ledger reserve + 0.01 XRP for fees)`);
  const prot = v.protect || {}; const rolling = Number(prot.rollingSendUsd || 0) + c.usd;
  if (prot.thresholdUsd != null && rolling > Number(prot.thresholdUsd)) row("Hold", `Over your ${money(prot.thresholdUsd)} daily threshold: this send will be on hold for ${prot.delayHours}h before it can be approved.`);
  row("Next", xr ? "Waits for your approval. After you enter your 2FA code it sends right away and shows the result here." : "Waits for your approval: 2FA code on the website, or yes in chat");
  list.querySelectorAll("dd.addr").forEach((x) => { x.style.whiteSpace = "pre-wrap"; x.classList.add("addr-text"); });
  sn.step = "confirm"; snShowStep(); $("sn-msg").hidden = true;
}
async function snSubmit() {
  const c = snCheck(); if (sn.busy || !c.to) return;
  const msg = $("sn-msg"); const show = (t, err) => { msg.textContent = t; msg.hidden = false; msg.classList.toggle("err", !!err); };
  sn.busy = true; $("sn-submit").disabled = true;
  try {
    const r = await fetch(API + "/wallet/orders", { method: "POST", headers: { ...(await authHeaders()), "Content-Type": "application/json" },
      body: JSON.stringify({ symbol: c.a.symbol, side: "send", chain: c.a.chain, to: c.to, amountType: "coins", amount: c.a.chain === "xrpl" ? c.raw : Number(c.raw), kind: "send", ...(c.a.chain === "xrpl" && c.tag ? { destinationTag: c.tag } : {}), note: `Send ${c.raw} ${c.a.symbol} to ${c.entry.label} (send sheet)` }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      const p = (d.problems && d.problems[0]) || d;
      let t = WALLET_ERR[d.error] || `Couldn't create the request (${d.error || r.status}).`;
      if (d.error === "recipient_pending" && p.usableAt) t = `Pending, usable in ${fmtLeft(Date.parse(p.usableAt) - nowMs())}.`;
      else if (c.a.chain === "solana") t = solProblemText(p);
      else if (c.a.chain === "xrpl") t = d.message && !d.problems ? d.message : xrpProblemText(p);
      if (d.error === "exceeds_trade_cap" && (d.max || p.max)) t += ` Max ${money(d.max || p.max)}.`;
      sn.step = "form"; snShowStep(); show(t, true);
    } else {
      const o = d.order;
      walletOrders = [o, ...walletOrders.filter((x) => x.id !== o.id)];
      const hold = o.hold ? ` It's on hold for ${o.hold.delayHours}h (over your ${money(o.hold.thresholdUsd)} daily threshold) and can't be approved until then.` : "";
      sn.step = "form"; snShowStep();
      show(o.chain === "xrpl" ? `Send request created: ${orderTitle(o)} (≈ ${money(o.usdEstimate)}).${hold} Tap "Approve with 2FA" below and enter your code; it sends right away and shows the result here. Nothing has been sent yet.`
        : `Send request created and waiting for your approval (Approve with 2FA below, or say yes in chat): ${orderTitle(o)} (≈ ${money(o.usdEstimate)}).${hold} Nothing has been sent.`);
      $("sn-amount").value = ""; sn.gas = null;
      renderSendOrders(); loadWallet();
    }
  } catch { sn.step = "form"; snShowStep(); show("Couldn't reach the server. Try again.", true); }
  sn.busy = false; snRender(); $("sn-submit").disabled = false;
}
function renderSendOrders() {
  const mine = (walletOrders || []).filter((o) => o.side === "send").slice(0, 5);
  $("sn-orders-box").hidden = !mine.length;
  fillOrderList($("sn-orders"), mine);
}

/* ------------------------------ Transfer to Robinhood (a Robinhood MCP deposit address on the chosen coin's chain) ------------------------------ */
// Coin picker: coins the wallet holds. Destination: Robinhood MCP entries on that coin's chain.
// One usable address is auto-selected; several show a picker (on-hold entries are listed, disabled, with time left).
// EVM chains show the address but cannot be sent (execution stays disabled server-side).
const RH_TRANSFER_ASSETS = [{ symbol: "SOL", chain: "solana" }, { symbol: "ETH", chain: "eth" }, { symbol: "BNB", chain: "bsc" }, { symbol: "ETH", chain: "base" }];
const tr = { open: false, key: null, step: "form", unit: "coin", toId: null, gas: null, seq: 0, busy: false, timer: 0, opener: null, tick: 0 };
const rhAssetOk = (x) => RH_TRANSFER_ASSETS.some((a) => a.symbol === x.symbol && a.chain === x.chain);
const rhExecOk = (x) => !!(x && x.chain === "solana");
const chainLabel = (c) => (CHAIN_INFO[c] && CHAIN_INFO[c].label) || c;
function rhAssetList() {
  const list = sendAssetList().map((x) => ({ ...x, rhOk: rhAssetOk(x), execOk: rhExecOk(x) }));
  for (const n of ((walletView || {}).natives || [])) {
    if (n.chain !== "base" || !(Number(n.qty) > 0)) continue;
    if (list.some((x) => x.symbol === n.symbol && x.chain === "base")) continue;
    list.push({ symbol: n.symbol, chain: "base", native: true, address: null, decimals: 18, qty: n.qty, priceUsd: n.priceUsd, rhOk: rhAssetOk({ symbol: n.symbol, chain: "base" }), execOk: false });
  }
  return list;
}
function rhEntries(chain) { return allowEntries(chain).filter((e) => e.destination === "robinhood"); }
async function openTransfer() {
  Object.assign(tr, { open: true, key: tr.key || "SOL|solana", step: "form", unit: "coin", toId: null, gas: null, busy: false });
  if ($("tr-amount")) $("tr-amount").value = "";
  $("tr-msg").hidden = true;
  tr.opener = openSheet("tr", "tr-close");
  trShowStep(); trRender();
  try { await loadWallet(); } catch { /* render with whatever we have */ }
  if (!tr.open) return;
  const list = rhAssetList();
  const first = list.find((x) => x.rhOk) || list[0];
  if (first) tr.key = snKey(first);
  trRender();
  loadWalletOrders().then(renderTransferOrders);
  clearInterval(tr.tick); tr.tick = setInterval(() => { if (tr.open) { trRender(); renderTransferOrders(); } }, 30000);
}
function closeTransfer() { if (!tr.open) return; tr.open = false; tr.seq++; clearInterval(tr.tick); closeSheet("tr"); if (tr.opener && tr.opener.focus) { try { tr.opener.focus({ preventScroll: true }); } catch { /* gone */ } } }
function trAsset() { return rhAssetList().find((x) => snKey(x) === tr.key) || rhAssetList()[0] || null; }
function trShowStep() { $("tr-form").hidden = tr.step !== "form"; $("tr-confirm").hidden = tr.step !== "confirm"; }
function trFillAssets() {
  const sel = $("tr-asset"); if (!sel) return;
  const keep = tr.key;
  sel.replaceChildren();
  for (const x of rhAssetList()) {
    const o = document.createElement("option");
    o.value = snKey(x);
    o.textContent = x.rhOk ? `${x.symbol} · ${CHAIN_INFO[x.chain].label}` : `${x.symbol} · Robinhood doesn't support this coin`;
    o.disabled = !x.rhOk;
    sel.append(o);
  }
  if (keep && [...sel.options].some((x) => x.value === keep && !x.disabled)) sel.value = keep;
  else { const f = [...sel.options].find((x) => !x.disabled); if (f) sel.value = f.value; }
  if (sel.value) tr.key = sel.value;
}
function trPickDest(chain) {
  const entries = rhEntries(chain);
  const usable = entries.filter((e) => !(e.left > 0));
  const still = tr.toId && entries.find((e) => e.id === tr.toId);
  if (usable.length === 1) tr.toId = usable[0].id;
  else if (still && !(still.left > 0)) tr.toId = still.id;
  else if (entries.length === 1) tr.toId = entries[0].id;
  else if (!still) tr.toId = null;
  return entries;
}
function trRenderDest() {
  const a = trAsset();
  const box = $("tr-dest-pick"), dest = $("tr-dest"), hold = $("tr-hold");
  if (!box || !dest) return { entries: [], entry: null };
  const entries = a ? trPickDest(a.chain) : [];
  const entry = entries.find((e) => e.id === tr.toId) || null;
  const showPick = entries.length > 1;
  box.hidden = !showPick;
  box.replaceChildren();
  if (showPick) {
    for (const e of entries) {
      const b = document.createElement("button"); b.type = "button"; b.className = "tr-chip" + (e.id === tr.toId ? " on" : "");
      b.dataset.id = e.id;
      const pend = e.left > 0;
      b.disabled = pend; b.setAttribute("aria-disabled", String(pend));
      b.append(el("b", null, e.label || "Robinhood MCP (••6892)"), el("span", "muted small", ` ${shortAddr(e.address)}`));
      if (pend) b.append(el("small", "tr-pend", `Usable in ${fmtLeft(e.left)}`));
      box.append(b);
    }
  }
  if (entry) {
    dest.hidden = false;
    dest.textContent = `${entry.label || "Robinhood MCP (••6892)"}\n${entry.address}`;
  } else {
    dest.hidden = showPick;
    dest.textContent = showPick ? "Choose a Robinhood address." : "";
  }
  const wait = entry && entry.left > 0 ? entry : (entries.length && entries.every((e) => e.left > 0) ? entries.slice().sort((x, y) => x.left - y.left)[0] : null);
  if (wait && wait.left > 0) { hold.hidden = false; hold.textContent = `Usable in ${fmtLeft(wait.left)}`; }
  else { hold.hidden = true; hold.textContent = ""; }
  return { entries, entry };
}
function trCoins(a, raw, unit) {
  if (!a || !raw) return null;
  if (unit === "usd") {
    const px = Number(a.priceUsd);
    if (!(px > 0)) return { error: "No price for that asset right now. Try again." };
    const coins = Number(raw) / px;
    if (!(coins > 0) || !Number.isFinite(coins)) return { error: "Enter an amount like 10." };
    return { coins, rawCoins: formatUnitsStr(parseUnitsStr(coins.toFixed(Math.min(a.decimals, 12)), a.decimals) || 0n, a.decimals, a.decimals).replace(/,/g, ""), usd: Number(raw) };
  }
  const n = Number(raw);
  if (!(n > 0) || !Number.isFinite(n)) return { error: "Enter an amount like 0.01." };
  return { coins: n, rawCoins: raw, usd: n * Number(a.priceUsd) };
}
function trCheck() {
  const a = trAsset(); const v = walletView || {}, caps = v.caps || {};
  const r = { a };
  if (!a) return { ...r, entries: [], entry: null, addrErr: "Nothing to transfer on this network." };
  if (!a.rhOk) return { ...r, entries: [], entry: null, addrErr: "Robinhood doesn't support this coin." };
  const { entries, entry } = trRenderDest();
  r.entries = entries; r.entry = entry;
  if (!entries.length) r.addrErr = "none";
  else if (!entry) r.addrErr = "pick";
  else if (entry.left > 0) { r.addrErr = "pending"; r.left = entry.left; }
  else r.to = entry.address;
  if (r.to && !rhExecOk(a)) r.execErr = `Sending on ${chainLabel(a.chain)} isn't available yet.`;
  const raw = $("tr-amount") ? $("tr-amount").value.trim() : "";
  if (raw) {
    const parsed = trCoins(a, raw, tr.unit);
    if (parsed.error) r.amtErr = parsed.error;
    else {
      const base = parseUnitsStr(parsed.rawCoins, a.decimals);
      if (base == null || base <= 0n) r.amtErr = "Enter an amount like 0.01.";
      else {
        r.base = base; r.raw = parsed.rawCoins; r.usd = parsed.usd;
        const bal = parseUnitsStr(String(Number(a.qty).toFixed(Math.min(a.decimals, 18))), a.decimals) || 0n;
        const nat = CHAIN_INFO[a.chain].native, reserveN = a.chain === "solana" ? SOL_RESERVE : gasReserveFor(caps, a.chain);
        const nd = a.chain === "solana" ? 9 : 18;
        const keep = parseUnitsStr(reserveN.toFixed(8), nd) || 0n;
        if (a.native && base > bal - keep) r.amtErr = `Keep ${reserveN} ${nat} for network fees. Max is ${bal > keep ? formatUnitsStr(bal - keep, nd, 6) : "0"} ${nat} before the network fee.`;
        else if (!a.native && base > bal) r.amtErr = `You only have ${fmtCoins(a.qty)} ${a.symbol}.`;
        else if (!(r.usd > 0)) r.amtErr = "No price for that asset right now. Try again.";
        else if (r.usd > Number(caps.maxTradeUsd || 25) + 0.005) r.amtErr = `Over the ${money(caps.maxTradeUsd || 25)} per-transaction limit (this is about ${money(r.usd)}).`;
        else if (caps.remainingTodayUsd != null && r.usd > Number(caps.remainingTodayUsd) + 0.005) r.amtErr = `Over today's limit: ${money(caps.remainingTodayUsd)} left of ${money(caps.maxDailyUsd || 50)}.`;
      }
    }
  }
  return r;
}
function trRender() {
  if (!tr.open) return;
  trFillAssets();
  const a = trAsset();
  const c = trCheck();
  const none = $("tr-none"), ready = $("tr-ready");
  const noDest = !c.entries || !c.entries.length;
  if (none) none.hidden = !noDest;
  if (ready) ready.hidden = noDest;
  if (noDest) {
    const msg = $("tr-none-msg");
    if (msg) msg.textContent = 'Add your Robinhood MCP account (••6892) deposit address, copied from Receive in the Robinhood app.';
  }
  const v = walletView || {}, caps = v.caps || {};
  if (a) {
    const nat = CHAIN_INFO[a.chain].native, reserveN = a.chain === "solana" ? SOL_RESERVE : gasReserveFor(caps, a.chain);
    if ($("tr-bal")) $("tr-bal").textContent = `Balance: ${fmtCoins(a.qty)} ${a.symbol} on ${CHAIN_INFO[a.chain].label}`;
    if ($("tr-reserve")) $("tr-reserve").textContent = `${reserveN} ${nat}`;
    if ($("tr-sub")) $("tr-sub").textContent = `From your ${CHAIN_INFO[a.chain].label} wallet`;
    const note = $("tr-asset-note");
    if (note) {
      if (!a.rhOk) { note.hidden = false; note.textContent = "Robinhood doesn't support this coin."; }
      else if (c.execErr) { note.hidden = false; note.textContent = c.execErr; }
      else { note.hidden = true; note.textContent = ""; }
    }
    for (const b of document.querySelectorAll("#tr-unit [data-unit='coin'], #tr-unit [data-unit='sol']")) b.textContent = a.symbol;
  }
  if ($("tr-usd")) $("tr-usd").textContent = c.usd ? `≈ ${usdSmall(c.usd)}` : "—";
  if ($("tr-caps")) $("tr-caps").textContent = `${money(caps.maxTradeUsd || 25)} per tx · ${money(caps.remainingTodayUsd ?? caps.maxDailyUsd ?? 50)} left today`;
  const g = tr.gas && tr.gas.key === trGasKey(c) ? tr.gas : null;
  if ($("tr-gas")) $("tr-gas").textContent = g ? (g.error ? "Unavailable" : `${g.nativeText} ${CHAIN_INFO[a.chain].native}${g.usd != null ? ` (~${feeUsd(g.usd)})` : ""}`) : (c.to && c.base && !c.amtErr && !c.addrErr ? "Estimating…" : "—");
  const err = $("tr-err"); const e2 = (c.addrErr === "pick" ? "Choose a Robinhood address." : "") || c.amtErr || (g && g.error) || "";
  if (err) { err.textContent = e2; err.hidden = !e2; }
  const canAmt = !!(c.entry && !(c.entry.left > 0) && a && a.rhOk && rhExecOk(a) && !c.execErr);
  if ($("tr-amt-wrap")) $("tr-amt-wrap").hidden = !(c.entries && c.entries.length);
  if ($("tr-amount")) $("tr-amount").disabled = !canAmt;
  if ($("tr-max")) $("tr-max").disabled = !canAmt;
  if ($("tr-review")) $("tr-review").disabled = !(c.to && !c.addrErr && !c.execErr && c.base && !c.amtErr && g && !g.error);
  if (c.to && !c.addrErr && !c.execErr && c.base && !c.amtErr && !g) trQueueGas(c);
}
const trGasKey = (c) => c.a && c.to && c.raw ? `${snKey(c.a)}>${c.to}:${c.raw}` : "";
function trQueueGas(c) {
  clearTimeout(tr.timer);
  const key = trGasKey(c), mine = ++tr.seq;
  tr.timer = setTimeout(async () => {
    try {
      const r = await fetch(API + "/wallet/sol-quote", { method: "POST", headers: { ...(await authHeaders()), "Content-Type": "application/json" }, body: JSON.stringify({ symbol: c.a.symbol, to: c.to, amount: c.raw, purpose: "transfer_to_robinhood" }) });
      const d = await r.json().catch(() => ({}));
      if (mine !== tr.seq || !tr.open) return;
      const p = (d.problems && d.problems[0]) || (d.error ? d : null);
      const ge = d.gasEstimate || {};
      if (!r.ok && !d.gasEstimate) tr.gas = { key, error: WALLET_ERR[d.error] || "Couldn't get a network fee estimate. Try again." };
      else tr.gas = { key, nativeText: String(ge.native ?? "—"), usd: ge.usd, rent: Number(ge.ataRent) || 0, rentUsd: Number(ge.ataRentUsd) || 0, usdEstimate: d.usdEstimate, error: p ? solProblemText(p) : null };
    } catch { if (mine !== tr.seq || !tr.open) return; tr.gas = { key, error: "Couldn't reach the server for a fee estimate. Try again." }; }
    trRender();
  }, 450);
}
async function trMax() {
  const a = trAsset(); if (!a) return;
  const caps = (walletView || {}).caps || {};
  const bal = parseUnitsStr(String(Number(a.qty).toFixed(Math.min(a.decimals, 18))), a.decimals) || 0n;
  let max = bal;
  if (a.native && a.chain === "solana") {
    const keep = parseUnitsStr(SOL_RESERVE.toFixed(9), 9) + 20000n;
    max = bal > keep ? bal - keep : 0n;
  }
  const capUsd = Math.min(Number(caps.maxTradeUsd || 25), caps.remainingTodayUsd != null ? Number(caps.remainingTodayUsd) : Infinity);
  const capCoins = capUsd / Number(a.priceUsd);
  if (Number.isFinite(capCoins) && capCoins > 0) {
    const capBase = BigInt(Math.floor(capCoins * 10 ** Math.min(a.decimals, 9) * 0.995)) * 10n ** BigInt(Math.max(0, a.decimals - 9));
    if (capBase < max) max = capBase;
  }
  const coins = max > 0n ? formatUnitsStr(max, a.decimals, a.decimals).replace(/,/g, "") : "0";
  if (tr.unit === "usd") $("tr-amount").value = (Number(coins) * Number(a.priceUsd)).toFixed(2);
  else $("tr-amount").value = coins;
  tr.gas = null; trRender();
}
function trReview() {
  const c = trCheck(); const g = tr.gas;
  if (!(c.to && c.base && !c.addrErr && !c.amtErr && g && !g.error)) return;
  const a = c.a, v = walletView || {};
  const list = $("tr-review-list"); list.replaceChildren();
  const row = (k, val, cls) => { const d = el("div"); d.append(el("dt", null, k), el("dd", cls || null, val)); list.append(d); };
  row("Asset", a.symbol);
  row("Amount", `${c.raw} ${a.symbol}`);
  row("USD value", `≈ ${usdSmall(c.usd)}`);
  row("Est. network fee", `${g.nativeText} ${CHAIN_INFO[a.chain].native}${g.usd != null ? ` (~${feeUsd(g.usd)})` : ""}`);
  row("Destination", `${c.entry.label || "Robinhood MCP (••6892)"}\n${c.to}`, "addr");
  if (a.chain === "solana") row("SOL kept for fees", `${SOL_RESERVE} SOL always stays in the wallet`);
  const prot = v.protect || {}; const rolling = Number(prot.rollingSendUsd || 0) + c.usd;
  if (prot.thresholdUsd != null && rolling > Number(prot.thresholdUsd)) row("Hold", `Over your ${money(prot.thresholdUsd)} daily threshold: this transfer will be on hold for ${prot.delayHours}h before it can be approved.`);
  row("Next", "Waits for your approval: 2FA code on the website, or yes in chat");
  list.querySelectorAll("dd.addr").forEach((x) => { x.style.whiteSpace = "pre-wrap"; x.classList.add("addr-text"); });
  tr.step = "confirm"; trShowStep(); $("tr-msg").hidden = true;
}
async function trSubmit() {
  const c = trCheck(); if (tr.busy || !c.to || c.execErr || !rhExecOk(c.a)) return;
  const msg = $("tr-msg"); const show = (t, err) => { msg.textContent = t; msg.hidden = false; msg.classList.toggle("err", !!err); };
  tr.busy = true; $("tr-submit").disabled = true;
  try {
    const r = await fetch(API + "/wallet/orders", { method: "POST", headers: { ...(await authHeaders()), "Content-Type": "application/json" },
      body: JSON.stringify({ symbol: c.a.symbol, side: "send", chain: c.a.chain, to: c.to, amountType: "coins", amount: Number(c.raw), kind: "send", purpose: "transfer_to_robinhood", note: `Transfer ${c.raw} ${c.a.symbol} to Robinhood (${c.entry.label})` }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      const p = (d.problems && d.problems[0]) || d;
      let t = WALLET_ERR[d.error] || `Couldn't create the request (${d.error || r.status}).`;
      if (d.error === "recipient_pending" && p.usableAt) t = `Usable in ${fmtLeft(Date.parse(p.usableAt) - nowMs())}.`;
      else if (c.a.chain === "solana") t = solProblemText(p);
      if (d.error === "exceeds_trade_cap" && (d.max || p.max)) t += ` Max ${money(d.max || p.max)}.`;
      tr.step = "form"; trShowStep(); show(t, true);
    } else {
      const o = d.order;
      walletOrders = [o, ...walletOrders.filter((x) => x.id !== o.id)];
      const hold = o.hold ? ` It's on hold for ${o.hold.delayHours}h (over your ${money(o.hold.thresholdUsd)} daily threshold) and can't be approved until then.` : "";
      tr.step = "form"; trShowStep();
      show(`Transfer request created and waiting for your approval (Approve with 2FA below, or say yes in chat): ${orderTitle(o)} (≈ ${money(o.usdEstimate)}).${hold} Nothing has been sent.`);
      $("tr-amount").value = ""; tr.gas = null;
      renderTransferOrders(); loadWallet();
    }
  } catch { tr.step = "form"; trShowStep(); show("Couldn't reach the server. Try again.", true); }
  tr.busy = false; trRender(); $("tr-submit").disabled = false;
}
function renderTransferOrders() {
  const mine = (walletOrders || []).filter((o) => o.purpose === "transfer_to_robinhood").slice(0, 5);
  if ($("tr-orders-box")) $("tr-orders-box").hidden = !mine.length;
  if ($("tr-orders")) fillOrderList($("tr-orders"), mine);
}
function initTransfer() {
  if (!$("tr-open") || !$("tr")) return;
  loadWallet();
  $("tr-open").addEventListener("click", openTransfer);
  $("tr-close").addEventListener("click", closeTransfer);
  $("tr").addEventListener("click", (e) => { if (e.target === $("tr")) closeTransfer(); });
  $("tr-asset").addEventListener("change", () => { tr.key = $("tr-asset").value; tr.toId = null; tr.gas = null; $("tr-amount").value = ""; $("tr-msg").hidden = true; trRender(); });
  $("tr-dest-pick").addEventListener("click", (e) => { const b = e.target.closest("button[data-id]"); if (!b || b.disabled) return; tr.toId = b.dataset.id; tr.gas = null; $("tr-msg").hidden = true; trRender(); });
  $("tr-amount").addEventListener("input", () => { tr.gas = null; $("tr-msg").hidden = true; trRender(); });
  $("tr-unit").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-unit]"); if (!b) return;
    const next = b.dataset.unit === "usd" ? "usd" : "coin";
    if (next === tr.unit) return;
    const a = trAsset(); const raw = $("tr-amount").value.trim();
    if (a && raw && Number(raw) > 0 && Number(a.priceUsd) > 0) {
      if (next === "usd") $("tr-amount").value = (Number(raw) * Number(a.priceUsd)).toFixed(2);
      else {
        const coins = Number(raw) / Number(a.priceUsd);
        const base = parseUnitsStr(coins.toFixed(Math.min(a.decimals, 12)), a.decimals) || 0n;
        $("tr-amount").value = formatUnitsStr(base, a.decimals, a.decimals).replace(/,/g, "");
      }
    }
    tr.unit = next;
    for (const x of $("tr-unit").querySelectorAll("button")) { const on = (x.dataset.unit === "usd" ? "usd" : "coin") === tr.unit; x.classList.toggle("on", on); x.setAttribute("aria-pressed", String(on)); }
    tr.gas = null; trRender();
  });
  $("tr-max").addEventListener("click", trMax);
  $("tr-review").addEventListener("click", trReview);
  $("tr-back").addEventListener("click", () => { tr.step = "form"; trShowStep(); });
  $("tr-submit").addEventListener("click", trSubmit);
  cancelWalletOrder($("tr-orders"));
}

function initSwapSend() {
  $("sw-close").addEventListener("click", closeSwap);
  $("sw").addEventListener("click", (e) => { if (e.target === $("sw")) closeSwap(); });
  $("sw-from").addEventListener("change", () => { sw.from = $("sw-from").value; sw.quote = null; swFillSelects(); swRender(); });
  $("sw-to").addEventListener("change", () => { sw.to = $("sw-to").value; sw.quote = null; swRender(); });
  $("sw-flip").addEventListener("click", () => { const f = sw.from; sw.from = sw.to; sw.to = f; sw.quote = null; swFillSelects(); swRender(); });
  $("sw-amount").addEventListener("input", () => { $("sw-msg").hidden = true; swRender(); });
  $("sw-submit").addEventListener("click", submitSwap);
  cancelWalletOrder($("sw-orders"));
  $("tb-close").addEventListener("click", closeThorBuy);
  $("tb").addEventListener("click", (e) => { if (e.target === $("tb")) closeThorBuy(); });
  $("tb-from").addEventListener("change", () => { tb.chain = $("tb-from").value; tb.quote = null; $("tb-msg").hidden = true; tbRender(); });
  $("tb-amount").addEventListener("input", () => { $("tb-msg").hidden = true; tbRender(); });
  $("tb-submit").addEventListener("click", submitThorBuy);
  $("mb-close").addEventListener("click", closeMissionBuy);
  $("mb").addEventListener("click", (e) => { if (e.target === $("mb")) closeMissionBuy(); });
  $("mb-amount").addEventListener("input", () => { $("mb-msg").hidden = true; mbRender(); });
  $("mb-submit").addEventListener("click", submitMissionBuy);
  cancelWalletOrder($("mb-orders"));
  cancelWalletOrder($("tb-orders"));
  $("sn-close").addEventListener("click", closeSend);
  $("sn").addEventListener("click", (e) => { if (e.target === $("sn")) closeSend(); });
  $("sn-asset").addEventListener("change", () => { sn.key = $("sn-asset").value; sn.gas = null; $("sn-amount").value = ""; $("sn-msg").hidden = true; snRender(); });
  $("sn-to").addEventListener("input", () => { sn.gas = null; $("sn-msg").hidden = true; snRender(); });
  if ($("sn-tag")) $("sn-tag").addEventListener("input", () => { sn.gas = null; $("sn-msg").hidden = true; snRender(); });
  $("sn-amount").addEventListener("input", () => { sn.gas = null; $("sn-msg").hidden = true; snRender(); });
  $("sn-allow").addEventListener("click", (e) => { const b = e.target.closest("button[data-addr]"); if (!b || b.disabled) return; $("sn-to").value = b.dataset.addr; sn.gas = null; snRender(); });
  $("sn-max").addEventListener("click", snMax);
  $("sn-review").addEventListener("click", snReview);
  $("sn-back").addEventListener("click", () => { sn.step = "form"; snShowStep(); });
  $("sn-submit").addEventListener("click", snSubmit);
  cancelWalletOrder($("sn-orders"));
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") { if (tb.open) closeThorBuy(); else if (mb.open) closeMissionBuy(); else if (sw.open) closeSwap(); else if (sn.open) closeSend(); else if (tr.open) closeTransfer(); } });
}

const WALLET_STATUS = {
  awaiting_approval: ["Waiting for your approval", "wait"], approved: ["Approved", "ok"], executing: ["Sending…", "wait"], approving: ["Approving token…", "wait"],
  submitted: ["Submitted", "wait"], checking: ["Checking…", "wait"], unconfirmed: ["Not confirmed", "bad"], confirmed: ["Confirmed", "ok"], failed: ["Failed", "bad"], rejected: ["Rejected", "bad"], declined: ["Declined", "off"],
  canceled: ["Canceled", "off"], canceled_by_user: ["Canceled", "off"],
  swapping: ["Swapping on THORChain…", "wait"], refunded: ["Refunded", "off"],
};
async function loadWalletOrders() {
  try {
    const r = await fetch(API + "/wallet/orders?t=" + Date.now(), { headers: await authHeaders(), cache: "no-store" });
    if (!r.ok) return;
    const d = await r.json();
    walletOrders = Array.isArray(d.orders) ? d.orders : [];
    // A Solana send that was still confirming: ask the Worker to settle it (re-checks the same signature; never re-signs).
    const pend = walletOrders.filter((o) => o.side === "send" && (o.chain === "solana" || o.chain === "xrpl") && o.status === "submitted").slice(0, 2);
    if (pend.length && !loadWalletOrders.settling) {
      loadWalletOrders.settling = true;
      Promise.all(pend.map(async (o) => { try { await fetch(API + "/wallet/orders/" + encodeURIComponent(o.id) + "/check", { method: "POST", headers: await authHeaders() }); } catch { /* next load */ } }))
        .finally(() => { setTimeout(() => { loadWalletOrders.settling = false; }, 15000); });
    }
    // A $MISSION buy whose chain check is overdue (its alarm didn't run): ask the Worker for the same read-only check (never signs or sends).
    const mpend = walletOrders.filter((o) => o.kind === "stonfi" && o.status === "checking" && (!(o.execution && o.execution.nextRetryAt) || Date.parse(o.execution.nextRetryAt) < nowMs() - 60000)).slice(0, 2);
    if (mpend.length && !loadWalletOrders.tonChecking) {
      loadWalletOrders.tonChecking = true;
      Promise.all(mpend.map(async (o) => { try { await fetch(API + "/wallet/orders/" + encodeURIComponent(o.id) + "/check", { method: "POST", headers: await authHeaders() }); } catch { /* next load */ } }))
        .finally(() => { setTimeout(() => { loadWalletOrders.tonChecking = false; }, 60000); });
    }
    // A THORChain BTC buy that's still on its way: ask the Worker to read its status (never signs anything).
    const tpend = walletOrders.filter((o) => o.kind === "thorchain" && (o.status === "submitted" || o.status === "swapping")).slice(0, 2);
    if (tpend.length && !loadWalletOrders.thorSettling) {
      loadWalletOrders.thorSettling = true;
      Promise.all(tpend.map(async (o) => { try { await fetch(API + "/wallet/orders/" + encodeURIComponent(o.id) + "/check", { method: "POST", headers: await authHeaders() }); } catch { /* next load */ } }))
        .finally(() => { setTimeout(() => { loadWalletOrders.thorSettling = false; }, 30000); });
    }
    renderWalletOrders();
    if (tb.open) renderThorOrders();
    if (mb.open) renderMissionOrders();
    if (sw.open) renderSwapOrders();
    if (sn.open) renderSendOrders();
    if (tr.open) renderTransferOrders();
  } catch { /* keep */ }
}
function renderWalletOrders() {
  const box = $("wd-orders-box"), ul = $("wd-orders");
  const a = walletAsset(wd.sym);
  const mine = walletOrders.filter((o) => o.symbol === wd.sym || (a && a.native && o.kind === "swap" && o.chain === (a.perChain && a.perChain[wd.chain] ? wd.chain : a.chain))).slice(0, 5);
  box.hidden = !mine.length;
  fillOrderList(ul, mine);
}

async function copyText(t) {
  try { await navigator.clipboard.writeText(t); return true; } catch { /* fallback */ }
  try { const ta = document.createElement("textarea"); ta.value = t; ta.style.position = "fixed"; ta.style.opacity = "0"; document.body.append(ta); ta.select(); const ok = document.execCommand("copy"); ta.remove(); return ok; } catch { return false; }
}


function renderWalletRecv(v) {
  const box = $("wallet-recv");
  if (!box) return;
  const hasEvm = !!(v && v.address);
  const hasBtc = !!selfCustodyBtcEntry();
  const hasDoge = !!(dogeView && dogeView.address);
  const hasXrpHot = !!(xrpHotView && xrpHotView.address);
  if (acctMode !== "wallet" || (!hasEvm && !hasBtc && !hasDoge && !hasXrpHot && !(v && v.solAddress))) { box.hidden = true; return; }
  const sel = $("wallet-recv-net");
  if (sel && WALLET_CHAIN_OPTS.includes(walletChain) && sel.value !== walletChain) sel.value = walletChain;
  const code = $("wallet-recv-addr");
  const copy = $("wallet-recv-copy");
  const note = $("wallet-recv-note");
  const setup = $("wallet-recv-setup");
  if (walletChain === "all") {          // All networks: no single address is valid for every chain
    if (code) { code.hidden = true; code.textContent = ""; code.removeAttribute("title"); delete code.dataset.full; }
    if (setup) { setup.hidden = true; setup.textContent = ""; }
    if (copy) copy.hidden = true;
    const qrAll = $("wallet-recv-qr"); if (qrAll) { qrAll.hidden = false; qrAll.disabled = false; }
    if (note) { note.hidden = false; note.textContent = "Pick a network above to see its receive address, or tap Receive to choose one."; }
    box.hidden = false;
    return;
  }
  if (walletChain === "bitcoin") {
    const row = selfCustodyBtcEntry();
    const addr = row && row.address;
    if (code) {
      if (addr) { code.hidden = false; code.textContent = shortAddr(addr); code.title = addr; code.dataset.full = addr; }
      else { code.hidden = true; code.textContent = ""; code.removeAttribute("title"); delete code.dataset.full; }
    }
    if (setup) {
      if (addr) { setup.hidden = true; setup.textContent = ""; }
      else {
        setup.hidden = false;
        setup.replaceChildren();
        setup.append(document.createTextNode("No self-custody Bitcoin address yet. "));
        const a = document.createElement("a");
        a.href = "security.html#bitcoin";
        a.textContent = "Add one in Security";
        setup.append(a);
      }
    }
    if (copy) copy.hidden = !addr;
    const qrBtn = $("wallet-recv-qr"); if (qrBtn) qrBtn.hidden = !addr;
    if (note) {
      note.hidden = !addr;
      if (addr) note.textContent = "Bitcoin only. Don't send Ethereum, BNB, Solana, or other coins to this address.";
    }
    box.hidden = false;
    return;
  }
  if (walletChain === "xrpl") {
    const addr = xrpHotView && xrpHotView.address;
    if (code) {
      if (addr) { code.hidden = false; code.textContent = shortAddr(addr); code.title = addr; code.dataset.full = addr; }
      else { code.hidden = true; code.textContent = ""; code.removeAttribute("title"); delete code.dataset.full; }
    }
    if (setup) { setup.hidden = !!addr; setup.textContent = addr ? "" : "Loading the XRP Hot Wallet address…"; }
    if (copy) copy.hidden = !addr;
    const qrBtn = $("wallet-recv-qr"); if (qrBtn) qrBtn.hidden = !addr;
    if (note) { note.hidden = !addr; if (addr) note.textContent = XRP_LABEL.hot + ": " + XRP_RECV_WARN; }
    box.hidden = false;
    return;
  }
  if (walletChain === "ton") {
    const addr = tonView && tonView.address;
    if (code) {
      if (addr) { code.hidden = false; code.textContent = shortAddr(addr); code.title = addr; code.dataset.full = addr; }
      else { code.hidden = true; code.textContent = ""; code.removeAttribute("title"); delete code.dataset.full; }
    }
    if (setup) { setup.hidden = false; setup.textContent = addr ? "" : TON_NO_WALLET; setup.hidden = !!addr; }
    if (copy) copy.hidden = !addr;
    const qrBtn = $("wallet-recv-qr"); if (qrBtn) qrBtn.hidden = !addr;
    if (note) { note.hidden = !addr; if (addr) note.textContent = TON_RECV_WARN; }
    box.hidden = false;
    return;
  }
  if (walletChain === "doge") {
    const addr = dogeView && dogeView.address;
    if (code) {
      if (addr) { code.hidden = false; code.textContent = shortAddr(addr); code.title = addr; code.dataset.full = addr; }
      else { code.hidden = true; code.textContent = ""; code.removeAttribute("title"); delete code.dataset.full; }
    }
    if (setup) { setup.hidden = !!addr; setup.textContent = addr ? "" : "Loading the Dogecoin address…"; }
    if (copy) copy.hidden = !addr;
    const qrBtn = $("wallet-recv-qr"); if (qrBtn) qrBtn.hidden = !addr;
    if (note) { note.hidden = !addr; if (addr) note.textContent = DOGE_RECV_WARN; }
    box.hidden = false;
    return;
  }
  if (walletChain === "solana") {
    const sol = v.solAddress || null;
    if (code) {
      if (sol) { code.hidden = false; code.textContent = shortAddr(sol); code.title = sol; code.dataset.full = sol; }
      else { code.hidden = true; code.textContent = ""; code.removeAttribute("title"); delete code.dataset.full; }
    }
    if (setup) { setup.hidden = !!sol; setup.textContent = "Solana wallet not set up yet"; }
    if (copy) copy.hidden = !sol;
    const qrBtn = $("wallet-recv-qr"); if (qrBtn) qrBtn.hidden = !sol;
    if (note) {
      note.hidden = !sol;
      if (sol) note.textContent = "Solana only. Don't send ETH, BNB, or Bitcoin here.";
    }
  } else {
    if (code) { code.hidden = false; code.textContent = shortAddr(v.address); code.title = v.address; code.dataset.full = v.address; }
    if (setup) setup.hidden = true;
    if (copy) copy.hidden = false;
    const qrBtn = $("wallet-recv-qr"); if (qrBtn) qrBtn.hidden = !v.address;
    if (note) {
      note.hidden = false;
      note.textContent = walletChain === "base"
        ? "Base network only. Send only ETH or cbBTC (Coinbase Wrapped BTC) on Base to this address. Don't send Ethereum, BNB Smart Chain, Solana, or real Bitcoin here."
        : "BNB Smart Chain and Base use the same address. Don't send Solana, TON, or Bitcoin here.";
    }
  }
  box.hidden = false;
}

const TX_TYPE = { buy: "Buy", sell: "Sell", swap: "Swap", deposit: "Deposit", withdraw: "Withdraw", transfer_to_robinhood: "Transfer to Robinhood" };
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
const TX_EXPLORER_NAME = { bsc: "BscScan", eth: "Etherscan", base: "BaseScan", solana: "Solscan", bitcoin: "mempool.space", doge: "Dogechain", xrpl: "XRPScan", ton: "Tonviewer" };
function shortHash(h) { const x = String(h || ""); return x.length > 16 ? x.slice(0, 6) + "…" + x.slice(-4) : x; }
function txAmount(qty, sym) {   // exact on-chain amount, never rounded to 0
  const x = Number(qty);
  if (!Number.isFinite(x)) return "—";
  if (x > 0 && x < 1) return x.toLocaleString("en-US", { maximumSignificantDigits: 9, maximumFractionDigits: 18 });   // e.g. 0.000191703043 ETH
  return x.toLocaleString("en-US", { maximumFractionDigits: sym === "BTC" || sym === "CBBTC" || sym === "DOGE" ? 8 : sym === "XRP" ? 6 : x >= 1e6 ? 2 : 6 });
}
// One on-chain transfer = one row: network tag, in/out, exact amount, time (ET), counterparty, shortened TXID with copy, explorer link.
function onchainTxRow(t) {
  const li = document.createElement("li"); li.className = "tx-onchain"; li.dataset.chain = t.chain || ""; li.dataset.tx = t.txHash || "";
  const dir = t.dir || (t.type === "withdraw" ? "out" : "in");
  const sym = t.symbol;
  const left = document.createElement("div");
  const top = el("div", "tx-type");
  const tag = el("span", "chain-badge held tx-net", netTagLabel(t.chain, sym === "CBBTC" ? "BTC" : sym)); tag.dataset.net = t.chain || "";
  tag.title = netLabelLong(t.chain, sym === "CBBTC" ? "BTC" : sym);
  top.append(tag, el("span", "tx-dir " + dir, dir === "in" ? "↓ In" : "↑ Out"), el("span", "tx-kind", (t.orderType === "swap" ? " Swap" : dir === "in" ? " Received" : " Sent")));
  if (t.dust) {   // unrequested tiny payment (spam dust): flagged here until the Requests folder takes it
    li.classList.add("tx-dust"); li.dataset.folder = t.folder || "requests";
    const d = el("span", "tx-dust-flag", " Dust · Requests"); d.title = t.note || "A tiny payment you didn't ask for. It belongs in Requests, not your history."; top.append(d);
  }
  // An unconfirmed (mempool) transfer has no block time yet: say so, with the stable first-seen time the Worker recorded.
  const waiting = t.pending === true || String(t.status || "").toLowerCase() === "pending";
  left.append(top, el("div", "tx-when", waiting ? "Waiting for confirmation" + (t.at ? " · first seen " + formatEtDateTime(t.at) : "") : formatEtDateTime(t.at)));
  const right = document.createElement("div");
  right.append(el("div", "tx-amt " + dir, `${dir === "in" ? "+" : "−"}${txAmount(t.qty, sym)} ${sym === "CBBTC" ? "cbBTC" : sym}`));
  const bits = [];
  if (t.value != null && Number.isFinite(Number(t.value))) bits.push(moneySmall(t.value));
  if (bits.length) right.append(el("div", "tx-usd", bits.join(" · ")));
  li.append(left, right);
  const meta = el("div", "tx-meta");
  if (t.counterparty) {
    const cp = el("span", "tx-cp", `${dir === "in" ? "From" : "To"} `); const code = el("code", null, shortAddr(t.counterparty)); code.title = t.counterparty; cp.append(code); meta.append(cp);
  }
  if (t.txHash) {
    const id = el("span", "tx-id", "TXID "); const code = el("code", "tx-hash", shortHash(t.txHash)); code.title = t.txHash; id.append(code);
    const cb = document.createElement("button"); cb.type = "button"; cb.className = "tx-copy"; cb.textContent = "Copy"; cb.setAttribute("aria-label", "Copy full transaction ID"); cb.dataset.hash = t.txHash;
    cb.addEventListener("click", async (e) => { e.stopPropagation(); const ok = await copyText(t.txHash); cb.textContent = ok ? "Copied" : "Copy failed"; setTimeout(() => { cb.textContent = "Copy"; }, 1400); });
    id.append(cb); meta.append(id);
  }
  li.append(meta);
  const foot = el("div", "tx-foot");
  foot.append(el("span", "tx-status", txStatusLabel(t.status) + (t.stale ? " · last good" : "")));
  if (t.explorerUrl) {
    const a = document.createElement("a");
    a.href = t.explorerUrl; a.target = "_blank"; a.rel = "noopener noreferrer";
    a.textContent = (TX_EXPLORER_NAME[t.chain] || "Explorer") + " ↗";
    foot.append(a);
  }
  li.append(foot);
  return li;
}
/* ------------------------------ Requests folder (inside each History section) ------------------------------ */
// The Worker sorts on-chain transfers: dust, unknown/spam tokens and look-alike senders go to Requests; the owner can move any item
// either way (stored by the Worker). Senders of items still in Requests are never offered as a send-to address.
let requestSenders = new Set();
function noteRequestSenders(list) { if (Array.isArray(list)) requestSenders = new Set(list.map((a) => String(a || "").toLowerCase())); }
async function loadRequestSenders() {
  try {
    const r = await fetch(API + "/activity/requests?t=" + Date.now(), { headers: await authHeaders(), cache: "no-store" });
    if (r.ok) noteRequestSenders((await r.json().catch(() => ({}))).requestSenders);
  } catch { /* keeps the last list */ }
}
const isRequestTx = (t) => !!t && t.bucket === "requests";
function markMoved(key, bucket) {   // the same item may sit in several cached lists (per coin, BTC/XRP cards)
  const fix = (t) => { if (t && t.requestKey === key && t.bucket !== bucket) { t.moved = !t.moved; t.bucket = bucket; } };
  for (const v of txCache.values()) (v.txs || []).forEach(fix);
  if (typeof btcView !== "undefined" && btcView && Array.isArray(btcView.txs)) btcView.txs.forEach(fix);
  if (typeof xrpView !== "undefined" && xrpView && Array.isArray(xrpView.txs)) xrpView.txs.forEach(fix);
  if (typeof xrpVaultTxsLast !== "undefined" && xrpVaultTxsLast && Array.isArray(xrpVaultTxsLast.txs)) xrpVaultTxsLast.txs.forEach(fix);
  if (typeof xrpHotView !== "undefined" && xrpHotView && xrpHotView.vault && Array.isArray(xrpHotView.vault.txs)) xrpHotView.vault.txs.forEach(fix);
}
function reqMoveBtn(t, bucket, rerender) {
  const b = document.createElement("button"); b.type = "button"; b.className = "tx-move";
  b.textContent = bucket === "history" ? "Move to History" : "Move to Requests";
  b.addEventListener("click", async (e) => {
    e.stopPropagation(); b.disabled = true; b.textContent = "Moving…";
    try {
      const r = await fetch(API + "/activity/requests", { method: "POST", headers: { ...(await authHeaders()), "Content-Type": "application/json" }, body: JSON.stringify({ key: t.requestKey, bucket, counterparty: t.counterparty || "" }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || String(r.status));
      noteRequestSenders(d.requestSenders);
      markMoved(t.requestKey, bucket);
      rerender();
    } catch { b.disabled = false; b.textContent = "Couldn't move. Try again"; }
  });
  return b;
}
// History rows go in the list; Requests rows go in a collapsed folder right under it. rowFn builds one row; rerender repaints after a move.
function paintTxWithRequests(prefix, list, empty, rows, rowFn, rerender, emptyText) {
  const hist = rows.filter((t) => !isRequestTx(t)), reqs = rows.filter(isRequestTx);
  const decorate = (t, li, inRequests) => {
    if (!t.requestKey) return li;
    const meta = el("div", "tx-req-meta");
    if (inRequests) meta.append(el("span", "tx-req-why", t.requestReason || "Not recognized"), el("span", "tx-req-warn", "Don't send to this address"));
    if (inRequests) meta.append(reqMoveBtn(t, "history", rerender));
    else if (t.moved) meta.append(reqMoveBtn(t, "requests", rerender));
    if (meta.childNodes.length) li.append(meta);
    return li;
  };
  if (hist.length) { list.replaceChildren(...hist.map((t) => decorate(t, rowFn(t), false))); list.hidden = false; empty.hidden = true; }
  else { list.hidden = true; list.replaceChildren(); empty.hidden = false; empty.textContent = emptyText; }
  let box = $(prefix + "-tx-req");
  if (!reqs.length) { if (box) box.hidden = true; return; }
  if (!box) {
    box = document.createElement("details"); box.id = prefix + "-tx-req"; box.className = "tx-req";
    box.append(document.createElement("summary"), el("p", "muted small tx-req-note", "Transfers we didn't recognize: dust, unknown tokens and look-alike senders (often address poisoning). Never send to these addresses. Move an item to History if it's yours."));
    const ul = document.createElement("ul"); ul.className = "tx-list tx-req-list"; box.append(ul);
    list.after(box);
  }
  box.hidden = false;
  box.querySelector("summary").textContent = `Requests (${reqs.length})`;
  box.querySelector("ul").replaceChildren(...reqs.map((t) => decorate(t, rowFn(t), true)));
}
function txRow(t) {
  if (t.source === "onchain") return onchainTxRow(t);
  const li = document.createElement("li");
  const left = document.createElement("div");
  left.append(el("div", "tx-type", TX_TYPE[t.type] || t.type || "Transfer"), el("div", "tx-when", formatEtDateTime(t.at)));
  const right = document.createElement("div");
  const native = t.symbol === "ETH" || t.symbol === "BNB" || t.symbol === "BTC" || t.symbol === "SOL";
  const qty = t.qty == null ? "—" : `${coinQty(t.qty, native)} ${t.symbol}`;
  right.append(el("div", "tx-amt", qty));
  const bits = [];
  if (t.value != null && Number.isFinite(Number(t.value))) bits.push(moneySmall(t.value));
  if (t.price != null && Number.isFinite(Number(t.price))) bits.push((Number(t.price) < 1 ? chartMoney(t.price) : money(t.price)) + "/" + t.symbol);
  if (bits.length) right.append(el("div", "tx-usd", bits.join(" · ")));
  li.append(left, right);
  const foot = el("div", "tx-foot");
  const st = txStatusLabel(t.status) + (t.stale ? " · last good" : "");
  foot.append(el("span", "tx-status", st));
  if (t.explorerUrl) {
    const a = document.createElement("a");
    a.href = t.explorerUrl; a.target = "_blank"; a.rel = "noopener noreferrer";
    a.textContent = (TX_EXPLORER_NAME[t.chain] || "Etherscan") + " ↗";
    foot.append(a);
  }
  li.append(foot);
  return li;
}
// Wallet detail / wallet chart sheet: only on-chain wallet activity (never Robinhood fills or any order rows), filtered to the selected network in a single-network view.
// A row counts as on-chain only when the Worker marked it source "onchain" and it carries a transaction hash. Orders (Robinhood snapshot, DAP orders, wallet orders)
// are matched by exact symbol on the server, so a Robinhood DOGE order reached the self-custody DOGE wallet's chart sheet before this check.
function isOnchainTx(t) { return !!t && t.source === "onchain" && !!t.txHash && t.venue !== "robinhood"; }
function walletTxFilter(txs) {
  const vc = viewChainsList();
  return txs.filter((t) => isOnchainTx(t) && (!vc || !t.chain || vc.includes(t.chain === "btc" ? "bitcoin" : t.chain)));
}
// The chart sheet (#cm) serves both the Robinhood MCP view and the Wallet view (cm.wallet). Only the Wallet view is on-chain only.
function walletHistoryView(prefix) { return prefix === "wd" || (prefix === "cm" && !!cm.wallet); }
function renderTxList(prefix, payload) {
  const box = $(prefix + "-tx");
  if (box) box.hidden = false;
  const list = $(prefix + "-tx-list"), empty = $(prefix + "-tx-empty");
  if (!list || !empty) return;
  const all = payload && Array.isArray(payload.txs) ? payload.txs : [];
  const walletHist = walletHistoryView(prefix);
  const txs = walletHist ? walletTxFilter(all) : all;
  const failed = !!(payload && (payload.error || (payload.errors && payload.errors.length)));
  const syncing = !!(payload && payload.syncing);
  if (payload && payload.requestSenders) noteRequestSenders(payload.requestSenders);
  const vc = walletHist ? viewChainsList() : null;
  const emptyText = syncing ? "Reading the chain history… this fills in over a few seconds."
    : failed ? "Couldn't load transactions. Try again in a moment."
    : vc && all.length ? `No transfers on ${walletChain === "evm" ? "the EVM networks" : netLabelLong(walletChain)} yet. Switch to All networks to see the rest.`
    : walletHist && isTonAsset({ symbol: String(prefix === "wd" ? wd.sym : cm.sym || "").toUpperCase() }) && !(tonView && tonView.address) ? TON_NO_WALLET + "."
    : "No transactions yet.";
  paintTxWithRequests(prefix, list, empty, txs, txRow, () => renderTxList(prefix, payload), emptyText);
}
async function loadTxHistory(prefix, symbol, tries = 0, keepSeq = 0) {
  symbol = String(symbol || "").trim().toUpperCase().replace(/-USD$/, "");
  const seq = keepSeq || ++txSeq;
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
    noteCostPayload(symbol, d);
    renderTxList(prefix, merged);
    if (d.costBasis) refreshWalletCostViews();
    if (d.syncing && tries < 8) setTimeout(() => { if (seq === txSeq) loadTxHistory(prefix, symbol, tries + 1, seq); }, 1500);   // the chain history is read in slices: keep going until it's complete
  } catch {
    if (seq !== txSeq) return;
    if (cached && cached.txs && cached.txs.length) renderTxList(prefix, { ...cached, stale: true });
    else renderTxList(prefix, { txs: [], error: true });
  }
}


/* ------------------------------ Bitcoin and XRP view-only cards ------------------------------ */
// Public addresses only. The Worker reads balance and transactions from public explorers. No key, no signing, no send.
// XRP is never connected to an account until the owner pastes a classic r-address (it may be a Coinbase deposit address).
let btcView = null, btcSeq = 0, btcLoaded = false;
let xrpView = null, xrpSeq = 0, xrpLoaded = false;
let xrpHotView = null, xrpHotSeq = 0;   // XRP Hot Wallet: public address, balance, 1 XRP reserve (from the Worker); no key, sends off
// SEND HOOK (XRP sends are OFF): when they're turned on, the Send form must call this for the destination. A saved Coinbase XRP
// deposit address needs Bradley's Coinbase memo (destination tag) before review; the Worker repeats the check (xrpSendGuard in xrp.js).
function xrpSendNeedsCoinbaseMemo(address) {
  const e = coinEntries(xrpView).find((x) => x && x.address === address);
  return e && /coinbase/i.test(e.heldAt || "") ? { required: true, savedMemo: e.memo || "" } : { required: false };
}
function xrpCoinbaseVersion() {
  const v = xrpView;
  if (!coinConfigured(v)) return { qty: null, note: "No Coinbase XRP address saved yet" };
  const cb = coinEntries(v).find((e) => /coinbase/i.test(e.heldAt || ""));
  if (!cb) return { qty: null, note: "No Coinbase XRP address saved yet" };
  const q = cb.balance && cb.balance.xrp;
  if (q != null && Number.isFinite(Number(q))) return { qty: Number(q), value: cb.valueUsd != null ? Number(cb.valueUsd) : null, note: "Balance read from Coinbase (view-only, can't move XRP)" };
  return { qty: null, note: coinbaseCardNote(v) || "Coinbase didn't return an XRP balance" };
}
// The XRP detail lists the three versions: XRP Hot Wallet, XRP Vault (not set up yet), XRP on Coinbase (view-only).
function xrpVersionRows() {
  const h = xrpHotView || {};
  let hotNote;
  if (h.activated === false) hotNote = "Self custody · not active yet: send at least 1 XRP";
  else if (h.reserveXrp != null && h.spendableXrp != null) hotNote = `Self custody · ${coinQty(h.spendableXrp, true, 6)} XRP spendable · ${coinQty(h.reserveXrp, true, 6)} XRP reserve (locked)`;
  else hotNote = "Self custody · reserve didn't load";
  if (h.stale) hotNote += " · last good";
  const cb = xrpCoinbaseVersion();
  return [
    { chain: "xrpl", version: "hot", label: XRP_LABEL.hot, qty: h.qty != null ? Number(h.qty) : null, value: h.valueUsd != null ? Number(h.valueUsd) : null, supported: true, note: hotNote },
    { chain: "xrp-vault", version: "vault", label: XRP_LABEL.vault, qty: null, value: null, supported: true, note: "" },   // filled in below from xrpVaultStatus(), same as the chart-window row and the main-page card
    { chain: "xrp-coinbase", version: "coinbase", label: XRP_LABEL.coinbase, qty: cb.qty, value: cb.qty != null ? (cb.value != null ? cb.value : null) : null, supported: true, note: cb.note },
  ];
}
// XRP chart window (Wallet view only): a single "XRP Vault" row reading "Not set up yet", directly above "Transaction History"
// (Bradley, 2026-12-09 final spec). No Hot Wallet or Coinbase rows here; no numbers.
function renderXrpVersions(sym, walletViewOn) {
  const box = $("cm-xrp-versions"), ul = $("cm-xrp-versions-list");
  if (!box || !ul) return;
  const show = !!walletViewOn && String(sym || "").toUpperCase() === "XRP";
  box.hidden = !show;
  ul.replaceChildren();
  if (!show) return;
  const li = document.createElement("li"); li.dataset.version = "vault"; li.classList.add("xrp-version");
  const st = xrpVaultStatus();
  const l = el("span"); l.append(el("span", "net", XRP_LABEL.vault), xrpVaultAddrLine("xv-addr"), el("div", "na xv-status", st.status));
  const vc = xrpVaultCostText(); if (vc) l.append(el("div", "na xv-cost", vc));
  const r = el("span", "r"); if (st.right) r.append(el("span", null, st.right));
  li.append(l, r); ul.append(li);
}
function xrpVaultCostText() {
  const v = xrpHotView && xrpHotView.vault && xrpHotView.vault.address === XRP_VAULT_ADDRESS ? xrpHotView.vault : null;
  const c = v && v.costBasis && v.costBasis.usd != null && Number.isFinite(Number(v.costBasis.usd)) ? Number(v.costBasis.usd) : null;
  return c == null ? "" : `Cost basis ${money(c)} (price when received)`;
}
// XRP Vault (self custody, view-only): public address only, balance from the public XRP Ledger via the Worker (/wallet/xrp/hot -> vault). No key, no seed, sends off.
const XRP_VAULT_ADDRESS = "rwFVD477o9imXNCUyZ6dv1mtHNDKbKddPk";
const XRP_VAULT_NOT_ACTIVE = "Not active yet: send at least 1 XRP";
let xrpVaultLoadFailed = false;   // the /wallet/xrp/hot request itself failed and there is no earlier answer
function xrpVaultStatus() {
  const v = xrpHotView && xrpHotView.vault && xrpHotView.vault.address === XRP_VAULT_ADDRESS ? xrpHotView.vault : null;
  if (!v) return xrpHotView || xrpVaultLoadFailed ? { status: "Balance didn't load" } : { status: "Loading balance…" };
  if (v.activated === false) return { status: XRP_VAULT_NOT_ACTIVE };
  if (v.qty == null || v.activated == null) return { status: "Balance didn't load" };
  let status;
  if (v.reserveXrp != null && v.spendableXrp != null) status = `${coinQty(v.spendableXrp, true, 6)} XRP spendable · ${coinQty(v.reserveXrp, true, 6)} XRP reserve (locked)`;
  else status = "Reserve didn't load";
  if (v.stale || v.balanceFailed) status += " · last good (balance didn't refresh)";
  return { status, right: `${coinQty(v.qty, true, 6)} XRP`, big: `${coinQty(v.qty, true, 6)} XRP`, usd: v.valueUsd != null ? money(v.valueUsd) : "" };
}
function xrpVaultAddrLine(cls) {
  const row = el("div", "xv-addr-row" + (cls ? " " + cls : ""));
  const code = document.createElement("code"); code.textContent = shortAddr(XRP_VAULT_ADDRESS); code.title = XRP_VAULT_ADDRESS;
  const btn = document.createElement("button"); btn.type = "button"; btn.className = "xv-copy"; btn.textContent = "Copy"; btn.setAttribute("aria-label", "Copy the XRP Vault address");
  btn.addEventListener("click", (e) => { e.stopPropagation(); copyVaultAddress(btn); });
  row.append(code, btn);
  return row;
}
async function copyVaultAddress(btn) {
  const ok = await copyText(XRP_VAULT_ADDRESS);
  btn.textContent = ok ? "Copied" : "Copy failed";
  setTimeout(() => { btn.textContent = "Copy"; }, 1500);
}
function renderXrpVaultCard() {
  const card = $("xrp-vault-card"); if (!card) return;
  const st = xrpVaultStatus();
  const bal = $("xrp-vault-bal"), usd = $("xrp-vault-usd"), note = $("xrp-vault-bal-note");
  if (st.big) { bal.textContent = st.big; if (usd) usd.textContent = st.usd || ""; if (note) { note.textContent = st.status; note.hidden = false; } }
  else { bal.textContent = st.status; if (usd) usd.textContent = ""; if (note) { note.textContent = ""; note.hidden = true; } }
  const cst = $("xrp-vault-cost"); if (cst) { const t = xrpVaultCostText(); cst.textContent = t; cst.hidden = !t; }
}
// XRP Vault card: its own history (read-only, public XRP Ledger account_tx via the Worker), with the collapsed Requests folder for dust, same row style as the Hot Wallet.
let xrpVaultTxsLast = null;
function renderXrpVaultHistory() {
  const list = $("xrp-vault-tx-list"), empty = $("xrp-vault-tx-empty");
  if (!list || !empty) return;
  const v = xrpHotView && xrpHotView.vault && xrpHotView.vault.address === XRP_VAULT_ADDRESS ? xrpHotView.vault : null;
  if (v && Array.isArray(v.txs)) xrpVaultTxsLast = v;
  const src = v && Array.isArray(v.txs) ? v : xrpVaultTxsLast;
  if (!src) {
    list.hidden = true; list.replaceChildren(); empty.hidden = false;
    empty.textContent = (v && v.historyFailed) || xrpVaultLoadFailed ? "Couldn't load transactions. Try again in a moment." : "Loading transactions…";
    const box = $("xrp-vault-tx-req"); if (box) box.hidden = true;
    return;
  }
  if (src.requestSenders) noteRequestSenders(src.requestSenders);
  paintTxWithRequests("xrp-vault", list, empty, src.txs, onchainTxRow, renderXrpVaultHistory, "No transactions yet.");
  for (const pre of ["cm", "wd"]) renderXrpVaultWindowHistory(pre);
}
// XRP chart window and XRP detail sheet: the Vault's own history (labeled "XRP Vault"), directly above the Hot Wallet's "Transaction History".
// Wallet view only; the Vault rows are never mixed into the Hot Wallet list.
function renderXrpVaultWindowHistory(pre) {
  const box = $(pre + "-xrp-vault-tx"), list = $(pre + "-xrp-vault-tx-list"), empty = $(pre + "-xrp-vault-tx-empty");
  if (!box || !list || !empty) return;
  const sym = String((pre === "wd" ? wd.sym : cm.sym) || "").toUpperCase();
  const walletOn = pre === "wd" ? acctMode === "wallet" : !!cm.wallet;
  const show = walletOn && sym === "XRP";
  box.hidden = !show;
  if (!show) return;
  const v = xrpHotView && xrpHotView.vault && xrpHotView.vault.address === XRP_VAULT_ADDRESS ? xrpHotView.vault : null;
  const src = v && Array.isArray(v.txs) ? v : xrpVaultTxsLast;
  if (!src) {
    list.hidden = true; list.replaceChildren(); empty.hidden = false;
    empty.textContent = (v && v.historyFailed) || xrpVaultLoadFailed ? "Couldn't load transactions. Try again in a moment." : "Loading transactions…";
    const rq = $(pre + "-xrp-vault-tx-req"); if (rq) rq.hidden = true;
    return;
  }
  paintTxWithRequests(pre + "-xrp-vault", list, empty, src.txs, onchainTxRow, () => renderXrpVaultWindowHistory(pre), "No transactions yet.");
}
// USDC on the XRP Ledger (Circle) held by the XRP Hot Wallet and the XRP Vault: a read-only field in the XRP window (chart window + detail sheet).
// Live from the Worker (/wallet/xrp/usdc -> public XRP Ledger account_lines). No trust line or a 0 balance reads 0; a read that failed reads a dash, never a made-up number.
let xrpUsdcView = null, xrpUsdcSeq = 0, xrpUsdcFailed = false;
function usdcQtyText(q) { return q == null ? "—" : coinQty(q, false, 6); }
function renderXrpUsdc(pre, show) {
  const box = $(pre + "-xrp-usdc"), dl = $(pre + "-xrp-usdc-list");
  if (!box || !dl) return;
  box.hidden = !show;
  dl.replaceChildren();
  if (!show) return;
  const d = xrpUsdcView;
  const row = (k, v, cls, note) => { const x = el("div"); const dd = el("dd", cls || null, v); if (note) dd.append(" ", el("small", "na", note)); x.append(el("dt", null, k), dd); dl.append(x); };
  if (!d) { row("USDC", xrpUsdcFailed ? "—" : "…", "na", xrpUsdcFailed ? "Balance didn't load" : "Loading balance…"); return; }
  const w = d.wallets || {};
  const val = (x) => (x != null && Number.isFinite(Number(x)) ? " · " + moneySmall(x) : "");
  const bal = el("div", "pos-bal"); bal.append(el("dt", null, "USDC"), el("dd", null, `${usdcQtyText(d.qty)} USDC${val(d.valueUsd)}`)); dl.append(bal);
  for (const k of ["hot", "vault"]) {
    const x = w[k]; if (!x) continue;
    const note = x.qty == null ? "balance didn't load" : x.trustline === false ? "no USDC trust line yet" : x.stale ? "last good" : "";
    row(x.label || (k === "hot" ? XRP_LABEL.hot : XRP_LABEL.vault), `${usdcQtyText(x.qty)} USDC`, x.qty == null ? "na" : null, note);
  }
}
function renderXrpUsdcAll() {
  renderXrpUsdc("cm", !!(cm.open && cm.wallet && String(cm.sym || "").toUpperCase() === "XRP"));
  renderXrpUsdc("wd", !!(wd.open && wd.sym === "XRP"));
}
async function loadXrpUsdc() {
  const seq = ++xrpUsdcSeq;
  try {
    const r = await fetch(API + "/wallet/xrp/usdc?t=" + Date.now(), { headers: await authHeaders(), cache: "no-store" });
    const d = await r.json().catch(() => ({}));
    if (seq !== xrpUsdcSeq) return;
    if (!r.ok) throw new Error(d.error || String(r.status));
    xrpUsdcView = d; xrpUsdcFailed = false;
  } catch {
    if (seq !== xrpUsdcSeq) return;
    xrpUsdcFailed = true;   // keep the last good answer if there was one
  }
  if (acctMode === "wallet") renderXrpUsdcAll();
}
let xrpHotRetries = 0;
async function loadXrpHot() {
  const seq = ++xrpHotSeq;
  try {
    const r = await fetch(API + "/wallet/xrp/hot?t=" + Date.now(), { headers: await authHeaders(), cache: "no-store" });
    const d = await r.json().catch(() => ({}));
    if (seq !== xrpHotSeq) return;
    if (!r.ok) throw new Error(d.error || String(r.status));
    xrpHotView = d;
    xrpVaultLoadFailed = false;
    // A receive price that hadn't loaded yet leaves the gain/loss as a dash: look again shortly (twice at most per page load).
    const unp = (c) => c && Number(c.unpriced) > 0;
    if ((unp(d.costBasis) || unp(d.vault && d.vault.costBasis)) && (xrpHotRetries = (typeof xrpHotRetries === "number" ? xrpHotRetries : 0) + 1) <= 2) setTimeout(loadXrpHot, 5000);
  } catch {
    if (seq !== xrpHotSeq) return;
    xrpVaultLoadFailed = true;
    if (xrpHotView) xrpHotView = { ...xrpHotView, errors: ["balance"], stale: true, ...(xrpHotView.vault ? { vault: { ...xrpHotView.vault, stale: true } } : {}) };   // keep the last good balance, flagged
    if (acctMode === "wallet") { renderXrpVaultCard(); renderXrpVaultHistory(); }
    return;
  }
  if (acctMode === "wallet") {
    if (walletView) renderWalletBalance(walletView); else paintDisplayedBalance();
    if (wd.open && wd.sym === "XRP") renderWalletDetail();
    if (cm.open && cm.wallet && cm.sym === "XRP") { renderXrpVersions(cm.sym, true); cmRenderPosition(); }
    renderXrpVaultCard();
    renderXrpVaultHistory();
  }
}
let tonView = null, tonSeq = 0;   // TON + $MISSION: view-only (public address, balances, prices from the Worker); no TON wallet yet; no key, sends off
let dogeView = null, dogeSeq = 0;   // Dogecoin: view-only (public address, balance, price from the Worker); no key, sends off
function btcFmt(n) {
  const x = Number(n);
  if (!Number.isFinite(x)) return "—";
  const t = x.toFixed(8).replace(/0+$/, "").replace(/\.$/, "");
  return t === "" ? "0" : t;
}
function syncCoinCards() {
  const on = acctMode === "wallet";
  for (const id of ["btc-card", "xrp-card", "xrp-vault-card", "cash-card"]) { const c = $(id); if (c) c.hidden = !on; }
  if (on) { renderXrpVaultCard(); renderXrpVaultHistory(); }
}

function coinEntries(v) {
  if (v && Array.isArray(v.addresses) && v.addresses.length) return v.addresses;
  if (v && v.address) return [{ ...v, id: v.id || "" }];
  return [];
}
function paintCoinBreakdown(kind, v) {
  const isBtc = kind === "btc";
  const ul = $(isBtc ? "btc-addr-list" : "xrp-addr-list");
  const single = $(isBtc ? "btc-addr-box" : null);
  if (single) single.hidden = true;
  const memoBox = $("xrp-memo-box");
  if (memoBox && !isBtc) memoBox.hidden = true;
  const legacyAddr = $(isBtc ? "btc-addr" : "xrp-addr");
  if (legacyAddr && !isBtc) {
    const wrap = legacyAddr.closest(".wallet-recv");
    if (wrap) wrap.hidden = true;
  }
  if (!ul) return;
  const entries = coinEntries(v);
  ul.replaceChildren();
  ul.hidden = !entries.length;
  for (const e of entries) {
    const item = document.createElement("li");
    item.className = "coin-addr-item";
    const row = document.createElement("div");
    row.className = "coin-addr-row";
    const held = document.createElement("span");
    held.className = "held";
    held.textContent = (e.heldAt && String(e.heldAt).trim()) || "Not set";
    const code = document.createElement("code");
    code.textContent = shortAddr(e.address);
    code.title = e.address;
    const copy = document.createElement("button");
    copy.type = "button"; copy.className = "btn-ghost"; copy.textContent = "Copy";
    copy.addEventListener("click", async () => {
      const ok = await copyText(e.address);
      copy.textContent = ok ? "Copied" : "Copy failed";
      setTimeout(() => { copy.textContent = "Copy"; }, 1500);
    });
    row.append(held, code, copy);
    if (!isBtc && e.memo) {
      const mem = document.createElement("span"); mem.textContent = "Memo " + e.memo;
      const cm = document.createElement("button"); cm.type = "button"; cm.className = "btn-ghost"; cm.textContent = "Copy memo";
      cm.addEventListener("click", async () => {
        const ok = await copyText(e.memo);
        cm.textContent = ok ? "Copied" : "Copy failed";
        setTimeout(() => { cm.textContent = "Copy memo"; }, 1500);
      });
      row.append(mem, cm);
    }
    const qty = isBtc ? (e.balance && e.balance.btc) : (e.balance && (e.balance.xrp != null ? e.balance.xrp : e.balance.btc));
    if (qty != null && !e.includedInCoinbaseTotal) {
      const amt = document.createElement("span");
      amt.textContent = (isBtc ? btcFmt(qty) + " BTC" : xrpFmt(qty) + " XRP") + (e.balanceLabel ? " · " + e.balanceLabel : "");
      row.append(amt);
    } else if (e.includedInCoinbaseTotal) {
      const amt = document.createElement("span"); amt.className = "muted"; amt.textContent = "included in Coinbase total";
      row.append(amt);
    }
    if (e.canSetAmount) {
      const btn = document.createElement("button");
      btn.type = "button"; btn.className = "btn-ghost";
      btn.textContent = e.balanceSource === "entered" ? "Edit" : "Set amount";
      btn.addEventListener("click", () => openSetAmount(kind, e.id, e));
      row.append(btn);
    }
    item.append(row);
    if (!isBtc && e.memo) {
      const note = document.createElement("p");
      note.className = "coin-addr-memo-note";
      note.textContent = "Always include memo " + e.memo + " when sending XRP to this address.";
      item.append(note);
    }
    ul.append(item);
  }
}
function coinConfigured(v) {
  return !!(v && v.configured && (v.address || (v.addresses && v.addresses.length)));
}

function coinbaseCardNote(v) {
  const reason = v && v.coinbase && v.coinbase.reason;
  if (reason) return reason;
  if (v && v.balanceNote) return v.balanceNote;
  const place = (v && v.heldAt && String(v.heldAt).trim()) || "Coinbase";
  return "Balance held at " + place + "; view it there";
}
function paintCoinbaseNote(id, v, hasAmt, elsewhere) {
  const note = $(id);
  if (!note) return;
  const text = hasAmt ? "" : ((v && v.coinbase && v.coinbase.reason) || (elsewhere ? coinbaseCardNote(v) : ""));
  if (text) { note.hidden = false; note.textContent = text; }
  else { note.hidden = true; note.textContent = ""; }
}
function renderBtcCard() {
  const card = $("btc-card");
  if (!card) return;
  const v = btcView;
  const configured = coinConfigured(v);
  $("btc-empty").hidden = !(btcLoaded && !configured);
  $("btc-body").hidden = !configured;
  if (!btcLoaded && !configured) { $("btc-empty").hidden = true; }
  if (!configured) return;
  const btcHas = v.balance && v.balance.btc != null;
  $("btc-bal").textContent = btcHas ? `${btcFmt(v.balance.btc)} BTC` : "— BTC";
  $("btc-usd").textContent = v.valueUsd != null ? money(v.valueUsd) : (btcHas && v.balance.btc === 0 ? "$0.00" : "");
  const btcSrc = $("btc-bal-src");
  if (btcSrc) { btcSrc.hidden = !v.balanceLabel; btcSrc.textContent = v.balanceLabel || ""; }
  paintCoinbaseNote("btc-bal-note", v, btcHas, !!(v.balanceHeldElsewhere));
  const btcSet = $("btc-set"); if (btcSet) btcSet.hidden = true;
  const buyBtn = $("btc-buy");
  if (buyBtn) { const rt = thorBuyRoute(); buyBtn.hidden = !selfCustodyBtcEntry(); buyBtn.disabled = !rt.ok; buyBtn.title = rt.ok ? "" : rt.reason; }
  paintCoinBreakdown("btc", v);
  const code = $("btc-addr");
  if (code) { code.textContent = shortAddr(v.address); code.title = v.address; code.dataset.full = v.address; }
  const txs = Array.isArray(v.txs) ? v.txs : [];
  const list = $("btc-tx-list"), empty = $("btc-tx-empty");
  if (v.requestSenders) noteRequestSenders(v.requestSenders);
  paintTxWithRequests("btc", list, empty, txs, btcTxRow, renderBtcCard, (v.errors || []).includes("transactions") ? "Couldn't load transactions. Try again in a moment." : "No transactions yet.");
  const bits = [];
  if (v.balance && v.balance.pendingSats) bits.push(`${btcFmt(Math.abs(v.balance.pendingBtc))} BTC ${v.balance.pendingSats > 0 ? "incoming" : "outgoing"} (unconfirmed)`);
  if (v.priceUsd) bits.push(`BTC ${money(v.priceUsd)}`);
  if (v.asOf) bits.push(formatEt(v.asOf));
  if (v.errors && v.errors.length) bits.push(v.stale ? "last good data" : "some data didn't load");
  $("btc-status").textContent = bits.join(" · ");
}
function btcTxRow(t) {
  const li = document.createElement("li");
  const left = document.createElement("div");
  const type = t.direction === "in" ? "Received" : t.direction === "out" ? "Sent" : "Moved within wallet";
  left.append(el("div", "tx-type", type), el("div", "tx-when", t.at ? formatEtDateTime(t.at) : "Waiting for confirmation"));
  const right = document.createElement("div");
  const sign = t.direction === "in" ? "+" : t.direction === "out" ? "−" : "";
  right.append(el("div", "tx-amt", `${sign}${btcFmt(t.btc)} BTC`));
  li.append(left, right);
  const foot = el("div", "tx-foot");
  foot.append(el("span", "tx-status", t.confirmed ? "Confirmed" : "Pending"));
  if (t.explorerUrl) {
    const a = document.createElement("a");
    a.href = t.explorerUrl; a.target = "_blank"; a.rel = "noopener noreferrer"; a.textContent = "mempool.space ↗";
    foot.append(a);
  }
  li.append(foot);
  return li;
}
async function loadBtc() {
  const seq = ++btcSeq;
  try {
    const r = await fetch(API + "/wallet/btc?t=" + Date.now(), { headers: await authHeaders(), cache: "no-store" });
    const d = await r.json().catch(() => ({}));
    if (seq !== btcSeq) return;
    if (!r.ok) throw new Error(d.error || String(r.status));
    btcView = d; btcLoaded = true;
    { const b = selfCustodyBtcAsset(); if (b) noteSelfCustodyQty("BTC", b.qty); }
  } catch {
    if (seq !== btcSeq) return;
    if (!btcView) { btcLoaded = true; btcView = { configured: false }; const e = $("btc-empty"); if (e) e.querySelector("p").textContent = "Couldn't load the Bitcoin card. Tap Refresh to try again."; }
    else { btcView = { ...btcView, errors: ["balance"], stale: true }; }
  }
  renderBtcCard();
  if (acctMode === "wallet") {
    if (walletView) renderWalletBalance(walletView);
    else paintDisplayedBalance();
  }
}
async function loadDoge() {
  const seq = ++dogeSeq;
  try {
    const r = await fetch(API + "/wallet/doge?t=" + Date.now(), { headers: await authHeaders(), cache: "no-store" });
    const d = await r.json().catch(() => ({}));
    if (seq !== dogeSeq) return;
    if (!r.ok) throw new Error(d.error || String(r.status));
    dogeView = d;
    noteSelfCustodyQty("DOGE", d.qty);   // a new receive/send moved the balance: re-read DOGE history + cost basis now (it showed a dash until a manual refresh)
  } catch {
    if (seq !== dogeSeq) return;
    if (dogeView) dogeView = { ...dogeView, errors: ["balance"], stale: true };   // keep the last good balance, flagged
    return;
  }
  if (acctMode === "wallet") {
    if (walletView) renderWalletBalance(walletView); else paintDisplayedBalance();
    if (wd.open && wd.sym === "DOGE") renderWalletDetail();
  }
}
async function loadTon() {
  const seq = ++tonSeq;
  try {
    const r = await fetch(API + "/wallet/ton?t=" + Date.now(), { headers: await authHeaders(), cache: "no-store" });
    const d = await r.json().catch(() => ({}));
    if (seq !== tonSeq) return;
    if (!r.ok) throw new Error(d.error || String(r.status));
    tonView = d;
    if (d && d.address) { noteSelfCustodyQty("TON", d.ton && d.ton.qty); noteSelfCustodyQty("MISSION", d.mission && d.mission.qty); noteSelfCustodyQty("BABYDOGE@ton", d.babydoge && d.babydoge.qty); }
  } catch {
    if (seq !== tonSeq) return;
    if (tonView) tonView = { ...tonView, errors: ["balance"], stale: true };
    return;
  }
  if (acctMode === "wallet") {
    if (walletView) renderWalletBalance(walletView); else paintDisplayedBalance();
    if (wd.open && (isTonAsset({ symbol: wd.sym }) || wd.sym === "BABYDOGE")) renderWalletDetail();
    if (cm.open && cm.wallet && cm.sym === "BABYDOGE") cmRenderPosition();
  }
  refreshMissionPriceFromPool(seq);
  refreshBabyDogeTonPriceFromPool(seq);
}
// BabyDoge on TON: when the Worker's BabyDoge/TON pool read failed (no price or its last-good copy), read the pool's last trade from the browser.
async function refreshBabyDogeTonPriceFromPool(seq) {
  const b0 = tonView && tonView.babydoge;
  if (!b0 || !tonView.address || (b0.priceUsd != null && !b0.priceCached)) return;
  let t = null;
  try { t = await babyDogeTonLastTrade(); } catch { /* keep what the Worker sent */ }
  if (!t || seq !== tonSeq || !tonView || !tonView.babydoge) return;
  const b = tonView.babydoge;
  if (b.priceUsd != null && b.priceAsOf && Date.parse(b.priceAsOf) > Date.parse(t.asOf)) return;
  const qty = Number(b.qty);
  tonView = { ...tonView, babydoge: { ...b, priceUsd: t.price, priceAsOf: t.asOf, priceSource: "geckoterminal", priceKind: t.kind, priceCached: false, priceError: null,
    valueUsd: b.qty != null && Number.isFinite(qty) ? Math.round(qty * t.price * 100) / 100 : null } };
  if (acctMode === "wallet") {
    if (walletView) renderWalletBalance(walletView); else paintDisplayedBalance();
    if (wd.open && wd.sym === "BABYDOGE") renderWalletDetail();
    if (cm.open && cm.wallet && cm.sym === "BABYDOGE") cmRenderPosition();
  }
}
// GeckoTerminal limits requests per source IP and the Worker's IPs are shared, so the Worker's $MISSION price read can come back empty or from its last-good copy
// (priceCached). Then the browser reads the pool's last trade itself (public data, mission-price.js) and shows that, with its own trade time.
async function refreshMissionPriceFromPool(seq) {
  const m0 = tonView && tonView.mission;
  if (!m0 || !tonView.address || (m0.priceUsd != null && !m0.priceCached)) return;
  let t = null;
  try { t = await missionLastTrade(); } catch { /* keep what the Worker sent */ }
  if (!t || seq !== tonSeq || !tonView || !tonView.mission) return;
  const m = tonView.mission;
  if (m.priceUsd != null && m.priceAsOf && Date.parse(m.priceAsOf) > Date.parse(t.asOf)) return;   // the Worker already has a newer trade
  const qty = Number(m.qty);
  tonView = { ...tonView, mission: { ...m, priceUsd: t.price, priceAsOf: t.asOf, priceSource: "geckoterminal", priceKind: t.kind, priceStale: false, priceCached: false,
    valueUsd: m.qty != null && Number.isFinite(qty) ? Math.round(qty * t.price * 100) / 100 : null } };
  if (acctMode === "wallet") {
    if (walletView) renderWalletBalance(walletView); else paintDisplayedBalance();
    if (wd.open && isTonAsset({ symbol: wd.sym })) renderWalletDetail();
    if (cm.open && cm.wallet) cmRenderPosition();
  }
}
function xrpFmt(n) {
  const x = Number(n);
  if (!Number.isFinite(x)) return "—";
  const t = x.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
  return t === "" ? "0" : t;
}
function renderXrpCard() {
  const card = $("xrp-card");
  if (!card) return;
  const v = xrpView;
  const configured = coinConfigured(v);
  $("xrp-empty").hidden = !(xrpLoaded && !configured);
  $("xrp-body").hidden = !configured;
  if (!xrpLoaded && !configured) { $("xrp-empty").hidden = true; }
  if (!configured) return;
  const shared = !!(v.memo);
  const place = (v.heldAt && String(v.heldAt).trim()) || "Coinbase";
  const qty = v.balance && (v.balance.xrp != null ? v.balance.xrp : v.balance.btc);
  const hasAmt = qty != null;
  if (hasAmt) {
    if ($("xrp-amt")) $("xrp-amt").hidden = false;
    $("xrp-bal").hidden = false;
    $("xrp-usd").hidden = false;
    $("xrp-bal").textContent = `${xrpFmt(qty)} XRP`;
    $("xrp-usd").textContent = v.valueUsd != null ? money(v.valueUsd) : (qty === 0 ? "$0.00" : "");
  } else if (shared) {
    if ($("xrp-amt")) $("xrp-amt").hidden = true;
    $("xrp-bal").hidden = true;
    $("xrp-usd").hidden = true;
    $("xrp-bal").textContent = "";
    $("xrp-usd").textContent = "";
  } else {
    if ($("xrp-amt")) $("xrp-amt").hidden = false;
    $("xrp-bal").hidden = false;
    $("xrp-usd").hidden = false;
    $("xrp-bal").textContent = "— XRP";
    $("xrp-usd").textContent = "";
  }
  paintCoinbaseNote("xrp-bal-note", v, hasAmt, !!(shared || v.balanceHeldElsewhere));
  const xrpSrc = $("xrp-bal-src");
  if (xrpSrc) { xrpSrc.hidden = !v.balanceLabel; xrpSrc.textContent = v.balanceLabel || ""; }
  const xrpSet = $("xrp-set"); if (xrpSet) xrpSet.hidden = true;
  paintCoinBreakdown("xrp", v);
  const box = $("xrp-memo-box"); if (box) box.hidden = true;
  const code = $("xrp-addr");
  if (code) { code.textContent = shortAddr(v.address); code.title = v.address; code.dataset.full = v.address; }
  const txs = Array.isArray(v.txs) ? v.txs : [];
  const list = $("xrp-tx-list"), empty = $("xrp-tx-empty");
  const elsewhere = (coinEntries(v).length && coinEntries(v).every((e) => e.balanceHeldElsewhere || e.memo)) || shared;
  const places = [...new Set(coinEntries(v).map((e) => (e.heldAt && String(e.heldAt).trim()) || "").filter(Boolean))];
  if (v.requestSenders) noteRequestSenders(v.requestSenders);
  paintTxWithRequests("xrp", list, empty, txs, xrpTxRow, renderXrpCard, elsewhere
    ? ("Activity is at " + (places.join(" and ") || place) + "; it isn't listed here.")
    : ((v.errors || []).includes("transactions") ? "Couldn't load transactions. Try again in a moment." : "No transactions yet."));
  const bits = [];
  if (v.priceUsd) bits.push(`XRP ${money(v.priceUsd)}`);
  if (v.asOf) bits.push(formatEt(v.asOf));
  if (!shared && v.errors && v.errors.length) bits.push(v.stale ? "last good data" : "some data didn't load");
  $("xrp-status").textContent = bits.join(" · ");
}
function xrpTxRow(t) {
  const li = document.createElement("li");
  const left = document.createElement("div");
  const type = t.direction === "in" ? "Received" : t.direction === "out" ? "Sent" : "Moved within wallet";
  left.append(el("div", "tx-type", type), el("div", "tx-when", t.at ? formatEtDateTime(t.at) : "Waiting for confirmation"));
  const right = document.createElement("div");
  const sign = t.direction === "in" ? "+" : t.direction === "out" ? "−" : "";
  right.append(el("div", "tx-amt", `${sign}${xrpFmt(t.xrp)} XRP`));
  li.append(left, right);
  const foot = el("div", "tx-foot");
  foot.append(el("span", "tx-status", t.confirmed ? "Confirmed" : "Pending"));
  if (t.explorerUrl) {
    const a = document.createElement("a");
    a.href = t.explorerUrl; a.target = "_blank"; a.rel = "noopener noreferrer"; a.textContent = "xrpscan ↗";
    foot.append(a);
  }
  li.append(foot);
  return li;
}
async function loadXrp() {
  const seq = ++xrpSeq;
  try {
    const r = await fetch(API + "/wallet/xrp?t=" + Date.now(), { headers: await authHeaders(), cache: "no-store" });
    const d = await r.json().catch(() => ({}));
    if (seq !== xrpSeq) return;
    if (!r.ok) throw new Error(d.error || String(r.status));
    xrpView = d; xrpLoaded = true;
  } catch {
    if (seq !== xrpSeq) return;
    if (!xrpView) { xrpLoaded = true; xrpView = { configured: false }; const e = $("xrp-empty"); if (e) { const p = e.querySelector("p"); if (p) p.textContent = "Couldn't load the XRP card. Tap Refresh to try again."; } }
    else { xrpView = { ...xrpView, errors: ["balance"], stale: true }; }
  }
  renderXrpCard();
  if (acctMode === "wallet") {
    if (walletView) renderWalletBalance(walletView);
    else paintDisplayedBalance();
    if (cm.open && cm.wallet && cm.sym === "XRP") renderXrpVersions("XRP", true);
  }
}
function saPreferredMethod(st) {
  if (st && st.totp && st.totp.enabled) return "totp";
  if (st && st.sms && st.sms.enabled) return "sms";
  if (st && st.passkey && st.passkey.enabled && passkeySupported()) return "passkey";
  if (st) return "recovery";
  return "";
}
function openSetAmount(kind, id, entry) {
  const isXrp = kind === "xrp";
  const view = isXrp ? xrpView : btcView;
  const row = entry || coinEntries(view).find((e) => e.id === id) || coinEntries(view)[0] || view;
  if (!view || !row || !row.address) return;
  $("sa").dataset.kind = kind;
  $("sa").dataset.id = row.id || id || "";
  $("sa-title").textContent = isXrp ? "Set XRP amount" : "Set Bitcoin amount";
  $("sa-sub").textContent = "View only. Enter the amount you hold at " + ((row.heldAt && String(row.heldAt).trim()) || "the exchange") + ", then confirm with a 2FA code.";
  $("sa-amt-label").textContent = isXrp ? "XRP amount" : "Bitcoin amount";
  const amt = row.enteredAmount != null ? row.enteredAmount : (row.balance && row.balanceSource === "entered" ? (isXrp ? row.balance.xrp : row.balance.btc) : null);
  $("sa-amt").value = amt != null ? String(amt) : "";
  askSetAmount();
}
async function askSetAmount() {
  const sel = $("sa-method"); sel.replaceChildren();
  const r = await mfaApi(currentUser, "/mfa/status");
  const st = r.ok ? r.data : null;
  const add = (v, t) => { const o = document.createElement("option"); o.value = v; o.textContent = t; sel.append(o); };
  if (st && st.totp && st.totp.enabled) add("totp", "Authenticator app");
  if (st && st.sms && st.sms.enabled) add("sms", "Text message to " + st.sms.phone);
  if (st && st.passkey && st.passkey.enabled && passkeySupported()) add("passkey", "Passkey");
  if (st) add("recovery", "Recovery code");
  const pref = saPreferredMethod(st);
  if (pref && [...sel.options].some((o) => o.value === pref)) sel.value = pref;
  const err = (m) => { $("sa-err").textContent = m || ""; $("sa-err").hidden = !m; };
  const sync = () => {
    $("sa-send").hidden = sel.value !== "sms";
    $("sa-code").value = "";
    $("sa-code-box").hidden = sel.value === "passkey";
    $("sa-ok").textContent = sel.value === "passkey" ? "Use passkey and save" : "Save";
  };
  err(st ? "" : "Couldn't check your 2FA setup. Close this and try again.");
  sel.onchange = sync; sync();
  openSheet("sa");
  $("sa-amt").focus({ preventScroll: true });
  $("sa-ok").onclick = () => saveSetAmount();
  $("sa-cancel").onclick = $("sa-close").onclick = () => closeSheet("sa");
  $("sa-send").onclick = async () => { err(""); const x = await mfaApi(currentUser, "/mfa/challenge/send"); if (!x.ok) err("Couldn't send the code."); else toast("Code sent to your phone."); };
  $("sa-code").onkeydown = (e) => { if (e.key === "Enter") $("sa-ok").click(); };
  $("sa-amt").onkeydown = (e) => { if (e.key === "Enter") $("sa-ok").click(); };
}
async function saveSetAmount() {
  const err = (m) => { $("sa-err").textContent = m || ""; $("sa-err").hidden = !m; };
  const kind = $("sa").dataset.kind === "btc" ? "btc" : "xrp";
  const raw = ($("sa-amt").value || "").trim();
  if (!raw || !/^\d+(\.\d{1,8})?$/.test(raw.replace(/,/g, ""))) return err("Enter a positive amount, up to 8 decimal places.");
  const amount = Number(raw.replace(/,/g, ""));
  if (!Number.isFinite(amount) || amount <= 0) return err("Enter a positive amount, up to 8 decimal places.");
  const sel = $("sa-method");
  const path = kind === "btc" ? "/wallet/btc/amount" : "/wallet/xrp/amount";
  const body = { amount };
  const amtId = $("sa").dataset.id; if (amtId) body.id = amtId;
  const send = async (extra) => mfaApi(currentUser, path, { ...body, ...extra });
  let r = await send({});
  if (r.ok) { closeSheet("sa"); if (kind === "btc") loadBtc(); else loadXrp(); toast("Amount saved."); return; }
  if (!r.data || r.data.error !== "fresh_required") {
    return err((r.data && (r.data.hint || r.data.error) === "invalid_amount") ? "Enter a positive amount, up to 8 decimal places." : (r.data && r.data.hint) || "Couldn't save the amount.");
  }
  if (sel.value === "passkey") {
    try { await passkeySecondFactor(currentUser); } catch { return err("Passkey didn't work. Try again, or choose Authenticator app."); }
    r = await send({});
  } else {
    const code = cashNormalizeCode($("sa-code").value);
    if (!code) return err("Enter the code.");
    if (sel.value === "totp" && !/^\d{6}$/.test(code)) return err("Enter the 6-digit code from your authenticator app.");
    r = await send({ method: sel.value, code });
  }
  if (r.ok) { closeSheet("sa"); if (kind === "btc") loadBtc(); else loadXrp(); toast("Amount saved."); return; }
  if (r.data && r.data.error === "invalid_code") {
    return err(sel.value === "totp" ? "That authenticator code didn't work. Wait for a new code and try again." : "That code didn't work. Try again.");
  }
  if (r.data && r.data.error === "fresh_required") {
    // already collected; treat as need code
    return err("Enter a fresh 2FA code.");
  }
  err((r.data && r.data.hint) || "Couldn't save the amount.");
}

function initCoinCards() {

  const r = $("btc-refresh"); if (r) r.addEventListener("click", () => { r.disabled = true; loadBtc().finally(() => { r.disabled = false; }); });
  const recv = $("btc-recv"); if (recv) recv.addEventListener("click", () => { if (btcView && btcView.address) { if (walletChain === "all") openReceive({ sym: "BTC", chain: "btc", nets: ["btc", "base"] }); else openReceive({ sym: "BTC", chain: "btc", nets: ["btc"] }); } });
  const buy = $("btc-buy"); if (buy) buy.addEventListener("click", () => { if (thorBuyRoute().ok) openThorBuy(); });
  const copy = $("btc-copy"); if (copy) copy.addEventListener("click", async () => {
    const addr = btcView && btcView.address; if (!addr) return;
    const ok = await copyText(addr);
    copy.textContent = ok ? "Copied" : "Copy failed";
    setTimeout(() => { copy.textContent = "Copy"; }, 1500);
  });
  const xr = $("xrp-refresh"); if (xr) xr.addEventListener("click", () => { xr.disabled = true; loadXrp().finally(() => { xr.disabled = false; }); });
  const xrecv = $("xrp-recv"); if (xrecv) xrecv.addEventListener("click", () => { if (xrpView && xrpView.address) openReceive({ sym: "XRP", chain: "xrp", nets: ["xrp"] }); });
  const vcopy = $("xrp-vault-copy"); if (vcopy) vcopy.addEventListener("click", () => copyVaultAddress(vcopy));
  const vrecv = $("xrp-vault-recv"); if (vrecv) vrecv.addEventListener("click", () => openReceive({ sym: "XRP", chain: "xrpl", nets: ["xrpl"], xrpVault: true }));   // XRP Vault: its own public address + QR
  const xcopy = $("xrp-copy"); if (xcopy) xcopy.addEventListener("click", async () => {
    const addr = xrpView && xrpView.address; if (!addr) return;
    const ok = await copyText(addr);
    xcopy.textContent = ok ? "Copied" : "Copy failed";
    setTimeout(() => { xcopy.textContent = "Copy"; }, 1500);
  });
  const xmc = $("xrp-memo-copy"); if (xmc) xmc.addEventListener("click", async () => {
    const tag = xrpView && xrpView.memo; if (!tag) return;
    const ok = await copyText(tag);
    xmc.textContent = ok ? "Copied" : "Copy failed";
    setTimeout(() => { xmc.textContent = "Copy memo"; }, 1500);
  });
  const xs = $("xrp-set-btn"); if (xs) xs.addEventListener("click", () => openSetAmount("xrp"));
  const xe = $("xrp-edit-btn"); if (xe) xe.addEventListener("click", () => openSetAmount("xrp"));
  const bs = $("btc-set-btn"); if (bs) bs.addEventListener("click", () => openSetAmount("btc"));
  const be = $("btc-edit-btn"); if (be) be.addEventListener("click", () => openSetAmount("btc"));
  syncCoinCards();
}


/* ------------------------------ Cash card (TD Bank via Plaid, read only) ------------------------------ */
let cashView = null, cashBusy = false, cashSeq = 0;
let cashErrState = { short: "", full: "" };
function cashErr(msg, full) {
  const e = $("cash-err"); if (!e) return;
  const short = msg || "";
  const detail = full || short;
  cashErrState = { short, full: detail };
  e.textContent = short;
  e.hidden = !short;
  e.classList.remove("is-open");
  if (short && detail && detail !== short) {
    e.title = "Tap to see the full message";
    e.tabIndex = 0;
  } else {
    e.removeAttribute("title");
    e.removeAttribute("tabIndex");
  }
}
function cashErrToggle() {
  const e = $("cash-err");
  if (!e || e.hidden || !cashErrState.full || cashErrState.full === cashErrState.short) return;
  const open = e.classList.toggle("is-open");
  e.textContent = open ? cashErrState.full : cashErrState.short;
}

const CASH_ERR = {
  plaid_not_configured: "Add your Plaid keys in Cloudflare first.", fresh_required: "Confirm with a code to continue.", invalid_code: "That code didn't work. Try again.",
  too_many_attempts: "Too many tries. Wait a bit and try again.", rate_limited: "Too many requests. Try again in a bit.", mfa_not_enabled: "Turn on 2FA in Security first.",
  not_connected: "TD Bank isn't connected.", no_link_in_progress: "That link expired. Tap Connect TD Bank again.", bad_public_token: "Plaid sent something unexpected. Tap Connect TD Bank again.",
  network: "Network error. Try again.", plaid_script: "Couldn't load Plaid Link. Check your connection and try again.",
};
const cashMsg = (d) => (d && (d.short || d.message)) || CASH_ERR[d && d.error] || "Something went wrong (" + ((d && (d.code || d.error)) || "error") + ").";
const cashMsgFull = (d) => (d && d.message) || cashMsg(d);
const showCashErr = (d) => cashErr(cashMsg(d), cashMsgFull(d));
function renderCashCard() {
  const card = $("cash-card"); if (!card) return;
  const v = cashView || { configured: false };
  $("cash-sandbox").hidden = !v.sandbox;
  const connected = !!(v.connected);
  $("cash-off").hidden = connected;
  $("cash-on").hidden = !connected;
  $("cash-refresh").hidden = !connected;
  if (!connected) {
    const btn = $("cash-connect");
    btn.disabled = !v.configured || cashBusy;
    btn.textContent = "Connect TD Bank";
    const hint = $("cash-hint");
    const ro = $("cash-readonly");
    if (ro) ro.hidden = !v.configured;
    if (!cashView) { hint.hidden = false; hint.textContent = "Loading…"; }
    else if (!v.configured) { hint.hidden = false; hint.textContent = "Add your Plaid keys in Cloudflare first"; }
    else if (v.envMismatch) { hint.hidden = false; hint.textContent = "Different Plaid mode. Connect TD Bank again."; }
    else { hint.hidden = true; hint.textContent = ""; }
    return;
  }
  const ro = $("cash-readonly");
  if (ro) ro.hidden = !v.configured;
  const reconnect = !!v.needsReconnect;
  $("cash-reconnect").hidden = !reconnect;
  $("cash-total").textContent = v.totalAvailable != null ? money(v.totalAvailable) : "—";
  const when = reconnect ? "TD Bank needs you to sign in again." : v.asOf ? formatEt(v.asOf) : "Tap Refresh to read your balances.";
  $("cash-updated").textContent = when;
  $("cash-refresh").title = when;
  $("cash-refresh").setAttribute("aria-label", "Refresh. " + when);
  $("cash-refresh").disabled = cashBusy || reconnect;
}
async function loadCash() {
  const seq = ++cashSeq;
  try {
    const r = await fetch(API + "/cash/status?t=" + Date.now(), { headers: await authHeaders(), cache: "no-store" });
    const d = await r.json().catch(() => ({}));
    if (seq !== cashSeq) return;
    if (!r.ok) throw new Error(d.error || String(r.status));
    cashView = d; cashErr("");
  } catch {
    if (seq !== cashSeq) return;
    if (!cashView) cashView = { configured: false };
    cashErr("Couldn't load your cash card. Reload to try again.");
  }
  renderCashCard();
}
// Normalize a typed 2FA code (spaces, dashes, fullwidth digits). Never log the value.
function cashNormalizeCode(s) {
  let t = String(s || "").trim().replace(/[\s\-]/g, "");
  t = t.replace(/[\uFF10-\uFF19]/g, (ch) => String(ch.charCodeAt(0) - 0xFF10));
  return t;
}
// Prefer the authenticator when it is on, so a typed Google Authenticator code is actually verified.
// The previous order listed Passkey first and focused the hidden code box, so a phone keyboard could
// appear, the typed code was ignored, and a cancelled passkey was shown as "That code didn't work."
function cashPreferredMethod(st) {
  if (st && st.totp && st.totp.enabled) return "totp";
  if (st && st.sms && st.sms.enabled) return "sms";
  if (st && st.passkey && st.passkey.enabled && passkeySupported()) return "passkey";
  if (st) return "recovery";
  return "";
}
// Code prompt for connect/disconnect (the Worker's fresh 2FA check). Resolves {method, code} / {method:"passkey"} / null.
async function askCashCode(preErr) {
  const sel = $("cc-method"); sel.replaceChildren();
  const r = await mfaApi(currentUser, "/mfa/status");
  const st = r.ok ? r.data : null;
  const add = (v, t) => { const o = document.createElement("option"); o.value = v; o.textContent = t; sel.append(o); };
  if (st && st.totp && st.totp.enabled) add("totp", "Authenticator app");
  if (st && st.sms && st.sms.enabled) add("sms", "Text message to " + st.sms.phone);
  if (st && st.passkey && st.passkey.enabled && passkeySupported()) add("passkey", "Passkey");
  if (st) add("recovery", "Recovery code");
  const pref = cashPreferredMethod(st);
  if (pref && [...sel.options].some((o) => o.value === pref)) sel.value = pref;
  return new Promise((resolve) => {
    const err = (m) => { $("cc-err").textContent = m || ""; $("cc-err").hidden = !m; };
    const focusCode = () => {
      if (sel.value === "passkey") $("cc-ok").focus({ preventScroll: true });
      else $("cc-code").focus({ preventScroll: true });
    };
    const sync = () => {
      $("cc-send").hidden = sel.value !== "sms";
      $("cc-code").value = "";
      $("cc-code-box").hidden = sel.value === "passkey";
      $("cc-ok").textContent = sel.value === "passkey" ? "Use passkey" : "Confirm";
    };
    const done = (v) => { closeSheet("cc"); $("cc-ok").onclick = $("cc-cancel").onclick = $("cc-close").onclick = $("cc-send").onclick = sel.onchange = $("cc-code").onkeydown = null; resolve(v); };
    err(preErr || (st ? "" : "Couldn't check your 2FA setup. Close this and try again."));
    sel.onchange = sync; sync();
    openSheet("cc");
    focusCode();
    $("cc-ok").onclick = () => {
      if (sel.value === "passkey") return done({ method: "passkey" });
      const code = cashNormalizeCode($("cc-code").value);
      if (!code) return err("Enter the code.");
      if (sel.value === "totp" && !/^\d{6}$/.test(code)) return err("Enter the 6-digit code from your authenticator app.");
      done({ method: sel.value, code });
    };
    $("cc-cancel").onclick = $("cc-close").onclick = () => done(null);
    $("cc-send").onclick = async () => { err(""); const x = await mfaApi(currentUser, "/mfa/challenge/send"); if (!x.ok) err("Couldn't send the code."); else toast("Code sent to your phone."); };
    $("cc-code").onkeydown = (e) => { if (e.key === "Enter") $("cc-ok").click(); };
  });
}
// POST that may need a fresh 2FA check. Resolves the mfaApi result, or null if cancelled.
// On a bad authenticator code or a failed passkey, keep the sheet open so the next TOTP can be tried
// (the Worker rejects a replay of the same 30-second code). Same requireFresh / method=totp as Security.
async function cashFresh(path, body) {
  let r = await mfaApi(currentUser, path, body);
  if (r.ok || !r.data || r.data.error !== "fresh_required") return r;
  let hint = "";
  for (;;) {
    const c = await askCashCode(hint);
    if (!c) return null;
    if (c.method === "passkey") {
      try { await passkeySecondFactor(currentUser); }
      catch { hint = "Passkey didn't work. Try again, or choose Authenticator app."; continue; }
      return mfaApi(currentUser, path, body);
    }
    r = await mfaApi(currentUser, path, { ...body, method: c.method, code: c.code });
    if (r.ok) return r;
    if (r.data && r.data.error === "invalid_code") {
      hint = c.method === "totp"
        ? "That authenticator code didn't work. Wait for a new code and try again."
        : "That code didn't work. Try again.";
      continue;
    }
    return r;
  }
}
function loadPlaidLink() {
  if (window.Plaid) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://cdn.plaid.com/link/v2/stable/link-initialize.js"; s.async = true;
    s.onload = () => resolve(); s.onerror = () => reject(new Error("plaid_script"));
    document.head.append(s);
  });
}
async function cashConnect(mode) {
  if (cashBusy) return;
  cashBusy = true; cashErr(""); renderCashCard();
  const finish = () => { cashBusy = false; renderCashCard(); };
  try {
    const r = await cashFresh("/cash/link-token", mode === "update" ? { mode: "update" } : {});
    if (!r) return finish();
    if (!r.ok) { showCashErr(r.data); return finish(); }
    try { await loadPlaidLink(); } catch { cashErr(CASH_ERR.plaid_script); return finish(); }
    const handler = window.Plaid.create({
      token: r.data.link_token,
      onSuccess: async (publicToken, meta) => {
        cashBusy = true; renderCashCard();
        try {
          if (mode === "update") { await cashRefresh(true); return; }
          const inst = meta && meta.institution && meta.institution.name;
          const x = await cashFresh("/cash/exchange", { public_token: publicToken, institution: inst || "TD Bank" });
          if (!x) { cashErr("Cancelled. Tap Connect TD Bank to try again."); return; }
          if (!x.ok) { showCashErr(x.data); return; }
          cashView = x.data; x.data.balanceError ? showCashErr(x.data.balanceError) : cashErr("");
          toast("TD Bank connected.");
        } finally { cashBusy = false; renderCashCard(); }
      },
      onExit: (err) => { if (err && (err.display_message || err.error_message)) cashErr(String(err.display_message || err.error_message).slice(0, 200)); finish(); },
    });
    handler.open();
  } catch (e) { cashErr(CASH_ERR[e && e.message] || "Couldn't start Plaid Link."); finish(); }
}
async function cashRefresh(keepBusy) {
  if (cashBusy && !keepBusy) return;
  cashBusy = true; cashErr(""); renderCashCard();
  try {
    const r = await mfaApi(currentUser, "/cash/refresh", {});
    if (r.ok) { cashView = r.data; }
    else {
      if (r.data && r.data.reconnect) await loadCash();
      showCashErr(r.data);
    }
  } finally { cashBusy = false; renderCashCard(); }
}
async function cashDisconnect() {
  if (cashBusy) return;
  if (!confirm("Disconnect TD Bank? This removes the connection and deletes the saved access.")) return;
  cashBusy = true; cashErr(""); renderCashCard();
  try {
    const r = await cashFresh("/cash/disconnect", {});
    if (!r) return;
    if (!r.ok) { showCashErr(r.data); return; }
    cashView = r.data; toast("TD Bank disconnected.");
  } finally { cashBusy = false; renderCashCard(); }
}
function initCashCard() {
  const on = (id, fn) => { const b = $(id); if (b) b.addEventListener("click", fn); };
  on("cash-connect", () => cashConnect("connect"));
  on("cash-reconnect", () => cashConnect("update"));
  on("cash-refresh", () => cashRefresh());
  on("cash-disconnect", cashDisconnect);
  const errEl = $("cash-err");
  if (errEl) {
    errEl.addEventListener("click", cashErrToggle);
    errEl.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); cashErrToggle(); } });
  }
  $("cc") && $("cc").addEventListener("click", (e) => { if (e.target === $("cc")) $("cc-cancel").click(); });
}


/* ------------------------------ receive (local QR, no third-party API) ------------------------------ */
const TON_RECV_WARN = "Only send TON, the MISSION jetton or the BabyDoge jetton on the TON network. Don't send other coins or tokens here.";
const DOGE_RECV_WARN = "Only send DOGE on the Dogecoin network. No memo or tag is needed.";
const RECV_NET = {
  bsc: { name: "BNB Smart Chain (BSC)", warn: "Send only BNB Smart Chain (BEP-20) assets here. Don't send Ethereum, Base, Solana, or Bitcoin to this QR." },
  eth: { name: "Ethereum", warn: "Send only Ethereum (ERC-20) assets here. Don't send BNB Smart Chain, Base, Solana, or Bitcoin to this QR." },
  base: { name: "Base", warn: "Base network only. Send only ETH or cbBTC (Coinbase Wrapped BTC) on Base here. Don't send Ethereum, BNB Smart Chain, Solana, or real Bitcoin to this QR." },
  solana: { name: "Solana", warn: "Send only Solana assets here. Don't send ETH, BNB, or Bitcoin to this QR." },
  btc: { name: "Bitcoin", warn: "Send only Bitcoin (BTC) here. Don't send Ethereum, BNB, Solana, or any other coin to this QR." },
  doge: { name: "Dogecoin", warn: DOGE_RECV_WARN },
  ton: { name: "TON", warn: TON_RECV_WARN },
  xrpl: { name: "XRP Ledger", warn: XRP_RECV_WARN },
  bitcoin: { name: "Bitcoin", warn: "Send only Bitcoin (BTC) here. Don't send Ethereum, BNB, Solana, or any other coin to this QR." },
  xrp: { name: "XRP", warn: "Send only XRP here. If this address needs a destination tag, include the memo on every send. Don't send Bitcoin, ETH, BNB, or Solana to this QR." },
  evm: { name: "BNB Smart Chain, Ethereum, and Base", warn: "This same address works on BNB Smart Chain, Ethereum, and Base. Send only those EVM assets here. Don't send Solana, TON, or Bitcoin." },
};
const rv = { open: false, opener: null, nets: [], chain: null, sym: null };
function recvPicked(chain) {
  const view = chain === "btc" ? btcView : chain === "xrp" ? xrpView : null;
  const entries = coinEntries(view);
  if (!entries.length) return null;
  if (rv.pickId) return entries.find((e) => e.id === rv.pickId) || entries[0];
  return entries[0];
}
function recvAddress(chain) {
  const v = walletView || {};
  if (chain === "btc" || chain === "bitcoin" || chain === "xrp") {
    if (chain === "btc" || chain === "bitcoin") {
      if (rv.pickId) {
        const row = recvPicked("btc");
        if (row && row.address) return row.address;
      }
      const self = selfCustodyBtcEntry();
      if (self && self.address) return self.address;
      return "";   // no self-custody Bitcoin address: show none rather than an exchange / view-only address
    }
    const row = recvPicked(chain === "bitcoin" ? "btc" : chain);
    return (row && row.address) || "";
  }
  if (chain === "solana") return v.solAddress || "";
  if (chain === "doge") return (dogeView && dogeView.address) || "";
  if (chain === "ton") return (tonView && tonView.address) || "";
  if (chain === "xrpl") return rv.xrpVault ? XRP_VAULT_ADDRESS : (xrpHotView && xrpHotView.address) || "";   // XRP Hot Wallet (or the XRP Vault when opened from its card); never the Coinbase deposit address
  return v.address || "";
}
const TOKEN_STD = { bsc: "BEP-20", eth: "ERC-20", base: "ERC-20", solana: "SPL" };
// Returns the token standard if sym is a token (not the native coin) on chain, else "".
function recvTokenNetLabel(sym, chain) {
  if (chain === "ton") return sym === "BABYDOGE" ? "jetton" : "";   // BabyDoge on TON is a jetton; TON and $MISSION keep the TON warning
  const nativeHere = (sym === "BNB" && chain === "bsc") || (sym === "ETH" && (chain === "eth" || chain === "base")) || (sym === "SOL" && chain === "solana");
  return nativeHere ? "" : (TOKEN_STD[chain] || "");
}
function recvNetsForAsset(a) {
  if (!a) return [];
  return supportedChainsFor(a).filter((c) => RECV_NET[c]);   // exactly the row's network tags, same order (test: tags == Receive networks)
}
function drawRecvQr(addr) {
  const box = $("rv-qr");
  box.classList.remove("err");
  box.replaceChildren();
  if (!addr) { box.classList.add("err"); box.textContent = "No address for this network."; return; }
  if (typeof qrcode !== "function") { box.classList.add("err"); box.textContent = "Couldn't draw a QR code in this browser."; return; }
  try {
    const qr = qrcode(0, "M");
    qr.addData(addr, "Byte"); // plain address only — no payment URI, so any wallet can scan it
    qr.make();
    box.innerHTML = qr.createSvgTag(6, 2);
    const svg = box.querySelector("svg");
    if (svg) { svg.removeAttribute("width"); svg.removeAttribute("height"); svg.setAttribute("aria-hidden", "true"); }
  } catch (e) {
    box.classList.add("err"); box.textContent = "Couldn't draw a QR code.";
  }
}
// BTC Receive with both networks (All networks merged BTC row / Bitcoin card under All networks): the Base option is cbBTC on Base.
function rvBtcNetChoice() { return rv.sym === "BTC" && rv.nets.includes("base") && rv.nets.some((c) => c === "bitcoin" || c === "btc"); }
function renderRecvSheet() {
  const chain = rv.chain;
  const meta = RECV_NET[chain] || { name: (chain || "").toUpperCase(), warn: "Send only assets for this network here." };
  const addr = recvAddress(chain === "evm" ? "eth" : chain);
  $("rv-net-name").textContent = meta.name;
  const picked = (chain === "btc" || chain === "xrp") ? recvPicked(chain) : null;
  const xrpMemo = chain === "xrp" && picked && picked.memo ? String(picked.memo) : "";
  if (xrpMemo) {
    $("rv-warn").textContent = "Always include memo " + xrpMemo + " when sending XRP to this address. If you leave the memo out, the funds can be delayed or lost. Send only XRP. Don't send Bitcoin, ETH, BNB, or Solana to this QR.";
    $("rv-warn").hidden = false;
  } else {
    $("rv-warn").textContent = meta.warn;
    $("rv-warn").hidden = !meta.warn;
  }
  $("rv-addr").textContent = addr || "—";
  const memoBox = $("rv-memo-box");
  if (memoBox) {
    memoBox.hidden = !xrpMemo;
    if ($("rv-memo")) $("rv-memo").textContent = xrpMemo || "";
  }
  const btcLbl = rv.sym === "BTC" ? btcNetLabel(chain, "long") : "";
  const rvNet = btcLbl || meta.name;
  if (rv.sym) $("rv-title").textContent = rvNet === rv.sym ? `Receive ${rv.sym}` : `Receive ${rv.sym} on ${rvNet}`;   // the network is always in the title ("Receive BABYDOGE on Base")
  $("rv-sub").textContent = rv.sym ? `Network: ${rvNet} · scan or copy this address` : `Receive on ${meta.name}`;
  if (chain === "xrpl") { const who = rv.xrpVault ? XRP_LABEL.vault : XRP_LABEL.hot; $("rv-title").textContent = "Receive XRP · " + who; $("rv-sub").textContent = "Network: XRP Ledger · " + who + " (self custody) · scan or copy this address"; }
  syncRecvXrpWho(chain);
  if (rv.sym === "BTC") $("rv-net-name").textContent = btcLbl || meta.name;
  // Token on a network where it isn't native (e.g. BABYDOGE on Ethereum, PEPE on BSC): say to send only that token on that network.
  const tokNet = rv.sym && !xrpMemo && !(rvBtcNetChoice() && chain === "base") && !(rv.sym === "BTC" && (chain === "bitcoin" || chain === "btc")) ? recvTokenNetLabel(rv.sym, chain) : "";
  if (tokNet) {
    const ra = walletAsset(rv.sym), rn = ra && (ra.networks || []).find((x) => x.chain === chain), ca = rn && rn.address ? ` , contract …${String(rn.address).slice(-7).toLowerCase()}` : "";
    const wname = chain === "bsc" ? "BNB Smart Chain" : (NET_FULL_NAME[chain] || meta.name);
    $("rv-warn").textContent = `Only send ${rv.sym} (${tokNet}${ca.replace(" ,", ",")}) on ${wname}. Don't send any other coin or token, or ${rv.sym} from another network, to this address.`;
    $("rv-warn").hidden = false;
  }
  // Base warning only while Base is selected; the Bitcoin warning stays as is.
  if (rvBtcNetChoice() && chain === "base") { $("rv-warn").textContent = BTC_BASE_RECV_WARN; $("rv-warn").hidden = false; }
  if (rvBtcNetChoice() && $("rv-pick-box")) $("rv-pick-box").hidden = chain === "base" || $("rv-pick").options.length < 2;   // BTC address picker only on Bitcoin
  $("rv-msg").hidden = true;
  const multi = rv.nets.length > 1;
  $("rv-net").hidden = !multi; $("rv-net-label").hidden = !multi;
  drawRecvQr(addr);
}
// Receive dialog: switch between "XRP Hot Wallet" and "XRP Vault" (both self custody). Shown only on the XRP Ledger, including when the XRP Vault's own Receive opened it.
function recvXrpWhoBox() {
  let box = $("rv-xrp-who");
  if (box) return box;
  const dlg = $("rv") && $("rv").querySelector(".cm-dialog"), head = dlg && dlg.querySelector(".cm-head");
  if (!head) return null;
  box = el("div", "seg"); box.id = "rv-xrp-who"; box.setAttribute("role", "group"); box.setAttribute("aria-label", "XRP wallet"); box.hidden = true;
  for (const [v, label] of [["0", XRP_LABEL.hot], ["1", XRP_LABEL.vault]]) { const b = el("button", null, label); b.type = "button"; b.dataset.xrpVault = v; box.append(b); }
  head.after(box);   // older cached dashboard.html without the switch: build the same switch here
  bindRecvXrpWho(box);
  return box;
}
function bindRecvXrpWho(box) {
  if (box.dataset.bound) return;
  box.dataset.bound = "1";
  box.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-xrp-vault]");
    if (!b) return;
    const vault = b.dataset.xrpVault === "1";
    if (!!rv.xrpVault === vault) return;
    rv.xrpVault = vault;
    renderRecvSheet();
  });
}
function syncRecvXrpWho(chain) {
  const box = recvXrpWhoBox();
  if (!box) return;
  box.hidden = chain !== "xrpl";
  for (const b of box.querySelectorAll("button[data-xrp-vault]")) {
    const on = (b.dataset.xrpVault === "1") === !!rv.xrpVault;
    b.classList.toggle("on", on); b.setAttribute("aria-pressed", on ? "true" : "false");
  }
}
function openReceive({ sym, chain, nets, title, xrpVault } = {}) {
  const v = walletView || {};
  rv.xrpVault = !!xrpVault;
  rv.sym = sym || null;
  rv.nets = (nets && nets.length ? nets : (chain ? [chain] : ["eth"])).filter((c) => RECV_NET[c]);
  if (!rv.nets.length) rv.nets = v.address ? ["eth"] : (v.solAddress ? ["solana"] : []);
  rv.chain = rv.nets.includes(chain) ? chain : rv.nets[0];
  const sel = $("rv-net");
  sel.replaceChildren();
  for (const c of rv.nets) {
    const o = document.createElement("option"); o.value = c; o.textContent = (rv.sym === "BTC" && btcNetLabel(c, "long")) || RECV_NET[c].name; sel.append(o);   // BTC coin: "BTC" / "Base (cbBTC)"
  }
  sel.value = rv.chain;
  $("rv-title").textContent = title || (sym ? "Receive " + sym : "Receive");
  const pickBox = $("rv-pick-box"), pick = $("rv-pick");
  const coin = (rv.chain === "btc" || rv.chain === "xrp") ? rv.chain : null;
  const entries = coin ? coinEntries(coin === "btc" ? btcView : xrpView) : [];
  if (pickBox && pick) {
    pick.replaceChildren();
    if (entries.length > 1) {
      for (const e of entries) {
        const o = document.createElement("option");
        o.value = e.id || e.address;
        o.textContent = ((e.heldAt && String(e.heldAt).trim()) || "Address") + " · " + shortAddr(e.address) + (e.memo ? " · memo " + e.memo : "");
        pick.append(o);
      }
      if (!rv.pickId || ![...pick.options].some((o) => o.value === rv.pickId)) rv.pickId = entries[0].id || entries[0].address;
      pick.value = rv.pickId;
      pickBox.hidden = false;
    } else {
      rv.pickId = entries[0] ? (entries[0].id || "") : "";
      pickBox.hidden = true;
    }
  }
  rv.opener = document.activeElement;
  openSheet("rv");
  rv.open = true;
  renderRecvSheet();
}
function closeReceive() {
  closeSheet("rv"); rv.open = false;
  const o = rv.opener; if (o && o.focus) o.focus({ preventScroll: true });
}
function initReceive() {
  $("rv-close").addEventListener("click", closeReceive);
  $("rv").addEventListener("click", (e) => { if (e.target === $("rv")) closeReceive(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("rv").hidden) closeReceive(); });
  $("rv-net").addEventListener("change", () => { rv.chain = $("rv-net").value; renderRecvSheet(); });
  const rvp = $("rv-pick");
  if (rvp) rvp.addEventListener("change", () => { rv.pickId = rvp.value; renderRecvSheet(); });
  const rvx = recvXrpWhoBox(); if (rvx) bindRecvXrpWho(rvx);

  $("rv-copy").addEventListener("click", async () => {
    const addr = recvAddress(rv.chain === "evm" ? "eth" : rv.chain);
    const ok = addr && await copyText(addr);
    $("rv-msg").textContent = ok ? "Address copied." : "Couldn't copy the address.";
    $("rv-msg").hidden = false;
    $("rv-copy").textContent = ok ? "Copied" : "Copy failed";
    setTimeout(() => { $("rv-copy").textContent = "Copy address"; }, 1500);
  });
  const rvm = $("rv-memo-copy");
  if (rvm) rvm.addEventListener("click", async () => {
    const tag = (recvPicked("xrp") && recvPicked("xrp").memo) || (xrpView && xrpView.memo);
    const ok = tag && await copyText(tag);
    $("rv-msg").textContent = ok ? "Memo copied." : "Couldn't copy the memo.";
    $("rv-msg").hidden = false;
    rvm.textContent = ok ? "Copied" : "Copy failed";
    setTimeout(() => { rvm.textContent = "Copy memo"; }, 1500);
  });
  $("wd-recv").addEventListener("click", () => {
    if ($("wd-recv").disabled) return;
    const a = walletAsset(wd.sym);
    if (!a) return;
    const nets = recvNetsForAsset(a);
    const chain = a.btcMerge ? nets[0] : nets.includes(wd.chain) ? wd.chain : (a.native ? a.chain : nets[0]);   // merged BTC: start on Bitcoin (self-custody), Base is one tap away
    closeWalletDetail();
    openReceive({ sym: a.symbol, chain, nets });
  });
  $("cm-recv").addEventListener("click", () => {
    if ($("cm-recv").disabled) return;
    let a = walletAsset(cm.sym);
    if (!a && cm.sym === "CBBTC" && walletChain === "all") { const m = walletAsset("BTC"); if (m && m.btcMerge) a = m; }
    if (!a) return;
    const nets = recvNetsForAsset(a);
    closeChart();
    openReceive({ sym: a.symbol, chain: a.native ? a.chain : (a.tradeChain || nets[0]), nets });
  });
  const home = $("wallet-recv-qr");
  if (home) home.addEventListener("click", () => {
    if (walletChain === "all") {
      const nets = ["bsc", "eth", "base", "solana", "bitcoin", "doge", "xrpl", "ton"].filter((c) => c === "ton" ? !!(tonView && tonView.address) : c === "xrpl" ? !!(xrpHotView && xrpHotView.address) : c === "doge" ? !!(dogeView && dogeView.address) : c === "bitcoin" ? !!selfCustodyBtcEntry() : c === "solana" ? !!(walletView && walletView.solAddress) : !!(walletView && walletView.address));
      if (walletView && walletView.address) nets.unshift("evm");
      openReceive({ chain: nets[0], nets, title: "Receive: pick a network" });
      return;
    }
    const chain = walletChain === "evm" ? "evm" : walletChain;
    if (chain === "bitcoin") {
      if (!selfCustodyBtcEntry()) return;
      openReceive({ chain: "bitcoin", nets: ["bitcoin"], title: "Receive Bitcoin" });
      return;
    }
    if (chain === "xrpl") {
      if (!(xrpHotView && xrpHotView.address)) return;
      openReceive({ sym: "XRP", chain: "xrpl", nets: ["xrpl"] });
      return;
    }
    if (chain === "ton") {
      if (!(tonView && tonView.address)) return;   // no TON wallet yet: the Receive box says so instead
      openReceive({ chain: "ton", nets: ["ton"], title: "Receive on TON" });
      return;
    }
    if (chain === "doge") {
      if (!(dogeView && dogeView.address)) return;
      openReceive({ chain: "doge", nets: ["doge"], title: "Receive Dogecoin" });
      return;
    }
    if (chain === "solana" && !(walletView && walletView.solAddress)) return;
    if (chain !== "solana" && !(walletView && walletView.address)) return;
    const nets = chain === "evm" ? ["evm"] : [chain];
    openReceive({ chain: nets[0], nets });
  });
}

// Desktop two-column: both cards share one height (CSS keeps the left card in the grid, height:0 so only the right card sets the row height). The row is at least
// tall enough for ~4 list rows below the fixed header part of My Balance.
function syncTopRowMin() {
  const row = document.querySelector(".top-row"), bal = row && row.querySelector(":scope > .balance"), list = $("holdings");
  if (!row || !bal) return;
  if (!window.matchMedia("(min-width:1024px)").matches || !list || list.hidden || !list.children.length) { row.style.removeProperty("--tr-min"); return; }
  const items = [...list.children].slice(0, 4);
  const listTop = list.getBoundingClientRect().top - bal.getBoundingClientRect().top;
  const rowsH = items.reduce((t, li) => t + li.getBoundingClientRect().height, 0) / items.length * 4 + 8;
  const foot = bal.getBoundingClientRect().bottom - list.getBoundingClientRect().bottom;
  const need = Math.ceil(listTop + rowsH + Math.max(0, foot) + 4);
  row.style.setProperty("--tr-min", Math.max(need, 0) + "px");
}
let topRowSyncQueued = false;
function queueTopRowSync() {
  if (topRowSyncQueued) return;
  topRowSyncQueued = true;
  requestAnimationFrame(() => { topRowSyncQueued = false; syncTopRowMin(); });
}

window.addEventListener("resize", queueTopRowSync);
if (window.ResizeObserver) { const tr = document.querySelector(".top-row > .pm"); if (tr) new ResizeObserver(queueTopRowSync).observe(tr); }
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
  try {
    const tab = localStorage.getItem(WALLET_LIST_TAB_KEY);
    if (tab === "watchlist" || tab === "holdings") walletListTab = tab;
  } catch { /* ignore */ }
  walletStars = readLocalStars();
  syncWalletListTabs();
  const listTabs = $("wallet-list-tabs");
  if (listTabs) listTabs.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-wlist]");
    if (b && b.dataset.wlist !== walletListTab) setWalletListTab(b.dataset.wlist);
  });
  const netSel = $("wallet-recv-net");
  if (netSel) {
    netSel.value = walletChain;
    netSel.addEventListener("change", () => {
      const next = netSel.value;
      if (!WALLET_CHAIN_OPTS.includes(next)) return;
      walletChain = next;
      try { localStorage.setItem(WALLET_CHAIN_KEY, walletChain); } catch { /* ignore */ }
      if (acctMode === "wallet" && walletView) renderWalletBalance(walletView);
      if (wd.open) { const c = txCache.get(wd.sym); if (c) renderTxList("wd", c); }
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
  const wdStar = $("wd-star");
  if (wdStar) wdStar.addEventListener("click", (e) => { e.stopPropagation(); if (wdStar.dataset.sym) toggleWalletStar(wdStar.dataset.sym); });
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
    if (walletChain === "all") return;
    if (!addr || (walletChain === "solana" && /^0x/i.test(addr)) || (walletChain === "bitcoin" && !/^(bc1)/i.test(addr)) || (walletChain === "doge" && !/^D/.test(addr)) || (walletChain === "ton" && !/^(EQ|UQ)/.test(addr)) || (walletChain === "xrpl" && !/^r/.test(addr))) return;
    const ok = await copyText(addr);
    recvCopy.textContent = ok ? "Copied" : "Copy failed";
    setTimeout(() => { recvCopy.textContent = "Copy"; }, 1500);
  });
  const wdTrade = (side) => { const a = walletAsset(wd.sym); if (a && a.symbol === "MISSION") { if (side === "buy" && wd.routes && wd.routes.buy.ok) { closeWalletDetail(); openMissionBuy(); } return; } if (a && isBtcAsset(a)) { if (side === "buy" && wd.routes && wd.routes.buy.ok) { closeWalletDetail(); openThorBuy(); } return; } if (a && a.native) { const nc = a.perChain && a.perChain[wd.chain] ? wd.chain : a.chain; closeWalletDetail(); openSwap(a.symbol, side, nc); } else submitWalletOrder(side); };
  $("wd-buy").addEventListener("click", () => wdTrade("buy"));
  $("wd-sell").addEventListener("click", () => wdTrade("sell"));
  $("wd-swap").addEventListener("click", () => { const a = walletAsset(wd.sym); if (!a || !wd.routes || !wd.routes.swap.ok) return; const nc = a.native ? (a.perChain && a.perChain[wd.chain] ? wd.chain : a.chain) : a.tradeChain; closeWalletDetail(); openSwap(a.symbol, "sell", nc); });
  $("wd-send").addEventListener("click", () => { const a = walletAsset(wd.sym); if (!a || !wd.routes || !wd.routes.send.ok) return; const ch = a.native ? a.chain : wd.chain; closeWalletDetail(); openSend(a.symbol, ch); });
  initSwapSend();
  initReceive();
  initCoinCards();
  initCashCard();
  initCoinbase({ API, authHeaders, openSheet, closeSheet });
  initTransfer();
  loadWalletStars();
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
  initApprove();
  initAi();
  initWatchlist();
  initChartModal();
  initExtHours();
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
      (d.orders || []).forEach((o) => addMsg(`Queued: ${o.side === "buy" ? "Buy" : "Sell"} ${money(o.notionalUsd)} of ${o.symbol}. Waiting for your approval (2FA on the website, or chat).`, "ai", "order queued · Suggested by Gemini"));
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
    [bold("Rules: "), txt("sell only what you hold · no margin or shorting · no duplicate pending orders · every order needs your approval (2FA code on the website, or yes in chat)")],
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
  extended_hours_limit_only: "Extended-hours orders must be limit orders with a limit price.",
  extended_hours_stocks_only: "Extended hours is for stocks only.",
  extended_hours_closed: "Premarket and after-hours trading is closed on weekends.",
  invalid_market_hours: "Unsupported trading session.",
  auto_trader_no_extended_hours: "The Auto-Trader doesn't trade extended hours.",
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
  const ext = asset === "stock" && !!$("t-ext").checked;
  if (ext && (orderType !== "limit" || !limitRaw)) return { error: ERR_TEXT.extended_hours_limit_only };
  return { order: { assetClass: asset, side: ticket.side, symbol, amountType, amount, orderType, limitPrice, ...(ext ? { marketHours: "extended_hours" } : {}), note } };
}

function describe(o) {
  const unit = o.assetClass === "crypto" ? o.symbol : (o.amount === 1 ? "share" : "shares");
  const qty = o.amountType === "dollars" ? money(Number(o.amount)) + " of " + o.symbol : `${o.amount} ${unit}${o.assetClass === "crypto" ? "" : " of " + o.symbol}`;
  const how = o.orderType === "limit" ? `limit at ${money(Number(o.limitPrice))}` : "market";
  return `${o.side === "buy" ? "Buy" : "Sell"} ${qty} · ${how}${o.marketHours === "extended_hours" ? " · extended hours" : ""}`;
}

function syncTicketUi() {
  document.querySelectorAll("#ticket-form [data-asset]").forEach((b) => { const on = b.dataset.asset === ticket.asset; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); });
  document.querySelectorAll("#ticket-form [data-side]").forEach((b) => { const on = b.dataset.side === ticket.side; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); });
  const crypto = ticket.asset === "crypto";
  $("t-symbol").placeholder = crypto ? "BTC, ETH, ZEC" : "AAPL";
  $("t-sym-label").textContent = crypto ? "Coin" : "Symbol";
  $("t-units-opt").textContent = crypto ? "Coins" : "Shares";
  // Extended hours (stocks only): locks the ticket to a whole-share LIMIT order, the only kind Robinhood runs outside regular hours.
  $("t-ext-wrap").hidden = crypto;
  if (crypto) $("t-ext").checked = false;
  const ext = !crypto && $("t-ext").checked;
  if (ext) { $("t-order-type").value = "limit"; $("t-amount-type").value = "shares"; }
  const locked = !!ticket.pending;   // review step: everything stays disabled
  $("t-order-type").disabled = ext || locked;
  $("t-amount-type").disabled = ext || locked;
  const dollars = $("t-amount-type").value === "dollars";
  $("t-amount-label").textContent = dollars ? "Amount ($)" : crypto ? "Coins" : "Shares";
  $("t-amount").placeholder = dollars ? "25.00" : crypto ? "0.05" : "1";
  const limit = $("t-order-type").value === "limit";
  $("t-limit-wrap").hidden = !limit;
  let hint = "";
  if (ext) hint = "Extended-hours order: limit price required, whole shares, only fills in premarket (4:00–9:30 AM ET) or after hours (4:00–8:00 PM ET)." + (extState.session === "regular" ? " The market is open right now, so it won't fill until the next extended session." : extState.session && sessionText() ? " Market now: " + sessionText() + "." : "");
  else if (!crypto && dollars) hint = "Dollar-amount stock orders are market orders during regular hours (9:30–4:00 ET). Use shares for a limit order.";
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
  syncTicketUi();   // re-lock order type / amount type when Extended hours is checked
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
  meta.textContent = `${r.order.assetClass === "crypto" ? "Crypto" : "Stock"}${r.order.marketHours === "extended_hours" ? " · Extended hours (limit only)" : ""} · Robinhood MCP account${r.order.note ? " · Note: " + r.order.note : ""}`;
  const warn = document.createElement("div");
  warn.className = "warn";
  warn.textContent = "This creates a request. Nothing is placed in Robinhood until you approve it with a 2FA code here or say yes in the Grok Bot chat.";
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
    toast("Order sent. Approve it here with your 2FA code, or say yes in chat.");
    addMsg(`Order request: ${describe(d.order)}. Waiting for your approval (2FA on the website, or chat).`, "ai", "order queued");
    resetReview();
    $("t-amount").value = ""; $("t-limit").value = ""; $("t-note").value = "";
    $("t-ext").checked = false; syncTicketUi();
    const ok = $("t-success");
    if (ok) {
      ok.textContent = "Request sent: " + describe(d.order) + ". Approve it in your Orders list with a 2FA code, or say yes in the Grok Bot chat.";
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
  let [label, cls] = o.source === "gemini" && o.status === "awaiting_approval" ? ["Waiting for your approval", "wait"] : (STATUS_LABEL[o.status] || [o.status, "off"]);
  if (o.status === "awaiting_approval" && apState(o) === "active") { label = "Approved with 2FA"; cls = "prog"; }
  const st = document.createElement("span");
  st.className = "ost " + cls; st.textContent = label;
  right.append(st);
  if (o.status === "awaiting_approval") {
    right.append(approveBtn("robinhood", o));
    const c = document.createElement("button");
    c.type = "button"; c.className = "o-cancel"; c.dataset.cancel = o.id; c.textContent = "Reject";
    right.append(c);
  }
  const meta = document.createElement("div");
  meta.className = "o-meta";
  const bits = [formatEt(o.createdAt).replace(/^Updated /, "")];
  if (o.status === "awaiting_approval") { const t = apNote(o); if (t) bits.push(t); }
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
  if (!confirm("Reject this order request?")) return;
  btn.disabled = true;
  try {
    const r = await fetch(API + "/orders/" + encodeURIComponent(id) + "/cancel", { method: "POST", headers: { ...(await authHeaders()), "Content-Type": "application/json" }, body: "{}" });
    const d = await r.json().catch(() => ({}));
    toast(r.ok ? "Order rejected." : d.error === "not_cancelable" ? "Too late to cancel here: it's already " + (STATUS_LABEL[d.status] || [d.status])[0] + "." : "Couldn't cancel the order.");
  } catch { toast("Network error."); }
  loadOrders();
}

/* ------------------------------ approve on the website (fresh owner 2FA code) ------------------------------ */
// The code is checked by the dap-otp Worker (authenticator app, or the text message sent straight to your phone).
// The bot and Gemini can't see or mint it. The approval stores a hash of the exact order, expires after 15 minutes, and is single use.
const ap = { venue: null, order: null, busy: false, opener: null, status: null };
function apLeftMs(o) { return o && o.approval && !o.approval.usedAt ? Date.parse(o.approval.expiresAt) - nowMs() : 0; }
function apState(o) { if (!o || !o.approval || o.approval.usedAt) return "none"; return apLeftMs(o) > 0 ? "active" : "expired"; }
function apNote(o) {
  const s = apState(o);
  if (s === "active") return `Approved with 2FA · expires in ${fmtLeft(apLeftMs(o))}`;
  if (s === "expired") return "Earlier approval expired · approve again";
  return "";
}
function approveBtn(venue, o) {
  const b = document.createElement("button");
  b.type = "button"; b.className = "o-approve"; b.dataset.approve = venue + ":" + o.id;
  b.textContent = apState(o) === "active" ? "Revoke" : "Approve";
  if (apState(o) === "active") b.dataset.revoke = "1";
  return b;
}
function apRows(venue, o) {
  const rows = [];
  const srcName = o.source === "gemini" ? "Gemini suggestion" : o.source === "bot" ? "Grok Bot proposal" : o.source === "dashboard" ? (venue === "wallet" ? "You, wallet screen" : "You, Trade tab") : (venue === "wallet" ? "Wallet request" : "Trade tab");
  rows.push(["Source", srcName]);
  if (venue === "robinhood") {
    rows.push(["Account", "Robinhood MCP ••6892"], ["Side", o.side === "buy" ? "Buy" : "Sell"], ["Asset", `${o.symbol} (${o.assetClass === "crypto" ? "crypto" : "stock"})`]);
    rows.push(["Quantity", o.amountType === "dollars" ? money(Number(o.amount)) + " worth" : `${o.amount} ${o.assetClass === "crypto" ? o.symbol : (o.amount === 1 ? "share" : "shares")}`]);
    rows.push(["Est. USD", o.amountType === "dollars" ? money(Number(o.amount)) : "At the market price when it runs"]);
    rows.push(["Order type", o.orderType === "limit" ? `Limit at ${money(Number(o.limitPrice))}${o.timeInForce === "gtc" ? ", good till canceled" : ""}` : "Market"]);
    if (o.marketHours === "extended_hours") rows.push(["Session", "Extended hours (premarket or after hours), limit only"]);
    rows.push(["Network", "Robinhood (no wallet)"]);
  } else {
    const nat = (CHAIN_INFO[o.chain] || {}).native || "";
    if (o.kind === "stonfi") {
      const q = o.quote || {}, g = o.gasEstimate || {};
      rows.push(["Account", "TON wallet (self-custody)"], ["Action", "Buy MissionPawsible ($MISSION) on STON.fi"], ["Asset", "TON → MISSION (TON network)"]);
      rows.push(["Quantity", money(Number(o.amount)) + " worth"], ["You pay", q.offerTon != null ? `${Number(q.offerTon).toFixed(4)} TON` : "—"]);
      if (q.expectedMission != null) rows.push(["You get (est.)", `≈ ${fmtCoins(q.expectedMission)} MISSION · min ${fmtCoins(q.minMission)} MISSION`]);
      if (q.priceImpact != null) rows.push(["Price impact", `${(Number(q.priceImpact) * 100).toFixed(1)}%${q.worthAtSpotUsd != null ? ` · worth ~${usdSmall(q.worthAtSpotUsd)} at the pre-trade price` : ""}`]);
      if (g.sendTon != null) rows.push(["TON sent (incl. gas)", `${g.sendTon} TON · keeps ${g.reserveTon} TON`]);
      rows.push(["Network", "TON (STON.fi v2 MISSION/TON pool)"], ["MISSION goes to", "Your TON wallet", ""]);
      if (o.note) rows.push(["Note", o.note]);
      return rows;
    }
    if (o.kind === "thorchain") {
      const q = o.quote || {}, f = q.fees || {};
      rows.push(["Account", "Hot wallet"], ["Action", "Buy BTC (THORChain)"], ["Asset", `${nat} → BTC (Bitcoin network)`]);
      rows.push(["Quantity", money(Number(o.amount)) + " worth"], ["Est. USD", o.usdEstimate != null ? "≈ " + money(Number(o.usdEstimate)) : "—"]);
      if (q.expectedOut != null) rows.push(["You get (est.)", `≈ ${btcQty(q.expectedOut)} BTC · min ${btcQty(q.minOut)} BTC`]);
      if (f.totalUsd != null) rows.push(["Fees (est.)", `~${money(f.totalUsd)} (${(Number(f.shareBps || f.totalBps || 0) / 100).toFixed(1)}%)`]);
      rows.push(["Network", `${(CHAIN_INFO[o.chain] || {}).label || o.chain} → Bitcoin`], ["BTC goes to", o.to || "—", "addr"]);
      if (o.note) rows.push(["Note", o.note]);
      return rows;
    }
    const kind = o.purpose === "transfer_to_robinhood" ? "Transfer to Robinhood" : o.side === "send" ? "Send" : o.kind === "swap" ? "Swap" : o.side === "buy" ? "Buy" : "Sell";
    rows.push(["Account", "Hot wallet"], ["Action", kind], ["Asset", o.kind === "swap" ? (o.side === "buy" ? `${nat} → ${o.symbol}` : `${o.symbol} → ${nat}`) : o.symbol]);
    rows.push([o.side === "send" ? "Amount" : "Quantity", o.side === "send" ? `${fmtCoins(o.amount)} ${o.symbol}` : o.amountType === "dollars" ? money(Number(o.amount)) + " worth" : `${fmtCoins(o.amount)} ${o.symbol}`]);
    rows.push(["Est. USD", o.usdEstimate != null ? "≈ " + money(Number(o.usdEstimate)) : "—"]);
    rows.push(["Network", (CHAIN_INFO[o.chain] || {}).label || (o.chain || "").toUpperCase()]);
    if (o.side === "send" && o.chain === "xrpl") {
      rows[rows.findIndex((r) => r[0] === "Account")] = ["Account", XRP_LABEL.hot];
      rows.push(["Recipient", (o.to === XRP_VAULT_ADDRESS ? XRP_LABEL.vault + "\n" : "") + o.to, "addr"]);
      rows.push(["Destination tag", o.destinationTag || "None"]);
      if (o.gasEstimate) rows.push(["Est. network fee", `${o.gasEstimate.native} XRP${o.gasEstimate.usd != null ? ` (~${feeUsd(o.gasEstimate.usd)})` : ""}`]);
      rows.push(["After approval", "Sends right away and shows the result here"]);
    } else if (o.side === "send") rows.push(["Recipient", o.to, "addr"]);
    if (o.side === "send" && o.chain === "solana" && o.gasEstimate) {
      rows.push(["Est. network fee", `${o.gasEstimate.native} SOL${o.gasEstimate.usd != null ? ` (~${feeUsd(o.gasEstimate.usd)})` : ""}`]);
      if (o.gasEstimate.ataRent > 0) rows.push(["Token account rent", `${o.gasEstimate.ataRent} SOL (~${feeUsd(o.gasEstimate.ataRentUsd)}), one time`]);
    }
  }
  if (o.note) rows.push(["Note", o.note]);
  return rows;
}
function apErr(msg) { $("ap-err").textContent = msg || ""; $("ap-err").hidden = !msg; }
const AP_ERR = {
  code_required: "Enter your code.", invalid_code: "That code didn't work. Try again.", too_many_attempts: "Too many tries. Wait a bit and try again.", rate_limited: "Too many tries. Wait a bit and try again.",
  mfa_not_enabled: "Turn on 2FA in Security first.", not_pending: "That request isn't waiting for approval anymore.", not_found: "That request no longer exists.",
  transfer_hold_active: "It's on hold by Transfer protection and can't be approved yet.", exceeds_buying_power: "It's more than your buying power.",
  exceeds_trade_cap: "It's over your per-trade limit.", exceeds_daily_cap: "It would go over your daily limit.", quote_unavailable: "Couldn't get a live quote just now. Try again.",
  recipient_not_allowed: "That recipient isn't on your Allow list.", recipient_pending: "That recipient is still in its 48-hour wait.", insufficient_gas: "Not enough gas reserve.", network: "Network error. Try again.",
};
// Never show a raw code on screen: known approve codes, then the XRP send wording (fee, reserve, tag...), then wallet wording, then plain words.
const apMsg = (e, f) => {
  if (AP_ERR[e]) return AP_ERR[e];
  const x = typeof xrpProblemText === "function" ? xrpProblemText({ ...(f || {}), ...((f && f.problems && f.problems[0]) || {}), error: e }) : "";
  if (x && !/\(([a-z0-9]+_)+[a-z0-9]+\)/.test(x) && !/^Can't send \(/.test(x)) return "Not approved, nothing was sent: " + x;
  if (f && f.message && !/^[a-z0-9_]+$/.test(f.message)) return "Not approved, nothing was sent: " + f.message;
  if (typeof WALLET_ERR !== "undefined" && WALLET_ERR[e]) return "Not approved, nothing was sent: " + WALLET_ERR[e];
  return "Couldn't approve it just now, nothing was sent. Try again in a minute.";
};
async function openApprove(venue, o) {
  ap.venue = venue; ap.order = o; ap.opener = document.activeElement; ap.busy = false;
  const dl = $("ap-details"); dl.replaceChildren();
  for (const [k, v, cls] of apRows(venue, o)) { const row = el("div"); row.append(el("dt", null, k), el("dd", cls || null, String(v))); dl.append(row); }
  apErr(""); $("ap-code").value = "";
  const sel = $("ap-method"); sel.replaceChildren();
  $("ap-ok").disabled = true; $("ap-code-box").hidden = false; apInfo("");
  openSheet("ap");
  const r = await mfaApi(currentUser, "/mfa/status");
  const st = ap.status = r.ok ? r.data : null;
  const add = (v, t) => { const op = document.createElement("option"); op.value = v; op.textContent = t; sel.append(op); };
  if (st && st.totp && st.totp.enabled) add("totp", "Authenticator app");
  if (st && st.sms && st.sms.enabled) add("sms", "Text message to " + st.sms.phone);
  if (st) add("recovery", "Recovery code");
  if (!st || !sel.options.length || sel.options.length === 1 && sel.value === "recovery" && !(st.recoveryLeft > 0)) { apErr(st ? "Turn on an authenticator app or text-message 2FA in Security to approve here. You can still say yes in the Grok Bot chat." : "Couldn't check your 2FA setup. Close this and try again."); $("ap-code-box").hidden = true; return; }
  apSync(); $("ap-ok").disabled = false; $("ap-code").focus({ preventScroll: true });
}
function apSync() { $("ap-send").hidden = $("ap-method").value !== "sms"; $("ap-code").value = ""; }
function closeApprove() { closeSheet("ap"); const o = ap.opener; ap.order = null; if (o && o.focus) o.focus({ preventScroll: true }); }
async function submitApprove() {
  if (!ap.order || ap.busy) return;
  const code = $("ap-code").value.trim();
  if (!code) return apErr("Enter your code.");
  ap.busy = true; $("ap-ok").disabled = true; apErr("");
  const { venue, order } = ap;
  const xrpSend = venue === "wallet" && order.side === "send" && order.chain === "xrpl";
  const okLabel = $("ap-ok").textContent;
  if (xrpSend) { $("ap-ok").textContent = "Approving and sending…"; apInfo("Checking your code, then sending the XRP. This can take up to 20 seconds. Keep this open."); }
  const r = await mfaApi(currentUser, "/approvals/approve", { items: [{ venue, id: order.id }], code, method: $("ap-method").value });
  ap.busy = false; $("ap-ok").disabled = false; $("ap-ok").textContent = okLabel; apInfo("");
  if (!r.ok) {
    const f = r.data && r.data.failed && r.data.failed[0];
    return apErr(apMsg(f ? f.error : r.data && r.data.error || "network", f || r.data));
  }
  const f = r.data.failed && r.data.failed[0];
  if (f || !(r.data.approved || []).length) return apErr(apMsg(f ? f.error : "not_pending", f));
  const ex = (r.data.executed || []).find((x) => x.id === order.id);
  closeApprove();
  if (xrpSend) {
    const t = xrpApproveResult(ex);
    toast(t.text, 12000);
    if (sn.open) { const m = $("sn-msg"); m.textContent = t.text; m.hidden = false; m.classList.toggle("err", !!t.bad); }
  } else toast("Approved with 2FA. It expires in 15 minutes if it hasn't run.");
  await refreshAfterApproval();
  if (xrpSend && ex && ex.status !== "failed" && ex.status !== "rejected") refreshXrpAfterSend();
}
// A new XRP send must show up in Transaction History and the Hot Wallet / Vault numbers without a page refresh (the Worker busts its own caches on send).
function refreshXrpAfterSend() {
  const run = () => {
    txCache.delete("XRP"); costPayloads.delete("XRP");
    loadXrpHot();
    if (walletView && walletView.address) loadWalletOrders();
    if (wd.open && wd.sym === "XRP") loadTxHistory("wd", "XRP");
    if (cm.open && cm.wallet && cm.sym === "XRP") loadTxHistory("cm", "XRP");
  };
  run(); setTimeout(run, 6000); setTimeout(run, 20000);
}
// Plain-English result of an XRP send that ran right after the 2FA approval.
function xrpApproveResult(ex) {
  if (!ex) return { text: "Approved with 2FA. Sending… the status updates on its own." };
  const tx = ex.txid ? ` TXID ${ex.txid}` : "";
  if (ex.status === "confirmed") return { text: `Approved and done: the XRP was sent.${tx}` };
  if (ex.status === "submitted") return { text: `Approved and sent to the XRP Ledger. Waiting for it to confirm (a few seconds).${tx}` };
  const msg = String(ex.message || "").replace(/^(Not sent yet|Didn't send|Didn't go through|Failed, not sent):\s*/i, "");
  if (ex.status === "failed" || ex.status === "rejected") return { text: `Approved, but it didn't send: ${msg || "the XRP Ledger didn't accept it. Nothing was sent."}`, bad: true };
  return { text: `Approved, but not sent yet: ${msg || "try again in a moment."}`, bad: true };
}
function apInfo(t) { const p = $("ap-info"); if (!p) return; p.textContent = t || ""; p.hidden = !t; }
async function revokeApproval(venue, id) {
  const r = await mfaApi(currentUser, "/approvals/revoke", { venue, id });
  toast(r.ok ? "Approval withdrawn." : "Couldn't withdraw the approval.");
  await refreshAfterApproval();
}
async function refreshAfterApproval() {
  await loadOrders();
  await loadWalletOrders();
  renderSwapOrders(); renderSendOrders(); renderThorOrders(); renderMissionOrders();
}
function initApprove() {
  $("ap-close").addEventListener("click", closeApprove);
  $("ap-cancel").addEventListener("click", closeApprove);
  $("ap-ok").addEventListener("click", submitApprove);
  $("ap-method").addEventListener("change", apSync);
  $("ap-code").addEventListener("keydown", (e) => { if (e.key === "Enter") submitApprove(); });
  $("ap-send").addEventListener("click", async () => {
    apErr("");
    const r = await mfaApi(currentUser, "/mfa/challenge/send");
    if (!r.ok) return apErr(apMsg(r.data && r.data.error || "network"));
    toast("Code sent to your phone."); $("ap-code").focus();
  });
  $("ap").addEventListener("click", (e) => { if (e.target === $("ap")) closeApprove(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("ap").hidden) closeApprove(); });
  document.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-approve]");
    if (!b) return;
    const [venue, id] = b.dataset.approve.split(":");
    const o = venue === "wallet" ? walletOrders.find((x) => x.id === id) : ordersCache.find((x) => x.id === id);
    if (!o) return;
    if (b.dataset.revoke) return revokeApproval(venue, id);
    openApprove(venue, o);
  });
  setInterval(() => {
    if (document.hidden) return;
    if (ordersCache.some((o) => apState(o) !== "none")) renderOrders(ordersCache);
    if (walletOrders.some((o) => apState(o) !== "none")) { renderSwapOrders(); renderSendOrders(); }
  }, 30000);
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
  $("t-ext").addEventListener("change", syncTicketUi);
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

// Sub-micro-dollar prices (MISSION): show real significant digits instead of $0.00.
function moneyTiny(n) {
  if (!Number.isFinite(n)) return "—";
  if (n >= 0.000001) return moneyCrypto(n);
  return "$" + n.toLocaleString("en-US", { maximumSignificantDigits: 4, maximumFractionDigits: 14 });
}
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
      ? `Value-engine calls from SEC filings and daily closes · run ${when}` + (recsDoc.scan && Number.isFinite(recsDoc.scan.universe) ? ` · scanned ${recsDoc.scan.universe.toLocaleString("en-US")} stocks` : "") + `. Prices are the last close, not live; premarket and after-hours prices show under them when available. Tap a call for the reasoning.` + (sessionText() ? ` Market: ${sessionText()}.` : "")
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

/* ------------------------------ premarket / after hours ------------------------------ */
// Prices come from the Worker's GET /quotes?ext=1 (Yahoo extended-hours bars, see worker exthours.js). Shown under the regular
// price as "Premarket" / "After hours" with the change vs the regular close. Nothing is shown during the regular session, and
// nothing is guessed: no data, no line.
const EXT_LABEL = { premarket: "Premarket", after_hours: "After hours" };
const SESSION_LABEL = { premarket: "Premarket", regular: "Market open", after_hours: "After hours", closed: "Closed" };
const extState = { session: null, bySym: new Map(), busy: false, at: 0 };
const extClock = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
const extDay = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
const extWeekday = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short" });

function extInfo(sym) { const q = extState.bySym.get(String(sym || "").toUpperCase()); return q && q.ext ? q.ext : null; }
function extWhen(x) {
  const d = new Date(x.time * 1000);
  const same = extDay.format(d) === extDay.format(new Date());
  return (same ? "" : extWeekday.format(d) + " ") + extClock.format(d) + " ET";
}
/** Text for one stock's extended-hours price, e.g. "After hours $352.87 ▼ −$1.18 (−0.33%) · 7:59 PM ET". compact drops the dollar change. */
function extText(x, compact) {
  const up = x.change == null ? null : x.change >= 0;
  const sg = up ? "+" : "−";
  let t = `${EXT_LABEL[x.kind]} ${money(x.price)}`;
  if (x.change != null && x.changePct != null) t += compact ? ` ${up ? "▲" : "▼"} ${sg}${formatPct(x.changePct)}%` : ` ${up ? "▲" : "▼"} ${sg}${money(Math.abs(x.change))} (${sg}${formatPct(x.changePct)}%)`;
  if (!compact || !x.live) t += ` · ${extWhen(x)}`;
  return t;
}
function fillExt(node, sym, compact) {
  const x = extInfo(sym);
  node.classList.remove("up", "down");
  if (!x) { node.hidden = true; node.textContent = ""; node.removeAttribute("title"); return; }
  node.textContent = extText(x, compact);
  if (x.change != null) node.classList.add(x.change >= 0 ? "up" : "down");
  node.title = x.close != null ? `Change vs the regular-session close ${money(x.close)}${x.closeDate ? " (" + x.closeDate + ")" : ""}` : "";
  node.hidden = false;
}
function extSlot(sym, compact) {
  const n = el("small", "ext"); n.dataset.extSym = sym; if (compact) n.dataset.extCompact = "1"; n.hidden = true;
  fillExt(n, sym, !!compact);
  return n;
}
function paintExt() {
  document.querySelectorAll("[data-ext-sym]").forEach((n) => fillExt(n, n.dataset.extSym, n.dataset.extCompact === "1"));
  if (cm.open && cm.asset === "stock") fillExt($("cm-ext"), cm.sym, false); else if ($("cm-ext")) $("cm-ext").hidden = true;
  syncWatchNote();
  if ($("ticket-form")) syncTicketUi();
}
function sessionText() {
  const s = extState.session;
  return s && SESSION_LABEL[s] ? `${SESSION_LABEL[s]} · ${extClock.format(new Date())} ET` : "";
}
function extSymbols() {
  const out = [];
  const add = (s) => { s = String(s || "").toUpperCase(); if (s && /^[A-Z]{1,5}([.-][A-Z]{1,2})?$/.test(s) && !out.includes(s)) out.push(s); };
  if (cm.open && cm.asset === "stock") add(cm.sym);
  [...lastHoldings.values()].filter((h) => String(h.assetClass || "").toLowerCase() !== "crypto").forEach((h) => add(h.symbol));
  stockRecs().forEach((r) => add(r.symbol));
  return out.slice(0, 48);
}
async function loadExt() {
  if (!currentUser || extState.busy || document.hidden) return;
  extState.busy = true;
  try {
    const syms = extSymbols();
    const batches = [];
    for (let i = 0; i < syms.length; i += 12) batches.push(syms.slice(i, i + 12));
    if (!batches.length) batches.push(["SPY"]);
    const headers = await authHeaders();
    for (const b of batches) {
      const qs = b.map((s) => encodeURIComponent(s) + ":stock").join(",");
      let d = null;
      try {
        const r = await fetch(API + "/quotes?symbols=" + qs + "&ext=1&t=" + Date.now(), { headers, cache: "no-store" });
        if (r.ok) d = await r.json();
      } catch { /* leave the previous values */ }
      if (!d) continue;
      if (d.session) extState.session = d.session;
      Object.entries(d.quotes || {}).forEach(([s, q]) => { if (q && (q.ext || q.session)) extState.bySym.set(s.toUpperCase(), { ext: q.ext || null, session: q.session || null }); });
      paintExt();
    }
    extState.at = Date.now();
  } finally { extState.busy = false; }
}
function initExtHours() {
  loadExt();
  setInterval(() => { if (!document.hidden) loadExt(); }, 90000);
  setInterval(() => { if (!document.hidden) syncWatchNote(); }, 60000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden && Date.now() - extState.at > 30000) loadExt(); });
}

/* ------------------------------ price chart modal (CoinMarketCap-style) ------------------------------ */
// Tap a holding, or a coin/stock name in the watchlist -> price history for 1D / 7D / 1M / 1Y / All.
// Series come from the Worker's cached GET /chart (Coinbase / Kraken / GeckoTerminal / CoinGecko for crypto, Yahoo for stocks).
// Line | Candles toggle (remembered in localStorage). Candles use real OHLC from the same sources, never invented from the line.
// If the Worker's upstreams are throttled, crypto falls back to Coinbase straight from the browser.
// The change next to the price is ALWAYS the move across the selected range (last point - first point),
// never the position's gain/loss; that lives in the "Your position" block.
const lastHoldings = new Map();
const CM_RANGES = { "1d": "Past 24 hours", "7d": "Past week", "1m": "Past month", "1y": "Past year", all: "All time" };
const CM_CB_PLAN = { "1d": { gran: 300, span: 86400 }, "7d": { gran: 3600, span: 7 * 86400 }, "1m": { gran: 3600, span: 30 * 86400 }, "1y": { gran: 86400, span: 365 * 86400 }, all: { gran: 86400, span: null } };
const cmSeriesCache = new Map();   // key -> { at, data }
const CM_STYLE_KEY = "dap-chart-style";
function cmReadStyle() {
  try { const s = localStorage.getItem(CM_STYLE_KEY); if (s === "candles" || s === "line") return s; } catch { /* private mode */ }
  return "line";
}
function cmWriteStyle(s) {
  try { localStorage.setItem(CM_STYLE_KEY, s); } catch { /* private mode */ }
}
const cm = { open: false, sym: null, asset: "crypto", name: "", product: "", range: "7d", style: cmReadStyle(), data: null, seq: 0, geo: null, hover: null };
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
  USDC: [
    { label: "Ethereum", address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", explorerName: "Etherscan", explorerUrl: "https://etherscan.io/token/0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" },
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
    rows.forEach((c) => pts.push([Number(c[0]), Number(c[3]), Number(c[2]), Number(c[1]), Number(c[4])]));
    return rows.length;
  };
  if (plan.span) { for (let s = now - plan.span; s < now; s += chunk) await grab(s, Math.min(s + chunk, now)); }
  else { let end = now; for (let i = 0; i < 8; i++) { if (!(await grab(end - chunk, end))) break; end -= chunk; } }
  const candles = cmCleanCandles(pts.sort((a, b) => a[0] - b[0]));
  const out = candles.map((c) => [c[0], c[4]]);
  if (out.length < 2) throw new Error("no candles");
  return { source: "coinbase", points: out, candles };
}

const CM_GECKO = { BTC: "bitcoin", ETH: "ethereum", SOL: "solana", ZEC: "zcash", XRP: "ripple", DOGE: "dogecoin", ADA: "cardano", LINK: "chainlink", STRK: "starknet", BABYDOGE: "baby-doge-coin", SHIB: "shiba-inu", PEPE: "pepe", BNB: "binancecoin", CBBTC: "coinbase-wrapped-btc", USDC: "usd-coin" };
const CM_CG_DAYS = { "1d": "1", "7d": "7", "1m": "30", "1y": "365", all: "365" };
const CM_DEX = {
  BABYDOGE: { network: "bsc", address: "0xc748673057861a797275cd8a068abb95a902e8de", pool: "0xc736ca3d9b1e90af4230bd8f9626528b3d4e0ee0" },
  SHIB: { network: "eth", address: "0x95ad61b0a150d79219dcf64e1e6cc01f0b64c4ce" },
  PEPE: { network: "eth", address: "0x6982508145454ce325ddbe47a25d4ec3d2311933" },
  USDAILY: { network: "solana", address: "CvbjdTr2JncrzyQG9i6wcFmwWRQZmjkZX6Tap6Mpmoon", pool: "en1WUCiM7UMmvuqEKdBybUGyNHAt4u8DkSuJ3RYK3zC" },
  MISSION: { network: "ton", address: "EQDDhgqmuh16lpAaTvAqzQ-zo7_HqjrUNJxmIhFeXwVUSUAe", pool: "EQBiHr4_yylDbQKB4LwhJ4Y5VL8hosIMZcBF_FqAFDYq03_6", thin: true },   // tiny MISSION/TON pool: the only live venue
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
function cmCleanCandles(rows) {
  const out = []; let lastT = -1;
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
function cmHasCandles(d) { return !!(d && Array.isArray(d.candles) && d.candles.length); }

async function cmGeckoDirect(sym, range) {
  const id = CM_GECKO[sym];
  if (!id) throw new Error("no gecko id");
  const days = CM_CG_DAYS[range] || "7";
  const [chartR, ohlcR] = await Promise.allSettled([
    getJson(`${CG_API}/coins/${encodeURIComponent(id)}/market_chart?vs_currency=usd&days=${days}`),
    getJson(`${CG_API}/coins/${encodeURIComponent(id)}/ohlc?vs_currency=usd&days=${days}`),
  ]);
  let pts = [];
  if (chartR.status === "fulfilled") pts = cmCleanPts(((chartR.value && chartR.value.prices) || []).map((p) => [Number(p[0]) / 1000, Number(p[1])]));
  let candles = null;
  if (ohlcR.status === "fulfilled" && Array.isArray(ohlcR.value)) {
    candles = cmCleanCandles(ohlcR.value.map((c) => [Number(c[0]) / 1000, c[1], c[2], c[3], c[4]]));
    if (!candles.length) candles = null;
  }
  if (pts.length < 2 && candles) pts = candles.map((c) => [c[0], c[4]]);
  if (pts.length < 2) throw new Error("no gecko candles");
  return { source: "coingecko", points: pts, candles };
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
      const gtUrl = `https://api.geckoterminal.com/api/v2/networks/${tok.network}/pools/${pool}/ohlcv/${plan.tf}?${qs}`;
      try { d = await getJson(gtUrl); } catch { await new Promise((ok) => setTimeout(ok, 1500)); d = await getJson(gtUrl); }   // GeckoTerminal limits per IP: one more try
    } catch (e) {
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
  let candles = cmCleanCandles(all.sort((a, b) => a[0] - b[0]));
  if (tok.thin) candles = cleanThinCandles(candles);   // bad prints in a pool with cents of liquidity (rule in mission-price.js)
  if (plan.span) {
    const cut = nowSec - plan.span - 3600;
    const inRange = candles.filter((c) => c[0] >= cut);
    candles = inRange;   // never invent bars for a quiet range
  }
  let pts = candles.map((c) => [c[0], c[4]]);
  if (plan.span && !pts.length && all.length) {
    const last = cmCleanCandles(all);
    if (last.length) {
      const px = last[last.length - 1][4];
      pts = [[nowSec - plan.span, px], [nowSec, px]];
    }
  }
  if (pts.length === 1) {
    const t0 = pts[0][0], px = pts[0][1];
    pts = t0 < nowSec ? [[t0, px], [nowSec, px]] : [[t0 - 3600, px], [t0, px]];
  }
  if (pts.length < 2) throw new Error("no gt candles");
  return { source: "geckoterminal", points: pts, candles: candles.length ? candles : null };
}

/** -> { points, source } or throws Error with .code "unsupported" | "unavailable" */
async function cmLoadSeries(sym, asset, range, product) {
  const key = `${asset}:${sym}:${range}`;
  const hit = cmSeriesCache.get(key);
  if (hit && Date.now() - hit.at < 60000) return hit.data;
  let data = null, unsupported = false;
  const viaWorker = async () => {
    try {
      const qs = new URLSearchParams({ symbol: sym, range, asset });
      if (asset === "crypto" && product && product !== sym) qs.set("product", product);
      const r = await fetch(`${API}/chart?${qs}`, { headers: await authHeaders() });
      if (r.ok) { const d = await r.json(); if (Array.isArray(d.points) && d.points.length >= 2) return { points: d.points, source: d.source, candles: Array.isArray(d.candles) && d.candles.length ? d.candles : null }; }
      else if (r.status === 404) unsupported = true;
    } catch { /* try the browser fallback below */ }
    return null;
  };
  if (asset === "crypto" && CM_DEX[sym]) {
    // DEX-only coins (BABYDOGE, USDAILY, MISSION...) come from GeckoTerminal, which limits requests per source IP; the Worker's shared IPs are often throttled and it
    // retries for several seconds first. So the browser reads the pool itself 3 seconds after asking the Worker, and the first real answer wins.
    let answered = false;
    const hedge = new Promise((ok) => setTimeout(() => (answered ? ok(null) : cmGtDirect(sym, range).then(ok, () => ok(null))), 2000));
    const w = viaWorker();
    data = await new Promise((ok) => {
      let left = 2;
      const done = (v) => { if (v) { answered = true; ok(v); } else if (--left === 0) ok(null); };
      w.then(done, () => done(null)); hedge.then(done, () => done(null));
    });
    if (data) unsupported = false;
  } else data = await viaWorker();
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

/** "$24k" / "$1.2M"; under $1,000 the exact dollars and cents. */
function compactUsd(n) {
  const x = Number(n);
  if (n == null || !Number.isFinite(x)) return "—";
  const abs = Math.abs(x);
  if (abs < 1000) return (x < 0 ? "-" : "") + moneySmall(abs);
  const units = [[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "k"]];
  for (const [div, suf] of units) {
    if (abs >= div) {
      const v = abs / div;
      const t = v.toFixed(v >= 10 ? 0 : 1).replace(/\.0$/, "");
      if (Number(t) >= 1000 && suf !== "T") continue;   // 999.6k rolls up to $1M
      return (x < 0 ? "-$" : "$") + t + suf;
    }
  }
  return money(x);
}
function fmtReturn(abs, pct) {
  const up = abs >= 0, sign = up ? "+" : "−";
  const a = Math.abs(abs);
  return { text: `${sign}${a > 0 && a < 0.005 ? "$0.01" : money(a)} (${sign}${formatPct(pct)}%)`, cls: up ? "up" : "down" };
}
function chartProductFor(sym) {
  const rec = recFor(sym);
  return (rec && rec.coinbaseProduct) || (sym === "CBBTC" ? "BTC" : sym);
}
let posSeq = 0;
/** One "Your position" block (Robinhood MCP and both Wallet pages):
 *  Balance -> compact $ -> coin amount (the only place the amount appears), then Today's return,
 *  Unrealized return, Cost basis, Gain / loss. p = { sym, asset, qty, qtyText, value, cost, noCostWhy } */
function renderPositionRows(list, p) {
  const my = ++posSeq; list.dataset.pos = String(my);
  list.replaceChildren();
  const row = (k, v, cls, why) => {
    const d = el("div");
    const dd = el("dd", cls || null, v);
    if (why) dd.append(" ", el("small", "na", why));
    d.append(el("dt", null, k), dd); list.append(d); return dd;
  };
  const bal = el("div", "pos-bal");
  const bdd = el("dd", null, compactUsd(p.value));
  bdd.append(" ", el("span", "pos-amt", `${p.qtyText} ${symLabel(p.sym)}`));
  bal.append(el("dt", null, "Balance"), bdd); list.append(bal);
  const today = row("Today's return", "…", "na");
  const cost = Number(p.cost);
  const hasCost = p.cost != null && Number.isFinite(cost) && cost > 0;
  const g = formatHoldingGain({ value: p.value, costBasis: hasCost ? cost : null, qty: p.qty });
  const why = hasCost ? "" : p.noCostWhy;
  row("Unrealized return", g.text.trim(), g.cls);
  row("Cost basis", hasCost ? money(cost) : "—", hasCost ? null : "na", why);
  row("Gain / loss", g.text.trim(), g.cls);
  // Today's return = quantity x the real 1-day price move (1D chart series); never a made-up number.
  const qty = Number(p.qty);
  (async () => {
    let out = null;
    try {
      const d = await cmLoadSeries(p.sym, p.asset, "1d", p.asset === "crypto" ? chartProductFor(p.sym) : p.sym);
      const pts = d.points, first = Number(pts[0][1]), last = Number(pts[pts.length - 1][1]);
      if (first > 0 && Number.isFinite(last) && Number.isFinite(qty)) out = fmtReturn((last - first) * qty, ((last - first) / first) * 100);
    } catch { /* keep the dash */ }
    if (list.dataset.pos !== String(my)) return;
    today.className = out ? out.cls : "na";
    today.textContent = out ? out.text : "—";
    if (!out) today.append(" ", el("small", "na", "no 1-day price data"));
  })();
}


/* ------------------------------ Receive-time cost basis (every wallet coin) ------------------------------ */
// Bradley, 2026-12-09: "Every asset if the wallet received crypto the cost basis starts when it received the crypto." and
// "if you send crypto out of the wallet to a new address that wipes out that cost basis."
// The Worker (/activity -> costBasis) prices each receive at the USD price of the 1-minute candle containing it and keeps an average cost per network:
// a send out removes its share of the cost (sending everything wipes it; a later receive starts a new cost). Requests dust is never counted.
const costPayloads = new Map();   // SYM -> { cb, at, syncing }
const COST_CHAIN_LABEL = { bsc: "BSC", eth: "Ethereum", base: "Base", solana: "Solana", bitcoin: "Bitcoin", doge: "Dogecoin", xrpl: "XRP Ledger", ton: "TON" };
function noteCostPayload(sym, d) {
  if (!d) return;
  const prev = costPayloads.get(sym);
  costPayloads.set(sym, { cb: d.costBasis && d.costBasis.keys ? d.costBasis : null, at: Date.now(), syncing: !!d.syncing, n: d.syncing ? ((prev && prev.n) || 0) + 1 : 0 });
  if (sym === "MISSION") fillMissionCostFromPool();
  if (sym === "BABYDOGE") fillBabyDogeTonCostFromPool();
}
// BabyDoge on TON: same browser fallback, from its STON.fi BabyDoge/TON pool, when the Worker's GeckoTerminal read was throttled (key "BABYDOGE@ton").
let babyTonCostBusy = false;
async function fillBabyDogeTonCostFromPool() {
  const pl = costPayloads.get("BABYDOGE");
  const e = pl && pl.cb && pl.cb.keys && pl.cb.keys["BABYDOGE@ton"];
  if (babyTonCostBusy || !e || !(e.unpriced > 0)) return;
  babyTonCostBusy = true;
  try {
    const filled = await fillBabyDogeTonEntry(e);
    const cur = costPayloads.get("BABYDOGE");
    if (filled && filled.unpriced < e.unpriced && cur && cur.cb && cur.cb.keys && cur.cb.keys["BABYDOGE@ton"] === e) {
      costPayloads.set("BABYDOGE", { ...cur, cb: { ...cur.cb, keys: { ...cur.cb.keys, "BABYDOGE@ton": filled } } });
      refreshWalletCostViews();
    }
  } catch { /* keep the dash and its reason */ } finally { babyTonCostBusy = false; }
}
// The Worker prices a $MISSION receive from the MISSION/TON pool (GeckoTerminal); when its shared IP is throttled the receive comes back unpriced.
// Then the browser prices it from the same pool (mission-price.js: 1-minute candle containing the receive, else the last trade before it).
let missionCostBusy = false;
async function fillMissionCostFromPool() {
  const pl = costPayloads.get("MISSION");
  const e = pl && pl.cb && pl.cb.keys && pl.cb.keys["MISSION@ton"];
  if (missionCostBusy || !e || !(e.unpriced > 0)) return;
  missionCostBusy = true;
  try {
    const filled = await fillMissionEntry(e);
    const cur = costPayloads.get("MISSION");
    if (filled && filled.unpriced < e.unpriced && cur && cur.cb && cur.cb.keys && cur.cb.keys["MISSION@ton"] === e) {
      costPayloads.set("MISSION", { ...cur, cb: { ...cur.cb, keys: { ...cur.cb.keys, "MISSION@ton": filled } } });
      refreshWalletCostViews();
    }
  } catch { /* keep the dash and its reason */ } finally { missionCostBusy = false; }
}
/** Cost of what is left in `entries` (one network) for `bal` coins on it: average cost x balance. {cost} or {why}. */
function costForChain(entries, bal, native, label) {
  const list = (entries || []).filter(Boolean);
  if (!list.length) return { why: `no receive on record on ${label}` };
  if (list.some((e) => e.unpriced > 0 || (e.usd == null && e.remainingQty == null))) return { why: "the price at the receive time didn't load" };
  const rem = list.reduce((x, e) => x + (e.remainingQty != null ? Number(e.remainingQty) : 0), 0);
  const cost = list.reduce((x, e) => x + (e.remainingCostUsd != null ? Number(e.remainingCostUsd) : Number(e.usd) || 0), 0);
  if (!(bal > 0)) return { cost: 0 };
  if (!(rem > 0)) return { why: `everything received on ${label} was sent out; a new cost basis starts with the next receive` };
  const hi = rem * 1.02 + 1e-9, lo = rem * 0.98 - 1e-9;
  if (bal > hi || (!native && bal < lo)) return { why: `the history on ${label} doesn't add up to the balance` };
  return { cost: cost * (bal / rem) };   // average cost; a native balance below the receipts is gas paid, which takes its share of the cost
}
/** Receive-time cost for the coin as shown in the selected network view. { cost, why, pending } (cost null = dash). */
function walletReceiveCost(a) {
  if (!a || a.noWallet || a.symbol === "XRP") return { cost: null, why: null };
  const pl = costPayloads.get(a.btcMerge ? "BTC" : a.symbol);
  if (!pl) { setTimeout(() => prefetchWalletCost(), 0); return { cost: null, why: "receive history is loading", pending: true }; }
  if (!pl.cb) return { cost: null, why: "the receive history didn't load" };
  const view = walletChain;
  let total = 0, any = false, why = null;
  for (const c of supportedChainsFor(a)) {
    if (view !== "all" && view !== "evm" && c !== normChain(view)) continue;
    if (view === "evm" && (c === "solana" || c === "bitcoin" || c === "ton")) continue;
    const q = a.btcMerge ? (c === "bitcoin" ? a.btcMerge.btc.qty : c === "base" ? a.btcMerge.cb.qty : null) : assetQtyOnChain(a, c);
    const bal = q == null ? 0 : Number(q);
    if (!(bal > 0)) continue;
    const ents = Object.values(pl.cb.keys || {}).filter((e) => normChain(e.chain) === c);
    const r = costForChain(ents, bal, !!a.native || a.btcMerge && c === "bitcoin", COST_CHAIN_LABEL[c] || c);
    if (r.cost == null) { why = why || r.why; continue; }
    total += r.cost; any = true;
    if (r.why) why = why || r.why;
  }
  if (why) return { cost: null, why: a.symbol === "MISSION" && /price at the receive time/.test(why) ? "the MISSION pool price at the receive time didn't load" : a.symbol === "BABYDOGE" && walletChain === "ton" && /price at the receive time/.test(why) ? "the BabyDoge/TON pool price at the receive time didn't load" : why };
  return any ? { cost: total } : { cost: null, why: "no receive on record" };
}
// Self-custody cards (DOGE, BTC, TON, $MISSION, BabyDoge on TON) load their balance on their own: when it moves, the coin's history and cost basis are re-read
// at once (before v121 a receive that landed after the history was read kept the Holdings row at a dash until a manual refresh).
const scLastQty = new Map();
function noteSelfCustodyQty(key, qty) {
  if (qty == null || !Number.isFinite(Number(qty))) return;
  const prev = scLastQty.get(key); scLastQty.set(key, Number(qty));
  if (prev == null || prev === Number(qty)) return;
  const sym = key.split("@")[0];
  txCache.delete(sym); costRetry.delete(sym); costForce.add(sym);
  if (wd.open && wd.sym === sym) loadTxHistory("wd", sym);
  if (cm.open && cm.wallet && cm.sym === sym) loadTxHistory("cm", sym);
  setTimeout(() => prefetchWalletCost(), 0);
}
// A held coin whose cost came back as a dash (history not caught up with the balance yet, a receive price that didn't load, a throttled source):
// read it again 5s / 10s / 15s later, at most 3 times per page load (reset when the balance moves), so the gain/loss fills in by itself.
const costRetry = new Map(), costForce = new Set();
function scheduleCostRetries() {
  if (acctMode !== "wallet" || !walletView) return;
  for (const a of walletAssets(walletView)) {
    if (a.symbol === "XRP" || a.noWallet || !(Number(a.qty) > 0)) continue;   // XRP: loadXrpHot has its own retry
    const sym = a.btcMerge ? "BTC" : a.symbol;
    if (!costPayloads.get(sym) || costForce.has(sym)) continue;
    const r = walletReceiveCost(a);
    if (r.cost != null || r.pending) continue;
    const n = (costRetry.get(sym) || 0) + 1;
    if (n > 3) continue;
    costRetry.set(sym, n);
    setTimeout(() => { costForce.add(sym); prefetchWalletCost(); }, 5000 * n);
  }
}
let costPrefetchBusy = false, costPrefetchAgain = false;
async function prefetchWalletCost(force) {
  if (!walletView || !walletView.address || acctMode !== "wallet") return;
  if (costPrefetchBusy) { costPrefetchAgain = true; return; }
  costPrefetchBusy = true; costPrefetchAgain = false;
  try {
    const syms = [...new Set(walletAssets(walletView).filter((a) => a.symbol !== "XRP" && !a.noWallet && Number(a.qty) > 0).map((a) => (a.btcMerge ? "BTC" : a.symbol)))];
    const todo = syms.filter((x) => { const p = costPayloads.get(x); return force || costForce.has(x) || !p || Date.now() - p.at > 180000 || (p.syncing && p.n < 8 && Date.now() - p.at > 4000); });
    let i = 0;
    const worker = async () => {
      while (i < todo.length) {
        const sym = todo[i++];
        costForce.delete(sym);
        try {
          const r = await fetch(API + "/activity?symbol=" + encodeURIComponent(sym) + "&t=" + Date.now(), { headers: await authHeaders(), cache: "no-store" });
          const d = await r.json().catch(() => ({}));
          if (r.ok) noteCostPayload(sym, d); else if (!costPayloads.has(sym)) costPayloads.set(sym, { cb: null, at: Date.now(), syncing: false });
        } catch { if (!costPayloads.has(sym)) costPayloads.set(sym, { cb: null, at: Date.now(), syncing: false }); }
        refreshWalletCostViews();
      }
    };
    await Promise.all([worker(), worker()]);
  } finally {
    costPrefetchBusy = false;
    if (costPrefetchAgain) setTimeout(() => prefetchWalletCost(), 0);
    else { try { scheduleCostRetries(); } catch { /* keep the dash and its reason */ } }
  }
}
function refreshWalletCostViews() {
  if (acctMode !== "wallet" || !walletView) return;
  if (walletListTab !== "watchlist") { try { renderWalletBalance(walletView); } catch { /* keep going */ } }
  if (wd.open) { const a = walletAsset(wd.sym); if (a) { renderPositionRows($("wd-pos-list"), walletPositionArgs(a)); paintWdGain(a); } }
  if (cm.open && cm.wallet) cmRenderPosition();
}
function paintWdGain(a) {
  const ge = $("wd-gain"); if (!ge || a.noWallet || a.symbol === "XRP") return;
  const p = walletPositionArgs(a);
  const g = p.cost != null && p.cost > 0 ? formatHoldingGain({ value: p.value, costBasis: p.cost }) : (a.native ? { text: "", cls: "na" } : formatHoldingGain({ value: a.value, costBasis: a.costBasis, qty: a.qty }));
  ge.className = g.cls; ge.textContent = g.text.trim();
}

function walletPositionArgs(a) {
  const dp = symDp(a.symbol) || (a.symbol === "BTC" ? 8 : 0);
  // Same amount/value the coin's row shows for the network picked in the Wallet dropdown (All networks = the whole coin).
  const single = walletChain !== "all" && !!a.symbol && (a.networks || a.native || a.btcMerge);
  const qty = single ? assetQtyOnChain(a, walletChain) : a.qty;
  const value = single ? assetValueOnChain(a, walletChain, qty) : (a.value == null ? null : Number(a.value));
  // The recorded cost basis belongs to the coin's trade network; never apply it to another network's amount.
  const costOk = !single || !a.tradeChain || a.tradeChain === walletChain || walletChain === "evm" || ((a.networks || []).filter((n) => n.supported && Number(n.qty) > 0).length <= 1);
  if (a.symbol === "XRP" && acctMode === "wallet") return xrpCombinedPositionArgs(a, dp);
  const rc = walletReceiveCost(a);   // receive-time cost basis (average cost, sends reduce it); a recorded wallet-buy cost is already inside it
  const base = { sym: a.symbol, asset: "crypto", qty: qty == null ? NaN : Number(qty), qtyText: qty == null ? "—" : coinQty(qty, a.native, dp), value: value == null ? null : Number(value) };
  if (rc.cost != null) return { ...base, cost: rc.cost, noCostWhy: "" };
  const legacy = costOk ? a.costBasis : null;   // a cost recorded from a wallet buy, used only when no receive-based cost can be formed
  return { ...base, cost: legacy, noCostWhy: legacy != null ? "" : (rc.why || (costOk ? "no purchase history on record" : `cost basis is recorded on ${a.tradeChain === "bsc" ? "BSC" : a.tradeChain === "base" ? "Base" : "Ethereum"} only`)) };
}
// XRP "Your position" (XRP chart window + XRP detail sheet, Wallet view): XRP Hot Wallet + XRP Vault (Bradley, 2026-12-09).
// XRP on Coinbase (view-only) is not included. Cost basis = receive-time cost of both (Worker: Coinbase 1-minute candle at each receive).
function xrpCombinedPositionArgs(a, dp) {
  const num = (x) => (x != null && Number.isFinite(Number(x)) ? Number(x) : null);
  const h = xrpHotView || {};
  const v = h.vault && h.vault.address === XRP_VAULT_ADDRESS ? h.vault : null;
  const hq = num(h.qty), vq = v ? num(v.qty) : null;
  const px = num(h.priceUsd) > 0 ? num(h.priceUsd) : (v && num(v.priceUsd) > 0 ? num(v.priceUsd) : num(a.priceUsd));
  let qty = null, value = null, why = "no purchase history on record";
  if (hq != null && vq != null) {
    qty = Math.round((hq + vq) * 1e6) / 1e6;
    value = px ? Math.round(qty * px * 100) / 100 : null;
  } else if (hq != null) {   // Vault balance not loaded: don't pretend the position is the Hot Wallet alone
    qty = hq; value = a.value == null ? null : Number(a.value);
  }
  let cost = null;
  // Each side: average cost of what is left x its balance (a send out already took its share; sending everything left nothing).
  const part = (cb, bal) => {
    if (!(bal > 0)) return 0;
    if (!cb) return null;
    if (cb.remainingQty == null) return num(cb.usd);   // older cached shape: receive cost only
    if (cb.unpriced > 0) return null;
    const rem = Number(cb.remainingQty), c = Number(cb.remainingCostUsd);
    if (!(rem > 0)) { sentOut = true; return null; }
    if (bal > rem * 1.02 + 1e-6 || bal < rem * 0.98 - 1e-6) return null;
    return c * (bal / rem);
  };
  let sentOut = false;
  const hc = hq != null ? part(h.costBasis, hq) : null, vc = vq != null ? part(v && v.costBasis, vq) : null;
  if (hq != null && vq != null && hc != null && vc != null) cost = Math.round((hc + vc) * 100) / 100;
  else if (hq != null && vq == null) why = "XRP Vault balance didn't load";
  else if (sentOut) why = "everything received was sent out; a new cost basis starts with the next receive";
  else why = "receive-time price didn't load";
  return { sym: "XRP", asset: "crypto", qty: qty == null ? NaN : qty, qtyText: qty == null ? "—" : coinQty(qty, true, dp || 6), value, cost, noCostWhy: why };
}
function cmRenderPosition() {
  const box = $("cm-pos");
  const list = $("cm-pos-list");
  renderXrpVersions(cm.sym, cm.wallet);
  renderXrpVaultWindowHistory("cm");
  renderXrpUsdc("cm", !!cm.wallet && String(cm.sym || "").toUpperCase() === "XRP");
  if (cm.wallet) {
    const a = walletAsset(cm.sym);
    if (!a || a.qty == null) { box.hidden = true; return; }
    renderPositionRows(list, walletPositionArgs(a));
    box.hidden = false;
    return;
  }
  const h = lastHoldings.get(cm.sym);
  if (!h) { box.hidden = true; return; }
  renderPositionRows(list, {
    sym: cm.sym, asset: cm.asset, qty: Number(h.qty), qtyText: qtyLabel(h.qty), value: Number(h.value) || 0,
    cost: holdingCostBasis(h), noCostWhy: "Robinhood sent no cost basis",
  });
  box.hidden = false;
}

function cmSyncStyle() {
  const has = cmHasCandles(cm.data);
  const want = cm.style === "candles";
  const showing = want && has;
  document.querySelectorAll("#cm-style [data-style]").forEach((b) => {
    const isCandles = b.dataset.style === "candles";
    const on = isCandles ? showing : !showing;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
    if (isCandles) {
      b.disabled = !!(cm.data && !has);
      b.title = has || !cm.data ? "Candlestick chart" : "Candles aren't available for this range";
    }
  });
  const note = $("cm-style-note");
  if (!note) return;
  if (want && cm.data && !has) { note.hidden = false; note.textContent = "Candles aren't available for this range."; }
  else { note.hidden = true; note.textContent = ""; }
}

function cmSetSrc(data) {
  const src = { coinbase: "Coinbase", kraken: "Kraken", coingecko: "CoinGecko", geckoterminal: "GeckoTerminal", dexscreener: "DexScreener", yahoo: "Yahoo Finance" }[data.source] || "";
  const last = data.points[data.points.length - 1][0];
  $("cm-src").textContent = `${src ? "Data: " + src + " · " : ""}updated ${cmFmtTip.format(new Date(last * 1000))} ET · indicative, not Robinhood's order price.`;
}

function cmDraw() {
  const box = $("cm-chart");
  box.querySelector("svg")?.remove();
  $("cm-tip").hidden = true;
  $("cm-tip").classList.remove("ohlc-tip");
  cm.geo = null;
  const d = cm.data;
  if (!d) return;
  const pts = d.points;
  const candles = cmHasCandles(d) && cm.style === "candles" ? d.candles : null;
  const W = Math.max(260, box.clientWidth), H = Math.max(160, box.clientHeight);
  const xs = candles ? candles.map((c) => c[0]) : pts.map((p) => p[0]);
  const ysHi = candles ? candles.map((c) => c[2]) : pts.map((p) => p[1]);
  const ysLo = candles ? candles.map((c) => c[3]) : pts.map((p) => p[1]);
  const x0 = xs[0], x1 = xs[xs.length - 1];
  let lo = Math.min(...ysLo), hi = Math.max(...ysHi);
  if (hi === lo) { hi += Math.abs(hi) * 0.01 || 1; lo -= Math.abs(lo) * 0.01 || 1; }
  const pad = (hi - lo) * 0.08; lo -= pad; hi += pad;
  const fmt = cm.asset === "stock" ? money : chartMoney;
  const axisFmt = cm.asset === "stock" ? money : (n) => chartMoney(n, false, true);
  const padL = 6, padT = 10, padB = 22;
  const padR = Math.max(58, Math.min(96, 10 + Math.max(axisFmt(hi).length, axisFmt(lo).length) * 6.6));
  const sx = (t) => padL + ((t - x0) / (x1 - x0 || 1)) * (W - padL - padR);
  const sy = (v) => padT + (1 - (v - lo) / (hi - lo)) * (H - padT - padB);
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
  const ch = rangeChange(pts);
  const color = ch && ch.abs < 0 ? "#ff5d6c" : "#22e3a0";
  let plot = "";
  if (candles) {
    const inner = W - padL - padR;
    const slot = inner / Math.max(candles.length, 1);
    const bw = Math.max(1, Math.min(11, slot * 0.62));
    for (const c of candles) {
      const up = c[4] >= c[1];
      const col = up ? "#22e3a0" : "#ff5d6c";
      const x = sx(c[0]);
      const yH = sy(c[2]), yL = sy(c[3]), yO = sy(c[1]), yC = sy(c[4]);
      const top = Math.min(yO, yC), bot = Math.max(yO, yC);
      const bh = Math.max(1, bot - top);
      plot += `<line x1="${x.toFixed(1)}" x2="${x.toFixed(1)}" y1="${yH.toFixed(1)}" y2="${yL.toFixed(1)}" stroke="${col}" stroke-width="1"/>`;
      plot += `<rect x="${(x - bw / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" fill="${col}"/>`;
    }
  } else {
    const line = pts.map((p, i) => `${i ? "L" : "M"}${sx(p[0]).toFixed(1)},${sy(p[1]).toFixed(1)}`).join("");
    const area = `${line}L${sx(x1).toFixed(1)},${H - padB}L${sx(x0).toFixed(1)},${H - padB}Z`;
    cm.grad = (cm.grad || 0) + 1; const gid = "cmg" + cm.grad;
    plot = `<defs><linearGradient id="${gid}" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="${color}" stop-opacity=".32"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient></defs>
    <path d="${area}" fill="url(#${gid})"/><path d="${line}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
  }
  const kind = candles ? "candlesticks" : "price";
  const svg = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${cm.sym} ${kind}, ${CM_RANGES[cm.range]}">
    ${g}${plot}
    <g id="cm-cross" hidden><line id="cm-vx" y1="${padT}" y2="${H - padB}" stroke="#8a9bb5" stroke-width="1" stroke-dasharray="3 3"/><circle id="cm-dot" r="4.5" fill="${color}" stroke="#0e1a2f" stroke-width="2"/></g>
  </svg>`;
  box.insertAdjacentHTML("afterbegin", svg);
  cm.geo = { pts, candles, W, H, padL, padR, padT, padB, sx, sy, fmt, x0, x1 };
}

function cmNearest(rows, t) {
  let lo = 0, hi = rows.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (rows[mid][0] < t) lo = mid; else hi = mid; }
  return Math.abs(rows[lo][0] - t) <= Math.abs(rows[hi][0] - t) ? lo : hi;
}
function cmHover(clientX) {
  const geo = cm.geo; if (!geo) return;
  const box = $("cm-chart"), svg = box.querySelector("svg"); if (!svg) return;
  const rect = svg.getBoundingClientRect();
  const x = ((clientX - rect.left) / rect.width) * geo.W;
  const t = geo.x0 + ((x - geo.padL) / (geo.W - geo.padL - geo.padR)) * (geo.x1 - geo.x0);
  const tip = $("cm-tip");
  let px, py, price, ts;
  if (geo.candles) {
    const i = cmNearest(geo.candles, t);
    const c = geo.candles[i];
    const up = c[4] >= c[1];
    px = geo.sx(c[0]); py = geo.sy(c[4]);
    price = c[4]; ts = c[0];
    const grid = el("div", "ohlc");
    [["O", c[1]], ["H", c[2]], ["L", c[3]], ["C", c[4]]].forEach(([k, v]) => { grid.append(el("i", null, k), el("span", null, geo.fmt(v))); });
    tip.classList.add("ohlc-tip");
    tip.replaceChildren(el("b", up ? "up" : "down", geo.fmt(c[4])), grid, el("span", null, cmFmtTip.format(new Date(c[0] * 1000)) + " ET"));
  } else {
    const i = cmNearest(geo.pts, t);
    const p = geo.pts[i];
    px = geo.sx(p[0]); py = geo.sy(p[1]);
    price = p[1]; ts = p[0];
    tip.classList.remove("ohlc-tip");
    tip.replaceChildren(el("b", null, geo.fmt(p[1])), el("span", null, cmFmtTip.format(new Date(p[0] * 1000)) + " ET"));
  }
  const cross = svg.querySelector("#cm-cross");
  cross.removeAttribute("hidden");
  const vx = svg.querySelector("#cm-vx"); vx.setAttribute("x1", px); vx.setAttribute("x2", px);
  const dot = svg.querySelector("#cm-dot");
  if (geo.candles) { dot.setAttribute("hidden", ""); } else { dot.removeAttribute("hidden"); dot.setAttribute("cx", px); dot.setAttribute("cy", py); }
  tip.hidden = false;
  const scale = rect.width / geo.W;
  const tw = tip.offsetWidth;
  const left = Math.min(Math.max(px * scale - tw / 2, 0), rect.width - tw);
  tip.style.left = left + "px";
  tip.dataset.price = String(price); tip.dataset.t = String(ts);
}
function cmHoverEnd() {
  const svg = $("cm-chart").querySelector("svg");
  if (svg) svg.querySelector("#cm-cross")?.setAttribute("hidden", "");
  $("cm-tip").hidden = true;
}

async function cmLoad() {
  const mine = ++cm.seq, sym = cm.sym, asset = cm.asset, range = cm.range;
  document.querySelectorAll("#cm-ranges button").forEach((b) => { const on = b.dataset.r === range; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); });
  const hit = cmSeriesCache.get(`${asset}:${sym}:${range}`);
  const stale = hit && hit.data && Array.isArray(hit.data.points) && hit.data.points.length >= 2;
  if (stale) {
    cm.data = hit.data;
    cmSetMsg("");
    cmRenderHead(); cmDraw(); cmSyncStyle(); cmSetSrc(hit.data);
  } else {
    cm.data = null; cmDraw(); cmRenderHead(); cmSyncStyle(); $("cm-src").textContent = "";
    cmSetMsg("Loading chart…");
  }
  try {
    const data = await cmLoadSeries(sym, asset, range, cm.product);
    if (mine !== cm.seq || !cm.open) return;
    cm.data = data;
    cmSetMsg("");
    cmRenderHead(); cmDraw(); cmSyncStyle(); cmSetSrc(data);
  } catch (e) {
    if (mine !== cm.seq || !cm.open) return;
    if (!stale) {
      cm.data = null; cmDraw(); cmSyncStyle(); $("cm-src").textContent = "";
      cmSetMsg(e.code === "unsupported" ? `No price history is available for ${sym}.` : "Price history is temporarily unavailable. Try again in a moment.");
    }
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

// Buy / Sell / Swap / Send on every asset. Missing routes are disabled with the reason, never hidden.
function cmRenderActions() {
  const sym = cm.sym; let routes;
  if (cm.wallet) {
    const a = walletAsset(sym);
    routes = a ? walletRoutes(a, a.native ? a.chain : a.tradeChain) : (() => { const n = { ok: false, reason: `${sym} isn't in the hot wallet.` }; return { buy: n, sell: n, swap: n, send: n, receive: n }; })();
  } else {
    const h = lastHoldings.get(sym);
    const swapWhy = cm.asset === "crypto" ? "Swaps run from the hot wallet on a DEX. Open this coin from the Wallet account." : "Swaps are for crypto in the Wallet account.";
    routes = { buy: { ok: true }, sell: h ? { ok: true } : { ok: false, reason: `You don't hold any ${sym} in Robinhood.` },
      swap: { ok: false, reason: swapWhy }, send: { ok: false, reason: "Sending out of Robinhood isn't available here. Use the Wallet account to send." },
      receive: { ok: false, reason: "Receive is for the Wallet account. Robinhood deposits aren't shown as a QR here." } };
  }
  cm.routes = routes;
  setActBtn($("cm-buy"), routes.buy); setActBtn($("cm-sell"), routes.sell); setActBtn($("cm-swap"), routes.swap); setActBtn($("cm-send"), routes.send); setActBtn($("cm-recv"), routes.receive);
  const note = $("cm-act-note"), why = wdNoteFor(cm.wallet ? walletAsset(sym) : null, routes); note.textContent = why; note.hidden = !why;   // $MISSION: same note as its detail window
}

function openChart(sym, asset, opts = {}) {
  sym = String(sym || "").toUpperCase();
  if (!sym) return;
  const rec = recFor(sym);
  const h = lastHoldings.get(sym);
  asset = asset === "stock" ? "stock" : "crypto";
  Object.assign(cm, { open: true, sym, asset, name: opts.name || (rec && rec.name) || (COINS.find((c) => c.sym === sym) || {}).name || "", product: (rec && rec.coinbaseProduct) || (sym === "CBBTC" ? "BTC" : sym), range: cm.range || "7d" });
  if (!CM_RANGES[cm.range]) cm.range = "7d";
  $("cm-ico").textContent = sym === "CBBTC" ? "CB" : sym.slice(0, 2);   // cbBTC, not "CB" from CBBTC
  $("cm-title").textContent = cm.name ? (/\(\$?[A-Za-z0-9]+\)$/.test(cm.name) ? cm.name : `${cm.name} (${symLabel(sym)})`) : symLabel(sym);
  $("cm-sub").textContent = asset === "crypto" ? "Crypto · USD" : "Stock · USD";
  $("cm-buy").dataset.sym = sym; $("cm-buy").dataset.asset = asset;
  $("cm-sell").dataset.sym = sym; $("cm-sell").dataset.asset = asset;
  cm.wallet = !!opts.wallet;
  $("cm-buy").dataset.wallet = cm.wallet ? "1" : ""; $("cm-sell").dataset.wallet = cm.wallet ? "1" : "";
  syncStarButton($("cm-star"), walletAsset(sym) ? sym : null);
  cmRenderPosition();
  cmRenderContracts();
  if (asset === "stock") { fillExt($("cm-ext"), sym, false); if (!extInfo(sym)) loadExt(); } else $("cm-ext").hidden = true;
  cmRenderActions();
  $("cm").hidden = false;
  document.body.classList.add("cm-lock");
  cm.opener = document.activeElement;
  $("cm-close").focus({ preventScroll: true });
  cmSyncStyle();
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
  const cmStar = $("cm-star");
  if (cmStar) cmStar.addEventListener("click", (e) => { e.stopPropagation(); if (cmStar.dataset.sym) toggleWalletStar(cmStar.dataset.sym); });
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
  $("cm-style").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-style]");
    if (!b || b.disabled || b.dataset.style === cm.style) return;
    cm.style = b.dataset.style;
    cmWriteStyle(cm.style);
    cmSyncStyle();
    cmDraw();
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
      if (b.disabled) return;
      closeChart();
      if (b.dataset.wallet === "1") {   // hot-wallet coin: native coins trade as a swap, tokens open the wallet sheet
        const a = walletAsset(b.dataset.sym);
        if (a && isBtcAsset(a)) {   // Bitcoin: Buy opens the Buy BTC (THORChain) sheet; the other sides have no route
          if (side === "buy" && cm.routes && cm.routes.buy && cm.routes.buy.ok) openThorBuy();
          return;
        }
        if (a && a.symbol === "MISSION") { if (side === "buy" && cm.routes && cm.routes.buy && cm.routes.buy.ok) openMissionBuy(); return; }   // $MISSION: Buy opens the STON.fi sheet
        return a && a.native ? openSwap(a.symbol, side) : openWalletDetail(b.dataset.sym);
      }
      prefillTicket(side, b.dataset.sym, b.dataset.asset);   // only fills the ticket; nothing is sent
    });
  }
  $("cm-swap").addEventListener("click", () => { if ($("cm-swap").disabled) return; const sym = cm.sym; closeChart(); openSwap(sym, "sell"); });
  $("cm-send").addEventListener("click", () => {
    if ($("cm-send").disabled) return;
    const sym = cm.sym, a = walletAsset(sym); closeChart();
    if (a) openSend(sym, a.native ? a.chain : a.tradeChain);
  });
}
$("gas-dd-menu") && $("gas-dd-menu").addEventListener("toggle", (e) => { if (e.newState === "open") placeGasMenu(); });
$("gas-dd-menu") && $("gas-dd-menu").addEventListener("click", (e) => {
  const o = e.target.closest(".gas-dd-opt"); if (!o) return;
  gasAvailPick = o.dataset.id; try { localStorage.setItem(GAS_AVAIL_KEY, gasAvailPick); } catch { /* private mode */ }
  try { $("gas-dd-menu").hidePopover(); } catch { /* closed */ }
  renderGasAvail();
});
