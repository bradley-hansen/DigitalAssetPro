// Gemini "AI Invest" assistant for DigitalAssetPro (Cloudflare Worker module).
//
// Gemini can ONLY queue orders (status awaiting_approval, source "gemini") through the existing order
// queue. It never talks to Robinhood and never approves anything: Bradley approves in the Grok Bot chat.
//
// Routes (owner = Firebase ID token + owner allowlist + 2FA, the SAME gate as /orders; auth runs BEFORE
// any rate-limit counter, lock or Gemini call):
//   GET  /ai/status          owner   plan, config, limits, guard counters, run log
//   POST /ai/chat            owner   {message, history?}   Ask-AI box
//   POST /ai/run             owner   {idempotencyKey}      "Run now" (60s cooldown + lock)
//   POST /ai/config          owner   {enabled}             the AI Auto-Trader switch
//   POST /bot/ai/run         Bearer DAP_SYNC_TOKEN  {trigger:"daily"|"weekend"|"test"|"test_weekend", instruction?}
//                           weekend = Sat/Sun crypto-only, counts as that ET day's automatic run
//                           test_weekend = same crypto-only rules, does not consume the automatic slot
//   POST /bot/ai/chat        Bearer DAP_SYNC_TOKEN  {message}   (testing / bot use)
//   GET  /bot/ai/status, POST /bot/ai/config {limits...}       Bearer DAP_SYNC_TOKEN
// The key is the Worker secret GEMINI_API_KEY: only ever sent to Google in the x-goog-api-key header,
// never returned, never logged. Gemini error text is never relayed (only the short codes below).

const GBASE = "https://generativelanguage.googleapis.com/v1beta/models";
const CFG_KEY = "ai:config", LAST_KEY = "ai:last", RUNS_KEY = "ai:runs";
export const DEFAULTS = {
  enabled: true,              // AI Auto-Trader switch: on = automatic daily run after the engine; off = Run now only
  maxOrderUsd: 5,             // per order notional cap
  maxDailyUsd: 10,            // total Gemini-queued notional per ET day
  cashReserveUsd: 10,         // Gemini orders may not take buying power below this
  model: "gemini-3.5-flash-lite",
  fallbackModel: "gemini-3.5-flash",
  chatPerHour: 30,
  runCooldownSec: 60,
  maxOrdersPerRun: 3,
  maxOutputTokens: 1500,
  chatMaxOutputTokens: 900,
  cryptoBufferPct: 0.5,       // crypto limit = ask +0.5% (buys) / bid -0.5% (sells)
  quoteMaxAgeSec: 120,
  maxSpreadPct: 3,
};
const CEIL = { maxOrderUsd: 100, maxDailyUsd: 500 };
const CRYPTO_MIN_QTY = { ZEC: 0.001 };
const DAYS = 86400000;

export const SYSTEM_PROMPT = [
  "You are the AI analyst inside DigitalAssetPro's AI Invest dashboard. It is for ONE private owner's personal use. Nothing you say is financial advice.",
  "",
  "PHILOSOPHY (Warren Buffett value investing): price is what you pay, value is what you get. Buy only good businesses at a wide margin of safety (the engine's BUY verdict requires a margin of safety of at least 25% and passed quality checks). Stay inside your circle of competence, prefer patience and cash to action, and be fearful when others are greedy. Doing nothing (HOLD) is a good answer most days.",
  "Crypto is speculative: it has no earnings or cash flows, so the engine gives only a momentum read, never a value call. Treat crypto as tiny speculative positions and never describe it as value investing.",
  "",
  "DATA RULES: Use ONLY the JSON in the DATA message (engine recommendations, balance, holdings, pending orders, limits). Never invent, estimate or recall prices, numbers, news, earnings or facts that are not in DATA. If something is not in DATA, say you do not have it. Quote numbers exactly as given. When you explain a pick, cite the symbol and the engine's verdict, margin of safety, intrinsic value, volatility and trend from DATA.",
  "",
  "ORDERS: You can only QUEUE orders by calling propose_order. Every order waits as 'awaiting approval' until the owner approves it in the Grok Bot chat. You never call Robinhood and you cannot approve, place or cancel anything. The server enforces hard limits and rejects any proposal that breaks them: a maximum dollar amount per order, a maximum per day, a cash reserve that buying power must stay above, selling only positions that are held (no shorting, no margin), and no duplicate pending symbol and side. Stocks are queued as dollar-amount market orders (outside regular hours they place at the next market open). Crypto is queued as a GTC limit order whose price and quantity the server computes from a live quote. Propose at most 3 orders per run, usually 0 or 1, and only when the engine data clearly supports it. For stocks prefer BUY verdicts with a high margin of safety, passed quality checks and lower volatility. For crypto only consider a 'Bullish setup' and keep it tiny. Never propose a sell unless the symbol appears in holdings. If nothing qualifies, propose nothing and say HOLD and why.",
  "",
  "STYLE: plain text only (no markdown tables, no emoji), short and direct. For a plan: one line of overall stance, then one line per order you proposed or per idea you passed on, each citing engine numbers from DATA. After propose_order results come back, report exactly which orders were queued and which were rejected and why. End with: Not financial advice.",
].join("\n");

export const TOOL_DECLARATIONS = [{
  name: "propose_order",
  description: "Queue ONE order request for the owner's approval. This does NOT place anything: the server validates it against hard limits and queues it as awaiting_approval, and the owner approves or declines it in chat. Dollar amount only; the server turns crypto dollars into a GTC limit order from a live quote.",
  parameters: {
    type: "object",
    properties: {
      symbol: { type: "string", description: "Ticker as in DATA, e.g. INGR for a stock or ETH for crypto." },
      assetClass: { type: "string", enum: ["stock", "crypto"] },
      side: { type: "string", enum: ["buy", "sell"], description: "sell only for symbols present in holdings" },
      amountUsd: { type: "number", description: "Dollar notional, at most the per-order limit in DATA.limits (minimum 1)." },
      reason: { type: "string", description: "One or two sentences (max 220 chars) citing only numbers from DATA." },
    },
    required: ["symbol", "assetClass", "side", "amountUsd", "reason"],
  },
}];

const etParts = (d) => {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false, year: "numeric", month: "2-digit", day: "2-digit" });
  const o = {}; for (const p of f.formatToParts(d)) o[p.type] = p.value;
  const hh = Number(o.hour) % 24;
  return { day: `${o.year}-${o.month}-${o.day}`, wd: o.weekday, mins: hh * 60 + Number(o.minute) };
};
export const etDay = (d) => etParts(d || new Date()).day;
export function marketOpen(d) { const p = etParts(d || new Date()); return !["Sat", "Sun"].includes(p.wd) && p.mins >= 570 && p.mins < 960; }
const r2 = (n) => Math.round(n * 100) / 100;
const clean = (t, n) => String(t == null ? "" : t).replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
const notionalOf = (o) => o.amountType === "dollars" ? Number(o.amount) : Number(o.amount) * Number(o.limitPrice || 0);
const rid = (p) => p + "_" + Date.now().toString(36) + [...crypto.getRandomValues(new Uint8Array(4))].map((x) => x.toString(16).padStart(2, "0")).join("");

export function createAi(deps) {
  const { json, rateLimit, enqueue, loadOrders } = deps;

  /* ------------------------------ config / guard ------------------------------ */
  async function getConfig(env) {
    let c = {};
    try { c = JSON.parse((await env.OTP_KV.get(CFG_KEY)) || "{}") || {}; } catch { c = {}; }
    const o = { ...DEFAULTS };
    for (const k of Object.keys(DEFAULTS)) if (c[k] !== undefined && typeof c[k] === typeof DEFAULTS[k]) o[k] = c[k];
    for (const k of Object.keys(CEIL)) o[k] = Math.min(CEIL[k], Math.max(1, Number(o[k]) || DEFAULTS[k]));
    o.cashReserveUsd = Math.max(0, Number(o.cashReserveUsd) || 0);
    return o;
  }
  async function guard(env, body) {
    if (!env.GEMINI_GUARD || !env.GEMINI_GUARD.idFromName) return { ok: false, error: "guard_unavailable" };
    try {
      const stub = env.GEMINI_GUARD.get(env.GEMINI_GUARD.idFromName("gemini-guard"));
      const r = await stub.fetch("https://guard/op", { method: "POST", body: JSON.stringify(body) });
      return await r.json();
    } catch { return { ok: false, error: "guard_unavailable" }; }
  }
  // Called by orders.js when an order changes status: releases / settles reserved Gemini spend.
  async function onStatus(env, order) {
    if (!order || order.source !== "gemini" || !env.GEMINI_GUARD) return;
    await guard(env, { op: "status", orderId: order.id, status: order.status });
  }

  /* ------------------------------ data context ------------------------------ */
  async function loadCtx(env) {
    let recs = null, snap = null;
    try { recs = JSON.parse((await env.OTP_KV.get("recs:latest")) || "null"); } catch { /* none */ }
    try { snap = JSON.parse((await env.OTP_KV.get("rh:snapshot", { cacheTtl: 30 })) || "null"); } catch { /* none */ }
    const orders = await loadOrders(env);
    return { recs, snap, orders };
  }
  function recOf(c, sym, asset) { return ((c.recs && c.recs.recs) || []).find((r) => String(r.symbol).toUpperCase() === sym && r.assetClass === asset) || null; }
  function holdingOf(c, sym) { return ((c.snap && c.snap.holdings) || []).find((h) => String(h.symbol).toUpperCase().replace(/-USD$/, "") === sym) || null; }
  const isPending = (o) => ["awaiting_approval", "approved"].includes(o.status);

  function compact(r) {
    const o = { symbol: r.symbol, assetClass: r.assetClass, verdict: r.verdict, price: r.price, change24hPct: r.change24h };
    if (r.name) o.name = clean(r.name, 28);
    if (r.tag) o.tag = r.tag;
    if (r.intrinsicValue != null) o.intrinsicValue = r.intrinsicValue;
    if (r.marginOfSafety != null) o.marginOfSafetyPct = Math.round(r.marginOfSafety * 1000) / 10;
    if (r.confidence) o.confidence = r.confidence;
    if (r.quality && r.quality.passed != null) o.qualityChecksPassed = r.quality.passed;
    if (r.score != null) o.score = r.score;
    if (r.thin) o.thin = true;
    if (r.trend && r.trend.trend) o.trend = r.trend.trend;
    if (r.volatility) o.volatility = { annualizedPct: Math.round(r.volatility.annualized * 1000) / 10, daysWithMoveOver5Pct: r.volatility.daysOver5Pct, biggestDailyMovePct: Math.round(r.volatility.biggestMove * 1000) / 10 };
    const keep = r.verdict === "SELL" || r.verdict === "Bearish setup" ? 1 : 3;
    o.reasons = (r.reasons || []).slice(0, keep).map((x) => clean(x, 190));
    return o;
  }
  function dataJson(c, cfg, used, run) {
    const snap = c.snap || {};
    const recs = (c.recs && c.recs.recs) || [];
    const scan = (c.recs && c.recs.scan) || {};
    const cryptoOnly = !!(run && run.cryptoOnly);
    const data = {
      nowEt: new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short" }).format(new Date()),
      stockMarketOpenNow: marketOpen(),
      weekendCryptoOnly: cryptoOnly,
      allowedAssetClasses: cryptoOnly ? ["crypto"] : ["stock", "crypto"],
      note: cryptoOnly ? "Weekend crypto-only run: stock scores in DATA are from the last weekday scan and must not be traded. You may only propose crypto orders. The server rejects any stock proposal with reason weekend_crypto_only." : undefined,
      engine: c.recs ? { generatedAt: c.recs.generatedAt, mode: scan.mode || null, universe: scan.universe, valued: scan.valued, buys: scan.buys, stocksAsOf: scan.stocksAsOf || null, stocksUnchanged: !!scan.stocksUnchanged } : null,
      account: c.snap ? { total: snap.total, buyingPower: snap.buyingPower, asOf: snap.asOf } : null,
      holdings: ((snap.holdings) || []).map((h) => ({ symbol: h.symbol, qty: h.qty, value: h.value })),
      pendingOrders: c.orders.filter(isPending).map((o) => ({ symbol: o.symbol, side: o.side, assetClass: o.assetClass, notionalUsd: r2(notionalOf(o)), source: o.source })),
      limits: { maxPerOrderUsd: cfg.maxOrderUsd, maxPerDayUsd: cfg.maxDailyUsd, spentTodayUsd: used, remainingTodayUsd: Math.max(0, r2(cfg.maxDailyUsd - used)), cashReserveUsd: cfg.cashReserveUsd },
      recs: recs.map(compact),
    };
    return JSON.stringify(data);
  }

  /* ------------------------------ quotes (crypto) ------------------------------ */
  async function cbJson(path) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 7000);
    try {
      const r = await fetch("https://api.exchange.coinbase.com" + path, { headers: { "User-Agent": "dap-otp/1.0", Accept: "application/json" }, signal: ctl.signal });
      if (!r.ok) return null;
      return await r.json();
    } catch { return null; } finally { clearTimeout(t); }
  }
  const decs = (v) => { let t = String(v); if (t.includes(".")) t = t.replace(/0+$/, ""); const i = t.indexOf("."); return i < 0 ? 0 : t.length - i - 1; };
  async function cryptoQuote(sym, cfg) {
    const [tk, pr] = await Promise.all([cbJson(`/products/${sym}-USD/ticker`), cbJson(`/products/${sym}-USD`)]);
    if (!tk || !pr) return { error: "quote_unavailable" };
    const bid = Number(tk.bid), ask = Number(tk.ask), tick = Number(pr.quote_increment), inc = Number(pr.base_increment);
    if (!(bid > 0) || !(ask > 0) || ask < bid || !(tick > 0) || !(inc > 0)) return { error: "quote_unavailable" };
    if (pr.trading_disabled || pr.cancel_only || pr.status !== "online") return { error: "market_not_trading" };
    const ageSec = (Date.now() - Date.parse(tk.time)) / 1000;
    if (!Number.isFinite(ageSec) || ageSec > cfg.quoteMaxAgeSec) return { error: "quote_stale" };
    if ((ask - bid) / ask * 100 > cfg.maxSpreadPct) return { error: "spread_too_wide" };
    return { bid, ask, time: tk.time, tick, inc, tickDecimals: decs(pr.quote_increment), incDecimals: decs(pr.base_increment), source: "coinbase-exchange", fetchedAt: new Date().toISOString() };
  }
  const toTick = (x, tick, dp) => Number((Math.round(x / tick + 1e-9) * tick).toFixed(dp));

  /* ------------------------------ one proposal ------------------------------ */
  async function proposal(env, cfg, c, run, args) {
    const sym0 = String((args && args.symbol) || "").trim().toUpperCase();
    const out = { symbol: sym0, side: String((args && args.side) || "").toLowerCase(), assetClass: String((args && args.assetClass) || "").toLowerCase(), amountUsd: Number(args && args.amountUsd), reason: clean(args && args.reason, 220) };
    const rej = (code, detail) => ({ ...out, ok: false, rejected: code, ...(detail ? { detail } : {}) });
    if (!["stock", "crypto"].includes(out.assetClass)) return rej("invalid_asset_class");
    if (run.cryptoOnly && out.assetClass === "stock") return rej("weekend_crypto_only", "this run only allows crypto proposals");
    if (!["buy", "sell"].includes(out.side)) return rej("invalid_side");
    const sym = out.assetClass === "crypto" ? sym0.replace(/-USD$/, "") : sym0;
    out.symbol = sym;
    if (!sym || !/^[A-Z0-9.]{1,10}$/.test(sym)) return rej("invalid_symbol");
    if (!Number.isFinite(out.amountUsd) || out.amountUsd <= 0) return rej("invalid_amount");
    out.amountUsd = r2(out.amountUsd);
    if (out.amountUsd < 1) return rej("amount_too_small", "minimum is $1");
    if (!out.reason) return rej("missing_reason");
    if (!c.recs) return rej("no_engine_data");
    const rec = recOf(c, sym, out.assetClass);
    if (!rec || !(Number(rec.price) > 0)) return rej("not_in_engine_data", sym + " is not in the engine's data");
    if (!c.snap || !Number.isFinite(Number(c.snap.buyingPower))) return rej("no_balance_snapshot");
    if (Date.now() - Date.parse(c.snap.asOf) > 36 * 3600 * 1000) return rej("balance_snapshot_stale");
    const held = holdingOf(c, sym);
    if (out.side === "sell") {
      if (!held || !(Number(held.qty) > 0)) return rej("not_held", "no shorting: you can only sell what you hold");
    } else if (!run.explicit) {
      // automatic runs: buys only on the engine's own signals
      if (out.assetClass === "stock" && rec.verdict !== "BUY") return rej("not_a_buy_signal", "engine verdict is " + rec.verdict);
      if (out.assetClass === "crypto" && rec.verdict !== "Bullish setup") return rej("not_a_bullish_setup", "engine verdict is " + rec.verdict);
    }
    // ---- build the order body ----
    let body, quote, notional;
    const suffixOpen = (out.assetClass === "stock" && !marketOpen()) ? " Places at next market open." : "";
    const mkNote = (extra) => { const tail = (extra || "") + suffixOpen; return ("Gemini: " + out.reason).slice(0, Math.max(40, 280 - tail.length)) + tail; };
    if (out.assetClass === "stock") {
      notional = out.amountUsd;
      if (out.side === "sell" && notional > Number(held.value) + 0.005) return rej("exceeds_holding", "you hold about $" + r2(Number(held.value)));
      body = { assetClass: "stock", side: out.side, symbol: sym, amountType: "dollars", amount: out.amountUsd, orderType: "market", note: mkNote("") };
      quote = { source: "engine", price: Number(rec.price), priceDate: rec.priceDate || (c.recs && c.recs.generatedAt) || null };
    } else {
      const q = await cryptoQuote(sym, cfg);
      if (q.error) return rej(q.error, "no fresh quote for " + sym + "-USD");
      const pct = cfg.cryptoBufferPct / 100;
      const limitPrice = out.side === "buy" ? toTick(q.ask * (1 + pct), q.tick, q.tickDecimals) : toTick(q.bid * (1 - pct), q.tick, q.tickDecimals);
      const minQty = Math.max(CRYPTO_MIN_QTY[sym] || 0, q.inc);
      let qty = Math.floor(out.amountUsd / limitPrice / q.inc + 1e-9) * q.inc;
      qty = Number(qty.toFixed(q.incDecimals));
      if (qty < minQty - 1e-12) return rej("below_min_quantity", `$${out.amountUsd} buys ${qty} ${sym}; the minimum is ${minQty}`);
      if (out.side === "sell" && qty > Number(held.qty) + 1e-12) return rej("exceeds_holding", `you hold ${held.qty} ${sym}`);
      notional = r2(qty * limitPrice);
      if (notional < 1) return rej("amount_too_small", "computed notional is under $1");
      body = { assetClass: "crypto", side: out.side, symbol: sym, amountType: "shares", amount: qty, orderType: "limit", limitPrice, note: mkNote(` GTC limit ${limitPrice} (${out.side === "buy" ? "ask" : "bid"} ${out.side === "buy" ? q.ask : q.bid} ${out.side === "buy" ? "+" : "-"}${cfg.cryptoBufferPct}%).`) };
      quote = { bid: q.bid, ask: q.ask, time: q.time, source: q.source, fetchedAt: q.fetchedAt, tick: q.tick };
      out.quantity = qty; out.limitPrice = limitPrice; out.timeInForce = "gtc";
    }
    out.notionalUsd = notional; out.quote = quote;
    // ---- atomic caps / reserve / dedupe in the Durable Object ----
    const day = etDay();
    const otherPendingBuyUsd = r2(c.orders.filter((o) => isPending(o) && o.side === "buy" && o.source !== "gemini").reduce((a, o) => a + notionalOf(o), 0));
    const g = await guard(env, { op: "reserve", orderKey: `${run.id}|${sym}|${out.side}`, day, symbol: sym, side: out.side, usd: notional, perOrderCap: cfg.maxOrderUsd, dailyCap: cfg.maxDailyUsd, cashReserve: cfg.cashReserveUsd, buyingPower: Number(c.snap.buyingPower), otherPendingBuyUsd, holdingValue: held ? Number(held.value) : 0 });
    if (!g.ok) {
      const d = g.error === "over_per_order_cap" ? `$${notional} is over the $${cfg.maxOrderUsd} per-order cap`
        : g.error === "over_daily_cap" ? `only $${g.remaining} left of today's $${cfg.maxDailyUsd} Gemini budget`
        : g.error === "breaches_cash_reserve" ? `Auto-Trader paused: $${r2(Number(c.snap.buyingPower))} cash left, it keeps a $${cfg.cashReserveUsd} reserve. Your own trades aren't affected.` : "";
      return rej(g.error, d);
    }
    const e = await enqueue(env, body, "gemini", null, { runId: run.id, model: run.model, timeInForce: out.timeInForce || null, quote });
    if (e.error) { await guard(env, { op: "release", rid: g.rid }); return rej(e.error); }
    await guard(env, { op: "bind", rid: g.rid, orderId: e.order.id });
    return { ...out, ok: true, orderId: e.order.id, webhook: e.webhook, spentToday: g.spentToday, remainingToday: g.remainingToday };
  }

  /* ------------------------------ Gemini call ------------------------------ */
  async function gcall(env, model, body) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 40000);
    try {
      const r = await fetch(`${GBASE}/${encodeURIComponent(model)}:generateContent`, { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY }, body: JSON.stringify(body), signal: ctl.signal });
      if (!r.ok) return { error: r.status === 429 ? "ai_busy" : r.status === 401 || r.status === 403 ? "ai_setup" : r.status === 400 ? "ai_bad_request" : "ai_unavailable" };
      return { data: await r.json() };
    } catch (e) { return { error: e && e.name === "AbortError" ? "ai_timeout" : "ai_unavailable" }; } finally { clearTimeout(t); }
  }
  async function gemini(env, cfg, req) {
    let last = { error: "ai_unavailable" };
    for (const model of [cfg.model, cfg.fallbackModel].filter((m, i, a) => m && a.indexOf(m) === i)) {
      const r = await gcall(env, model, req);
      if (r.data) return { ...r, model };
      last = r;
      if (r.error === "ai_setup" || r.error === "ai_bad_request") break;
    }
    return last;
  }

  async function converse(env, cfg, c, run, contents, maxTokens) {
    const used = (await guard(env, { op: "summary", day: etDay() })).spentToday || 0;
    const system = { parts: [{ text: SYSTEM_PROMPT }] };
    const first = { role: "user", parts: [{ text: "DATA (JSON, the only facts you may use):\n" + dataJson(c, cfg, used, run) }] };
    const msgs = [first, ...contents];
    const proposals = []; let text = "", model = null, tokens = 0;
    for (let round = 0; round < 3; round++) {
      const req = { systemInstruction: system, contents: msgs, tools: [{ functionDeclarations: TOOL_DECLARATIONS }], toolConfig: { functionCallingConfig: { mode: "AUTO" } }, generationConfig: { temperature: 0.2, maxOutputTokens: maxTokens, thinkingConfig: { thinkingLevel: "low" } } };
      const r = await gemini(env, cfg, req);
      if (r.error) return { error: r.error, proposals };
      model = r.model; run.model = model;
      tokens += (r.data.usageMetadata && r.data.usageMetadata.totalTokenCount) || 0;
      const content = r.data.candidates && r.data.candidates[0] && r.data.candidates[0].content;
      const parts = (content && content.parts) || [];
      const calls = parts.filter((p) => p.functionCall && p.functionCall.name === "propose_order");
      text = parts.filter((p) => typeof p.text === "string" && !p.thought).map((p) => p.text).join("").trim();
      if (!calls.length) break;
      msgs.push(content);
      const resp = [];
      for (const p of calls) {
        let res;
        if (proposals.length >= cfg.maxOrdersPerRun) res = { ok: false, rejected: "too_many_proposals_in_one_run" };
        else {
          const pr = await proposal(env, cfg, c, run, p.functionCall.args || {});
          proposals.push(pr);
          if (pr.ok) c.orders.unshift({ symbol: pr.symbol, side: pr.side, assetClass: pr.assetClass, status: "awaiting_approval", source: "gemini", amountType: "dollars", amount: pr.notionalUsd });
          res = pr.ok ? { ok: true, status: "queued_awaiting_owner_approval", orderId: pr.orderId, notionalUsd: pr.notionalUsd } : { ok: false, rejected: pr.rejected, detail: pr.detail || "" };
        }
        resp.push({ functionResponse: { name: "propose_order", response: res } });
      }
      msgs.push({ role: "user", parts: resp });
      text = "";
    }
    if (!text) {
      const q = proposals.filter((p) => p.ok), x = proposals.filter((p) => !p.ok);
      text = proposals.length ? `Queued ${q.length} order(s)${q.length ? ": " + q.map((p) => `${p.side.toUpperCase()} ${p.symbol} $${p.notionalUsd}`).join(", ") : ""}.${x.length ? " Rejected: " + x.map((p) => `${p.symbol} (${p.rejected})`).join(", ") + "." : ""} Not financial advice.` : "HOLD: no trade proposed. Not financial advice.";
    }
    return { text: String(text).replace(/\u0000/g, "").slice(0, 3000), proposals, model, tokens };
  }

  /* ------------------------------ run log ------------------------------ */
  async function logRun(env, rec, asPlan) {
    try {
      let runs = []; try { runs = JSON.parse((await env.OTP_KV.get(RUNS_KEY)) || "[]"); } catch { runs = []; }
      runs.unshift({ id: rec.id, at: rec.at, trigger: rec.trigger, model: rec.model || null, ok: rec.ok, error: rec.error || null, queued: rec.proposals.filter((p) => p.ok).length, rejected: rec.proposals.filter((p) => !p.ok).map((p) => ({ symbol: p.symbol, side: p.side, why: p.rejected })), q: rec.question || undefined, tokens: rec.tokens || 0 });
      await env.OTP_KV.put(RUNS_KEY, JSON.stringify(runs.slice(0, 40)));
      if (asPlan) await env.OTP_KV.put(LAST_KEY, JSON.stringify(rec));
    } catch { /* log is best effort */ }
  }

  const slim = (p) => ({ symbol: p.symbol, side: p.side, assetClass: p.assetClass, amountUsd: p.amountUsd, notionalUsd: p.notionalUsd, quantity: p.quantity, limitPrice: p.limitPrice, timeInForce: p.timeInForce, reason: p.reason, quote: p.quote, result: p.ok ? "queued" : "rejected", rejected: p.rejected, detail: p.detail, orderId: p.orderId, webhook: p.webhook });

  /* ------------------------------ operations ------------------------------ */
  async function doChat(env, cfg, message, history, trigger) {
    const run = { id: rid("run"), explicit: true, model: cfg.model };
    const c = await loadCtx(env);
    const contents = [];
    for (const h of (Array.isArray(history) ? history : []).slice(-6)) {
      const t = clean(h && h.text, 800);
      if (t && (h.role === "user" || h.role === "model")) contents.push({ role: h.role, parts: [{ text: t }] });
    }
    contents.push({ role: "user", parts: [{ text: "OWNER REQUEST (explicit; you may queue an order only if the owner clearly asks for or approves one, and it must still pass the server limits): " + message }] });
    while (contents.length > 1 && contents[0].role !== "user") contents.shift();
    const r = await converse(env, cfg, c, run, contents, cfg.chatMaxOutputTokens);
    const rec = { id: run.id, at: new Date().toISOString(), trigger, model: r.model || run.model, ok: !r.error, error: r.error || null, question: clean(message, 90), summary: r.text || "", proposals: (r.proposals || []).map(slim), tokens: r.tokens || 0 };
    await logRun(env, { ...rec, proposals: r.proposals || [] }, false);
    return { r, rec };
  }

  async function doRun(env, cfg, { kind, trigger, idemKey, instruction, cryptoOnly, autoOnce }) {
    const id = rid("run"), day = etDay();
    const isAuto = !!autoOnce;
    const l = await guard(env, { op: "lock", runId: id, kind, day, ttlMs: 180000, idemKey, cooldownMs: isAuto ? 0 : cfg.runCooldownSec * 1000, autoOnce: isAuto });
    if (!l.ok) return { status: l.error === "guard_unavailable" ? 503 : l.error === "too_soon" ? 429 : 409, body: { error: l.error, ...(l.runId ? { runId: l.runId } : {}), ...(l.retryAfterSec ? { retryAfterSec: l.retryAfterSec } : {}) } };
    const run = { id, explicit: false, model: cfg.model, cryptoOnly: !!cryptoOnly };
    let result;
    try {
      const c = await loadCtx(env);
      const used = (await guard(env, { op: "summary", day })).spentToday || 0;
      const ask = (cryptoOnly
        ? "This is a weekend crypto-only run. Stock scores in DATA are from the last weekday scan and must not be traded. Propose crypto orders (propose_order) only where the engine data clearly supports a trade within the limits (Bullish setup); otherwise HOLD. The server will reject any stock proposal with reason weekend_crypto_only. Then give the plan in the format described."
        : "Make today's plan from DATA. Propose orders (propose_order) only where the engine data clearly supports a trade within the limits; otherwise HOLD. Then give the plan in the format described.")
        + (instruction ? "\nOPERATOR INSTRUCTION (testing; still bound by every server limit): " + clean(instruction, 500) : "");
      const r = await converse(env, cfg, c, run, [{ role: "user", parts: [{ text: ask }] }], cfg.maxOutputTokens);
      const rec = { id, at: new Date().toISOString(), trigger, model: r.model || run.model, ok: !r.error, error: r.error || null, recsGeneratedAt: c.recs && c.recs.generatedAt, spentBeforeUsd: used, cryptoOnly: !!cryptoOnly, summary: r.text || "", proposals: (r.proposals || []).map(slim), tokens: r.tokens || 0 };
      await logRun(env, { ...rec, proposals: r.proposals || [] }, true);
      result = r.error ? { status: 502, body: { error: r.error, runId: id } } : { status: 200, body: { ok: true, runId: id, model: rec.model, cryptoOnly: !!cryptoOnly, summary: rec.summary, proposals: rec.proposals, queued: rec.proposals.filter((p) => p.result === "queued").length } };
      await guard(env, { op: "unlock", runId: id, failed: !!r.error, day });
    } catch (e) {
      await guard(env, { op: "unlock", runId: id, failed: true, day });
      result = { status: 500, body: { error: "server_error", runId: id } };
    }
    return result;
  }

  async function status(env, cors) {
    const cfg = await getConfig(env);
    const g = await guard(env, { op: "summary", day: etDay() });
    let last = null, runs = [];
    try { last = JSON.parse((await env.OTP_KV.get(LAST_KEY)) || "null"); } catch { /* none */ }
    try { runs = JSON.parse((await env.OTP_KV.get(RUNS_KEY)) || "[]"); } catch { /* none */ }
    const spent = g.ok ? g.spentToday : null;
    return json({ configured: !!env.GEMINI_API_KEY, guard: !!g.ok, config: { enabled: cfg.enabled, maxOrderUsd: cfg.maxOrderUsd, maxDailyUsd: cfg.maxDailyUsd, cashReserveUsd: cfg.cashReserveUsd, model: cfg.model, runCooldownSec: cfg.runCooldownSec }, spentTodayUsd: spent, remainingTodayUsd: spent == null ? null : Math.max(0, r2(cfg.maxDailyUsd - spent)), running: !!(g.ok && g.locked), autoRanToday: !!(g.ok && g.autoRunId), autoRunId: (g.ok && g.autoRunId) || null, last, runs: runs.slice(0, 10), marketOpen: marketOpen() }, 200, cors);
  }

  async function readBody(request) { try { const b = await request.json(); return b && typeof b === "object" ? b : {}; } catch { return {}; } }
  const errStatus = (e) => e === "ai_busy" ? 429 : e === "ai_setup" ? 503 : e === "ai_timeout" ? 504 : 502;

  // auth: {user(request) -> {payload}|{response}, bot(request) -> bool}
  async function handle(request, url, env, ctx, cors, auth) {
    const m = /^\/(bot\/)?ai\/(status|chat|run|config)\/?$/.exec(url.pathname);
    if (!m) return json({ error: "not_found" }, 404, cors);
    const isBot = !!m[1], action = m[2];
    const method = request.method;
    let sub = "bot";
    // ---- 1. authenticate FIRST (before any counter, lock or Gemini call) ----
    if (isBot) { if (!(await auth.bot(request))) return json({ error: "unauthorized" }, 401, cors); }
    else { const a = await auth.user(request); if (a.response) return a.response; sub = a.payload.sub; }
    if (isBot && action === "status" && method === "GET" && /^[A-Z0-9]{2,10}$/.test(url.searchParams.get("quote") || "")) {
      // Diagnostic: the fresh Coinbase quote the crypto path would use (no Gemini key needed).
      const cfg0 = await getConfig(env); const q = await cryptoQuote(url.searchParams.get("quote"), cfg0);
      return json(q, 200, cors);
    }
    if (action === "status" && method === "GET") return status(env, cors);
    if (action === "config" && method === "POST") {
      const b = await readBody(request);
      const cur = await getConfig(env);
      const next = { ...cur };
      if (typeof b.enabled === "boolean") next.enabled = b.enabled;
      if (isBot) {   // limits can only be changed by the bot (never from the dashboard)
        for (const k of ["maxOrderUsd", "maxDailyUsd", "cashReserveUsd", "runCooldownSec", "chatPerHour", "maxOrdersPerRun", "cryptoBufferPct"]) if (b[k] !== undefined && Number.isFinite(Number(b[k])) && Number(b[k]) >= 0) next[k] = Number(b[k]);
        for (const k of ["model", "fallbackModel"]) if (typeof b[k] === "string" && /^[a-z0-9.\-]{3,60}$/.test(b[k])) next[k] = b[k];
      }
      await env.OTP_KV.put(CFG_KEY, JSON.stringify(next));
      return json({ ok: true, config: await getConfig(env) }, 200, cors);
    }
    if (isBot && action === "run" && method === "POST" && url.searchParams.get("selftest") === "1") {
      // Proves the Durable Object is atomic: n parallel reserves against a throwaway day key; releases them after.
      const b0 = await readBody(request);
      const n = Math.min(20, Math.max(2, Number(b0.n) || 6)), usd = Math.min(5, Math.max(1, Number(b0.usd) || 4)), cap = Math.min(50, Math.max(1, Number(b0.dailyCap) || 10));
      const day = "selftest-" + Math.random().toString(36).slice(2, 8), runId = rid("st");
      const rs = await Promise.all(Array.from({ length: n }, (_, i) => guard(env, { op: "reserve", orderKey: `${runId}|T${i}|buy`, day, symbol: "T" + i, side: "buy", usd, perOrderCap: 5, dailyCap: cap, cashReserve: 0, buyingPower: 1000000, otherPendingBuyUsd: 0 })));
      const ok = rs.filter((r) => r.ok);
      const sum = await guard(env, { op: "summary", day });
      for (const r of ok) await guard(env, { op: "release", rid: r.rid });
      return json({ ok: true, parallel: n, usdEach: usd, dailyCap: cap, succeeded: ok.length, rejected: rs.filter((r) => !r.ok).map((r) => r.error), spentAtPeak: sum.spentToday, withinCap: sum.spentToday <= cap }, 200, cors);
    }
    if (method !== "POST") return json({ error: "not_found" }, 404, cors);
    // ---- 2. then setup check, then rate limit / lock ----
    if (!env.GEMINI_API_KEY) return json({ error: "ai_setup" }, 503, cors);
    if (!env.GEMINI_GUARD) return json({ error: "guard_unavailable" }, 503, cors);
    const cfg = await getConfig(env);
    const b = await readBody(request);
    if (action === "chat") {
      const message = clean(b.message, 600);
      if (!message) return json({ error: "empty_message" }, 400, cors);
      if (!isBot && !(await rateLimit(env, "aichat:" + sub, cfg.chatPerHour, 3600))) return json({ error: "rate_limited" }, 429, cors);
      const { r, rec } = await doChat(env, cfg, message, b.history, isBot ? "bot_chat" : "chat");
      if (r.error) return json({ error: r.error, runId: rec.id }, errStatus(r.error), cors);
      return json({ ok: true, runId: rec.id, reply: rec.summary, model: rec.model, orders: rec.proposals.filter((p) => p.result === "queued"), rejected: rec.proposals.filter((p) => p.result !== "queued") }, 200, cors);
    }
    // run
    let kind = "run_now", trigger = "run_now", instruction = "";
    if (isBot) {
      const t = String(b.trigger || "daily");
      if (t === "test" || t === "test_weekend") { kind = t; trigger = t; instruction = clean(b.instruction, 500); }
      else if (t === "weekend") { kind = "weekend"; trigger = "weekend"; }
      else { kind = "daily"; trigger = "daily"; }
      if ((kind === "daily" || kind === "weekend") && !cfg.enabled && !b.force) return json({ ok: true, skipped: "auto_trader_off" }, 200, cors);
    }
    const idemKey = !isBot && typeof b.idempotencyKey === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(b.idempotencyKey) ? `${sub}:${b.idempotencyKey}` : undefined;
    if (!isBot && !idemKey) return json({ error: "idempotency_key_required" }, 400, cors);
    const cryptoOnly = kind === "weekend" || kind === "test_weekend";
    const autoOnce = kind === "daily" || kind === "weekend";
    const res = await doRun(env, cfg, { kind, trigger, idemKey, instruction, cryptoOnly, autoOnce });
    return json(res.body, res.status, cors);
  }

  return { handle, onStatus };
}
