// Solana sends (SOL and SPL tokens such as USDAILY) from the dashboard's Solana hot wallet.
//
// The signing key is a Worker secret Bradley added in Cloudflare: SOLANA_WALLET_PK (or SOL_WALLET_PK).
// Format: what tools/new-solana-wallet.js prints (base58 of the 64-byte secret key), or a JSON array of 64 bytes.
// Nothing here ever returns, logs, or stores the key or anything derived from its secret half. Before every
// signature the key is checked against the configured public solAddress (last 32 bytes AND a sign/verify
// round trip); on any mismatch it refuses to sign.
//
// Every guard is enforced HERE, at execution, not only when the request was created:
//   approval: chat yes (confirm "approved_in_chat") or a website 2FA approval with the exact order hash (single use, 15 min)
//   $25 per send / $50 per ET day caps (cfg.maxTradeUsd / cfg.maxDailyUsd), the day cap atomically in the GeminiGuard Durable Object
//   recipient on the Allow list (exact base58 match, chain "solana") and past its 48h hold
//   transfer protection threshold + delay (a hold is placed at execution if the rolling total now crosses it)
//   SOL fee reserve: at least 0.005 SOL left after the amount, network fee and any new token-account rent
//   valid base58 on-curve wallet address that is not this wallet, a program, the mint or a token account
//   one execution per order (Durable Object claim + signature recorded before broadcast; a signed tx is never re-signed)
// The compiled message is decoded again and checked against the order (assertSolAllowed) before it is signed.
import {
  TOKENS, SPL_TOKEN, SPL_TOKEN_2022, b58decode, b58encode, associatedTokenAddress, solRpc, normalizeSolAddress,
  solTokenUsd, loadProtect, rollingSendUsd, holdActive, ALLOW_HOLD_MS,
  spentToday, setStatus, saveOrder, loadAllow, fromAmount, nativeUsdPx, etDate,
  ROBINHOOD_DEST, ROBINHOOD_TRANSFER_SYMBOLS, isInstantEntry, entryUsableMs,
} from "./wallet.js";
import { approvalStatus, markApprovalUsed } from "./approval-core.js";

export const SOL_SYSTEM = "11111111111111111111111111111111";
export const ATA_PROGRAM_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
export const SOL_RESERVE_LAMPORTS = 5000000n;          // 0.005 SOL always stays in the wallet
export const BASE_FEE_LAMPORTS = 5000n;                // per signature
export const PRIORITY_MICRO_LAMPORTS = 20000n;         // per compute unit
export const CU_LIMITS = { native: 10000, spl: 40000, splCreate: 100000 };
const FALLBACK_ATA_RENT = 2039280n;                    // used only if the RPC rent query fails (the real value is lower)
const FALLBACK_ACCOUNT_RENT = 890880n;
const KNOWN_PROGRAMS = [SOL_SYSTEM, ATA_PROGRAM_ID, COMPUTE_BUDGET, "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  "SysvarRent111111111111111111111111111111111", "Vote111111111111111111111111111111111111111", "Stake11111111111111111111111111111111111111", "So11111111111111111111111111111111111111112"];
const round2 = (n) => Math.round(n * 100) / 100;
const toUnits = (big, dec) => Number(big) / 10 ** dec;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------ assets ------------------------------ */
// SOL plus every token whose home chain is Solana (USDAILY). Read lazily: wallet.js and this file import each other.
export function solAsset(symbol) {
  const s = String(symbol || "").toUpperCase();
  if (s === "SOL") return { symbol: "SOL", native: true, decimals: 9 };
  const t = TOKENS[s];
  if (t && t.trade === "solana" && t.solana) return { symbol: s, native: false, decimals: t.decimals, mint: t.solana };
  return null;
}
export const solSendSymbols = () => ["SOL", ...Object.keys(TOKENS).filter((s) => solAsset(s))];

/* ------------------------------ ed25519 helpers ------------------------------ */
const ED_P = (1n << 255n) - 19n;
const ED_D = 0x52036cee2b6ffe738cc740797779e89800700a4d4141d8ab75eb4dca135978a3n;
function modPow(a, e, m) { let r = 1n, b = ((a % m) + m) % m, x = e; while (x > 0n) { if (x & 1n) r = (r * b) % m; b = (b * b) % m; x >>= 1n; } return r; }
export function isOnCurve(bytes) {
  if (!bytes || bytes.length !== 32) return false;
  let y = 0n; for (let i = 0; i < 32; i++) y |= BigInt(bytes[i]) << (8n * BigInt(i));
  const sign = (y >> 255n) & 1n; y &= (1n << 255n) - 1n;
  if (y >= ED_P) return false;
  const y2 = (y * y) % ED_P, u = (y2 - 1n + ED_P) % ED_P, v = (ED_D * y2 + 1n) % ED_P;
  const x2 = (u * modPow(v, ED_P - 2n, ED_P)) % ED_P;
  let x = modPow(x2, (ED_P + 3n) / 8n, ED_P);
  if ((x * x) % ED_P !== x2) x = (x * modPow(2n, (ED_P - 1n) / 4n, ED_P)) % ED_P;
  if ((x * x) % ED_P !== x2) return false;
  return !(x === 0n && sign === 1n);
}

// Recipient check shared by validation, the allowlist and execution. Returns {address} or {error}.
export function parseSolRecipient(raw, wallet) {
  const a = String(raw || "").trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(a)) return { error: "wrong_network_address" };
  if (!normalizeSolAddress(a)) return { error: "invalid_address" };
  let bytes;
  try { bytes = b58decode(a); } catch { return { error: "invalid_address" }; }
  if (bytes.length !== 32 || b58encode(bytes) !== a) return { error: "invalid_address" };
  if (wallet && a === wallet) return { error: "recipient_is_wallet" };
  if (KNOWN_PROGRAMS.includes(a) || Object.values(TOKENS).some((t) => t.solana === a)) return { error: "recipient_is_contract" };
  if (!isOnCurve(bytes)) return { error: "recipient_off_curve" };      // a program-derived address, not a wallet someone holds a key for
  return { address: a };
}

/* ------------------------------ key handling (never exposed) ------------------------------ */
export function solSecretName(env) {
  if (env && String(env.SOLANA_WALLET_PK || "").trim()) return "SOLANA_WALLET_PK";
  if (env && String(env.SOL_WALLET_PK || "").trim()) return "SOL_WALLET_PK";
  return null;
}
// -> {seed: 32 bytes, pub: 32 bytes | null}. Throws a generic error (never the input) when the format is wrong.
function parseSecret(raw) {
  const s = String(raw || "").trim();
  let bytes = null;
  try {
    if (s.startsWith("[")) {
      const arr = JSON.parse(s);
      if (Array.isArray(arr) && arr.every((x) => Number.isInteger(x) && x >= 0 && x <= 255)) bytes = Uint8Array.from(arr);
    } else if (/^[0-9a-fA-F]{128}$/.test(s) || /^[0-9a-fA-F]{64}$/.test(s)) {
      bytes = Uint8Array.from(s.match(/../g).map((h) => parseInt(h, 16)));
    } else if (/^[1-9A-HJ-NP-Za-km-z]+$/.test(s)) {
      bytes = b58decode(s);
    }
  } catch { bytes = null; }
  if (!bytes || (bytes.length !== 64 && bytes.length !== 32)) throw new Error("sol_key_invalid");
  return { seed: bytes.slice(0, 32), pub: bytes.length === 64 ? bytes.slice(32, 64) : null };
}
const PKCS8_ED25519 = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);
const ALGS = [{ name: "Ed25519" }, { name: "NODE-ED25519", namedCurve: "NODE-ED25519" }];
async function importPriv(seed) {
  const der = new Uint8Array(48); der.set(PKCS8_ED25519); der.set(seed, 16);
  let last;
  for (const alg of ALGS) { try { return { key: await crypto.subtle.importKey("pkcs8", der, alg, false, ["sign"]), alg }; } catch (e) { last = e; } }
  throw new Error("ed25519_unavailable" + (last ? "" : ""));
}
async function importPub(pub, alg) { return crypto.subtle.importKey("raw", pub, alg, false, ["verify"]); }
export async function edVerify(pub, sig, msg) {
  for (const alg of ALGS) { try { return await crypto.subtle.verify(alg, await importPub(pub, alg), sig, msg); } catch { /* next alg */ } }
  return false;
}

let signerCache = null;   // {fp, signer}: CryptoKey is non-extractable; fp is a SHA-256 of name+address+key so a rotated secret re-checks
async function fingerprint(name, raw, address) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(name + "|" + address + "|" + raw));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
// -> {present, name, valid, match, signer?}. signer is only returned to code in this file.
async function loadSigner(env, address) {
  const name = solSecretName(env);
  if (!name) return { present: false, name: null, valid: false, match: false };
  const raw = String(env[name]).trim();
  const addr = normalizeSolAddress(address);
  const fp = await fingerprint(name, raw, addr || "");
  if (signerCache && signerCache.fp === fp) return signerCache.state;
  let state;
  try {
    const { seed, pub } = parseSecret(raw);
    const { key, alg } = await importPriv(seed);
    if (!addr) state = { present: true, name, valid: true, match: false };
    else {
      const want = b58decode(addr);
      const pubOk = !pub || pub.every((b, i) => b === want[i]);
      const challenge = new TextEncoder().encode("dap-sol-key-check:" + addr);
      const sig = new Uint8Array(await crypto.subtle.sign(alg, key, challenge));
      const verified = pubOk && await edVerify(want, sig, challenge);
      state = { present: true, name, valid: true, match: verified };
      if (verified) state.signer = { address: addr, sign: async (msg) => new Uint8Array(await crypto.subtle.sign(alg, key, msg)) };
    }
  } catch { state = { present: true, name, valid: false, match: false }; }
  signerCache = { fp, state };
  return state;
}
export function _resetSignerCache() { signerCache = null; }

// Read-only key diagnostic for GET /bot/wallet/sol-key-check and GET /wallet/sol-key-check.
// Returns ONLY {secretName, present, parsed, derivedAddress, matchesConfig, canSign}. derivedAddress is the PUBLIC key computed
// from the secret's 32-byte seed (not copied from the 64-byte blob). canSign = a fixed test message signed and verified with that
// public key. Never returns the secret, any part of it, or any signature.
const B64URL = (s) => { const t = String(s).replace(/-/g, "+").replace(/_/g, "/"); return unb64(t + "===".slice((t.length + 3) % 4)); };
export async function solKeyCheck(env, cfg) {
  const name = solSecretName(env);
  const configured = normalizeSolAddress(cfg && cfg.solAddress);
  const out = { secretName: name, present: !!name, parsed: false, derivedAddress: null, matchesConfig: false, canSign: false };
  if (!name) return out;
  let seed, pub;
  try { ({ seed, pub } = parseSecret(String(env[name]).trim())); out.parsed = true; } catch { return out; }
  try {
    const der = new Uint8Array(48); der.set(PKCS8_ED25519); der.set(seed, 16);
    let derived = null, alg = null, key = null;
    for (const a of ALGS) {
      try {
        const k = await crypto.subtle.importKey("pkcs8", der, a, true, ["sign"]);
        const jwk = await crypto.subtle.exportKey("jwk", k);
        if (jwk && jwk.x) { derived = B64URL(jwk.x); alg = a; key = k; break; }
      } catch { /* next alg */ }
    }
    if (!derived || derived.length !== 32) return out;
    out.derivedAddress = b58encode(derived);
    const embeddedOk = !pub || pub.every((x, i) => x === derived[i]);
    out.matchesConfig = !!configured && embeddedOk && out.derivedAddress === configured;
    const msg = new TextEncoder().encode("dap-sol-key-check test message");
    const sig = new Uint8Array(await crypto.subtle.sign(alg, key, msg));
    out.canSign = await edVerify(derived, sig, msg);
  } catch { /* leave the flags false */ }
  return out;
}

// Public setup state for GET /wallet (no secret, no secret name).
export async function solSendSetup(env, cfg) {
  const addr = normalizeSolAddress(cfg && cfg.solAddress);
  const k = await loadSigner(env, addr);
  const st = { address: !!addr, key: k.present, keyValid: k.valid, match: k.present && k.valid && addr ? k.match : null };
  st.ready = !!(addr && k.present && k.valid && k.match);
  if (!addr) st.message = "Solana wallet not set up yet.";
  else if (!k.present) st.message = "Solana sends are off: the Solana wallet key isn't in Cloudflare.";
  else if (!k.valid) st.message = "Solana sends are off: the Solana key in Cloudflare isn't a valid secret key.";
  else if (!k.match) st.message = "Solana sends are off: the Solana key in Cloudflare doesn't match the saved Solana address.";
  return st;
}

/* ------------------------------ transaction encoding ------------------------------ */
function compactU16(n) { const out = []; let v = n; for (;;) { const b = v & 0x7f; v >>= 7; if (v) out.push(b | 0x80); else { out.push(b); return out; } } }
function u64le(n) { const out = new Uint8Array(8); let v = BigInt(n); for (let i = 0; i < 8; i++) { out[i] = Number(v & 0xffn); v >>= 8n; } return out; }
function u32le(n) { const out = new Uint8Array(4); new DataView(out.buffer).setUint32(0, Number(n), true); return out; }
const meta = (pubkey, isSigner, isWritable) => ({ pubkey, isSigner, isWritable });

export const ix = {
  cuLimit: (units) => ({ programId: COMPUTE_BUDGET, keys: [], data: Uint8Array.from([2, ...u32le(units)]) }),
  cuPrice: (micro) => ({ programId: COMPUTE_BUDGET, keys: [], data: Uint8Array.from([3, ...u64le(micro)]) }),
  transfer: (from, to, lamports) => ({ programId: SOL_SYSTEM, keys: [meta(from, true, true), meta(to, false, true)], data: Uint8Array.from([...u32le(2), ...u64le(lamports)]) }),
  createAtaIdempotent: (payer, ata, owner, mint, tokenProgram) => ({ programId: ATA_PROGRAM_ID,
    keys: [meta(payer, true, true), meta(ata, false, true), meta(owner, false, false), meta(mint, false, false), meta(SOL_SYSTEM, false, false), meta(tokenProgram, false, false)], data: Uint8Array.of(1) }),
  transferChecked: (source, mint, dest, owner, amount, decimals, tokenProgram) => ({ programId: tokenProgram,
    keys: [meta(source, false, true), meta(mint, false, false), meta(dest, false, true), meta(owner, true, false)], data: Uint8Array.from([12, ...u64le(amount), decimals]) }),
};

// Legacy message: header, account keys (signer-writable, signer-readonly, writable, readonly), blockhash, instructions.
export function compileMessage(payer, instructions, recentBlockhash) {
  const metas = new Map();
  const add = (k, s, w) => { const m = metas.get(k) || { signer: false, writable: false }; m.signer = m.signer || s; m.writable = m.writable || w; metas.set(k, m); };
  add(payer, true, true);
  for (const i of instructions) { for (const k of i.keys) add(k.pubkey, k.isSigner, k.isWritable); add(i.programId, false, false); }
  const grp = (m) => (m.signer ? (m.writable ? 0 : 1) : (m.writable ? 2 : 3));
  const keys = [...metas.entries()].map(([k, m], idx) => ({ k, m, idx })).sort((a, b) => (a.k === payer ? -1 : b.k === payer ? 1 : grp(a.m) - grp(b.m) || a.idx - b.idx));
  const index = new Map(keys.map((x, i) => [x.k, i]));
  const header = [keys.filter((x) => x.m.signer).length, keys.filter((x) => x.m.signer && !x.m.writable).length, keys.filter((x) => !x.m.signer && !x.m.writable).length];
  const parts = [Uint8Array.from(header), Uint8Array.from(compactU16(keys.length))];
  for (const x of keys) { const b = b58decode(x.k); if (b.length !== 32) throw new Error("bad_pubkey"); parts.push(b); }
  const bh = b58decode(recentBlockhash); if (bh.length !== 32) throw new Error("bad_blockhash");
  parts.push(bh, Uint8Array.from(compactU16(instructions.length)));
  for (const i of instructions) {
    parts.push(Uint8Array.of(index.get(i.programId)), Uint8Array.from(compactU16(i.keys.length)), Uint8Array.from(i.keys.map((k) => index.get(k.pubkey))),
      Uint8Array.from(compactU16(i.data.length)), i.data);
  }
  return concat(parts);
}
function concat(parts) { let n = 0; for (const p of parts) n += p.length; const out = new Uint8Array(n); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; }
function readCompact(b, o) { let v = 0, s = 0, i = o; for (;;) { const x = b[i++]; v |= (x & 0x7f) << s; if (!(x & 0x80)) return [v, i]; s += 7; } }
export function decodeMessage(msg) {
  let o = 3; const header = [msg[0], msg[1], msg[2]];
  let n; [n, o] = readCompact(msg, o);
  const keys = []; for (let i = 0; i < n; i++) { keys.push(b58encode(msg.subarray(o, o + 32))); o += 32; }
  const blockhash = b58encode(msg.subarray(o, o + 32)); o += 32;
  let ni; [ni, o] = readCompact(msg, o);
  const instructions = [];
  for (let i = 0; i < ni; i++) {
    const p = msg[o++]; let na; [na, o] = readCompact(msg, o);
    const accts = [...msg.subarray(o, o + na)]; o += na;
    let nd; [nd, o] = readCompact(msg, o);
    const data = msg.slice(o, o + nd); o += nd;
    instructions.push({ programId: keys[p], accounts: accts.map((k) => keys[k]), accountIdx: accts, data });
  }
  if (o !== msg.length) throw new Error("trailing_bytes");
  const nSig = header[0], roSig = header[1], roUns = header[2];
  const isSigner = (i) => i < nSig, isWritable = (i) => (i < nSig ? i < nSig - roSig : i < n - roUns);
  return { header, keys, blockhash, instructions, isSigner, isWritable };
}
const leU64 = (d, off) => { let v = 0n; for (let i = 0; i < 8; i++) v |= BigInt(d[off + i]) << (8n * BigInt(i)); return v; };

// Independent re-check of a compiled message against the order, before signing (and in tests on what was broadcast).
// Only these shapes are ever signed: compute budget, System transfer wallet->recipient, ATA create-idempotent for the
// recipient, Token transferChecked wallet ATA -> recipient ATA. Anything else throws.
export function assertSolAllowed(msg, x) {
  const d = decodeMessage(msg);
  if (d.header[0] !== 1 || d.keys[0] !== x.wallet) throw new Error("fee_payer_not_wallet");
  for (let i = 1; i < d.keys.length; i++) if (d.isSigner(i)) throw new Error("extra_signer");
  const body = d.instructions.filter((i) => i.programId !== COMPUTE_BUDGET);
  for (const i of d.instructions) {
    if (i.programId !== COMPUTE_BUDGET) continue;
    if (i.accounts.length || !(i.data[0] === 2 && i.data.length === 5) && !(i.data[0] === 3 && i.data.length === 9)) throw new Error("bad_compute_budget");
    if (i.data[0] === 3 && leU64(i.data, 1) > 1000000n) throw new Error("priority_fee_too_high");
  }
  const amount = BigInt(x.amountBase);
  if (x.native) {
    if (body.length !== 1) throw new Error("not_allowlisted");
    const t = body[0];
    if (t.programId !== SOL_SYSTEM || t.data.length !== 12 || t.data[0] !== 2 || t.data[1] || t.data[2] || t.data[3]) throw new Error("not_allowlisted");
    if (t.accounts[0] !== x.wallet || t.accounts[1] !== x.to || leU64(t.data, 4) !== amount) throw new Error("transfer_mismatch");
    return "sol_transfer";
  }
  const tp = x.tokenProgram;
  if (tp !== SPL_TOKEN && tp !== SPL_TOKEN_2022) throw new Error("bad_token_program");
  const want = x.createAta ? 2 : 1;
  if (body.length !== want) throw new Error("not_allowlisted");
  if (x.createAta) {
    const c = body[0];
    if (c.programId !== ATA_PROGRAM_ID || c.data.length !== 1 || c.data[0] !== 1) throw new Error("not_allowlisted");
    const [payer, ata, owner, mint, sys, prog] = c.accounts;
    if (payer !== x.wallet || ata !== x.destAta || owner !== x.to || mint !== x.mint || sys !== SOL_SYSTEM || prog !== tp) throw new Error("ata_mismatch");
  }
  const t = body[body.length - 1];
  if (t.programId !== tp || t.data.length !== 10 || t.data[0] !== 12) throw new Error("not_allowlisted");
  const [src, mint, dst, owner] = t.accounts;
  if (src !== x.sourceAta || mint !== x.mint || dst !== x.destAta || owner !== x.wallet || t.accounts.length !== 4) throw new Error("transfer_mismatch");
  if (leU64(t.data, 1) !== amount || t.data[9] !== x.decimals) throw new Error("amount_mismatch");
  return x.createAta ? "spl_create_transfer" : "spl_transfer";
}
const b64 = (bytes) => { let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => { const bin = atob(String(s || "")); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; };
export const _b64 = { b64, unb64 };

/* ------------------------------ validation + plan ------------------------------ */
export function validateSolSendOrder(b, cfg) {
  const asset = solAsset(b.symbol);
  if (!asset) return { error: "invalid_symbol", allowed: solSendSymbols() };
  const wallet = normalizeSolAddress(cfg && cfg.solAddress);
  const rcp = parseSolRecipient(b.to, wallet);
  if (rcp.error) return { error: rcp.error };
  const amount = Number(b.amount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1e15) return { error: "invalid_amount" };
  if (!/^\d+(\.\d+)?$/.test(String(b.amount).trim()) && typeof b.amount !== "number") return { error: "invalid_amount" };
  const frac = String(b.amount).split(".")[1] || "";
  if (frac.length > asset.decimals) return { error: "too_many_decimals", decimals: asset.decimals };
  const note = b.note ? String(b.note).replace(/[\u0000-\u001f]/g, " ").slice(0, 280) : "";
  const purpose = b.purpose ? String(b.purpose).trim() : "";
  if (purpose && purpose !== "transfer_to_robinhood") return { error: "invalid_purpose" };
  if (purpose === "transfer_to_robinhood" && !ROBINHOOD_TRANSFER_SYMBOLS.includes(asset.symbol)) {
    return { error: "robinhood_unsupported_asset", symbol: asset.symbol, allowed: ROBINHOOD_TRANSFER_SYMBOLS.slice() };
  }
  const order = { symbol: asset.symbol, side: "send", kind: "send", amountType: "coins", amount, chain: "solana", to: rcp.address, note };
  if (purpose) order.purpose = purpose;
  return { order };
}
// Exact (case-sensitive) base58 match: never compare Solana addresses lowercased.
export function findSolAllowed(list, address) { return (list || []).find((e) => e.chain === "solana" && e.address === address) || null; }

function parseTokenAccount(v) {
  if (!v || !v.data) return null;
  const bytes = unb64(Array.isArray(v.data) ? v.data[0] : v.data);
  if (bytes.length < 165) return null;
  return { mint: b58encode(bytes.subarray(0, 32)), owner: b58encode(bytes.subarray(32, 64)), amount: leU64(bytes, 64), state: bytes[108], program: v.owner };
}
async function rentFor(size, fallback) {
  try { const r = await solRpc("getMinimumBalanceForRentExemption", [size]); if (Number.isFinite(Number(r)) && Number(r) > 0) return BigInt(r); } catch { /* fallback */ }
  return fallback;
}

// Fresh balances, prices, fees and every money check. Sends nothing. -> {ok, plan, problems}
export async function planSolSend(env, cfg, o, list, opts = {}) {
  const now = opts.now || Date.now();
  const wallet = normalizeSolAddress(cfg.solAddress);
  const asset = solAsset(o.symbol);
  const problems = [];
  if (!wallet) return { ok: false, problems: [{ error: "sol_wallet_not_set_up" }], plan: { quote: null, gasEstimate: null } };
  if (!asset) return { ok: false, problems: [{ error: "invalid_symbol" }], plan: { quote: null, gasEstimate: null } };
  const rcp = parseSolRecipient(o.to, wallet);
  if (rcp.error) problems.push({ error: rcp.error, to: o.to });
  const allowed = findSolAllowed(await loadAllow(env), o.to);
  if (!allowed) problems.push({ error: "recipient_not_allowlisted", to: o.to, chain: "solana" });
  else if (now < entryUsableMs(allowed)) problems.push({ error: "recipient_pending", usableAt: new Date(entryUsableMs(allowed)).toISOString(), label: allowed.label });
  // A Robinhood (instant) address has no hold but is Transfer-only and SOL-only. Re-checked at every plan, including at execution.
  if (allowed && isInstantEntry(allowed)) {
    if (o.purpose !== "transfer_to_robinhood") problems.push({ error: "robinhood_entry_transfer_only", to: o.to });
    else if (!ROBINHOOD_TRANSFER_SYMBOLS.includes(asset.symbol)) problems.push({ error: "robinhood_unsupported_asset", symbol: asset.symbol, allowed: ROBINHOOD_TRANSFER_SYMBOLS.slice() });
  }
  if (o.purpose === "transfer_to_robinhood") {
    if (!ROBINHOOD_TRANSFER_SYMBOLS.includes(asset.symbol)) problems.push({ error: "robinhood_unsupported_asset", symbol: asset.symbol, allowed: ROBINHOOD_TRANSFER_SYMBOLS.slice() });
    if (!allowed || allowed.destination !== ROBINHOOD_DEST) problems.push({ error: "not_robinhood_destination", to: o.to });
  }

  // One getMultipleAccounts: wallet, recipient, and (tokens) the mint plus both programs' ATAs for sender and recipient.
  const keys = [wallet, o.to];
  let atas = null;
  if (!asset.native) {
    atas = {};
    for (const [p, prog] of [["spl", SPL_TOKEN], ["t22", SPL_TOKEN_2022]]) {
      atas[p] = { src: await associatedTokenAddress(wallet, asset.mint, prog), dst: await associatedTokenAddress(o.to, asset.mint, prog) };
    }
    keys.push(asset.mint, atas.spl.src, atas.spl.dst, atas.t22.src, atas.t22.dst);
  }
  const r = await solRpc("getMultipleAccounts", [keys, { encoding: "base64", commitment: "confirmed" }]);
  const vals = r && r.value;
  if (!Array.isArray(vals) || vals.length !== keys.length) throw new Error("sol_accounts_unavailable");
  const lamports = BigInt((vals[0] && vals[0].lamports) || 0);
  const toAcc = vals[1];
  if (toAcc && (toAcc.executable || (toAcc.owner && toAcc.owner !== SOL_SYSTEM))) problems.push({ error: "recipient_not_wallet", owner: toAcc.owner });

  const [px, solPx] = await Promise.all([asset.native ? nativeUsdPx("SOL") : solTokenUsd(asset.symbol), nativeUsdPx("SOL")]);
  if (!(px > 0) || !(solPx > 0)) throw new Error("price_unavailable");
  const amountBase = fromAmount(o.amount, asset.decimals);
  const usd = round2(o.amount * px);
  if (amountBase <= 0n) problems.push({ error: "amount_too_small" });
  // No $1 minimum here (unlike EVM swaps): a whole USDAILY balance can be worth well under $1. The caps below still apply.
  if (usd > cfg.maxTradeUsd + 0.005) problems.push({ error: "exceeds_trade_cap", max: cfg.maxTradeUsd, usd });
  const spent = spentToday(list.filter((x) => x.id !== o.id));
  if (spent + usd > cfg.maxDailyUsd + 0.005) problems.push({ error: "exceeds_daily_cap", maxDailyUsd: cfg.maxDailyUsd, spentTodayUsd: spent, remainingTodayUsd: round2(Math.max(0, cfg.maxDailyUsd - spent)) });

  let tokenProgram = null, sourceAta = null, destAta = null, createAta = false, tokenBal = null, rent = 0n;
  if (!asset.native) {
    const mintAcc = vals[2];
    if (!mintAcc) throw new Error("mint_unavailable");
    tokenProgram = mintAcc.owner;
    if (tokenProgram !== SPL_TOKEN && tokenProgram !== SPL_TOKEN_2022) throw new Error("bad_token_program");
    const mb = unb64(Array.isArray(mintAcc.data) ? mintAcc.data[0] : mintAcc.data);
    if (mb.length < 82 || mb[44] !== asset.decimals) throw new Error("mint_decimals_mismatch");
    const p = tokenProgram === SPL_TOKEN ? "spl" : "t22", off = p === "spl" ? 3 : 5;
    sourceAta = atas[p].src; destAta = atas[p].dst;
    const src = parseTokenAccount(vals[off]);
    tokenBal = src && src.mint === asset.mint && src.owner === wallet ? src.amount : 0n;
    if (tokenBal < amountBase) problems.push({ error: "insufficient_token", need: toUnits(amountBase, asset.decimals), have: toUnits(tokenBal, asset.decimals), symbol: asset.symbol });
    const dstRaw = vals[off + 1];
    if (!dstRaw) { createAta = true; rent = await rentFor(tokenProgram === SPL_TOKEN ? 165 : 170, FALLBACK_ATA_RENT); }
    else {
      const dst = parseTokenAccount(dstRaw);
      if (!dst || dst.mint !== asset.mint || dst.owner !== o.to || dstRaw.owner !== tokenProgram) problems.push({ error: "recipient_token_account_invalid" });
      else if (dst.state !== 1) problems.push({ error: "recipient_token_account_frozen" });
    }
  } else if (!toAcc) {
    const min = await rentFor(0, FALLBACK_ACCOUNT_RENT);
    if (amountBase < min) problems.push({ error: "below_rent_minimum", minSol: toUnits(min, 9), note: "a brand-new Solana address must receive at least this much SOL" });
  }
  const cu = asset.native ? CU_LIMITS.native : createAta ? CU_LIMITS.splCreate : CU_LIMITS.spl;
  const priority = (BigInt(cu) * PRIORITY_MICRO_LAMPORTS + 999999n) / 1000000n;
  const fee = BASE_FEE_LAMPORTS + priority;
  const outflow = (asset.native ? amountBase : 0n) + fee + rent;
  if (lamports < outflow + SOL_RESERVE_LAMPORTS) {
    problems.push({ error: "insufficient_sol_reserve", need: toUnits(outflow + SOL_RESERVE_LAMPORTS, 9), have: toUnits(lamports, 9), symbol: "SOL", reserve: toUnits(SOL_RESERVE_LAMPORTS, 9),
      note: asset.native ? "amount + network fee + 0.005 SOL reserve" : "network fee" + (createAta ? " + token account rent" : "") + " + 0.005 SOL reserve" });
  }
  const plan = {
    chain: "solana", kind: "send", to: o.to, wallet, asset: asset.native ? "native" : asset.mint, native: asset.native, mint: asset.mint || null, decimals: asset.decimals,
    tokenProgram, sourceAta, destAta, createAta, amountBase: amountBase.toString(), usdEstimate: usd,
    computeUnitLimit: cu, microLamports: Number(PRIORITY_MICRO_LAMPORTS),
    quote: { priceUsd: px, nativeUsd: solPx, nativeSymbol: "SOL", at: new Date(now).toISOString() },
    gasEstimate: { native: toUnits(fee, 9), lamports: Number(fee), usd: round2x(toUnits(fee, 9) * solPx), symbol: "SOL", estimated: true,
      ataRent: createAta ? toUnits(rent, 9) : 0, ataRentLamports: Number(rent), ataRentUsd: createAta ? round2x(toUnits(rent, 9) * solPx) : 0, createsTokenAccount: createAta,
      reserveSol: toUnits(SOL_RESERVE_LAMPORTS, 9) },
    balances: { native: toUnits(lamports, 9), token: tokenBal == null ? null : toUnits(tokenBal, asset.decimals), solAfter: toUnits(lamports - outflow, 9) },
  };
  return { ok: problems.length === 0, plan, problems };
}
const round2x = (n) => Math.round(n * 10000) / 10000;

export function buildInstructions(plan) {
  const out = [ix.cuLimit(plan.computeUnitLimit), ix.cuPrice(BigInt(plan.microLamports))];
  const amt = BigInt(plan.amountBase);
  if (plan.native) out.push(ix.transfer(plan.wallet, plan.to, amt));
  else {
    if (plan.createAta) out.push(ix.createAtaIdempotent(plan.wallet, plan.destAta, plan.to, plan.mint, plan.tokenProgram));
    out.push(ix.transferChecked(plan.sourceAta, plan.mint, plan.destAta, plan.wallet, amt, plan.decimals, plan.tokenProgram));
  }
  return out;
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
const isSolSend = (x) => x && x.side === "send" && x.chain === "solana";

/* ------------------------------ execute / confirm ------------------------------ */
const EXPLORER = "https://solscan.io/tx/";
async function sigStatus(sig) {
  const r = await solRpc("getSignatureStatuses", [[sig], { searchTransactionHistory: true }]);
  return (r && r.value && r.value[0]) || null;
}
async function broadcast(signedB64) {
  return solRpc("sendTransaction", [signedB64, { encoding: "base64", skipPreflight: true, maxRetries: 5 }]);
}
function settle(o, rec, st) {
  if (!st) return false;
  if (st.err) { rec.status = "failed"; rec.error = JSON.stringify(st.err).slice(0, 200); setStatus(o, "failed", "Solana transaction failed on-chain: " + rec.error); return true; }
  if (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized") {
    rec.status = "confirmed"; rec.slot = st.slot;
    o.filledQty = o.amount;
    setStatus(o, "confirmed", `Sent ${o.amount} ${o.symbol}: ${rec.hash}`);
    return true;
  }
  return false;
}
// Re-broadcasts the SAME signed transaction (same signature, can never execute twice) and polls until confirmed or timeout.
export async function advanceSolSend(env, o, maxMs) {
  const rec = (o.txs || []).find((x) => x.kind === "send" && x.chain === "solana");
  if (!rec || !o.sol || !o.sol.signedTx) return o;
  const step = Math.max(50, Number(env.WALLET_POLL_MS) || 2000);
  const until = Date.now() + maxMs;
  let lastSend = 0;
  for (;;) {
    const st = await sigStatus(rec.hash).catch(() => null);
    if (settle(o, rec, st)) break;
    let height = null;
    try { height = Number(await solRpc("getBlockHeight", [{ commitment: "confirmed" }])); } catch { /* unknown */ }
    if (height != null && height > Number(o.sol.lastValidBlockHeight)) {
      const st2 = await sigStatus(rec.hash).catch(() => null);      // one last look before calling it expired
      if (!settle(o, rec, st2)) { rec.status = "expired"; setStatus(o, "failed", "The Solana transaction expired without landing. Nothing was sent; create a new send."); }
      break;
    }
    if (Date.now() - lastSend > 4000) { lastSend = Date.now(); try { await broadcast(o.sol.signedTx); } catch { /* keep polling */ } }
    if (Date.now() + step > until) break;
    await sleep(step);
  }
  if (o.status === "failed") await guardOp(env, { op: "sendRelease", key: o.id });
  await saveOrder(env, o);
  return o;
}

// Called by wallet.js execute() for side "send" on chain "solana". Returns [body, status].
export async function executeSolSend(env, cfg, o, list, viaWeb) {
  const ACTIVE = ["executing", "submitted"];
  if (o.status === "confirmed" || o.status === "failed") return [{ ok: o.status === "confirmed", idempotent: true, order: o }, 200];
  if (ACTIVE.includes(o.status)) {
    // Already signed and recorded: never re-plan or re-sign; only re-broadcast the same tx and poll.
    if (!o.sol || !o.sol.signedTx) return [{ error: "in_progress", order: o }, 409];
    const r = await advanceSolSend(env, o, Number(env.SOL_CONFIRM_WAIT_MS) || 20000);
    return [{ ok: true, idempotent: true, order: r }, 200];
  }
  if (o.status !== "awaiting_approval" && o.status !== "approved") return [{ error: "not_executable", status: o.status }, 409];
  if (viaWeb) {
    const ap = await approvalStatus("wallet", o);
    if (!ap.valid) return [{ error: "approval_invalid", reason: ap.reason }, 403];
  }
  if (holdActive(o)) return [{ error: "transfer_hold_active", until: o.hold.until, order: o }, 423];
  const k = await loadSigner(env, cfg.solAddress);
  if (!k.present) return [{ error: "sol_key_missing" }, 409];
  if (!k.valid) return [{ error: "sol_key_invalid" }, 409];
  if (!k.match || !k.signer) return [{ error: "sol_key_mismatch", hint: "The Solana key in Cloudflare does not match the saved Solana address. Nothing was signed." }, 409];

  let pr;
  try { pr = await planSolSend(env, cfg, o, list); } catch (e) { return [{ error: "quote_unavailable", message: String((e && e.message) || e).slice(0, 120) }, 502]; }
  if (!pr.ok) {
    setStatus(o, "rejected", "Pre-check failed: " + pr.problems.map((p) => p.error).join(", "));
    await saveOrder(env, o);
    return [{ error: "precheck_failed", problems: pr.problems, order: o }, 400];
  }
  // Transfer protection re-checked now: a send that crosses the rolling threshold gets its hold here if it didn't have one.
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
  const otherSpent = spentToday(list.filter((x) => x.id !== o.id && !isSolSend(x)));
  const claim = await guardOp(env, { op: "sendClaim", key: o.id, day, usd: pr.plan.usdEstimate, perSendCap: cfg.maxTradeUsd, dailyCap: cfg.maxDailyUsd, otherSpent });
  if (!claim.ok) {
    if (claim.error === "already_claimed") return [{ error: "in_progress", reason: "already_claimed", order: o }, 409];
    if (claim.error === "send_guard_unavailable") return [{ error: "send_guard_unavailable" }, 503];
    setStatus(o, "rejected", "Pre-check failed: " + claim.error);
    await saveOrder(env, o);
    return [{ error: "precheck_failed", problems: [{ error: claim.error === "over_daily_cap" ? "exceeds_daily_cap" : claim.error === "over_per_send_cap" ? "exceeds_trade_cap" : claim.error, ...claim }], order: o }, 400];
  }
  const fail = async (msg, status = 502) => {
    await guardOp(env, { op: "sendRelease", key: o.id });
    setStatus(o, "failed", msg); await saveOrder(env, o);
    return [{ error: "execute_failed", message: msg, order: o }, status];
  };
  let signedB64, signature, bh;
  try {
    bh = await solRpc("getLatestBlockhash", [{ commitment: "confirmed" }]);
    const blockhash = bh && bh.value && bh.value.blockhash, lvbh = bh && bh.value && bh.value.lastValidBlockHeight;
    if (!blockhash || !Number.isFinite(Number(lvbh))) throw new Error("no_blockhash");
    bh = { blockhash, lastValidBlockHeight: Number(lvbh) };
    const msg = compileMessage(pr.plan.wallet, buildInstructions(pr.plan), blockhash);
    assertSolAllowed(msg, pr.plan);
    if (pr.plan.wallet !== k.signer.address) throw new Error("key_address_mismatch");
    const sig = await k.signer.sign(msg);
    if (!(await edVerify(b58decode(pr.plan.wallet), sig, msg))) throw new Error("signature_check_failed");
    signature = b58encode(sig);
    signedB64 = b64(concat([Uint8Array.from(compactU16(1)), sig, msg]));
  } catch (e) { return fail("Couldn't build the Solana transaction: " + String((e && e.message) || e).slice(0, 140)); }
  // Simulate the exact signed transaction (signature verified, real blockhash) before anything is broadcast.
  try {
    const sim = await solRpc("simulateTransaction", [signedB64, { encoding: "base64", sigVerify: true, replaceRecentBlockhash: false, commitment: "confirmed" }]);
    const v = sim && sim.value;
    if (!v) throw new Error("no_simulation_result");
    if (v.err) {
      const logs = (v.logs || []).slice(-3).join(" | ");
      return fail("Simulation failed, nothing was sent: " + JSON.stringify(v.err).slice(0, 100) + (logs ? " (" + logs.slice(0, 160) + ")" : ""), 400);
    }
    o.simulation = { unitsConsumed: v.unitsConsumed ?? null, at: new Date().toISOString() };
  } catch (e) { return fail("Couldn't simulate the Solana transaction, nothing was sent: " + String((e && e.message) || e).slice(0, 140)); }

  // Record before broadcasting so a retry only re-checks/re-broadcasts this exact transaction.
  o.plan = pr.plan; o.usdEstimate = pr.plan.usdEstimate; o.quote = pr.plan.quote; o.gasEstimate = pr.plan.gasEstimate;
  o.executedAt = new Date().toISOString();
  markApprovalUsed(o, "execute");
  o.sol = { signature, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight, signedTx: signedB64 };
  const rec = { kind: "send", chain: "solana", hash: signature, sentAt: new Date().toISOString(), status: "sent", explorer: EXPLORER + signature };
  o.txs = [...(o.txs || []), rec];
  setStatus(o, "submitted", (viaWeb ? "Approved on the website (2FA)" : "Approved in chat") + ". Sent: " + signature);
  await saveOrder(env, o);
  try {
    const got = await broadcast(signedB64);
    if (got && got !== signature) rec.rpcSignature = String(got).slice(0, 100);
  } catch (e) {
    // Unknown whether a node accepted it; advanceSolSend re-broadcasts the same tx and settles by signature / block height.
    rec.broadcastError = String((e && e.message) || e).slice(0, 160);
  }
  const r = await advanceSolSend(env, o, Number(env.SOL_CONFIRM_WAIT_MS) || 20000);
  return [{ ok: true, order: r, signature, explorer: EXPLORER + signature }, 200];
}

// For /wallet/orders/:id/check on a Solana send.
export async function checkSolSend(env, o) {
  if (!["executing", "submitted"].includes(o.status)) return o;
  return advanceSolSend(env, o, 1);
}

// Review quote for the dashboard (no order is created, nothing is signed).
export async function solSendQuote(env, cfg, body, list) {
  const v = validateSolSendOrder(body || {}, cfg);
  if (v.error) return [v, 400];
  const o = { id: "quote", ...v.order };
  try {
    const pr = await planSolSend(env, cfg, o, list);
    return [{ ok: pr.ok, problems: pr.problems, usdEstimate: pr.plan.usdEstimate, quote: pr.plan.quote, gasEstimate: pr.plan.gasEstimate, balances: pr.plan.balances, createsTokenAccount: !!pr.plan.createAta }, 200];
  } catch (e) { return [{ error: "quote_unavailable" }, 502]; }
}
