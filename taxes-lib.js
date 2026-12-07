// Wallet tax report helpers. Pure functions; no network, no DOM.
// Only the on-chain Wallet and reviewed CoinTracker imports. Robinhood MCP fills are never included.
// Proceeds, income, and cost basis use recorded figures only; missing values stay "unknown".

export const TZ = "America/New_York";
export const RH_NOTE = "Sales in your Robinhood MCP account (••6892) are reported by Robinhood on your Robinhood tax forms, so they aren't included here.";
export const FORM_DISCLAIMER = "Not an IRS form. Robinhood MCP (••6892) sales are on your Robinhood 1099.";
export const NOT_TAX_ADVICE = "Not tax advice.";
export const METHODS = [
  { id: "fifo", label: "FIFO", long: "FIFO (first in, first out)" },
  { id: "hifo", label: "HIFO", long: "HIFO (highest in, first out)" },
  { id: "lifo", label: "LIFO", long: "LIFO (last in, first out)" },
];
export const DEFAULT_METHOD = "fifo";

const FINITE = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
export function roundUsd(n) {
  if (n == null || n === "") return null;
  const x = Number(n);
  if (!Number.isFinite(x)) return null;
  return Math.round(x * 100) / 100;
}
export function canonMethod(m) {
  const s = String(m || "").toLowerCase();
  return s === "hifo" || s === "lifo" || s === "fifo" ? s : DEFAULT_METHOD;
}
export function methodLabel(m) {
  const id = canonMethod(m);
  return (METHODS.find((x) => x.id === id) || METHODS[0]).long;
}

const ET_PARTS = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ, year: "numeric", month: "short", day: "numeric",
  hour: "numeric", minute: "2-digit", hour12: true,
});
const ET_YMD = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit",
  minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

function etParts(date) {
  const map = {};
  for (const p of ET_YMD.formatToParts(date)) if (p.type !== "literal") map[p.type] = Number(p.value);
  return map;
}
export function etYear(iso, now) {
  const d = iso ? new Date(iso) : (now || new Date());
  if (Number.isNaN(d.getTime())) return null;
  return etParts(d).year;
}
export function etDateLabel(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "unknown";
  return ET_PARTS.format(d) + " ET";
}

// Convert a wall-clock time in America/New_York to a UTC millisecond instant.
export function etWallToUtcMs(year, month, day, hour = 0, minute = 0, second = 0, ms = 0) {
  let utc = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  for (let i = 0; i < 4; i++) {
    const p = etParts(new Date(utc));
    const got = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const want = Date.UTC(year, month - 1, day, hour, minute, second);
    const diff = want - got;
    if (diff === 0) return utc;
    utc += diff;
  }
  return utc;
}

export function formsYear(now) {
  const d = now instanceof Date ? now : (now ? new Date(now) : new Date());
  return etYear(null, d) - 1;
}

export function periodOptions(now) {
  const y = etYear(null, now instanceof Date ? now : (now ? new Date(now) : new Date()));
  return [
    { id: "ytd", label: "YTD", year: y },
    { id: String(y - 1), label: String(y - 1), year: y - 1 },
    { id: String(y - 2), label: String(y - 2), year: y - 2 },
  ];
}

export function periodBounds(period, now) {
  const d = now instanceof Date ? now : (now ? new Date(now) : new Date());
  const current = etYear(null, d);
  const id = period == null || period === "ytd" ? "ytd" : String(period);
  if (id === "ytd") {
    return { id: "ytd", label: "YTD", year: current, startMs: etWallToUtcMs(current, 1, 1), endMs: d.getTime() + 1 };
  }
  const year = Number(id);
  if (!Number.isFinite(year) || year < 2000 || year > 2100) {
    return periodBounds("ytd", d);
  }
  return { id: String(year), label: String(year), year, startMs: etWallToUtcMs(year, 1, 1), endMs: etWallToUtcMs(year + 1, 1, 1) };
}

function inPeriod(at, bounds) {
  const t = Date.parse(at || "");
  if (!Number.isFinite(t)) return false;
  return t >= bounds.startMs && t < bounds.endMs;
}

export function moneyText(n) {
  const x = roundUsd(n);
  if (x == null) return "unknown";
  const sign = x < 0 ? "-" : "";
  return sign + "$" + Math.abs(x).toFixed(2);
}

function qtyText(n, sym) {
  const x = FINITE(n);
  if (x == null) return "unknown" + (sym ? " " + sym : "");
  let s;
  if (Math.abs(x) >= 1000) s = x.toLocaleString("en-US", { maximumFractionDigits: 8 });
  else s = String(x);
  return s + (sym ? " " + sym : "");
}

function statusOf(o) { return String(o && o.status || "").toLowerCase(); }
const DONE = /^(confirmed|filled|partially_filled|executed|complete|completed)$/;
function isDone(o) { return DONE.test(statusOf(o)); }

function isRobinhood(o) {
  if (!o) return false;
  const venue = String(o.venue || "").toLowerCase();
  const source = String(o.source || "").toLowerCase();
  if (venue === "robinhood" || venue === "robinhood_mcp") return true;
  if (source === "snapshot" || source === "dap_order") return true;
  if (o.robinhoodOrderId) return true;
  return false;
}

function symbolOf(o) { return String(o && o.symbol || "").trim().toUpperCase(); }
function atOf(o) { return o && (o.executedAt || o.at || o.updatedAt || o.createdAt) || null; }

function saleQty(o) {
  const quote = (o && o.plan && o.plan.quote) || (o && o.quote) || {};
  if (o && o.side === "sell") return FINITE(quote.amountIn != null ? quote.amountIn : (o.filledQty != null ? o.filledQty : o.amount));
  if (o && o.side === "send") return FINITE(o.amount != null ? o.amount : o.filledQty);
  if (o && o.qty != null) return FINITE(o.qty);
  return FINITE(quote.amountIn);
}
function buyQty(o) {
  if (!o) return null;
  if (o.filledQty != null) return FINITE(o.filledQty);
  const quote = (o.plan && o.plan.quote) || o.quote || {};
  return FINITE(o.qty != null ? o.qty : quote.expectedOut);
}
function recordedUsd(o) {
  if (!o) return null;
  if (o.usdEstimate != null) return roundUsd(o.usdEstimate);
  if (o.proceedsUsd != null) return roundUsd(o.proceedsUsd);
  if (o.value != null && (o.source === "wallet_order" || o.venue === "hot_wallet" || o.source === "wallet")) return roundUsd(o.value);
  return null;
}

const FIAT = new Set(["USD", "EUR", "GBP", "CAD", "AUD", "NZD", "JPY", "CHF", "SEK", "NOK", "DKK", "SGD", "HKD", "INR", "KRW", "CNY", "MXN", "BRL", "ZAR"]);
const isFiat = (s) => FIAT.has(String(s || "").trim().toUpperCase());

const INCOME_REWARD = new Set(["staking", "interest", "mining", "other_income", "rebate", "royalty", "collect_rewards", "payment", "gambling_income"]);
const TRANSFER_TAGS = new Set(["bridge", "wrap", "stake", "unstake", "add_liquidity", "remove_liquidity", "lending_deposit", "lending_withdrawal", "borrow", "loan_repayment"]);
const MARGIN_TAGS = new Set(["margin", "margin fee", "margin gain", "margin loss", "margin rebate"]);

export function normalizeTag(tag) {
  return String(tag || "").trim().toLowerCase().replace(/\s+/g, " ");
}

// ---- CoinTracker CSV (Date, Received Quantity, Received Currency, Sent Quantity, Sent Currency, Fee Amount, Fee Currency, Tag)

function parseCsvLine(line) {
  const out = [];
  let cur = "", inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQ) {
      if (c === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; }
        else inQ = false;
      } else cur += c;
    } else if (c === '"') inQ = true;
    else if (c === ",") { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

export function parseCoinTrackerDate(raw) {
  const s = String(raw || "").trim();
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!m) return null;
  const month = Number(m[1]), day = Number(m[2]), year = Number(m[3]);
  const hour = Number(m[4] || 0), min = Number(m[5] || 0), sec = Number(m[6] || 0);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const ms = Date.UTC(year, month - 1, day, hour, min, sec);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

const CT_HEADERS = ["date", "received quantity", "received currency", "sent quantity", "sent currency", "fee amount", "fee currency", "tag"];

export function parseCoinTrackerCsv(text) {
  const raw = String(text || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = raw.split("\n").filter((l, i, a) => l.trim() || i < a.length - 1);
  const errors = [];
  const rows = [];
  if (!lines.length) return { rows, errors: ["The file is empty."] };
  const header = parseCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
  const ok = CT_HEADERS.every((h, i) => header[i] === h) && header.length >= 8;
  if (!ok) {
    return { rows, errors: ["This file isn't a CoinTracker CSV. The header row must be: Date, Received Quantity, Received Currency, Sent Quantity, Sent Currency, Fee Amount, Fee Currency, Tag."] };
  }
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const cols = parseCsvLine(lines[i]);
    const date = parseCoinTrackerDate(cols[0]);
    if (!date) { errors.push("Row " + (i + 1) + ": invalid date (use MM/DD/YYYY, optional HH:MM:SS UTC)."); continue; }
    const recvQty = cols[1] && String(cols[1]).trim() !== "" ? FINITE(String(cols[1]).replace(/,/g, "")) : null;
    const recvCur = String(cols[2] || "").trim().toUpperCase() || null;
    const sentQty = cols[3] && String(cols[3]).trim() !== "" ? FINITE(String(cols[3]).replace(/,/g, "")) : null;
    const sentCur = String(cols[4] || "").trim().toUpperCase() || null;
    const feeQty = cols[5] && String(cols[5]).trim() !== "" ? FINITE(String(cols[5]).replace(/,/g, "")) : null;
    const feeCur = String(cols[6] || "").trim().toUpperCase() || null;
    const tag = normalizeTag(cols[7]);
    if (recvQty == null && sentQty == null) { errors.push("Row " + (i + 1) + ": needs a received or sent quantity."); continue; }
    if ((recvQty != null && !recvCur) || (sentQty != null && !sentCur)) { errors.push("Row " + (i + 1) + ": currency missing for a quantity."); continue; }
    if ((recvQty != null && recvQty < 0) || (sentQty != null && sentQty < 0)) { errors.push("Row " + (i + 1) + ": quantities can't be negative."); continue; }
    rows.push({
      id: "ct:" + i + ":" + date,
      at: date,
      source: "imported",
      recvQty, recvCur, sentQty, sentCur, feeQty, feeCur, tag,
    });
  }
  return { rows, errors };
}

function classifyCoinTracker(ct) {
  const tag = normalizeTag(ct.tag);
  const sentCrypto = ct.sentQty != null && ct.sentCur && !isFiat(ct.sentCur);
  const recvCrypto = ct.recvQty != null && ct.recvCur && !isFiat(ct.recvCur);
  const sentFiat = ct.sentQty != null && isFiat(ct.sentCur);
  const recvFiat = ct.recvQty != null && isFiat(ct.recvCur);
  const ev = { id: ct.id, at: ct.at, source: "imported", tag, feeQty: ct.feeQty, feeCur: ct.feeCur };

  if (MARGIN_TAGS.has(tag)) return { ...ev, kind: "derivatives", asset: ct.sentCur || ct.recvCur, amount: ct.sentQty || ct.recvQty, proceedsUsd: null };
  if (TRANSFER_TAGS.has(tag)) {
    return { ...ev, kind: "transfer", asset: ct.sentCur || ct.recvCur, amount: ct.sentQty || ct.recvQty, proceedsUsd: null };
  }
  if (tag === "airdrop" && recvCrypto) {
    return { ...ev, kind: "airdrop", asset: ct.recvCur, amount: ct.recvQty, proceedsUsd: recvFiat ? roundUsd(ct.recvQty) : null, incomeUsd: recvFiat ? null : (isFiat(ct.recvCur) ? roundUsd(ct.recvQty) : null) };
  }
  if (tag === "fork" && recvCrypto) {
    return { ...ev, kind: "fork", asset: ct.recvCur, amount: ct.recvQty, proceedsUsd: null, incomeUsd: null };
  }
  if (INCOME_REWARD.has(tag) && recvCrypto && !sentCrypto) {
    const incomeUsd = recvFiat ? roundUsd(ct.recvQty) : (ct.recvCur === "USD" ? roundUsd(ct.recvQty) : null);
    return { ...ev, kind: "reward", asset: ct.recvCur, amount: ct.recvQty, proceedsUsd: null, incomeUsd };
  }
  if (tag === "airdrop" || tag === "fork") {
    return { ...ev, kind: tag, asset: ct.recvCur || ct.sentCur, amount: ct.recvQty || ct.sentQty, proceedsUsd: null, incomeUsd: null };
  }

  if (sentCrypto && recvFiat) {
    return { ...ev, kind: "sold", asset: ct.sentCur, amount: ct.sentQty, proceedsUsd: ct.sentCur && ct.recvCur === "USD" ? roundUsd(ct.recvQty) : (isFiat(ct.recvCur) && ct.recvCur === "USD" ? roundUsd(ct.recvQty) : (ct.recvCur === "USD" ? roundUsd(ct.recvQty) : null)), receivedAsset: ct.recvCur, receivedQty: ct.recvQty };
  }
  if (sentFiat && recvCrypto) {
    const cost = ct.sentCur === "USD" ? roundUsd(ct.sentQty) : null;
    return { ...ev, kind: "buy", asset: ct.recvCur, amount: ct.recvQty, proceedsUsd: null, costUsd: cost, receivedAsset: ct.recvCur, receivedQty: ct.recvQty };
  }
  if (sentCrypto && recvCrypto) {
    return { ...ev, kind: "converted", asset: ct.sentCur, amount: ct.sentQty, proceedsUsd: null, receivedAsset: ct.recvCur, receivedQty: ct.recvQty };
  }
  if (sentCrypto && !recvCrypto && (tag === "gift" || tag === "donation" || tag === "lost" || tag === "stolen")) {
    return { ...ev, kind: "other", asset: ct.sentCur, amount: ct.sentQty, proceedsUsd: null };
  }
  if (sentCrypto && !recvCrypto) {
    return { ...ev, kind: "spent", asset: ct.sentCur, amount: ct.sentQty, proceedsUsd: null };
  }
  if (recvCrypto && !sentCrypto) {
    return { ...ev, kind: "deposit", asset: ct.recvCur, amount: ct.recvQty, proceedsUsd: null, incomeUsd: null };
  }
  if (recvFiat && !sentCrypto) {
    return { ...ev, kind: "other", asset: ct.recvCur, amount: ct.recvQty, proceedsUsd: ct.recvCur === "USD" ? roundUsd(ct.recvQty) : null };
  }
  return { ...ev, kind: "other", asset: ct.sentCur || ct.recvCur, amount: ct.sentQty || ct.recvQty, proceedsUsd: null };
}

// Fix income USD: CoinTracker often has no USD. If received currency is USD we know it; otherwise unknown.
function fixIncome(ev) {
  if ((ev.kind === "airdrop" || ev.kind === "fork" || ev.kind === "reward") && ev.incomeUsd == null) {
    // No recorded USD in the CSV unless the received currency itself is USD (shouldn't happen for crypto income).
    ev.incomeUsd = null;
  }
  if (ev.kind === "sold" && ev.proceedsUsd == null && ev.receivedAsset === "USD" && ev.receivedQty != null) {
    ev.proceedsUsd = roundUsd(ev.receivedQty);
  }
  if (ev.kind === "buy" && ev.costUsd == null && ev.receivedAsset && ev.asset) {
    /* cost already set from sent USD */
  }
  return ev;
}

export function eventsFromCoinTracker(parsedRows) {
  return (parsedRows || []).map((r) => fixIncome(classifyCoinTracker(r)));
}

export function eventsFromWalletOrders(orders) {
  const out = [];
  for (const o of (orders || [])) {
    if (!o || isRobinhood(o) || !isDone(o)) continue;
    const at = atOf(o);
    if (!at) continue;
    const base = { id: o.id ? "wo:" + o.id : "wo:" + at, at, source: "wallet", chain: o.chain || null, orderId: o.id || null };
    if (o.purpose === "transfer_to_robinhood") {
      out.push({ ...base, kind: "transfer", asset: symbolOf(o), amount: saleQty(o), proceedsUsd: null });
      continue;
    }
    if (o.side === "buy") {
      out.push({ ...base, kind: "buy", asset: symbolOf(o), amount: buyQty(o), proceedsUsd: null, costUsd: recordedUsd(o) });
      continue;
    }
    if (o.side === "sell") {
      out.push({ ...base, kind: "converted", asset: symbolOf(o), amount: saleQty(o), proceedsUsd: recordedUsd(o) });
      continue;
    }
    if (o.side === "send") {
      out.push({ ...base, kind: "spent", asset: symbolOf(o), amount: saleQty(o), proceedsUsd: recordedUsd(o) });
      continue;
    }
  }
  return out;
}

function qtyClose(a, b) {
  if (a == null || b == null) return false;
  const x = Number(a), y = Number(b);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  const d = Math.abs(x - y);
  return d <= 1e-8 || d / Math.max(Math.abs(x), Math.abs(y), 1) < 1e-4;
}

export function mergeEvents(walletEvents, importedEvents) {
  const wallet = (walletEvents || []).slice();
  const imported = [];
  for (const ev of (importedEvents || [])) {
    const dup = wallet.some((w) => w.asset === ev.asset && qtyClose(w.amount, ev.amount) && Math.abs(Date.parse(w.at) - Date.parse(ev.at)) <= 36 * 3600 * 1000 && (
      (w.kind === ev.kind) || (w.kind === "converted" && ev.kind === "converted") || (w.kind === "spent" && ev.kind === "spent") || (w.kind === "buy" && ev.kind === "buy")
    ));
    imported.push({ ...ev, duplicate: !!dup });
  }
  return [...wallet, ...imported].sort((a, b) => String(a.at || "") < String(b.at || "") ? -1 : 1);
}

function unitCost(lot) {
  if (lot.unknown || lot.costUsd == null || !lot.qty) return null;
  return lot.costUsd / lot.qty;
}

function sortLots(lots, method) {
  const m = canonMethod(method);
  const idx = lots.map((lot, i) => ({ lot, i }));
  idx.sort((a, b) => {
    if (m === "lifo") return String(b.lot.at) < String(a.lot.at) ? -1 : String(b.lot.at) > String(a.lot.at) ? 1 : b.i - a.i;
    if (m === "hifo") {
      const ua = unitCost(a.lot), ub = unitCost(b.lot);
      if (ua == null && ub == null) return a.i - b.i;
      if (ua == null) return 1;
      if (ub == null) return -1;
      if (ub !== ua) return ub - ua;
      return a.i - b.i;
    }
    // fifo
    const c = String(a.lot.at) < String(b.lot.at) ? -1 : String(a.lot.at) > String(b.lot.at) ? 1 : 0;
    return c || (a.i - b.i);
  });
  return idx.map((x) => x.lot);
}

function consumeLots(ledger, asset, qty, method) {
  if (qty == null || qty <= 0) return { costUsd: null, unknown: true };
  if (!ledger[asset] || !ledger[asset].length) return { costUsd: null, unknown: true };
  const ordered = sortLots(ledger[asset], method);
  let left = qty;
  let cost = 0;
  let unknown = false;
  for (const lot of ordered) {
    if (left <= 0) break;
    if (lot.qty <= 0) continue;
    const take = Math.min(lot.qty, left);
    const frac = take / lot.qty;
    if (lot.unknown || lot.costUsd == null) unknown = true;
    else cost += lot.costUsd * frac;
    lot.qty -= take;
    if (lot.costUsd != null && !lot.unknown) lot.costUsd = Math.round((lot.costUsd * (1 - frac)) * 1e8) / 1e8;
    left -= take;
  }
  ledger[asset] = ledger[asset].filter((l) => l.qty > 1e-12);
  if (left > 1e-12) unknown = true;
  if (unknown) return { costUsd: null, unknown: true };
  return { costUsd: roundUsd(cost), unknown: false };
}

function addLot(ledger, asset, qty, costUsd, at, unknown) {
  if (!asset || qty == null || qty <= 0) return;
  if (!ledger[asset]) ledger[asset] = [];
  ledger[asset].push({ qty, costUsd: unknown || costUsd == null ? null : costUsd, unknown: !!(unknown || costUsd == null), at: at || "" });
}

const DISPOSAL = new Set(["converted", "sold", "spent", "other"]);
const INCOME = new Set(["airdrop", "reward", "fork"]);

function typeLabel(kind) {
  return ({
    converted: "Converted crypto",
    sold: "Sold crypto",
    spent: "Spent crypto",
    other: "Other",
    airdrop: "Airdrop",
    reward: "Reward",
    fork: "Fork",
    buy: "Buy",
    deposit: "Deposit",
    transfer: "Transfer",
    derivatives: "Derivatives",
  })[kind] || kind;
}

function bucket(complete, usd, count) {
  if (count === 0) return { usd: 0, text: moneyText(0), complete: true, count: 0 };
  if (!complete) return { usd: null, text: "unknown", complete: false, count };
  return { usd: roundUsd(usd), text: moneyText(usd), complete: true, count };
}

export function buildTaxReport({ orders = [], imports = [], method = DEFAULT_METHOD, period = "ytd", now } = {}) {
  const when = now instanceof Date ? now : (now ? new Date(now) : new Date());
  const meth = canonMethod(method);
  const bounds = periodBounds(period, when);
  const walletEvents = eventsFromWalletOrders(orders);
  const importedEvents = eventsFromCoinTracker(imports);
  const all = mergeEvents(walletEvents, importedEvents);
  const ledger = {};
  const reviewed = [];

  for (const ev of all) {
    if (ev.duplicate) {
      if (inPeriod(ev.at, bounds)) {
        reviewed.push(decorate(ev, { costBasisUsd: null, gainUsd: null, skipped: true }));
      }
      continue;
    }
    let costBasisUsd = null;
    let gainUsd = null;
    let incomeUsd = ev.incomeUsd != null ? ev.incomeUsd : null;

    if (ev.kind === "buy") {
      addLot(ledger, ev.asset, ev.amount, ev.costUsd, ev.at, ev.costUsd == null);
    } else if (ev.kind === "deposit") {
      addLot(ledger, ev.asset, ev.amount, null, ev.at, true);
    } else if (INCOME.has(ev.kind)) {
      // Income lots take a basis of the recorded FMV when we have it; otherwise unknown.
      addLot(ledger, ev.asset, ev.amount, incomeUsd, ev.at, incomeUsd == null);
    } else if (DISPOSAL.has(ev.kind)) {
      const used = consumeLots(ledger, ev.asset, ev.amount, meth);
      costBasisUsd = used.unknown ? null : used.costUsd;
      const proceeds = ev.proceedsUsd;
      gainUsd = (proceeds != null && costBasisUsd != null) ? roundUsd(proceeds - costBasisUsd) : null;
    } else if (ev.kind === "transfer" || ev.kind === "derivatives") {
      // Non-taxable movement, or unsupported: do not invent a gain.
    }

    if (inPeriod(ev.at, bounds)) {
      reviewed.push(decorate(ev, { costBasisUsd, gainUsd, incomeUsd }));
    }
  }

  reviewed.sort((a, b) => String(b.at || "") < String(a.at || "") ? -1 : 1);

  function agg(kinds, field) {
    const rows = reviewed.filter((r) => kinds.includes(r.kind) && !r.skipped && r.kind !== "derivatives");
    let complete = true, usd = 0;
    for (const r of rows) {
      if (r[field] == null) complete = false;
      else usd += r[field];
    }
    return bucket(complete, usd, rows.length);
  }

  const converted = agg(["converted"], "gainUsd");
  const sold = agg(["sold"], "gainUsd");
  const spent = agg(["spent"], "gainUsd");
  const other = agg(["other"], "gainUsd");
  const gainParts = [converted, sold, spent, other];
  const gainCount = gainParts.reduce((s, p) => s + p.count, 0);
  const gainComplete = gainParts.every((p) => p.complete);
  const gainUsd = gainComplete ? roundUsd(gainParts.reduce((s, p) => s + (p.usd || 0), 0)) : null;

  const airdrops = agg(["airdrop"], "incomeUsd");
  const rewards = agg(["reward"], "incomeUsd");
  const forks = agg(["fork"], "incomeUsd");
  const incParts = [airdrops, rewards, forks];
  const incCount = incParts.reduce((s, p) => s + p.count, 0);
  const incComplete = incParts.every((p) => p.complete);
  const incUsd = incComplete ? roundUsd(incParts.reduce((s, p) => s + (p.usd || 0), 0)) : null;

  return {
    period: bounds.id,
    periodLabel: bounds.label,
    year: bounds.year,
    method: meth,
    methodLabel: methodLabel(meth),
    rows: reviewed,
    gain: {
      totalUsd: gainCount === 0 ? 0 : gainUsd,
      totalText: gainCount === 0 ? moneyText(0) : (gainComplete ? moneyText(gainUsd) : "unknown"),
      complete: gainCount === 0 || gainComplete,
      count: gainCount,
      converted, sold, spent,
      derivatives: { supported: false, text: "Not supported", count: reviewed.filter((r) => r.kind === "derivatives").length },
      other,
    },
    income: {
      totalUsd: incCount === 0 ? 0 : incUsd,
      totalText: incCount === 0 ? moneyText(0) : (incComplete ? moneyText(incUsd) : "unknown"),
      complete: incCount === 0 || incComplete,
      count: incCount,
      airdrops, rewards, forks,
    },
    empty: reviewed.filter((r) => !r.skipped || r.source === "imported").length === 0,
    asOf: when.toISOString(),
    note: RH_NOTE,
    formDisclaimer: FORM_DISCLAIMER,
    notTaxAdvice: NOT_TAX_ADVICE,
  };
}


function displayProceeds(ev, incomeUsd) {
  if (ev.kind === "airdrop" || ev.kind === "reward" || ev.kind === "fork") return moneyText(incomeUsd);
  if (ev.kind === "buy" || ev.kind === "deposit" || ev.kind === "transfer") return "—";
  return moneyText(ev.proceedsUsd);
}
function displayCost(ev, costBasisUsd) {
  if (ev.kind === "buy") return moneyText(ev.costUsd);
  if (ev.kind === "deposit" || ev.kind === "transfer" || ev.kind === "airdrop" || ev.kind === "reward" || ev.kind === "fork" || ev.kind === "derivatives") return "—";
  return moneyText(costBasisUsd);
}
function displayGain(ev, gainUsd, incomeUsd) {
  if (ev.kind === "airdrop" || ev.kind === "reward" || ev.kind === "fork") return moneyText(incomeUsd);
  if (ev.kind === "buy" || ev.kind === "deposit" || ev.kind === "transfer" || ev.kind === "derivatives") return "—";
  return moneyText(gainUsd);
}

function decorate(ev, extra) {
  const costBasisUsd = extra.costBasisUsd;
  const gainUsd = extra.gainUsd;
  const incomeUsd = extra.incomeUsd != null ? extra.incomeUsd : ev.incomeUsd;
  return {
    ...ev,
    ...extra,
    incomeUsd,
    typeLabel: typeLabel(ev.kind),
    dateEt: ev.at ? etDateLabel(ev.at) : "unknown",
    amountText: qtyText(ev.amount, ev.asset),
    proceedsText: displayProceeds(ev, incomeUsd),
    costBasisText: displayCost(ev, costBasisUsd),
    gainText: displayGain(ev, gainUsd, incomeUsd),
  };
}

export function csvFromReport(report) {
  const esc = (v) => {
    const s = v == null ? "" : String(v);
    if (/[",\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  };
  const lines = [
    "# DigitalAssetPro Wallet tax summary — " + (report && report.periodLabel || "") + " — " + (report && report.methodLabel || ""),
    "# " + FORM_DISCLAIMER,
    "# " + NOT_TAX_ADVICE,
    "Date (ET),Type,Asset,Amount,Proceeds or income USD,Cost basis USD,Realized gain or loss,Source",
  ];
  for (const r of (report && report.rows) || []) {
    if (r.skipped) continue;
    const proceeds = (r.kind === "airdrop" || r.kind === "reward" || r.kind === "fork") ? r.incomeUsd : r.proceedsUsd;
    lines.push([
      esc(r.dateEt),
      esc(r.typeLabel),
      esc(r.asset || ""),
      esc(r.amount == null ? "unknown" : r.amount),
      esc(proceeds == null ? "unknown" : Number(proceeds).toFixed(2)),
      esc(r.costBasisUsd == null && DISPOSAL.has(r.kind) ? "unknown" : (r.costBasisUsd == null ? "" : Number(r.costBasisUsd).toFixed(2))),
      esc((r.kind === "airdrop" || r.kind === "reward" || r.kind === "fork")
        ? (r.incomeUsd == null ? "unknown" : Number(r.incomeUsd).toFixed(2))
        : (DISPOSAL.has(r.kind) ? (r.gainUsd == null ? "unknown" : Number(r.gainUsd).toFixed(2)) : "")),
      esc(r.source === "imported" ? "Imported from CoinTracker" : "Wallet"),
    ].join(","));
  }
  return lines.join("\n") + "\n";
}

export function printSummaryHtml(report) {
  const r = report || buildTaxReport({});
  const row = (label, val) => "<tr><td>" + label + "</td><td>" + val + "</td></tr>";
  const g = r.gain || {}, inc = r.income || {};
  const trs = (r.rows || []).filter((x) => !x.skipped).map((x) =>
    "<tr><td>" + x.dateEt + "</td><td>" + x.typeLabel + "</td><td>" + x.amountText + "</td><td>" + x.proceedsText + "</td><td>" + x.costBasisText + "</td><td>" + x.gainText + "</td><td>" + (x.source === "imported" ? "Imported" : "Wallet") + "</td></tr>"
  ).join("");
  return "<!DOCTYPE html><html><head><meta charset='utf-8'><title>Wallet tax summary " + r.periodLabel + "</title>"
    + "<style>body{font:14px/1.45 system-ui,sans-serif;color:#111;margin:24px;max-width:900px}h1{font-size:20px}h2{font-size:16px;margin-top:28px}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #ddd;padding:6px 8px;text-align:left}td:nth-child(n+3),th:nth-child(n+3){text-align:right}.note{color:#444;font-size:12px;margin-top:24px}</style></head><body>"
    + "<h1>DigitalAssetPro Wallet tax summary — " + r.periodLabel + "</h1>"
    + "<p>" + FORM_DISCLAIMER + "</p>"
    + "<p>Cost basis method: " + r.methodLabel + "</p>"
    + "<h2>Estimated realized gain</h2><table>"
    + row("Converted crypto", (g.converted && g.converted.text) || moneyText(0))
    + row("Sold crypto", (g.sold && g.sold.text) || moneyText(0))
    + row("Spent crypto", (g.spent && g.spent.text) || moneyText(0))
    + row("Derivatives", "Not supported")
    + row("Other", (g.other && g.other.text) || moneyText(0))
    + row("Total", g.totalText || moneyText(0))
    + "</table>"
    + "<h2>Estimated misc income</h2><table>"
    + row("Airdrops", (inc.airdrops && inc.airdrops.text) || moneyText(0))
    + row("Rewards", (inc.rewards && inc.rewards.text) || moneyText(0))
    + row("Forks", (inc.forks && inc.forks.text) || moneyText(0))
    + row("Total", inc.totalText || moneyText(0))
    + "</table>"
    + "<h2>Transactions</h2><table><thead><tr><th>Date (ET)</th><th>Type</th><th>Amount</th><th>Proceeds or income</th><th>Cost basis</th><th>Gain or income</th><th>Source</th></tr></thead><tbody>"
    + (trs || "<tr><td colspan='7'>No Wallet sales, swaps-out, or imported activity in this period.</td></tr>")
    + "</tbody></table>"
    + "<p class='note'>" + RH_NOTE + "<br>" + NOT_TAX_ADVICE + "</p>"
    + "</body></html>";
}
