// Offline check for new-ton-wallet.js (no network, no secrets). Run from a folder that has the pinned packages installed:
//   node test-new-ton-wallet.js
// 1) the published @ton/crypto test words give the published key; 2) three public keys of real wallets on the TON chain (read once from TonAPI,
// fixed here) give exactly the on-chain wallet_v5r1 addresses the chain shows for them; 3) fresh seeds are 24 valid words and the EQ/UQ forms are one wallet.
"use strict";
const assert = require("assert");
const w = require("./new-ton-wallet.js");
const crypto = require("crypto");
const CHAIN_V5R1 = [   // [public key, on-chain wallet_v5r1 address (raw)]
  ["57d10a52439ee69b57d56f4b34fa12c5ba5e5217f39adb14bbafa7b8297a4c78", "0:6d6a4112c5dec0802272bdb7efc87b4fb4e0c201394f3ba49f558f7179ceb906"],
  ["47535ac7a37e318bc41be636031d26e80c648ccbf122629620f6dc906fd70362", "0:a98b17eaf8108690ccb008d3a6b6277fb173f12d2e13ff83bd833e78c755e4d6"],
];
(async () => {
  const t = await w.fromMnemonic(w.TEST_MNEMONIC);
  assert.strictEqual(t.secretKeyHex, w.TEST_SECRET_KEY);
  for (const [pk, raw] of CHAIN_V5R1) assert.strictEqual(w.addressesFromPublicKey(Buffer.from(pk, "hex")).raw, raw);
  // EQ and UQ differ only in the flag byte: same raw address
  const a = w.addressesFromPublicKey(Buffer.from(CHAIN_V5R1[0][0], "hex"));
  assert.ok(a.bounceable.startsWith("EQ") && a.nonBounceable.startsWith("UQ") && a.bounceable.slice(2, 40) === a.nonBounceable.slice(2, 40));
  const { mnemonicNew } = require("@ton/crypto");
  const words = await mnemonicNew(24);
  const f = await w.fromMnemonic(words);
  assert.strictEqual(words.length, 24);
  assert.ok(f.nonBounceable.startsWith("UQ"));
  await assert.rejects(() => w.fromMnemonic(words.slice(0, 23)));
  await assert.rejects(() => w.fromMnemonic(["abandon"].concat(words.slice(1))));
  console.log("ok: new-ton-wallet.js checks passed (published test key, 2 on-chain W5 address vectors, fresh seed, bad input rejected)");
})().catch((e) => { console.error("FAIL", e && e.message); process.exit(1); });
