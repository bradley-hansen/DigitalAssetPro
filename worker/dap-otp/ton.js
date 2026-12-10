// TON network (VIEW ONLY): the TON coin and the $MISSION jetton (MissionPawsible). Balance, price and on-chain history for the owner's TON address.
// There is NO key, NO signing and NO send path here, and nothing in this module reads or stores a secret. TON_ADDRESS is the public address Bradley
// made offline (tools/new-ton-wallet.js). A brand-new address TonAPI has never seen ("nonexist") reads as 0 TON / 0 MISSION with empty history.
// If TON_ADDRESS were ever null the dashboard would show "No TON wallet yet" and this module would not invent a balance.
//
// $MISSION jetton master (verified 2026-12-09): EQDDhgqmuh16lpAaTvAqzQ-zo7_HqjrUNJxmIhFeXwVUSUAe  (raw 0:c3860aa6ba1d7a96901a4ef02acd0fb3a3bfc7aa3ad4349c6622115e5f055449)
//   evidence: TonAPI whitelist-verified jetton_master "MissionPawssible / MISSION", 9 decimals, admin = zero address (renounced), 1,756 holders;
//   Tonviewer + Tonscan show the same master; KuCoin and Gate listing posts name this contract; CoinDesk, cexorer and tonqco/ton-assets list it.
// Sources: balance/history TonAPI (public); TON price Coinbase TON-USD -> Kraken -> CoinGecko; MISSION price CoinGecko on-chain token price.

export const TON_ADDRESS = "UQAExTFNcDwWPiWBOQQ5rIokcQfrWfTZ3ctUV-vjYt_NtCDt";   // Bradley's public TON address (non-bounceable UQ… form; view only, no key)
export const MISSION_MASTER = "EQDDhgqmuh16lpAaTvAqzQ-zo7_HqjrUNJxmIhFeXwVUSUAe";
export const MISSION_DECIMALS = 9;
export const TON_DECIMALS = 9;
export const TON_TX_URL = "https://tonviewer.com/transaction/";
export const TON_ADDR_URL = "https://tonviewer.com/";
export const MISSION_PRICE_STALE_MS = 48 * 3600 * 1000;   // CoinGecko's last update for MISSION older than this = "no recent trades"
const UA = "DigitalAssetPro/1.0 (+https://digitalassetpro.io)";
const FINITE = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const round = (n, dp) => { const f = 10 ** dp; return Math.round(Number(n) * f) / f; };

/* ------------------------------ addresses (user-friendly <-> raw, CRC16-XMODEM) ------------------------------ */
function crc16(bytes) {
  let crc = 0;
  for (const b of bytes) { crc ^= b << 8; for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff; }
  return crc;
}
const hex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, "0")).join("");
function b64urlDecode(s) {
  const t = String(s).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(t + "=".repeat((4 - (t.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
function b64urlEncode(u8) { return btoa(String.fromCharCode(...u8)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
// Returns { workchain, hash (hex), bounceable, testOnly } for a valid 48-char friendly address, else null.
export function parseTonAddress(addr) {
  const s = String(addr || "");
  if (!/^[A-Za-z0-9_-]{48}$/.test(s)) return null;
  let b; try { b = b64urlDecode(s); } catch { return null; }
  if (b.length !== 36) return null;
  const tag = b[0] & ~0x80;   // 0x80 = testnet-only flag
  if (tag !== 0x11 && tag !== 0x51) return null;
  const crc = (b[34] << 8) | b[35];
  if (crc16(b.slice(0, 34)) !== crc) return null;
  const wc = b[1] > 127 ? b[1] - 256 : b[1];
  if (wc !== 0 && wc !== -1) return null;
  return { workchain: wc, hash: hex(b.slice(2, 34)), bounceable: tag === 0x11, testOnly: !!(b[0] & 0x80) };
}
export const isValidTonAddress = (a) => { const p = parseTonAddress(a); return !!p && !p.testOnly; };
export function tonRaw(addr) { const p = parseTonAddress(addr); return p ? `${p.workchain}:${p.hash}` : null; }
// raw "0:abcd…" -> friendly (bounceable = EQ…, non-bounceable = UQ…)
export function tonFriendly(raw, bounceable = false) {
  const m = /^(-?\d+):([0-9a-f]{64})$/i.exec(String(raw || ""));
  if (!m) return null;
  const body = new Uint8Array(34);
  body[0] = bounceable ? 0x11 : 0x51; body[1] = Number(m[1]) & 0xff;
  for (let i = 0; i < 32; i++) body[2 + i] = parseInt(m[2].slice(i * 2, i * 2 + 2), 16);
  const crc = crc16(body), out = new Uint8Array(36);
  out.set(body); out[34] = crc >> 8; out[35] = crc & 0xff;
  return b64urlEncode(out);
}

async function getJson(url, fetchImpl = fetch, timeoutMs = 9000) {
  const r = await fetchImpl(url, { headers: { Accept: "application/json", "User-Agent": UA }, signal: AbortSignal.timeout(timeoutMs) });
  if (r.status === 404) { const e = new Error("http_404"); e.status = 404; throw e; }
  if (!r.ok) { const e = new Error("http_" + r.status); e.status = r.status; throw e; }
  return r.json();
}
// TonAPI's keyless tier is rate limited per source IP (1 request/second) and Cloudflare Workers share their egress IPs, so a 429 is common here.
// Retry once after a second, then fall back to toncenter's keyless public API for the narrow checks below (balance, "does this address have any activity").
async function getJsonRetry(url, fetchImpl = fetch, timeoutMs = 9000) {
  try { return await getJson(url, fetchImpl, timeoutMs); }
  catch (e) {
    if (!e || e.status !== 429) throw e;
    await new Promise((r) => setTimeout(r, 1100));
    return getJson(url, fetchImpl, timeoutMs);
  }
}
const TONCENTER = "https://toncenter.com/api/v3";

/* ------------------------------ prices ------------------------------ */
export async function fetchTonPrice(fetchImpl = fetch) {
  const tries = [
    ["coinbase", "https://api.exchange.coinbase.com/products/TON-USD/ticker", (d) => FINITE(d && d.price)],
    ["kraken", "https://api.kraken.com/0/public/Ticker?pair=TONUSD", (d) => { const t = d && d.result && Object.values(d.result)[0]; return FINITE(t && t.c && t.c[0]); }],
    ["coingecko", "https://api.coingecko.com/api/v3/simple/price?ids=the-open-network&vs_currencies=usd", (d) => FINITE(d && d["the-open-network"] && d["the-open-network"].usd)],
  ];
  for (const [name, url, pick] of tries) {
    try { const p = pick(await getJson(url, fetchImpl, 6000)); if (p != null && p > 0) return { price: p, source: name }; } catch { /* next */ }
  }
  return { price: null, source: null };
}
// MISSION has no active DEX liquidity and its exchange listings are closed, so CoinGecko's on-chain price is the only quote. It carries its own
// last_updated_at; a quote older than MISSION_PRICE_STALE_MS is returned but flagged stale, and the dashboard then shows no dollar value.
export function parseMissionPrice(d, now = Date.now()) {
  const x = d && d[MISSION_MASTER];
  const price = FINITE(x && x.usd);
  if (price == null || price <= 0) return { price: null, asOf: null, stale: false, source: null };
  const ts = FINITE(x.last_updated_at);
  const asOf = ts != null ? new Date(ts * 1000).toISOString() : null;
  return { price, asOf, stale: asOf == null || now - Date.parse(asOf) > MISSION_PRICE_STALE_MS, source: "coingecko" };
}
export async function fetchMissionPrice(fetchImpl = fetch) {
  try {
    return parseMissionPrice(await getJson(`https://api.coingecko.com/api/v3/simple/token_price/the-open-network?contract_addresses=${MISSION_MASTER}&vs_currencies=usd&include_last_updated_at=true`, fetchImpl, 7000));
  } catch { return { price: null, asOf: null, stale: false, source: null, error: "price_unavailable" }; }
}

/* ------------------------------ balances (TonAPI) ------------------------------ */
export function parseTonBalance(d) { const n = FINITE(d && d.balance); return n == null ? null : n / 10 ** TON_DECIMALS; }
export function parseJettonBalance(d) {
  const raw = d && d.balance;
  if (raw == null || !/^\d+$/.test(String(raw))) return null;
  const dec = FINITE(d && d.jetton && d.jetton.decimals) ?? MISSION_DECIMALS;
  return Number(BigInt(raw)) / 10 ** dec;
}
export async function fetchTonBalances(address = TON_ADDRESS, fetchImpl = fetch) {
  if (!address) throw new Error("no_ton_wallet");
  const out = { ton: null, mission: null };
  const [acc, jet] = await Promise.allSettled([
    getJsonRetry(`https://tonapi.io/v2/accounts/${address}`, fetchImpl),
    getJsonRetry(`https://tonapi.io/v2/accounts/${address}/jettons/${MISSION_MASTER}`, fetchImpl),
  ]);
  if (acc.status === "fulfilled") out.ton = parseTonBalance(acc.value);
  else if (acc.reason && acc.reason.status === 404) out.ton = 0;           // an address that has never been used has no account yet
  if (jet.status === "fulfilled") out.mission = parseJettonBalance(jet.value);
  else if (jet.reason && jet.reason.status === 404) out.mission = 0;       // no jetton wallet yet = holds none
  if (out.ton == null || out.mission == null) {   // TonAPI rate limited / down for part of it: read the missing part from toncenter (an address it has never seen holds 0)
    if (out.ton == null) {
      try { const d = await getJsonRetry(`${TONCENTER}/accountStates?address=${address}&include_boc=false`, fetchImpl); const a = d && d.accounts && d.accounts[0]; out.ton = a ? parseTonBalance({ balance: a.balance }) : (d && Array.isArray(d.accounts) ? 0 : null); } catch { /* stays null */ }
    }
    if (out.mission == null) {
      try { const d = await getJsonRetry(`${TONCENTER}/jetton/wallets?owner_address=${address}&jetton_address=${MISSION_MASTER}&limit=1`, fetchImpl); const w = d && d.jetton_wallets && d.jetton_wallets[0]; out.mission = w ? parseJettonBalance({ balance: w.balance, jetton: { decimals: MISSION_DECIMALS } }) : (d && Array.isArray(d.jetton_wallets) ? 0 : null); } catch { /* stays null */ }
    }
  }
  if (out.ton == null && out.mission == null) throw new Error("ton_balance_unavailable");
  return out;
}

/* ------------------------------ history (TonAPI events) ------------------------------ */
// One row per on-chain transfer (same row shape as the DOGE/BTC rows). Only TON and the verified $MISSION master are listed: other jettons are
// never shown, so a spam jetton can't land in History. Tiny unsolicited TON deposits are flagged dust (the Requests folder takes them).
export const TON_DUST_MAX = 0.01;
export function rowsFromTonEvents({ address = TON_ADDRESS, events = [], prices = {} }) {
  const mine = tonRaw(address);
  if (!mine) return [];
  const same = (a) => !!a && String(a.address || "").toLowerCase() === mine;
  const missionRaw = tonRaw(MISSION_MASTER);
  const out = [];
  for (const ev of events) {
    if (!ev || !ev.event_id || ev.in_progress || !ev.timestamp) continue;
    (ev.actions || []).forEach((act, idx) => {
      if (!act || act.status !== "ok") return;
      let sym, qty, from, to, comment = null;
      if (act.type === "TonTransfer" && act.TonTransfer) {
        const t = act.TonTransfer; sym = "TON"; qty = FINITE(t.amount); from = t.sender; to = t.recipient; qty = qty == null ? null : qty / 10 ** TON_DECIMALS; comment = t.comment || null;
      } else if (act.type === "JettonTransfer" && act.JettonTransfer) {
        const t = act.JettonTransfer;
        if (String((t.jetton && t.jetton.address) || "").toLowerCase() !== missionRaw) return;
        sym = "MISSION"; from = t.sender; to = t.recipient;
        qty = /^\d+$/.test(String(t.amount)) ? Number(BigInt(t.amount)) / 10 ** (FINITE(t.jetton.decimals) ?? MISSION_DECIMALS) : null;
      } else return;
      if (qty == null || qty <= 0) return;
      const incoming = same(to), outgoing = same(from);
      if (!incoming && !outgoing) return;
      if (incoming && outgoing) return;   // sent to itself: no transfer to list
      const dir = incoming ? "in" : "out";
      const other = incoming ? from : to;
      const price = prices[sym] != null ? prices[sym] : null;
      const value = price != null ? (qty * price < 0.01 ? round(qty * price, 6) : round(qty * price, 2)) : null;
      const row = {
        id: `onchain:ton:${ev.event_id}:${idx}:${dir}:${sym}:`, symbol: sym, type: incoming ? "deposit" : "withdraw", dir, at: new Date(ev.timestamp * 1000).toISOString(),
        qty, price, value, status: "confirmed", venue: "hot_wallet", source: "onchain", chain: "ton", txHash: ev.event_id, explorerUrl: TON_TX_URL + ev.event_id,
        counterparty: other && other.address ? tonFriendly(other.address, false) || other.address : null,
      };
      if (comment) row.memo = String(comment).slice(0, 120);
      if (sym === "TON" && incoming && qty < TON_DUST_MAX) { row.dust = true; row.folder = "requests"; row.note = "A tiny TON payment you didn't ask for. It belongs in Requests, not your history."; }
      out.push(row);
    });
  }
  return out;
}
export async function fetchTonRows(address = TON_ADDRESS, prices = {}, fetchImpl = fetch) {
  if (!address) return [];
  let d;
  try { d = await getJsonRetry(`https://tonapi.io/v2/accounts/${address}/events?limit=100&subject_only=true`, fetchImpl, 12000); }
  catch (e) {
    if (e && e.status === 404) return [];   // an address TonAPI has never seen has no events yet
    // TonAPI unavailable (rate limited): if toncenter shows the address has no transactions at all, the history is empty; otherwise keep the error (the last good rows are served)
    let none = false;
    let why = "";
    try { const t = await getJsonRetry(`${TONCENTER}/transactions?account=${address}&limit=1`, fetchImpl, 9000); none = !!t && Array.isArray(t.transactions) && t.transactions.length === 0; } catch (e2) { why = "+tc_" + String((e2 && (e2.status || e2.message)) || "err").slice(0, 12); }
    if (none) return [];
    if (why) { const e3 = new Error(String((e && e.message) || "tonapi_error") + why); e3.status = e && e.status; throw e3; }
    throw e;
  }
  return rowsFromTonEvents({ address, events: (d && d.events) || [], prices });
}

/* ------------------------------ card view for the dashboard ------------------------------ */
const CACHE_KEY = "wallet:ton-last";
const CACHE_TTL_MS = 45 * 1000;
export async function readTonView(env, fetchImpl = fetch) {
  let cached = null;
  try { cached = JSON.parse((await env.OTP_KV.get(CACHE_KEY)) || "null"); } catch { cached = null; }
  if (cached && cached.address === TON_ADDRESS && Date.now() - Date.parse(cached.asOf || 0) < CACHE_TTL_MS) return cached;
  const errors = [];
  const [tonPx, mPx, bal] = await Promise.all([
    fetchTonPrice(fetchImpl),
    fetchMissionPrice(fetchImpl),
    TON_ADDRESS ? fetchTonBalances(TON_ADDRESS, fetchImpl).catch((e) => { errors.push(String((e && e.message) || e).slice(0, 40)); return null; }) : Promise.resolve(null),
  ]);
  if (mPx.error) errors.push("mission_" + mPx.error);
  const prev = cached && cached.address === TON_ADDRESS ? cached : null;
  const tonQty = bal && bal.ton != null ? bal.ton : (prev && prev.ton ? prev.ton.qty : null);
  const misQty = bal && bal.mission != null ? bal.mission : (prev && prev.mission ? prev.mission.qty : null);
  const view = {
    configured: !!TON_ADDRESS, chain: "ton", address: TON_ADDRESS, heldAt: "Self-custody", noWalletMessage: TON_ADDRESS ? null : "No TON wallet yet",
    ton: { symbol: "TON", name: "Toncoin", qty: TON_ADDRESS ? tonQty : null, priceUsd: tonPx.price, priceSource: tonPx.source,
      valueUsd: TON_ADDRESS && tonQty != null && tonPx.price != null ? round(tonQty * tonPx.price, 2) : null },
    mission: { symbol: "MISSION", name: "MissionPawsible", master: MISSION_MASTER, decimals: MISSION_DECIMALS, qty: TON_ADDRESS ? misQty : null,
      priceUsd: mPx.price, priceSource: mPx.source, priceAsOf: mPx.asOf, priceStale: !!mPx.stale,
      // a quote that old isn't a live price, so no dollar value is made from it
      valueUsd: TON_ADDRESS && misQty != null && mPx.price != null && !mPx.stale ? round(misQty * mPx.price, 2) : null },
    stale: !!(TON_ADDRESS && !bal && prev), errors: [...new Set(errors)], asOf: new Date().toISOString(), sendEnabled: false,
  };
  if (tonPx.price != null || mPx.price != null) { try { await env.OTP_KV.put(CACHE_KEY, JSON.stringify(view), { expirationTtl: 30 * 86400 }); } catch { /* best effort */ } }
  return view;
}

export function createTonRoutes({ json }) {
  async function handle(request, url, env, cors, auth) {
    const a = await auth.user(request);
    if (a.response) return a.response;
    const corsNs = { ...cors, "Cache-Control": "private, no-store, no-cache" };
    if (request.method !== "GET") return json({ error: "not_found" }, 404, cors);   // read-only: no POST of any kind
    return json(await readTonView(env), 200, corsNs);
  }
  return { handle };
}
