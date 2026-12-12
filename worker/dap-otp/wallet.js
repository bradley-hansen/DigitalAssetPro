// Hot wallet (separate from Robinhood) for DigitalAssetPro: BNB<->BABYDOGE on BSC (PancakeSwap V2) and
// ETH<->SHIB / ETH<->PEPE on Ethereum (Uniswap V2), and ETH<->cbBTC (Coinbase Wrapped BTC) on Base (Uniswap V3, see baseswap.js).
// One EVM address/key covers all three chains.
//
// The private key is the Worker secret HOT_WALLET_PK, added by Bradley in the Cloudflare dashboard.
// Nothing here ever returns, logs, or stores the key. The public 0x address is a non-secret KV config value
// set by the bot (POST /bot/wallet/config). Every swap waits for Bradley's yes in the Grok Bot chat; only the
// bot route POST /bot/wallet/execute signs and broadcasts, and only to allowlisted contracts:
//   router.swapExactETHForTokensSupportingFeeOnTransferTokens / swapExactTokensForETHSupportingFeeOnTransferTokens
//   (path [wrapped native, token] or [token, wrapped native], recipient = the wallet itself)
//   token.approve(router, amount)
// No transfers to any other address are ever built.
//
// Owner (Firebase + 2FA, same gate as /orders):
//   GET  /wallet                    setup state, balances per network, USD prices, caps
//   GET  /wallet/watchlist          starred Wallet Watchlist symbols (OTP_KV)
//   POST /wallet/watchlist          {symbol, starred} or {symbols:[...]} — owner session, no extra 2FA
//   GET  /wallet/orders             recent wallet orders
//   POST /wallet/orders             {symbol: BABYDOGE|SHIB|PEPE, side: buy|sell, amountType: dollars|coins, amount, kind?: "swap"}
//                                   Send REQUEST: {symbol: BNB|ETH|BABYDOGE|SHIB|PEPE, side: "send", chain: bsc|eth|base, to: 0x…, amountType: "coins", amount}.
//                                   EVM sends stay request-only: execute() answers 501 send_execution_not_enabled; assertAllowed has no transfer shape.
//                                   Solana sends {symbol: SOL|USDAILY, side: "send", chain: "solana", to: base58, amount} ARE executable, with every
//                                   guard re-checked at execution (see solsend.js; key = SOLANA_WALLET_PK or SOL_WALLET_PK secret).
//   GET  /wallet/sol-key-check      (also /bot/…) {secretName, present, parsed, derivedAddress, matchesConfig, canSign}; never the key
//   POST /wallet/sol-quote          {symbol, to, amount} review numbers for a Solana send (fee, token-account rent, USD). Creates nothing.
//                                   THORChain BTC buy REQUEST: {kind:"thorchain", symbol:"BTC", side:"buy", chain: bsc|eth, amountType:"dollars", amount}.
//                                   The BTC destination is set by the Worker (saved self-custody bc1, pinned in thorswap.js); a client "to" is ignored.
//   POST /wallet/ton-quote          {amount: USD} $MISSION buy review on STON.fi (read-only simulation, price impact, TON gas/reserve, keyReady). Creates nothing.
//   POST /wallet/orders {kind:"stonfi", symbol:"MISSION", side:"buy", amountType:"dollars", amount}  $MISSION buy request (TON -> MISSION, tonswap.js)
//   POST /wallet/thor-quote         {chain: bsc|eth, amount: USD} live THORNode review quote (BTC out, fees, minimum, halts). Creates nothing.
//   POST /wallet/orders/:id/check   settle a submitted Solana send (re-broadcasts the same signed tx; never re-signs), or a THORChain buy's status
//   POST /wallet/orders/:id/cancel  only while awaiting_approval
//   GET/POST /wallet/taxes/settings  {costBasisMethod: fifo|hifo|lifo, paperless}  persisted in OTP_KV
//   GET/POST /wallet/taxes/imports   CoinTracker rows the owner uploaded for review
//   POST /wallet/taxes/email         {year, period, csv} emails the summary to the signed-in owner's email; never a client-supplied address. No schedule.
// Bot (Bearer DAP_SYNC_TOKEN):
//   GET  /bot/wallet                same as GET /wallet
//   POST /bot/wallet/config         {address?, solAddress?, maxTradeUsd?, maxDailyUsd?, slippagePct?, gasReserveBnb?, gasReserveEth?, costBasisUsd?}
//                                   solAddress is a Solana base58 pubkey (read-only balances). Never an 0x EVM address.
//                                   Never put a Solana secret here; the signing key is only the Cloudflare secret SOLANA_WALLET_PK (or SOL_WALLET_PK).
//   GET  /bot/wallet/orders?status=
//   POST /bot/wallet/orders         same body as the dashboard (source "bot", no webhook)
//   GET  /bot/wallet/precheck?orderId=   fresh quote + cap/balance/gas checks, sends nothing
//   POST /bot/wallet/execute        {orderId, confirm:"approved_in_chat"}  idempotent; continues a pending approve
//                                   THORChain buys: fresh quote (max 2% worse than approved), halt + router + active-vault checks, then ONE
//                                   router.depositWithExpiry tx (assertThorDeposit). BTC itself is never signed here; BTC sends stay disabled.
//   POST /bot/wallet/orders/:id/status  {status: declined|canceled, message?}
//   POST /bot/wallet/orders/:id/check   re-reads receipts for submitted txs
import { Transaction, Interface, getAddress, computeAddress, SigningKey, secp256k1 } from "./ethers-lite.js";
import { postSignedWebhook } from "./orders.js";
import { approvalStatus, markApprovalUsed } from "./approval-core.js";
import { validateTonBuyOrder, planTonBuy, executeTonBuy, settleTonBuy, tonBuyState, snap as tonSnap, compareTonQuote, scheduleTonRetry, runTonRetry, checkBroadcast as checkTonBroadcast } from "./tonswap.js";
import { createBtcRoutes } from "./btc.js";
import { BASE_V3, quoteBest, buildV3Swap, buildV3Approve, assertV3Allowed } from "./baseswap.js";
import { createXrpRoutes } from "./xrp.js";
import { createXrpUsdcRoutes } from "./xrpl-usdc.js";
import { createDogeRoutes } from "./doge.js";
import { createTonRoutes } from "./ton.js";
import { createTaxRoutes } from "./tax-settings.js";
import { planThor, compareToApproved, assertThorDeposit, thorTxStatus, thorLinks, thorRouterData, btcDestination, THOR_CHAINS, MEMPOOL_TX } from "./thorswap.js";
import { validateXrpSendOrder, planXrpSend, executeXrpSend, checkXrpSend, xrpSendSetup, xrpSendQuote, findXrpAllowed, isXrpSend } from "./xrpsend.js";
import { classifyXrpAddress, XRP_HOT_ADDRESS } from "./xrp.js";
import { validateSolSendOrder, planSolSend, executeSolSend, checkSolSend, solSendSetup, solSendQuote, parseSolRecipient, findSolAllowed, solKeyCheck } from "./solsend.js";

// Small precompute window: keeps the first signature in a fresh isolate to a few ms of CPU.
try { secp256k1.ProjectivePoint.BASE._setWindowSize(2); } catch { /* keep default */ }

export const CHAINS = {
  bsc: { id: 56, label: "BSC", native: "BNB", rpcs: ["https://bsc-dataseed.bnbchain.org", "https://bsc-rpc.publicnode.com", "https://bsc-dataseed1.defibit.io", "https://1rpc.io/bnb"],
    // PancakeSwap V2 Router (https://developer.pancakeswap.finance/contracts/v2/addresses); WETH() = WBNB
    router: "0x10ED43C718714eb63d5aA57B78B54704E256024E", wrapped: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c",
    txType: 0, explorer: "https://bscscan.com/tx/", gasUnits: { buy: 220000, approve: 60000, sell: 230000 } },
  eth: { id: 1, label: "ETH", native: "ETH", rpcs: ["https://ethereum-rpc.publicnode.com", "https://1rpc.io/eth", "https://eth.drpc.org", "https://eth.llamarpc.com", "https://cloudflare-eth.com"],
    // Uniswap V2 Router02 (https://docs.uniswap.org/contracts/v2/reference/smart-contracts/v2-deployments); WETH() = WETH9
    router: "0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D", wrapped: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
    txType: 2, explorer: "https://etherscan.io/tx/", gasUnits: { buy: 170000, approve: 55000, sell: 190000 } },
  // Base: Uniswap V3 (SwapRouter02 + QuoterV2; addresses in baseswap.js). ETH <-> cbBTC only; EVM sends on Base stay request-only.
  base: { id: 8453, label: "BASE", native: "ETH", rpcs: ["https://base-rpc.publicnode.com", "https://base.drpc.org", "https://mainnet.base.org", "https://1rpc.io/base"],
    v3: true, router: BASE_V3.router, quoter: BASE_V3.quoter, wrapped: BASE_V3.wrapped, txType: 2, minPrioWei: 1000000n, explorer: "https://basescan.org/tx/",
    gasUnits: { buy: 150000, approve: 60000, sell: 150000 } },
};

// Contract addresses: official BabyDoge directory (babydoge.com/transparency) and CoinGecko detail_platforms.
export const TOKENS = {
  // solDecimals: the SPL mint's own decimals when they differ from the EVM/TON ones (BabyDoge on Solana has 1, not 9).
  BABYDOGE: { name: "Baby Doge", title: "Baby Doge Wallet", decimals: 9, solDecimals: 1, trade: "bsc", gecko: "baby-doge-coin",
    addrs: { bsc: "0xc748673057861a797275CD8A068AbB95A902e8de", eth: "0xAC57De9C1A09FeC648E93EB98875B212DB0d460B", base: "0x58ecEF26335Af7b04A998105a6603B0Dc475aF33" },
    solana: "7dUKUopcNWW6CcU4eRxCHh1uiMh32zDrmGf6ufqhxann",
    ton: "EQCWDj49HFInSwSk49eAo476E1YBywLoFuSZ6OO3x7jmP2jn",
    networks: [["bsc", "BSC (BEP-20)"], ["eth", "ETH (ERC-20)"], ["base", "BASE"], ["solana", "SOLANA (SPL)"], ["ton", "TON"]] },
  SHIB: { name: "Shiba Inu", title: "Shiba Inu Wallet", decimals: 18, trade: "eth", gecko: "shiba-inu",
    addrs: { eth: "0x95aD61b0a150d79219dCF64E1E6Cc01f0B64C4cE" }, networks: [["eth", "ETH (ERC-20)"]] },
  // PEPE on BSC: contract from CoinGecko detail_platforms (binance-smart-chain, 18 decimals). Balance is read-only there; trading stays on Ethereum (trade: "eth").
  PEPE: { name: "Pepe", title: "Pepe Wallet", decimals: 18, trade: "eth", gecko: "pepe",
    addrs: { eth: "0x6982508145454Ce325dDbE47a25d4ec3d2311933", bsc: "0x25d887Ce7a35172C62FeBFD67a1856F20FaEbB00" }, networks: [["eth", "ETH (ERC-20)"], ["bsc", "BSC (BEP-20)"]], noSendOn: ["bsc"] },
  // Coinbase Wrapped BTC on Base: an ERC-20 backed 1:1 by BTC held at Coinbase. NOT native Bitcoin. Priced from BTC spot.
  CBBTC: { name: "Coinbase Wrapped BTC", title: "Coinbase Wrapped BTC on Base", display: "cbBTC", decimals: 8, trade: "base", gecko: "coinbase-wrapped-btc", priceAs: "BTC", noSend: true,
    addrs: { base: BASE_V3.cbbtc }, networks: [["base", "BASE"]] },
  // USDC on Ethereum (Circle, 6 decimals; contract verified on-chain: symbol USDC, decimals 6). View/receive only: no trade route (trade null), no send (noSendOn).
  // Priced from the Chainlink USDC/USD feed on Ethereum, CoinGecko as the fallback.
  USDC: { name: "USD Coin", title: "USD Coin Wallet", decimals: 6, trade: null, gecko: "usd-coin", priceFeed: { chain: "eth", address: "0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6" },
    addrs: { eth: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" }, networks: [["eth", "ETH (ERC-20)"]], noSendOn: ["eth"] },
  USDAILY: { name: "$USDAILY", title: "$USDAILY", decimals: 6, trade: "solana", gecko: null,
    solana: "CvbjdTr2JncrzyQG9i6wcFmwWRQZmjkZX6Tap6Mpmoon",
    gtPool: "en1WUCiM7UMmvuqEKdBybUGyNHAt4u8DkSuJ3RYK3zC",
    addrs: {}, networks: [["solana", "SOLANA (SPL)"]] },
};
const NATIVE_GECKO = { BNB: "binancecoin", ETH: "ethereum", SOL: "solana", BTC: "bitcoin" };
// Decimals of a token's SPL mint on Solana (falls back to its usual decimals when the mint matches them).
export const solDecimals = (t) => (t && Number.isFinite(Number(t.solDecimals)) ? Number(t.solDecimals) : Number((t && t.decimals) || 0));
export const TOKEN_EXPLORERS = { bsc: ["BscScan", "https://bscscan.com/token/"], eth: ["Etherscan", "https://etherscan.io/token/"], base: ["BaseScan", "https://basescan.org/token/"], solana: ["Solscan", "https://solscan.io/token/"], ton: ["Tonviewer", "https://tonviewer.com/"] };

export const DEFAULT_CONFIG = { address: null, solAddress: null, maxTradeUsd: 25, maxDailyUsd: 50, slippagePct: 3, gasReserveBnb: 0.002, gasReserveEth: 0.002, gasReserveBase: 0.0005, costBasisUsd: {} };
const HARD = { maxTradeUsd: 100, maxDailyUsd: 250, slippagePct: 15 };   // config ceilings
const CFG_KEY = "wallet:config", LIST_KEY = "wallet:orders", POS_KEY = "wallet:positions", WATCH_KEY = "wallet:watchlist";
const WATCH_SYMS = ["BNB", "BABYDOGE", "ETH", "SHIB", "PEPE", "SOL", "BTC", "CBBTC", "DOGE", "XRP", "TON", "MISSION", "USDAILY", "USDC"];
const ACTIVE = ["executing", "approving", "submitted", "swapping"];          // "swapping": THORChain deposit confirmed, BTC not out yet
const SPENT = ["executing", "approving", "submitted", "swapping", "confirmed", "refunded", "checking", "unconfirmed"];   // "checking": a signed $MISSION buy whose broadcast is being confirmed on chain (counted, to be safe)

export const routerIface = new Interface([
  "function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable",
  "function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)",
  "function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)",
]);
export const erc20Iface = new Interface([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);
const wethIface = new Interface(["event Withdrawal(address indexed src, uint256 wad)"]);
const TRANSFER_TOPIC = erc20Iface.getEvent("Transfer").topicHash;
const WITHDRAWAL_TOPIC = wethIface.getEvent("Withdrawal").topicHash;

const lc = (a) => String(a || "").toLowerCase();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const toUnits = (big, dec) => Number(big) / 10 ** dec;          // display only
function fromAmount(x, dec) {                                       // number -> bigint base units (floor)
  const s = Number(x).toFixed(Math.min(dec, 18));
  const [i, f = ""] = s.split(".");
  return BigInt(i) * 10n ** BigInt(dec) + BigInt((f + "0".repeat(dec)).slice(0, dec) || "0");
}
function etDate(d = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
function newId() {
  const a = new Uint8Array(6); crypto.getRandomValues(a);
  return "wo_" + Date.now().toString(36) + [...a].map((x) => x.toString(16).padStart(2, "0")).join("");
}
const round = (n, dp) => { const f = 10 ** dp; return Math.round(n * f) / f; };
// Native gas the wallet always keeps on each chain (BNB on BSC, ETH on Ethereum, a smaller ETH reserve on cheap Base).
const gasReserveOf = (cfg, chain) => (chain === "bsc" ? cfg.gasReserveBnb : chain === "base" ? cfg.gasReserveBase : cfg.gasReserveEth);

/* ------------------------------ key handling ------------------------------ */
// Returns the signer address for env.HOT_WALLET_PK, or null. Never exposes the key.
export function keyAddress(env) {
  const raw = String(env.HOT_WALLET_PK || "").trim();
  if (!raw) return null;
  const hex = raw.startsWith("0x") ? raw : "0x" + raw;
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) return "invalid";
  try { return computeAddress(new SigningKey(hex).publicKey); } catch { return "invalid"; }
}
function signingKey(env) {
  const raw = String(env.HOT_WALLET_PK || "").trim();
  return new SigningKey(raw.startsWith("0x") ? raw : "0x" + raw);
}

/* ------------------------------ JSON-RPC ------------------------------ */
// Public RPCs flake (non-JSON 525s from llama, hung nodes, Internal error). Reads race a few
// endpoints with a timeout and retry; writes stay sequential so we never broadcast twice.
const RPC_TIMEOUT_MS = 3500;
let rpcSeq = 1;
const rpcRotate = Object.create(null);
export let rpcFetch = (...args) => fetch(...args);
export function setRpcFetch(fn) { rpcFetch = fn || ((...args) => fetch(...args)); }

function isFatalRpc(method, msg) {
  return method === "eth_sendRawTransaction"
    || ((method === "eth_estimateGas" || method === "eth_call") && /revert|execution reverted|insufficient funds|nonce too (low|high)|replacement transaction/i.test(msg));
}

async function fetchRpc(url, method, params, timeoutMs = RPC_TIMEOUT_MS) {
  const id = rpcSeq++;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await rpcFetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }), signal: ctrl.signal });
    const text = await r.text();
    if (!r.ok) { const e = new Error("rpc_http_" + r.status); e.transient = true; throw e; }
    let d;
    try { d = JSON.parse(text); } catch { const e = new Error("rpc_non_json"); e.transient = true; throw e; }
    if (d && d.error) {
      const msg = String(d.error.message || "");
      const e = new Error("rpc_error: " + msg.slice(0, 160)); e.rpc = true;
      if (isFatalRpc(method, msg)) { e.fatal = true; throw e; }
      e.transient = true; throw e;
    }
    return d.result;
  } catch (e) {
    if (e && (e.name === "AbortError" || /abort/i.test(String(e && e.message || e)))) {
      const t = new Error("rpc_timeout"); t.transient = true; throw t;
    }
    throw e;
  } finally { clearTimeout(timer); }
}

function rotatedUrls(chainKey) {
  const urls = (CHAINS[chainKey] && CHAINS[chainKey].rpcs) || [];
  if (!urls.length) return [];
  const i = rpcRotate[chainKey] = ((rpcRotate[chainKey] || 0) + 1) % urls.length;
  return urls.slice(i).concat(urls.slice(0, i));
}

async function firstOk(urls, method, params) {
  if (!urls.length) return { ok: false, err: new Error("rpc_failed") };
  const results = await Promise.all(urls.map(async (url) => {
    try { return { ok: true, value: await fetchRpc(url, method, params) }; }
    catch (e) { return { ok: false, err: e }; }
  }));
  const hit = results.find((r) => r.ok);
  if (hit) return hit;
  const fatal = results.map((r) => r.err).find((e) => e && e.fatal);
  return { ok: false, err: fatal || results[results.length - 1].err };
}

export async function rpc(chainKey, method, params) {
  const urls = rotatedUrls(chainKey);
  if (!urls.length) throw new Error("unknown_chain");
  // Never race a broadcast: one URL at a time, stop on the first accepted hash.
  if (method === "eth_sendRawTransaction") {
    let lastErr;
    for (const url of urls) {
      try { return await fetchRpc(url, method, params); }
      catch (e) { if (e && e.fatal) throw e; lastErr = e; }
    }
    throw lastErr || new Error("rpc_failed");
  }
  // Workers allow 50 subrequests per invocation, so read in small waves: one provider first, then two, then the rest.
  let last;
  for (const wave of [urls.slice(0, 1), urls.slice(1, 3), urls.slice(3)]) {
    if (!wave.length) continue;
    const attempt = await firstOk(wave, method, params);
    if (attempt.ok) return attempt.value;
    if (attempt.err && attempt.err.fatal) throw attempt.err;
    last = attempt.err || last;
    await sleep(120);
  }
  throw last || new Error("rpc_failed");
}
const call = (chainKey, to, data) => rpc(chainKey, "eth_call", [{ to, data }, "latest"]);
async function erc20Balance(chainKey, token, owner) {
  const out = await call(chainKey, token, erc20Iface.encodeFunctionData("balanceOf", [owner]));
  return BigInt(out && out !== "0x" ? out : 0);
}
async function nativeBalance(chainKey, owner) { return BigInt(await rpc(chainKey, "eth_getBalance", [owner, "latest"])); }

// Verified from the Worker (GET /bot/wallet/sol-diag): api.mainnet-beta.solana.com answers Workers with
// 403 "IP or provider is blocked", PublicNode 429s bursts and 403s indexed methods. Pocket Network's public
// gateway serves every method we need (getAccountInfo, getSignaturesForAddress, getTransaction,
// getTokenAccountsByOwner). Tatum's anonymous node serves account reads and getTransaction only.
const SOL_RPCS = [
  "https://solana.api.pocket.network",
  "https://solana-rpc.publicnode.com",
  "https://api.tatum.io/v3/blockchain/node/solana-mainnet",
  "https://api.mainnet-beta.solana.com",
];

// Solana pubkeys are base58 (no 0, O, I, l). Never accept an EVM 0x address here.
export function normalizeSolAddress(s) {
  const a = String(s || "").trim();
  if (!a || /^0x/i.test(a)) return null;
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)) return null;
  return a;
}

// PublicNode rejects "indexed" methods; the official RPC may 429 from Worker IPs.
// Go one URL at a time, starting with the one most likely to answer, so we don't
// burn the Worker's subrequest budget waiting on a hanging peer.
// Tatum's anonymous node refuses the indexed methods; skip it for those. One URL at a time so a burst
// doesn't trip a public rate limit; the first to answer wins.
const SOL_NO_TATUM = /^(getTokenAccountsByOwner|getSignaturesForAddress|getProgramAccounts)$/;
export async function solRpc(method, params) {
  const urls = SOL_RPCS.filter((u) => !(SOL_NO_TATUM.test(method) && /tatum\.io/.test(u)));
  let lastErr;
  // Two passes: public gateways rate-limit and time out at random, so retry the list once after a short pause.
  for (let pass = 0; pass < 2; pass++) {
    for (const url of urls) {
      try { return await fetchRpc(url, method, params, 6000); }
      catch (e) { lastErr = e; }
    }
    if (pass === 0) await sleep(350);
  }
  throw lastErr || new Error("rpc_failed");
}

async function solNativeBalance(owner) {
  const r = await solRpc("getBalance", [owner, { commitment: "confirmed" }]);
  const lamports = typeof r === "number" ? r : (r && r.value);
  if (lamports == null || !Number.isFinite(Number(lamports))) throw new Error("sol_balance");
  return Number(lamports) / 1e9;
}


// Base58 + PDA for Associated Token Accounts. Used when an RPC rejects getTokenAccountsByOwner
// ("indexed requests require a personal token") so a wallet with no token account still reads as 0.
const B58_ALPH = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export const SPL_TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const SPL_TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export function b58decode(s) {
  const out = [];
  for (const c of String(s)) {
    let v = B58_ALPH.indexOf(c);
    if (v < 0) throw new Error("b58");
    for (let i = 0; i < out.length; i++) { const x = out[i] * 58 + v; out[i] = x & 0xff; v = x >> 8; }
    while (v > 0) { out.push(v & 0xff); v >>= 8; }
  }
  let z = 0; for (const c of String(s)) { if (c === "1") z++; else break; }
  return new Uint8Array([...new Array(z).fill(0), ...out.reverse()]);
}
export function b58encode(bytes) {
  const out = [];
  for (const b of bytes) {
    let v = b;
    for (let i = 0; i < out.length; i++) { const x = out[i] * 256 + v; out[i] = x % 58; v = (x / 58) | 0; }
    while (v > 0) { out.push(v % 58); v = (v / 58) | 0; }
  }
  let z = 0; for (const b of bytes) { if (b === 0) z++; else break; }
  return "1".repeat(z) + out.reverse().map((i) => B58_ALPH[i]).join("");
}
const ED25519_P = (1n << 255n) - 19n;
const ED25519_D = 0x52036cee2b6ffe738cc740797779e89800700a4d4141d8ab75eb4dca135978a3n;
function modPow(a, e, m) { let r = 1n, b = ((a % m) + m) % m, x = e; while (x > 0n) { if (x & 1n) r = (r * b) % m; b = (b * b) % m; x >>= 1n; } return r; }
function ed25519IsOnCurve(bytes) {
  let y = 0n; for (let i = 0; i < 32; i++) y |= BigInt(bytes[i]) << (8n * BigInt(i));
  const sign = (y >> 255n) & 1n;
  y &= (1n << 255n) - 1n;
  if (y >= ED25519_P) return false;
  const y2 = (y * y) % ED25519_P;
  const u = (y2 - 1n + ED25519_P) % ED25519_P;
  const v = (ED25519_D * y2 + 1n) % ED25519_P;
  const invV = modPow(v, ED25519_P - 2n, ED25519_P);
  const x2 = (u * invV) % ED25519_P;
  let x = modPow(x2, (ED25519_P + 3n) / 8n, ED25519_P);
  if ((x * x) % ED25519_P !== x2) x = (x * modPow(2n, (ED25519_P - 1n) / 4n, ED25519_P)) % ED25519_P;
  if ((x * x) % ED25519_P !== x2) return false;
  if (x === 0n && sign === 1n) return false;
  return true;
}
async function sha256Parts(parts) {
  let n = 0; for (const p of parts) n += p.length;
  const buf = new Uint8Array(n); let o = 0; for (const p of parts) { buf.set(p, o); o += p.length; }
  return new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
}
export async function associatedTokenAddress(owner, mint, tokenProgram) {
  const seeds = [b58decode(owner), b58decode(tokenProgram), b58decode(mint)];
  const program = b58decode(ATA_PROGRAM);
  const pdaMarker = new TextEncoder().encode("ProgramDerivedAddress");
  for (let bump = 255; bump >= 0; bump--) {
    const h = await sha256Parts([...seeds, Uint8Array.of(bump), program, pdaMarker]);
    if (!ed25519IsOnCurve(h)) return b58encode(h);
  }
  throw new Error("ata_pda");
}
function sumSplAccounts(list, decimals) {
  let raw = 0n, dec = decimals;
  for (const acc of list) {
    const ta = acc && acc.account && acc.account.data && acc.account.data.parsed && acc.account.data.parsed.info && acc.account.data.parsed.info.tokenAmount;
    if (!ta) continue;
    if (Number.isFinite(Number(ta.decimals))) dec = Number(ta.decimals);
    raw += BigInt(String(ta.amount || "0"));
  }
  return toUnits(raw, dec);
}
function splAmountFromAccount(val) {
  if (!val) return { raw: 0n, dec: null };
  const ta = val.data && val.data.parsed && val.data.parsed.info && val.data.parsed.info.tokenAmount;
  if (ta) return { raw: BigInt(String(ta.amount || "0")), dec: Number.isFinite(Number(ta.decimals)) ? Number(ta.decimals) : null };
  // Some RPCs ignore jsonParsed and return [base64, encoding]. SPL / Token-2022 amount is u64 LE at offset 64.
  try {
    const bytes = b64Bytes(val.data);
    if (bytes.length >= 72) return { raw: u64le(bytes, 64), dec: null };
  } catch { /* not base64 */ }
  return { raw: 0n, dec: null };
}
async function solAtaAmount(owner, mint, tokenProgram) {
  const ata = await associatedTokenAddress(owner, mint, tokenProgram);
  const r = await solRpc("getAccountInfo", [ata, { encoding: "base64", commitment: "confirmed" }]);
  return splAmountFromAccount(r && r.value);
}

// One getMultipleAccounts call for the owner (SOL) plus every token's ATAs: 1 subrequest instead of 1 + 2 per token.
export async function solBalancesMulti(owner, tokens) {
  const keys = [owner];
  const slots = [];
  for (const t of tokens) {
    const idx = [];
    for (const prog of [SPL_TOKEN, SPL_TOKEN_2022]) { idx.push(keys.length); keys.push(await associatedTokenAddress(owner, t.mint, prog)); }
    slots.push(idx);
  }
  const r = await solRpc("getMultipleAccounts", [keys, { encoding: "base64", commitment: "confirmed" }]);
  const vals = r && r.value;
  if (!Array.isArray(vals) || vals.length !== keys.length) throw new Error("sol_multi");
  const own = vals[0];
  const sol = own && Number.isFinite(Number(own.lamports)) ? Number(own.lamports) / 1e9 : 0;
  const qty = tokens.map((t, i) => toUnits(slots[i].reduce((acc, k) => acc + splAmountFromAccount(vals[k]).raw, 0n), t.decimals));
  return { sol, qty };
}

async function solTokenBalance(owner, mint, decimals) {
  // getAccountInfo on the ATAs first (a missing account is qty 0). Sequential, so one burst doesn't trip a
  // public rate limit. getTokenAccountsByOwner is only the fallback (a non-ATA token account).
  const good = [];
  for (const prog of [SPL_TOKEN, SPL_TOKEN_2022]) {
    try { good.push(await solAtaAmount(owner, mint, prog)); } catch { /* try the next program */ }
  }
  if (good.length) {
    const dec = good.find((x) => x.dec != null)?.dec ?? decimals;
    return toUnits(good.reduce((s, x) => s + x.raw, 0n), dec);
  }
  const r = await solRpc("getTokenAccountsByOwner", [owner, { mint }, { encoding: "jsonParsed", commitment: "confirmed" }]);
  return sumSplAccounts((r && r.value) || [], decimals);
}


const METEORA_DBC = "dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const WSOL_MINT = "So11111111111111111111111111111111111111112";
const DBC_DISC = Uint8Array.of(213, 224, 5, 209, 98, 69, 119, 92);
function u64le(bytes, off) {
  let n = 0n;
  for (let i = 0; i < 8; i++) n |= BigInt(bytes[off + i]) << (8n * BigInt(i));
  return n;
}
function b64Bytes(data) {
  const b64 = Array.isArray(data) ? data[0] : data;
  const bin = atob(String(b64 || ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
// Meteora Dynamic Bonding Curve VirtualPool (bytemuck / C layout):
//   disc 8 + VolatilityTracker 64 + config 32 + creator 32 + base_mint 32 +
//   base_vault 32 + quote_vault 32 + base_reserve u64 + quote_reserve u64 +
//   protocol_base/quote u64 + partner_base/quote u64 + sqrt_price u128 at offset 280.
// Price of one base token in quote tokens: (sqrtPrice / 2^64)^2 * 10^(baseDec - quoteDec).
export function priceFromDbcPoolBytes(raw, baseMint, baseDecimals, quoteDecimals) {
  if (!raw || raw.length < 296) throw new Error("dbc_short");
  for (let i = 0; i < 8; i++) if (raw[i] !== DBC_DISC[i]) throw new Error("dbc_disc");
  if (baseMint && b58encode(raw.subarray(136, 168)) !== baseMint) throw new Error("dbc_mint");
  const sqrt = u64le(raw, 280) + (u64le(raw, 288) << 64n);
  if (!(sqrt > 0n)) throw new Error("dbc_px");
  const exp = 18n + BigInt(Number(baseDecimals) - Number(quoteDecimals));
  const scaled = (sqrt * sqrt * (10n ** exp)) / (1n << 128n);
  const px = Number(scaled) / 1e18;
  if (!(px > 0) || !Number.isFinite(px)) throw new Error("dbc_px");
  return px;
}
export async function meteoraDbcUsd(pool, baseMint, baseDecimals) {
  const r = await solRpc("getAccountInfo", [pool, { encoding: "base64", commitment: "confirmed" }]);
  const val = r && r.value;
  if (!val || val.owner !== METEORA_DBC) throw new Error("not_dbc");
  const quoteVault = b58encode(b64Bytes(val.data).subarray(200, 232));
  const q = await solRpc("getAccountInfo", [quoteVault, { encoding: "jsonParsed", commitment: "confirmed" }]);
  const info = q && q.value && q.value.data && q.value.data.parsed && q.value.data.parsed.info;
  const qMint = info && info.mint;
  const qDec = Number(info && info.tokenAmount && info.tokenAmount.decimals);
  const quoteDecimals = Number.isFinite(qDec) ? qDec : 6;
  const px = priceFromDbcPoolBytes(b64Bytes(val.data), baseMint, baseDecimals, quoteDecimals);
  if (qMint === USDC_MINT || qMint === USDT_MINT) return px;
  if (qMint === WSOL_MINT) {
    const sol = await nativeUsd("SOL");
    if (!(sol > 0)) throw new Error("dbc_sol");
    return px * sol;
  }
  throw new Error("dbc_quote");
}

export async function solTokenUsd(sym) {
  const t = TOKENS[sym];
  const mint = t && t.solana;
  if (!mint) throw new Error("price_unavailable");
  return memoize("px:" + sym, 30000, async () => {
    if (t.gtPool) {
      try {
        const r = await fetch("https://api.geckoterminal.com/api/v2/networks/solana/pools/" + t.gtPool, { headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0 (compatible; DigitalAssetPro/1.0; +https://digitalassetpro.io)" } });
        const d = r.ok ? Number((((await r.json()).data || {}).attributes || {}).base_token_price_usd) : NaN;
        if (d > 0) return d;
      } catch { /* next */ }
    }
    try {
      const r = await fetch("https://api.dexscreener.com/latest/dex/tokens/" + mint, { headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0 (compatible; DigitalAssetPro/1.0; +https://digitalassetpro.io)" } });
      if (r.ok) {
        const pairs = (((await r.json()).pairs) || []).filter((x) => Number(x.priceUsd) > 0)
          .sort((a, b) => Number((b.liquidity && b.liquidity.usd) || 0) - Number((a.liquidity && a.liquidity.usd) || 0));
        const d = Number(pairs[0] && pairs[0].priceUsd);
        if (d > 0) return d;
      }
    } catch { /* next */ }
    try {
      const r = await fetch("https://api.geckoterminal.com/api/v2/networks/solana/tokens/" + mint, { headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0 (compatible; DigitalAssetPro/1.0; +https://digitalassetpro.io)" } });
      const d = r.ok ? Number((((await r.json()).data || {}).attributes || {}).price_usd) : NaN;
      if (d > 0) return d;
    } catch { /* next */ }
    try {
      const r = await fetch("https://lite-api.jup.ag/price/v2?ids=" + encodeURIComponent(mint), { headers: { Accept: "application/json" } });
      const d = r.ok ? await r.json() : null;
      const p = Number(d && d.data && d.data[mint] && (d.data[mint].price || d.data[mint].usdPrice));
      if (p > 0) return p;
    } catch { /* next */ }
    if (t.gtPool) {
      try {
        const p = await meteoraDbcUsd(t.gtPool, mint, solDecimals(t));
        if (p > 0) return p;
      } catch { /* next */ }
    }
    throw new Error("price_unavailable");
  });
}

async function amountsOut(chainKey, amountIn, path) {
  const out = await call(chainKey, CHAINS[chainKey].router, routerIface.encodeFunctionData("getAmountsOut", [amountIn, path]));
  const [amounts] = routerIface.decodeFunctionResult("getAmountsOut", out);
  return BigInt(amounts[amounts.length - 1]);
}
async function gasPriceWei(chainKey) { return BigInt(await rpc(chainKey, "eth_gasPrice", [])); }

/* ------------------------------ prices ------------------------------ */
const memo = new Map();
async function memoize(key, ttlMs, fn) {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.v;
  const v = await fn();
  memo.set(key, { at: Date.now(), v });
  return v;
}
async function nativeUsd(sym) {
  return memoize("px:" + sym, 30000, async () => {
    try {
      const r = await fetch(`https://api.exchange.coinbase.com/products/${sym}-USD/ticker`, { headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0 (compatible; DigitalAssetPro/1.0; +https://digitalassetpro.io)" } });
      if (r.ok) { const p = Number((await r.json()).price); if (p > 0) return p; }
    } catch { /* fallback */ }
    const id = NATIVE_GECKO[sym];
    const r = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${id}&vs_currencies=usd`, { headers: { Accept: "application/json" } });
    const p = r.ok ? Number(((await r.json())[id] || {}).usd) : NaN;
    if (!(p > 0)) throw new Error("price_unavailable");
    return p;
  });
}
// Token USD price from the router itself (1,000,000 tokens -> wrapped native) times the native USD price.
async function tokenUsd(sym) {
  const t = TOKENS[sym];
  if (!t) throw new Error("price_unavailable");
  if (t.priceAs) return nativeUsd(t.priceAs);            // wrapped coin (cbBTC): the underlying coin's spot price
  if (t.trade === "solana" || (t.solana && !t.addrs)) return solTokenUsd(sym);
  if (t.priceFeed) {   // stablecoin with no trade route: Chainlink aggregator (latestRoundData), then CoinGecko; never a guessed 1.00
    return memoize("px:" + sym, 30000, async () => {
      try {
        const f = t.priceFeed, hex = await call(f.chain, f.address, "0xfeaf968c");   // latestRoundData(): answer is the 2nd 32-byte word, 8 decimals
        const ans = BigInt.asIntN(256, BigInt("0x" + hex.slice(2).slice(64, 128)));
        const p = Number(ans) / 1e8;
        if (p > 0) return p;
      } catch { /* fallback */ }
      const r = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${t.gecko}&vs_currencies=usd&precision=18`, { headers: { Accept: "application/json" } });
      const p = r.ok ? Number(((await r.json())[t.gecko] || {}).usd) : NaN;
      if (!(p > 0)) throw new Error("price_unavailable");
      return p;
    });
  }
  const ch = CHAINS[t.trade];
  return memoize("px:" + sym, 30000, async () => {
    const n = await nativeUsd(ch.native);
    try {
      const unit = 10n ** BigInt(t.decimals) * 1000000n;
      const out = await amountsOut(t.trade, unit, [t.addrs[t.trade], ch.wrapped]);
      const p = toUnits(out, 18) / 1e6 * n;
      if (p > 0) return p;
    } catch { /* fallback */ }
    try {
      const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${t.addrs[t.trade]}`, { headers: { Accept: "application/json" } });
      if (r.ok) {
        const pairs = (((await r.json()).pairs) || []).filter((x) => Number(x.priceUsd) > 0)
          .sort((a, b) => Number((b.liquidity && b.liquidity.usd) || 0) - Number((a.liquidity && a.liquidity.usd) || 0));
        const d = Number(pairs[0] && pairs[0].priceUsd);
        if (d > 0) return d;
      }
    } catch { /* next */ }
    try {
      const net = t.trade === "bsc" ? "bsc" : "eth";
      const r = await fetch(`https://api.geckoterminal.com/api/v2/networks/${net}/tokens/${t.addrs[t.trade]}`, { headers: { Accept: "application/json" } });
      const d = r.ok ? Number((((await r.json()).data || {}).attributes || {}).price_usd) : NaN;
      if (d > 0) return d;
    } catch { /* next */ }
    const r = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${t.gecko}&vs_currencies=usd&precision=18`, { headers: { Accept: "application/json" } });
    const p = r.ok ? Number(((await r.json())[t.gecko] || {}).usd) : NaN;
    if (!(p > 0)) throw new Error("price_unavailable");
    return p;
  });
}

/* ------------------------------ config / storage ------------------------------ */
export async function loadConfig(env) {
  let c = {};
  try { c = JSON.parse((await env.OTP_KV.get(CFG_KEY)) || "{}") || {}; } catch { c = {}; }
  return { ...DEFAULT_CONFIG, ...c, costBasisUsd: { ...(c.costBasisUsd || {}) } };
}
export async function loadList(env) {
  try { const l = JSON.parse((await env.OTP_KV.get(LIST_KEY)) || "[]"); return Array.isArray(l) ? l : []; } catch { return []; }
}
export async function saveList(env, list) {
  list.sort((a, b) => (b.createdAt < a.createdAt ? -1 : b.createdAt > a.createdAt ? 1 : 0));
  await env.OTP_KV.put(LIST_KEY, JSON.stringify(list.slice(0, 200)));
}
export function normalizeWatch(raw) {
  const seen = new Set();
  const symbols = [];
  const list = Array.isArray(raw && raw.symbols) ? raw.symbols : (Array.isArray(raw) ? raw : []);
  for (const s of list) {
    const sym = String(s || "").trim().toUpperCase();
    if (!WATCH_SYMS.includes(sym) || seen.has(sym)) continue;
    seen.add(sym);
    symbols.push(sym);
  }
  symbols.sort((a, b) => WATCH_SYMS.indexOf(a) - WATCH_SYMS.indexOf(b));
  return { symbols, updatedAt: (raw && raw.updatedAt) || null };
}
export async function loadWatch(env) {
  try { return normalizeWatch(JSON.parse((await env.OTP_KV.get(WATCH_KEY)) || "{}")); }
  catch { return { symbols: [], updatedAt: null }; }
}
export async function saveWatch(env, symbols) {
  const out = { symbols: normalizeWatch({ symbols }).symbols, updatedAt: new Date().toISOString() };
  await env.OTP_KV.put(WATCH_KEY, JSON.stringify(out));
  return out;
}
async function saveOrder(env, order) {
  const l = await loadList(env);
  const i = l.findIndex((x) => x.id === order.id);
  if (i >= 0) l[i] = order; else l.unshift(order);
  await saveList(env, l);
}
async function loadPositions(env) {
  try { return JSON.parse((await env.OTP_KV.get(POS_KEY)) || "{}") || {}; } catch { return {}; }
}
function spentToday(list) {
  const today = etDate();
  return round(list.filter((o) => SPENT.includes(o.status) && o.executedAt && etDate(new Date(o.executedAt)) === today)
    .reduce((s, o) => s + (Number(o.usdEstimate) || 0), 0), 2);
}
function setStatus(o, status, message) {
  const now = new Date().toISOString();
  o.status = status; o.updatedAt = now;
  if (message != null) o.message = String(message).replace(/[\u0000-\u001f]/g, " ").slice(0, 300);
  o.history = [...(o.history || []), { status, at: now, ...(message ? { message: o.message } : {}) }].slice(-20);
}
function setupState(env, cfg) {
  const k = keyAddress(env);
  const st = { address: !!cfg.address, key: !!k && k !== "invalid", keyValid: k !== "invalid", match: null };
  if (cfg.address && st.key) st.match = lc(k) === lc(cfg.address);
  st.ready = st.address && st.key && st.match === true;
  if (!st.address && !st.key) st.message = "Wallet not set up yet: add HOT_WALLET_PK in Cloudflare and send Grok Bot the wallet's 0x address.";
  else if (!st.key) st.message = st.keyValid ? "Wallet not set up yet: the HOT_WALLET_PK secret is missing in Cloudflare." : "Wallet not set up: HOT_WALLET_PK is not a valid private key.";
  else if (!st.address) st.message = "Wallet not set up yet: send Grok Bot the wallet's 0x address.";
  else if (!st.match) st.message = "Wallet not set up: the saved address does not match the HOT_WALLET_PK key.";
  return st;
}

// Shared with solsend.js (Solana sends).
/** Alarm entry for a deferred, website-approved $MISSION buy (called by the order's Durable Object; `schedule(at, kind)` sets that object's next alarm). */
export async function tonRetryAlarm(env, orderId, kind, runs, schedule) {
  const helpers = { saveOrder, setStatus, spentToday, approvalStatus, markApprovalUsed, scheduleRetry: (_o, at, k) => schedule(at, k) };
  return runTonRetry(env, orderId, kind, runs, { loadConfig, loadList, helpers });
}
export { spentToday, setStatus, saveOrder, loadAllow, fromAmount, etDate, nativeUsd as nativeUsdPx };
// Shared with thorswap.js (THORChain BTC buys).
export { nativeBalance as nativeBalancePub, gasPriceWei as gasPriceWeiPub };

/* ------------------------------ last-known-good balances ------------------------------ */
// When every public RPC for one asset flakes, serve the last successful read from KV (flagged
// stale) instead of null/0, so the dashboard row never blinks out.
const LAST_KEY = (addr) => "wallet:lastgood:" + lc(addr);
export async function loadLastGood(env, addr) {
  try { return JSON.parse((await env.OTP_KV.get(LAST_KEY(addr))) || "null"); } catch { return null; }
}
export async function saveLastGood(env, addr, snap) {
  try { await env.OTP_KV.put(LAST_KEY(addr), JSON.stringify(snap), { expirationTtl: 30 * 86400 }); } catch { /* best effort */ }
}

export function applyLastGood(live, last) {
  if (!last || typeof last !== "object") return live;
  const staleAt = last.at || null;
  for (const n of live.natives || []) {
    const lg = last.natives && last.natives[n.key || n.symbol];
    if (!lg) continue;
    if (n.qty == null && lg.qty != null && Number.isFinite(Number(lg.qty))) { n.qty = lg.qty; n.stale = true; n.staleAt = staleAt; }
    if (!(n.priceUsd > 0) && lg.priceUsd > 0) { n.priceUsd = lg.priceUsd; n.priceStale = true; n.staleAt = n.staleAt || staleAt; }
    n.value = n.qty != null && n.priceUsd ? round(n.qty * n.priceUsd, 2) : n.value;
  }
  for (const t of live.tokens || []) {
    const lg = last.tokens && last.tokens[t.symbol];
    if (!lg) continue;
    if (!(t.priceUsd > 0) && lg.priceUsd > 0) { t.priceUsd = lg.priceUsd; t.priceStale = true; t.staleAt = staleAt; }
    let filled = false;
    for (const n of t.networks || []) {
      if (!n.supported) continue;
      const ln = lg.networks && lg.networks[n.chain];
      if (n.qty == null && ln && ln.qty != null && Number.isFinite(Number(ln.qty))) {
        n.qty = ln.qty; n.stale = true; n.staleAt = staleAt; filled = true;
      }
      n.value = n.qty != null && t.priceUsd ? round(n.qty * t.priceUsd, 2) : n.value;
    }
    const liveNets = (t.networks || []).filter((n) => n.supported);
    const anyLive = liveNets.some((n) => n.qty != null && !n.stale);
    const anyMissing = liveNets.some((n) => n.qty == null);
    if (!anyLive && anyMissing && lg.qty != null && Number.isFinite(Number(lg.qty))) {
      t.qty = lg.qty; t.stale = true; t.staleAt = staleAt; filled = true;
    } else {
      t.qty = liveNets.reduce((s, n) => s + (Number(n.qty) || 0), 0);
      if (filled) { t.stale = true; t.staleAt = staleAt; }
    }
    t.value = t.qty != null && t.priceUsd ? round(t.qty * t.priceUsd, 2) : t.value;
  }
  const parts = [...(live.natives || []).map((n) => n.value), ...(live.tokens || []).map((x) => x.value)];
  live.totalUsd = parts.every((v) => v == null) ? null : round(parts.reduce((s, v) => s + (Number(v) || 0), 0), 2);
  live.stale = [...(live.natives || []), ...(live.tokens || [])].some((x) => x.stale || x.priceStale);
  return live;
}

export function snapshotGood(live, prev) {
  const snap = { at: (live && live.asOf) || new Date().toISOString(), natives: { ...((prev && prev.natives) || {}) }, tokens: { ...((prev && prev.tokens) || {}) } };
  for (const n of (live && live.natives) || []) {
    const keepQty = n.qty != null && !n.stale;
    const keepPx = n.priceUsd > 0 && !n.priceStale;
    if (!keepQty && !keepPx) continue;
    const nk = n.key || n.symbol;
    const cur = snap.natives[nk] || {};
    snap.natives[nk] = {
      qty: keepQty ? n.qty : cur.qty,
      priceUsd: keepPx ? n.priceUsd : cur.priceUsd,
      value: (keepQty ? n.qty : cur.qty) != null && (keepPx ? n.priceUsd : cur.priceUsd) ? round((keepQty ? n.qty : cur.qty) * (keepPx ? n.priceUsd : cur.priceUsd), 2) : (n.value != null && !n.stale ? n.value : cur.value),
    };
  }
  for (const t of (live && live.tokens) || []) {
    const cur = snap.tokens[t.symbol] || { networks: {} };
    const nets = { ...(cur.networks || {}) };
    for (const n of t.networks || []) {
      if (!n.supported || n.qty == null || n.stale) continue;
      nets[n.chain] = { qty: n.qty, value: n.value };
    }
    const keepPx = t.priceUsd > 0 && !t.priceStale;
    const keepQty = t.qty != null && !t.stale;
    snap.tokens[t.symbol] = {
      qty: keepQty ? t.qty : cur.qty,
      priceUsd: keepPx ? t.priceUsd : cur.priceUsd,
      value: (keepQty ? t.qty : cur.qty) != null && (keepPx ? t.priceUsd : cur.priceUsd) ? round((keepQty ? t.qty : cur.qty) * (keepPx ? t.priceUsd : cur.priceUsd), 2) : cur.value,
      networks: nets,
    };
  }
  return snap;
}


// Read-only network rows (BABYDOGE on Solana/Base, a Solana mint with no token account): a failed
// read of a balance that has never been non-zero should be qty 0, not a dashboard error. Last-good
// still wins when we previously stored a real (including zero) or non-zero amount.
export function quietDisplayErrors(errors, data, last) {
  return (errors || []).filter((e) => {
    const m = /^(solana|base):([A-Z0-9]+)$/.exec(e);
    if (!m) return true;
    const chain = m[1], sym = m[2];
    const t = (data.tokens || []).find((x) => x.symbol === sym);
    const net = t && (t.networks || []).find((n) => n.chain === chain);
    const lg = last && last.tokens && last.tokens[sym] && last.tokens[sym].networks && last.tokens[sym].networks[chain];
    if (lg && Number(lg.qty) > 0) return true;          // had a real balance we couldn't refresh
    if (net && net.qty != null && Number(net.qty) > 0) return true;
    return false;
  });
}

/* ------------------------------ balances ------------------------------ */
export async function walletView(env) {
  const cfg = await loadConfig(env);
  const setup = setupState(env, cfg);
  const list = await loadList(env);
  const spent = spentToday(list);
  const caps = { maxTradeUsd: cfg.maxTradeUsd, maxDailyUsd: cfg.maxDailyUsd, spentTodayUsd: spent, remainingTodayUsd: round(Math.max(0, cfg.maxDailyUsd - spent), 2),
    slippagePct: cfg.slippagePct, gasReserve: { BNB: cfg.gasReserveBnb, ETH: cfg.gasReserveEth, BASE: cfg.gasReserveBase } };
  const sec = await securityState(env);
  const solSend = await solSendSetup(env, cfg);
  const base = { setup, solSend, caps: { ...caps, solReserve: 0.005 }, routers: { bsc: CHAINS.bsc.router, eth: CHAINS.eth.router, base: CHAINS.base.router }, base: { dex: "uniswap_v3", router: BASE_V3.router, quoter: BASE_V3.quoter, wrapped: BASE_V3.wrapped, cbbtc: BASE_V3.cbbtc, fees: BASE_V3.fees }, allowlist: sec.allowlist, allowHoldHours: sec.allowHoldHours, protect: sec.protect, serverNow: sec.now };
  if (!cfg.address) return { ...base, address: null, solAddress: normalizeSolAddress(cfg.solAddress), totalUsd: null, natives: [], tokens: [] };
  const addr = cfg.address;
  const solAddr = normalizeSolAddress(cfg.solAddress);
  const memKey = "view:" + lc(addr) + ":" + (solAddr || "") + ":" + spent;
  const hit = memo.get(memKey);
  if (hit && Date.now() - hit.at < 8000 && hit.v && !hit.v.stale && !(hit.v.errors && hit.v.errors.length)) return { ...base, ...hit.v };
  const errors = [];
  const errorDetail = {};
  const safe = async (label, fn) => { try { return await fn(); } catch (e) { errors.push(label); errorDetail[label] = String((e && e.message) || e).slice(0, 120); return null; } };
  // Cloudflare caps a Worker invocation at 50 subrequests. Start Solana first (it is only a handful of calls) and
  // serve prices from a short KV cache, so a busy EVM read can't starve the Solana balance.
  const PX_TTL_MS = 120000;
  let pxc = {};
  try { pxc = JSON.parse((await env.OTP_KV.get("wallet:px")) || "{}") || {}; } catch { pxc = {}; }
  let pxDirty = false;
  const cpx = async (sym, fn) => {
    const c = pxc[sym];
    if (c && Date.now() - c.at < PX_TTL_MS && c.p > 0) return c.p;
    const p = await fn();
    if (p > 0) { pxc[sym] = { p, at: Date.now() }; pxDirty = true; }
    return p;
  };
  const solTask = solAddr ? (async () => {
    const solSyms = Object.entries(TOKENS).filter(([, t]) => t.solana && (t.networks || []).some(([c]) => c === "solana"));
    let multi = null;
    try { multi = await solBalancesMulti(solAddr, solSyms.map(([, t]) => ({ mint: t.solana, decimals: solDecimals(t) }))); } catch { /* fall back to single reads */ }
    const solPxP = safe("price:SOL", () => cpx("SOL", () => nativeUsd("SOL")));
    const solW = multi ? multi.sol : await safe("solana", () => solNativeBalance(solAddr));
    const tokQty = {};
    for (let i = 0; i < solSyms.length; i++) {
      const [sym, t] = solSyms[i];
      tokQty[sym] = multi ? multi.qty[i] : await safe("solana:" + sym, () => solTokenBalance(solAddr, t.solana, solDecimals(t)));
    }
    return { solW, solPx: await solPxP, tokQty };
  })() : null;
  const [bnbW, ethW, baseW, bnbPx, ethPx, ...rest] = await Promise.all([
    safe("bsc", () => nativeBalance("bsc", addr)), safe("eth", () => nativeBalance("eth", addr)), safe("base", () => nativeBalance("base", addr)),
    safe("price:BNB", () => cpx("BNB", () => nativeUsd("BNB"))), safe("price:ETH", () => cpx("ETH", () => nativeUsd("ETH"))),
    ...Object.keys(TOKENS).map((s) => safe("price:" + s, () => cpx(s, () => tokenUsd(s)))),
  ]);
  const solRes = solTask ? await solTask : null;
  if (pxDirty) { try { await env.OTP_KV.put("wallet:px", JSON.stringify(pxc), { expirationTtl: 3600 }); } catch { /* best effort */ } }
  const tokPx = Object.fromEntries(Object.keys(TOKENS).map((s, i) => [s, rest[i]]));
  const positions = await loadPositions(env);
  const last = await loadLastGood(env, addr);
  const natives = [
    { symbol: "BNB", name: "BNB", chain: "bsc", network: "BSC", contract: null, note: "Native coin, no contract", qty: bnbW == null ? null : toUnits(bnbW, 18), priceUsd: bnbPx },
    { symbol: "ETH", name: "Ether", chain: "eth", network: "ETH", contract: null, note: "Native coin, no contract", qty: ethW == null ? null : toUnits(ethW, 18), priceUsd: ethPx },
    // Same coin, same 0x address, but on Base (cheap fees). Its own row so a Base balance is never mixed into the Ethereum one.
    { symbol: "ETH", key: "ETH@base", name: "Ether on Base", chain: "base", network: "BASE", contract: null, note: "Native coin, no contract", qty: baseW == null ? null : toUnits(baseW, 18), priceUsd: ethPx },
  ].map((n) => ({ ...n, value: n.qty != null && n.priceUsd ? round(n.qty * n.priceUsd, 2) : null }));
  if (solAddr && solRes) {
    const { solW, solPx } = solRes;
    natives.push({ symbol: "SOL", name: "Solana", chain: "solana", network: "SOL", contract: null, note: "Native coin, no contract",
      qty: solW, priceUsd: solPx, value: solW != null && solPx ? round(solW * solPx, 2) : null });
  }
  const tokens = [];
  for (const [sym, t] of Object.entries(TOKENS)) {
    const nets = await Promise.all(t.networks.map(async ([chain, label]) => {
      if (chain === "solana") {
        const ca = t.solana;
        const baseNet = { chain, label, address: ca, explorerName: TOKEN_EXPLORERS.solana[0], explorerUrl: TOKEN_EXPLORERS.solana[1] + ca, supported: true, tradable: false };
        if (!solAddr) return { ...baseNet, qty: null, value: null, note: "Solana wallet not set up yet" };
        const qty = solRes && solRes.tokQty[sym] !== undefined ? solRes.tokQty[sym] : null;
        return { ...baseNet, qty, value: qty != null && tokPx[sym] ? round(qty * tokPx[sym], 2) : null };
      }
      if (chain === "ton") return { chain, label, address: t.ton, explorerName: TOKEN_EXPLORERS.ton[0], explorerUrl: TOKEN_EXPLORERS.ton[1] + t.ton, qty: 0, value: 0, supported: false, tradable: false, note: "TON isn't supported by this EVM wallet" };
      const w = await safe(chain + ":" + sym, () => erc20Balance(chain, t.addrs[chain], addr));
      const qty = w == null ? null : toUnits(w, t.decimals);
      return { chain, label, address: t.addrs[chain], explorerName: TOKEN_EXPLORERS[chain][0], explorerUrl: TOKEN_EXPLORERS[chain][1] + t.addrs[chain], qty, value: qty != null && tokPx[sym] ? round(qty * tokPx[sym], 2) : null, supported: true, tradable: chain === t.trade, ...((t.noSendOn || []).includes(chain) ? { sendable: false } : {}) };
    }));
    // Don't collapse failed reads (null) into 0 — applyLastGood fills those from KV first.
    const known = nets.filter((n) => n.supported && n.qty != null);
    const qty = known.length ? known.reduce((s, n) => s + (Number(n.qty) || 0), 0) : null;
    const value = qty != null && tokPx[sym] ? round(qty * tokPx[sym], 2) : null;
    // Cost basis: a bot override, else what this wallet's confirmed swaps paid, if the on-chain amount still matches.
    let costBasis = null;
    const override = cfg.costBasisUsd && Number(cfg.costBasisUsd[sym]);
    const pos = positions[sym];
    const tradeQty = Number((nets.find((n) => n.chain === t.trade) || {}).qty) || 0;
    if (Number.isFinite(override) && override > 0) costBasis = override;
    else if (pos && pos.coins > 0 && pos.costUsd > 0 && tradeQty > 0 && tradeQty <= pos.coins * 1.02 && tradeQty >= pos.coins * 0.98) costBasis = round(pos.costUsd * tradeQty / pos.coins, 2);
    tokens.push({ symbol: sym, name: t.name, title: t.title, decimals: t.decimals, tradeChain: t.trade, priceUsd: tokPx[sym], qty, value, costBasis, assetClass: "crypto", networks: nets });
  }
  let data = { address: getAddress(addr), solAddress: solAddr || null, asOf: new Date().toISOString(), totalUsd: null, natives, tokens, errors };
  applyLastGood(data, last);
  data.errors = quietDisplayErrors(errors, data, last);
  data.errorDetail = Object.fromEntries(data.errors.map((l) => [l, errorDetail[l]]).filter(([, v]) => v));
  const parts = [...data.natives.map((n) => n.value), ...data.tokens.map((x) => x.value)];
  data.totalUsd = parts.every((v) => v == null) ? null : round(parts.reduce((s, v) => s + (Number(v) || 0), 0), 2);
  const snap = snapshotGood(data, last);
  if (JSON.stringify(snap.natives) !== JSON.stringify((last && last.natives) || {}) || JSON.stringify(snap.tokens) !== JSON.stringify((last && last.tokens) || {})) {
    await saveLastGood(env, addr, snap);
  }
  if (!data.stale && !data.errors.length) memo.set(memKey, { at: Date.now(), v: data });
  return { ...base, ...data };
}

/* ------------------------------ quotes and checks ------------------------------ */
export function validateWalletOrder(b, cfg) {
  if (!b || typeof b !== "object") return { error: "bad_body" };
  if (String(b.side || "").toLowerCase() === "send") return validateSendOrder(b, cfg);
  if (b.kind === "thorchain") return validateThorOrder(b, cfg);
  if (b.kind === "stonfi") return validateTonBuyOrder(b, cfg);
  const symbol = String(b.symbol || "").trim().toUpperCase();
  const allowed = Object.keys(TOKENS).filter((s) => TOKENS[s].trade && CHAINS[TOKENS[s].trade] && !CHAINS[TOKENS[s].trade].readOnly);
  if (!allowed.includes(symbol)) return { error: "invalid_symbol", allowed };
  const side = String(b.side || "").toLowerCase();
  if (side !== "buy" && side !== "sell") return { error: "invalid_side" };
  let amountType = String(b.amountType || "dollars").toLowerCase();
  if (amountType === "shares") amountType = "coins";
  if (amountType !== "dollars" && amountType !== "coins") return { error: "invalid_amount_type" };
  const amount = Number(b.amount);
  if (!Number.isFinite(amount) || amount <= 0) return { error: "invalid_amount" };
  if (amountType === "dollars") {
    if (amount < 1) return { error: "amount_too_small", min: 1 };
    if (amount > cfg.maxTradeUsd) return { error: "exceeds_trade_cap", max: cfg.maxTradeUsd };
    if (!/^\d+(\.\d{1,2})?$/.test(String(b.amount))) return { error: "invalid_amount" };
  } else if (amount > 1e16) return { error: "amount_too_large" };
  const note = b.note ? String(b.note).replace(/[\u0000-\u001f]/g, " ").slice(0, 280) : "";
  const kind = b.kind === "swap" ? "swap" : undefined;
  return { order: { symbol, side, amountType, amount, chain: TOKENS[symbol].trade, note, ...(kind ? { kind } : {}) } };
}

// THORChain BTC buy request: {kind:"thorchain", symbol:"BTC", side:"buy", chain: bsc|eth, amountType:"dollars", amount}.
// Any client "to"/destination is ignored: create() sets it from the saved self-custody bc1 address (thorswap.btcDestination).
export function validateThorOrder(b, cfg) {
  const chain = String(b.chain || "").toLowerCase();
  if (!THOR_CHAINS[chain]) return { error: "invalid_chain", allowed: Object.keys(THOR_CHAINS) };
  if (String(b.symbol || "BTC").toUpperCase() !== "BTC") return { error: "invalid_symbol", allowed: ["BTC"] };
  if (String(b.side || "buy").toLowerCase() !== "buy") return { error: "invalid_side" };
  if (String(b.amountType || "dollars").toLowerCase() !== "dollars") return { error: "invalid_amount_type" };
  const amount = Number(b.amount);
  if (!Number.isFinite(amount) || amount <= 0 || !/^\d+(\.\d{1,2})?$/.test(String(b.amount))) return { error: "invalid_amount" };
  if (amount < 1) return { error: "amount_too_small", min: 1 };
  if (amount > cfg.maxTradeUsd) return { error: "exceeds_trade_cap", max: cfg.maxTradeUsd };
  const note = b.note ? String(b.note).replace(/[\u0000-\u001f]/g, " ").slice(0, 280) : "";
  return { order: { symbol: "BTC", side: "buy", kind: "thorchain", chain, amountType: "dollars", amount, fromAsset: THOR_CHAINS[chain].asset, toAsset: "BTC.BTC", note } };
}
const thorSnap = (plan) => plan ? { expectedOutSats: plan.expectedOutSats, limitSats: plan.limitSats, router: plan.router, vault: plan.vault, dest: plan.dest, amount1e8: plan.amount1e8, at: new Date().toISOString() } : null;
export { thorSnap };

/* ------------------------------ recipient allowlist + transfer protection ------------------------------ */
// Both live in KV and are enforced here, not only in the UI. Changes need the owner's fresh 2FA (auth.fresh).
const ALLOW_KEY = "wallet:allow", PROTECT_KEY = "wallet:protect";
export const ALLOW_HOLD_MS = 48 * 3600 * 1000;               // a new address can't receive sends for 48h
export const PROTECT_DELAYS = [6, 12, 24, 48];
export const PROTECT_DEFAULT = { thresholdUsd: 5000, delayHours: 24 };
export const ROBINHOOD_DEST = "robinhood";
export const ROBINHOOD_MCP_LABEL = "Robinhood MCP (••6892)";
// Chains the Allow list (and the Robinhood MCP section) accept. Same set as a normal Allow-list add.
export const ALLOW_CHAINS = ["bsc", "eth", "base", "solana"];
// Coins the Transfer-to-Robinhood shortcut may send. Keep data-driven so listed coins can be added later.
// EVM natives are listed so Transfer can show a matching address, but execution stays off (see ROBINHOOD_EXEC_CHAINS).
export const ROBINHOOD_TRANSFER_ASSETS = [
  { symbol: "SOL", chain: "solana" },
  { symbol: "ETH", chain: "eth" },
  { symbol: "BNB", chain: "bsc" },
  { symbol: "ETH", chain: "base" },
];
export const ROBINHOOD_TRANSFER_SYMBOLS = [...new Set(ROBINHOOD_TRANSFER_ASSETS.map((a) => a.symbol))];
export const ROBINHOOD_EXEC_CHAINS = ["solana"];           // EVM send execution stays disabled (send_execution_not_enabled)
export const robinhoodSupports = (symbol, chain) => ROBINHOOD_TRANSFER_ASSETS.some((a) => a.symbol === String(symbol || "").toUpperCase() && a.chain === chain);
export const robinhoodExecOk = (chain) => ROBINHOOD_EXEC_CHAINS.includes(chain);
const MAX_ALLOW = 25;
// A Robinhood MCP deposit address that was ADDED through /wallet/security/robinhood/add (owner TOTP + SMS code + emailed code) is `instant`:
// no 48h hold, and usable only by purpose "transfer_to_robinhood". Nothing else can set `instant`: not allow/add, not allow/edit.
export const isInstantEntry = (e) => !!(e && e.instant === true && e.destination === ROBINHOOD_DEST && e.factors && e.factors.totp === true && e.factors.sms === true && e.factors.email === true);
export const entryHoldMs = (e) => (isInstantEntry(e) ? 0 : ALLOW_HOLD_MS);
export const entryUsableMs = (e) => Date.parse(e.addedAt) + entryHoldMs(e);
function destField(e) { return e && e.destination === ROBINHOOD_DEST ? ROBINHOOD_DEST : null; }
// Shared Transfer-to-Robinhood guards (plan + execution). Never enables an EVM send.
export function rhTransferProblems(o, allowed) {
  const problems = [];
  if (allowed && isInstantEntry(allowed)) {
    if (o.purpose !== "transfer_to_robinhood") problems.push({ error: "robinhood_entry_transfer_only", to: o.to });
    else if (!robinhoodSupports(o.symbol, o.chain)) problems.push({ error: "robinhood_unsupported_asset", symbol: o.symbol, allowed: ROBINHOOD_TRANSFER_ASSETS.map((a) => a.symbol) });
  }
  if (o.purpose === "transfer_to_robinhood") {
    if (!robinhoodSupports(o.symbol, o.chain)) problems.push({ error: "robinhood_unsupported_asset", symbol: o.symbol, allowed: ROBINHOOD_TRANSFER_ASSETS.map((a) => a.symbol) });
    if (!allowed || destField(allowed) !== ROBINHOOD_DEST) problems.push({ error: "not_robinhood_destination", to: o.to });
    if (!robinhoodExecOk(o.chain)) problems.push({ error: "send_execution_not_enabled", chain: o.chain });
  }
  return problems;
}
async function loadAllow(env) {
  try { const l = JSON.parse((await env.OTP_KV.get(ALLOW_KEY)) || "[]"); return Array.isArray(l) ? l : []; } catch { return []; }
}
const allowPublic = (l, now) => l.map((e) => ({ id: e.id, label: e.label, chain: e.chain, address: e.address, addedAt: e.addedAt,
  destination: destField(e), instant: isInstantEntry(e), usableAt: new Date(entryUsableMs(e)).toISOString(), pending: now < entryUsableMs(e) }));
export function findAllowed(list, chain, address) {
  return list.find((e) => e.chain === chain && lc(e.address) === lc(address)) || null;
}
// Settings in effect now. A loosening that was scheduled is applied (and saved) once its time has passed.
export async function loadProtect(env, now = Date.now()) {
  let p = {};
  try { p = JSON.parse((await env.OTP_KV.get(PROTECT_KEY)) || "{}") || {}; } catch { p = {}; }
  const out = { thresholdUsd: Number(p.thresholdUsd) > 0 ? Number(p.thresholdUsd) : PROTECT_DEFAULT.thresholdUsd,
    delayHours: PROTECT_DELAYS.includes(Number(p.delayHours)) ? Number(p.delayHours) : PROTECT_DEFAULT.delayHours, pending: { ...(p.pending || {}) } };
  let changed = false;
  for (const k of ["thresholdUsd", "delayHours"]) {
    const x = out.pending[k];
    if (x && now >= Date.parse(x.effectiveAt)) { out[k] = x.value; delete out.pending[k]; changed = true; }
  }
  if (changed) await env.OTP_KV.put(PROTECT_KEY, JSON.stringify(out));
  return out;
}
// Tightening (lower threshold, longer delay) is immediate. Loosening waits out the delay that is in effect now.
export function changeProtect(cur, req, now = Date.now()) {
  const out = { thresholdUsd: cur.thresholdUsd, delayHours: cur.delayHours, pending: { ...cur.pending } };
  const waitMs = cur.delayHours * 3600 * 1000;
  const set = (k, v, looser) => {
    if (v === cur[k]) { delete out.pending[k]; return; }
    if (!looser) { out[k] = v; delete out.pending[k]; return; }
    const prev = out.pending[k];
    out.pending[k] = prev && prev.value === v ? prev : { value: v, effectiveAt: new Date(now + waitMs).toISOString() };
  };
  if (req.thresholdUsd != null) set("thresholdUsd", req.thresholdUsd, req.thresholdUsd > cur.thresholdUsd);
  if (req.delayHours != null) set("delayHours", req.delayHours, req.delayHours < cur.delayHours);
  return out;
}
const SEND_DEAD = ["canceled", "canceled_by_user", "declined", "rejected", "failed"];
export function rollingSendUsd(list, now = Date.now(), excludeId = null) {
  return round(list.filter((o) => o.side === "send" && o.id !== excludeId && !SEND_DEAD.includes(o.status) && Date.parse(o.createdAt) > now - 24 * 3600 * 1000)
    .reduce((s, o) => s + (Number(o.usdEstimate) || 0), 0), 2);
}
export const holdActive = (o, now = Date.now()) => !!(o && o.hold && now < Date.parse(o.hold.until));
async function securityState(env, now = Date.now()) {
  const [al, pr, list] = await Promise.all([loadAllow(env), loadProtect(env, now), loadList(env)]);
  return { allowlist: allowPublic(al, now), allowHoldHours: ALLOW_HOLD_MS / 3600000, now: new Date(now).toISOString(),
    protect: { thresholdUsd: pr.thresholdUsd, delayHours: pr.delayHours, pending: pr.pending, delays: PROTECT_DELAYS, rollingSendUsd: rollingSendUsd(list, now) } };
}

/* ------------------------------ send requests (request only) ------------------------------ */
const SEND_CHAINS = ["bsc", "eth", "base"];
function sendAsset(symbol, chain) {
  const ch = CHAINS[chain];
  if (!ch) return null;
  if (symbol === ch.native && chain !== "base") return { native: true, decimals: 18 };
  const t = TOKENS[symbol];
  if (t && t.noSend) return null;
  if (t && (t.noSendOn || []).includes(chain)) return null;   // receive-and-track only on this network (e.g. PEPE on BSC)
  if (t && t.addrs && t.addrs[chain]) return { native: false, decimals: t.decimals, address: t.addrs[chain] };
  return null;
}
// EVM recipient: 0x + 40 hex; mixed-case must pass the EIP-55 checksum (getAddress throws otherwise).
export function parseRecipient(raw) {
  const a = String(raw || "").trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) return { error: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a) ? "wrong_network_address" : "invalid_address" };
  let c;
  try { c = getAddress(a.toLowerCase() === a || a.toUpperCase().replace("0X", "0x") === a ? a.toLowerCase() : a); } catch { return { error: "bad_checksum" }; }
  if (/^0x0{40}$/i.test(c)) return { error: "invalid_address" };
  return { address: c };
}
// Per-chain recipient parse for Allow list / Robinhood MCP adds. Never treats an 0x address as Solana, or a Solana address as EVM.
export function parseAllowAddress(chain, address, cfg) {
  const ch = String(chain || "").toLowerCase();
  if (ch === "solana") {
    const rcp = parseSolRecipient(address, cfg && cfg.solAddress);
    if (rcp.error) return { error: rcp.error === "wrong_network_address" ? "wrong_network_address_sol" : rcp.error };
    return { chain: ch, address: rcp.address };
  }
  if (!SEND_CHAINS.includes(ch)) return { error: "invalid_chain", allowed: ALLOW_CHAINS.slice() };
  const rcp = parseRecipient(address);
  if (rcp.error) return rcp;
  if (cfg && cfg.address && lc(rcp.address) === lc(cfg.address)) return { error: "recipient_is_wallet" };
  const blocked = [CHAINS[ch].router, CHAINS[ch].wrapped, ...Object.values(TOKENS).map((x) => x.addrs && x.addrs[ch]).filter(Boolean)].map(lc);
  if (blocked.includes(lc(rcp.address))) return { error: "recipient_is_contract" };
  return { chain: ch, address: rcp.address };
}
function findOnChain(list, chain, address) {
  if (chain === "xrpl") return findXrpAllowed(list, address);   // XRP addresses are case-sensitive: exact match
  return chain === "solana" ? findSolAllowed(list, address) : findAllowed(list, chain, address);
}
function validateSendOrder(b, cfg) {
  const symbol = String(b.symbol || "").trim().toUpperCase();
  const chain = String(b.chain || "").toLowerCase();
  if (chain === "solana") return validateSolSendOrder(b, cfg);
  if (!SEND_CHAINS.includes(chain)) return { error: "invalid_chain", allowed: SEND_CHAINS };
  const asset = sendAsset(symbol, chain);
  if (!asset) return { error: "invalid_symbol" };
  const rcp = parseRecipient(b.to);
  if (rcp.error) return { error: rcp.error };
  if (cfg.address && lc(rcp.address) === lc(cfg.address)) return { error: "recipient_is_wallet" };
  const blocked = [CHAINS[chain].router, CHAINS[chain].wrapped, ...Object.values(TOKENS).map((x) => x.addrs && x.addrs[chain]).filter(Boolean)].map(lc);
  if (blocked.includes(lc(rcp.address))) return { error: "recipient_is_contract" };
  const amount = Number(b.amount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1e16) return { error: "invalid_amount" };
  const note = b.note ? String(b.note).replace(/[\u0000-\u001f]/g, " ").slice(0, 280) : "";
  const purpose = b.purpose ? String(b.purpose).trim() : "";
  if (purpose && purpose !== "transfer_to_robinhood") return { error: "invalid_purpose" };
  if (purpose === "transfer_to_robinhood" && !robinhoodSupports(symbol, chain)) return { error: "robinhood_unsupported_asset", symbol, allowed: ROBINHOOD_TRANSFER_ASSETS.filter((a) => a.chain === chain).map((a) => a.symbol) };
  if (purpose === "transfer_to_robinhood" && !robinhoodExecOk(chain)) return { error: "send_execution_not_enabled", chain };
  const order = { symbol, side: "send", kind: "send", amountType: "coins", amount, chain, to: rcp.address, note };
  if (purpose) order.purpose = purpose;
  return { order };
}

const erc20TransferIface = new Interface(["function transfer(address to, uint256 amount) returns (bool)"]);
// Quote-free plan for a send: price, balances, a real eth_estimateGas, caps and reserve. Sends nothing.
export async function planSend(env, cfg, o, list) {
  if (o.chain === "solana") return planSolSend(env, cfg, o, list);
  if (o.chain === "xrpl") return planXrpSend(env, cfg, o, list);
  const ch = CHAINS[o.chain], addr = cfg.address;
  const asset = sendAsset(o.symbol, o.chain);
  const problems = [];
  const allowed = findAllowed(await loadAllow(env), o.chain, o.to);
  if (!allowed) problems.push({ error: "recipient_not_allowlisted", to: o.to, chain: o.chain });
  else if (Date.now() < entryUsableMs(allowed)) problems.push({ error: "recipient_pending", usableAt: new Date(entryUsableMs(allowed)).toISOString(), label: allowed.label });
  problems.push(...rhTransferProblems(o, allowed));
  const [nPx, tPx, nBal, tBal, gp] = await Promise.all([
    nativeUsd(ch.native), asset.native ? Promise.resolve(null) : tokenUsd(o.symbol),
    nativeBalance(o.chain, addr), asset.native ? Promise.resolve(0n) : erc20Balance(o.chain, asset.address, addr), gasPriceWei(o.chain),
  ]);
  const px = asset.native ? nPx : tPx;
  const amountBase = fromAmount(o.amount, asset.decimals);
  const usd = round(o.amount * px, 2);
  if (amountBase <= 0n) problems.push({ error: "amount_too_small" });
  if (usd < 1) problems.push({ error: "amount_too_small", min: 1, usd });
  if (usd > cfg.maxTradeUsd + 0.005) problems.push({ error: "exceeds_trade_cap", max: cfg.maxTradeUsd, usd });
  const spent = spentToday(list.filter((x) => x.id !== o.id));
  if (spent + usd > cfg.maxDailyUsd + 0.005) problems.push({ error: "exceeds_daily_cap", maxDailyUsd: cfg.maxDailyUsd, spentTodayUsd: spent, remainingTodayUsd: round(Math.max(0, cfg.maxDailyUsd - spent), 2) });
  const tx = asset.native
    ? { from: addr, to: o.to, value: "0x" + amountBase.toString(16) }
    : { from: addr, to: asset.address, data: erc20TransferIface.encodeFunctionData("transfer", [o.to, amountBase]) };
  let units = null;
  try { units = BigInt(await rpc(o.chain, "eth_estimateGas", [tx])); } catch (e) { problems.push({ error: "gas_estimate_failed", message: String((e && e.message) || e).slice(0, 120) }); }
  const priceWei = gp * 12n / 10n;
  const gasWei = units ? units * priceWei : 0n;    // eth_estimateGas units x (gas price +20%), like the swaps
  const reserve = fromAmount(gasReserveOf(cfg, o.chain), 18);
  if (asset.native) {
    if (nBal < amountBase + gasWei + reserve) problems.push({ error: "insufficient_native", need: toUnits(amountBase + gasWei + reserve, 18), have: toUnits(nBal, 18), symbol: ch.native, note: "amount + gas + gas reserve" });
  } else {
    if (tBal < amountBase) problems.push({ error: "insufficient_token", need: toUnits(amountBase, asset.decimals), have: toUnits(tBal, asset.decimals), symbol: o.symbol });
    if (nBal < gasWei + reserve) problems.push({ error: "insufficient_gas", need: toUnits(gasWei + reserve, 18), have: toUnits(nBal, 18), symbol: ch.native });
  }
  const plan = {
    chain: o.chain, kind: "send", to: o.to, asset: asset.native ? "native" : asset.address, amountBase: amountBase.toString(), usdEstimate: usd,
    quote: { priceUsd: px, nativeUsd: nPx, nativeSymbol: ch.native, at: new Date().toISOString() },
    gasEstimate: { units: units ? Number(units) : null, gasPriceGwei: round(Number(priceWei) / 1e9, 4), native: toUnits(gasWei, 18), usd: units ? round(toUnits(gasWei, 18) * nPx, 4) : null, symbol: ch.native, estimated: !!units },
    balances: { native: toUnits(nBal, 18), token: asset.native ? null : toUnits(tBal, asset.decimals) },
  };
  return { ok: problems.length === 0, plan, problems };
}

// Fresh quote plus every money check. Never sends anything. Returns {ok, plan, checks, problems:[...]}.
export async function planTrade(env, cfg, o, list, opts = {}) {
  const t = TOKENS[o.symbol], ch = CHAINS[t.trade], addr = cfg.address;
  if (ch.v3) return planV3Trade(env, cfg, o, list);
  const token = t.addrs[t.trade];
  const [nPx, tPx, nBal, tBal, gp] = await Promise.all([nativeUsd(ch.native), tokenUsd(o.symbol), nativeBalance(t.trade, addr), erc20Balance(t.trade, token, addr), gasPriceWei(t.trade)]);
  const problems = [];
  let amountIn, usd, expectedOut, path, fn;
  if (o.side === "buy") {
    usd = o.amountType === "dollars" ? o.amount : o.amount * tPx;
    amountIn = fromAmount(usd / nPx, 18);                      // native wei
    path = [ch.wrapped, token];
    fn = "swapExactETHForTokensSupportingFeeOnTransferTokens";
  } else {
    const coins = o.amountType === "coins" ? o.amount : o.amount / tPx;
    amountIn = fromAmount(coins, t.decimals);
    if (o.amountType === "dollars" && amountIn > tBal && amountIn - tBal <= amountIn / 100n) amountIn = tBal;   // "sell $X" rounding
    usd = toUnits(amountIn, t.decimals) * tPx;
    path = [token, ch.wrapped];
    fn = "swapExactTokensForETHSupportingFeeOnTransferTokens";
  }
  usd = round(usd, 2);
  if (amountIn <= 0n) problems.push({ error: "amount_too_small" });
  if (usd > cfg.maxTradeUsd + 0.005) problems.push({ error: "exceeds_trade_cap", max: cfg.maxTradeUsd, usd });
  const spent = spentToday(list.filter((x) => x.id !== o.id));
  if (spent + usd > cfg.maxDailyUsd + 0.005) problems.push({ error: "exceeds_daily_cap", maxDailyUsd: cfg.maxDailyUsd, spentTodayUsd: spent, remainingTodayUsd: round(Math.max(0, cfg.maxDailyUsd - spent), 2) });
  try { expectedOut = amountIn > 0n ? await amountsOut(t.trade, amountIn, path) : 0n; } catch { problems.push({ error: "no_liquidity_quote" }); expectedOut = 0n; }
  const slip = BigInt(Math.round(Math.min(HARD.slippagePct, Math.max(0.1, cfg.slippagePct)) * 100));
  const minOut = expectedOut * (10000n - slip) / 10000n;
  // Gas estimate shown on the approval request (actual limits come from eth_estimateGas at execution).
  let needApprove = false;
  if (o.side === "sell") {
    try { needApprove = BigInt(await call(t.trade, token, erc20Iface.encodeFunctionData("allowance", [addr, ch.router]))) < amountIn; } catch { needApprove = true; }
  }
  const units = o.side === "buy" ? ch.gasUnits.buy : ch.gasUnits.sell + (needApprove ? ch.gasUnits.approve : 0);
  const priceWei = gp * 12n / 10n;
  const gasWei = BigInt(units) * priceWei;
  const reserve = fromAmount(gasReserveOf(cfg, t.trade), 18);
  if (o.side === "buy") {
    if (nBal < amountIn + gasWei + reserve) problems.push({ error: "insufficient_native", need: toUnits(amountIn + gasWei + reserve, 18), have: toUnits(nBal, 18), symbol: ch.native, note: "amount + gas + gas reserve" });
  } else {
    if (tBal < amountIn) problems.push({ error: "insufficient_token", need: toUnits(amountIn, t.decimals), have: toUnits(tBal, t.decimals), symbol: o.symbol });
    if (nBal < gasWei) problems.push({ error: "insufficient_gas", need: toUnits(gasWei, 18), have: toUnits(nBal, 18), symbol: ch.native });
  }
  const outDec = o.side === "buy" ? t.decimals : 18;
  const plan = {
    chain: t.trade, router: ch.router, fn, path, amountIn: amountIn.toString(), expectedOut: expectedOut.toString(), minOut: minOut.toString(), needApprove,
    usdEstimate: usd,
    quote: { priceUsd: tPx, nativeUsd: nPx, nativeSymbol: ch.native, amountIn: toUnits(amountIn, o.side === "buy" ? 18 : t.decimals), amountInSymbol: o.side === "buy" ? ch.native : o.symbol,
      expectedOut: toUnits(expectedOut, outDec), minOut: toUnits(minOut, outDec), outSymbol: o.side === "buy" ? o.symbol : ch.native, slippagePct: Number(slip) / 100, at: new Date().toISOString() },
    gasEstimate: { units, gasPriceGwei: round(Number(priceWei) / 1e9, 4), native: toUnits(gasWei, 18), usd: round(toUnits(gasWei, 18) * nPx, 2), symbol: ch.native, includesApprove: needApprove },
    balances: { native: toUnits(nBal, 18), token: toUnits(tBal, t.decimals) },
  };
  return { ok: problems.length === 0, plan, problems };
}

// Base (Uniswap V3): same plan shape as planTrade, but quoted through QuoterV2 across the fee tiers, with a market-price sanity check.
async function planV3Trade(env, cfg, o, list) {
  const t = TOKENS[o.symbol], ch = CHAINS[t.trade], addr = cfg.address;
  const token = t.addrs[t.trade];
  const [nPx, tPx, nBal, tBal, gp] = await Promise.all([nativeUsd(ch.native), tokenUsd(o.symbol), nativeBalance(t.trade, addr), erc20Balance(t.trade, token, addr), gasPriceWei(t.trade)]);
  const problems = [];
  let amountIn, usd;
  const buy = o.side === "buy";
  if (buy) {
    usd = o.amountType === "dollars" ? o.amount : o.amount * tPx;
    amountIn = fromAmount(usd / nPx, 18);
  } else {
    const coins = o.amountType === "coins" ? o.amount : o.amount / tPx;
    amountIn = fromAmount(coins, t.decimals);
    if (o.amountType === "dollars" && amountIn > tBal && amountIn - tBal <= amountIn / 100n) amountIn = tBal;
    usd = toUnits(amountIn, t.decimals) * tPx;
  }
  usd = round(usd, 2);
  if (amountIn <= 0n) problems.push({ error: "amount_too_small" });
  if (usd > cfg.maxTradeUsd + 0.005) problems.push({ error: "exceeds_trade_cap", max: cfg.maxTradeUsd, usd });
  const spent = spentToday(list.filter((x) => x.id !== o.id));
  if (spent + usd > cfg.maxDailyUsd + 0.005) problems.push({ error: "exceeds_daily_cap", maxDailyUsd: cfg.maxDailyUsd, spentTodayUsd: spent, remainingTodayUsd: round(Math.max(0, cfg.maxDailyUsd - spent), 2) });
  const tokenIn = buy ? ch.wrapped : token, tokenOut = buy ? token : ch.wrapped;
  let expectedOut = 0n, fee = null, tiers = [];
  try {
    if (amountIn > 0n) { const q = await quoteBest((m, p) => rpc(t.trade, m, p), tokenIn, tokenOut, amountIn); expectedOut = q.best.out; fee = q.best.fee; tiers = q.tiers; }
  } catch { problems.push({ error: "no_liquidity_quote" }); }
  const slip = BigInt(Math.round(Math.min(HARD.slippagePct, Math.max(0.1, cfg.slippagePct)) * 100));
  const minOut = expectedOut * (10000n - slip) / 10000n;
  // cbBTC tracks BTC 1:1, so the pool must pay out close to the spot value of what goes in. A bigger gap means a thin or skewed pool.
  const outDec = buy ? t.decimals : 18;
  const outUsd = toUnits(expectedOut, outDec) * (buy ? tPx : nPx);
  const impactPct = usd > 0 && expectedOut > 0n ? round((1 - outUsd / usd) * 100, 2) : null;
  if (impactPct != null && impactPct > Math.min(HARD.slippagePct, Math.max(0.1, cfg.slippagePct))) problems.push({ error: "price_impact_high", impactPct });
  let needApprove = false;
  if (!buy) {
    try { needApprove = BigInt(await call(t.trade, token, erc20Iface.encodeFunctionData("allowance", [addr, ch.router]))) < amountIn; } catch { needApprove = true; }
  }
  const units = buy ? ch.gasUnits.buy : ch.gasUnits.sell + (needApprove ? ch.gasUnits.approve : 0);
  const priceWei = gp * 12n / 10n;
  const gasWei = BigInt(units) * priceWei;
  const reserve = fromAmount(gasReserveOf(cfg, t.trade), 18);
  if (buy) {
    if (nBal < amountIn + gasWei + reserve) problems.push({ error: "insufficient_native", need: toUnits(amountIn + gasWei + reserve, 18), have: toUnits(nBal, 18), symbol: ch.native, note: "amount + gas + gas reserve" });
  } else {
    if (tBal < amountIn) problems.push({ error: "insufficient_token", need: toUnits(amountIn, t.decimals), have: toUnits(tBal, t.decimals), symbol: o.symbol });
    if (nBal < gasWei) problems.push({ error: "insufficient_gas", need: toUnits(gasWei, 18), have: toUnits(nBal, 18), symbol: ch.native });
  }
  const plan = {
    chain: t.trade, router: ch.router, dex: "uniswap_v3", fn: "multicall", fee, path: [tokenIn, tokenOut], amountIn: amountIn.toString(), expectedOut: expectedOut.toString(), minOut: minOut.toString(), needApprove,
    usdEstimate: usd,
    quote: { priceUsd: tPx, nativeUsd: nPx, nativeSymbol: ch.native, amountIn: toUnits(amountIn, buy ? 18 : t.decimals), amountInSymbol: buy ? ch.native : o.symbol,
      expectedOut: toUnits(expectedOut, outDec), minOut: toUnits(minOut, outDec), outSymbol: buy ? o.symbol : ch.native, slippagePct: Number(slip) / 100,
      poolFeePct: fee != null ? fee / 10000 : null, priceImpactPct: impactPct, tiers: tiers.map((x) => ({ fee: x.fee, out: toUnits(x.out, outDec) })), at: new Date().toISOString() },
    gasEstimate: { units, gasPriceGwei: round(Number(priceWei) / 1e9, 4), native: toUnits(gasWei, 18), usd: round(toUnits(gasWei, 18) * nPx, 4), symbol: ch.native, includesApprove: needApprove },
    balances: { native: toUnits(nBal, 18), token: toUnits(tBal, t.decimals) },
  };
  return { ok: problems.length === 0, plan, problems };
}

/* ------------------------------ allowlist + signing ------------------------------ */
// Throws unless the tx is one of the three allowlisted shapes for this wallet. Called on every tx before signing.
export function assertAllowed(chainKey, tx, wallet) {
  const ch = CHAINS[chainKey];
  if (!ch || ch.readOnly) throw new Error("chain_not_tradable");
  if (Number(tx.chainId) !== ch.id) throw new Error("wrong_chain");
  if (ch.v3) return assertV3Allowed(tx, wallet);          // Base: the three Uniswap V3 shapes in baseswap.js
  const to = lc(getAddress(tx.to));
  const tradables = Object.entries(TOKENS).filter(([, t]) => t.trade === chainKey).map(([, t]) => lc(t.addrs[chainKey]));
  const value = BigInt(tx.value || 0);
  if (to === lc(ch.router)) {
    const p = routerIface.parseTransaction({ data: tx.data, value });
    if (!p) throw new Error("not_allowlisted");
    const path = p.args.path.map(lc);
    if (lc(p.args.to) !== lc(wallet)) throw new Error("recipient_not_wallet");
    if (path.length !== 2) throw new Error("bad_path");
    if (p.name === "swapExactETHForTokensSupportingFeeOnTransferTokens") {
      if (path[0] !== lc(ch.wrapped) || !tradables.includes(path[1])) throw new Error("bad_path");
      if (value <= 0n) throw new Error("bad_value");
      return "buy";
    }
    if (p.name === "swapExactTokensForETHSupportingFeeOnTransferTokens") {
      if (!tradables.includes(path[0]) || path[1] !== lc(ch.wrapped)) throw new Error("bad_path");
      if (value !== 0n) throw new Error("bad_value");
      return "sell";
    }
    throw new Error("not_allowlisted");
  }
  if (tradables.includes(to)) {
    const p = erc20Iface.parseTransaction({ data: tx.data, value });
    if (!p || p.name !== "approve") throw new Error("not_allowlisted");
    if (lc(p.args.spender) !== lc(ch.router)) throw new Error("spender_not_router");
    if (value !== 0n) throw new Error("bad_value");
    return "approve";
  }
  throw new Error("not_allowlisted");
}

async function feeFields(chainKey) {
  const ch = CHAINS[chainKey];
  if (ch.txType === 0) {
    let gp = await gasPriceWei(chainKey);
    const floor = 50000000n;                      // 0.05 gwei
    if (gp < floor) gp = floor;
    return { type: 0, gasPrice: gp * 11n / 10n };
  }
  const blk = await rpc(chainKey, "eth_getBlockByNumber", ["latest", false]);
  const baseFee = BigInt(blk.baseFeePerGas || 0);
  let prio = 100000000n;                           // 0.1 gwei
  try { prio = BigInt(await rpc(chainKey, "eth_maxPriorityFeePerGas", [])); } catch { /* default */ }
  const prioFloor = ch.minPrioWei != null ? ch.minPrioWei : 50000000n;   // Base fees are ~100x cheaper, so its floor is lower
  if (prio < prioFloor) prio = prioFloor;
  return { type: 2, maxPriorityFeePerGas: prio, maxFeePerGas: baseFee * 2n + prio };
}

// Builds, allowlist-checks, signs, records, and broadcasts one tx. Returns the tx record.
async function sendTx(env, chainKey, wallet, req, kind, order) {
  const ch = CHAINS[chainKey];
  const fees = await feeFields(chainKey);
  const nonce = BigInt(await rpc(chainKey, "eth_getTransactionCount", [wallet, "pending"]));
  let gas;
  try {
    gas = BigInt(await rpc(chainKey, "eth_estimateGas", [{ from: wallet, to: req.to, data: req.data, value: "0x" + BigInt(req.value || 0).toString(16) }]));
  } catch (e) { const err = new Error("simulation_failed: " + String(e.message || e).slice(0, 140)); err.stage = kind; throw err; }
  gas = gas * 13n / 10n;
  if (gas > 600000n) throw new Error("gas_too_high");
  const txReq = { ...fees, chainId: ch.id, nonce: Number(nonce), gasLimit: gas, to: req.to, data: req.data, value: BigInt(req.value || 0) };
  if (kind === "thor_deposit") assertThorDeposit(chainKey, txReq, order);      // the one THORChain shape; nothing else
  else {
    const shape = assertAllowed(chainKey, txReq, wallet);
    if ((kind === "approve") !== (shape === "approve")) throw new Error("not_allowlisted");
  }
  const tx = Transaction.from(txReq);
  const key = signingKey(env);
  tx.signature = key.sign(tx.unsignedHash);
  if (lc(tx.from) !== lc(wallet)) throw new Error("key_address_mismatch");
  const rec = { kind, chain: chainKey, hash: tx.hash, nonce: Number(nonce), gasLimit: gas.toString(), sentAt: new Date().toISOString(), status: "sent", explorer: ch.explorer + tx.hash };
  if (kind === "thor_deposit") Object.assign(rec, thorLinks(tx.hash));
  // Record the hash before broadcasting, so a retry checks this tx instead of signing a second one.
  order.txs = [...(order.txs || []), rec];
  await saveOrder(env, order);
  try { await rpc(chainKey, "eth_sendRawTransaction", [tx.serialized]); }
  catch (e) {
    const m = String(e.message || e);
    if (!/already known|known transaction|nonce too low/i.test(m)) { rec.status = "rejected"; rec.error = m.slice(0, 200); await saveOrder(env, order); throw new Error("broadcast_failed: " + m.slice(0, 140)); }
  }
  return rec;
}

async function waitReceipt(env, chainKey, hash, maxMs) {
  const step = Math.max(50, Number(env.WALLET_POLL_MS) || 2000);
  const until = Date.now() + maxMs;
  for (;;) {
    const r = await rpc(chainKey, "eth_getTransactionReceipt", [hash]).catch(() => null);
    if (r) return r;
    if (Date.now() + step > until) return null;
    await sleep(step);
  }
}

function applyReceipt(o, rec, receipt, wallet) {
  rec.status = BigInt(receipt.status) === 1n ? "confirmed" : "reverted";
  rec.blockNumber = Number(BigInt(receipt.blockNumber));
  rec.gasUsed = BigInt(receipt.gasUsed).toString();
  if (rec.kind !== "swap" || rec.status !== "confirmed") return;
  const t = TOKENS[o.symbol], ch = CHAINS[o.chain];
  const logs = receipt.logs || [];
  const pad = (a) => "0x" + lc(a).replace(/^0x/, "").padStart(64, "0");
  if (o.side === "buy") {
    const got = logs.filter((l) => lc(l.address) === lc(t.addrs[o.chain]) && l.topics && l.topics[0] === TRANSFER_TOPIC && lc(l.topics[2]) === pad(wallet))
      .reduce((s, l) => s + BigInt(l.data), 0n);
    o.filledQty = toUnits(got, t.decimals);
  } else {
    const got = logs.filter((l) => lc(l.address) === lc(ch.wrapped) && l.topics && l.topics[0] === WITHDRAWAL_TOPIC && lc(l.topics[1]) === pad(ch.router))
      .reduce((s, l) => s + BigInt(l.data), 0n);
    o.filledNative = toUnits(got, 18);
  }
}

async function updatePosition(env, o) {
  const pos = await loadPositions(env);
  const p = pos[o.symbol] || { coins: 0, costUsd: 0 };
  if (o.side === "buy" && o.filledQty > 0) { p.coins += o.filledQty; p.costUsd = round(p.costUsd + (Number(o.usdEstimate) || 0), 6); }
  if (o.side === "sell" && p.coins > 0) {
    const sold = Number(o.plan && o.plan.quote && o.plan.quote.amountIn) || 0;
    const frac = Math.min(1, sold / p.coins);
    p.costUsd = round(p.costUsd * (1 - frac), 6); p.coins = Math.max(0, p.coins - sold);
  }
  p.updatedAt = new Date().toISOString();
  pos[o.symbol] = p;
  await env.OTP_KV.put(POS_KEY, JSON.stringify(pos));
}

// Moves an order forward: send approve if needed, then the swap, then wait for receipts. Safe to call again.
async function advance(env, cfg, o) {
  const wallet = getAddress(cfg.address), chainKey = o.chain, ch = CHAINS[chainKey];
  const plan = o.plan, t = TOKENS[o.symbol];
  const approveWait = Number(env.WALLET_APPROVE_WAIT_MS) || 30000, swapWait = Number(env.WALLET_SWAP_WAIT_MS) || 20000;
  let approve = (o.txs || []).find((x) => x.kind === "approve");
  let swap = (o.txs || []).find((x) => x.kind === "swap");
  if (o.side === "sell" && plan.needApprove && !swap) {
    if (!approve) {
      setStatus(o, "approving", "Approving the router to spend " + o.symbol);
      await saveOrder(env, o);
      approve = await sendTx(env, chainKey, wallet, { to: t.addrs[chainKey], data: ch.v3 ? buildV3Approve(BigInt(plan.amountIn)) : erc20Iface.encodeFunctionData("approve", [ch.router, BigInt(plan.amountIn)]), value: 0n }, "approve", o);
    }
    if (approve.status === "sent") {
      const r = await waitReceipt(env, chainKey, approve.hash, approveWait);
      if (!r) { await saveOrder(env, o); return o; }       // still pending: call execute/check again
      applyReceipt(o, approve, r, wallet);
      if (approve.status !== "confirmed") { setStatus(o, "failed", "Approve transaction reverted"); await saveOrder(env, o); return o; }
    }
  }
  if (!swap) {
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
    let req;
    if (ch.v3) req = buildV3Swap({ side: o.side, fee: plan.fee, amountIn: BigInt(plan.amountIn), minOut: BigInt(plan.minOut), wallet, deadline, token: t.addrs[chainKey] });
    else {
      const data = o.side === "buy"
        ? routerIface.encodeFunctionData(plan.fn, [BigInt(plan.minOut), plan.path, wallet, deadline])
        : routerIface.encodeFunctionData(plan.fn, [BigInt(plan.amountIn), BigInt(plan.minOut), plan.path, wallet, deadline]);
      req = { to: ch.router, data, value: o.side === "buy" ? BigInt(plan.amountIn) : 0n };
    }
    swap = await sendTx(env, chainKey, wallet, req, "swap", o);
    setStatus(o, "submitted", "Swap sent: " + swap.hash);
    await saveOrder(env, o);
  }
  if (swap.status === "sent") {
    const r = await waitReceipt(env, chainKey, swap.hash, swapWait);
    if (!r) { await saveOrder(env, o); return o; }
    applyReceipt(o, swap, r, wallet);
    if (swap.status === "confirmed") { setStatus(o, "confirmed", o.side === "buy" ? `Received ${o.filledQty} ${o.symbol}` : `Received ${o.filledNative} ${ch.native}`); await updatePosition(env, o); }
    else setStatus(o, "failed", "Swap transaction reverted (price moved past slippage?)");
    await saveOrder(env, o);
  }
  return o;
}

/* ------------------------------ THORChain BTC buys ------------------------------ */
// Settles a THORChain order: deposit receipt on BSC/ETH, then THORChain's outbound BTC to the locked bc1 address.
// Never signs or broadcasts anything (safe to call any number of times).
async function settleThor(env, o, waitMs = 0) {
  const dep = (o.txs || []).find((x) => x.kind === "thor_deposit");
  if (!dep) return o;
  if (dep.status === "sent") {
    const r = waitMs > 0 ? await waitReceipt(env, o.chain, dep.hash, waitMs) : await rpc(o.chain, "eth_getTransactionReceipt", [dep.hash]).catch(() => null);
    if (r) {
      dep.status = BigInt(r.status) === 1n ? "confirmed" : "reverted";
      dep.blockNumber = Number(BigInt(r.blockNumber)); dep.gasUsed = BigInt(r.gasUsed).toString();
      if (dep.status === "confirmed") setStatus(o, "swapping", `Deposit confirmed on ${THOR_CHAINS[o.chain].label}. THORChain is swapping to BTC.`);
      else setStatus(o, "failed", "THORChain deposit transaction reverted (nothing was swapped)");
    }
  }
  if (o.status === "swapping") {
    const t = await thorTxStatus(dep.hash, o.to);
    o.thor = { ...(o.thor || {}), stage: t.stage, checkedAt: new Date().toISOString() };
    if (t.stage === "done") {
      o.filledQty = t.btcSats ? t.btcSats / 1e8 : o.filledQty;
      o.txs = [...o.txs.filter((x) => x.kind !== "btc_out"), { kind: "btc_out", chain: "bitcoin", hash: t.btcTxid, status: "confirmed", explorer: MEMPOOL_TX + t.btcTxid, at: new Date().toISOString() }];
      setStatus(o, "confirmed", `Received ${o.filledQty} BTC in your Bitcoin wallet`);
    } else if (t.stage === "refunded") setStatus(o, "refunded", t.message);
    else if (t.message && o.message !== t.message) o.message = t.message;
  }
  return o;
}

async function executeThor(env, cfg, o, list, viaWeb) {
  const lockKey = "wallet:exec:" + o.id;
  if ((o.txs || []).some((x) => x.kind === "thor_deposit")) {
    // Deposit already signed once: never re-plan or re-sign; only settle.
    await settleThor(env, o); await saveOrder(env, o);
    return [{ ok: true, idempotent: true, order: o }, 200];
  }
  if (o.status !== "awaiting_approval" && o.status !== "approved") return [{ error: "not_executable", status: o.status }, 409];
  if (viaWeb) {
    const ap = await approvalStatus("wallet", o);
    if (!ap.valid) return [{ error: "approval_invalid", reason: ap.reason }, 403];
  }
  if (await env.OTP_KV.get(lockKey)) return [{ error: "in_progress" }, 409];
  await env.OTP_KV.put(lockKey, "1", { expirationTtl: 90 });
  try {
    const dest = await btcDestination(env);
    const pr = await planThor(env, cfg, o, list, { checkVault: true });
    const ref = (o.thor && o.thor.approvedQuote) || (o.thor && o.thor.createdQuote);
    const problems = [...pr.problems];
    if (dest.error || dest.address !== o.to) problems.push({ error: "btc_destination_changed" });
    if (pr.ok || pr.plan.expectedOutSats) problems.push(...compareToApproved(pr.plan, ref));
    if (problems.length) {
      setStatus(o, "rejected", "Pre-check failed: " + [...new Set(problems.map((p) => p.error))].join(", "));
      await saveOrder(env, o);
      return [{ error: "precheck_failed", problems, order: o }, 400];
    }
    const plan = pr.plan;
    o.plan = plan; o.usdEstimate = plan.usdEstimate; o.quote = plan.quote; o.gasEstimate = plan.gasEstimate;
    o.executedAt = new Date().toISOString();
    markApprovalUsed(o, "execute");
    setStatus(o, "executing", viaWeb ? "Approved on the website (2FA)" : "Approved in chat");
    await saveOrder(env, o);
    const wallet = getAddress(cfg.address);
    const expiry = Math.min(Math.floor(Date.now() / 1000) + 600, plan.quoteExpiry || Infinity);
    const data = thorRouterData(plan.vault, BigInt(plan.amountWei), plan.memoWithLimit, BigInt(expiry));
    const dep = await sendTx(env, o.chain, wallet, { to: getAddress(plan.router), data, value: BigInt(plan.amountWei) }, "thor_deposit", o);
    setStatus(o, "submitted", "THORChain deposit sent: " + dep.hash);
    await saveOrder(env, o);
    await settleThor(env, o, Number(env.WALLET_SWAP_WAIT_MS) || 20000);
    await saveOrder(env, o);
    return [{ ok: true, order: o }, 200];
  } catch (e) {
    const msg = String((e && e.message) || e).slice(0, 200);
    const sent = (o.txs || []).some((x) => x.kind === "thor_deposit" && (x.status === "sent" || x.status === "confirmed"));
    if (!sent) setStatus(o, "failed", msg); else o.message = msg;
    await saveOrder(env, o);
    return [{ error: "execute_failed", message: msg, order: o }, 502];
  } finally { await env.OTP_KV.delete(lockKey); }
}

// XRP send with the per-order KV lock. Used by POST /bot/wallet/execute and right after a website 2FA approval (approvals.js).
export async function runXrpSend(env, cfg, o, list, viaWeb) {
  const lockKey = "wallet:exec:" + o.id;
  if (await env.OTP_KV.get(lockKey)) return [{ error: "in_progress", message: "This send is already being processed.", order: o }, 409];
  await env.OTP_KV.put(lockKey, "1", { expirationTtl: 90 });
  try { return await executeXrpSend(env, cfg, o, list, viaWeb); }
  catch (e) { return [{ error: "execute_failed", message: "Something went wrong before the send was signed. Nothing was sent. Try again.", detail: String((e && e.message) || e).slice(0, 120), order: o }, 502]; }
  finally { await env.OTP_KV.delete(lockKey); }
}
// Website-approved XRP send: run it now so the dashboard shows the result (approved, sending, done with TXID, or why it failed).
export async function runApprovedXrpSend(env, id) {
  const cfg = await loadConfig(env);
  const list = await loadList(env);
  const o = list.find((x) => x.id === id);
  if (!o || !isXrpSend(o)) return { id, error: "not_found" };
  const [res, st] = await runXrpSend(env, cfg, o, list, true);
  const ord = res.order || o;
  return { id, ok: !!res.ok, httpStatus: st, status: ord.status, message: res.message || ord.message || null, error: res.error || null, txid: res.txid || (ord.xrp && ord.xrp.hash) || null, order: ord };
}

/* ------------------------------ routes ------------------------------ */
export function createWallet({ json, rateLimit }) {
  async function create(env, body, source, ctx, cors) {
    const cfg = await loadConfig(env);
    const solSend = body && String(body.side || "").toLowerCase() === "send" && String(body.chain || "").toLowerCase() === "solana";
    const xrpSend = body && String(body.side || "").toLowerCase() === "send" && String(body.chain || "").toLowerCase() === "xrpl";
    const tonBuy = body && body.kind === "stonfi";
    const setup = tonBuy ? tonBuyState(env) : solSend ? await solSendSetup(env, cfg) : xrpSend ? await xrpSendSetup(env) : setupState(env, cfg);
    if (!setup.ready) return json({ error: tonBuy ? "ton_key_missing" : solSend ? "sol_send_not_set_up" : xrpSend ? "xrp_key_missing" : "wallet_not_set_up", setup, message: setup.message || undefined }, 409, cors);
    const v = xrpSend ? await validateXrpSendOrder(env, body) : validateWalletOrder(body, cfg);
    if (v.error) return json(v, 400, cors);
    const list = await loadList(env);
    if (list.filter((o) => o.status === "awaiting_approval").length >= 10) return json({ error: "too_many_pending" }, 429, cors);
    const now = new Date().toISOString();
    const o = { id: newId(), venue: "hot_wallet", source, createdAt: now, updatedAt: now, assetClass: "crypto", orderType: "market", ...v.order, status: "awaiting_approval", history: [{ status: "awaiting_approval", at: now }], txs: [] };
    if (o.kind === "thorchain") {
      const dest = await btcDestination(env);                       // server-side only; the client can't pick the BTC address
      if (dest.error) return json({ error: dest.error }, 409, cors);
      o.to = dest.address;
    }
    let pr;
    try { pr = o.kind === "stonfi" ? await planTonBuy(env, cfg, o, spentToday(list), fetch, { allowCached: true }) : o.kind === "thorchain" ? await planThor(env, cfg, o, list) : o.side === "send" ? await planSend(env, cfg, o, list) : await planTrade(env, cfg, o, list); } catch (e) { return json({ error: "quote_unavailable" }, 502, cors); }
    if (!pr.ok) return json({ error: pr.problems[0].error, problems: pr.problems, quote: pr.plan.quote, gasEstimate: pr.plan.gasEstimate, ...(pr.problems.every((p) => p.error === "ton_balance_unavailable") ? { retryable: true } : {}) }, pr.problems.every((p) => p.error === "ton_balance_unavailable") ? 503 : 400, cors);
    o.usdEstimate = pr.plan.usdEstimate; o.quote = pr.plan.quote; o.gasEstimate = pr.plan.gasEstimate;
    if (o.kind === "thorchain") o.thor = { createdQuote: thorSnap(pr.plan), links: null };
    if (o.kind === "stonfi") { o.stonfi = { createdQuote: tonSnap(pr.plan) }; o.warnings = pr.plan.warnings; }
    if (o.side === "send") {
      const prot = await loadProtect(env);
      const rolling = round(rollingSendUsd(list) + o.usdEstimate, 2);
      if (rolling > prot.thresholdUsd) o.hold = { until: new Date(Date.now() + prot.delayHours * 3600 * 1000).toISOString(), delayHours: prot.delayHours, thresholdUsd: prot.thresholdUsd, rollingUsd: rolling, reason: "daily_threshold" };
    }
    list.unshift(o);
    await saveList(env, list);
    if (source === "dashboard" && env.DAP_ORDER_WEBHOOK_URL) {
      // Same signed order webhook and shape as Robinhood orders, plus venue/chain/gas fields.
      const p = postSignedWebhook(env, {
        event: "order.created", orderId: o.id, source, venue: "hot_wallet", chain: o.chain, assetClass: "crypto",
        side: o.side, kind: o.kind || null, to: o.to || null, hold: o.hold || null, symbol: o.symbol, amount: o.amount, amountType: o.amountType,
        amountUsd: o.usdEstimate, quantity: o.amountType === "coins" ? o.amount : null,
        orderType: "market", limitPrice: null, rationale: o.note || "", runId: null, model: null, timeInForce: null,
        quote: o.quote, gasEstimate: o.gasEstimate, status: o.status, createdAt: o.createdAt,
      }).then(async (st) => { const l = await loadList(env); const x = l.find((y) => y.id === o.id); if (x) { x.webhook = { at: new Date().toISOString(), status: st }; await saveList(env, l); } return st; }).catch(() => 0);
      if (ctx && ctx.waitUntil) ctx.waitUntil(p); else await p;
    }
    return json({ ok: true, order: o }, 201, cors);
  }

  async function listRoute(env, status, cors) {
    let l = await loadList(env);
    if (status) { const want = String(status).split(","); l = l.filter((o) => want.includes(o.status)); }
    return json({ orders: l.slice(0, 50) }, 200, cors);
  }

  async function precheck(env, id, cors) {
    const cfg = await loadConfig(env);
    const list = await loadList(env);
    const o = list.find((x) => x.id === id);
    if (!o) return json({ error: "not_found" }, 404, cors);
    if (o.kind === "stonfi") {
      const pr = await planTonBuy(env, cfg, o, spentToday(list));
      pr.problems.push(...compareTonQuote(pr.plan, o.stonfi && (o.stonfi.approvedQuote || o.stonfi.createdQuote)));
      const st = tonBuyState(env);
      if (!st.ready) pr.problems.push({ error: "ton_key_missing", message: st.message });
      return json({ ok: pr.problems.length === 0, order: o, problems: pr.problems, quote: pr.plan.quote, gasEstimate: pr.plan.gasEstimate, warnings: pr.plan.warnings, usdEstimate: pr.plan.usdEstimate, balances: pr.plan.balances, caps: { maxTradeUsd: cfg.maxTradeUsd, maxDailyUsd: cfg.maxDailyUsd, spentTodayUsd: spentToday(list) } }, 200, cors);
    }
    const setup = o.side === "send" && o.chain === "solana" ? await solSendSetup(env, cfg) : isXrpSend(o) ? await xrpSendSetup(env) : setupState(env, cfg);
    if (!setup.ready) return json({ error: isXrpSend(o) ? "xrp_key_missing" : "wallet_not_set_up", setup, message: setup.message || undefined }, 409, cors);
    const pr = o.kind === "thorchain" ? await planThor(env, cfg, o, list, { checkVault: true }) : o.side === "send" ? await planSend(env, cfg, o, list) : await planTrade(env, cfg, o, list);
    if (o.kind === "thorchain" && pr.plan && pr.plan.expectedOutSats) pr.problems.push(...compareToApproved(pr.plan, (o.thor && o.thor.approvedQuote) || (o.thor && o.thor.createdQuote)));
    if (o.kind === "thorchain") pr.ok = pr.problems.length === 0;
    return json({ ok: pr.ok, order: o, problems: pr.problems, quote: pr.plan.quote, gasEstimate: pr.plan.gasEstimate, usdEstimate: pr.plan.usdEstimate, balances: pr.plan.balances, caps: { maxTradeUsd: cfg.maxTradeUsd, maxDailyUsd: cfg.maxDailyUsd, spentTodayUsd: spentToday(list) } }, 200, cors);
  }

  async function execute(env, body, cors) {
    const id = String((body && body.orderId) || "");
    if (!id) return json({ error: "missing_order_id" }, 400, cors);
    // Two approval paths: Bradley's yes in the Grok Bot chat, or a website approval (owner 2FA code) that is still valid for these exact fields.
    const viaWeb = body.confirm === "approved_on_website";
    if (body.confirm !== "approved_in_chat" && !viaWeb) return json({ error: "confirm_required", hint: "send confirm:\"approved_in_chat\" only after Bradley said yes in chat, or confirm:\"approved_on_website\" for a valid website approval" }, 400, cors);
    const cfg = await loadConfig(env);
    const list = await loadList(env);
    const o = list.find((x) => x.id === id);
    if (!o) return setupState(env, cfg).ready ? json({ error: "not_found" }, 404, cors) : json({ error: "wallet_not_set_up", setup: setupState(env, cfg) }, 409, cors);
    if (o.kind === "stonfi") {
      // $MISSION buy on STON.fi: approval, caps, TON reserve, pinned router/pool, fresh-quote check, key-address match, KV lock — all in tonswap.js.
      const [res, st] = await executeTonBuy(env, cfg, o, list, viaWeb, { saveOrder, setStatus, spentToday, approvalStatus, markApprovalUsed, scheduleRetry: (ord, at, kind) => scheduleTonRetry(env, ord.id, at, kind) });
      return json(res, st, cors);
    }
    if (o.side === "send" && o.chain === "solana") {
      // Solana sends: every guard (approval, caps, allowlist + 48h, protection hold, SOL reserve, key match, single execution) in solsend.js.
      const lockKey = "wallet:exec:" + id;
      if (await env.OTP_KV.get(lockKey)) return json({ error: "in_progress", order: o }, 409, cors);
      await env.OTP_KV.put(lockKey, "1", { expirationTtl: 90 });
      try { const [res, st] = await executeSolSend(env, cfg, o, list, viaWeb); return json(res, st, cors); }
      catch (e) { return json({ error: "execute_failed", message: String((e && e.message) || e).slice(0, 160), order: o }, 502, cors); }
      finally { await env.OTP_KV.delete(lockKey); }
    }
    if (isXrpSend(o)) {
      // XRP sends: every guard (approval, caps, allowlist + 48h or the XRP Vault, protection hold, XRPL reserve, key-address match, single execution) in xrpsend.js.
      const [res, st] = await runXrpSend(env, cfg, o, list, viaWeb);
      return json(res, st, cors);
    }
    const setup = setupState(env, cfg);
    if (!setup.ready) return json({ error: "wallet_not_set_up", setup }, 409, cors);
    if (o.kind === "thorchain") {
      if (o.status === "confirmed" || o.status === "failed" || o.status === "refunded") return json({ ok: o.status === "confirmed", idempotent: true, order: o }, 200, cors);
      const [res, st] = await executeThor(env, cfg, o, list, viaWeb);
      return json(res, st, cors);
    }
    if (o.side === "send" && holdActive(o)) return json({ error: "transfer_hold_active", until: o.hold.until, order: o }, 423, cors);
    if (o.side === "send") return json({ error: "send_execution_not_enabled", hint: "EVM send requests are request-only: this Worker has no EVM transfer signing path.", order: o }, 501, cors);
    if (o.status === "confirmed" || o.status === "failed") return json({ ok: o.status === "confirmed", idempotent: true, order: o }, 200, cors);
    const lockKey = "wallet:exec:" + id;
    if (ACTIVE.includes(o.status)) {
      // Already executed once: never re-plan or re-sign a sent tx; just move it forward.
      if (await env.OTP_KV.get(lockKey)) return json({ error: "in_progress", order: o }, 409, cors);
      await env.OTP_KV.put(lockKey, "1", { expirationTtl: 90 });
      try { const r = await advance(env, cfg, o); return json({ ok: true, idempotent: true, order: r }, 200, cors); }
      catch (e) { setStatus(o, o.status, String(e.message || e).slice(0, 200)); await saveOrder(env, o); return json({ error: "execute_failed", message: o.message, order: o }, 502, cors); }
      finally { await env.OTP_KV.delete(lockKey); }
    }
    if (o.status !== "awaiting_approval" && o.status !== "approved") return json({ error: "not_executable", status: o.status }, 409, cors);
    if (viaWeb) {
      const ap = await approvalStatus("wallet", o);
      if (!ap.valid) return json({ error: "approval_invalid", reason: ap.reason }, 403, cors);
    }
    if (await env.OTP_KV.get(lockKey)) return json({ error: "in_progress" }, 409, cors);
    await env.OTP_KV.put(lockKey, "1", { expirationTtl: 90 });
    try {
      const pr = await planTrade(env, cfg, o, list);
      if (!pr.ok) {
        setStatus(o, "rejected", "Pre-check failed: " + pr.problems.map((p) => p.error).join(", "));
        await saveOrder(env, o);
        return json({ error: "precheck_failed", problems: pr.problems, order: o }, 400, cors);
      }
      o.plan = pr.plan; o.usdEstimate = pr.plan.usdEstimate; o.quote = pr.plan.quote; o.gasEstimate = pr.plan.gasEstimate;
      o.executedAt = new Date().toISOString();
      markApprovalUsed(o, "execute");
      setStatus(o, "executing", viaWeb ? "Approved on the website (2FA)" : "Approved in chat");
      await saveOrder(env, o);
      const r = await advance(env, cfg, o);
      return json({ ok: true, order: r }, 200, cors);
    } catch (e) {
      const msg = String(e.message || e).slice(0, 200);
      // Nothing broadcast yet -> failed. A sent tx stays active so /check can still settle it.
      const sent = (o.txs || []).some((x) => x.status === "sent" || x.status === "confirmed");
      if (!sent) setStatus(o, "failed", msg); else o.message = msg;
      await saveOrder(env, o);
      return json({ error: "execute_failed", message: msg, order: o }, 502, cors);
    } finally { await env.OTP_KV.delete(lockKey); }
  }

  async function check(env, id, cors) {
    const cfg = await loadConfig(env);
    const list = await loadList(env);
    const o = list.find((x) => x.id === id);
    if (!o) return json({ error: "not_found" }, 404, cors);
    if (o.side === "send" && o.chain === "solana") return json({ ok: true, order: await checkSolSend(env, o) }, 200, cors);
    if (isXrpSend(o)) {
      const lockKey = "wallet:exec:" + o.id;
      if (await env.OTP_KV.get(lockKey)) return json({ ok: true, order: o, busy: true }, 200, cors);
      return json({ ok: true, order: await checkXrpSend(env, o) }, 200, cors);
    }
    if (o.kind === "stonfi" && (o.status === "checking" || o.status === "unconfirmed")) {   // chain reads only; never signs or sends
      await checkTonBroadcast(env, o, { saveOrder, setStatus, spentToday, approvalStatus, markApprovalUsed, scheduleRetry: (ord, at, kind) => scheduleTonRetry(env, ord.id, at, kind) });
      return json({ ok: true, order: o }, 200, cors);
    }
    if (o.kind === "stonfi") return json({ ok: true, order: await settleTonBuy(o, { saveOrder, setStatus }, env) }, 200, cors);
    if (o.kind === "thorchain") {
      if (ACTIVE.includes(o.status)) { await settleThor(env, o); await saveOrder(env, o); }
      return json({ ok: true, order: o }, 200, cors);
    }
    if (!ACTIVE.includes(o.status) || !cfg.address) return json({ ok: true, order: o }, 200, cors);
    const wallet = getAddress(cfg.address);
    for (const rec of o.txs || []) {
      if (rec.status !== "sent") continue;
      const r = await rpc(rec.chain, "eth_getTransactionReceipt", [rec.hash]).catch(() => null);
      if (r) applyReceipt(o, rec, r, wallet);
    }
    const swap = (o.txs || []).find((x) => x.kind === "swap");
    if (swap && swap.status === "confirmed" && o.status !== "confirmed") { setStatus(o, "confirmed", o.side === "buy" ? `Received ${o.filledQty} ${o.symbol}` : `Received ${o.filledNative} ${CHAINS[o.chain].native}`); await updatePosition(env, o); }
    else if (swap && swap.status === "reverted") setStatus(o, "failed", "Swap transaction reverted");
    else if ((o.txs || []).some((x) => x.kind === "approve" && x.status === "reverted")) setStatus(o, "failed", "Approve transaction reverted");
    await saveOrder(env, o);
    return json({ ok: true, order: o, next: o.status === "approving" ? "approve confirmed: call execute again to send the swap" : null }, 200, cors);
  }

  async function setOrderStatus(env, id, body, cors, allowed) {
    const status = String((body && body.status) || "").toLowerCase();
    if (!allowed.includes(status)) return json({ error: "invalid_status", allowed }, 400, cors);
    const list = await loadList(env);
    const o = list.find((x) => x.id === id);
    if (!o) return json({ error: "not_found" }, 404, cors);
    if (o.status !== "awaiting_approval" && o.status !== "approved") return json({ error: "not_changeable", status: o.status }, 409, cors);
    if (status === "approved" && holdActive(o)) return json({ error: "transfer_hold_active", until: o.hold.until }, 423, cors);
    setStatus(o, status, body && body.message);
    await saveList(env, list);
    return json({ ok: true, order: o }, 200, cors);
  }

  async function setConfig(env, body, cors) {
    const cfg = await loadConfig(env);
    const b = body || {};
    if (b.address !== undefined) {
      if (b.address === null || b.address === "") cfg.address = null;
      else {
        let a;
        try { a = getAddress(String(b.address).trim()); } catch { return json({ error: "invalid_address" }, 400, cors); }
        if (/^0x0{40}$/i.test(a)) return json({ error: "invalid_address" }, 400, cors);
        cfg.address = a;
      }
    }
    if (b.solAddress !== undefined || b.solanaAddress !== undefined) {
      const raw = b.solAddress !== undefined ? b.solAddress : b.solanaAddress;
      if (raw === null || raw === "") cfg.solAddress = null;
      else {
        const a = normalizeSolAddress(raw);
        if (!a) return json({ error: "invalid_sol_address" }, 400, cors);
        cfg.solAddress = a;
      }
    }
    const num = (k, lo, hi) => {
      if (b[k] === undefined) return null;
      const n = Number(b[k]);
      if (!Number.isFinite(n) || n < lo || n > hi) return { error: "invalid_" + k, min: lo, max: hi };
      cfg[k] = n; return null;
    };
    for (const [k, lo, hi] of [["maxTradeUsd", 1, HARD.maxTradeUsd], ["maxDailyUsd", 1, HARD.maxDailyUsd], ["slippagePct", 0.1, HARD.slippagePct], ["gasReserveBnb", 0, 1], ["gasReserveEth", 0, 1], ["gasReserveBase", 0, 1]]) {
      const e = num(k, lo, hi); if (e) return json(e, 400, cors);
    }
    if (cfg.maxTradeUsd > cfg.maxDailyUsd) return json({ error: "trade_cap_above_daily_cap" }, 400, cors);
    if (b.costBasisUsd && typeof b.costBasisUsd === "object") {
      for (const [s, v] of Object.entries(b.costBasisUsd)) {
        if (!TOKENS[s]) return json({ error: "invalid_symbol", symbol: s }, 400, cors);
        if (v === null) delete cfg.costBasisUsd[s];
        else if (Number.isFinite(Number(v)) && Number(v) >= 0) cfg.costBasisUsd[s] = Number(v);
        else return json({ error: "invalid_cost_basis", symbol: s }, 400, cors);
      }
    }
    cfg.updatedAt = new Date().toISOString();
    await env.OTP_KV.put(CFG_KEY, JSON.stringify(cfg));
    memo.clear();
    return json({ ok: true, config: cfg, setup: setupState(env, cfg) }, 200, cors);
  }

  async function security(request, url, env, cors, auth) {
    const path = url.pathname;
    if (path === "/bot/wallet/security" && request.method === "GET") {
      if (!(await auth.bot(request))) return json({ error: "unauthorized" }, 401, cors);
      return json(await securityState(env), 200, cors);
    }
    const m = /^\/wallet\/security\/(state|allow\/add|allow\/remove|allow\/edit|robinhood\/sms|robinhood\/email|robinhood\/add|protect|protect\/cancel)\/?$/.exec(path);
    if (!m || request.method !== "POST") return json({ error: "not_found" }, 404, cors);
    const a = await auth.user(request);
    if (a.response) return a.response;
    let body = {};
    try { body = await request.json(); } catch { body = {}; }
    const act = m[1];
    const rhInfo = async () => { try { return auth.rhStatus ? await auth.rhStatus(a.payload) : { smsReady: false, totpReady: false, emailReady: false, phone: "", email: "" }; } catch { return { smsReady: false, totpReady: false, emailReady: false, phone: "", email: "" }; } };
    if (act === "state") return json({ ...(await securityState(env)), robinhood: await rhInfo() }, 200, cors);
    if (!(await rateLimit(env, "wallet-sec:" + a.payload.sub, 30, 3600))) return json({ error: "rate_limited" }, 429, cors);
    const now = Date.now();
    // Robinhood MCP deposit addresses: owner authenticator code AND a text-message code. Checked here, on the server.
    if (act === "robinhood/sms" || act === "robinhood/email") {
      if (!auth.rhCode) return json({ error: act === "robinhood/sms" ? "sms_not_configured" : "email_not_configured" }, 503, cors);
      return auth.rhCode(a.payload, act === "robinhood/sms" ? "sms" : "email");
    }
    if (act === "robinhood/add") {
      if (!auth.all) return json({ error: "totp_not_configured" }, 503, cors);
      const label = String(body.label || ROBINHOOD_MCP_LABEL).replace(/[\u0000-\u001f<>]/g, " ").trim().slice(0, 40) || ROBINHOOD_MCP_LABEL;
      if (body.confirmOwnAccount !== true) return json({ error: "own_account_required" }, 400, cors);
      const cfg = await loadConfig(env);
      const parsed = parseAllowAddress(body.chain, body.address, cfg);   // validates (and rejects the wrong network) before any code is spent
      if (parsed.error) return json({ error: parsed.error, allowed: parsed.allowed }, 400, cors);
      const pre = await loadAllow(env);
      if (findOnChain(pre, parsed.chain, parsed.address)) return json({ error: "already_allowlisted" }, 409, cors);
      if (pre.length >= MAX_ALLOW) return json({ error: "allowlist_full", max: MAX_ALLOW }, 409, cors);
      const both = await auth.all(a.payload, body);
      if (both.response) return both.response;
      const list = await loadAllow(env);                                  // re-read: the codes took a moment
      if (findOnChain(list, parsed.chain, parsed.address)) return json({ error: "already_allowlisted" }, 409, cors);
      const at = new Date().toISOString();
      const entry = { id: "al_" + newId().slice(3), label, chain: parsed.chain, address: parsed.address, addedAt: at, destination: ROBINHOOD_DEST, instant: true, factors: { totp: true, sms: true, email: true }, approvedAt: at, confirmOwnAccount: true };
      list.push(entry);
      await env.OTP_KV.put(ALLOW_KEY, JSON.stringify(list));
      return json({ ok: true, added: entry.id, ...(await securityState(env)), robinhood: await rhInfo(), ...(both.sess || {}) }, 200, cors);
    }
    const f = await auth.fresh(request, a.payload, body);
    if (f.response) return f.response;
    const sess = f.sess || {};
    const reply = async (extra) => json({ ok: true, ...extra, ...(await securityState(env)), robinhood: await rhInfo(), ...sess }, 200, cors);
    if ((act === "allow/add" || act === "allow/edit") && body.destination !== undefined && String(body.destination || "").trim() !== "") return json({ error: "robinhood_add_separate" }, 400, cors);
    if (act === "allow/add") {
      const label = String(body.label || "").replace(/[\u0000-\u001f<>]/g, " ").trim().slice(0, 40);
      if (!label) return json({ error: "label_required" }, 400, cors);
      const chain = String(body.chain || "").toLowerCase();
      if (chain === "solana") {
        const cfg = await loadConfig(env);
        const rcp = parseSolRecipient(body.address, cfg.solAddress);
        if (rcp.error) return json({ error: rcp.error === "wrong_network_address" ? "wrong_network_address_sol" : rcp.error }, 400, cors);
        const list = await loadAllow(env);
        if (findSolAllowed(list, rcp.address)) return json({ error: "already_allowlisted" }, 409, cors);
        if (list.length >= MAX_ALLOW) return json({ error: "allowlist_full", max: MAX_ALLOW }, 409, cors);
        const entry = { id: "al_" + newId().slice(3), label, chain, address: rcp.address, addedAt: new Date(now).toISOString() };
        list.push(entry);
        await env.OTP_KV.put(ALLOW_KEY, JSON.stringify(list));
        return reply({ added: entry.id });
      }
      if (chain === "xrpl") {
        const c = await classifyXrpAddress(body.address);
        if (c.error) return json({ error: c.error }, 400, cors);
        if (c.address === XRP_HOT_ADDRESS) return json({ error: "recipient_is_wallet" }, 400, cors);
        const list = await loadAllow(env);
        if (findXrpAllowed(list, c.address)) return json({ error: "already_allowlisted" }, 409, cors);
        if (list.length >= MAX_ALLOW) return json({ error: "allowlist_full", max: MAX_ALLOW }, 409, cors);
        const entry = { id: "al_" + newId().slice(3), label, chain, address: c.address, addedAt: new Date(now).toISOString() };   // normal 48h hold
        list.push(entry);
        await env.OTP_KV.put(ALLOW_KEY, JSON.stringify(list));
        return reply({ added: entry.id });
      }
      if (!SEND_CHAINS.includes(chain)) return json({ error: "invalid_chain", allowed: [...SEND_CHAINS, "solana", "xrpl"] }, 400, cors);
      const rcp = parseRecipient(body.address);
      if (rcp.error) return json({ error: rcp.error }, 400, cors);
      const cfg = await loadConfig(env);
      if (cfg.address && lc(rcp.address) === lc(cfg.address)) return json({ error: "recipient_is_wallet" }, 400, cors);
      const blocked = [CHAINS[chain].router, CHAINS[chain].wrapped, ...Object.values(TOKENS).map((t) => t.addrs && t.addrs[chain]).filter(Boolean)].map(lc);
      if (blocked.includes(lc(rcp.address))) return json({ error: "recipient_is_contract" }, 400, cors);
      const list = await loadAllow(env);
      if (findAllowed(list, chain, rcp.address)) return json({ error: "already_allowlisted" }, 409, cors);
      if (list.length >= MAX_ALLOW) return json({ error: "allowlist_full", max: MAX_ALLOW }, 409, cors);
      const entry = { id: "al_" + newId().slice(3), label, chain, address: rcp.address, addedAt: new Date(now).toISOString() };
      list.push(entry);
      await env.OTP_KV.put(ALLOW_KEY, JSON.stringify(list));
      return reply({ added: entry.id });
    }
    if (act === "allow/edit") {
      const id = String(body.id || "");
      const list = await loadAllow(env);
      const i = list.findIndex((e) => e.id === id);
      if (i < 0) return json({ error: "not_found" }, 404, cors);
      const cur = list[i];
      const label = body.label !== undefined ? String(body.label || "").replace(/[\u0000-\u001f<>]/g, " ").trim().slice(0, 40) : cur.label;
      if (!label) return json({ error: "label_required" }, 400, cors);
      const chain = body.chain !== undefined ? String(body.chain || "").toLowerCase() : cur.chain;
      let address = cur.address;
      if (body.address !== undefined || body.chain !== undefined) {
        if (chain === "solana") {
          const cfg = await loadConfig(env);
          const rcp = parseSolRecipient(body.address !== undefined ? body.address : cur.address, cfg.solAddress);
          if (rcp.error) return json({ error: rcp.error === "wrong_network_address" ? "wrong_network_address_sol" : rcp.error }, 400, cors);
          address = rcp.address;
        } else if (chain === "xrpl") {
          const c = await classifyXrpAddress(body.address !== undefined ? body.address : cur.address);
          if (c.error) return json({ error: c.error }, 400, cors);
          if (c.address === XRP_HOT_ADDRESS) return json({ error: "recipient_is_wallet" }, 400, cors);
          address = c.address;
        } else {
          if (!SEND_CHAINS.includes(chain)) return json({ error: "invalid_chain", allowed: [...SEND_CHAINS, "solana"] }, 400, cors);
          const rcp = parseRecipient(body.address !== undefined ? body.address : cur.address);
          if (rcp.error) return json({ error: rcp.error }, 400, cors);
          const cfg = await loadConfig(env);
          if (cfg.address && lc(rcp.address) === lc(cfg.address)) return json({ error: "recipient_is_wallet" }, 400, cors);
          const blocked = [CHAINS[chain].router, CHAINS[chain].wrapped, ...Object.values(TOKENS).map((t) => t.addrs && t.addrs[chain]).filter(Boolean)].map(lc);
          if (blocked.includes(lc(rcp.address))) return json({ error: "recipient_is_contract" }, 400, cors);
          address = rcp.address;
        }
      }
      const addressChanged = chain !== cur.chain || address !== cur.address;
      // A Robinhood (instant) entry's address is locked: a different address is a NEW entry that needs both factors again.
      if (addressChanged && isInstantEntry(cur)) return json({ error: "robinhood_address_locked" }, 400, cors);
      if (!addressChanged) {
        cur.label = label;                                                // label only: the entry, its id and its hold are unchanged
        await env.OTP_KV.put(ALLOW_KEY, JSON.stringify(list));
        return reply({ updated: id, holdUnchanged: true });
      }
      const dup = findOnChain(list, chain, address);
      if (dup && dup.id !== cur.id) return json({ error: "already_allowlisted" }, 409, cors);
      const entry = { id: "al_" + newId().slice(3), label, chain, address, addedAt: new Date(now).toISOString() };   // new entry, new 48h hold, never instant
      list.splice(i, 1);
      list.push(entry);
      await env.OTP_KV.put(ALLOW_KEY, JSON.stringify(list));
      return reply({ added: entry.id, replaced: id, holdReset: true });
    }
    if (act === "allow/remove") {
      const id = String(body.id || "");
      const list = await loadAllow(env);
      const next = list.filter((e) => e.id !== id);
      if (next.length === list.length) return json({ error: "not_found" }, 404, cors);
      await env.OTP_KV.put(ALLOW_KEY, JSON.stringify(next));      // removal is immediate
      return reply({ removed: id });
    }
    if (act === "protect") {
      const req = {};
      if (body.thresholdUsd !== undefined) {
        const n = Number(body.thresholdUsd);
        if (!Number.isFinite(n) || n < 1 || n > 1000000) return json({ error: "invalid_threshold", min: 1, max: 1000000 }, 400, cors);
        req.thresholdUsd = Math.round(n * 100) / 100;
      }
      if (body.delayHours !== undefined) {
        const n = Number(body.delayHours);
        if (!PROTECT_DELAYS.includes(n)) return json({ error: "invalid_delay", allowed: PROTECT_DELAYS }, 400, cors);
        req.delayHours = n;
      }
      if (req.thresholdUsd === undefined && req.delayHours === undefined) return json({ error: "nothing_to_change" }, 400, cors);
      const cur = await loadProtect(env, now);
      const next = changeProtect(cur, req, now);
      await env.OTP_KV.put(PROTECT_KEY, JSON.stringify(next));
      return reply({});
    }
    if (act === "protect/cancel") {
      const cur = await loadProtect(env, now);
      cur.pending = {};
      await env.OTP_KV.put(PROTECT_KEY, JSON.stringify(cur));
      return reply({});
    }
    return json({ error: "not_found" }, 404, cors);
  }

  // Read-only diagnostic for Solana RPC reachability from the Worker (bot auth only). Public data only.
  async function solDiag(env, cors, extra) {
    const cfg = await loadConfig(env);
    const owner = normalizeSolAddress(cfg.solAddress);
    if (!owner) return json({ error: "no_sol_address" }, 400, cors);
    const mint = TOKENS.USDAILY.solana;
    const ata = await associatedTokenAddress(owner, mint, SPL_TOKEN);
    const calls = [
      ["getBalance", [owner, { commitment: "confirmed" }]],
      ["getAccountInfo", [ata, { encoding: "base64", commitment: "confirmed" }]],
      ["getTokenAccountBalance", [ata, { commitment: "confirmed" }]],
      ["getTokenAccountsByOwner", [owner, { mint }, { encoding: "jsonParsed", commitment: "confirmed" }]],
      ["getSignaturesForAddress", [ata, { limit: 12 }]],
      ["getSignaturesForAddress", [owner, { limit: 12 }]],
    ];
    const urls = [...new Set([...SOL_RPCS, ...(extra || [])])];
    const out = [];
    await Promise.all(urls.map(async (url) => { for (const [method, params] of calls) {
      const t0 = Date.now();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 9000);
      let row = { url: url.replace(/^https:\/\//, ""), method, ms: 0 };
      try {
        const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: ctrl.signal });
        const text = await r.text();
        row.http = r.status; row.bytes = text.length;
        try {
          const d = JSON.parse(text);
          if (d.error) row.error = String(d.error.message || d.error.code).slice(0, 120);
          else row.ok = true;
          const v = d.result && (d.result.value !== undefined ? d.result.value : d.result);
          if (Array.isArray(v)) row.n = v.length;
          if (method === "getTokenAccountBalance" && v) row.amount = v.amount;
        } catch { row.nonJson = text.slice(0, 80); }
      } catch (e) { row.fetchError = String(e && e.message || e).slice(0, 80); }
      finally { clearTimeout(timer); row.ms = Date.now() - t0; }
      out.push(row);
    } }));
    out.sort((a, b) => (a.url + a.method < b.url + b.method ? -1 : 1));
    return json({ owner, ata, rows: out }, 200, cors);
  }

  async function watchlist(request, url, env, cors, auth) {
    const path = url.pathname.replace(/\/$/, "");
    if (path !== "/wallet/watchlist") return json({ error: "not_found" }, 404, cors);
    const a = await auth.user(request);
    if (a.response) return a.response;
    if (request.method === "GET") return json(await loadWatch(env), 200, cors);
    if (request.method !== "POST") return json({ error: "not_found" }, 404, cors);
    if (!(await rateLimit(env, "wallet-watch:" + a.payload.sub, 60, 3600))) return json({ error: "rate_limited" }, 429, cors);
    let body = {};
    try { body = await request.json(); } catch { body = {}; }
    const cur = await loadWatch(env);
    let symbols;
    if (Array.isArray(body.symbols)) symbols = normalizeWatch({ symbols: body.symbols }).symbols;
    else {
      const sym = String(body.symbol || "").trim().toUpperCase();
      if (!WATCH_SYMS.includes(sym)) return json({ error: "invalid_symbol", allowed: WATCH_SYMS }, 400, cors);
      const starred = body.starred !== undefined ? !!body.starred : !cur.symbols.includes(sym);
      symbols = cur.symbols.filter((s) => s !== sym);
      if (starred) symbols.push(sym);
    }
    const out = await saveWatch(env, symbols);
    return json({ ok: true, ...out }, 200, cors);
  }

  const taxRoutes = createTaxRoutes({ json, rateLimit });
  const btcRoutes = createBtcRoutes({ json, rateLimit });
  const xrpRoutes = createXrpRoutes({ json, rateLimit });
  const xrpUsdcRoutes = createXrpUsdcRoutes({ json });
  const dogeRoutes = createDogeRoutes({ json });
  const tonRoutes = createTonRoutes({ json });
  async function handle(request, url, env, ctx, cors, auth) {
    const path = url.pathname;
    if (path === "/wallet/taxes/settings" || path === "/wallet/taxes/imports" || path === "/wallet/taxes/email") {
      return taxRoutes.handle(request, url, env, cors, auth);
    }
    if (path === "/wallet/btc" || path === "/wallet/btc/" || path === "/wallet/btc/address" || path === "/wallet/btc/activity" || path === "/wallet/btc/amount") {
      return btcRoutes.handle(request, url, env, cors, auth);   // view-only Bitcoin card; no key, no signing
    }
    if (path === "/wallet/xrp" || path === "/wallet/xrp/" || path === "/wallet/xrp/address" || path === "/wallet/xrp/activity" || path === "/wallet/xrp/amount" || path === "/wallet/xrp/hot" || path === "/bot/wallet/xrp/hot") {
      return xrpRoutes.handle(request, url, env, cors, auth);   // view-only XRP card; no key, no signing; no default account
    }
    if (path === "/wallet/xrp/usdc") return xrpUsdcRoutes.handle(request, url, env, cors, auth);   // USDC (Circle) on the XRP Ledger for the XRP Hot Wallet + XRP Vault: GET only, public addresses, no key
    if (path === "/wallet/doge" || path === "/wallet/doge/" || path === "/bot/wallet/doge") {
      return dogeRoutes.handle(request, url, env, cors, auth);   // view-only Dogecoin card (public address, GET only); no key, no signing, sends disabled
    }
    if (path === "/wallet/ton" || path === "/wallet/ton/") {
      return tonRoutes.handle(request, url, env, cors, auth);   // view-only TON + $MISSION card (GET only); no key, no signing, sends disabled
    }
    if (path === "/wallet/watchlist" || path === "/wallet/watchlist/") return watchlist(request, url, env, cors, auth);
    if (path === "/bot/wallet/sol-diag" && request.method === "GET") {
      if (!(await auth.bot(request))) return json({ error: "unauthorized" }, 401, cors);
      return solDiag(env, cors, (url.searchParams.get("urls") || "").split(",").filter((u) => /^https:\/\//.test(u)).slice(0, 4));
    }
    if (path === "/bot/wallet/security" || path.startsWith("/wallet/security/")) return security(request, url, env, cors, auth);
    if ((path === "/wallet/sol-key-check" || path === "/bot/wallet/sol-key-check") && request.method === "GET") {
      // Read-only: public key derived from the Solana secret + whether it matches solAddress and can sign a test message.
      if (path.startsWith("/bot/")) { if (!(await auth.bot(request))) return json({ error: "unauthorized" }, 401, cors); }
      else { const a = await auth.user(request); if (a.response) return a.response; }
      return json(await solKeyCheck(env, await loadConfig(env)), 200, cors);
    }
    if ((path === "/wallet/sol-quote" || path === "/bot/wallet/sol-quote") && request.method === "POST") {
      if (path.startsWith("/bot/")) { if (!(await auth.bot(request))) return json({ error: "unauthorized" }, 401, cors); }
      else {
        const a = await auth.user(request);
        if (a.response) return a.response;
        if (!(await rateLimit(env, "wallet-solq:" + a.payload.sub, 120, 3600))) return json({ error: "rate_limited" }, 429, cors);
      }
      let b = {}; try { b = await request.json(); } catch { b = {}; }
      const [res, st] = await solSendQuote(env, await loadConfig(env), b, await loadList(env));
      return json(res, st, cors);
    }
    if ((path === "/wallet/xrp-quote" || path === "/bot/wallet/xrp-quote") && request.method === "POST") {
      // Review numbers for an XRP Hot Wallet send (live balance, XRPL reserve, network fee, caps, allow list / XRP Vault, key readiness). Creates nothing, signs nothing.
      if (path.startsWith("/bot/")) { if (!(await auth.bot(request))) return json({ error: "unauthorized" }, 401, cors); }
      else {
        const a = await auth.user(request);
        if (a.response) return a.response;
        if (!(await rateLimit(env, "wallet-xrpq:" + a.payload.sub, 240, 3600))) return json({ error: "rate_limited" }, 429, cors);
      }
      let b = {}; try { b = await request.json(); } catch { b = {}; }
      const [res, st] = await xrpSendQuote(env, await loadConfig(env), b, await loadList(env));
      return json(res, st, cors);
    }
    if ((path === "/wallet/ton-quote" || path === "/bot/wallet/ton-quote") && request.method === "POST") {
      // Review numbers for a $MISSION buy on STON.fi (read-only STON.fi simulation, price impact, TON gas + reserve, caps, key presence). Creates nothing, signs nothing.
      if (path.startsWith("/bot/")) { if (!(await auth.bot(request))) return json({ error: "unauthorized" }, 401, cors); }
      else {
        const a = await auth.user(request);
        if (a.response) return a.response;
        if (!(await rateLimit(env, "wallet-tonq:" + a.payload.sub, 240, 3600))) return json({ error: "rate_limited" }, 429, cors);
      }
      let b = {}; try { b = await request.json(); } catch { b = {}; }
      const cfg = await loadConfig(env);
      const key = tonBuyState(env);
      const v = validateTonBuyOrder({ ...b, symbol: "MISSION", kind: "stonfi" }, cfg);
      if (v.error) return json({ ok: false, ...v, problems: [v], keyReady: key.ready, keyMessage: key.message }, 200, cors);
      try {
        const list = await loadList(env);
        const pr = await planTonBuy(env, cfg, v.order, spentToday(list), fetch, { allowCached: true });
        return json({ ok: pr.ok, problems: pr.problems, quote: pr.plan.quote, gasEstimate: pr.plan.gasEstimate, warnings: pr.plan.warnings, usdEstimate: pr.plan.usdEstimate, balances: pr.plan.balances, tonPrice: pr.plan.tonPrice,
          keyReady: key.ready, keyMessage: key.message, caps: { maxTradeUsd: cfg.maxTradeUsd, maxDailyUsd: cfg.maxDailyUsd, spentTodayUsd: spentToday(list) } }, 200, cors);
      } catch (e) { return json({ ok: false, error: "quote_unavailable", message: String((e && e.message) || e).slice(0, 80), problems: [{ error: "quote_unavailable" }], keyReady: key.ready, keyMessage: key.message }, 200, cors); }
    }
    if ((path === "/wallet/thor-quote" || path === "/bot/wallet/thor-quote") && request.method === "POST") {
      // Review numbers for a THORChain BTC buy (live THORNode quote, fees, minimum, halts). Creates nothing, signs nothing.
      if (path.startsWith("/bot/")) { if (!(await auth.bot(request))) return json({ error: "unauthorized" }, 401, cors); }
      else {
        const a = await auth.user(request);
        if (a.response) return a.response;
        if (!(await rateLimit(env, "wallet-thorq:" + a.payload.sub, 240, 3600))) return json({ error: "rate_limited" }, 429, cors);
      }
      let b = {}; try { b = await request.json(); } catch { b = {}; }
      const cfg = await loadConfig(env);
      const v = validateThorOrder({ ...b, kind: "thorchain" }, cfg);
      if (v.error) return json({ ok: false, ...v, problems: [v] }, 200, cors);
      try {
        const pr = await planThor(env, cfg, v.order, await loadList(env));
        return json({ ok: pr.ok, problems: pr.problems, quote: pr.plan.quote, gasEstimate: pr.plan.gasEstimate, usdEstimate: pr.plan.usdEstimate, balances: pr.plan.balances, caps: { maxTradeUsd: cfg.maxTradeUsd, maxDailyUsd: cfg.maxDailyUsd } }, 200, cors);
      } catch { return json({ ok: false, error: "quote_unavailable", problems: [{ error: "quote_unavailable" }] }, 200, cors); }
    }
    const m = /^\/(bot\/)?wallet(?:\/(orders|config|precheck|execute)(?:\/([A-Za-z0-9_]{4,64})\/(cancel|status|check))?)?\/?$/.exec(path);
    if (!m) return json({ error: "not_found" }, 404, cors);
    const isBot = !!m[1], sub = m[2] || "", id = m[3], action = m[4];
    const read = async () => { try { return await request.json(); } catch { return {}; } };
    if (isBot) {
      if (!(await auth.bot(request))) return json({ error: "unauthorized" }, 401, cors);
      if (!sub && request.method === "GET") return json(await walletView(env), 200, cors);
      if (sub === "config" && request.method === "POST") return setConfig(env, await read(), cors);
      if (sub === "orders" && !id && request.method === "GET") return listRoute(env, url.searchParams.get("status"), cors);
      if (sub === "orders" && !id && request.method === "POST") return create(env, await read(), "bot", ctx, cors);
      if (sub === "orders" && id && action === "status" && request.method === "POST") return setOrderStatus(env, id, await read(), cors, ["declined", "canceled", "approved"]);
      if (sub === "orders" && id && action === "check" && request.method === "POST") return check(env, id, cors);
      if (sub === "precheck" && request.method === "GET") return precheck(env, String(url.searchParams.get("orderId") || ""), cors);
      if (sub === "execute" && request.method === "POST") return execute(env, await read(), cors);
      return json({ error: "not_found" }, 404, cors);
    }
    const a = await auth.user(request);
    if (a.response) return a.response;
    if (!sub && request.method === "GET") return json(await walletView(env), 200, cors);
    if (sub === "orders" && !id && request.method === "GET") return listRoute(env, url.searchParams.get("status"), cors);
    if (sub === "orders" && !id && request.method === "POST") {
      if (!(await rateLimit(env, "wallet-orders:" + a.payload.sub, 20, 3600))) return json({ error: "rate_limited" }, 429, cors);
      return create(env, await read(), "dashboard", ctx, cors);
    }
    if (sub === "orders" && id && action === "cancel" && request.method === "POST") return setOrderStatus(env, id, { status: "canceled_by_user" }, cors, ["canceled_by_user"]);
    if (sub === "orders" && id && action === "check" && request.method === "POST") {
      const l = await loadList(env); const x = l.find((y) => y.id === id);
      if (!x || !((x.side === "send" && (x.chain === "solana" || x.chain === "xrpl")) || x.kind === "thorchain")) return json({ error: "not_found" }, 404, cors);
      return check(env, id, cors);
    }
    return json({ error: "not_found" }, 404, cors);
  }

  return { handle };
}
