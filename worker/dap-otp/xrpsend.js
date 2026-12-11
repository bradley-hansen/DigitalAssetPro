// XRP sends from the XRP Hot Wallet (rhaehY8C4hGXBHyhF2fSYBD35ktB8o5T44) on the XRP Ledger.
//
// The signing key is the Hot Wallet's XRPL family seed, a Worker secret Bradley adds in Cloudflare himself:
//   XRP_WALLET_SEED   (sEd... = ed25519, what tools/new-xrp-wallet.js makes; s... = secp256k1 also works)
// Nothing here ever returns, logs or stores the seed or anything derived from its secret half. Before every
// signature the classic address derived from the seed must equal XRP_HOT_ADDRESS, and the signature is verified
// with the derived public key before anything is broadcast. On any mismatch it refuses to sign.
//
// Every guard is enforced HERE, at execution, not only when the request was created:
//   approval: chat yes (confirm "approved_in_chat") or a website 2FA approval with the exact order hash (single use, 15 min)
//   $25 per send / $50 per ET day caps (cfg.maxTradeUsd / cfg.maxDailyUsd), the day cap atomically in the GeminiGuard Durable Object
//   recipient: his own XRP Vault (rwFVD477o9imXNCUyZ6dv1mtHNDKbKddPk) needs no Allow-list entry; any other address must be on the
//     Allow list (chain "xrpl", exact match) and past its 48h hold
//   transfer protection threshold + delay (a hold is placed at execution if the rolling total now crosses it)
//   XRPL reserve: the Hot Wallet keeps base reserve + 0.2 XRP per owned object + 0.01 XRP fee buffer after amount + fee
//   an unactivated destination must receive at least the base reserve (1 XRP); a destination that requires a tag gets one
//   classic r-address with a valid checksum, not the Hot Wallet itself; optional destination tag 0..4294967295
//   one execution per order (Durable Object claim + signed blob and hash recorded before broadcast; a signed tx is never re-signed)
// A signed Payment carries LastLedgerSequence, so every order ends: confirmed (with TXID), failed on the ledger (fee only),
// or "didn't go through" once the ledger passed LastLedgerSequence without it (nothing sent).
import { secp256k1 } from "./ethers-lite.js";
import { XRP_HOT_ADDRESS, XRP_VAULT_ADDRESS, XRP_LABELS, xrpSendGuard, xrpPrice, bustXrpCaches } from "./xrp.js";
import {
  loadProtect, rollingSendUsd, holdActive, spentToday, setStatus, saveOrder, loadAllow, etDate, entryUsableMs, isInstantEntry,
} from "./wallet.js";
import { approvalStatus, markApprovalUsed } from "./approval-core.js";

export const XRP_SECRET = "XRP_WALLET_SEED";
export const XRP_FEE_BUFFER_DROPS = 10000n;                   // 0.01 XRP always kept on top of the reserve
export const XRP_DEFAULT_RESERVE = { base: 1000000n, inc: 200000n };   // 1 XRP + 0.2 XRP per owned object (used only if the servers don't say)
export const XRP_MAX_FEE_DROPS = 5000n;                        // 0.005 XRP: never pay more than this network fee
export const XRP_LEDGER_WINDOW = 20;                           // LastLedgerSequence = validated ledger + 20 (about 80 seconds)
export const XRPL_SEND_RPCS = ["https://s1.ripple.com:51234/", "https://s2.ripple.com:51234/", "https://xrplcluster.com/"];
export const XRP_TX_URL = "https://xrpscan.com/tx/";
const LSF_REQUIRE_DEST_TAG = 0x00020000, LSF_DISALLOW_XRP = 0x00080000, LSF_DEPOSIT_AUTH = 0x01000000;
const ALPHA = "rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz";
const round2 = (n) => Math.round(n * 100) / 100;
const round4 = (n) => Math.round(n * 10000) / 10000;
const dropsToXrp = (d) => Number(BigInt(d)) / 1e6;
let sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export function _setSleepForTests(f) { sleep = f; }

/* ------------------------------ bytes, hashes, base58 ------------------------------ */
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("").toUpperCase();
const unhex = (s) => Uint8Array.from(String(s).match(/../g) || [], (h) => parseInt(h, 16));
const concat = (...arrs) => { const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0)); let o = 0; for (const a of arrs) { out.set(a, o); o += a.length; } return out; };
const u32 = (n) => Uint8Array.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
async function sha256(b) { return new Uint8Array(await crypto.subtle.digest("SHA-256", b)); }
export async function sha512Half(b) { return new Uint8Array(await crypto.subtle.digest("SHA-512", b)).slice(0, 32); }
const bytesToBig = (b) => b.reduce((a, x) => (a << 8n) | BigInt(x), 0n);
const bigTo32 = (n) => { const out = new Uint8Array(32); for (let i = 31; i >= 0; i--) { out[i] = Number(n & 255n); n >>= 8n; } return out; };

// RIPEMD-160 (account IDs). Small, pure JS; checked against known vectors in tools/test-xrp-send.mjs.
export function ripemd160(msg) {
  const zl = [0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,7,4,13,1,10,6,15,3,12,0,9,5,2,14,11,8,3,10,14,4,9,15,8,1,2,7,0,6,13,11,5,12,1,9,11,10,0,8,12,4,13,3,7,15,14,5,6,2,4,0,5,9,7,12,2,10,14,1,3,8,11,6,15,13];
  const zr = [5,14,7,0,9,2,11,4,13,6,15,8,1,10,3,12,6,11,3,7,0,13,5,10,14,15,8,12,4,9,1,2,15,5,1,3,7,14,6,9,11,8,12,2,10,0,4,13,8,6,4,1,3,11,15,0,5,12,2,13,9,7,10,14,12,15,10,4,1,5,8,7,6,2,13,14,0,3,9,11];
  const sl = [11,14,15,12,5,8,7,9,11,13,14,15,6,7,9,8,7,6,8,13,11,9,7,15,7,12,15,9,11,7,13,12,11,13,6,7,14,9,13,15,14,8,13,6,5,12,7,5,11,12,14,15,14,15,9,8,9,14,5,6,8,6,5,12,9,15,5,11,6,8,13,12,5,12,13,14,11,8,5,6];
  const sr = [8,9,9,11,13,15,15,5,7,7,8,11,14,14,12,6,9,13,15,7,12,8,9,11,7,7,12,7,6,15,13,11,9,7,15,11,8,6,6,14,12,13,5,14,13,13,7,5,15,5,8,11,14,14,6,14,6,9,12,9,12,5,15,8,8,5,12,9,12,5,14,6,8,13,6,5,15,13,11,11];
  const hl = [0x00000000, 0x5a827999, 0x6ed9eba1, 0x8f1bbcdc, 0xa953fd4e], hr = [0x50a28be6, 0x5c4dd124, 0x6d703ef3, 0x7a6d76e9, 0x00000000];
  const rotl = (x, n) => (x << n) | (x >>> (32 - n));
  const f = (j, x, y, z) => j < 16 ? x ^ y ^ z : j < 32 ? (x & y) | (~x & z) : j < 48 ? (x | ~y) ^ z : j < 64 ? (x & z) | (y & ~z) : x ^ (y | ~z);
  const len = msg.length, padLen = ((len + 8) >> 6) * 64 + 64;
  const m = new Uint8Array(padLen); m.set(msg); m[len] = 0x80;
  const bits = len * 8; for (let i = 0; i < 4; i++) m[padLen - 8 + i] = (bits >>> (8 * i)) & 255;
  const hi = Math.floor(bits / 2 ** 32); for (let i = 0; i < 4; i++) m[padLen - 4 + i] = (hi >>> (8 * i)) & 255;
  let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
  const X = new Array(16);
  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) X[i] = m[off + 4 * i] | (m[off + 4 * i + 1] << 8) | (m[off + 4 * i + 2] << 16) | (m[off + 4 * i + 3] << 24);
    let al = h0, bl = h1, cl = h2, dl = h3, el = h4, ar = h0, br = h1, cr = h2, dr = h3, er = h4;
    for (let j = 0; j < 80; j++) {
      let t = (rotl((al + f(j, bl, cl, dl) + X[zl[j]] + hl[j >> 4]) | 0, sl[j]) + el) | 0;
      al = el; el = dl; dl = rotl(cl, 10); cl = bl; bl = t;
      t = (rotl((ar + f(79 - j, br, cr, dr) + X[zr[j]] + hr[j >> 4]) | 0, sr[j]) + er) | 0;
      ar = er; er = dr; dr = rotl(cr, 10); cr = br; br = t;
    }
    const t = (h1 + cl + dr) | 0; h1 = (h2 + dl + er) | 0; h2 = (h3 + el + ar) | 0; h3 = (h4 + al + br) | 0; h4 = (h0 + bl + cr) | 0; h0 = t;
  }
  const out = new Uint8Array(20);
  [h0, h1, h2, h3, h4].forEach((h, i) => { for (let k = 0; k < 4; k++) out[4 * i + k] = (h >>> (8 * k)) & 255; });
  return out;
}

function b58encode(bytes) {
  let n = bytesToBig(bytes), s = "";
  while (n > 0n) { s = ALPHA[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b === 0) s = ALPHA[0] + s; else break; }
  return s;
}
function b58decode(s) {
  let n = 0n;
  for (const c of s) { const v = ALPHA.indexOf(c); if (v < 0) throw new Error("bad_base58"); n = n * 58n + BigInt(v); }
  const body = []; while (n > 0n) { body.unshift(Number(n & 255n)); n >>= 8n; }
  let pad = 0; for (const c of s) { if (c === ALPHA[0]) pad++; else break; }
  return Uint8Array.from([...new Array(pad).fill(0), ...body]);
}
async function checkEncode(payload) { const c = (await sha256(await sha256(payload))).slice(0, 4); return b58encode(concat(payload, c)); }
async function checkDecode(s) {
  const b = b58decode(s);
  if (b.length < 5) throw new Error("bad_checksum");
  const payload = b.slice(0, -4), c = (await sha256(await sha256(payload))).slice(0, 4);
  if (!c.every((x, i) => x === b[b.length - 4 + i])) throw new Error("bad_checksum");
  return payload;
}
export async function accountIdFromPublicKey(pub33) { return ripemd160(await sha256(pub33)); }
export async function encodeAccountId(id20) { return checkEncode(concat(Uint8Array.of(0), id20)); }
export async function decodeAccountId(address) {
  const p = await checkDecode(address);
  if (p.length !== 21 || p[0] !== 0) throw new Error("bad_address");
  return p.slice(1);
}
export async function addressFromPublicKey(pub33) { return encodeAccountId(await accountIdFromPublicKey(pub33)); }

/* ------------------------------ seeds and keys (never exposed) ------------------------------ */
// -> {type: "ed25519"|"secp256k1", entropy: 16 bytes}. Throws a generic error (never the input) when the format is wrong.
export async function decodeSeed(raw) {
  const s = String(raw || "").trim();
  if (!/^s[1-9A-HJ-NP-Za-km-z]{20,40}$/.test(s)) throw new Error("xrp_seed_invalid");
  let p;
  try { p = await checkDecode(s); } catch { throw new Error("xrp_seed_invalid"); }
  if (p.length === 19 && p[0] === 0x01 && p[1] === 0xe1 && p[2] === 0x4b) return { type: "ed25519", entropy: p.slice(3) };
  if (p.length === 17 && p[0] === 0x21) return { type: "secp256k1", entropy: p.slice(1) };
  throw new Error("xrp_seed_invalid");
}
const PKCS8_ED25519 = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);
const ED_ALGS = [{ name: "Ed25519" }, { name: "NODE-ED25519", namedCurve: "NODE-ED25519" }];
const fromB64url = (s) => { const t = String(s).replace(/-/g, "+").replace(/_/g, "/"); const bin = atob(t + "===".slice((t.length + 3) % 4)); return Uint8Array.from(bin, (c) => c.charCodeAt(0)); };
async function edVerify(pub32, sig, msg) {
  for (const alg of ED_ALGS) { try { return await crypto.subtle.verify(alg, await crypto.subtle.importKey("raw", pub32, alg, false, ["verify"]), sig, msg); } catch { /* next */ } }
  return false;
}
const N = secp256k1.CURVE.n;
async function secpScalar(prefix) {
  for (let i = 0; i < 0xffffffff; i++) {
    const k = bytesToBig(await sha512Half(concat(prefix, u32(i))));
    if (k > 0n && k < N) return k;
  }
  throw new Error("xrp_seed_invalid");
}
// XRPL key pair from a family seed. -> {type, publicKey (33 bytes), sign(msg) -> signature bytes, verify(msg, sig) -> bool}
export async function keypairFromSeed(raw) {
  const { type, entropy } = await decodeSeed(raw);
  if (type === "ed25519") {
    const priv = await sha512Half(entropy);
    const der = new Uint8Array(48); der.set(PKCS8_ED25519); der.set(priv, 16);
    let key = null, alg = null, pub = null;
    for (const a of ED_ALGS) {
      try {
        const k = await crypto.subtle.importKey("pkcs8", der, a, true, ["sign"]);
        const jwk = await crypto.subtle.exportKey("jwk", k);
        if (jwk && jwk.x) { key = k; alg = a; pub = fromB64url(jwk.x); break; }
      } catch { /* next */ }
    }
    priv.fill(0);
    if (!key || !pub || pub.length !== 32) throw new Error("ed25519_unavailable");
    return { type, publicKey: concat(Uint8Array.of(0xed), pub),
      sign: async (msg) => new Uint8Array(await crypto.subtle.sign(alg, key, msg)),
      verify: async (msg, sig) => edVerify(pub, sig, msg) };
  }
  const root = await secpScalar(entropy);
  const rootPub = secp256k1.getPublicKey(bigTo32(root), true);
  const tweak = await secpScalar(concat(rootPub, u32(0)));        // account index 0
  const priv = bigTo32((root + tweak) % N);
  const pub = secp256k1.getPublicKey(priv, true);
  return { type, publicKey: pub,
    sign: async (msg) => secp256k1.sign(await sha512Half(msg), priv, { lowS: true }).toDERRawBytes(),
    verify: async (msg, sig) => { try { return secp256k1.verify(sig, await sha512Half(msg), pub, { lowS: true }); } catch { return false; } } };
}

let signerCache = null;   // {fp, state}; fp is a SHA-256 of the secret so a rotated secret re-checks. Never the secret itself.
export function _resetXrpSignerCache() { signerCache = null; }
// -> {present, valid, match, keyType, signer?}. signer is only used inside this file.
export async function loadXrpSigner(env) {
  const raw = env && String(env[XRP_SECRET] || "").trim();
  if (!raw) return { present: false, valid: false, match: false };
  const fp = hex(await sha256(new TextEncoder().encode(XRP_SECRET + "|" + XRP_HOT_ADDRESS + "|" + raw)));
  if (signerCache && signerCache.fp === fp) return signerCache.state;
  let state;
  try {
    const kp = await keypairFromSeed(raw);
    const derived = await addressFromPublicKey(kp.publicKey);
    const match = derived === XRP_HOT_ADDRESS;
    state = { present: true, valid: true, match, keyType: kp.type };
    if (match) {
      const probe = new TextEncoder().encode("dap-xrp-key-check:" + XRP_HOT_ADDRESS);
      if (!(await kp.verify(probe, await kp.sign(probe)))) state = { present: true, valid: false, match: false, keyType: kp.type };
      else state.signer = { address: derived, publicKey: kp.publicKey, sign: kp.sign, verify: kp.verify };
    }
  } catch { state = { present: true, valid: false, match: false }; }
  signerCache = { fp, state };
  return state;
}
export const XRP_MSG = {
  missing: "XRP sends need your XRP Hot Wallet seed. Add it in Cloudflare as the secret XRP_WALLET_SEED on the dap-otp Worker, then try again. Nothing was sent.",
  invalid: "The XRP_WALLET_SEED secret in Cloudflare (dap-otp) isn't a valid XRP family seed (it should start with sEd or s). Nothing was sent.",
  mismatch: "The XRP_WALLET_SEED secret in Cloudflare (dap-otp) belongs to a different XRP account, not your XRP Hot Wallet rhaehY8C4hGXBHyhF2fSYBD35ktB8o5T44. Nothing was signed or sent.",
};
// Public setup state (no secret, no derived key). The secret NAME is shown so Bradley knows what to add.
export async function xrpSendSetup(env) {
  const k = await loadXrpSigner(env);
  const st = { ready: !!(k.present && k.valid && k.match), key: k.present, keyValid: k.valid, match: k.present && k.valid ? k.match : null, secretName: XRP_SECRET, worker: "dap-otp" };
  if (!k.present) st.message = XRP_MSG.missing;
  else if (!k.valid) st.message = XRP_MSG.invalid;
  else if (!k.match) st.message = XRP_MSG.mismatch;
  return st;
}

/* ------------------------------ Payment serialization (XRPL binary codec, Payment fields only) ------------------------------ */
const vl = (b) => { if (b.length > 192) throw new Error("vl_too_long"); return concat(Uint8Array.of(b.length), b); };
function xrpAmount(drops) {
  const d = BigInt(drops);
  if (d < 0n || d > 100000000000000000n) throw new Error("bad_amount");
  const v = d | 0x4000000000000000n;
  const out = new Uint8Array(8); let x = v; for (let i = 7; i >= 0; i--) { out[i] = Number(x & 255n); x >>= 8n; } return out;
}
// tx: {Account, Destination, Amount (drops string), Fee (drops string), Sequence, LastLedgerSequence, DestinationTag?, Flags?, SigningPubKey (hex), TxnSignature? (hex)}
export async function serializePayment(tx, { signing = false } = {}) {
  const parts = [];
  parts.push(Uint8Array.of(0x12, 0x00, 0x00));                                    // TransactionType = Payment (0)
  parts.push(Uint8Array.of(0x22), u32(Number(tx.Flags || 0) >>> 0));              // Flags
  parts.push(Uint8Array.of(0x24), u32(Number(tx.Sequence) >>> 0));                // Sequence
  if (tx.DestinationTag != null) parts.push(Uint8Array.of(0x2e), u32(Number(tx.DestinationTag) >>> 0));   // DestinationTag (UInt32 field 14)
  parts.push(Uint8Array.of(0x20, 0x1b), u32(Number(tx.LastLedgerSequence) >>> 0)); // LastLedgerSequence (UInt32 field 27)
  parts.push(Uint8Array.of(0x61), xrpAmount(tx.Amount));                          // Amount
  parts.push(Uint8Array.of(0x68), xrpAmount(tx.Fee));                             // Fee
  parts.push(Uint8Array.of(0x73), vl(unhex(tx.SigningPubKey)));                    // SigningPubKey
  if (!signing && tx.TxnSignature) parts.push(Uint8Array.of(0x74), vl(unhex(tx.TxnSignature)));   // TxnSignature
  parts.push(Uint8Array.of(0x81), vl(await decodeAccountId(tx.Account)));          // Account
  parts.push(Uint8Array.of(0x83), vl(await decodeAccountId(tx.Destination)));      // Destination
  return concat(...parts);
}
const STX = Uint8Array.of(0x53, 0x54, 0x58, 0x00), TXN = Uint8Array.of(0x54, 0x58, 0x4e, 0x00);
export async function signingData(tx) { return concat(STX, await serializePayment(tx, { signing: true })); }
export async function txHash(blob) { return hex(await sha512Half(concat(TXN, blob))); }
// Signs and self-verifies. -> {tx (with TxnSignature), blob (hex), hash}
export async function signPayment(tx, signer) {
  const unsigned = { ...tx, SigningPubKey: hex(signer.publicKey) };
  delete unsigned.TxnSignature;
  const data = await signingData(unsigned);
  const sig = await signer.sign(data);
  if (!(await signer.verify(data, sig))) throw new Error("signature_check_failed");
  const signed = { ...unsigned, TxnSignature: hex(sig) };
  const blob = await serializePayment(signed);
  return { tx: signed, blob: hex(blob), hash: await txHash(blob) };
}

/* ------------------------------ XRPL JSON-RPC ------------------------------ */
// Returns the server's `result` (including error results like txnNotFound); throws only when no server answered.
export async function xrplCall(method, params, urls = XRPL_SEND_RPCS) {
  let last;
  for (const url of urls) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 10000);
    try {
      const r = await fetch(url, { method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": "DigitalAssetPro/1.0 (+https://digitalassetpro.io)" },
        body: JSON.stringify({ method, params: [params || {}] }), signal: ctl.signal });
      if (!r.ok) throw new Error("http_" + r.status);
      const d = await r.json();
      if (d && d.result) {
        if (d.result.status === "error" && ["tooBusy", "noNetwork", "noCurrent", "noClosed", "slowDown", "internal", "notReady"].includes(d.result.error)) throw new Error(d.result.error);
        return d.result;
      }
      throw new Error("rpc_no_result");
    } catch (e) { last = e; } finally { clearTimeout(t); }
  }
  throw last || new Error("xrpl_unavailable");
}

/* ------------------------------ validation + plan ------------------------------ */
export const isXrpSend = (x) => !!(x && x.side === "send" && x.chain === "xrpl");
export const XRP_DEST_LABEL = (to) => (to === XRP_VAULT_ADDRESS ? XRP_LABELS.vault : null);
// Exact (case-sensitive) match: never compare XRP addresses lowercased.
export function findXrpAllowed(list, address) { return (list || []).find((e) => e.chain === "xrpl" && e.address === address) || null; }
export function parseXrpAmount(raw) {
  const s = String(raw == null ? "" : raw).trim();
  if (!/^\d+(\.\d{1,6})?$/.test(s)) return { error: /^\d+\.\d{7,}$/.test(s) ? "too_many_decimals" : "invalid_amount" };
  const [i, f = ""] = s.split(".");
  const drops = BigInt(i) * 1000000n + BigInt((f + "000000").slice(0, 6));
  if (drops <= 0n) return { error: "invalid_amount" };
  if (drops > 100000000000000000n) return { error: "invalid_amount" };
  return { drops, amount: Number(s) };
}
export async function validateXrpSendOrder(env, b) {
  const symbol = String((b && b.symbol) || "XRP").trim().toUpperCase();
  if (symbol !== "XRP") return { error: "invalid_symbol", allowed: ["XRP"] };
  const g = await xrpSendGuard(env, b && b.to, b && (b.destinationTag ?? b.memo));
  if (!g.ok) return { error: g.error, hint: g.hint || undefined };
  const amt = parseXrpAmount(b && b.amount);
  if (amt.error) return { error: amt.error, ...(amt.error === "too_many_decimals" ? { decimals: 6 } : {}) };
  const note = b.note ? String(b.note).replace(/[\u0000-\u001f]/g, " ").slice(0, 280) : "";
  if (b.purpose) return { error: "invalid_purpose" };
  const order = { symbol: "XRP", side: "send", kind: "send", amountType: "coins", amount: amt.amount, chain: "xrpl", to: g.address, destinationTag: g.memo ? g.memo : null, note };
  if (g.address === XRP_VAULT_ADDRESS) order.toLabel = XRP_LABELS.vault;
  return { order };
}

function reserveOf(state) {
  const v = state && state.state && state.state.validated_ledger;
  if (v && v.reserve_base != null && v.reserve_inc != null) return { base: BigInt(v.reserve_base), inc: BigInt(v.reserve_inc), ledger: Number(v.seq) || null, source: "server" };
  return { base: XRP_DEFAULT_RESERVE.base, inc: XRP_DEFAULT_RESERVE.inc, ledger: null, source: "default" };
}
// The open-ledger fee spikes to thousands of drops for a few seconds at the end of most ledgers (seen live: 10 -> 5020 -> 12641 drops).
// Normal: pay a small margin over the open-ledger fee. During a spike, pay just over the queue's minimum fee instead: the ledger queues it
// (terQUEUED) and applies it in the next ledger or two, well inside LastLedgerSequence; the same blob is re-broadcast until it settles.
// Only a full queue (minimum fee itself over the cap) counts as "fee too high".
function feeOf(f) {
  const d = f && f.drops;
  const big = (x) => { try { return x != null && x !== "" ? BigInt(x) : null; } catch { return null; } };
  const base = big(d && d.base_fee) || 10n;
  const open = big(d && d.open_ledger_fee) || big(d && d.minimum_fee) || base;
  const min = big(d && d.minimum_fee) || base;
  const pad = (x) => { const v = x + (x / 5n); return v < 12n ? 12n : v; };
  if (pad(open) <= XRP_MAX_FEE_DROPS) return { fee: pad(open), open, queued: false };
  return { fee: pad(min), open, queued: true };
}

// Fresh balances, reserve, fee, price and every money check. Signs nothing, sends nothing. -> {ok, plan, problems}
export async function planXrpSend(env, cfg, o, list, opts = {}) {
  const now = opts.now || Date.now();
  const problems = [];
  const g = await xrpSendGuard(env, o.to, o.destinationTag);
  if (!g.ok) problems.push({ error: g.error, hint: g.hint || undefined });
  const isVault = o.to === XRP_VAULT_ADDRESS;
  if (!isVault) {
    const allowed = findXrpAllowed(await loadAllow(env), o.to);
    if (!allowed) problems.push({ error: "recipient_not_allowlisted", to: o.to, chain: "xrpl" });
    else if (isInstantEntry(allowed)) problems.push({ error: "robinhood_entry_transfer_only", to: o.to });
    else if (now < entryUsableMs(allowed)) problems.push({ error: "recipient_pending", usableAt: new Date(entryUsableMs(allowed)).toISOString(), label: allowed.label });
  }
  const amt = parseXrpAmount(String(o.amount));
  if (amt.error) problems.push({ error: amt.error });
  const amountDrops = amt.drops || 0n;

  const [hotR, destR, stateR, feeR, px] = await Promise.all([
    xrplCall("account_info", { account: XRP_HOT_ADDRESS, ledger_index: "validated", strict: true }),
    xrplCall("account_info", { account: o.to, ledger_index: "validated", strict: true }),
    xrplCall("server_state", {}).catch(() => null),
    xrplCall("fee", {}).catch(() => null),
    xrpPrice().catch(() => null),
  ]);
  if (!hotR || !hotR.account_data) throw new Error(hotR && hotR.error === "actNotFound" ? "xrp_hot_not_activated" : "xrp_balance_unavailable");
  const hot = hotR.account_data;
  const balance = BigInt(hot.Balance), owner = BigInt(hot.OwnerCount || 0), sequence = Number(hot.Sequence);
  let destActivated = null, destFlags = 0;
  if (destR && destR.account_data) { destActivated = true; destFlags = Number(destR.account_data.Flags) || 0; }
  else if (destR && destR.error === "actNotFound") destActivated = false;
  else throw new Error("xrp_destination_unavailable");
  const rs = reserveOf(stateR);
  const ledger = rs.ledger || Number(hotR.ledger_index) || null;
  if (!ledger) throw new Error("xrp_ledger_unavailable");
  const { fee } = feeOf(feeR);
  if (fee > XRP_MAX_FEE_DROPS) problems.push({ error: "xrp_fee_too_high", feeXrp: dropsToXrp(fee), maxXrp: dropsToXrp(XRP_MAX_FEE_DROPS) });
  if (!(px > 0)) throw new Error("price_unavailable");

  if (destActivated === false && amountDrops < rs.base) problems.push({ error: "xrp_destination_not_activated", minXrp: dropsToXrp(rs.base) });
  if (destActivated && (destFlags & LSF_REQUIRE_DEST_TAG) && !o.destinationTag) problems.push({ error: "xrp_destination_tag_required" });
  if (destActivated && (destFlags & LSF_DEPOSIT_AUTH)) problems.push({ error: "xrp_destination_deposit_auth" });
  if (destActivated && (destFlags & LSF_DISALLOW_XRP) && !isVault) problems.push({ error: "xrp_destination_disallows_xrp" });

  const usd = round2(dropsToXrp(amountDrops) * px);
  if (usd > cfg.maxTradeUsd + 0.005) problems.push({ error: "exceeds_trade_cap", max: cfg.maxTradeUsd, usd });
  const spent = spentToday(list.filter((x) => x.id !== o.id));
  if (spent + usd > cfg.maxDailyUsd + 0.005) problems.push({ error: "exceeds_daily_cap", maxDailyUsd: cfg.maxDailyUsd, spentTodayUsd: spent, remainingTodayUsd: round2(Math.max(0, cfg.maxDailyUsd - spent)) });

  const reserve = rs.base + rs.inc * owner;
  const keep = reserve + XRP_FEE_BUFFER_DROPS;
  const after = balance - amountDrops - fee;
  if (after < keep) {
    const max = balance - fee - keep;
    problems.push({ error: "insufficient_xrp_reserve", haveXrp: dropsToXrp(balance), reserveXrp: dropsToXrp(reserve), keepXrp: dropsToXrp(keep), maxXrp: max > 0n ? dropsToXrp(max) : 0 });
  }
  const plan = {
    chain: "xrpl", kind: "send", wallet: XRP_HOT_ADDRESS, to: o.to, toLabel: isVault ? XRP_LABELS.vault : null, destinationTag: o.destinationTag || null,
    amountDrops: amountDrops.toString(), feeDrops: fee.toString(), sequence, ledger, usdEstimate: usd, destActivated, vaultShortcut: isVault,
    quote: { priceUsd: px, nativeUsd: px, nativeSymbol: "XRP", at: new Date(now).toISOString() },
    gasEstimate: { native: dropsToXrp(fee), drops: Number(fee), usd: round4(dropsToXrp(fee) * px), symbol: "XRP", estimated: true },
    reserve: { baseXrp: dropsToXrp(rs.base), incXrp: dropsToXrp(rs.inc), ownerCount: Number(owner), reserveXrp: dropsToXrp(reserve), bufferXrp: dropsToXrp(XRP_FEE_BUFFER_DROPS), source: rs.source },
    balances: { native: dropsToXrp(balance), afterXrp: dropsToXrp(after), spendableXrp: Math.max(0, dropsToXrp(balance - keep - fee)) },
  };
  return { ok: problems.length === 0, plan, problems };
}

/* ------------------------------ single-execution guard (Durable Object) ------------------------------ */
async function guardOp(env, body) {
  if (!env.GEMINI_GUARD || !env.GEMINI_GUARD.idFromName) return { ok: false, error: "send_guard_unavailable" };
  try {
    const stub = env.GEMINI_GUARD.get(env.GEMINI_GUARD.idFromName("gemini-guard"));
    const r = await stub.fetch("https://guard/op", { method: "POST", body: JSON.stringify(body) });
    return await r.json();
  } catch { return { ok: false, error: "send_guard_unavailable" }; }
}
const isDoClaimedSend = (x) => x && x.side === "send" && (x.chain === "solana" || x.chain === "xrpl");

/* ------------------------------ plain-English problems ------------------------------ */
export function xrpProblemText(p) {
  const e = p && p.error;
  const map = {
    recipient_not_allowlisted: "That XRP address isn't on your Allow list. Add it in Security → Allow list first (new addresses are usable after 48 hours). Your XRP Vault doesn't need this.",
    recipient_pending: "That XRP address is still in its 48-hour wait on your Allow list.",
    recipient_is_wallet: "That's your XRP Hot Wallet itself. Pick a different address.",
    invalid_xrp_address: "That isn't a valid XRP address (it should start with r).",
    xrp_xaddress: "Use the classic r-address and put the destination tag in its own field. X-addresses aren't accepted.",
    invalid_xrp_memo: "The destination tag must be digits only, from 0 to 4294967295.",
    xrp_memo_mismatch: "The destination tag in the address and in the tag field don't match.",
    coinbase_memo_required: "Enter your Coinbase destination tag for that address. Without it Coinbase can't credit the XRP.",
    coinbase_memo_mismatch: "That destination tag doesn't match the one saved for this Coinbase address.",
    xrp_destination_tag_required: "That XRP account requires a destination tag. Enter it and try again.",
    xrp_destination_deposit_auth: "That XRP account only accepts payments from senders it pre-approved, so this send would fail.",
    xrp_destination_disallows_xrp: "That XRP account says it doesn't accept XRP.",
    xrp_fee_too_high: "The XRP Ledger network fee is unusually high right now. Try again in a few minutes.",
    exceeds_trade_cap: `Over the ${p && p.max != null ? "$" + p.max : "$25"} per-send limit${p && p.usd != null ? ` (this is about $${p.usd})` : ""}.`,
    exceeds_daily_cap: `Over today's limit${p && p.remainingTodayUsd != null ? `: $${p.remainingTodayUsd} left of $${p.maxDailyUsd}` : ""}.`,
    invalid_amount: "Enter an amount like 1 or 0.5.",
    too_many_decimals: "XRP has at most 6 decimal places.",
    xrp_send_disabled: "XRP sends aren't turned on yet.",
  };
  if (e === "xrp_destination_not_activated") return `That XRP address isn't activated yet. The first payment to a new XRP account must be at least ${p.minXrp} XRP. Nothing was sent.`;
  if (e === "insufficient_xrp_reserve") return `Not enough XRP: your XRP Hot Wallet has ${p.haveXrp} XRP and must keep ${p.keepXrp} XRP (${p.reserveXrp} XRP ledger reserve + 0.01 XRP for fees). You can send up to ${p.maxXrp} XRP.`;
  return map[e] || (e ? `Can't send: ${e}.` : "Can't send right now.");
}
function execErrText(e) {
  const m = String((e && e.message) || e || "");
  if (/price_unavailable/.test(m)) return "Couldn't get the live XRP price, so the $25/$50 limits couldn't be checked. Nothing was sent. Try again.";
  if (/xrp_hot_not_activated/.test(m)) return "Your XRP Hot Wallet isn't activated on the XRP Ledger. Nothing was sent.";
  return "Couldn't reach the XRP Ledger servers just now. Nothing was sent. Try again.";
}

/* ------------------------------ execute / confirm ------------------------------ */
async function submitBlob(blob) {
  const out = [];
  let accepted = null;
  for (const url of XRPL_SEND_RPCS) {
    try {
      const r = await xrplCall("submit", { tx_blob: blob }, [url]);
      out.push({ url, engine: r.engine_result || r.error || null });
      if (r.engine_result) { accepted = r; if (/^(tes|ter|tec)/.test(r.engine_result) || r.engine_result === "tefPAST_SEQ") break; }
    } catch (e) { out.push({ url, error: String((e && e.message) || e).slice(0, 60) }); }
  }
  return { result: accepted, tries: out };
}
async function validatedLedger() {
  const r = await xrplCall("ledger", { ledger_index: "validated" });
  return Number(r && (r.ledger_index || (r.ledger && r.ledger.ledger_index))) || null;
}
function settle(o, rec, t) {
  if (!t || !t.validated) return false;
  const res = t.meta && t.meta.TransactionResult;
  rec.ledger = t.ledger_index || null;
  if (res === "tesSUCCESS") {
    const del = t.meta.delivered_amount != null ? t.meta.delivered_amount : t.meta.DeliveredAmount;
    rec.status = "confirmed";
    o.filledQty = typeof del === "string" ? Number(del) / 1e6 : o.amount;
    const where = o.to === XRP_VAULT_ADDRESS ? "your XRP Vault" : o.to;
    setStatus(o, "confirmed", `Done: sent ${o.filledQty} XRP to ${where}. TXID ${rec.hash}`);
    return true;
  }
  rec.status = "failed"; rec.error = String(res || "unknown").slice(0, 40);
  setStatus(o, "failed", `The XRP Ledger rejected the send (${rec.error}). The XRP was not sent; only the ${dropsToXrp(o.xrp.fee)} XRP network fee was used.`);
  return true;
}
// Re-broadcasts the SAME signed blob (same hash and Sequence: it can never execute twice) and polls until it settles or time runs out.
export async function advanceXrpSend(env, o, maxMs) {
  const rec = (o.txs || []).find((x) => x.kind === "send" && x.chain === "xrpl");
  if (!rec || !o.xrp || !o.xrp.blob) return o;
  const step = Math.max(50, Number(env.XRP_POLL_MS) || 3000);
  const until = Date.now() + maxMs;
  let lastSend = Date.now();
  for (;;) {
    let t = null;
    try { t = await xrplCall("tx", { transaction: rec.hash, binary: false }); } catch { t = null; }
    if (t && settle(o, rec, t)) break;
    let ledger = null;
    try { ledger = await validatedLedger(); } catch { ledger = null; }
    if (ledger != null && ledger > Number(o.xrp.lastLedgerSequence)) {
      // Past LastLedgerSequence: the tx can never be included any more. Make sure the server searched the whole range.
      let t2 = null;
      try { t2 = await xrplCall("tx", { transaction: rec.hash, binary: false, min_ledger: Number(o.xrp.ledger), max_ledger: Number(o.xrp.lastLedgerSequence) }); } catch { t2 = null; }
      if (t2 && settle(o, rec, t2)) break;
      if (t2 && t2.error === "txnNotFound" && t2.searched_all === true) {
        rec.status = "expired";
        setStatus(o, "failed", "Didn't go through: the XRP Ledger never included the send before it expired. Nothing was sent and no XRP moved. You can request it again.");
        o.xrp.final = "expired";
        break;
      }
      o.message = "Sent to the XRP Ledger, checking the result…";
    }
    if (Date.now() - lastSend > 6000) { lastSend = Date.now(); try { await submitBlob(o.xrp.blob); } catch { /* keep polling */ } }
    if (Date.now() + step > until) break;
    await sleep(step);
  }
  if (o.status === "failed") await guardOp(env, { op: "sendRelease", key: o.id });   // the XRP didn't move: free its day-cap amount (the claim itself stays, never re-sent)
  await saveOrder(env, o);
  return o;
}

// Called by wallet.js for side "send" on chain "xrpl". Returns [body, status]. The caller holds the per-order KV lock.
export async function executeXrpSend(env, cfg, o, list, viaWeb) {
  const ACTIVE = ["executing", "submitted"];
  if (o.status === "confirmed" || o.status === "failed") return [{ ok: o.status === "confirmed", idempotent: true, order: o }, 200];
  if (ACTIVE.includes(o.status)) {
    // Already signed and recorded: never re-plan or re-sign; only re-broadcast the same blob and poll.
    if (!o.xrp || !o.xrp.blob) return [{ error: "in_progress", order: o }, 409];
    const r = await advanceXrpSend(env, o, Number(env.XRP_CONFIRM_WAIT_MS) || 15000);
    return [{ ok: true, idempotent: true, order: r }, 200];
  }
  if (o.status !== "awaiting_approval" && o.status !== "approved") return [{ error: "not_executable", status: o.status }, 409];
  if (viaWeb) {
    const ap = await approvalStatus("wallet", o);
    if (!ap.valid) return [{ error: "approval_invalid", reason: ap.reason, message: ap.reason === "expired" ? "Your 2FA approval expired (15 minutes). Approve it again." : "This send needs a fresh 2FA approval." }, 403];
  }
  if (holdActive(o)) return [{ error: "transfer_hold_active", until: o.hold.until, order: o }, 423];
  const k = await loadXrpSigner(env);
  const keyErr = !k.present ? ["xrp_key_missing", XRP_MSG.missing] : !k.valid ? ["xrp_key_invalid", XRP_MSG.invalid] : (!k.match || !k.signer) ? ["xrp_key_mismatch", XRP_MSG.mismatch] : null;
  if (keyErr) {
    // Left waiting (nothing was signed): once the secret is added, approving again sends it.
    o.message = "Not sent yet: " + keyErr[1]; o.updatedAt = new Date().toISOString();
    await saveOrder(env, o);
    return [{ error: keyErr[0], message: keyErr[1], secretName: XRP_SECRET, worker: "dap-otp", order: o }, 409];
  }

  let pr;
  try { pr = await planXrpSend(env, cfg, o, list); } catch (e) { return [{ error: "quote_unavailable", message: execErrText(e), order: o }, 502]; }
  if (!pr.ok) {
    const text = pr.problems.map(xrpProblemText).join(" ");
    setStatus(o, "rejected", "Didn't send: " + text);
    await saveOrder(env, o);
    return [{ error: "precheck_failed", problems: pr.problems, message: text, order: o }, 400];
  }
  const prot = await loadProtect(env);
  const rolling = round2(rollingSendUsd(list, Date.now(), o.id) + pr.plan.usdEstimate);
  if (rolling > prot.thresholdUsd && !o.hold) {
    o.hold = { until: new Date(Date.now() + prot.delayHours * 3600 * 1000).toISOString(), delayHours: prot.delayHours, thresholdUsd: prot.thresholdUsd, rollingUsd: rolling, reason: "daily_threshold_at_execution" };
    setStatus(o, o.status, `On hold until ${o.hold.until}: over the ${prot.thresholdUsd} USD rolling threshold`);
    await saveOrder(env, o);
    return [{ error: "transfer_hold_active", until: o.hold.until, order: o }, 423];
  }
  // Atomic per-order claim + daily cap in the Durable Object (KV alone is eventually consistent).
  const day = etDate();
  const otherSpent = spentToday(list.filter((x) => x.id !== o.id && !isDoClaimedSend(x)));
  const claim = await guardOp(env, { op: "sendClaim", key: o.id, day, usd: pr.plan.usdEstimate, perSendCap: cfg.maxTradeUsd, dailyCap: cfg.maxDailyUsd, otherSpent });
  if (!claim.ok) {
    if (claim.error === "already_claimed") return [{ error: "in_progress", reason: "already_claimed", order: o }, 409];
    if (claim.error === "send_guard_unavailable") return [{ error: "send_guard_unavailable", message: "The send guard didn't answer. Nothing was sent. Try again." }, 503];
    const pe = { error: claim.error === "over_daily_cap" ? "exceeds_daily_cap" : claim.error === "over_per_send_cap" ? "exceeds_trade_cap" : claim.error, maxDailyUsd: cfg.maxDailyUsd, remainingTodayUsd: claim.remaining, max: claim.cap };
    setStatus(o, "rejected", "Didn't send: " + xrpProblemText(pe));
    await saveOrder(env, o);
    return [{ error: "precheck_failed", problems: [pe], order: o }, 400];
  }
  const fail = async (msg, status = 502) => {
    await guardOp(env, { op: "sendRelease", key: o.id });
    setStatus(o, "failed", msg); await saveOrder(env, o);
    return [{ error: "execute_failed", message: msg, order: o }, status];
  };
  let signed;
  try {
    if (k.signer.address !== XRP_HOT_ADDRESS || pr.plan.wallet !== XRP_HOT_ADDRESS) throw new Error("key_address_mismatch");
    const tx = { TransactionType: "Payment", Account: XRP_HOT_ADDRESS, Destination: o.to, Amount: pr.plan.amountDrops, Fee: pr.plan.feeDrops, Flags: 0,
      Sequence: pr.plan.sequence, LastLedgerSequence: pr.plan.ledger + XRP_LEDGER_WINDOW };
    if (o.destinationTag != null && o.destinationTag !== "") tx.DestinationTag = Number(o.destinationTag);
    signed = await signPayment(tx, k.signer);
  } catch (e) { return fail("Couldn't sign the XRP send, nothing was sent: " + String((e && e.message) || e).slice(0, 80)); }

  // Record before broadcasting so a retry only re-checks / re-broadcasts this exact transaction.
  o.plan = pr.plan; o.usdEstimate = pr.plan.usdEstimate; o.quote = pr.plan.quote; o.gasEstimate = pr.plan.gasEstimate;
  o.executedAt = new Date().toISOString();
  markApprovalUsed(o, "execute");
  o.xrp = { hash: signed.hash, blob: signed.blob, sequence: signed.tx.Sequence, fee: signed.tx.Fee, ledger: pr.plan.ledger, lastLedgerSequence: signed.tx.LastLedgerSequence };
  const rec = { kind: "send", chain: "xrpl", hash: signed.hash, sentAt: new Date().toISOString(), status: "sent", explorer: XRP_TX_URL + signed.hash };
  o.txs = [...(o.txs || []), rec];
  setStatus(o, "submitted", (viaWeb ? "Approved with 2FA" : "Approved in chat") + ". Sending to the XRP Ledger… TXID " + signed.hash);
  await saveOrder(env, o);
  try {
    const s = await submitBlob(signed.blob);
    rec.engine = s.result ? s.result.engine_result : null;
    if (s.result && /^tem/.test(s.result.engine_result || "")) {
      // Malformed: the ledger can never apply this blob. Nothing was sent.
      rec.status = "failed"; rec.error = s.result.engine_result;
      return fail(`Didn't go through: the XRP Ledger refused the transaction (${s.result.engine_result}). Nothing was sent.`, 400);
    }
  } catch (e) { rec.broadcastError = String((e && e.message) || e).slice(0, 120); }
  const r = await advanceXrpSend(env, o, Number(env.XRP_CONFIRM_WAIT_MS) || 15000);
  await bustXrpCaches(env);   // the new send shows in Transaction History right away
  return [{ ok: r.status !== "failed", order: r, txid: signed.hash, explorer: XRP_TX_URL + signed.hash }, 200];
}

// For /wallet/orders/:id/check on an XRP send (never signs; re-broadcasts the same blob at most).
export async function checkXrpSend(env, o) {
  if (!["executing", "submitted"].includes(o.status)) return o;
  const r = await advanceXrpSend(env, o, 1);
  if (r.status !== o.status || r.status === "confirmed") await bustXrpCaches(env);
  return r;
}

// Review numbers for the dashboard Send sheet (no order is created, nothing is signed).
export async function xrpSendQuote(env, cfg, body, list) {
  const setup = await xrpSendSetup(env);
  const v = await validateXrpSendOrder(env, body || {});
  if (v.error) return [{ ok: false, ...v, problems: [v], setup }, 200];
  try {
    const pr = await planXrpSend(env, cfg, { id: "quote", ...v.order }, list);
    return [{ ok: pr.ok && setup.ready, problems: pr.problems, usdEstimate: pr.plan.usdEstimate, quote: pr.plan.quote, gasEstimate: pr.plan.gasEstimate, balances: pr.plan.balances,
      reserve: pr.plan.reserve, destActivated: pr.plan.destActivated, vaultShortcut: pr.plan.vaultShortcut, setup }, 200];
  } catch (e) { return [{ ok: false, error: "quote_unavailable", message: execErrText(e), problems: [{ error: "quote_unavailable" }], setup }, 200]; }
}
