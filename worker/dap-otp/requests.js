// Requests folder: incoming transfers the owner didn't clearly make (dust, spam tokens, look-alike "address poisoning" senders)
// are kept out of History and listed under each coin's Requests folder. The owner can move any item between the two; that choice
// is stored in KV and always wins. Senders of items still in Requests are never offered as a send-to address.
export const CHOICES_KEY = "activity:requests:choices:v1";
export const SENDERS_KEY = "activity:requests:senders:v1";
const lc = (s) => String(s || "").toLowerCase();
// Below these an incoming transfer is dust (address-poisoning bait). USD rule first when a value is known.
const DUST_USD = 0.01;
const DUST_QTY = { XRP: 0.005, DOGE: 0.05, BTC: 0.00000546, CBBTC: 0.00000546, ETH: 0.000003, BNB: 0.00001, SOL: 0.00005, SHIB: 1000, PEPE: 1000, BABYDOGE: 10000000, USDC: 0.01 };

export function rowDir(r) { return r.dir || r.direction || (r.type === "withdraw" ? "out" : "in"); }
export function rowSymbol(r, fallback) { return String(r.symbol || fallback || "").toUpperCase(); }
export function rowQty(r) { const q = r.qty != null ? r.qty : r.xrp != null ? r.xrp : r.btc != null ? r.btc : null; return q == null ? null : Number(q); }
export function reqKey(r, chain, sym) {
  const h = lc(r.txHash || r.txid || r.hash || r.id);
  const s = r.unknownToken ? lc(r.contract || "token") : rowSymbol(r, sym).replace(/[^A-Z0-9._-]/g, "");
  return [lc(r.chain || chain), h, s || "x", rowDir(r)].join(":").slice(0, 200);
}
// Same first 4 and last 4 characters (after any 0x) as a known address, but a different address.
export function lookalike(a, known) {
  const x = lc(a).replace(/^0x/, "");
  if (x.length < 12) return null;
  for (const k of known) {
    const y = lc(k).replace(/^0x/, "");
    if (!y || y === x || y.length < 12) continue;
    if (x.slice(0, 4) === y.slice(0, 4) && x.slice(-4) === y.slice(-4)) return k;
  }
  return null;
}
/** Bucket for one row: { bucket: "history" | "requests", reason } (before the owner's own choice). */
export function classifyRow(r, { known = [], sym = "" } = {}) {
  const dir = rowDir(r);
  if (r.unknownToken) return { bucket: "requests", reason: "Unknown token (likely spam)" };
  if (r.dust || r.folder === "requests") return { bucket: "requests", reason: "Dust amount (possible address poisoning)", dust: true };
  if (dir !== "in") return { bucket: "history", reason: "" };
  if (r.counterparty && lookalike(r.counterparty, known)) return { bucket: "requests", reason: "Sender looks like one of your addresses (possible address poisoning)" };
  const q = rowQty(r), v = r.value != null ? Number(r.value) : null;
  const s = rowSymbol(r, sym);
  if (v != null && Number.isFinite(v) && v > 0 && v < DUST_USD) return { bucket: "requests", reason: "Dust amount (possible address poisoning)", dust: true };
  if ((v == null || !Number.isFinite(v)) && q != null && DUST_QTY[s] != null && q > 0 && q < DUST_QTY[s]) return { bucket: "requests", reason: "Dust amount (possible address poisoning)", dust: true };
  return { bucket: "history", reason: "" };
}
export async function readChoices(env) {
  try { return JSON.parse((await env.OTP_KV.get(CHOICES_KEY)) || "{}") || {}; } catch { return {}; }
}
export async function readRequestSenders(env) {
  try { const m = JSON.parse((await env.OTP_KV.get(SENDERS_KEY)) || "{}") || {}; return Object.keys(m); } catch { return []; }
}
/**
 * Tags every row with bucket ("history" | "requests"), requestReason, requestKey and moved (owner override). Also records the senders
 * of incoming Requests items (so no send-to picker offers them) and drops senders the owner moved to History.
 */
export async function applyRequests(env, rows, { chain = "", sym = "", own = [] } = {}) {
  if (!Array.isArray(rows) || !rows.length) return { rows: rows || [], requestSenders: await readRequestSenders(env) };
  const choices = await readChoices(env);
  const known = [...own, ...rows.filter((r) => rowDir(r) === "out" && r.counterparty && !r.unknownToken).map((r) => r.counterparty)].filter(Boolean);
  const autos = new Map(rows.map((r) => [r, classifyRow(r, { known, sym })]));
  // A tiny transfer is not dust when it comes from a sender that also made a real deposit (or one you sent to), or, with no
  // sender on record, when a real deposit of the same coin on the same network followed within 2 hours (a test send first).
  const realIn = rows.filter((r) => (!r.source || r.source === "onchain") && rowDir(r) === "in" && autos.get(r).bucket === "history");
  const trustedFrom = new Set([...known, ...realIn.map((r) => r.counterparty)].filter(Boolean).map(lc));
  const testSend = (r) => realIn.some((x) => lc(x.chain) === lc(r.chain) && rowSymbol(x, sym) === rowSymbol(r, sym) && Math.abs(Date.parse(x.at) - Date.parse(r.at)) <= 2 * 3600 * 1000);
  const out = rows.map((r) => {
    if (r.source && r.source !== "onchain") return r;   // only on-chain transfers are sorted; Robinhood/order rows are left as they are
    const key = reqKey(r, chain, sym);
    let auto = autos.get(r);
    if (auto.dust && !r.dust && ((r.counterparty && trustedFrom.has(lc(r.counterparty))) || (!r.counterparty && testSend(r)))) auto = { bucket: "history", reason: "" };
    const pick = choices[key];
    const bucket = pick === "history" || pick === "requests" ? pick : auto.bucket;
    return { ...r, bucket, requestReason: bucket === "requests" ? (auto.reason || "Moved to Requests") : "", requestKey: key, moved: !!pick && pick !== auto.bucket };
  });
  let senders = {};
  try { senders = JSON.parse((await env.OTP_KV.get(SENDERS_KEY)) || "{}") || {}; } catch { senders = {}; }
  let changed = false;
  const trusted = new Set(out.filter((r) => r.bucket === "history" && r.counterparty).map((r) => lc(r.counterparty)));
  for (const r of out) {
    if (r.bucket !== "requests" || rowDir(r) !== "in" || !r.counterparty) continue;
    const a = lc(r.counterparty);
    if (trusted.has(a) || senders[a]) continue;
    senders[a] = { chain: r.chain || chain, at: new Date().toISOString() };
    changed = true;
  }
  for (const a of Object.keys(senders)) if (trusted.has(a)) { delete senders[a]; changed = true; }
  if (changed) { try { await env.OTP_KV.put(SENDERS_KEY, JSON.stringify(senders)); } catch { /* best effort */ } }
  return { rows: out, requestSenders: Object.keys(senders) };
}
/** Owner moves one item: bucket "history" or "requests". counterparty lets the sender list update right away. */
export async function setChoice(env, { key, bucket, counterparty }) {
  if (typeof key !== "string" || !/^[a-z0-9:._-]{3,200}$/i.test(key) || key.split(":").length !== 4) return { error: "invalid_key" };
  if (bucket !== "history" && bucket !== "requests") return { error: "invalid_bucket" };
  const choices = await readChoices(env);
  choices[key] = bucket;
  const keys = Object.keys(choices);
  if (keys.length > 2000) for (const k of keys.slice(0, keys.length - 2000)) delete choices[k];
  await env.OTP_KV.put(CHOICES_KEY, JSON.stringify(choices));
  let senders = {};
  try { senders = JSON.parse((await env.OTP_KV.get(SENDERS_KEY)) || "{}") || {}; } catch { senders = {}; }
  const a = lc(counterparty);
  if (a && /^[a-z0-9]{20,64}$/.test(a.replace(/^0x/, ""))) {
    if (bucket === "history") delete senders[a]; else senders[a] = { chain: key.split(":")[0], at: new Date().toISOString() };
    await env.OTP_KV.put(SENDERS_KEY, JSON.stringify(senders));
  }
  return { ok: true, key, bucket, requestSenders: Object.keys(senders) };
}
