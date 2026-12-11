// Website approvals (owner 2FA code) for pending order requests. Pure helpers shared by orders.js, wallet.js and approvals.js.
// An approval is {approvedAt, expiresAt, method:"2fa", factor, hash, by, usedAt}. The hash covers the exact order fields,
// so changing any of them (or a different order) invalidates it. It expires 15 minutes after it is given if not executed.
export const APPROVAL_TTL_MS = 15 * 60 * 1000;

const num = (x) => (x == null ? null : Number(x));
// Canonical, ordered field list per venue. venue: "robinhood" (orders.js) | "wallet" (wallet.js).
export function approvalFields(venue, o) {
  if (venue === "robinhood") {
    return { venue, id: o.id, source: o.source || null, assetClass: o.assetClass, side: o.side, symbol: o.symbol, amountType: o.amountType, amount: num(o.amount),
      orderType: o.orderType || "market", limitPrice: num(o.limitPrice), timeInForce: o.timeInForce || null,
      ...(o.marketHours === "extended_hours" ? { marketHours: "extended_hours" } : {}) };   // only added when set, so existing approvals keep their hash
  }
  return { venue: "wallet", id: o.id, source: o.source || null, side: o.side, kind: o.kind || null, symbol: o.symbol, chain: o.chain || null, to: o.to ? (o.chain === "solana" || o.chain === "xrpl" ? String(o.to) : String(o.to).toLowerCase()) : null,   // base58 is case-sensitive
    amountType: o.amountType, amount: num(o.amount),
    ...(o.chain === "xrpl" ? { destinationTag: o.destinationTag == null || o.destinationTag === "" ? null : String(o.destinationTag) } : {}) };   // XRP only, so existing approvals keep their hash
}
export async function orderHash(venue, o) {
  const data = new TextEncoder().encode(JSON.stringify(approvalFields(venue, o)));
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}
// -> {valid, reason} where reason is none | used | expired | changed
export async function approvalStatus(venue, o, now = Date.now()) {
  const a = o && o.approval;
  if (!a || a.method !== "2fa") return { valid: false, reason: "none" };
  if (a.usedAt) return { valid: false, reason: "used", approval: a };
  if (now >= Date.parse(a.expiresAt)) return { valid: false, reason: "expired", approval: a };
  if (a.hash !== (await orderHash(venue, o))) return { valid: false, reason: "changed", approval: a };
  return { valid: true, approval: a };
}
export function markApprovalUsed(o, note) {
  if (o && o.approval && !o.approval.usedAt) { o.approval.usedAt = new Date().toISOString(); if (note) o.approval.usedFor = String(note).slice(0, 40); return true; }
  return false;
}
