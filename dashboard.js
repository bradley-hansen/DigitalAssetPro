// AI Invest dashboard. Protected: signed-out visitors are sent to signin.html.
// Stock watchlist, chart and AI chat are clearly-labeled SAMPLE data. Crypto watchlist prices are live
// indicative USD quotes (Coinbase, CoinGecko fallback) — not Robinhood prices.
// Balance comes from the Robinhood MCP snapshot; the Trade ticket only queues orders that wait for approval in the Grok Bot chat.
import { watchUser, signOutUser } from "./auth.js?v=19";
import { requireSecondFactor, mfaHeaders, bounceAllowed } from "./twofa.js?v=19";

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

/* ------------------------------ sample data ------------------------------ */
// Deterministic pseudo-random so the sample charts look the same every visit.
function rng(seed) { let s = seed; return () => (s = (s * 16807) % 2147483647) / 2147483647; }

const STOCKS = [
  { sym: "AAPL",  name: "Apple Inc.",        price: 296.85, chg: 1.8,  rec: "BUY",  seed: 11 },
  { sym: "NVDA",  name: "NVIDIA Corp.",      price: 392.00, chg: 2.4,  rec: "BUY",  seed: 23 },
  { sym: "MSFT",  name: "Microsoft Corp.",   price: 134.75, chg: 0.9,  rec: "BUY",  seed: 37 },
  { sym: "AMZN",  name: "Amazon.com Inc.",   price: 275.90, chg: 1.2,  rec: "BUY",  seed: 41 },
  { sym: "GOOGL", name: "Alphabet Inc.",     price: 181.40, chg: 0.4,  rec: "HOLD", seed: 53 },
  { sym: "META",  name: "Meta Platforms",    price: 612.10, chg: -0.7, rec: "HOLD", seed: 67 },
  { sym: "TSLA",  name: "Tesla Inc.",        price: 248.30, chg: -3.9, rec: "SELL", seed: 79 },
];

STOCKS.forEach((s) => {
  const r = rng(s.seed);
  const pts = [];
  let v = 50;
  const drift = s.chg >= 0 ? 0.9 : -0.9;
  for (let i = 0; i < 24; i++) { v += (r() - 0.5) * 8 + drift; pts.push(v); }
  s.spark = pts;
});

const CHAT_SEED = [
  { who: "ai", text: "AI recommendation: Hold AAPL, Sell TSLA", meta: "sample" },
  { who: "ai", text: "AI auto-optimized portfolio", meta: "2 hours ago · sample" },
];

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug"];
// Sample balance history (Jan..Jun) and AI predicted growth (Jun..Aug).
const HIST_X = [0, 0.6, 1.2, 2.2, 3.4, 4.5, 4.8, 5];            // month positions (0 = Jan)
const HIST_V = [4000, 33000, 38000, 62000, 88000, 108000, 128000, 142508.32];
const PRED_HI = [[5, 142508.32], [6, 168000], [7, 192000]];
const PRED_LO = [[5, 142508.32], [6, 151000], [7, 161000]];

/* ------------------------------ helpers ------------------------------ */
const money = (n) => "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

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

function renderRows(filter = "") {
  const q = filter.trim().toLowerCase();
  const list = STOCKS.filter((s) => !q || s.sym.toLowerCase().includes(q) || s.name.toLowerCase().includes(q));
  const box = $("rows");
  box.innerHTML = "";
  if (!list.length) {
    const e = document.createElement("div");
    e.className = "empty";
    e.textContent = "No sample stocks match your search.";
    box.appendChild(e);
    return;
  }
  list.forEach((s) => {
    const up = s.chg >= 0;
    const row = document.createElement("div");
    row.className = "row";
    row.innerHTML = `
      <div class="row-main">
        <div class="sym"><span class="ico">${s.sym.slice(0, 2)}</span><div><b>${s.sym}</b><small>${s.name}</small></div></div>
        <div class="price">${money(s.price)}<small class="${up ? "up" : "down"}">${up ? "▲" : "▼"} ${Math.abs(s.chg).toFixed(1)}%</small></div>
        <div>${sparkSvg(s.spark, up)}</div>
      </div>
      <div class="row-actions">
        <button class="buy" type="button" data-act="buy" data-sym="${s.sym}">Buy</button>
        <button class="sell" type="button" data-act="sell" data-sym="${s.sym}">Sell</button>
        <span class="badge ${s.rec}">AI recommendation: ${s.rec}</span>
      </div>`;
    box.appendChild(row);
  });
}

function simulateOrder(act, sym) {
  const s = STOCKS.find((x) => x.sym === sym);
  if (!s) return;
  const verb = act === "buy" ? "Buy" : "Sell"; // legacy demo helper (unused; watchlist buttons now prefill the Trade ticket)
  const msg = `Simulated order: ${verb} 1 ${sym} @ ${money(s.price)} (demo only, no real trade)`;
  addMsg(msg, "ai", "sample · not sent to any broker");
  toast(msg);
}

/* ------------------------------ AI chat (canned, sample) ------------------------------ */
function aiReply(q) {
  const t = q.toLowerCase();
  const sym = STOCKS.find((s) => t.includes(s.sym.toLowerCase()));
  if (/risk|safer|conservative/.test(t)) return "Sample reply: I'd lower risk by trimming high-volatility names (e.g. TSLA) and holding more quality compounders like AAPL and MSFT.";
  if (/aggress|growth|more risk/.test(t)) return "Sample reply: For more growth I'd tilt toward NVDA and AMZN, sized so no single position exceeds ~20% of the portfolio.";
  if (sym && /buy/.test(t)) return `Sample reply: ${sym.sym} is rated ${sym.rec} in this demo. Use the Buy button to open a real order request (it waits for your approval in the Grok Bot chat).`;
  if (sym && /sell/.test(t)) return `Sample reply: ${sym.sym} is rated ${sym.rec} in this demo. Use the Sell button to open a real order request (it waits for your approval in the Grok Bot chat).`;
  if (sym) return `Sample reply: ${sym.sym} (${sym.name}) is currently rated ${sym.rec} in this demo.`;
  return "Sample reply: try “adjust risk”, “buy NVDA” or “sell TSLA”. Real AI analysis isn't connected yet.";
}

/* ------------------------------ growth chart ------------------------------ */
function drawChart() {
  const svg = $("growth-chart");
  const W = 640, H = 300, L = 56, R = 14, T = 12, B = 28;
  const xMax = 7, yMax = 200000;
  const X = (m) => L + (m / xMax) * (W - L - R);
  const Y = (v) => T + (1 - v / yMax) * (H - T - B);
  const line = (pts) => pts.map((p, i) => `${i ? "L" : "M"}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join(" ");
  const hist = HIST_X.map((x, i) => [x, HIST_V[i]]);
  const areaPath = line(hist) + ` L${X(5)},${Y(0)} L${X(0)},${Y(0)} Z`;

  let g = "";
  for (let v = 0; v <= yMax; v += 50000) {
    g += `<line x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}" stroke="#223756" stroke-dasharray="4 4"/>` +
         `<text x="${L - 8}" y="${Y(v) + 4}" fill="#8a9bb5" font-size="11" text-anchor="end">$${v.toLocaleString("en-US")}</text>`;
  }
  MONTHS.forEach((m, i) => {
    g += `<text x="${X(i)}" y="${H - 8}" fill="#8a9bb5" font-size="11" text-anchor="middle">${m}</text>`;
  });
  svg.innerHTML = `
    <defs><linearGradient id="ag" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#22e3a0" stop-opacity=".55"/><stop offset="1" stop-color="#22e3a0" stop-opacity="0"/></linearGradient></defs>
    ${g}
    <path d="${areaPath}" fill="url(#ag)"/>
    <path d="${line(hist)}" fill="none" stroke="#22e3a0" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/>
    <path d="${line(PRED_HI)}" fill="none" stroke="#38bdf8" stroke-width="2" stroke-dasharray="3 4"/>
    <path d="${line(PRED_LO)}" fill="none" stroke="#22e3a0" stroke-width="2" stroke-dasharray="3 4"/>
    <circle id="hover-dot" r="6" fill="#0e1a2f" stroke="#fff" stroke-width="2" cx="${X(5)}" cy="${Y(142508.32)}" visibility="hidden"/>`;

  const tip = $("tip"), dot = svg.querySelector("#hover-dot"), box = $("chart-box");
  function valueAt(m) {
    for (let i = 1; i < HIST_X.length; i++) {
      if (m <= HIST_X[i]) {
        const f = (m - HIST_X[i - 1]) / (HIST_X[i] - HIST_X[i - 1] || 1);
        return HIST_V[i - 1] + f * (HIST_V[i] - HIST_V[i - 1]);
      }
    }
    return HIST_V[HIST_V.length - 1];
  }
  function move(ev) {
    const rect = svg.getBoundingClientRect();
    const px = ((ev.clientX - rect.left) / rect.width) * W;
    const m = Math.max(0, Math.min(5, ((px - L) / (W - L - R)) * xMax));
    const v = valueAt(m);
    dot.setAttribute("cx", X(m)); dot.setAttribute("cy", Y(v)); dot.setAttribute("visibility", "visible");
    tip.hidden = false;
    tip.innerHTML = `Balance (sample)<br><b>${money(v)}</b>`;
    tip.style.left = (X(m) / W) * rect.width + "px";
    tip.style.top = (Y(v) / H) * rect.height + "px";
  }
  function leave() { tip.hidden = true; dot.setAttribute("visibility", "hidden"); }
  svg.addEventListener("pointermove", move);
  svg.addEventListener("pointerdown", move);
  svg.addEventListener("pointerleave", leave);
  box.addEventListener("pointercancel", leave);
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
  $("balance").textContent = "—";
  $("available").textContent = "—";
  $("balance-status").textContent = msg || "Not synced yet";
  $("balance-status").classList.add("err");
  $("balance-updated").textContent = "";
  $("holdings").hidden = true;
  $("holdings").innerHTML = "";
}

async function loadBalance() {
  showNotSynced("Loading…");
  $("balance-status").classList.remove("err");
  if (!currentUser || !currentUser.getIdToken) return showNotSynced("Not synced yet");
  try {
    const headers = mfaHeaders(currentUser.uid, await currentUser.getIdToken());
    const r = await fetch(API + "/rh/balance", { headers });
    if (r.status === 401) {
      const e = await r.json().catch(() => ({}));
      if (e.error === "mfa_required") {
        if (bounceAllowed()) { window.location.replace("signin.html?mfa=1&next=dashboard.html"); return; }
        return showNotSynced("Two-factor check failed. Sign out and sign back in.");
      }
    }
    if (r.status === 404 || r.status === 401 || r.status === 403) return showNotSynced("Not synced yet");
    if (!r.ok) return showNotSynced("Couldn't load your Robinhood balance.");
    const data = await r.json();
    $("balance").textContent = money(Number(data.total) || 0);
    $("available").textContent = money(Number(data.buyingPower) || 0);
    $("balance-status").textContent = "Robinhood MCP account";
    $("balance-status").classList.remove("err");
    $("balance-updated").textContent = data.asOf ? formatEt(data.asOf) : "";
    const list = $("holdings");
    list.replaceChildren();
    const holdings = Array.isArray(data.holdings) ? data.holdings : [];
    if (!holdings.length) {
      list.hidden = true;
      return;
    }
    holdings.forEach((h) => {
      const li = document.createElement("li");
      const left = document.createElement("span");
      const sym = document.createElement("span");
      sym.className = "sym";
      sym.textContent = String(h.symbol || "");
      const qty = document.createElement("span");
      qty.className = "qty";
      qty.textContent = ` ${h.qty} sh`;
      left.append(sym, qty);
      const right = document.createElement("span");
      const val = document.createElement("span");
      val.textContent = money(Number(h.value) || 0);
      right.append(val);
      const chg = Number(h.dayChange) || 0;
      if (chg !== 0) {
        const c2 = document.createElement("small");
        c2.className = chg >= 0 ? "up" : "down";
        c2.textContent = ` ${chg >= 0 ? "+" : "−"}${money(Math.abs(chg))}`;
        right.append(c2);
      }
      li.append(left, right);
      list.appendChild(li);
    });
    list.hidden = false;
  } catch {
    showNotSynced("Couldn't load your Robinhood balance.");
  }
}

/* ------------------------------ init ------------------------------ */
function init() {
  syncTopbarOffset();
  window.addEventListener("resize", syncTopbarOffset);
  loadBalance();
  initTrading();
  initWatchlist();
  CHAT_SEED.forEach((m) => addMsg(m.text, m.who, m.meta));
  renderWatch();
  drawChart();

  $("search").addEventListener("input", (e) => renderWatch(e.target.value));
  $("rows").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-act]");
    if (b) prefillTicket(b.dataset.act, b.dataset.sym, b.dataset.asset);
  });
  $("ask-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const q = $("ask-input").value.trim();
    if (!q) return;
    addMsg(q, "me");
    $("ask-input").value = "";
    setTimeout(() => addMsg(aiReply(q), "ai", "sample"), 350);
  });

  // AI Auto-Trader toggle (UI preference only; remembered in this browser)
  const toggle = $("auto-toggle");
  const saved = localStorage.getItem("aiinvest.autotrader");
  const apply = (on) => {
    toggle.setAttribute("aria-checked", String(on));
    $("status-text").textContent = on ? "ACTIVE" : "PAUSED";
    $("status-pill").classList.toggle("off", !on);
    $("auto-note").textContent = on ? "Simulated — no real orders are sent" : "Paused — AI will not simulate trades";
  };
  apply(saved === null ? true : saved === "1");
  toggle.addEventListener("click", () => {
    const on = toggle.getAttribute("aria-checked") !== "true";
    localStorage.setItem("aiinvest.autotrader", on ? "1" : "0");
    apply(on);
    toast(on ? "AI Auto-Trader ON (simulated)" : "AI Auto-Trader OFF");
  });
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

function renderOrders(list) {
  const ul = $("orders-list");
  ul.replaceChildren();
  if (!list.length) { $("orders-status").textContent = "No orders yet. Use the Trade ticket to request one."; return; }
  $("orders-status").textContent = "";
  list.slice(0, 30).forEach((o) => {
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
    const right = document.createElement("div");
    right.className = "o-right";
    const [label, cls] = STATUS_LABEL[o.status] || [o.status, "off"];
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
    if (o.filledQty != null) bits.push(`Filled ${o.filledQty}${o.avgPrice != null ? " @ " + money(Number(o.avgPrice)) : ""}`);
    if (o.message) bits.push(o.message);
    if (o.note) bits.push("Note: " + o.note);
    meta.textContent = bits.filter(Boolean).join(" · ");
    li.append(main, right, meta);
    ul.append(li);
  });
}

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

async function loadCryptoQuotes() {
  if (cryptoInflight) return cryptoInflight;
  const run = (async () => {
    const next = {};
    await Promise.all(COINS.map(async (c) => {
      try {
        const stats = await getJson(`${CB_API}/products/${encodeURIComponent(c.sym)}-USD/stats`);
        const last = Number(stats && stats.last);
        const open = Number(stats && stats.open);
        if (!Number.isFinite(last) || last <= 0) throw new Error("bad stats");
        const chg = Number.isFinite(open) && open > 0 ? ((last - open) / open) * 100 : null;
        next[c.sym] = { price: last, chg, spark: null };
      } catch {
        next[c.sym] = { error: true };
      }
    }));
    const end = Math.floor(Date.now() / 1000);
    const start = end - 24 * 3600;
    await Promise.all(COINS.map(async (c) => {
      if (next[c.sym].error) return;
      try {
        const candles = await getJson(`${CB_API}/products/${encodeURIComponent(c.sym)}-USD/candles?granularity=3600&start=${start}&end=${end}`);
        if (Array.isArray(candles) && candles.length >= 2) {
          const pts = candles.slice().sort((a, b) => a[0] - b[0]).map((x) => Number(x[4])).filter(Number.isFinite);
          if (pts.length >= 2) next[c.sym].spark = pts;
        }
      } catch { /* price still stands without a spark */ }
    }));
    const missing = COINS.filter((c) => next[c.sym] && next[c.sym].error);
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

function renderCryptoRows(filter = "") {
  const q = (filter == null ? $("search").value : filter).trim().toLowerCase();
  const list = COINS.filter((c) => !q || c.sym.toLowerCase().includes(q) || c.name.toLowerCase().includes(q));
  const box = $("rows");
  box.replaceChildren();
  if (!list.length) {
    const e = document.createElement("div");
    e.className = "empty";
    e.textContent = "No coins match your search.";
    box.appendChild(e);
    return;
  }
  const loaded = !!cryptoQuotes.at;
  if (!loaded) {
    const e = document.createElement("div");
    e.className = "empty";
    e.textContent = "Loading live prices…";
    box.appendChild(e);
    return;
  }
  list.forEach((c) => {
    const qte = cryptoQuotes[c.sym] || { error: true };
    const ok = !qte.error && Number.isFinite(qte.price);
    const up = ok && qte.chg != null ? qte.chg >= 0 : null;
    const row = document.createElement("div");
    row.className = "row";
    const main = document.createElement("div");
    main.className = "row-main";
    const sym = document.createElement("div");
    sym.className = "sym";
    const ico = document.createElement("span");
    ico.className = "ico";
    ico.textContent = c.sym.slice(0, 2);
    const ident = document.createElement("div");
    const b = document.createElement("b");
    b.textContent = c.sym;
    const sm = document.createElement("small");
    sm.textContent = c.name;
    ident.append(b, sm);
    sym.append(ico, ident);
    const price = document.createElement("div");
    price.className = "price";
    if (ok) {
      price.append(document.createTextNode(moneyCrypto(qte.price)));
      if (qte.chg != null && Number.isFinite(qte.chg)) {
        const ch = document.createElement("small");
        ch.className = up ? "up" : "down";
        ch.textContent = `${up ? "▲" : "▼"} ${Math.abs(qte.chg).toFixed(1)}%`;
        price.append(ch);
      }
    } else {
      price.append(document.createTextNode("—"));
      const ch = document.createElement("small");
      ch.className = "unavail";
      ch.textContent = "Price unavailable";
      price.append(ch);
    }
    const spark = document.createElement("div");
    if (ok && qte.spark && qte.spark.length >= 2) {
      spark.innerHTML = sparkSvg(qte.spark, up !== false);
    }
    main.append(sym, price, spark);
    const actions = document.createElement("div");
    actions.className = "row-actions";
    const buy = document.createElement("button");
    buy.className = "buy"; buy.type = "button"; buy.dataset.act = "buy"; buy.dataset.sym = c.sym; buy.dataset.asset = "crypto"; buy.textContent = "Buy";
    const sell = document.createElement("button");
    sell.className = "sell"; sell.type = "button"; sell.dataset.act = "sell"; sell.dataset.sym = c.sym; sell.dataset.asset = "crypto"; sell.textContent = "Sell";
    const badge = document.createElement("span");
    badge.className = "badge soon";
    badge.textContent = "AI call coming soon";
    actions.append(buy, sell, badge);
    row.append(main, actions);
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
  $("watch-note").textContent = watchTab === "crypto"
    ? "Live indicative USD prices from Coinbase (CoinGecko fallback). Not Robinhood's price — that's used at order time."
    : "Sample prices and AI ratings. Not live market data.";
  $("search").placeholder = watchTab === "crypto" ? "Search coins…" : "Search to find stocks…";
  $("search").setAttribute("aria-label", watchTab === "crypto" ? "Search coins" : "Search stocks");
  renderWatch();
  if (watchTab === "crypto") loadCryptoQuotes();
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
