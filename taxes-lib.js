// Wallet tax report helpers. Pure functions; no network, no DOM.
// Only the on-chain Wallet and reviewed CoinTracker imports. Robinhood MCP fills are never included.
// Proceeds, income, and cost basis use recorded figures only; missing values stay "unknown".

export const TZ = "America/New_York";
export const RH_NOTE = "Sales in your Robinhood MCP account (••6892) are reported by Robinhood on your Robinhood tax forms, so they aren't included here.";
export const WATCH_NOTE = "View-only addresses (XRP and Bitcoin held at Coinbase, Robinhood, or another exchange) aren't included. Their taxes are reported by the exchange that holds them, like Coinbase. Your XRP Hot Wallet and XRP Vault are self custody, so they count.";
export const SELF_CUSTODY_NOTE = "Your self-custody Bitcoin wallet counts here. Bitcoin received into it gets a cost basis at the price when it arrived, Bitcoin you buy on DigitalAssetPro uses what the buy paid, and a sale on the DigitalAssetPro website is a taxable sale.";
// Receive-time cost basis (Bradley, 2026-12-09), the same one the dashboard uses (Worker costbasis.js):
//   "Every asset if the wallet received crypto the cost basis starts when it received the crypto."
//   "If you send crypto out of the wallet to a new address that wipes out that cost basis."
export const RECEIVE_COST_NOTE = "Crypto received into your wallet gets a cost basis when it arrives: the amount times the USD price at the receive time. Sending crypto out to another address removes its share of the cost basis (sending everything wipes it out). Requests dust isn't counted. A swap of one crypto for another is a taxable conversion.";
export const SELF_BTC_ADDRESS = "bc1q9w8s8j48h00ftng0n3s6j0h4w4wpzk6vw3fzpd";
export const XRP_HOT_ADDRESS = "rhaehY8C4hGXBHyhF2fSYBD35ktB8o5T44";
export const XRP_VAULT_ADDRESS = "rwFVD477o9imXNCUyZ6dv1mtHNDKbKddPk";
const CHAIN_LABEL = { bsc: "BSC", eth: "Ethereum", base: "Base", solana: "Solana", bitcoin: "Bitcoin", doge: "Dogecoin", ton: "TON", xrpl: "XRP Ledger", "xrpl:hot": "XRP Hot Wallet", "xrpl:vault": "XRP Vault" };
export function chainLabel(c) { return CHAIN_LABEL[c] || (c ? String(c) : ""); }
// Ticker shown in exports (cbBTC is stored as CBBTC).
export function assetTicker(a) { const s = String(a || ""); return s.toUpperCase() === "CBBTC" ? "cbBTC" : s; }
export const VIEW_ONLY_MARK = "Reported by the third party. Not counted in your totals.";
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
  // Current tax year (YTD). The Wallet has no 2025/2024 activity, so forms and exports use this year.
  const d = now instanceof Date ? now : (now ? new Date(now) : new Date());
  return etYear(null, d);
}

export function periodOptions(now) {
  const y = etYear(null, now instanceof Date ? now : (now ? new Date(now) : new Date()));
  return [{ id: "ytd", label: "YTD", year: y }];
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
  if (o && o.side === "sell") {
    if (quote.amountIn != null) return FINITE(quote.amountIn);
    if (o.filledQty != null) return FINITE(o.filledQty);
    // A dollar-sized request with no recorded coin quantity: never treat dollars as coins.
    return o.amountType === "dollars" ? null : FINITE(o.amount);
  }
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


function walletOrderHash(o) {
  if (o && o.txHash) return String(o.txHash);
  const txs = (o && o.txs) || [];
  const pref = txs.find((x) => x && x.hash && (x.kind === "swap" || x.kind === "send"));
  const any = pref || txs.find((x) => x && x.hash);
  return any && any.hash ? String(any.hash) : null;
}

// A buy paid with crypto (a DEX swap, or THORChain BNB/ETH -> BTC) gives up the paid coin: that is a taxable conversion
// ("Converted crypto"). Proceeds = the USD value recorded on the order; its cost basis comes from the paid coin's lots.
// The buy row already carries the TurboTax Convert line, so this one is left out of the TurboTax file (ttSkip).
function pushPaidSide(out, base, asset, qty, chain, usd, gotAsset, gotQty, txHash) {
  if (!asset || isFiat(asset) || qty == null || !(qty > 0)) return;
  out.push({ ...base, id: base.id + ":paid", chain: chain || null, kind: "converted", asset: String(asset).toUpperCase(), amount: qty, proceedsUsd: usd,
    receivedAsset: gotAsset || null, receivedQty: gotQty, txHash: txHash || null, paidSide: true, ttSkip: true });
}

export function eventsFromWalletOrders(orders) {
  const out = [];
  for (const o of (orders || [])) {
    if (!o || isRobinhood(o) || !isDone(o)) continue;
    const at = atOf(o);
    if (!at) continue;
    const base = { id: o.id ? "wo:" + o.id : "wo:" + at, at, source: "wallet", chain: o.chain || null, orderId: o.id || null };
    const quote = (o.plan && o.plan.quote) || o.quote || {};
    const hash = walletOrderHash(o);
    if (o.purpose === "transfer_to_robinhood") {
      out.push({ ...base, kind: "transfer", asset: symbolOf(o), amount: saleQty(o), proceedsUsd: null, txHash: hash });
      continue;
    }
    if (o.kind === "thorchain") {
      // THORChain BNB/ETH -> real BTC buy. The lot is the BTC actually received (filledQty from the confirmed order, never the
      // quote). Cost basis = USD value of the BNB/ETH paid in (usdEstimate, recorded at execution). THORChain's swap and outbound
      // fees are already taken out of the BTC received, so they are inside this basis. BNB/ETH network gas is not recorded on the
      // order, so it is not added (nothing is estimated). The BNB/ETH side is passed along (paidAsset/paidQty) for the TurboTax row.
      if (o.side !== "buy" || symbolOf(o) !== "BTC") continue;
      const outTx = (o.txs || []).find((x) => x && x.kind === "btc_out" && x.hash);
      const depTx = (o.txs || []).find((x) => x && x.kind === "thor_deposit" && x.hash);
      const got = FINITE(o.filledQty);
      out.push({
        ...base, chain: "bitcoin", kind: "buy", asset: "BTC", amount: got != null && got > 0 ? got : null, proceedsUsd: null,
        costUsd: recordedUsd(o), receivedAsset: "BTC", receivedQty: got != null && got > 0 ? got : null,
        paidAsset: quote.nativeSymbol || null, paidQty: FINITE(quote.amountIn), payChain: o.chain || null,
        payTxHash: depTx ? String(depTx.hash) : null, txHash: outTx ? String(outTx.hash) : null, origin: "thorchain",
      });
      pushPaidSide(out, base, quote.nativeSymbol, FINITE(quote.amountIn), o.chain, recordedUsd(o), "BTC", got != null && got > 0 ? got : null, depTx ? String(depTx.hash) : null);
      continue;
    }
    if (o.side === "buy") {
      const paidAsset = quote.amountInSymbol || quote.nativeSymbol || null;
      const paidQty = FINITE(quote.amountIn);
      const paid = paidAsset && !isFiat(paidAsset) && paidQty != null && paidQty > 0;
      out.push({ ...base, kind: "buy", asset: symbolOf(o), amount: buyQty(o), proceedsUsd: null, costUsd: recordedUsd(o), receivedAsset: symbolOf(o), receivedQty: buyQty(o), txHash: hash,
        ...(paid ? { paidAsset, paidQty, payChain: o.chain || null } : {}) });
      if (paid) pushPaidSide(out, base, paidAsset, paidQty, o.chain, recordedUsd(o), symbolOf(o), buyQty(o), hash);
      continue;
    }
    if (o.side === "sell") {
      const recvQty = FINITE(o.filledNative != null ? o.filledNative : quote.expectedOut);
      const recvAsset = quote.outSymbol || quote.nativeSymbol || null;
      // A sale for dollars (a future DigitalAssetPro BTC sale) is "Sold crypto"; a swap into another coin stays "Converted crypto".
      out.push({ ...base, kind: isFiat(recvAsset) ? "sold" : "converted", asset: symbolOf(o), amount: saleQty(o), proceedsUsd: recordedUsd(o), receivedAsset: recvAsset, receivedQty: recvQty, txHash: hash });
      continue;
    }
    if (o.side === "send") {
      out.push({ ...base, kind: "spent", asset: symbolOf(o), amount: saleQty(o), proceedsUsd: recordedUsd(o), txHash: hash });
      continue;
    }
  }
  return out;
}

// Bitcoin wallet activity (public blockchain, view-only address). Confirmed transactions only.
// Money in = a Deposit (cost basis unknown unless you import it; nothing is invented). Money out = Spent crypto, counted at the
// USD price when it confirmed, and it includes the network fee. Moves between the wallet's own addresses ("self") are skipped.
export function eventsFromBtcTxs(txs) {
  const out = [];
  for (const t of (txs || [])) {
    if (!t || !t.confirmed || !t.at || !t.txid) continue;
    const amount = FINITE(t.btc);
    if (amount == null || amount <= 0) continue;
    const usd = t.usd != null ? roundUsd(t.usd) : null;
    const base = { id: "btc:" + t.txid, at: t.at, source: "wallet", chain: "bitcoin", orderId: null, asset: "BTC", amount, txHash: t.txid };
    if (t.direction === "in") out.push({ ...base, kind: "deposit", proceedsUsd: null, marketUsd: usd });
    else if (t.direction === "out") out.push({ ...base, kind: "spent", proceedsUsd: usd });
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

// Lots on the event's network (or wallet, for XRP) when it has any there; otherwise every lot of the asset.
function chainLots(ledger, asset, chain) {
  const all = ledger[asset] || [];
  if (chain) { const own = all.filter((l) => l.chain === chain); if (own.length) return own; }
  return all;
}
// A send out to another address: removes the cost of the amount sent in proportion (average cost) from that network's lots.
// Sending everything leaves nothing (cost basis wiped out); the next receive starts fresh.
function removeProRata(ledger, asset, qty, chain) {
  if (qty == null || qty <= 0 || !ledger[asset] || !ledger[asset].length) return;
  const lots = chainLots(ledger, asset, chain);
  const total = lots.reduce((s, l) => s + l.qty, 0);
  if (!(total > 0)) return;
  const frac = Math.min(1, qty / total);
  for (const l of lots) {
    if (frac >= 1 - 1e-12) { l.qty = 0; l.costUsd = l.costUsd == null ? null : 0; continue; }
    l.qty = l.qty * (1 - frac);
    if (l.costUsd != null && !l.unknown) l.costUsd = Math.round(l.costUsd * (1 - frac) * 1e8) / 1e8;
  }
  ledger[asset] = ledger[asset].filter((l) => l.qty > 1e-12);
}

function consumeProRata(ledger, asset, qty, chain) {
  if (qty == null || qty <= 0 || !ledger[asset] || !ledger[asset].length) return { costUsd: null, unknown: true };
  const lots = chainLots(ledger, asset, chain);
  const total = lots.reduce((s, l) => s + l.qty, 0);
  const frac = total > 0 ? Math.min(1, qty / total) : 0;
  let cost = 0, unknown = qty > total + 1e-12;
  for (const l of lots) { if (l.unknown || l.costUsd == null) unknown = true; else cost += l.costUsd * frac; }
  removeProRata(ledger, asset, qty, chain);
  return unknown ? { costUsd: null, unknown: true } : { costUsd: roundUsd(cost), unknown: false };
}

function consumeLots(ledger, asset, qty, method, chain) {
  if (qty == null || qty <= 0) return { costUsd: null, unknown: true };
  if (!ledger[asset] || !ledger[asset].length) return { costUsd: null, unknown: true };
  const ordered = sortLots(chainLots(ledger, asset, chain), method);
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

function addLot(ledger, asset, qty, costUsd, at, unknown, meta) {
  if (!asset || qty == null || qty <= 0) return;
  if (!ledger[asset]) ledger[asset] = [];
  ledger[asset].push({ qty, costUsd: unknown || costUsd == null ? null : costUsd, unknown: !!(unknown || costUsd == null), at: at || "", ...(meta ? { origin: meta.origin || null, txHash: meta.txHash || null, orderId: meta.orderId || null, chain: meta.chain || null } : {}) });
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


// Self-custody Bitcoin: the wallet DigitalAssetPro helped make (saved with a Held at label containing "self-custody").
// Its activity counts in your totals. Bitcoin held at Coinbase, Robinhood, or any other label stays view-only.
export function isSelfCustodyLabel(heldAt) {
  const t = String(heldAt == null ? "" : heldAt);
  return /self[- ]?custody|personal wallet/i.test(t) && !/coinbase|robinhood/i.test(t);
}
// A saved Bitcoin address row is self custody when it is the wallet DigitalAssetPro made (bc1q9w8s…) or its label says so.
// Coinbase/Robinhood-held rows never are.
export function isSelfCustodyBtcRow(r) {
  if (!r) return false;
  if (/coinbase|robinhood/i.test(String(r.heldAt || ""))) return false;
  return r.address === SELF_BTC_ADDRESS || isSelfCustodyLabel(r.heldAt);
}

function orderTxHashes(orders) {
  const set = new Set();
  for (const o of (orders || [])) {
    if (!o || isRobinhood(o) || !isDone(o)) continue;
    for (const x of (o.txs || [])) if (x && x.hash) set.add(String(x.hash).toLowerCase());
    if (o.txHash) set.add(String(o.txHash).toLowerCase());
  }
  return set;
}

// Confirmed self-custody Bitcoin transactions -> events.
//  - Money in that is the BTC from a DigitalAssetPro buy (its txid is on the order) is skipped: the order already made that lot.
//  - Other money in is a Deposit. Its cost basis stays unknown (nothing is invented).
//  - Money out that is a DigitalAssetPro order's transaction is skipped: the order is the sale. A future DAP-website BTC sale
//    is an order with side "sell"; it is a taxable disposal and consumes lots by your cost-basis method.
//  - Money out that no DigitalAssetPro order made (for example you moved coins elsewhere yourself) is a Transfer: not a sale
//    here, no gain. Its coins leave the wallet, so lots are used up the same way, but no gain is recorded.
//  Moves between the wallet's own addresses ("self") and pending transactions are skipped.
export function eventsFromSelfCustodyBtc(txs, { orders, covered } = {}) {
  const out = [];
  const known = orderTxHashes(orders);
  for (const t of (txs || [])) {
    if (!t || !t.confirmed || !t.at || !t.txid) continue;
    if (t.heldAt != null && !isSelfCustodyBtcRow({ heldAt: t.heldAt, address: t.address || null })) continue;
    if (known.has(String(t.txid).toLowerCase())) continue;
    if (covered && covered.has(String(t.txid).toLowerCase())) continue;   // already in the receive-time cost basis events
    const amount = FINITE(t.btc);
    if (amount == null || amount <= 0) continue;
    const usd = t.usd != null ? roundUsd(t.usd) : null;
    const base = { id: "btc:" + t.txid, at: t.at, source: "wallet", chain: "bitcoin", orderId: null, asset: "BTC", amount, txHash: t.txid, selfCustody: true };
    if (t.direction === "in") out.push({ ...base, kind: "deposit", proceedsUsd: null, marketUsd: usd, origin: "deposit" });
    else if (t.direction === "out") out.push({ ...base, kind: "transfer", btcOut: true, proceedsUsd: null, marketUsd: usd });
  }
  return out;
}

// ---- Receive-time cost basis -> tax events (same numbers as the dashboard; the Worker prices every receive, see costbasis.js)
// entries: [{ symbol, chain, wallet?, receipts: [{at, qty, price, source, exact, costUsd, txHash}], sends: [{at, qty, to, txHash}] }]
//   from GET /activity?symbol=SYM -> costBasis.keys (one per coin per network) and GET /wallet/xrp/hot -> costBasis (XRP Hot Wallet)
//   and vault.costBasis (XRP Vault; wallet "vault"). Requests dust is never in receipts (the Worker leaves it out).
// Each receipt = a Deposit whose lot costs amount x USD price at the receive time (null = unknown, never guessed).
// Each send out to another address = a Transfer that removes its share of that network's cost basis (no gain).
// A receipt/send that a DigitalAssetPro wallet order made is left to the order (the order is the buy, swap, or send), except the
// coin received from a swap (a sell order): that receive is a new lot at its receive-time price.
// Bitcoin on the Bitcoin network counts only for the self-custody wallet's transactions (selfBtcTxids); Coinbase/Robinhood BTC never.
export function eventsFromReceiveCost(entries, { orders, selfBtcTxids } = {}) {
  const out = [];
  const byHash = new Map();
  for (const o of (orders || [])) {
    if (!o || isRobinhood(o) || !isDone(o)) continue;
    const hs = new Set([...(o.txs || []).map((x) => x && x.hash), o.txHash].filter(Boolean).map((h) => String(h).toLowerCase()));
    for (const h of hs) byHash.set(h, o);
  }
  const selfSet = selfBtcTxids ? new Set([...selfBtcTxids].map((h) => String(h).toLowerCase())) : new Set();
  for (const e of (entries || [])) {
    if (!e || !e.symbol) continue;
    const asset = String(e.symbol).toUpperCase();
    const isXrp = asset === "XRP";
    const chain = isXrp ? (e.wallet === "vault" ? "xrpl:vault" : "xrpl:hot") : (e.chain || null);
    if (isXrp && e.chain && e.chain !== "xrpl") continue;
    const walletLabel = chainLabel(chain);
    const keep = (h) => !(asset === "BTC" && chain === "bitcoin") || selfSet.has(String(h || "").toLowerCase());
    for (const r of (e.receipts || [])) {
      const q = FINITE(r && r.qty);
      if (!r || r.pending || !r.at || q == null || !(q > 0) || !keep(r.txHash)) continue;   // an unconfirmed receive counts once it confirms (never twice)
      const o = r.txHash ? byHash.get(String(r.txHash).toLowerCase()) : null;
      if (o && !(o.side === "sell" && symbolOf(o) !== asset)) continue;
      const cost = r.costUsd != null && Number.isFinite(Number(r.costUsd)) ? Number(r.costUsd) : null;
      out.push({
        id: "rc:" + chain + ":" + (r.txHash || r.at) + ":in:" + asset, at: r.at, source: "wallet", chain, orderId: null, asset, amount: q,
        kind: "deposit", proceedsUsd: null, receiveCost: true, costUsd: cost, priceUsd: r.price != null ? Number(r.price) : null,
        priceSource: r.source || null, priceExact: r.exact == null ? null : !!r.exact, txHash: r.txHash || null, walletLabel,
        origin: "receive", ...(o ? { swapReceive: true } : {}),
      });
    }
    for (const sd of (e.sends || [])) {
      const q = FINITE(sd && sd.qty);
      if (!sd || sd.pending || !sd.at || q == null || !(q > 0) || !keep(sd.txHash)) continue;
      if (sd.txHash && byHash.has(String(sd.txHash).toLowerCase())) continue;
      out.push({
        id: "rc:" + chain + ":" + (sd.txHash || sd.at) + ":out:" + asset, at: sd.at, source: "wallet", chain, orderId: null, asset, amount: q,
        kind: "transfer", sendOut: true, proceedsUsd: null, to: sd.to || null, txHash: sd.txHash || null, walletLabel,
      });
    }
  }
  return out;
}

// Split the Bitcoin wallet reads into the self-custody wallet (counts in taxes) and the view-only rest (third party).
// btc = GET /wallet/btc, act = GET /wallet/btc/activity. Self-custody never appears in the view-only card.
export function splitBtcWallet(btc, act) {
  const data = btc || {};
  let rows = Array.isArray(data.addresses) ? data.addresses.filter((r) => r && r.address) : [];
  if (!rows.length && data.address) rows = [{ address: data.address, heldAt: data.heldAt || "", balance: data.balance || null, valueUsd: data.valueUsd != null ? data.valueUsd : null }];
  const selfRows = rows.filter(isSelfCustodyBtcRow);
  const otherRows = rows.filter((r) => !isSelfCustodyBtcRow(r));
  const selfAddrs = new Set(selfRows.map((r) => r.address));
  const txs = Array.isArray(act && act.txs) ? act.txs : [];
  const isSelfTx = (t) => !!t && ((t.address && selfAddrs.has(t.address)) || (!t.address && isSelfCustodyBtcRow({ heldAt: t.heldAt })));
  const selfTxs = txs.filter(isSelfTx);
  const viewTxs = txs.filter((t) => !isSelfTx(t));
  const sumQty = (list) => {
    let total = 0, have = false;
    for (const r of list) {
      if (r.includedInCoinbaseTotal) continue;
      const q = r.balance && r.balance.btc != null ? Number(r.balance.btc) : null;
      if (q != null && Number.isFinite(q)) { total += q; have = true; }
    }
    return have ? total : null;
  };
  const sumUsd = (list) => {
    let total = 0, have = false;
    for (const r of list) {
      if (r.includedInCoinbaseTotal) continue;
      if (r.valueUsd != null && Number.isFinite(Number(r.valueUsd))) { total += Number(r.valueUsd); have = true; }
    }
    return have ? roundUsd(total) : null;
  };
  let selfCustody = null;
  if (selfRows.length) {
    const q = sumQty(selfRows);
    selfCustody = {
      chain: "bitcoin", symbol: "BTC", address: selfRows[0].address, heldAt: selfRows[0].heldAt || "",
      addresses: selfRows, balanceBtc: q, valueUsd: sumUsd(selfRows), priceUsd: data.priceUsd != null ? data.priceUsd : null,
      asOf: data.asOf || null, txs: selfTxs,
    };
  }
  let view = null;
  if (!selfRows.length) {
    if (data.configured && data.address) {
      view = { chain: "bitcoin", symbol: "BTC", address: data.address, heldAt: (act && act.heldAt) || data.heldAt || "", balance: data.balance || null, valueUsd: data.valueUsd != null ? data.valueUsd : null, priceUsd: data.priceUsd != null ? data.priceUsd : null, asOf: data.asOf || null, txs: viewTxs };
    }
  } else if (otherRows.length) {
    const q = sumQty(otherRows);
    view = {
      chain: "bitcoin", symbol: "BTC", address: otherRows[0].address, heldAt: otherRows[0].heldAt || "",
      balance: q != null ? { btc: q } : null, valueUsd: sumUsd(otherRows), priceUsd: data.priceUsd != null ? data.priceUsd : null, asOf: data.asOf || null, txs: viewTxs,
    };
  }
  return { selfCustody, view };
}

export function heldAtLabel(s) { return (s && String(s).trim()) ? String(s).trim() : "Not set"; }

// Watch-only (Bitcoin, XRP, future): confirmed in = Deposit, confirmed out = Spent. Never used in buildTaxReport totals.
export function eventsFromWatchTxs(txs, { chain, asset, heldAt, address } = {}) {
  const out = [];
  const qtyKey = asset === "XRP" ? "xrp" : (asset === "BTC" ? "btc" : "qty");
  for (const t of (txs || [])) {
    if (!t || !t.confirmed || !t.at || !t.txid) continue;
    const amount = FINITE(t[qtyKey] != null ? t[qtyKey] : t.btc != null ? t.btc : t.xrp);
    if (amount == null || amount <= 0) continue;
    const usd = t.usd != null ? roundUsd(t.usd) : null;
    const base = {
      id: "vo:" + (chain || "watch") + ":" + t.txid, at: t.at, source: "view_only", chain: chain || null,
      orderId: null, asset: asset || "BTC", amount, txHash: t.txid, heldAt: heldAt || "", address: address || null,
    };
    if (t.direction === "in") out.push({ ...base, kind: "deposit", proceedsUsd: null, marketUsd: usd });
    else if (t.direction === "out") out.push({ ...base, kind: "spent", proceedsUsd: usd });
  }
  return out;
}

export function viewOnlyCard(wallet, { period = "ytd", now } = {}) {
  const when = now instanceof Date ? now : (now ? new Date(now) : new Date());
  const bounds = periodBounds(period, when);
  const symbol = wallet && wallet.symbol || (wallet && wallet.chain === "xrp" ? "XRP" : "BTC");
  const chain = wallet && wallet.chain || (symbol === "XRP" ? "xrp" : "bitcoin");
  const chainLabel = chain === "xrp" ? "XRP" : (chain === "bitcoin" ? "Bitcoin" : String(chain || ""));
  const evs = eventsFromWatchTxs(wallet && wallet.txs, { chain, asset: symbol, heldAt: wallet && wallet.heldAt, address: wallet && wallet.address });
  const rows = evs.filter((e) => inPeriod(e.at, bounds)).map((ev) => decorate(ev, {
    costBasisUsd: null,
    gainUsd: ev.kind === "spent" ? null : null,
    incomeUsd: ev.kind === "deposit" ? ev.marketUsd : null,
  })).sort((a, b) => String(b.at || "") < String(a.at || "") ? -1 : 1);
  return {
    chain, chainLabel, symbol,
    address: (wallet && wallet.address) || null,
    heldAt: (wallet && wallet.heldAt) || "",
    heldAtLabel: heldAtLabel(wallet && wallet.heldAt),
    balance: (wallet && wallet.balance && ((wallet.symbol === "XRP" ? wallet.balance.xrp : wallet.balance.btc) != null)) ? wallet.balance : ((wallet && (wallet.memo || wallet.balanceHeldElsewhere) && !(wallet.balance && ((wallet.symbol === "XRP" ? wallet.balance.xrp : wallet.balance.btc) != null))) ? null : (wallet && wallet.balance || null)),
    valueUsd: (wallet && wallet.valueUsd != null) ? wallet.valueUsd : null,
    priceUsd: (wallet && wallet.priceUsd != null) ? wallet.priceUsd : null,
    memo: (wallet && wallet.memo) || "",
    balanceHeldElsewhere: !!(wallet && (wallet.memo || wallet.balanceHeldElsewhere)),
    balanceNote: (wallet && wallet.balanceNote) || null,
    balanceSource: (wallet && wallet.balanceSource) || null,
    balanceLabel: (wallet && wallet.balanceLabel) || null,
    addresses: (wallet && Array.isArray(wallet.addresses)) ? wallet.addresses : [],
    asOf: wallet && wallet.asOf || null,
    mark: VIEW_ONLY_MARK,
    rows,
  };
}

export function turboTaxRowsFromViewOnly(cards) {
  const rows = [];
  for (const card of (cards || [])) {
    const list = (card.rows || []).filter((r) => r && !r.skipped).slice();
    list.sort((a, b) => String(a.at || "") < String(b.at || "") ? -1 : 1);
    for (const ev of list) {
      const type = ttType(ev);
      const date = ev.at ? utcTtDate(ev.at) : "";
      if (!type || !date) continue;
      const legs = ttLegs(ev);
      const sentAmt = ttAmount(legs.sentAmount);
      const recvAmt = ttAmount(legs.recvAmount);
      if (!sentAmt && !recvAmt) continue;
      const mv = ttMarketValue(ev);
      const mvText = ttAmount(mv);
      rows.push({
        Date: date,
        Type: type,
        "Sent Asset": sentAmt ? (legs.sentAsset || "") : "",
        "Sent Amount": sentAmt,
        "Received Asset": recvAmt ? (legs.recvAsset || "") : "",
        "Received Amount": recvAmt,
        "Fee Asset": "",
        "Fee Amount": "",
        "Market Value Currency": mvText ? "USD" : "",
        "Market Value": mvText,
        Description: "View-only, held at " + heldAtLabel(ev.heldAt || card.heldAt) + ".",
        "Transaction Hash": ev.txHash || "",
        "Transaction ID": ev.id || "",
      });
    }
  }
  return rows;
}

export function turboTaxCsvFromViewOnly(cards) {
  const rows = turboTaxRowsFromViewOnly(cards);
  const lines = [TT_HEADERS.join(",")];
  for (const r of rows) lines.push(TT_HEADERS.map((h) => csvEsc(r[h])).join(","));
  return lines.join("\n") + "\n";
}

export function buildTaxReport({ orders = [], imports = [], btcTxs = [], receiveCost = null, method = DEFAULT_METHOD, period = "ytd", now } = {}) {
  const when = now instanceof Date ? now : (now ? new Date(now) : new Date());
  const meth = canonMethod(method);
  const bounds = periodBounds(period, when);
  // View-only / watch-only chains (Bitcoin, XRP, and any future ones) are never merged in.
  // Self-custody Bitcoin (btcTxs, only entries labeled self-custody) counts; Coinbase/Robinhood-held BTC and XRP never do.
  // Wallet receives/sends with their receive-time cost basis (every wallet coin, XRP Hot Wallet and XRP Vault) when loaded.
  const selfBtcTxids = (btcTxs || []).filter((t) => t && t.txid).map((t) => t.txid);
  const rcEvents = receiveCost ? eventsFromReceiveCost(receiveCost.entries || receiveCost, { orders, selfBtcTxids }) : [];
  const covered = new Set(rcEvents.filter((e) => e.chain === "bitcoin" && e.txHash).map((e) => String(e.txHash).toLowerCase()));
  const walletEvents = [...eventsFromWalletOrders(orders), ...eventsFromSelfCustodyBtc(btcTxs, { orders, covered }), ...rcEvents];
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
      addLot(ledger, ev.asset, ev.amount, ev.costUsd, ev.at, ev.costUsd == null, { origin: ev.origin || "buy", txHash: ev.txHash, orderId: ev.orderId, chain: ev.chain });
    } else if (ev.kind === "deposit") {
      const c = ev.receiveCost ? ev.costUsd : null;
      addLot(ledger, ev.asset, ev.amount, c, ev.at, c == null, { origin: ev.origin || "deposit", txHash: ev.txHash, orderId: ev.orderId, chain: ev.chain });
      costBasisUsd = c;
    } else if (INCOME.has(ev.kind)) {
      // Income lots take a basis of the recorded FMV when we have it; otherwise unknown.
      addLot(ledger, ev.asset, ev.amount, incomeUsd, ev.at, incomeUsd == null);
    } else if (DISPOSAL.has(ev.kind)) {
      // A send (spent) removes cost in proportion, like a send out; swaps and sales use your cost-basis method. Same network first.
      const used = ev.kind === "spent" ? consumeProRata(ledger, ev.asset, ev.amount, ev.chain) : consumeLots(ledger, ev.asset, ev.amount, meth, ev.chain);
      costBasisUsd = used.unknown ? null : used.costUsd;
      const proceeds = ev.proceedsUsd;
      gainUsd = (proceeds != null && costBasisUsd != null) ? roundUsd(proceeds - costBasisUsd) : null;
    } else if (ev.kind === "transfer" || ev.kind === "derivatives") {
      // Non-taxable movement, or unsupported: do not invent a gain.
      // Bitcoin leaving the self-custody wallet without a DigitalAssetPro sale: the coins are gone, so lots are used up, but no gain.
      // Crypto sent out of the wallet (on-chain send, Bitcoin out, withdrawal to Robinhood): its share of the cost basis is removed.
      if (ev.kind === "transfer" && ev.asset) removeProRata(ledger, ev.asset, ev.amount, ev.chain);
    }

    if (inPeriod(ev.at, bounds)) {
      reviewed.push(decorate(ev, { costBasisUsd, gainUsd, incomeUsd }));
    }
  }

  reviewed.sort((a, b) => String(b.at || "") < String(a.at || "") ? -1 : 1);

  const lots = [];
  for (const asset of Object.keys(ledger).sort()) {
    for (const l of ledger[asset]) {
      if (!(l.qty > 1e-12)) continue;
      lots.push({ asset, qty: l.qty, costUsd: l.unknown ? null : roundUsd(l.costUsd), unknown: !!l.unknown, at: l.at || "", origin: l.origin || null, txHash: l.txHash || null, orderId: l.orderId || null, chain: l.chain || null });
    }
  }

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
    lots,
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
  if (ev.kind === "deposit" && ev.receiveCost) return moneyText(costBasisUsd);   // receive-time cost basis (unknown if the price didn't load)
  if (ev.kind === "deposit" || ev.kind === "transfer" || ev.kind === "airdrop" || ev.kind === "reward" || ev.kind === "fork" || ev.kind === "derivatives") return "—";
  return moneyText(costBasisUsd);
}
function displayGain(ev, gainUsd, incomeUsd) {
  if (ev.kind === "airdrop" || ev.kind === "reward" || ev.kind === "fork") return moneyText(incomeUsd);
  if (ev.kind === "buy" || ev.kind === "deposit" || ev.kind === "transfer" || ev.kind === "derivatives") return "—";
  return moneyText(gainUsd);
}

export function sourceText(ev) {
  if (!ev) return "";
  if (ev.source === "imported") return ev.duplicate || ev.skipped ? "Imported (already in Wallet)" : "Imported from CoinTracker";
  if (ev.source === "view_only") return "View-only";
  const where = ev.walletLabel || (ev.chain ? chainLabel(ev.chain) : "");
  if (ev.chain === "xrpl:hot" || ev.chain === "xrpl:vault") return where;
  return where ? "Wallet · " + where : "Wallet";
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
    amountText: qtyText(ev.amount, assetTicker(ev.asset)),
    sourceText: sourceText(ev),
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
    "# " + WATCH_NOTE,
    "# " + RECEIVE_COST_NOTE,
    "# " + NOT_TAX_ADVICE,
    "Date (ET),Type,Asset,Amount,Proceeds or income USD,Cost basis USD,Realized gain or loss,Source",
  ];
  for (const r of (report && report.rows) || []) {
    if (r.skipped) continue;
    const proceeds = (r.kind === "airdrop" || r.kind === "reward" || r.kind === "fork") ? r.incomeUsd : r.proceedsUsd;
    lines.push([
      esc(r.dateEt),
      esc(r.typeLabel),
      esc(assetTicker(r.asset || "")),
      esc(r.amount == null ? "unknown" : r.amount),
      esc(proceeds == null ? "unknown" : Number(proceeds).toFixed(2)),
      esc(r.costBasisUsd == null && (DISPOSAL.has(r.kind) || r.receiveCost) ? "unknown" : (r.costBasisUsd == null ? "" : Number(r.costBasisUsd).toFixed(2))),
      esc((r.kind === "airdrop" || r.kind === "reward" || r.kind === "fork")
        ? (r.incomeUsd == null ? "unknown" : Number(r.incomeUsd).toFixed(2))
        : (DISPOSAL.has(r.kind) ? (r.gainUsd == null ? "unknown" : Number(r.gainUsd).toFixed(2)) : "")),
      esc(r.sourceText || (r.source === "imported" ? "Imported from CoinTracker" : "Wallet")),
    ].join(","));
  }
  return lines.join("\n") + "\n";
}

const esc2 = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
export function printSummaryHtml(report) {
  const r = report || buildTaxReport({});
  const row = (label, val) => "<tr><td>" + label + "</td><td>" + val + "</td></tr>";
  const g = r.gain || {}, inc = r.income || {};
  const trs = (r.rows || []).filter((x) => !x.skipped).map((x) =>
    "<tr><td>" + x.dateEt + "</td><td>" + x.typeLabel + "</td><td>" + x.amountText + "</td><td>" + x.proceedsText + "</td><td>" + x.costBasisText + "</td><td>" + x.gainText + "</td><td>" + esc2(x.sourceText || (x.source === "imported" ? "Imported" : "Wallet")) + "</td></tr>"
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
    + "<p class='note'>" + RECEIVE_COST_NOTE + "<br>" + RH_NOTE + "<br>" + WATCH_NOTE + "<br>" + NOT_TAX_ADVICE + "</p>"
    + "</body></html>";
}


/* ---------- TurboTax universal CSV (raw transactions, not a gain/loss file) ----------
 * Official template and column instructions:
 *   https://ttlc.intuit.com/turbotax-support/en-us/help-article/cryptocurrency/create-csv-file-unsupported-source/L1yhp71Nt_US_en_US
 *   https://digitalasset.intuit.com/DOCUMENT/A4mYnsoLl/TurboTax_Universal_CSV_Template.csv
 * Types: https://ttlc.intuit.com/turbotax-support/en-us/help-article/cryptocurrency/crypto-transaction-types-turbotax-support/L3c0kqr16_US_en_US
 * Date is UTC, YYYY-MM-DD HH:mm:ss. No negative numbers. At most 8 decimal places.
 * If market value is unknown, leave it blank (TurboTax may look up a price). Do not invent it.
 */
export const TT_HEADERS = ["Date", "Type", "Sent Asset", "Sent Amount", "Received Asset", "Received Amount", "Fee Asset", "Fee Amount", "Market Value Currency", "Market Value", "Description", "Transaction Hash", "Transaction ID"];
export const TT_FORM_SUBTITLE = "Upload this CSV in TurboTax under crypto (Other / CSV). Wallet only. Robinhood MCP (••6892) sales come on Robinhood's 1099-DA.";
export const TT_UNKNOWN_MARKET = "Market value unknown; left blank per TurboTax guidance so TurboTax can look up a price.";

export function utcTtDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const p = (n) => String(n).padStart(2, "0");
  return d.getUTCFullYear() + "-" + p(d.getUTCMonth() + 1) + "-" + p(d.getUTCDate()) + " " + p(d.getUTCHours()) + ":" + p(d.getUTCMinutes()) + ":" + p(d.getUTCSeconds());
}

export function ttAmount(n) {
  if (n == null || n === "") return "";
  const x = Number(n);
  if (!Number.isFinite(x) || x < 0) return "";
  let s = x.toFixed(8);
  if (s.indexOf(".") !== -1) s = s.replace(/0+$/, "").replace(/\.$/, "");
  return s;
}

function ttType(ev) {
  switch (ev && ev.kind) {
    case "buy": return ev.paidAsset ? "Convert" : "Buy";
    case "sold": return "Sale";
    case "converted": return "Convert";
    case "spent": return "Withdrawal";
    case "transfer": return "Withdrawal";
    case "deposit": return "Deposit";
    case "airdrop": return "Airdrop";
    case "reward": return ev.tag === "staking" ? "Staking" : "Income";
    case "fork": return "Forking";
    case "other": return "Other";
    default: return null;
  }
}

function ttMarketValue(ev) {
  if (!ev) return null;
  if (ev.kind === "buy") return ev.costUsd;
  if (ev.kind === "sold" || ev.kind === "converted" || ev.kind === "spent") return ev.proceedsUsd;
  if (ev.kind === "airdrop" || ev.kind === "reward" || ev.kind === "fork") return ev.incomeUsd;
  if (ev.source === "view_only" && ev.kind === "deposit") return ev.marketUsd != null ? ev.marketUsd : null;
  if (ev.kind === "deposit" && ev.receiveCost) return ev.costUsd != null ? roundUsd(ev.costUsd) : null;   // value at the receive time = its cost basis
  return null;
}

function ttLegs(ev) {
  if (ev.kind === "buy" && ev.paidAsset) {
    // Paid with BNB/ETH (THORChain): record what was really sent so TurboTax sees the BNB/ETH leave and the BTC arrive.
    return { sentAsset: ev.paidAsset, sentAmount: ev.paidQty, recvAsset: ev.asset || "", recvAmount: ev.amount != null ? ev.amount : ev.receivedQty };
  }
  if (ev.kind === "buy") {
    return { sentAsset: ev.costUsd != null ? "USD" : "", sentAmount: ev.costUsd, recvAsset: ev.asset || ev.receivedAsset || "", recvAmount: ev.amount != null ? ev.amount : ev.receivedQty };
  }
  if (ev.kind === "sold") {
    const recvAsset = ev.receivedAsset || (ev.proceedsUsd != null ? "USD" : "");
    const recvAmount = ev.receivedQty != null ? ev.receivedQty : (recvAsset === "USD" ? ev.proceedsUsd : null);
    return { sentAsset: ev.asset || "", sentAmount: ev.amount, recvAsset, recvAmount };
  }
  if (ev.kind === "converted") {
    return { sentAsset: ev.asset || "", sentAmount: ev.amount, recvAsset: ev.receivedAsset || "", recvAmount: ev.receivedQty };
  }
  if (ev.kind === "spent" || ev.kind === "transfer" || ev.kind === "other") {
    return { sentAsset: ev.asset || ev.sentCur || "", sentAmount: ev.amount != null ? ev.amount : ev.sentQty, recvAsset: ev.receivedAsset || "", recvAmount: ev.receivedQty };
  }
  return { sentAsset: ev.sentCur || "", sentAmount: ev.sentQty, recvAsset: ev.asset || ev.recvCur || ev.receivedAsset || "", recvAmount: ev.amount != null ? ev.amount : ev.receivedQty };
}

function ttDescription(ev, mv) {
  const parts = [];
  if (ev.source === "view_only") { /* label is added below */ }
  else if (ev.source === "imported") parts.push("Imported from CoinTracker.");
  else parts.push("DigitalAssetPro Wallet.");
  if (ev.source === "view_only") parts.push("View-only, held at " + heldAtLabel(ev.heldAt) + ".");
  if (ev.kind === "buy" && ev.paidAsset && ev.origin !== "thorchain") parts.push("Bought " + assetTicker(ev.asset) + " with " + ev.paidAsset + " (a swap, so the " + ev.paidAsset + " given up is a taxable conversion).");
  if (ev.kind === "buy" && ev.paidAsset && ev.origin === "thorchain") parts.push("Bought BTC with " + ev.paidAsset + " through THORChain; the BTC was paid to your self-custody Bitcoin wallet. THORChain's swap fees are already out of the BTC received. " + ev.paidAsset + " network gas isn't recorded on the order, so it isn't included." + (ev.payTxHash ? " " + ev.paidAsset + " payment tx " + ev.payTxHash + "." : ""));
  if (ev.kind === "deposit" && ev.selfCustody) parts.push("Bitcoin received in your self-custody wallet; cost basis not recorded.");
  if (ev.kind === "deposit" && ev.receiveCost) parts.push("Received in your " + (ev.walletLabel && /XRP/.test(ev.walletLabel) ? ev.walletLabel : "wallet" + (ev.walletLabel ? " on " + ev.walletLabel : "")) + "." + (ev.costUsd != null ? " Cost basis = amount x USD price at the receive time (" + (ev.priceSource || "receive-time price") + ")." : " The price at the receive time didn't load, so the cost basis is unknown."));
  if (ev.kind === "transfer" && ev.sendOut) parts.push("Sent out of your " + (ev.walletLabel && /XRP/.test(ev.walletLabel) ? ev.walletLabel : "wallet" + (ev.walletLabel ? " on " + ev.walletLabel : "")) + " to another address" + (ev.to ? " (" + ev.to + ")" : "") + "; its share of the cost basis is removed. Not a sale, so no gain is calculated here.");
  if (ev.kind === "transfer" && ev.btcOut) parts.push("Bitcoin sent out of your self-custody wallet (includes the network fee). Not a DigitalAssetPro sale, so no gain is calculated here.");
  else if (ev.kind === "transfer" && !ev.sendOut) parts.push("Withdrawal to your own Robinhood MCP account (••6892). Entered as Withdrawal (not Transfer) so TurboTax can link a deposit and withdrawal; the matching deposit is on Robinhood, not in this Wallet file.");
  if (ev.kind === "converted" && ev.receivedQty == null) parts.push("Received quantity was not recorded on this Wallet swap.");
  if (mv == null && (ev.kind !== "deposit" || ev.chain === "bitcoin") && ev.kind !== "transfer") parts.push(TT_UNKNOWN_MARKET);
  return parts.join(" ");
}

function csvEsc(v) {
  const s = v == null ? "" : String(v);
  if (/[",\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

export function turboTaxRowsFromReport(report) {
  const rows = [];
  const list = ((report && report.rows) || []).filter((r) => r && !r.skipped && !r.ttSkip && r.kind !== "derivatives" && r.source !== "view_only").slice();
  list.sort((a, b) => String(a.at || "") < String(b.at || "") ? -1 : 1);
  for (const ev of list) {
    const type = ttType(ev);
    const date = ev.at ? utcTtDate(ev.at) : "";
    if (!type || !date) continue;
    const legs = ttLegs(ev);
    const sentAmt = ttAmount(legs.sentAmount);
    const recvAmt = ttAmount(legs.recvAmount);
    if (!sentAmt && !recvAmt) continue;
    const mv = ttMarketValue(ev);
    const mvText = ttAmount(mv);
    const feeAmt = ttAmount(ev.feeQty);
    const feeAsset = feeAmt && ev.feeCur ? ev.feeCur : "";
    rows.push({
      Date: date,
      Type: type,
      "Sent Asset": sentAmt ? assetTicker(legs.sentAsset || "") : "",
      "Sent Amount": sentAmt,
      "Received Asset": recvAmt ? assetTicker(legs.recvAsset || "") : "",
      "Received Amount": recvAmt,
      "Fee Asset": feeAsset,
      "Fee Amount": feeAsset ? feeAmt : "",
      "Market Value Currency": mvText ? "USD" : "",
      "Market Value": mvText,
      Description: ttDescription(ev, mvText ? mv : null),
      "Transaction Hash": ev.txHash || "",
      "Transaction ID": ev.orderId || ev.id || "",
    });
  }
  return rows;
}

export function turboTaxCsvFromReport(report) {
  const rows = turboTaxRowsFromReport(report);
  const lines = [TT_HEADERS.join(",")];
  for (const r of rows) lines.push(TT_HEADERS.map((h) => csvEsc(r[h])).join(","));
  return lines.join("\n") + "\n";
}
