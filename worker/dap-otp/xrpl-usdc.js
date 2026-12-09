// USDC (Circle) on the XRP Ledger for the XRP Hot Wallet and the XRP Vault. VIEW ONLY: GET, public addresses, balances from the public ledger
// (account_lines). NO key, NO seed, NO signing, NO trust line is created here. A wallet with no USDC trust line holds 0 USDC (shown as 0).
// Issuer verified: circle.com/.well-known/xrp-ledger.toml lists rGm7WCVp9gb4jZHWTEtGUr4dd74z2XuWhE for USDC, and the issuer's on-ledger Domain is https://circle.com.
import { rpc, XRP_HOT_ADDRESS, XRP_VAULT_ADDRESS, XRP_LABELS } from "./xrp.js";

export const USDC_ISSUER = "rGm7WCVp9gb4jZHWTEtGUr4dd74z2XuWhE";
export const USDC_HEX = "5553444300000000000000000000000000000000";
const ADDR_URL = "https://xrpscan.com/account/";
const UA = "DigitalAssetPro/1.0 (+https://digitalassetpro.io)";
const LAST_KEY = "wallet:xrpl-usdc-last";
const TTL_MS = 20 * 1000;
const r6 = (x) => Math.round(x * 1e6) / 1e6;
export const isUsdcCurrency = (c) => c === "USDC" || c === USDC_HEX;

/** USDC balance from account_lines: {qty, trustline}. No Circle USDC line = 0 (the account holds none). */
export function usdcFromLines(lines) {
  const l = (Array.isArray(lines) ? lines : []).find((x) => x && isUsdcCurrency(x.currency) && x.account === USDC_ISSUER);
  if (!l) return { qty: 0, trustline: false };
  const q = Number(l.balance);
  return { qty: Number.isFinite(q) ? r6(q) : null, trustline: true, limit: Number(l.limit) || null };
}

async function readBalance(address) {
  try {
    const r = await rpc("account_lines", { account: address, peer: USDC_ISSUER, ledger_index: "validated", limit: 400 });
    return { ok: true, activated: true, ...usdcFromLines(r.lines) };
  } catch (e) {
    if (e && e.message === "actNotFound") return { ok: true, activated: false, qty: 0, trustline: false };   // not on the ledger yet: holds none
    return { ok: false };
  }
}

let priceMemo = { at: 0, v: null };
async function usdcPrice() {
  if (priceMemo.v && Date.now() - priceMemo.at < 60000) return priceMemo.v;
  try {
    const r = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=usd-coin&vs_currencies=usd", { headers: { Accept: "application/json", "User-Agent": UA } });
    if (r.ok) { const d = await r.json(); const p = Number(d && d["usd-coin"] && d["usd-coin"].usd); if (p > 0) { priceMemo = { at: Date.now(), v: p }; return p; } }
  } catch { /* none */ }
  return priceMemo.v || null;   // never guessed
}

const WALLETS = [
  { key: "hot", address: XRP_HOT_ADDRESS, label: XRP_LABELS.hot },
  { key: "vault", address: XRP_VAULT_ADDRESS, label: XRP_LABELS.vault },
];

export async function readXrpUsdcView(env) {
  let cached = null;
  try { cached = JSON.parse((await env.OTP_KV.get(LAST_KEY)) || "null"); } catch { cached = null; }
  if (cached && cached.issuer === USDC_ISSUER && Date.now() - Date.parse(cached.asOf || 0) < TTL_MS) return cached;
  const [bals, price] = await Promise.all([Promise.all(WALLETS.map((w) => readBalance(w.address))), usdcPrice()]);
  const errors = [], wallets = {};
  WALLETS.forEach((w, i) => {
    const b = bals[i], prev = cached && cached.wallets && cached.wallets[w.key];
    if (!b.ok) errors.push("balance");
    const use = b.ok ? b : (prev && prev.qty != null ? { ...prev, stale: true } : { qty: null, trustline: null, activated: null });
    wallets[w.key] = {
      label: w.label, address: w.address, addressUrl: ADDR_URL + w.address, qty: use.qty, trustline: use.trustline, activated: use.activated,
      valueUsd: use.qty === 0 ? 0 : (use.qty != null && price ? Math.round(use.qty * price * 100) / 100 : null),
      ...(use.stale ? { stale: true } : {}),
    };
  });
  const qtys = WALLETS.map((w) => wallets[w.key].qty);
  const qty = qtys.every((q) => q != null) ? r6(qtys.reduce((s, q) => s + q, 0)) : null;
  const view = {
    configured: true, symbol: "USDC", name: "USD Coin", chain: "xrpl", issuer: USDC_ISSUER, currency: "USDC", currencyHex: USDC_HEX,
    issuerUrl: "https://xrpscan.com/token/USDC." + USDC_ISSUER, priceUsd: price, qty,
    valueUsd: qty === 0 ? 0 : (qty != null && price ? Math.round(qty * price * 100) / 100 : null),
    wallets, sendEnabled: false, errors: [...new Set(errors)], asOf: new Date().toISOString(),
  };
  if (!errors.length) { try { await env.OTP_KV.put(LAST_KEY, JSON.stringify(view), { expirationTtl: 30 * 86400 }); } catch { /* best effort */ } }
  return view;
}

export function createXrpUsdcRoutes({ json }) {
  async function handle(request, url, env, cors, auth) {
    const a = await auth.user(request);
    if (a.response) return a.response;
    if (request.method !== "GET") return json({ error: "not_found" }, 404, cors);
    return json(await readXrpUsdcView(env), 200, { ...cors, "Cache-Control": "private, no-store, no-cache" });
  }
  return { handle };
}
