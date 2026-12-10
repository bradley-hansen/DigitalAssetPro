// Mock-only check of the thin-pool bad-print filter (same rule in mission-price.js and worker/dap-otp/chart.js): node tools/test-thin-candles.mjs
import assert from "node:assert";
import { cleanThinCandles } from "../mission-price.js";
// shape of the real MISSION/TON daily history: launch-day print 20.15 and a later open of 20.15 beside ~2e-5 prices, plus wick spikes
const rows = [
  [1, 2.4e-5, 20.15, 2.9e-6, 20.15],          // close is a bad print -> candle removed
  [2, 20.15, 20.15, 8.8e-6, 1.7e-5],          // bad open -> previous kept close (none kept before -> own close)
  [3, 1.7e-5, 9.1e-5, 8.6e-6, 2.6e-5],        // 9.1e-5 high is within 10x of ~2e-5: kept
  [4, 2.6e-5, 3.2e-5, 6.8e-6, 8.2e-6],
  [5, 8.2e-6, 4.4e-3, 7e-6, 9e-6],            // wick spike 4.4e-3 -> high clamped to max(open, close)
  [6, 9e-6, 1e-5, 8e-6, 8.5e-6],
  [7, 8.5e-6, 9e-6, 8e-6, 8.8e-6],
  [8, 8.8e-6, 9e-6, 8e-6, 8.6e-6],
];
const out = cleanThinCandles(rows);
assert.strictEqual(out.length, 7); assert.strictEqual(out[0][0], 2);
assert.strictEqual(out[0][1], 1.7e-5);               // bad open replaced by the candle's own close (first kept)
assert.strictEqual(out[3][2], 9e-6);                 // spike high clamped to max(open, close)
assert.ok(out.every((c) => c[4] < 1e-4 && c[2] < 1e-4));
assert.strictEqual(cleanThinCandles(rows.slice(0, 3)).length, 3);
console.log("ok: thin-candle filter mock checks passed");
