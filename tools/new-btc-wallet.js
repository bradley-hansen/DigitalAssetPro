// new-btc-wallet.js — makes a brand-new Bitcoin wallet OFFLINE on your own PC.
// Run it yourself. It prints the 12-word seed, the native SegWit (bc1q) address, and the
// private key in WIF ONE time and saves nothing. Path: BIP84 m/84'/0'/0'/0/0.
//
// Windows, in your existing hot-wallet folder (Node.js LTS, including v26; ethers@6 can stay):
//   1. Open the Start menu, type  cmd  and open "Command Prompt".
//   2. Install the pinned packages (one line; needs the internet just for this install):
//        cd %USERPROFILE%\hot-wallet
//        npm install bip39@3.1.2 bip32@5.0.1 @bitcoinerlab/secp256k1@1.2.0 bitcoinjs-lib@7.0.5
//   3. Save this file into that folder as  new-btc-wallet.js
//      (same folder as new-hot-wallet.js; it does not change your EVM or Solana wallet).
//   4. Unplug the network cable / turn Wi-Fi off (recommended), then run:
//        node new-btc-wallet.js
//   5. Write the 12 words on paper. Copy the WIF private key into the Cloudflare secret
//      BITCOIN_WALLET_PK (see the steps it prints). Send Grok Bot ONLY the bc1q address.
//   6. Close the window, then type  cls  in any other open Command Prompt windows. Turn Wi-Fi back on.
//
// This script never writes a file and never makes a network call.
// Do not run  node new-btc-wallet.js --test-vector  as a real wallet: that flag only checks a
// published BIP84 test mnemonic (abandon…about) and is not for you to use or save.
"use strict";

function load(name, install) {
  try { return require(name); } catch {
    console.error("\n" + name + " is not installed here. In this folder run:\n  " + install + "\n");
    process.exit(1);
  }
}

const INSTALL = "npm install bip39@3.1.2 bip32@5.0.1 @bitcoinerlab/secp256k1@1.2.0 bitcoinjs-lib@7.0.5";
const bip39 = load("bip39", INSTALL);
const { BIP32Factory } = load("bip32", INSTALL);
const ecc = load("@bitcoinerlab/secp256k1", INSTALL);
const bitcoin = load("bitcoinjs-lib", INSTALL);

if (typeof bip39.generateMnemonic !== "function" || typeof bip39.mnemonicToSeedSync !== "function" || typeof bip39.validateMnemonic !== "function") {
  console.error("\nThis script needs bip39@3. Run:  " + INSTALL + "\n");
  process.exit(1);
}
if (typeof BIP32Factory !== "function") {
  console.error("\nThis script needs bip32@5 (BIP32Factory). Run:  " + INSTALL + "\n");
  process.exit(1);
}
if (!ecc || typeof ecc.isPoint !== "function" || typeof ecc.sign !== "function") {
  console.error("\nThis script needs @bitcoinerlab/secp256k1. Run:  " + INSTALL + "\n");
  process.exit(1);
}
if (!bitcoin || !bitcoin.payments || typeof bitcoin.payments.p2wpkh !== "function" || !bitcoin.networks || !bitcoin.networks.bitcoin) {
  console.error("\nThis script needs bitcoinjs-lib@7. Run:  " + INSTALL + "\n");
  process.exit(1);
}
if (typeof bitcoin.initEccLib === "function") bitcoin.initEccLib(ecc);

const bip32 = BIP32Factory(ecc);
const PATH = "m/84'/0'/0'/0/0";
const NETWORK = bitcoin.networks.bitcoin;
// Published BIP-0084 test vector (NOT a real wallet; anyone can look these words up).
const TEST_MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const TEST_ADDRESS = "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu";

function fromMnemonic(mnemonic) {
  const words = String(mnemonic || "").trim().toLowerCase().split(/\s+/);
  if (words.length !== 12 || !bip39.validateMnemonic(words.join(" "))) {
    throw new Error("invalid_mnemonic");
  }
  const seed = bip39.mnemonicToSeedSync(words.join(" "));
  const child = bip32.fromSeed(seed, NETWORK).derivePath(PATH);
  if (!child || !child.privateKey || typeof child.toWIF !== "function") {
    throw new Error("derive_failed");
  }
  const pay = bitcoin.payments.p2wpkh({ pubkey: child.publicKey, network: NETWORK });
  const address = pay && pay.address;
  const wif = child.toWIF();
  if (!address || !/^bc1q[0-9a-z]{38,}$/.test(address)) throw new Error("bad_address");
  if (!/^[KL][1-9A-HJ-NP-Za-km-z]{50,52}$/.test(wif)) throw new Error("bad_wif");
  return { mnemonic: words.join(" "), address, wif };
}

// Used only by a local check. Running the file normally never takes this path.
if (typeof module !== "undefined" && module.exports) module.exports = { fromMnemonic, PATH, TEST_MNEMONIC, TEST_ADDRESS, INSTALL };

if (require.main !== module) return;

const isTest = process.argv.includes("--test-vector");
let mnemonic;
if (isTest) {
  mnemonic = TEST_MNEMONIC;
} else {
  mnemonic = bip39.generateMnemonic(128); // 12 words, OS secure random
  if (!bip39.validateMnemonic(mnemonic) || mnemonic.split(" ").length !== 12) {
    console.error("\nCould not generate a valid 12-word seed. Try again.\n");
    process.exit(1);
  }
}

let w;
try { w = fromMnemonic(mnemonic); } catch (e) {
  console.error("\nCould not derive the Bitcoin address (" + (e && e.message || "error") + "). Nothing was saved.\n");
  process.exit(1);
}

if (isTest && w.address !== TEST_ADDRESS) {
  console.error("\nTEST FAILED: derived " + w.address + " but BIP84 expects " + TEST_ADDRESS + ".\n");
  process.exit(1);
}

const line = "=".repeat(74);
const warn = isTest ? [
  line,
  "  !!!  TEST VECTOR ONLY — NOT A REAL WALLET  !!!",
  "  * This uses the published BIP84 mnemonic (abandon … about). Anyone already knows it.",
  "  * Do not write these words down, do not fund this address, and do not put this key in Cloudflare.",
  "  * To make your real wallet, run:  node new-btc-wallet.js",
  "  * Check: the address below must be  " + TEST_ADDRESS,
  line,
].join("\n") : [
  line,
  "  !!!  WARNING — READ THIS FIRST  !!!",
  "  * Write the 12 words below on PAPER. Do not photograph them, email them, or save them in a file.",
  "  * Anyone who sees the 12 words or the private key can take everything in this Bitcoin wallet.",
  "  * Never send the 12 words or the private key (WIF) to anyone — not Grok Bot, not support, not a friend.",
  "  * Grok Bot only needs the PUBLIC bc1q address.",
  "  * Paste the WIF private key ONLY into the Cloudflare secret BITCOIN_WALLET_PK, then forget it.",
  "  * This is a HOT wallet: keep only small amounts in it.",
  line,
].join("\n");

console.log("\n" + warn + "\n");
console.log("  12-WORD SEED (write on paper, in order; BIP84 path " + PATH + "):\n");
w.mnemonic.split(" ").forEach((word, i) => console.log(`     ${String(i + 1).padStart(2)}. ${word}`));
console.log("\n  PUBLIC BITCOIN ADDRESS (native SegWit bc1q — safe to share — send this one to Grok Bot):\n");
console.log("     " + w.address);
console.log("\n  PRIVATE KEY, WIF (paste ONLY into the Cloudflare secret BITCOIN_WALLET_PK, then forget it):\n");
console.log("     " + w.wif);
console.log("\n" + line);
if (isTest) {
  console.log("  TEST PASSED: address matches the published BIP84 vector.");
  console.log("  Nothing was saved to disk. Do not use this test wallet.");
} else {
  console.log("  Next steps:");
  console.log("   1. Cloudflare dashboard > Workers & Pages > dap-otp > Settings > Variables and Secrets > + Add");
  console.log("      Type: Secret   Name: BITCOIN_WALLET_PK   Value: the WIF private key above   > Deploy");
  console.log("   2. Send Grok Bot ONLY the public Bitcoin address: " + w.address);
  console.log("   3. The dashboard Bitcoin card is view-only until sends are added. Don't send ETH, BNB, Solana, or other coins to this address.");
  console.log("   4. Close this window when you're done. Nothing was saved to disk.");
}
console.log(line + "\n");
