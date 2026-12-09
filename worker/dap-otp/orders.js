// Order queue for DigitalAssetPro (KV only). Nothing here talks to Robinhood.
// Approval paths: a chat yes (the bot sets status), or a website approval with the owner's 2FA code (approvals.js writes order.approval).
// Orders wait as "awaiting_approval" until Bradley approves them in the Grok Bot chat;
// the bot then places them through the Robinhood MCP and reports status back here.
//
// User (Firebase ID token, owner allowlist, 2FA session or trusted device):
//   POST /orders               {assetClass, side, symbol, amountType, amount, orderType, limitPrice?, note?}
//   GET  /orders               recent orders, newest first
//   POST /orders/:id/cancel    only while awaiting_approval -> canceled_by_user
// Bot (Authorization: Bearer DAP_SYNC_TOKEN):
//   POST /bot/orders                 same body, source "bot"
//   GET  /bot/orders?status=...      filter by status (default: all recent)
//   POST /bot/orders/:id/status      {status, robinhoodOrderId?, filledQty?, avgPrice?, message?}
// Optional secrets: DAP_ORDER_WEBHOOK_URL, DAP_ORDER_WEBHOOK_SECRET (best-effort POST on dashboard + gemini orders).
//   GET  /bot/webhook-secret        one-time plaintext pickup of DAP_ORDER_WEBHOOK_SECRET (then 410)

import { markApprovalUsed } from "./approval-core.js";

const LIST_KEY = "orders:list";
const MAX_KEEP = 200;
const MAX_DOLLARS = 10000;
const MAX_QTY = 1000000;
// Robinhood crypto market buys can hold ~1% extra (not a fee). Used for dashboard max-buy checks only.
export const CRYPTO_BUY_BUFFER = 1.01;
const RH_SNAP_KEY = "rh:snapshot";

export function floorCents(n) {
  const x = Number(n);
  if (!Number.isFinite(x)) return null;
  return Math.floor((x + 1e-9) * 100) / 100;
}

/** Max dollar buy that should clear with current buying power. Stocks: BP; crypto: floor(BP / 1.01) to the cent. */
export function maxBuyUsd(buyingPower, assetClass) {
  const bp = Number(buyingPower);
  if (!Number.isFinite(bp) || bp < 0) return null;
  if (String(assetClass).toLowerCase() === "crypto") return floorCents(bp / CRYPTO_BUY_BUFFER);
  return floorCents(bp);
}

export async function buyingPowerFromSnap(env) {
  try {
    const snap = JSON.parse((await env.OTP_KV.get(RH_SNAP_KEY, { cacheTtl: 30 })) || "null");
    if (!snap || !Number.isFinite(Number(snap.buyingPower))) return null;
    return Number(snap.buyingPower);
  } catch {
    return null;
  }
}

const BOT_STATUSES = ["approved", "awaiting_robinhood_app", "placed", "filled", "partially_filled", "rejected", "declined", "failed", "canceled"];
export const FINAL_STATUSES = ["filled", "rejected", "declined", "failed", "canceled", "canceled_by_user"];

function round(n, dp) { const f = 10 ** dp; return Math.round(n * f) / f; }
function decimals(n) { const s = String(n); const i = s.indexOf("."); return i < 0 ? 0 : s.length - i - 1; }

// Returns {order} or {error}
export function validateOrder(b, now = new Date()) {
  if (!b || typeof b !== "object") return { error: "bad_body" };
  const assetClass = b.assetClass === undefined || b.assetClass === "" ? "stock" : String(b.assetClass).toLowerCase();
  if (assetClass !== "stock" && assetClass !== "crypto") return { error: "invalid_asset_class" };
  const side = String(b.side || "").toLowerCase();
  if (side !== "buy" && side !== "sell") return { error: "invalid_side" };
  let symbol = String(b.symbol || "").trim().toUpperCase();
  if (assetClass === "crypto") symbol = symbol.replace(/-USD$/, "");
  const symOk = assetClass === "stock" ? /^[A-Z]{1,5}(\.[A-Z]{1,2})?$/.test(symbol) : /^[A-Z0-9]{2,10}$/.test(symbol);
  if (!symOk) return { error: "invalid_symbol" };
  const amountType = String(b.amountType || "").toLowerCase();
  if (amountType !== "dollars" && amountType !== "shares") return { error: "invalid_amount_type" };
  const amount = Number(b.amount);
  if (!Number.isFinite(amount) || amount <= 0) return { error: "invalid_amount" };
  const orderType = String(b.orderType || "market").toLowerCase();
  if (orderType !== "market" && orderType !== "limit") return { error: "invalid_order_type" };
  let limitPrice = null;
  if (orderType === "limit") {
    limitPrice = Number(b.limitPrice);
    if (!Number.isFinite(limitPrice) || limitPrice <= 0 || limitPrice > 10000000) return { error: "invalid_limit_price" };
    if (decimals(b.limitPrice) > 8) return { error: "invalid_limit_price" };
  }
  if (amountType === "dollars") {
    if (amount < 1) return { error: "amount_too_small", min: 1 };
    if (amount > MAX_DOLLARS) return { error: "amount_too_large", max: MAX_DOLLARS };
    if (decimals(b.amount) > 2) return { error: "invalid_amount" };
    // Robinhood: stock dollar-amount orders must be market (crypto allows dollar limit orders).
    if (assetClass === "stock" && orderType !== "market") return { error: "stock_dollar_orders_market_only" };
  } else {
    if (amount > MAX_QTY) return { error: "amount_too_large" };
    if (decimals(b.amount) > (assetClass === "crypto" ? 8 : 6)) return { error: "too_many_decimals" };
    // Robinhood: stock limit orders take whole shares only.
    if (assetClass === "stock" && orderType === "limit" && !Number.isInteger(amount)) return { error: "stock_limit_whole_shares" };
    if (orderType === "limit" && amount * limitPrice > MAX_DOLLARS) return { error: "amount_too_large", max: MAX_DOLLARS };
  }
  const note = b.note ? String(b.note).replace(/[\u0000-\u001f]/g, " ").slice(0, 280) : "";
  // Extended hours (Robinhood MCP market_hours "extended_hours": premarket 4:00-9:30 AM ET, after hours 4:00-8:00 PM ET).
  // Stocks only, LIMIT orders only with a limit price (whole shares, enforced above). Anything else is regular_hours (omitted).
  const mh = b.marketHours == null || b.marketHours === "" ? (b.extendedHours === true ? "extended_hours" : "regular_hours") : String(b.marketHours).toLowerCase();
  if (mh !== "regular_hours" && mh !== "extended_hours") return { error: "invalid_market_hours" };
  if (mh === "extended_hours") {
    if (assetClass !== "stock") return { error: "extended_hours_stocks_only" };
    if (orderType !== "limit" || !(limitPrice > 0)) return { error: "extended_hours_limit_only" };
    if (isWeekendET(now)) return { error: "extended_hours_closed" };
  }
  return { order: { assetClass, side, symbol, amountType, amount, orderType, limitPrice, ...(mh === "extended_hours" ? { marketHours: "extended_hours" } : {}), note } };
}

// Premarket/after-hours only exist Monday to Friday (holidays are not checked here; Robinhood rejects those).
export function isWeekendET(d) {
  const wd = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short" }).format(d);
  return wd === "Sat" || wd === "Sun";
}

function newId() {
  const a = new Uint8Array(6); crypto.getRandomValues(a);
  return "ord_" + Date.now().toString(36) + [...a].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export async function loadList(env) {
  const raw = await env.OTP_KV.get(LIST_KEY);
  try { const l = raw ? JSON.parse(raw) : []; return Array.isArray(l) ? l : []; } catch { return []; }
}
export async function saveList(env, list) {
  // keep newest first; drop oldest finished orders beyond MAX_KEEP
  list.sort((a, b) => (b.createdAt < a.createdAt ? -1 : b.createdAt > a.createdAt ? 1 : 0));
  await env.OTP_KV.put(LIST_KEY, JSON.stringify(list.slice(0, MAX_KEEP)));
}

export async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

// Signed POST to DAP_ORDER_WEBHOOK_URL. Returns HTTP status (0 on network failure, null when no webhook is configured).
// Order and balance-refresh events share this so the signature scheme stays identical (t=<unix>,v1=<hmac-sha256 of "t.body">).
export async function postSignedWebhook(env, body) {
  if (!env.DAP_ORDER_WEBHOOK_URL) return null;
  const payload = JSON.stringify(body);
  const headers = { "Content-Type": "application/json", "User-Agent": "dap-otp-orders" };
  if (env.DAP_ORDER_WEBHOOK_SECRET) {
    const t = Math.floor(Date.now() / 1000);
    const v1 = await hmacHex(env.DAP_ORDER_WEBHOOK_SECRET, `${t}.${payload}`);
    headers["X-DAP-Webhook-Signature"] = `t=${t},v1=${v1}`;
  }
  try {
    const r = await fetch(env.DAP_ORDER_WEBHOOK_URL, { method: "POST", headers, body: payload });
    if (!r.ok) console.error("order webhook", r.status);
    return r.status;
  } catch (e) { console.error("order webhook failed", String(e && e.message || e)); return 0; }
}

// Order-created payload is unchanged: event, orderId, source, sizes, etc. (no type: balance_refresh).
export async function notifyWebhook(env, order) {
  if (!env.DAP_ORDER_WEBHOOK_URL) return null;
  return postSignedWebhook(env, {
    event: "order.created", orderId: order.id, source: order.source, assetClass: order.assetClass,
    side: order.side, symbol: order.symbol, amount: order.amount, amountType: order.amountType,
    amountUsd: order.amountType === "dollars" ? order.amount : null,
    quantity: order.amountType === "shares" ? order.amount : null,
    orderType: order.orderType, limitPrice: order.limitPrice,
    rationale: order.note || "", runId: order.runId || null, model: order.model || null,
    timeInForce: order.timeInForce || null, quote: order.quote || null,
    marketHours: order.marketHours || "regular_hours",
    status: order.status, createdAt: order.createdAt,
  });
}

// Wakes the order-request routine to pull MCP ••6892 read-only and push a new snapshot. Never places an order.
export async function notifyBalanceRefresh(env, { requestId, requestedAt }) {
  if (!env.DAP_ORDER_WEBHOOK_URL) return null;
  return postSignedWebhook(env, { type: "balance_refresh", requestId, requestedAt });
}

export const WEBHOOK_SECRET_KV = "cfg:order-webhook-secret-once";

// One-time plaintext pickup for the box. Returns the KV copy, then deletes it.
export async function pickupWebhookSecret(env, cors) {
  const raw = await env.OTP_KV.get(WEBHOOK_SECRET_KV);
  if (!raw) return new Response("gone", { status: 410, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...cors } });
  await env.OTP_KV.delete(WEBHOOK_SECRET_KV);
  return new Response(raw, { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...cors } });
}

function publicOrder(o) { return o; }

export function createOrders(deps) {
  const { json, rateLimit, onStatus } = deps;   // onStatus(env, order): lets the Gemini guard release/settle reserved spend

  // Shared queue-insert used by the HTTP routes and by ai.js. Returns {order} or {error, status, ...}.
  // extra: {runId, model, note} for Gemini orders. Never talks to Robinhood.
  async function enqueue(env, body, source, ctx, extra) {
    const v = validateOrder(body);
    if (!v.error && v.order.marketHours && source === "gemini") return { error: "auto_trader_no_extended_hours", status: 400 };
    if (v.error) return { error: v.error, status: 400, ...(v.max ? { max: v.max } : {}), ...(v.min ? { min: v.min } : {}) };
    // Manual dashboard buys only: reject amounts that will not clear, including the ~1% crypto market-buy hold.
    // Gemini limits (maxOrderUsd, maxDailyUsd, cashReserveUsd, ...) stay in ai.js; dashboard orders are not held to the cash reserve.
    if (source === "dashboard" && v.order.side === "buy" && v.order.amountType === "dollars") {
      const bp = await buyingPowerFromSnap(env);
      if (bp != null) {
        const max = maxBuyUsd(bp, v.order.assetClass);
        if (max != null && v.order.amount > max) {
          return { error: "exceeds_buying_power", status: 400, max, buyingPower: bp };
        }
      }
    }
    const now = new Date().toISOString();
    const order = { id: newId(), createdAt: now, updatedAt: now, source, ...v.order, status: "awaiting_approval",
      ...(extra && extra.runId ? { runId: String(extra.runId).slice(0, 64) } : {}),
      ...(extra && extra.model ? { model: String(extra.model).slice(0, 60) } : {}),
      ...(extra && extra.timeInForce ? { timeInForce: String(extra.timeInForce).slice(0, 8) } : {}),
      ...(extra && extra.quote ? { quote: extra.quote } : {}),
      robinhoodOrderId: null, filledQty: null, avgPrice: null, message: "", history: [{ status: "awaiting_approval", at: now }] };
    const list = await loadList(env);
    const open = list.filter((o) => o.status === "awaiting_approval").length;
    if (open >= 25) return { error: "too_many_pending", status: 429 };
    list.unshift(order);
    await saveList(env, list);
    let webhook = null;
    if ((source === "dashboard" || source === "gemini") && env.DAP_ORDER_WEBHOOK_URL) {
      const p = (async () => {
        const st = await notifyWebhook(env, order);
        try {
          const l2 = await loadList(env);
          const o2 = l2.find((x) => x.id === order.id);
          if (o2) { o2.webhook = { at: new Date().toISOString(), status: st }; await saveList(env, l2); }
        } catch (_) { /* best effort */ }
        return st;
      })();
      if (source === "gemini") webhook = await p;          // AI orders: wait so the run log can say whether the bot was woken
      else if (ctx && ctx.waitUntil) ctx.waitUntil(p); else await p;
    }
    return { order: publicOrder(order), webhook };
  }

  async function create(env, body, source, ctx, cors) {
    const r = await enqueue(env, body, source, ctx, null);
    if (r.error) { const { status, ...rest } = r; return json(rest, status, cors); }
    return json({ ok: true, order: r.order }, 201, cors);
  }

  async function list(env, status, cors) {
    let l = await loadList(env);
    if (status) {
      const want = String(status).split(",").map((s) => s.trim()).filter(Boolean);
      l = l.filter((o) => want.includes(o.status));
    }
    return json({ orders: l.slice(0, 100).map(publicOrder) }, 200, cors);
  }

  async function userCancel(env, id, cors) {
    const l = await loadList(env);
    const o = l.find((x) => x.id === id);
    if (!o) return json({ error: "not_found" }, 404, cors);
    if (o.status !== "awaiting_approval") return json({ error: "not_cancelable", status: o.status }, 409, cors);
    const now = new Date().toISOString();
    o.status = "canceled_by_user"; o.updatedAt = now;
    o.history = [...(o.history || []), { status: o.status, at: now }].slice(-20);
    await saveList(env, l);
    if (onStatus) await onStatus(env, o);
    return json({ ok: true, order: publicOrder(o) }, 200, cors);
  }

  async function botStatus(env, id, body, cors) {
    const status = String((body && body.status) || "").toLowerCase();
    if (!BOT_STATUSES.includes(status)) return json({ error: "invalid_status", allowed: BOT_STATUSES }, 400, cors);
    const l = await loadList(env);
    const o = l.find((x) => x.id === id);
    if (!o) return json({ error: "not_found" }, 404, cors);
    if (o.status === "canceled_by_user" && status !== "canceled") return json({ error: "canceled_by_user" }, 409, cors);
    const now = new Date().toISOString();
    o.status = status; o.updatedAt = now;
    if (body.robinhoodOrderId != null) o.robinhoodOrderId = String(body.robinhoodOrderId).slice(0, 80);
    if (body.filledQty != null && Number.isFinite(Number(body.filledQty))) o.filledQty = Number(body.filledQty);
    if (body.avgPrice != null && Number.isFinite(Number(body.avgPrice))) o.avgPrice = Number(body.avgPrice);
    const message = body.message != null ? String(body.message).replace(/[\u0000-\u001f]/g, " ").slice(0, 300) : "";
    if (body.message != null) o.message = message;
    o.history = [...(o.history || []), { status, at: now, ...(message ? { message } : {}) }].slice(-20);
    if (["placed", "filled", "partially_filled", "awaiting_robinhood_app"].includes(status)) markApprovalUsed(o, "status:" + status);   // a website approval is single-use
    await saveList(env, l);
    if (onStatus) await onStatus(env, o);
    return json({ ok: true, order: publicOrder(o) }, 200, cors);
  }

  // userAuth(request) -> {payload} | {response}; botAuth(request) -> true/false
  async function handle(request, url, env, ctx, cors, auth) {
    const path = url.pathname;
    const m = /^\/(bot\/)?orders(?:\/([A-Za-z0-9_]{4,64})\/(cancel|status))?\/?$/.exec(path);
    if (!m) return json({ error: "not_found" }, 404, cors);
    const isBot = !!m[1], id = m[2], action = m[3];
    if (isBot) {
      if (!(await auth.bot(request))) return json({ error: "unauthorized" }, 401, cors);
      if (!id && request.method === "GET") return list(env, url.searchParams.get("status"), cors);
      if (!id && request.method === "POST") return create(env, await readJson(request), "bot", ctx, cors);
      if (id && action === "status" && request.method === "POST") return botStatus(env, id, await readJson(request), cors);
      return json({ error: "not_found" }, 404, cors);
    }
    const a = await auth.user(request);
    if (a.response) return a.response;
    if (!id && request.method === "GET") return list(env, url.searchParams.get("status"), cors);
    if (!id && request.method === "POST") {
      if (!(await rateLimit(env, "orders:" + a.payload.sub, 30, 3600))) return json({ error: "rate_limited" }, 429, cors);
      return create(env, await readJson(request), "dashboard", ctx, cors);
    }
    if (id && action === "cancel" && request.method === "POST") return userCancel(env, id, cors);
    return json({ error: "not_found" }, 404, cors);
  }

  return { handle, enqueue, loadList: (env) => loadList(env) };
}

async function readJson(request) {
  try { return await request.json(); } catch { return {}; }
}
