// Taxes page: Wallet receives (receive-time cost basis), sends, sales, swaps, and reviewed CoinTracker imports.
// Robinhood MCP sales are not included. Nothing here is tax advice or an IRS form.
import { watchUser, signOutUser } from "./auth.js?v=56";
import { requireSecondFactor, mfaHeaders, mfaMessage, API } from "./twofa.js?v=56";
import { fillMissionEntry, fillBabyDogeTonEntry } from "./mission-price.js?v=3";
import {
  buildTaxReport, csvFromReport, printSummaryHtml, parseCoinTrackerCsv,
  turboTaxCsvFromReport, turboTaxCsvFromViewOnly, viewOnlyCard, moneyText, splitBtcWallet, etDateLabel,
  RH_NOTE, WATCH_NOTE, SELF_CUSTODY_NOTE, RECEIVE_COST_NOTE, VIEW_ONLY_MARK, TT_FORM_SUBTITLE, NOT_TAX_ADVICE, METHODS, DEFAULT_METHOD, canonMethod,
  formsYear,
} from "./taxes-lib.js?v=65";

const $ = (id) => document.getElementById(id);
const LS_SETTINGS = "dap.taxSettings";
const LS_IMPORTS = "dap.taxImports";

let user = null;
let started = false;
let orders = [];
let imports = [];
let viewWallets = [];
let viewCards = [];
let selfBtc = null;
let receiveCost = null;        // { entries, problems } from /activity costBasis (every wallet coin) and /wallet/xrp/hot (XRP Hot Wallet + XRP Vault)
let method = DEFAULT_METHOD;
let paperless = false;
let period = "ytd";
let report = null;
let formsReport = null;

function show(id, msg) { const b = $(id); if (!b) return; b.textContent = msg || ""; b.hidden = !msg; }

async function authHeaders() {
  return mfaHeaders(user.uid, await user.getIdToken());
}

function readLocal(key, fallback) {
  try {
    const v = JSON.parse(localStorage.getItem(key) || "null");
    return v == null ? fallback : v;
  } catch { return fallback; }
}
function writeLocal(key, v) {
  try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* ignore */ }
}

watchUser(async (u) => {
  if (!u) { window.location.replace("signin.html"); return; }
  user = u;
  if (!started) {
    try {
      const st = await requireSecondFactor(u, "taxes.html");
      if (!st) return;
    } catch (err) {
      $("loading").textContent = "Couldn't check your two-factor status (" + (err.code || "network") + "). Reload the page to try again.";
      return;
    }
    started = true;
  }
  $("loading").hidden = true;
  $("app").hidden = false;
  $("user-email").textContent = u.email || "";
  $("tax-rh-note").textContent = RH_NOTE;
  if ($("tax-watch-note")) $("tax-watch-note").textContent = WATCH_NOTE;
  if ($("tax-viewonly-mark")) $("tax-viewonly-mark").textContent = VIEW_ONLY_MARK;
  if ($("tax-rc-note")) $("tax-rc-note").textContent = RECEIVE_COST_NOTE;
  $("tax-advice").textContent = NOT_TAX_ADVICE;
  $("tax-form-disclaimer").textContent = TT_FORM_SUBTITLE;
  const local = readLocal(LS_SETTINGS, {});
  method = canonMethod(local.costBasisMethod);
  paperless = !!local.paperless;
  imports = readLocal(LS_IMPORTS, []);
  if (!Array.isArray(imports)) imports = [];
  fillMethodSelect();
  $("tax-paperless").checked = paperless;
  updatePaperlessHint();
  fillYearSwitcher();
  updateFormsTitle();
  await Promise.all([loadOrders(), loadViewOnly(), loadRemoteSettings(), loadRemoteImports()]);
  render();
  await loadReceiveCost();
});

$("signout").addEventListener("click", async () => {
  try { await signOutUser(); } catch (_) {}
  window.location.replace("signin.html");
});

function fillMethodSelect() {
  const sel = $("tax-method");
  sel.innerHTML = METHODS.map((m) => "<option value=\"" + m.id + "\"" + (m.id === method ? " selected" : "") + ">" + m.long + "</option>").join("");
}

function fillYearSwitcher() {
  const box = $("tax-years");
  box.textContent = "";
  const y = formsYear(new Date());
  const label = document.createElement("span");
  label.className = "muted-s";
  label.id = "tax-ytd";
  label.textContent = "YTD " + y;
  box.appendChild(label);
}

function updateFormsTitle() {
  const y = formsYear(new Date());
  $("tax-forms-title").textContent = "Forms for " + y;
  const name = document.querySelector(".tax-form-name");
  if (name) name.textContent = y + " TurboTax export";
}

function updatePaperlessHint() {
  const email = (user && user.email) || "the email on your account";
  $("tax-paperless-hint").textContent = "Email the yearly tax summary to " + email + " when you ask for it. Nothing is sent on a schedule.";
}

$("tax-method").addEventListener("change", async () => {
  method = canonMethod($("tax-method").value);
  await saveSettings();
  render();
});

$("tax-paperless").addEventListener("change", async () => {
  paperless = $("tax-paperless").checked;
  await saveSettings();
});

$("tax-tt-csv").addEventListener("click", () => downloadTurboTax(formsReport || report));
$("tax-csv").addEventListener("click", () => downloadCsv(formsReport || report, true));
$("tax-print").addEventListener("click", () => printReport(formsReport || report));

function saveCsv(csv, filename) {
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function downloadCsv(rep, isForm) {
  if (!rep) return;
  const label = isForm ? String(rep.year) : (rep.period === "ytd" ? "ytd-" + rep.year : String(rep.year));
  saveCsv(csvFromReport(rep), "digitalassetpro-wallet-tax-summary-" + label + ".csv");
}
function downloadTurboTax(rep) {
  if (!rep) return;
  saveCsv(turboTaxCsvFromReport(rep), "digitalassetpro-wallet-turbotax-" + rep.year + ".csv");
}

function printReport(rep) {
  if (!rep) return;
  const w = window.open("", "_blank");
  if (!w) { show("tax-error", "Allow pop-ups to print or save the summary as a PDF."); return; }
  w.document.open();
  w.document.write(printSummaryHtml(rep));
  w.document.close();
  w.focus();
  setTimeout(() => { try { w.print(); } catch (_) {} }, 300);
}

$("tax-import").addEventListener("change", async (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = "";
  if (!file) return;
  show("tax-error", "");
  show("tax-info", "");
  let text;
  try { text = await file.text(); } catch { show("tax-error", "Couldn't read that file."); return; }
  const parsed = parseCoinTrackerCsv(text);
  if (!parsed.rows.length) {
    show("tax-error", parsed.errors[0] || "No transactions were found in that file.");
    return;
  }
  imports = parsed.rows;
  writeLocal(LS_IMPORTS, imports);
  await saveRemoteImports(imports);
  const extra = parsed.errors.length ? " " + parsed.errors.length + " row(s) were skipped." : "";
  show("tax-info", "Imported " + parsed.rows.length + " CoinTracker transaction(s) for review." + extra);
  render();
});

$("tax-import-clear").addEventListener("click", async () => {
  imports = [];
  writeLocal(LS_IMPORTS, imports);
  await saveRemoteImports([]);
  show("tax-info", "Removed the CoinTracker import.");
  render();
});

$("tax-email").addEventListener("click", sendSummaryEmail);

async function api(path, opts = {}) {
  const headers = await authHeaders();
  const r = await fetch(API + path, { cache: "no-store", ...opts, headers: { ...headers, ...(opts.headers || {}) } });
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, data };
}

async function loadOrders() {
  show("tax-error", "");
  try {
    const r = await api("/wallet/orders?t=" + Date.now());
    if (r.status === 401) { show("tax-error", mfaMessage("mfa_required")); return; }
    if (!r.ok) { show("tax-error", "Couldn't load Wallet orders. Reload the page to try again."); return; }
    orders = Array.isArray(r.data.orders) ? r.data.orders : [];
  } catch (_) {
    show("tax-error", "Couldn't load Wallet orders. Reload the page to try again.");
  }
}

// View-only addresses (Bitcoin, XRP, future watch-only). Shown on this page but never added to totals or the main TurboTax CSV.
function shortAddr(a) { const s = String(a || ""); return s.length > 14 ? s.slice(0, 6) + "…" + s.slice(-4) : s; }
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); return true; } catch { return false; }
}
async function loadViewOnly() {
  viewWallets = [];
  selfBtc = null;
  const loadOne = async (chain, path, actPath, symbol, qtyKey) => {
    try {
      const [v, act] = await Promise.all([api(path + "?t=" + Date.now()), api(actPath + "?t=" + Date.now())]);
      if (!v.ok) { show("tax-error", "Couldn't load the " + symbol + " view-only address. Reload the page to try again."); return; }
      if (!(v.data && v.data.configured && v.data.address)) return;
      if (act.ok && act.data && act.data.errors && act.data.errors.includes("transactions")) show("tax-error", "Some " + symbol + " view-only activity didn't load, so that list may be incomplete. Reload the page to try again.");
      viewWallets.push({
        chain, symbol, address: v.data.address,
        heldAt: (act.ok && act.data && act.data.heldAt) || v.data.heldAt || "",
        balance: v.data.balance || null,
        valueUsd: v.data.valueUsd != null ? v.data.valueUsd : null,
        priceUsd: v.data.priceUsd != null ? v.data.priceUsd : null,
        asOf: v.data.asOf || null,
        txs: act.ok && Array.isArray(act.data.txs) ? act.data.txs : [],
        qtyKey,
      });
    } catch (_) {
      show("tax-error", "Couldn't load the " + symbol + " view-only address. Reload the page to try again.");
    }
  };
  const loadBtc = async () => {
    try {
      const [v, act] = await Promise.all([api("/wallet/btc?t=" + Date.now()), api("/wallet/btc/activity?t=" + Date.now())]);
      if (!v.ok) { show("tax-error", "Couldn't load the BTC view-only address. Reload the page to try again."); return; }
      if (!(v.data && v.data.configured && v.data.address)) return;
      if (act.ok && act.data && act.data.errors && act.data.errors.includes("transactions")) show("tax-error", "Some BTC activity didn't load, so that list may be incomplete. Reload the page to try again.");
      // Self-custody Bitcoin counts in your totals; everything else stays view-only (third party).
      const split = splitBtcWallet(v.data, act.ok ? act.data : null);
      selfBtc = split.selfCustody;
      if (split.view) viewWallets.push({ ...split.view, qtyKey: "btc" });
    } catch (_) {
      show("tax-error", "Couldn't load the BTC view-only address. Reload the page to try again.");
    }
  };
  await Promise.all([
    loadBtc(),
    loadOne("xrp", "/wallet/xrp", "/wallet/xrp/activity", "XRP", "xrp"),
  ]);
  viewWallets.sort((a, b) => (a.chain === "bitcoin" ? 0 : 1) - (b.chain === "bitcoin" ? 0 : 1));
}

// Receive-time cost basis, the same one the dashboard shows (the Worker prices each receive; see worker/dap-otp/costbasis.js).
// BTC covers self-custody Bitcoin and cbBTC on Base. TON and $MISSION receives are included (TON-USD candle; $MISSION from its MISSION/TON pool: 1-minute candle or the last trade before the receive). XRP comes from the XRP Hot Wallet and XRP Vault only
// (Coinbase XRP stays view-only).
const RC_SYMBOLS = ["BNB", "ETH", "SOL", "USDAILY", "BABYDOGE", "SHIB", "PEPE", "USDC", "DOGE", "BTC", "TON", "MISSION"];
const RC_NAME = { BTC: "Bitcoin/cbBTC", XRP: "XRP Hot Wallet/XRP Vault" };
function setRcStatus(msg) { const el = $("tax-rc-status"); if (!el) return; el.textContent = msg || ""; el.hidden = !msg; }
async function loadReceiveCost() {
  const got = new Map();   // SYM -> { entries, problem, syncing }
  const one = async (sym) => {
    try {
      const r = await api("/activity?symbol=" + encodeURIComponent(sym) + "&t=" + Date.now());
      if (!r.ok) { got.set(sym, { entries: (got.get(sym) || {}).entries || [], problem: true }); return; }
      const cb = r.data && r.data.costBasis;
      if (!cb || !cb.keys || cb.error) { got.set(sym, { entries: [], problem: true }); return; }
      let entries = Object.values(cb.keys);
      if (sym === "MISSION") entries = await Promise.all(entries.map((e) => fillMissionEntry(e).catch(() => e)));   // Worker's shared IP throttled by GeckoTerminal: price from the pool in the browser
      if (sym === "BABYDOGE") entries = await Promise.all(entries.map((e) => (e && e.chain === "ton" ? fillBabyDogeTonEntry(e).catch(() => e) : e)));   // BabyDoge on TON: its BabyDoge/TON pool
      got.set(sym, { entries, problem: false, syncing: !!r.data.syncing, stale: !!r.data.stale });
    } catch { got.set(sym, { entries: (got.get(sym) || {}).entries || [], problem: true }); }
  };
  const xrp = async () => {
    try {
      const r = await api("/wallet/xrp/hot?t=" + Date.now());
      const d = r.ok ? r.data : null;
      const list = [];
      let problem = !d;
      if (d) {
        if (d.costBasis) list.push({ ...d.costBasis, symbol: "XRP", chain: "xrpl", wallet: "hot" }); else problem = true;
        if (d.vault && d.vault.costBasis) list.push({ ...d.vault.costBasis, symbol: "XRP", chain: "xrpl", wallet: "vault" }); else if (d.vault && d.vault.activated !== false) problem = true;
      }
      got.set("XRP", { entries: list, problem });
    } catch { got.set("XRP", { entries: [], problem: true }); }
  };
  const apply = () => {
    const entries = [], problems = [];
    for (const [sym, v] of got) { entries.push(...v.entries); if (v.problem) problems.push(RC_NAME[sym] || sym); }
    const unpriced = entries.some((e) => e && e.unpriced > 0);
    receiveCost = { entries, problems };
    const msgs = [];
    if (problems.length) msgs.push("Receive history didn't load for " + problems.join(", ") + ", so those receives and their cost basis may be missing. Reload the page to try again.");
    if (unpriced) msgs.push("Some receive-time prices didn't load yet, so those cost bases say unknown. Reload in a minute to try again.");
    setRcStatus(msgs.join(" "));
    render();
  };
  setRcStatus("Loading your wallet receive history and its cost basis…");
  let i = 0;
  const worker = async () => { while (i < RC_SYMBOLS.length) await one(RC_SYMBOLS[i++]); };
  await Promise.all([worker(), worker(), worker(), xrp()]);
  apply();
  // A network scan that is still catching up (syncing) answers with part of the history: ask again a few times.
  for (let n = 0; n < 5; n++) {
    const syncing = [...got].filter(([, v]) => v.syncing).map(([k]) => k);
    if (!syncing.length) break;
    await new Promise((res) => setTimeout(res, 4000));
    await Promise.all(syncing.map(one));
    apply();
  }
}

async function loadRemoteSettings() {
  try {
    const r = await api("/wallet/taxes/settings");
    if (!r.ok) return;
    if (r.data.costBasisMethod) method = canonMethod(r.data.costBasisMethod);
    if (typeof r.data.paperless === "boolean") paperless = r.data.paperless;
    $("tax-method").value = method;
    $("tax-paperless").checked = paperless;
    writeLocal(LS_SETTINGS, { costBasisMethod: method, paperless });
  } catch { /* keep local */ }
}

async function loadRemoteImports() {
  try {
    const r = await api("/wallet/taxes/imports");
    if (!r.ok || !Array.isArray(r.data.rows)) return;
    imports = r.data.rows;
    writeLocal(LS_IMPORTS, imports);
  } catch { /* keep local */ }
}

async function saveSettings() {
  writeLocal(LS_SETTINGS, { costBasisMethod: method, paperless });
  try {
    await api("/wallet/taxes/settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ costBasisMethod: method, paperless }) });
  } catch { /* local copy kept */ }
}

async function saveRemoteImports(rows) {
  try {
    await api("/wallet/taxes/imports", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ rows }) });
  } catch { /* local copy kept */ }
}

async function sendSummaryEmail() {
  const btn = $("tax-email");
  const rep = formsReport || report;
  if (!rep) return;
  btn.disabled = true;
  $("tax-email-status").textContent = "Sending…";
  try {
    const r = await api("/wallet/taxes/email", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ year: rep.year, period: rep.period, csv: csvFromReport(rep), method: rep.method }),
    });
    if (r.ok) $("tax-email-status").textContent = "Sent to " + ((r.data && r.data.to) || (user && user.email) || "your email") + ".";
    else $("tax-email-status").textContent = r.data && r.data.error === "rate_limited"
      ? "Too many emails. Try again later."
      : (r.data && r.data.error === "email_setup" ? "Email isn't set up on the server yet." : "Couldn't send the summary. Try again.");
  } catch {
    $("tax-email-status").textContent = "Couldn't send the summary. Try again.";
  } finally {
    btn.disabled = false;
  }
}

function renderBreakdown(el, rows) {
  el.textContent = "";
  for (const row of rows) {
    const d = document.createElement("div");
    const dt = document.createElement("dt");
    dt.textContent = row.label;
    const dd = document.createElement("dd");
    dd.textContent = row.text;
    if (row.cls) dd.className = row.cls;
    d.appendChild(dt); d.appendChild(dd);
    el.appendChild(d);
  }
}

function valueClass(text, usd) {
  if (text === "unknown" || text === "Not supported") return "na";
  if (usd > 0) return "up";
  if (usd < 0) return "down";
  return "";
}

function render() {
  const now = new Date();
  const btcTxs = selfBtc ? selfBtc.txs : [];
  report = buildTaxReport({ orders, imports, btcTxs, receiveCost, method, period, now });
  formsReport = buildTaxReport({ orders, imports, btcTxs, receiveCost, method, period: "ytd", now });
  $("tax-method-line").textContent = "Cost basis method in use: " + report.methodLabel + ".";
  const g = report.gain, inc = report.income;
  $("tax-gain-total").textContent = g.totalText;
  $("tax-gain-total").className = "tax-summary-total " + valueClass(g.totalText, g.totalUsd);
  $("tax-income-total").textContent = inc.totalText;
  $("tax-income-total").className = "tax-summary-total " + valueClass(inc.totalText, inc.totalUsd);
  renderBreakdown($("tax-gain-rows"), [
    { label: "Converted crypto", text: g.converted.text, cls: valueClass(g.converted.text, g.converted.usd) },
    { label: "Sold crypto", text: g.sold.text, cls: valueClass(g.sold.text, g.sold.usd) },
    { label: "Spent crypto", text: g.spent.text, cls: valueClass(g.spent.text, g.spent.usd) },
    { label: "Derivatives", text: g.derivatives.text, cls: "na" },
    { label: "Other", text: g.other.text, cls: valueClass(g.other.text, g.other.usd) },
  ]);
  renderBreakdown($("tax-income-rows"), [
    { label: "Airdrops", text: inc.airdrops.text, cls: valueClass(inc.airdrops.text, inc.airdrops.usd) },
    { label: "Rewards", text: inc.rewards.text, cls: valueClass(inc.rewards.text, inc.rewards.usd) },
    { label: "Forks", text: inc.forks.text, cls: valueClass(inc.forks.text, inc.forks.usd) },
  ]);

  const listed = report.rows.filter((r) => !r.skipped || r.source === "imported");
  $("tax-empty").hidden = listed.length > 0;
  $("tax-table-wrap").hidden = listed.length === 0;
  const body = $("tax-body");
  body.textContent = "";
  let incomplete = false;
  for (const r of listed) {
    const tr = document.createElement("tr");
    if (r.source === "imported") tr.classList.add("tax-imported");
    if (r.skipped) tr.classList.add("tax-dup");
    const src = r.source === "imported" ? (r.skipped ? "Imported (already in Wallet)" : "Imported from CoinTracker") : (r.sourceText || "Wallet");
    const cells = [r.dateEt, r.typeLabel, r.amountText, r.proceedsText, r.costBasisText, r.gainText, src];
    cells.forEach((text, i) => {
      const td = document.createElement("td");
      td.textContent = text;
      if (i === 5) td.className = valueClass(text, r.gainUsd != null ? r.gainUsd : r.incomeUsd);
      else if ((i === 3 || i === 4) && text === "unknown") td.className = "na";
      tr.appendChild(td);
    });
    if (r.proceedsText === "unknown" || r.costBasisText === "unknown" || r.gainText === "unknown") incomplete = true;
    body.appendChild(tr);
  }
  $("tax-incomplete").hidden = !incomplete || listed.length === 0;
  const nImp = imports.length;
  $("tax-import-clear").hidden = nImp === 0;
  $("tax-import-status").textContent = nImp ? (nImp + " CoinTracker transaction(s) are included and labeled as imported.") : "You can import a CoinTracker CSV (Date, Received Quantity, Received Currency, Sent Quantity, Sent Currency, Fee Amount, Fee Currency, Tag). It's parsed here and kept for review.";
  renderSelfCustody();
  renderViewOnly(now);
}

const LOT_ORIGIN = { thorchain: "Bought on DigitalAssetPro (THORChain)", deposit: "Received (cost basis unknown)", receive: "Received (price at the receive time)", buy: "Bought on DigitalAssetPro" };

function renderSelfCustody() {
  const sec = $("tax-selfbtc"), body = $("tax-selfbtc-body");
  if (!sec || !body) return;
  if (!selfBtc) { sec.hidden = true; body.replaceChildren(); return; }
  sec.hidden = false;
  if ($("tax-selfbtc-note")) $("tax-selfbtc-note").textContent = SELF_CUSTODY_NOTE;
  body.replaceChildren();
  const box = document.createElement("div");
  box.className = "tax-vo-card";
  const head = document.createElement("div");
  head.className = "tax-vo-head";
  const h = document.createElement("h3"); h.textContent = "Bitcoin";
  const badge = document.createElement("span"); badge.className = "tax-vo-chain"; badge.textContent = "Counts in your totals";
  const addr = document.createElement("div"); addr.className = "tax-vo-addr";
  const code = document.createElement("code"); code.textContent = shortAddr(selfBtc.address); code.title = selfBtc.address;
  const copy = document.createElement("button"); copy.type = "button"; copy.textContent = "Copy";
  copy.addEventListener("click", async () => {
    const ok = await copyText(selfBtc.address);
    copy.textContent = ok ? "Copied" : "Copy failed";
    setTimeout(() => { copy.textContent = "Copy"; }, 1500);
  });
  addr.append(code, copy);
  head.append(h, badge, addr);
  const held = document.createElement("p"); held.className = "tax-vo-meta"; held.textContent = "Held at: " + (selfBtc.heldAt || "Not set");
  const bal = document.createElement("p"); bal.className = "tax-vo-meta";
  bal.textContent = selfBtc.balanceBtc != null ? "Balance: " + String(selfBtc.balanceBtc) + " BTC" + (selfBtc.valueUsd != null ? " (" + moneyText(selfBtc.valueUsd) + ")" : "") : "Balance: —";
  box.append(head, held, bal);
  const lots = ((report && report.lots) || []).filter((l) => l.asset === "BTC" && (l.chain === "bitcoin" || !l.chain));
  const lotsTitle = document.createElement("p"); lotsTitle.className = "tax-vo-mark"; lotsTitle.textContent = "Open Bitcoin lots (your cost-basis method uses these when you sell on DigitalAssetPro)";
  box.appendChild(lotsTitle);
  if (!lots.length) {
    const p = document.createElement("p"); p.className = "sub"; p.textContent = "No Bitcoin lots yet. Bitcoin you buy on DigitalAssetPro will appear here with its cost basis.";
    box.appendChild(p);
  } else {
    const wrap = document.createElement("div"); wrap.className = "tax-scroll";
    const table = document.createElement("table"); table.className = "tax-table";
    table.innerHTML = "<thead><tr><th>Acquired (ET)</th><th>Where from</th><th>Amount</th><th>Cost basis</th></tr></thead>";
    const tb = document.createElement("tbody");
    for (const l of lots) {
      const tr = document.createElement("tr");
      const cost = l.unknown ? "unknown" : moneyText(l.costUsd);
      [l.at ? etDateLabel(l.at) : "unknown", LOT_ORIGIN[l.origin] || "DigitalAssetPro Wallet", String(l.qty) + " BTC", cost].forEach((text, i) => {
        const td = document.createElement("td"); td.textContent = text;
        if (i === 3 && text === "unknown") td.className = "na";
        tr.appendChild(td);
      });
      tb.appendChild(tr);
    }
    table.appendChild(tb); wrap.appendChild(table); box.appendChild(wrap);
  }
  body.appendChild(box);
}

function balText(card) {
  if (card && card.balance && ((card.symbol === "XRP" ? card.balance.xrp : card.balance.btc) != null)) {
    const qty = card.symbol === "XRP" ? card.balance.xrp : card.balance.btc;
    const usd = card.valueUsd != null ? " (" + moneyText(card.valueUsd) + ")" : "";
    const lab = card.balanceLabel ? " · " + card.balanceLabel : "";
    return "Balance: " + String(qty) + " " + card.symbol + usd + lab;
  }
  if (card && (card.memo || card.balanceHeldElsewhere)) {
    const place = (card.heldAt && String(card.heldAt).trim()) || "Coinbase";
    return card.balanceNote || ("Balance held at " + place + "; view it there");
  }
  if (!card || !card.balance) return "Balance: —";
  const qty = card.symbol === "XRP" ? card.balance.xrp : card.balance.btc;
  const q = qty != null ? String(qty) : "—";
  const usd = card.valueUsd != null ? " (" + moneyText(card.valueUsd) + ")" : "";
  return "Balance: " + q + " " + card.symbol + usd;
}

function renderViewOnly(now) {
  const list = $("tax-viewonly-list"), empty = $("tax-viewonly-empty");
  if (!list || !empty) return;
  viewCards = viewWallets.map((w) => viewOnlyCard(w, { period, now }));
  if (!viewCards.length) {
    empty.hidden = false;
    list.hidden = true;
    list.replaceChildren();
    return;
  }
  empty.hidden = true;
  list.hidden = false;
  list.replaceChildren();
  viewCards.forEach((card, idx) => {
    const box = document.createElement("div");
    box.className = "tax-vo-card";
    const head = document.createElement("div");
    head.className = "tax-vo-head";
    const h = document.createElement("h3"); h.textContent = card.chainLabel;
    const badge = document.createElement("span"); badge.className = "tax-vo-chain"; badge.textContent = card.chainLabel;
    const addr = document.createElement("div"); addr.className = "tax-vo-addr";
    const code = document.createElement("code"); code.textContent = shortAddr(card.address); code.title = card.address;
    const copy = document.createElement("button"); copy.type = "button"; copy.textContent = "Copy";
    copy.addEventListener("click", async () => {
      const ok = await copyText(card.address);
      copy.textContent = ok ? "Copied" : "Copy failed";
      setTimeout(() => { copy.textContent = "Copy"; }, 1500);
    });
    addr.append(code, copy);
    head.append(h, badge, addr);
    const held = document.createElement("p"); held.className = "tax-vo-meta"; held.textContent = "Held at: " + card.heldAtLabel;
    const bal = document.createElement("p"); bal.className = "tax-vo-meta"; bal.textContent = balText(card);
    const mark = document.createElement("p"); mark.className = "tax-vo-mark"; mark.textContent = VIEW_ONLY_MARK;
    box.append(head, held, bal, mark);
    const wrap = document.createElement("div"); wrap.className = "tax-scroll";
    if (!card.rows.length) {
      const p = document.createElement("p"); p.className = "sub"; p.textContent = "No activity in this period.";
      box.append(p);
    } else {
      const table = document.createElement("table"); table.className = "tax-table";
      table.innerHTML = "<thead><tr><th>Date (ET)</th><th>Type</th><th>Amount</th><th>Proceeds or income</th><th>Cost basis</th><th>Gain or income</th></tr></thead>";
      const tb = document.createElement("tbody");
      for (const r of card.rows) {
        const tr = document.createElement("tr");
        [r.dateEt, r.typeLabel, r.amountText, r.proceedsText, r.costBasisText, r.gainText].forEach((text) => {
          const td = document.createElement("td"); td.textContent = text; tr.appendChild(td);
        });
        tb.appendChild(tr);
      }
      table.appendChild(tb);
      wrap.appendChild(table);
      box.appendChild(wrap);
    }
    const actions = document.createElement("div"); actions.className = "tax-vo-actions";
    const btn = document.createElement("button"); btn.type = "button"; btn.className = "btn-ghost"; btn.textContent = "Download view-only CSV";
    btn.addEventListener("click", () => {
      const csv = turboTaxCsvFromViewOnly([card]);
      const year = (formsReport || report || {}).year || new Date().getFullYear();
      saveCsv(csv, "digitalassetpro-viewonly-" + (card.symbol || "watch").toLowerCase() + "-" + year + ".csv");
    });
    actions.appendChild(btn);
    box.appendChild(actions);
    list.appendChild(box);
  });
}

