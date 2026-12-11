// Website approvals for pending order requests (Robinhood ••6892 orders and hot-wallet buy/sell/swap/send requests).
//
// The owner approves on the dashboard with a CURRENT owner 2FA code (authenticator app, or the SMS code Twilio sends straight to the owner's phone).
// The code is checked here by the mfa layer. The bot Bearer token has no route that can create, read or mint it, and cannot set an approval.
// Result: order.approval = {approvedAt, expiresAt (+15 min), method:"2fa", factor, hash, by, usedAt}. The hash covers the exact order fields.
// A chat yes stays valid as the backup path (bot sets status / calls /bot/wallet/execute with confirm:"approved_in_chat").
//
// Owner (Firebase ID token + 2FA session, same gate as /orders), all POST:
//   /approvals/approve   {items:[{venue:"robinhood"|"wallet", id}], code, method:"totp"|"sms"|"recovery"}   one code approves the whole batch
//   /approvals/revoke    {venue, id}                                                                          withdraw an unused approval (no code needed)
//   (Reject = the existing cancel routes: POST /orders/:id/cancel, POST /wallet/orders/:id/cancel.)
// Bot (Bearer DAP_SYNC_TOKEN):
//   GET  /bot/approvals                          approved, unexpired, unexecuted requests (+ hash) and, separately, ones that are approved but blocked
//   GET  /bot/approvals/:venue/:id               re-verify one request right before executing it (hash, expiry, used, limits). Sends nothing.
//   POST /bot/approvals/:venue/:id/executed      {result?, robinhoodOrderId?, message?} marks the approval used (single use). Idempotent.
// On a successful website approval the Worker also signs and POSTs {type:"order_approved", venue, id, approvedAt, expiresAt}
// to DAP_ORDER_WEBHOOK_URL (same HMAC / X-DAP-Webhook-Signature as order.created and balance_refresh). No code or secret is included.
// A failed webhook does not fail the approval (best effort, waitUntil).
// Execution re-checks everything server-side: wallet execute (confirm:"approved_on_website") re-plans with $25/trade, $50/day, gas reserve,
// allowlist + 48h hold and the transfer-protection hold; verify for Robinhood orders re-checks buying power.
// Solana sends (chain "solana", SOL / USDAILY) and XRP Hot Wallet sends (chain "xrpl") are executable; EVM sends stay request-only (send_execution_not_enabled).
// An XRP send approved here is executed right away in the same request (xrpsend.js re-checks everything), and the
// response carries {executed:[{id, status, message, txid}]} so the dashboard can show approved / sending / done / failed.
const EXEC_SEND_CHAINS = ["solana", "xrpl"];
import { approvalStatus, orderHash, markApprovalUsed, APPROVAL_TTL_MS } from "./approval-core.js";
import { loadList as loadRh, saveList as saveRh, buyingPowerFromSnap, maxBuyUsd, postSignedWebhook } from "./orders.js";
import { loadList as loadWal, saveList as saveWal, planTrade, planSend, loadConfig, holdActive, thorSnap, spentToday, runApprovedXrpSend } from "./wallet.js";
import { planThor } from "./thorswap.js";
import { planTonBuy, snap as tonSnap } from "./tonswap.js";

const VENUES = ["robinhood", "wallet"];
const OPEN = ["awaiting_approval", "approved"];
const lists = {
  robinhood: { load: loadRh, save: saveRh },
  wallet: { load: loadWal, save: saveWal },
};

function summary(venue, o) {
  const base = { venue, id: o.id, source: o.source || null, side: o.side, symbol: o.symbol, amountType: o.amountType, amount: o.amount, note: o.note || "", createdAt: o.createdAt, status: o.status };
  if (venue === "robinhood") return { ...base, assetClass: o.assetClass, orderType: o.orderType || "market", limitPrice: o.limitPrice ?? null, timeInForce: o.timeInForce || null, marketHours: o.marketHours || "regular_hours", account: "Robinhood MCP ••6892" };
  return { ...base, kind: o.kind || null, chain: o.chain, to: o.to || null, usdEstimate: o.usdEstimate ?? null, hold: o.hold || null, account: o.chain === "xrpl" ? "XRP Hot Wallet" : "Hot wallet",
    ...(o.chain === "xrpl" ? { destinationTag: o.destinationTag ?? null, toLabel: o.toLabel || null } : {}),
    ...(o.kind === "thorchain" ? { route: "THORChain", fromAsset: o.fromAsset || null, toAsset: "BTC.BTC", expectedBtc: o.quote && o.quote.expectedOut != null ? o.quote.expectedOut : null } : {}),
    ...(o.kind === "stonfi" ? { route: "STON.fi (TON)", fromAsset: "TON", toAsset: "MISSION", expectedMission: o.quote ? o.quote.expectedMission : null, priceImpact: o.quote ? o.quote.priceImpact : null, account: "TON wallet" } : {}) };
}

export function createApprovals({ json, rateLimit }) {
  const read = async (request) => { try { return await request.json(); } catch { return {}; } };

  async function find(env, venue, id) {
    const l = await lists[venue].load(env);
    return { l, o: l.find((x) => x.id === id) || null };
  }

  // Everything that must hold right now for an approval to make sense. Returns {} or {error, ...}.
  async function precheck(env, venue, o) {
    if (!OPEN.includes(o.status)) return { error: "not_pending", status: o.status };
    if (venue === "robinhood") {
      if (o.side === "buy" && o.amountType === "dollars") {
        const bp = await buyingPowerFromSnap(env);
        const max = bp == null ? null : maxBuyUsd(bp, o.assetClass);
        if (max != null && o.amount > max) return { error: "exceeds_buying_power", max, buyingPower: bp };
      }
      return {};
    }
    if (holdActive(o)) return { error: "transfer_hold_active", until: o.hold.until };
    const cfg = await loadConfig(env), list = await loadWal(env);
    if (o.kind === "stonfi") {
      // $MISSION buy: the STON.fi quote shown when Bradley approves is what execution is compared against (max 2% fewer MISSION).
      let tp; try { tp = await planTonBuy(env, cfg, o, spentToday(list)); } catch { return { error: "quote_unavailable" }; }
      if (!tp.ok) return { error: tp.problems[0].error, problems: tp.problems };
      return { tonQuote: tonSnap(tp.plan) };
    }
    let pr;
    try { pr = o.kind === "thorchain" ? await planThor(env, cfg, o, list, { checkVault: true }) : o.side === "send" ? await planSend(env, cfg, o, list) : await planTrade(env, cfg, o, list); } catch { return { error: "quote_unavailable" }; }
    if (!pr.ok) return { error: pr.problems[0].error, problems: pr.problems };
    // THORChain: the quote shown when Bradley approves is what execution is compared against (max 2% worse).
    return o.kind === "thorchain" ? { thorQuote: thorSnap(pr.plan) } : {};
  }

  async function approve(request, env, cors, auth, ctx) {
    const a = await auth.user(request);
    if (a.response) return a.response;
    if (!(await rateLimit(env, "approvals:" + a.payload.sub, 30, 3600))) return json({ error: "rate_limited" }, 429, cors);
    const body = await read(request);
    const items = (Array.isArray(body.items) ? body.items : []).slice(0, 10);
    if (!items.length) return json({ error: "no_items" }, 400, cors);
    // 1) validate every item first, so a bad one doesn't burn the code
    const found = [], failed = [];
    for (const it of items) {
      const venue = String(it && it.venue), id = String((it && it.id) || "");
      if (!VENUES.includes(venue) || !id) { failed.push({ venue, id, error: "invalid_item" }); continue; }
      const { o } = await find(env, venue, id);
      if (!o) { failed.push({ venue, id, error: "not_found" }); continue; }
      const pc = await precheck(env, venue, o);
      if (pc.error) { failed.push({ venue, id, ...pc }); continue; }
      found.push({ venue, id, thorQuote: pc.thorQuote || null, tonQuote: pc.tonQuote || null });
    }
    if (!found.length) return json({ error: "nothing_to_approve", failed }, 409, cors);
    // 2) a current owner code is mandatory for every approval (never satisfied by an old session)
    const c = await auth.code(request, a.payload, body);
    if (c.response) return c.response;
    // 3) write the approvals
    const now = Date.now(), approved = [];
    for (const venue of VENUES) {
      const mine = found.filter((f) => f.venue === venue);
      if (!mine.length) continue;
      const l = await lists[venue].load(env);
      for (const f of mine) {
        const o = l.find((x) => x.id === f.id);
        if (!o) continue;
        if (f.thorQuote && o.kind === "thorchain") o.thor = { ...(o.thor || {}), approvedQuote: f.thorQuote };
        if (f.tonQuote && o.kind === "stonfi") o.stonfi = { ...(o.stonfi || {}), approvedQuote: f.tonQuote };
        o.approval = { approvedAt: new Date(now).toISOString(), expiresAt: new Date(now + APPROVAL_TTL_MS).toISOString(), method: "2fa", factor: c.method, hash: await orderHash(venue, o), by: a.payload.sub, usedAt: null };
        approved.push({ venue, id: o.id, hash: o.approval.hash, approvedAt: o.approval.approvedAt, expiresAt: o.approval.expiresAt });
      }
      await lists[venue].save(env, l);
    }
    // XRP sends run now (single execution is guarded in xrpsend.js: KV lock + Durable Object claim + recorded signed blob).
    const executed = [];
    for (const ap of approved) {
      if (ap.venue !== "wallet") continue;
      const { o } = await find(env, "wallet", ap.id);
      if (!o || o.side !== "send" || o.chain !== "xrpl") continue;
      try { const r = await runApprovedXrpSend(env, ap.id); delete r.order; executed.push(r); }
      catch (e) { executed.push({ id: ap.id, ok: false, status: o.status, error: "execute_failed", message: "Approved, but the send couldn't start. Nothing was sent. Try again." }); }
    }
    // Wake the order-requests routine inside the 15-minute window. Best effort: a failed POST never fails the approval.
    if (approved.length && env.DAP_ORDER_WEBHOOK_URL) {
      const jobs = approved.map((a) => postSignedWebhook(env, { type: "order_approved", venue: a.venue, id: a.id, approvedAt: a.approvedAt, expiresAt: a.expiresAt }).catch(() => 0));
      const p = Promise.all(jobs);
      if (ctx && ctx.waitUntil) ctx.waitUntil(p); else await p;
    }
    return json({ ok: true, approved, failed, ...(executed.length ? { executed } : {}), ...(c.sess || {}) }, 200, cors);
  }

  async function revoke(request, env, cors, auth) {
    const a = await auth.user(request);
    if (a.response) return a.response;
    const b = await read(request);
    const venue = String(b.venue), id = String(b.id || "");
    if (!VENUES.includes(venue)) return json({ error: "invalid_item" }, 400, cors);
    const { l, o } = await find(env, venue, id);
    if (!o) return json({ error: "not_found" }, 404, cors);
    if (!o.approval || o.approval.usedAt) return json({ error: "no_active_approval" }, 409, cors);
    delete o.approval;
    await lists[venue].save(env, l);
    return json({ ok: true }, 200, cors);
  }

  async function botList(env, cors) {
    const now = Date.now(), items = [], blocked = [];
    for (const venue of VENUES) {
      const l = await lists[venue].load(env);
      for (const o of l) {
        if (!o.approval || o.approval.usedAt || !OPEN.includes(o.status)) continue;
        const st = await approvalStatus(venue, o, now);
        if (!st.valid) { if (st.reason === "changed") blocked.push({ venue, id: o.id, reason: "approval_changed" }); continue; }
        const row = { ...summary(venue, o), hash: o.approval.hash, approvedAt: o.approval.approvedAt, expiresAt: o.approval.expiresAt, method: "2fa", executable: true };
        if (venue === "wallet" && o.side === "send" && !EXEC_SEND_CHAINS.includes(o.chain)) { blocked.push({ ...row, executable: false, reason: "send_execution_not_enabled" }); continue; }
        if (venue === "wallet" && holdActive(o, now)) { blocked.push({ ...row, executable: false, reason: "transfer_hold_active", until: o.hold.until }); continue; }
        items.push(row);
      }
    }
    items.sort((x, y) => (x.approvedAt < y.approvedAt ? -1 : 1));
    return json({ now: new Date(now).toISOString(), ttlMinutes: APPROVAL_TTL_MS / 60000, items, blocked }, 200, cors);
  }

  async function botVerify(env, venue, id, cors) {
    const { o } = await find(env, venue, id);
    if (!o) return json({ error: "not_found" }, 404, cors);
    const st = await approvalStatus(venue, o);
    const out = { venue, id, valid: st.valid, reason: st.valid ? null : st.reason, order: summary(venue, o), hash: o.approval ? o.approval.hash : null, expiresAt: o.approval ? o.approval.expiresAt : null };
    if (!st.valid) return json({ ...out, ok: false }, 200, cors);
    const pc = await precheck(env, venue, o);
    if (venue === "wallet" && o.side === "send" && !EXEC_SEND_CHAINS.includes(o.chain)) return json({ ...out, ok: false, error: "send_execution_not_enabled" }, 200, cors);
    return json({ ...out, ok: !pc.error, ...(pc.error ? pc : {}) }, 200, cors);
  }

  async function botExecuted(env, venue, id, body, cors) {
    const { l, o } = await find(env, venue, id);
    if (!o) return json({ error: "not_found" }, 404, cors);
    if (!o.approval) return json({ error: "no_approval" }, 409, cors);
    const first = markApprovalUsed(o, "executed");
    if (body && body.result) o.approval.result = String(body.result).slice(0, 40);
    if (body && body.message) o.approval.message = String(body.message).replace(/[\u0000-\u001f]/g, " ").slice(0, 200);
    if (body && body.robinhoodOrderId != null && venue === "robinhood") o.robinhoodOrderId = String(body.robinhoodOrderId).slice(0, 80);
    await lists[venue].save(env, l);
    return json({ ok: true, idempotent: !first, approval: o.approval }, 200, cors);
  }

  async function handle(request, url, env, ctx, cors, auth) {
    const path = url.pathname;
    let m = /^\/approvals\/(approve|revoke)\/?$/.exec(path);
    if (m && request.method === "POST") return m[1] === "approve" ? approve(request, env, cors, auth, ctx) : revoke(request, env, cors, auth);
    m = /^\/bot\/approvals(?:\/(robinhood|wallet)\/([A-Za-z0-9_]{4,64})(?:\/(executed))?)?\/?$/.exec(path);
    if (m) {
      if (!(await auth.bot(request))) return json({ error: "unauthorized" }, 401, cors);
      if (!m[1] && request.method === "GET") return botList(env, cors);
      if (m[1] && !m[3] && request.method === "GET") return botVerify(env, m[1], m[2], cors);
      if (m[1] && m[3] && request.method === "POST") return botExecuted(env, m[1], m[2], await read(request), cors);
    }
    return json({ error: "not_found" }, 404, cors);
  }
  return { handle };
}
