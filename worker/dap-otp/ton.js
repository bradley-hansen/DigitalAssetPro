// TON network (VIEW ONLY): the TON coin and the $MISSION jetton (MissionPawsible). Balance, price and on-chain history for the owner's TON address.
// There is NO key, NO signing and NO send path here, and nothing in this module reads or stores a secret. TON_ADDRESS is the public address Bradley
// made offline (tools/new-ton-wallet.js). A brand-new address TonAPI has never seen ("nonexist") reads as 0 TON / 0 MISSION with empty history.
// If TON_ADDRESS were ever null the dashboard would show "No TON wallet yet" and this module would not invent a balance.
//
// $MISSION jetton master (verified 2026-12-09): EQDDhgqmuh16lpAaTvAqzQ-zo7_HqjrUNJxmIhFeXwVUSUAe  (raw 0:c3860aa6ba1d7a96901a4ef02acd0fb3a3bfc7aa3ad4349c6622115e5f055449)
//   evidence: TonAPI whitelist-verified jetton_master "MissionPawssible / MISSION", 9 decimals, admin = zero address (renounced), 1,756 holders;
//   Tonviewer + Tonscan show the same master; KuCoin and Gate listing posts name this contract; CoinDesk, cexorer and tonqco/ton-assets list it.
// Sources: balance/history TonAPI (public); TON price Coinbase TON-USD -> Kraken -> CoinGecko; MISSION price = last trade in the GeckoTerminal MISSION/TON pool.

export const TON_ADDRESS = "UQAExTFNcDwWPiWBOQQ5rIokcQfrWfTZ3ctUV-vjYt_NtCDt";   // Bradley's public TON address (non-bounceable UQ… form; view only, no key)
export const MISSION_MASTER = "EQDDhgqmuh16lpAaTvAqzQ-zo7_HqjrUNJxmIhFeXwVUSUAe";
export const MISSION_DECIMALS = 9;
// BabyDoge on TON jetton master (verified 2026-12-10): EQCWDj49HFInSwSk49eAo476E1YBywLoFuSZ6OO3x7jmP2jn (raw 0:960e3e3d1c52274b04a4e3d780a38efa135601cb02e816e499e8e3b7c7b8e63f)
//   evidence: TonAPI whitelist-verified jetton_master "Baby Doge Coin / BabyDoge", 9 decimals, admin = zero address, 8,363 holders; the same master wallet.js lists
//   for BABYDOGE's TON network. Price = last trade in its deepest pool, STON.fi v2 BabyDoge/TON (GeckoTerminal, ~$48k reserve).
export const BABYDOGE_TON_MASTER = "EQCWDj49HFInSwSk49eAo476E1YBywLoFuSZ6OO3x7jmP2jn";
export const BABYDOGE_TON_DECIMALS = 9;
export const BABYDOGE_TON_POOL = "EQCBMaivtspMOH1xD4HeUUa86osOO1u9ReubYUgZ1knxHH8s";
export const BABYDOGE_TON_PRICE_KEY = "wallet:babydoge-ton-price:v1";
export const TON_DECIMALS = 9;
export const TON_TX_URL = "https://tonviewer.com/transaction/";
export const TON_ADDR_URL = "https://tonviewer.com/";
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
  if (!r.ok) {
    const e = new Error("http_" + r.status); e.status = r.status;
    const ra = r.headers && typeof r.headers.get === "function" ? Number(r.headers.get("retry-after")) : NaN;
    if (Number.isFinite(ra) && ra > 0) e.retryAfter = ra;
    throw e;
  }
  return r.json();
}
let sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
/** Tests only: replace the real wait between retries (null = back to real timers). */
export function _setSleepForTests(fn) { sleepMs = fn || ((ms) => new Promise((r) => setTimeout(r, ms))); }
// A read worth trying again: rate limited (429), a server error (5xx), or no answer at all (timeout / network / bad JSON have no status). A 404 or other 4xx never is.
const retryable = (e) => !e || e.status == null || e.status === 429 || e.status >= 500;
// getJson with exponential backoff (1.1s, 2.2s, ... capped at 6s; a Retry-After header, in seconds, wins). Cloudflare Workers share egress IPs, so TonAPI / toncenter / GeckoTerminal
// often answer 429 for a few seconds and then work. `sleep` is injectable so tests never wait.
export async function getJsonBackoff(url, fetchImpl = fetch, timeoutMs = 9000, { tries = 3, baseMs = 1100, sleep = (ms) => sleepMs(ms) } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await getJson(url, fetchImpl, timeoutMs); }
    catch (e) {
      last = e;
      if (!retryable(e) || i === tries - 1) throw e;
      await sleep(Math.min(e && e.retryAfter ? e.retryAfter * 1000 : baseMs * 2 ** i, 6000) + Math.floor(Math.random() * 200));
    }
  }
  throw last;
}
// TonAPI's keyless tier is rate limited per source IP (1 request/second) and Cloudflare Workers share their egress IPs, so a 429 is common here.
// Retry once after a second, then fall back to toncenter's keyless public API for the narrow checks below (balance, "does this address have any activity").
async function getJsonRetry(url, fetchImpl = fetch, timeoutMs = 9000) {
  try { return await getJson(url, fetchImpl, timeoutMs); }
  catch (e) {
    if (!e || e.status !== 429) throw e;
    await sleepMs(1100);
    return getJson(url, fetchImpl, timeoutMs);
  }
}
// Balance reads: two tries with backoff (the card is cached for 45 s, so it must not hang on a bad day).
const getJson2 = (url, fetchImpl = fetch, timeoutMs = 9000) => getJsonBackoff(url, fetchImpl, timeoutMs, { tries: 2 });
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
// $MISSION price = the price of the LAST TRADE in its GeckoTerminal MISSION/TON pool (the only live venue; exchange listings are closed and CoinGecko's
// quote is months old, so it is not used). The pool is tiny (a few tenths of a dollar of liquidity), so this is a last-trade price, not an amount the
// holding could be sold for: the dashboard shows the trade time and says so. Never guessed: no trade found = price null.
export const MISSION_POOL = "EQBiHr4_yylDbQKB4LwhJ4Y5VL8hosIMZcBF_FqAFDYq03_6";
export const MISSION_PRICE_KEY = "wallet:mission-price:v1";
const GT_TON = "https://api.geckoterminal.com/api/v2/networks/ton/pools/" + MISSION_POOL;
/** Newest non-anomalous trade of the pool that involves the MISSION jetton -> { price, asOf } or null. */
export function parseMissionTrades(d, master = MISSION_MASTER) {
  const list = (d && Array.isArray(d.data) ? d.data : []).map((x) => x && x.attributes).filter(Boolean)
    .filter((a) => !a.is_anomalous && a.block_timestamp && Date.parse(a.block_timestamp) > 0)
    .sort((x, y) => Date.parse(y.block_timestamp) - Date.parse(x.block_timestamp));
  for (const a of list) {
    const px = a.to_token_address === master ? FINITE(a.price_to_in_usd) : a.from_token_address === master ? FINITE(a.price_from_in_usd) : null;
    if (px != null && px > 0) return { price: px, asOf: new Date(Date.parse(a.block_timestamp)).toISOString() };
  }
  return null;
}
/** Latest 1-minute candle with a trade (when the 24-hour trades list is empty): its close is the last trade price, time = the candle's minute. */
export function parseMissionCandle(d) {
  const l = d && d.data && d.data.attributes && d.data.attributes.ohlcv_list;
  const c = Array.isArray(l) ? l.filter((x) => FINITE(x[4]) > 0).sort((x, y) => y[0] - x[0])[0] : null;
  return c ? { price: Number(c[4]), asOf: new Date(Number(c[0]) * 1000).toISOString() } : null;
}
// Same last-trade read for any TON pool (pool, jetton master): $MISSION by default, BabyDoge on TON with its STON.fi BabyDoge/TON pool.
export const fetchBabyDogeTonPrice = (fetchImpl = fetch) => fetchMissionPrice(fetchImpl, BABYDOGE_TON_POOL, BABYDOGE_TON_MASTER);
export async function fetchMissionPrice(fetchImpl = fetch, pool = MISSION_POOL, master = MISSION_MASTER) {
  const none = { price: null, asOf: null, stale: false, source: null };
  const GT_TON = "https://api.geckoterminal.com/api/v2/networks/ton/pools/" + pool;
  try {
    const [tr, pool] = await Promise.all([
      getJsonRetry(GT_TON + "/trades", fetchImpl, 8000).catch(() => null),
      getJson(GT_TON, fetchImpl, 8000).catch(() => null),
    ]);
    let last = parseMissionTrades(tr, master);
    let kind = "trade";
    if (!last) {
      const now = Math.floor(Date.now() / 1000);
      last = parseMissionCandle(await getJson(`${GT_TON}/ohlcv/minute?aggregate=1&limit=1&currency=usd&token=base&before_timestamp=${now + 60}`, fetchImpl, 8000).catch(() => null));
      kind = "candle";
    }
    if (!last) return { ...none, error: "price_unavailable" };
    const reserve = FINITE(pool && pool.data && pool.data.attributes && pool.data.attributes.reserve_in_usd);
    return { price: last.price, asOf: last.asOf, stale: false, source: "geckoterminal", kind, poolReserveUsd: reserve, thin: reserve == null || reserve < 1000 };
  } catch { return { ...none, error: "price_unavailable" }; }
}

/* ------------------------------ balances (TonAPI) ------------------------------ */
export function parseTonBalance(d) { const n = FINITE(d && d.balance); return n == null ? null : n / 10 ** TON_DECIMALS; }
export function parseJettonBalance(d) {
  const raw = d && d.balance;
  if (raw == null || !/^\d+$/.test(String(raw))) return null;
  const dec = FINITE(d && d.jetton && d.jetton.decimals) ?? MISSION_DECIMALS;
  return Number(BigInt(raw)) / 10 ** dec;
}
export async function fetchTonBalances(address = TON_ADDRESS, fetchImpl = fetch, opts = {}) {
  if (!address) throw new Error("no_ton_wallet");
  const out = { ton: null, mission: null, babydoge: null };
  const [acc, jet] = await Promise.allSettled([
    getJsonBackoff(`https://tonapi.io/v2/accounts/${address}`, fetchImpl),
    getJsonBackoff(`https://tonapi.io/v2/accounts/${address}/jettons/${MISSION_MASTER}`, fetchImpl),
  ]);
  if (acc.status === "fulfilled") out.ton = parseTonBalance(acc.value);
  else if (acc.reason && acc.reason.status === 404) out.ton = 0;           // an address that has never been used has no account yet
  if (jet.status === "fulfilled") out.mission = parseJettonBalance(jet.value);
  else if (jet.reason && jet.reason.status === 404) out.mission = 0;       // no jetton wallet yet = holds none
  if (out.ton == null || out.mission == null) {   // TonAPI rate limited / down for part of it: read the missing part from toncenter (an address it has never seen holds 0)
    if (out.ton == null) {
      try { const d = await getJson2(`${TONCENTER}/accountStates?address=${address}&include_boc=false`, fetchImpl); const a = d && d.accounts && d.accounts[0]; out.ton = a ? parseTonBalance({ balance: a.balance }) : (d && Array.isArray(d.accounts) ? 0 : null); } catch { /* stays null */ }
    }
    if (out.ton == null) {
      try { const d = await getJson2(`https://toncenter.com/api/v2/getAddressBalance?address=${address}`, fetchImpl); if (d && d.ok === true && /^\d+$/.test(String(d.result))) out.ton = Number(BigInt(d.result)) / 10 ** TON_DECIMALS; } catch { /* stays null */ }
    }
    if (out.mission == null) {
      try { const d = await getJson2(`${TONCENTER}/jetton/wallets?owner_address=${address}&jetton_address=${MISSION_MASTER}&limit=1`, fetchImpl); const w = d && d.jetton_wallets && d.jetton_wallets[0]; out.mission = w ? parseJettonBalance({ balance: w.balance, jetton: { decimals: MISSION_DECIMALS } }) : (d && Array.isArray(d.jetton_wallets) ? 0 : null); } catch { /* stays null */ }
    }
  }
  // BabyDoge on TON (opts.babydoge === false skips it: the $MISSION buy path never needs it, and each extra call is one more rate-limit hit).
  // toncenter first (its own keyless limit, so TonAPI's 1 request/second isn't shared three ways), TonAPI second. No jetton wallet = holds none.
  if (opts.babydoge !== false) {
  try {
    const d = await getJson2(`${TONCENTER}/jetton/wallets?owner_address=${address}&jetton_address=${BABYDOGE_TON_MASTER}&limit=1`, fetchImpl);
    if (d && Array.isArray(d.jetton_wallets)) { const w = d.jetton_wallets[0]; out.babydoge = w ? parseJettonBalance({ balance: w.balance, jetton: { decimals: BABYDOGE_TON_DECIMALS } }) : 0; }
  } catch { /* TonAPI below */ }
  if (out.babydoge == null) {
    try { out.babydoge = parseJettonBalance(await getJson2(`https://tonapi.io/v2/accounts/${address}/jettons/${BABYDOGE_TON_MASTER}`, fetchImpl)); }
    catch (e) { if (e && e.status === 404) out.babydoge = 0; }
  }
  }
  if (out.ton == null && out.mission == null) throw new Error("ton_balance_unavailable");
  return out;
}

/* ------------------------------ balances for a $MISSION buy (robust) ------------------------------ */
// A buy request only needs the TON balance (and the MISSION balance as a "before" number). TonAPI and toncenter are both keyless and rate limited per source IP
// (about 1 request/second) and every Worker shares those IPs, so a read can fail for a moment. This reader tries TonAPI, then toncenter v3, then toncenter v2 in turn,
// one request at a time, and goes round again after a growing pause before giving up. It never reads BabyDoge.
const tonBalCache = { ton: null, at: 0 };
export const TON_BAL_CACHE_MS = 30000;   // a live read this recent may stand in for a failed one, only when a request is CREATED or QUOTED (never at execution)
export function clearTonBalanceCache() { tonBalCache.ton = null; tonBalCache.at = 0; }
export function rememberTonBalance(ton, now = Date.now()) { if (ton != null && Number.isFinite(ton) && ton >= 0) { tonBalCache.ton = ton; tonBalCache.at = now; } }
/** The last live TON read if it is at most maxAgeMs old, else null. */
export function recentTonBalance(maxAgeMs = TON_BAL_CACHE_MS, now = Date.now()) {
  return tonBalCache.ton != null && now - tonBalCache.at <= maxAgeMs && now >= tonBalCache.at ? { ton: tonBalCache.ton, ageMs: now - tonBalCache.at } : null;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function oneTonSource(name, address, fetchImpl) {
  const T = 6000;
  if (name === "tonapi") {
    try { return parseTonBalance(await getJson(`https://tonapi.io/v2/accounts/${address}`, fetchImpl, T)); }
    catch (e) { if (e && e.status === 404) return 0; throw e; }             // never-used address: no account yet = 0
  }
  if (name === "toncenter3") {
    const d = await getJson(`${TONCENTER}/accountStates?address=${address}&include_boc=false`, fetchImpl, T);
    const a = d && d.accounts && d.accounts[0];
    return a ? parseTonBalance({ balance: a.balance }) : null;              // an empty list is not trusted as 0 here; toncenter v2 answers that case
  }
  const d = await getJson(`https://toncenter.com/api/v2/getAddressBalance?address=${address}`, fetchImpl, T);
  return d && d.ok === true && /^\d+$/.test(String(d.result)) ? Number(BigInt(d.result)) / 10 ** TON_DECIMALS : null;
}
/** TON balance with backoff and source fallback. -> {ton, source, rounds} or {ton:null, error}. Reads only. */
export async function fetchTonBalanceRobust(address = TON_ADDRESS, fetchImpl = fetch, { waits = [700, 1600, 3200] } = {}) {
  if (!address) return { ton: null, error: "no_ton_wallet" };
  const sources = ["tonapi", "toncenter3", "toncenter2"];
  let lastErr = null;
  for (let round = 0; round <= waits.length; round++) {
    for (const src of sources) {
      try { const v = await oneTonSource(src, address, fetchImpl); if (v != null && Number.isFinite(v)) { rememberTonBalance(v); return { ton: v, source: src, rounds: round + 1 }; } }
      catch (e) { lastErr = e; }
    }
    if (round < waits.length) await sleep(waits[round]);
  }
  return { ton: null, error: lastErr ? String((lastErr && lastErr.message) || lastErr).slice(0, 40) : "no_answer" };
}
/** MISSION jetton balance, best effort (TonAPI, then toncenter v3), a few tries. -> number or null. */
export async function fetchMissionBalanceRobust(address = TON_ADDRESS, fetchImpl = fetch, { waits = [900, 1800] } = {}) {
  if (!address) return null;
  for (let round = 0; round <= waits.length; round++) {
    try { const v = parseJettonBalance(await getJson(`https://tonapi.io/v2/accounts/${address}/jettons/${MISSION_MASTER}`, fetchImpl, 6000)); if (v != null) return v; }
    catch (e) { if (e && e.status === 404) return 0; }
    try {
      const d = await getJson(`${TONCENTER}/jetton/wallets?owner_address=${address}&jetton_address=${MISSION_MASTER}&limit=1`, fetchImpl, 6000);
      const w = d && d.jetton_wallets && d.jetton_wallets[0];
      if (w) { const v = parseJettonBalance({ balance: w.balance, jetton: { decimals: MISSION_DECIMALS } }); if (v != null) return v; }
      else if (d && Array.isArray(d.jetton_wallets)) return 0;
    } catch { /* next round */ }
    if (round < waits.length) await sleep(waits[round]);
  }
  return null;
}

/* ------------------------------ history (TonAPI events) ------------------------------ */
// One row per on-chain transfer (same row shape as the DOGE/BTC rows). Only TON, the verified $MISSION master and the verified BabyDoge on TON master are listed: other jettons are
// never shown, so a spam jetton can't land in History. Tiny unsolicited TON deposits are flagged dust (the Requests folder takes them).
export const TON_DUST_MAX = 0.01;
// One History row for one on-chain transfer (shared by every read path, so the same transfer gets the same row id whichever source answered).
// eventId = the trace id in hex (TonAPI's event_id is the same value toncenter calls trace_id), so a row first built from toncenter is replaced, never doubled, when TonAPI answers later.
function tonRow({ mine, eventId, ts, idx, sym, qty, from, to, comment, prices }) {
  const lc = (x) => String(x || "").toLowerCase();
  const incoming = lc(to) === mine, outgoing = lc(from) === mine;
  if (!incoming && !outgoing) return null;
  if (incoming && outgoing) return null;   // sent to itself: no transfer to list
  if (qty == null || !(qty > 0)) return null;
  const dir = incoming ? "in" : "out";
  const other = incoming ? from : to;
  const price = prices && prices[sym] != null ? prices[sym] : null;
  const value = price != null ? (qty * price < 0.01 ? round(qty * price, 6) : round(qty * price, 2)) : null;
  const row = {
    id: `onchain:ton:${eventId}:${idx}:${dir}:${sym}:`, symbol: sym, type: incoming ? "deposit" : "withdraw", dir, at: new Date(ts * 1000).toISOString(),
    qty, price, value, status: "confirmed", venue: "hot_wallet", source: "onchain", chain: "ton", txHash: eventId, explorerUrl: TON_TX_URL + eventId,
    counterparty: other ? tonFriendly(other, false) || other : null,
  };
  if (comment) row.memo = String(comment).slice(0, 120);
  if (sym === "TON" && incoming && qty < TON_DUST_MAX) { row.dust = true; row.folder = "requests"; row.note = "A tiny TON payment you didn't ask for. It belongs in Requests, not your history."; }
  return row;
}
export function rowsFromTonEvents({ address = TON_ADDRESS, events = [], prices = {} }) {
  const mine = tonRaw(address);
  if (!mine) return [];
  const addr = (a) => (a && a.address ? String(a.address).toLowerCase() : null);
  const missionRaw = tonRaw(MISSION_MASTER), babyRaw = tonRaw(BABYDOGE_TON_MASTER);
  const out = [];
  for (const ev of events) {
    if (!ev || !ev.event_id || ev.in_progress || !ev.timestamp) continue;
    (ev.actions || []).forEach((act, idx) => {
      if (!act || act.status !== "ok") return;
      let sym, qty, from, to, comment = null;
      if (act.type === "TonTransfer" && act.TonTransfer) {
        const t = act.TonTransfer; sym = "TON"; qty = FINITE(t.amount); from = addr(t.sender); to = addr(t.recipient); qty = qty == null ? null : qty / 10 ** TON_DECIMALS; comment = t.comment || null;
      } else if (act.type === "JettonTransfer" && act.JettonTransfer) {
        const t = act.JettonTransfer;
        const ja = String((t.jetton && t.jetton.address) || "").toLowerCase();
        if (ja !== missionRaw && ja !== babyRaw) return;
        sym = ja === babyRaw ? "BABYDOGE" : "MISSION"; from = addr(t.sender); to = addr(t.recipient);
        qty = /^\d+$/.test(String(t.amount)) ? Number(BigInt(t.amount)) / 10 ** (FINITE(t.jetton.decimals) ?? (sym === "BABYDOGE" ? BABYDOGE_TON_DECIMALS : MISSION_DECIMALS)) : null;
      } else return;
      const row = tonRow({ mine, eventId: ev.event_id, ts: ev.timestamp, idx, sym, qty, from, to, comment, prices });
      if (row) out.push(row);
    });
  }
  return out;
}

/* ---- toncenter v3 (keyless) read paths: used when TonAPI is rate limited (Workers share egress IPs) ---- */
const b64Hex = (b) => { try { return hex(b64urlDecode(b)); } catch { return null; } };
// /actions: one item per transfer, grouped by trace_id (= TonAPI event_id). success=true also for a credit that landed on an uninitialized account (the compute phase is skipped/aborted there; the money still arrives).
export function rowsFromToncenterActions({ address = TON_ADDRESS, actions = [], prices = {} }) {
  const mine = tonRaw(address);
  if (!mine) return [];
  const missionRaw = tonRaw(MISSION_MASTER), babyRaw = tonRaw(BABYDOGE_TON_MASTER);
  const lc = (x) => (x ? String(x).toLowerCase() : null);
  const seen = new Map(), out = [];
  for (const a of actions) {
    if (!a || a.success === false || !a.trace_id || !a.details) continue;
    const eventId = b64Hex(a.trace_id), ts = FINITE(a.start_utime);
    if (!eventId || !ts) continue;
    const idx = seen.get(eventId) || 0; seen.set(eventId, idx + 1);
    const d = a.details;
    let sym, qty, from, to, comment = null;
    if (a.type === "ton_transfer") {
      sym = "TON"; qty = /^\d+$/.test(String(d.value)) ? Number(BigInt(d.value)) / 10 ** TON_DECIMALS : null; from = lc(d.source); to = lc(d.destination); comment = d.encrypted ? null : d.comment || null;
    } else if (a.type === "jetton_transfer") {
      const ja = lc(d.asset);
      if (ja !== missionRaw && ja !== babyRaw) continue;
      sym = ja === babyRaw ? "BABYDOGE" : "MISSION"; qty = /^\d+$/.test(String(d.amount)) ? Number(BigInt(d.amount)) / 10 ** (sym === "BABYDOGE" ? BABYDOGE_TON_DECIMALS : MISSION_DECIMALS) : null; from = lc(d.sender); to = lc(d.receiver);
    } else continue;
    const row = tonRow({ mine, eventId, ts, idx, sym, qty, from, to, comment, prices });
    if (row) out.push(row);
  }
  return out;
}
// /jetton/transfers (owner_address = this wallet, one jetton master per call): the MISSION / BabyDoge-on-TON transfers when toncenter's /actions is rate limited.
export function rowsFromToncenterJettonTransfers({ address = TON_ADDRESS, transfers = [], prices = {} }) {
  const mine = tonRaw(address);
  if (!mine) return [];
  const missionRaw = tonRaw(MISSION_MASTER), babyRaw = tonRaw(BABYDOGE_TON_MASTER);
  const lc = (x) => (x ? String(x).toLowerCase() : null);
  const seen = new Map(), out = [];
  for (const t of transfers) {
    if (!t || t.transaction_aborted === true || !t.trace_id) continue;
    const ja = lc(t.jetton_master);
    if (ja !== missionRaw && ja !== babyRaw) continue;
    const eventId = b64Hex(t.trace_id), ts = FINITE(t.transaction_now);
    if (!eventId || !ts) continue;
    const idx = seen.get(eventId) || 0; seen.set(eventId, idx + 1);
    const sym = ja === babyRaw ? "BABYDOGE" : "MISSION";
    const qty = /^\d+$/.test(String(t.amount)) ? Number(BigInt(t.amount)) / 10 ** (sym === "BABYDOGE" ? BABYDOGE_TON_DECIMALS : MISSION_DECIMALS) : null;
    const row = tonRow({ mine, eventId, ts, idx, sym, qty, from: lc(t.source), to: lc(t.destination), comment: null, prices });
    if (row) out.push(row);
  }
  return out;
}
// /transactions: only plain incoming TON transfers (no body opcode, or the 0 text-comment opcode), so a jetton notification or a contract call is never listed as a TON receive.
// An aborted transaction on an uninitialized account (description.aborted, credit_ph.credit > 0) is KEPT: the credit lands, balance and history both include it.
export function rowsFromToncenterTxs({ address = TON_ADDRESS, txs = [], prices = {} }) {
  const mine = tonRaw(address);
  if (!mine) return [];
  const out = [];
  for (const t of txs) {
    const m = t && t.in_msg;
    if (!m || !m.source || String(m.destination || "").toLowerCase() !== mine || m.bounced) continue;
    const op = m.opcode;
    if (!(op == null || op === 0 || String(op).toLowerCase() === "0x00000000")) continue;
    if (!/^\d+$/.test(String(m.value))) continue;
    const eventId = b64Hex(t.trace_id || t.hash), ts = FINITE(t.now);
    if (!eventId || !ts) continue;
    const dec = m.message_content && m.message_content.decoded;
    const comment = dec && dec["@type"] === "text_comment" ? dec.comment : null;
    const row = tonRow({ mine, eventId, ts, idx: 0, sym: "TON", qty: Number(BigInt(m.value)) / 10 ** TON_DECIMALS, from: String(m.source).toLowerCase(), to: mine, comment, prices });
    if (row) out.push(row);
  }
  return out;
}
// History of the TON wallet. Sources, in order (each is tried once per round, so a limited host is never hammered while another one is free):
//   1. TonAPI /events (TON + jettons)   2. toncenter v3 /actions (TON + jettons)   3. toncenter v3 /transactions (plain TON) + /jetton/transfers (MISSION, BabyDoge) - all three must answer
//   4. (last round only) two "does this address have any activity at all" checks - an address with no history is a real, empty answer.
// When every source answers 429 / 5xx / times out, the round is repeated after a growing pause (1.5s, 3s, 5s) while the time budget lasts. Returns the rows; `rows.source` names
// the source that answered and `rows.trail` the steps that failed first. Nothing answering throws an error naming each step of round one (e.g. "http_429+actions_429+split_429");
// the caller then keeps its last good rows.
export async function fetchTonRows(address = TON_ADDRESS, prices = {}, fetchImpl = fetch, opts = {}) {
  if (!address) return [];
  const sleep = opts.sleep || ((ms) => sleepMs(ms)), budgetMs = opts.budgetMs != null ? opts.budgetMs : 24000, started = Date.now();
  const pauses = opts.pauses || [1500, 3000, 5000], rounds = pauses.length + 1;
  const one = { tries: 1, sleep };
  // Both hosts allow about 1 keyless request per second per source IP: space our own calls to the same host by 1.1s so one refresh never rate limits itself.
  const lastAt = {};
  const get = async (host, url, t = 10000) => { const w = (lastAt[host] || 0) + 1100 - Date.now(); if (w > 0) await sleep(w); lastAt[host] = Date.now(); return getJsonBackoff(url, fetchImpl, t, one); };
  const trail = [];   // every step that failed before the answer, e.g. "tonapi_429", "actions_429" (kept with the cached history so a refresh can be audited)
  const ok = (rows, source) => { Object.defineProperty(rows, "source", { value: source, enumerable: false }); Object.defineProperty(rows, "trail", { value: trail, enumerable: false }); return rows; };
  const steps = [
    ["tonapi", false, async () => { const d = await get("tonapi", `https://tonapi.io/v2/accounts/${address}/events?limit=100&subject_only=true`); return ok(rowsFromTonEvents({ address, events: (d && d.events) || [], prices }), "tonapi"); }],
    ["actions", false, async () => { const d = await get("toncenter", `${TONCENTER}/actions?account=${address}&limit=100`); if (!d || !Array.isArray(d.actions)) throw new Error("shape"); return ok(rowsFromToncenterActions({ address, actions: d.actions, prices }), "toncenter_actions"); }],
    ["split", false, async () => {
      const t = await get("toncenter", `${TONCENTER}/transactions?account=${address}&limit=50`);
      if (!t || !Array.isArray(t.transactions)) throw new Error("shape");
      const rows = rowsFromToncenterTxs({ address, txs: t.transactions, prices });
      for (const m of [MISSION_MASTER, BABYDOGE_TON_MASTER]) {
        const j = await get("toncenter", `${TONCENTER}/jetton/transfers?owner_address=${address}&jetton_master=${m}&limit=50&sort=desc`);
        if (!j || !Array.isArray(j.jetton_transfers)) throw new Error("shape");
        rows.push(...rowsFromToncenterJettonTransfers({ address, transfers: j.jetton_transfers, prices }));
      }
      return ok(rows, "toncenter_split");
    }],
    ["v2", true, async () => { const d = await get("toncenter", `https://toncenter.com/api/v2/getTransactions?address=${address}&limit=1`); if (!d || d.ok !== true || !Array.isArray(d.result)) throw new Error("shape"); if (d.result.length) throw new Error("has_activity"); return ok([], "toncenter_empty"); }],
    ["tonapi_bc", true, async () => { const d = await get("tonapi", `https://tonapi.io/v2/blockchain/accounts/${address}/transactions?limit=1`); if (!d || !Array.isArray(d.transactions)) throw new Error("shape"); if (d.transactions.length) throw new Error("has_activity"); return ok([], "tonapi_empty"); }],
  ];
  const why = []; let firstStatus;
  for (let round = 0; round < rounds; round++) {
    if (round > 0) { if (Date.now() - started + pauses[round - 1] > budgetMs) break; await sleep(pauses[round - 1]); }
    const last = round === rounds - 1 || Date.now() - started + (pauses[round] || 0) > budgetMs;
    for (const [name, emptyCheck, run] of steps) {
      if (emptyCheck && !last) continue;
      try { return await run(); }
      catch (e) {
        if (e && e.status === 404 && name === "tonapi") return ok([], "tonapi_404");   // an address TonAPI has never seen has no events yet
        if (firstStatus === undefined && e && e.status) firstStatus = e.status;
        const tag = String((e && (e.status || e.message)) || "err").slice(0, 12);
        trail.push(name + "_" + tag + (round ? "#" + (round + 1) : ""));
        if (!why.some((w) => w.startsWith(name === "tonapi" ? "http_" : name + "_"))) why.push((name === "tonapi" ? (/^\d+$/.test(tag) ? "http_" : "") : name + "_") + tag);
      }
    }
  }
  const err = new Error(why.join("+") || "ton_history_unavailable"); err.status = firstStatus; throw err;
}

/* ------------------------------ card view for the dashboard ------------------------------ */
const CACHE_KEY = "wallet:ton-last";
const CACHE_TTL_MS = 45 * 1000;
export async function readTonView(env, fetchImpl = fetch) {
  let cached = null;
  try { cached = JSON.parse((await env.OTP_KV.get(CACHE_KEY)) || "null"); } catch { cached = null; }
  if (cached && cached.address === TON_ADDRESS && Date.now() - Date.parse(cached.asOf || 0) < CACHE_TTL_MS) return cached;
  const errors = [];
  const [tonPx, mPx, bal, bPx] = await Promise.all([
    fetchTonPrice(fetchImpl),
    fetchMissionPrice(fetchImpl),
    TON_ADDRESS ? fetchTonBalances(TON_ADDRESS, fetchImpl).catch((e) => { errors.push(String((e && e.message) || e).slice(0, 40)); return null; }) : Promise.resolve(null),
    fetchBabyDogeTonPrice(fetchImpl),
  ]);
  // BabyDoge on TON: same last-good KV rule as $MISSION (its own key). A failed price read is reported in babydoge.priceError, not in errors (the TON card's own errors).
  if (bPx.price != null) { try { await env.OTP_KV.put(BABYDOGE_TON_PRICE_KEY, JSON.stringify({ price: bPx.price, asOf: bPx.asOf, kind: bPx.kind, poolReserveUsd: bPx.poolReserveUsd, savedAt: new Date().toISOString() }), { expirationTtl: 400 * 86400 }); } catch { /* best effort */ } }
  else {
    try {
      const k = JSON.parse((await env.OTP_KV.get(BABYDOGE_TON_PRICE_KEY)) || "null");
      if (k && k.price > 0) Object.assign(bPx, { price: k.price, asOf: k.asOf, source: "geckoterminal", kind: k.kind, poolReserveUsd: k.poolReserveUsd, cached: true });
    } catch { /* none */ }
  }
  const prev = cached && cached.address === TON_ADDRESS ? cached : null;
  // GeckoTerminal counts requests per source IP and the Worker's IPs are shared, so a read can come back 429. The last good last-trade price is kept in KV
  // (with its own trade time) and used when a read fails; the dashboard re-reads the pool from the browser when this is flagged cached.
  if (mPx.price != null) { try { await env.OTP_KV.put(MISSION_PRICE_KEY, JSON.stringify({ price: mPx.price, asOf: mPx.asOf, kind: mPx.kind, poolReserveUsd: mPx.poolReserveUsd, thin: mPx.thin, savedAt: new Date().toISOString() }), { expirationTtl: 400 * 86400 }); } catch { /* best effort */ } }
  else {
    try {
      const k = JSON.parse((await env.OTP_KV.get(MISSION_PRICE_KEY)) || "null");
      if (k && k.price > 0) Object.assign(mPx, { price: k.price, asOf: k.asOf, source: "geckoterminal", kind: k.kind, poolReserveUsd: k.poolReserveUsd, thin: k.thin, cached: true });
    } catch { /* none */ }
  }
  if (mPx.price == null && mPx.error) errors.push("mission_" + mPx.error);
  const tonQty = bal && bal.ton != null ? bal.ton : (prev && prev.ton ? prev.ton.qty : null);
  const misQty = bal && bal.mission != null ? bal.mission : (prev && prev.mission ? prev.mission.qty : null);
  const bdQty = bal && bal.babydoge != null ? bal.babydoge : (prev && prev.babydoge ? prev.babydoge.qty : null);
  const view = {
    configured: !!TON_ADDRESS, chain: "ton", address: TON_ADDRESS, heldAt: "Self-custody", noWalletMessage: TON_ADDRESS ? null : "No TON wallet yet",
    ton: { symbol: "TON", name: "Toncoin", qty: TON_ADDRESS ? tonQty : null, priceUsd: tonPx.price, priceSource: tonPx.source,
      valueUsd: TON_ADDRESS && tonQty != null && tonPx.price != null ? round(tonQty * tonPx.price, 2) : null },
    mission: { symbol: "MISSION", name: "MissionPawsible", master: MISSION_MASTER, decimals: MISSION_DECIMALS, qty: TON_ADDRESS ? misQty : null,
      priceUsd: mPx.price, priceSource: mPx.source, priceAsOf: mPx.asOf, priceStale: !!mPx.stale, priceKind: mPx.kind || null, priceCached: !!mPx.cached,
      poolReserveUsd: mPx.poolReserveUsd != null ? mPx.poolReserveUsd : null, thin: !!mPx.thin,
      // last-trade price x balance (a tiny pool: the dashboard labels it as the last trade, not a sale value)
      valueUsd: TON_ADDRESS && misQty != null && mPx.price != null ? round(misQty * mPx.price, 2) : null },
    // BabyDoge on TON (one network of the BABYDOGE coin): balance of this TON wallet x the last trade in the STON.fi BabyDoge/TON pool. View only, no send/swap.
    babydoge: { symbol: "BABYDOGE", name: "Baby Doge", master: BABYDOGE_TON_MASTER, decimals: BABYDOGE_TON_DECIMALS, pool: BABYDOGE_TON_POOL, qty: TON_ADDRESS ? bdQty : null,
      priceUsd: bPx.price, priceSource: bPx.source, priceAsOf: bPx.asOf, priceKind: bPx.kind || null, priceCached: !!bPx.cached, priceError: bPx.price == null ? (bPx.error || "price_unavailable") : null,
      poolReserveUsd: bPx.poolReserveUsd != null ? bPx.poolReserveUsd : null,
      valueUsd: TON_ADDRESS && bdQty != null && bPx.price != null ? round(bdQty * bPx.price, 2) : null },
    stale: !!(TON_ADDRESS && !bal && prev), errors: [...new Set(errors)], asOf: new Date().toISOString(), sendEnabled: false,
  };
  if (tonPx.price != null || mPx.price != null || bPx.price != null) { try { await env.OTP_KV.put(CACHE_KEY, JSON.stringify(view), { expirationTtl: 30 * 86400 }); } catch { /* best effort */ } }
  return view;
}

export function createTonRoutes({ json }) {
  async function handle(request, url, env, cors, auth) {
    const a = await auth.user(request);
    if (a.response) return a.response;
    const corsNs = { ...cors, "Cache-Control": "private, no-store, no-cache" };
    if (request.method !== "GET") return json({ error: "not_found" }, 404, cors);   // read-only: no POST of any kind
    // buyReady: presence of the TON_WALLET_MNEMONIC secret only (the value is never read here); the $MISSION Buy sheet stays disabled without it.
    return json({ ...(await readTonView(env)), buyReady: "TON_WALLET_MNEMONIC" in env }, 200, corsNs);
  }
  return { handle };
}
