// new-ton-wallet.js — makes a brand-new TON wallet OFFLINE on your own PC.
// Run it yourself. It prints the 24-word seed and the public TON address (bounceable EQ… and non-bounceable UQ…, the same wallet)
// ONE time and saves nothing. Wallet type: W5 (wallet v5 revision 1, the current default in Tonkeeper and Telegram Wallet), workchain 0.
// The 24 words are TON's own seed format (not BIP39), made by the official @ton/crypto package.
//
// Windows, in your existing hot-wallet folder (Node.js LTS):
//   1. Open the Start menu, type  cmd  and open "Command Prompt".
//   2. Install the pinned packages (one line; needs the internet just for this install):
//        cd %USERPROFILE%\hot-wallet
//        npm install @ton/crypto@3.3.0 @ton/ton@16.3.0 @ton/core@0.63.1
//      (npm may print an audit note about "zod". That library only checks network replies and this script never goes online, so you can ignore it.)
//   3. Save this file into that folder as  new-ton-wallet.js
//   4. Turn Wi-Fi off (recommended), then run:
//        node new-ton-wallet.js
//   5. Write the 24 words on paper. Send Grok Bot ONLY the public address (UQ…).
//      TON sends are off for now, so nothing goes into Cloudflare.
//   6. Close the window, then turn Wi-Fi back on.
//   To open the wallet in Tonkeeper later: Add wallet > Import existing wallet > the 24 words, and pick wallet version W5 if it asks.
//
// This script never writes a file and never makes a network call. It never prints a private key.
// node new-ton-wallet.js --test-vector  only checks a published test mnemonic from @ton/crypto; not a real wallet.
"use strict";

function load(name, install) {
  try { return require(name); } catch {
    console.error("\n" + name + " is not installed here. In this folder run:\n  " + install + "\n");
    process.exit(1);
  }
}

const INSTALL = "npm install @ton/crypto@3.3.0 @ton/ton@16.3.0 @ton/core@0.63.1";
const tonCrypto = load("@ton/crypto", INSTALL);
const { WalletContractV5R1 } = load("@ton/ton", INSTALL);
if (typeof tonCrypto.mnemonicNew !== "function" || typeof tonCrypto.mnemonicToPrivateKey !== "function" || typeof tonCrypto.mnemonicValidate !== "function") {
  console.error("\nThis script needs @ton/crypto@3. Run:  " + INSTALL + "\n");
  process.exit(1);
}
if (typeof WalletContractV5R1 !== "function" || typeof WalletContractV5R1.create !== "function") {
  console.error("\nThis script needs @ton/ton@16 (WalletContractV5R1). Run:  " + INSTALL + "\n");
  process.exit(1);
}

// Published test vector (first one in the @ton/crypto test suite; NOT a real wallet, anyone can look these words up).
const TEST_MNEMONIC = ["hospital", "stove", "relief", "fringe", "tongue", "always", "charge", "angry", "urge", "sentence", "again", "match",
  "nerve", "inquiry", "senior", "coconut", "label", "tumble", "carry", "category", "beauty", "bean", "road", "solution"];
const TEST_SECRET_KEY = "9d659a6c2234db7f6e4f977e6e8653b9f5946d557163f31034011375d8f3f97df6c450a16bb1c514e22f1977e390a3025599aa1e7b00068a6aacf2119484c1bd";

function addressesFromPublicKey(publicKey) {
  const w = WalletContractV5R1.create({ publicKey: Buffer.from(publicKey), workchain: 0 });
  const bounceable = w.address.toString({ urlSafe: true, bounceable: true, testOnly: false });
  const nonBounceable = w.address.toString({ urlSafe: true, bounceable: false, testOnly: false });
  if (!/^EQ[\w-]{46}$/.test(bounceable) || !/^UQ[\w-]{46}$/.test(nonBounceable)) throw new Error("bad_address");
  return { bounceable, nonBounceable, raw: w.address.toRawString() };
}

async function fromMnemonic(words) {
  if (!Array.isArray(words) || words.length !== 24 || !(await tonCrypto.mnemonicValidate(words))) throw new Error("invalid_mnemonic");
  const kp = await tonCrypto.mnemonicToPrivateKey(words);
  return { mnemonic: words.join(" "), secretKeyHex: kp.secretKey.toString("hex"), ...addressesFromPublicKey(kp.publicKey) };
}

// Used only by a local check. Running the file normally never takes this path.
if (typeof module !== "undefined" && module.exports) module.exports = { fromMnemonic, addressesFromPublicKey, TEST_MNEMONIC, TEST_SECRET_KEY, INSTALL };
if (require.main !== module) return;

(async () => {
  const isTest = process.argv.includes("--test-vector");
  let words;
  try { words = isTest ? TEST_MNEMONIC : await tonCrypto.mnemonicNew(24); } catch (e) {   // 24 words, OS secure random
    console.error("\nCould not generate a 24-word seed. Try again.\n");
    process.exit(1);
  }
  let w;
  try { w = await fromMnemonic(words); } catch (e) {
    console.error("\nCould not derive the TON address (" + (e && e.message || "error") + "). Nothing was saved.\n");
    process.exit(1);
  }
  if (isTest && w.secretKeyHex !== TEST_SECRET_KEY) {
    console.error("\nTEST FAILED: the test words did not give the published key.\n");
    process.exit(1);
  }
  const line = "=".repeat(74);
  console.log("\n" + line);
  if (isTest) {
    console.log("  !!!  TEST VECTOR ONLY — NOT A REAL WALLET. Do not fund this address.  !!!");
  } else {
    console.log("  !!!  WARNING — READ THIS FIRST  !!!");
    console.log("  * Write the 24 words below on PAPER. Do not photograph, email, or save them in a file.");
    console.log("  * Anyone who sees the 24 words can take everything in this TON wallet.");
    console.log("  * Never send the 24 words to anyone — not Grok Bot, not support, not a friend.");
    console.log("  * Grok Bot only needs the PUBLIC address (UQ…).");
  }
  console.log(line + "\n");
  console.log("  24-WORD SEED (write on paper, in order; wallet type W5 / v5r1, workchain 0):\n");
  w.mnemonic.split(" ").forEach((word, i) => console.log(`     ${String(i + 1).padStart(2)}. ${word}`));
  console.log("\n  PUBLIC TON ADDRESS, non-bounceable UQ… (safe to share — send this one to Grok Bot):\n");
  console.log("     " + w.nonBounceable);
  console.log("\n  Same wallet, bounceable EQ… form (some apps and exchanges show this one):\n");
  console.log("     " + w.bounceable);
  console.log("\n" + line);
  if (isTest) {
    console.log("  TEST PASSED: the test words give the published key. Nothing was saved.");
  } else {
    console.log("  Next steps:");
    console.log("   1. Send Grok Bot ONLY the public address: " + w.nonBounceable);
    console.log("   2. TON sends are off for now, so nothing goes into Cloudflare.");
    console.log("   3. Only send TON or the MISSION jetton on the TON network to this address.");
    console.log("   4. Close this window when you're done. Nothing was saved to disk.");
  }
  console.log(line + "\n");
})();
