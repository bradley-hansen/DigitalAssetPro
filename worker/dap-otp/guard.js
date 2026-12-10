// GeminiGuard: ONE Durable Object instance (idFromName("gemini-guard")) that enforces every Gemini
// money limit at ENQUEUE time with strong consistency (KV is eventually consistent, so it is only
// used for logs/display). Each request runs to completion in the object's input gate, so a
// check-and-reserve can never interleave with another one: two concurrent runs/chats cannot together
// exceed the daily cap, the per-order cap or the cash reserve, and cannot create duplicates.
//
// State (single key "s", SQLite-backed storage on the Workers Free plan):
//   ledger[]   {rid, orderKey, day(ET), symbol, side, usd, state: pending|spent|released, orderId, at}
//   orderIdem  {"runId|SYMBOL|side": rid}      enqueue idempotency
//   lock       {runId, until}                  one Gemini run at a time
//   cool       {kind: ts}                      "Run now" cooldown
//   idem       {key: {runId, at}}              per-click idempotency keys
//   auto       {day: runId}                    one automatic run per ET day
//   sends      {orderId: {day, usd, state, at}} Solana sends: one claim per order ever (never re-sent), atomic $/day cap
// Spend counts pending + spent entries; entries are released (spend freed) when the order is
// declined / rejected / failed / canceled / canceled_by_user.
import { tonRetryAlarm } from "./wallet.js";
const DAY_MS = 86400000;
const PENDING = ["awaiting_approval", "approved"];
const SPENT = ["awaiting_robinhood_app", "placed", "partially_filled", "filled"];
const RELEASED = ["declined", "rejected", "failed", "canceled", "canceled_by_user"];
const r2 = (n) => Math.round(n * 100) / 100;

export class GeminiGuard {
  constructor(state, env) { this.state = state; this.env = env; }

  // $MISSION buy retries: a SEPARATE instance per order (idFromName("ton-retry:<orderId>")), so none of this touches the Gemini ledger state above.
  // One alarm at a time; the alarm only calls tonRetryAlarm, which re-reads the order and re-checks the website approval before doing anything.
  async tonRetrySchedule(b) {
    const now = Date.now(), at = Number(b.at);
    if (!/^[A-Za-z0-9_]{4,64}$/.test(String(b.orderId)) || !["retry", "expire", "check"].includes(b.kind) || !Number.isFinite(at) || at > now + 20 * 60000) return Response.json({ ok: false, error: "bad_job" }, { status: 400 });
    await this.state.storage.put("tonRetry", { orderId: String(b.orderId), kind: b.kind, at });
    await this.state.storage.setAlarm(Math.max(at, now + 1000));
    return Response.json({ ok: true, at });
  }
  async alarm() {
    const job = await this.state.storage.get("tonRetry");
    if (!job) return;
    await this.state.storage.delete("tonRetry");   // consumed first: a platform alarm retry can never run the same job twice
    const runs = ((await this.state.storage.get("tonRetryRuns")) || 0) + 1;
    await this.state.storage.put("tonRetryRuns", runs);
    const schedule = async (at, kind) => { await this.state.storage.put("tonRetry", { orderId: job.orderId, kind, at }); await this.state.storage.setAlarm(Math.max(at, Date.now() + 1000)); return true; };
    try { await tonRetryAlarm(this.env, job.orderId, job.kind, runs, schedule); } catch (e) { console.error("ton retry alarm", String((e && e.message) || e).slice(0, 120)); }
  }

  async fetch(request) {
    let b;
    try { b = await request.json(); } catch { return Response.json({ ok: false, error: "bad_body" }, { status: 400 }); }
    if (b && b.op === "ton_retry_schedule") return this.tonRetrySchedule(b);
    const now = Date.now();
    const s = (await this.state.storage.get("s")) || {};
    s.ledger = s.ledger || []; s.orderIdem = s.orderIdem || {}; s.cool = s.cool || {}; s.idem = s.idem || {}; s.auto = s.auto || {};
    // prune
    s.ledger = s.ledger.filter((e) => now - e.at < 4 * DAY_MS).slice(-500);
    for (const k of Object.keys(s.idem)) if (now - s.idem[k].at > 600000) delete s.idem[k];
    for (const k of Object.keys(s.orderIdem)) if (!s.ledger.some((e) => e.orderKey === k)) delete s.orderIdem[k];
    for (const e of s.ledger) if (e.state === "pending" && !e.orderId && now - e.at > 600000) e.state = "released"; // orphaned reservation
    if (s.lock && s.lock.until <= now) s.lock = null;
    s.sends = s.sends || {};
    for (const k of Object.keys(s.sends)) if (now - s.sends[k].at > 45 * DAY_MS) delete s.sends[k];
    const out = this.op(s, b, now);
    await this.state.storage.put("s", s);
    return Response.json(out);
  }

  spent(s, day) { return r2(s.ledger.filter((e) => e.day === day && e.state !== "released").reduce((a, e) => a + e.usd, 0)); }
  pendingBuys(s) { return r2(s.ledger.filter((e) => e.state === "pending" && e.side === "buy").reduce((a, e) => a + e.usd, 0)); }

  op(s, b, now) {
    switch (b.op) {
      case "lock": {
        if (b.idemKey && s.idem[b.idemKey]) return { ok: false, error: "duplicate", runId: s.idem[b.idemKey].runId };
        if (s.lock) return { ok: false, error: "run_in_progress", runId: s.lock.runId };
        const cdMs = Number(b.cooldownMs) || 0;
        if (cdMs && s.cool[b.kind] && now - s.cool[b.kind] < cdMs) return { ok: false, error: "too_soon", retryAfterSec: Math.ceil((cdMs - (now - s.cool[b.kind])) / 1000) };
        if (b.autoOnce && s.auto[b.day]) return { ok: false, error: "already_ran_today", runId: s.auto[b.day] };
        s.lock = { runId: b.runId, until: now + (Number(b.ttlMs) || 180000) };
        if (cdMs) s.cool[b.kind] = now;
        if (b.idemKey) s.idem[b.idemKey] = { runId: b.runId, at: now };
        if (b.autoOnce) s.auto[b.day] = b.runId;
        return { ok: true };
      }
      case "unlock": {
        if (s.lock && s.lock.runId === b.runId) s.lock = null;
        if (b.failed && b.day && s.auto[b.day] === b.runId) delete s.auto[b.day];
        return { ok: true };
      }
      case "reserve": {
        const usd = r2(Number(b.usd));
        if (!Number.isFinite(usd) || usd <= 0) return { ok: false, error: "invalid_amount" };
        if (s.orderIdem[b.orderKey]) return { ok: false, error: "duplicate_in_run" };
        if (usd > Number(b.perOrderCap)) return { ok: false, error: "over_per_order_cap", cap: Number(b.perOrderCap) };
        const spent = this.spent(s, b.day);
        const remaining = r2(Number(b.dailyCap) - spent);
        if (usd > remaining) return { ok: false, error: "over_daily_cap", remaining: Math.max(0, remaining), spentToday: spent };
        if (s.ledger.some((e) => e.state === "pending" && e.symbol === b.symbol && e.side === b.side)) return { ok: false, error: "duplicate_pending" };
        if (b.side === "buy") {
          const avail = r2(Number(b.buyingPower) - Number(b.otherPendingBuyUsd || 0) - this.pendingBuys(s) - Number(b.cashReserve));
          if (usd > avail) return { ok: false, error: "breaches_cash_reserve", available: Math.max(0, avail), cashReserve: Number(b.cashReserve) };
        } else {
          const pend = r2(s.ledger.filter((e) => e.state === "pending" && e.side === "sell" && e.symbol === b.symbol).reduce((a, e) => a + e.usd, 0));
          if (pend + usd > Number(b.holdingValue) + 0.005) return { ok: false, error: "exceeds_holding" };
        }
        const rid = "res_" + now.toString(36) + Math.random().toString(36).slice(2, 8);
        s.ledger.push({ rid, orderKey: b.orderKey, day: b.day, symbol: b.symbol, side: b.side, usd, state: "pending", orderId: null, at: now });
        s.orderIdem[b.orderKey] = rid;
        return { ok: true, rid, spentToday: r2(spent + usd), remainingToday: r2(remaining - usd) };
      }
      case "bind": {
        const e = s.ledger.find((x) => x.rid === b.rid);
        if (e) e.orderId = b.orderId;
        return { ok: !!e };
      }
      case "release": {
        const e = s.ledger.find((x) => x.rid === b.rid);
        if (e) e.state = "released";
        return { ok: !!e };
      }
      case "status": {
        const e = s.ledger.find((x) => x.orderId === b.orderId);
        if (!e) return { ok: true, tracked: false };
        const st = String(b.status);
        if (PENDING.includes(st)) e.state = "pending";
        else if (SPENT.includes(st)) e.state = "spent";
        else if (RELEASED.includes(st)) e.state = "released";
        return { ok: true, tracked: true, state: e.state };
      }
      case "sendClaim": {
        // Check-and-reserve in one step: a second claim for the same order (a retry or a race) always fails.
        const key = String(b.key || "");
        if (!key) return { ok: false, error: "bad_key" };
        if (s.sends[key]) return { ok: false, error: "already_claimed", state: s.sends[key].state };
        const usd = r2(Number(b.usd));
        if (!Number.isFinite(usd) || usd <= 0) return { ok: false, error: "invalid_amount" };
        if (usd > Number(b.perSendCap) + 0.005) return { ok: false, error: "over_per_send_cap", cap: Number(b.perSendCap) };
        const mine = r2(Object.values(s.sends).filter((e) => e.day === b.day && e.state !== "released").reduce((a, e) => a + e.usd, 0));
        const spent = r2(mine + Math.max(0, Number(b.otherSpent) || 0));
        if (spent + usd > Number(b.dailyCap) + 0.005) return { ok: false, error: "over_daily_cap", remaining: Math.max(0, r2(Number(b.dailyCap) - spent)), spentToday: spent };
        s.sends[key] = { day: b.day, usd, state: "claimed", at: now };
        return { ok: true, spentToday: r2(spent + usd) };
      }
      case "sendRelease": {
        // Frees the day-cap amount for a send that provably didn't move funds. The claim itself stays (never re-sent).
        const e = s.sends[String(b.key || "")];
        if (e) e.state = "released";
        return { ok: !!e };
      }
      case "summary": {
        return { ok: true, spentToday: this.spent(s, b.day), pendingBuys: this.pendingBuys(s), locked: !!s.lock, lockRunId: s.lock ? s.lock.runId : null, entriesToday: s.ledger.filter((e) => e.day === b.day).length, autoRunId: (s.auto && s.auto[b.day]) || null };
      }
      default: return { ok: false, error: "bad_op" };
    }
  }
}
