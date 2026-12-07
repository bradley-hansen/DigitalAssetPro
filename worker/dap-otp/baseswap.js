// Uniswap V3 on Base: ETH <-> cbBTC (Coinbase Wrapped BTC). Pure helpers (no wallet.js imports), so the swap shapes the
// hot wallet may sign are defined and checked in one place. The Worker only ever signs three shapes on Base:
//   SwapRouter02.multicall(deadline, [exactInputSingle(WETH -> cbBTC, recipient = wallet)])           value = amountIn   (buy)
//   SwapRouter02.multicall(deadline, [exactInputSingle(cbBTC -> WETH, recipient = router), unwrapWETH9(min, wallet)])   (sell)
//   cbBTC.approve(SwapRouter02, amount)
// Addresses (checked on-chain through Base RPC, and against the official sources):
//   SwapRouter02, QuoterV2, UniswapV3Factory: https://docs.uniswap.org/contracts/v3/reference/deployments/base-deployments
//   WETH on Base:  same page ("Wrapped Native Token Addresses": 0x4200…0006)
//   cbBTC on Base: https://www.coinbase.com/cbbtc and https://basescan.org/token/0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf
import { Interface, getAddress } from "./ethers-lite.js";

export const BASE_V3 = {
  router: "0x2626664c2603336E57B271c5C0b26F421741e481",     // SwapRouter02
  quoter: "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a",     // QuoterV2
  factory: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD",    // UniswapV3Factory
  wrapped: "0x4200000000000000000000000000000000000006",    // WETH
  cbbtc: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf",      // Coinbase Wrapped BTC, 8 decimals
  fees: [100, 500, 3000, 10000],                            // pool fee tiers we will quote and may route through
};
export const ADDRESS_THIS = "0x0000000000000000000000000000000000000002";   // SwapRouter02 Constants.ADDRESS_THIS (the router itself)

export const v3RouterIface = new Interface([
  "function multicall(uint256 deadline, bytes[] data) payable returns (bytes[] results)",
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
  "function unwrapWETH9(uint256 amountMinimum, address recipient) payable",
]);
export const v3QuoterIface = new Interface([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);
const erc20Approve = new Interface(["function approve(address spender, uint256 amount) returns (bool)"]);
const lc = (a) => String(a || "").toLowerCase();

// Quote every fee tier through QuoterV2 (eth_call) and keep the best output. `rpcFn(method, params)` talks to Base.
export async function quoteBest(rpcFn, tokenIn, tokenOut, amountIn, fees = BASE_V3.fees) {
  const tiers = await Promise.all(fees.map(async (fee) => {
    try {
      const data = v3QuoterIface.encodeFunctionData("quoteExactInputSingle", [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0 }]);
      const r = await rpcFn("eth_call", [{ to: BASE_V3.quoter, data }, "latest"]);
      const d = v3QuoterIface.decodeFunctionResult("quoteExactInputSingle", r);
      const out = BigInt(d[0]);
      return out > 0n ? { fee, out, gas: Number(d[3]) } : null;
    } catch { return null; }                      // no pool (or no liquidity) at this tier
  }));
  const ok = tiers.filter(Boolean).sort((a, b) => (b.out > a.out ? 1 : b.out < a.out ? -1 : 0));
  if (!ok.length) throw new Error("no_liquidity_quote");
  return { best: ok[0], tiers: ok };
}

// Calldata + value for one swap. side "buy": native ETH in (value = amountIn), cbBTC to the wallet. side "sell": cbBTC in, ETH to the wallet.
export function buildV3Swap({ side, fee, amountIn, minOut, wallet, deadline, token = BASE_V3.cbbtc }) {
  if (side === "buy") {
    const inner = v3RouterIface.encodeFunctionData("exactInputSingle", [{ tokenIn: BASE_V3.wrapped, tokenOut: token, fee, recipient: wallet, amountIn, amountOutMinimum: minOut, sqrtPriceLimitX96: 0 }]);
    return { to: BASE_V3.router, data: v3RouterIface.encodeFunctionData("multicall", [deadline, [inner]]), value: amountIn };
  }
  const swap = v3RouterIface.encodeFunctionData("exactInputSingle", [{ tokenIn: token, tokenOut: BASE_V3.wrapped, fee, recipient: ADDRESS_THIS, amountIn, amountOutMinimum: minOut, sqrtPriceLimitX96: 0 }]);
  const unwrap = v3RouterIface.encodeFunctionData("unwrapWETH9", [minOut, wallet]);
  return { to: BASE_V3.router, data: v3RouterIface.encodeFunctionData("multicall", [deadline, [swap, unwrap]]), value: 0n };
}
export const buildV3Approve = (amount) => erc20Approve.encodeFunctionData("approve", [BASE_V3.router, amount]);

// Throws unless `tx` is exactly one of the three allowed Base shapes for this wallet. Returns "buy" | "sell" | "approve".
export function assertV3Allowed(tx, wallet, token = BASE_V3.cbbtc) {
  const to = lc(getAddress(tx.to));
  const value = BigInt(tx.value || 0);
  if (to === lc(token)) {
    const p = erc20Approve.parseTransaction({ data: tx.data, value });
    if (!p || p.name !== "approve") throw new Error("not_allowlisted");
    if (lc(p.args.spender) !== lc(BASE_V3.router)) throw new Error("spender_not_router");
    if (value !== 0n) throw new Error("bad_value");
    return "approve";
  }
  if (to !== lc(BASE_V3.router)) throw new Error("not_allowlisted");
  const p = v3RouterIface.parseTransaction({ data: tx.data, value });
  if (!p || p.name !== "multicall") throw new Error("not_allowlisted");
  const calls = [...p.args.data];
  const swap = (hex) => { const q = v3RouterIface.parseTransaction({ data: hex }); if (!q || q.name !== "exactInputSingle") throw new Error("not_allowlisted"); return q.args.params; };
  const okFee = (f) => BASE_V3.fees.includes(Number(f));
  if (calls.length === 1) {
    const s = swap(calls[0]);
    if (lc(s.tokenIn) !== lc(BASE_V3.wrapped) || lc(s.tokenOut) !== lc(token)) throw new Error("bad_path");
    if (!okFee(s.fee)) throw new Error("bad_fee");
    if (lc(s.recipient) !== lc(wallet)) throw new Error("recipient_not_wallet");
    if (BigInt(s.sqrtPriceLimitX96) !== 0n) throw new Error("bad_price_limit");
    if (BigInt(s.amountOutMinimum) <= 0n) throw new Error("bad_min_out");
    if (value <= 0n || BigInt(s.amountIn) !== value) throw new Error("bad_value");
    return "buy";
  }
  if (calls.length === 2) {
    const s = swap(calls[0]);
    const u = v3RouterIface.parseTransaction({ data: calls[1] });
    if (!u || u.name !== "unwrapWETH9") throw new Error("not_allowlisted");
    if (lc(s.tokenIn) !== lc(token) || lc(s.tokenOut) !== lc(BASE_V3.wrapped)) throw new Error("bad_path");
    if (!okFee(s.fee)) throw new Error("bad_fee");
    if (lc(s.recipient) !== lc(ADDRESS_THIS)) throw new Error("bad_recipient");
    if (lc(u.args.recipient) !== lc(wallet)) throw new Error("recipient_not_wallet");
    if (BigInt(s.sqrtPriceLimitX96) !== 0n) throw new Error("bad_price_limit");
    if (BigInt(s.amountOutMinimum) <= 0n || BigInt(u.args.amountMinimum) !== BigInt(s.amountOutMinimum)) throw new Error("bad_min_out");
    if (value !== 0n) throw new Error("bad_value");
    return "sell";
  }
  throw new Error("not_allowlisted");
}
