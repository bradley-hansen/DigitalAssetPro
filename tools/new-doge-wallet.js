// new-doge-wallet.js — makes a brand-new Dogecoin wallet OFFLINE on your own PC.
// Run it yourself. It prints the 12-word seed and the public Dogecoin address (starts with D)
// ONE time and saves nothing. Path: BIP44 m/44'/3'/0'/0/0 (standard Dogecoin path, same as most wallets).
//
// Windows, in your existing hot-wallet folder (Node.js LTS):
//   1. Open the Start menu, type  cmd  and open "Command Prompt".
//   2. Install the pinned packages (one line; needs the internet just for this install):
//        cd %USERPROFILE%\hot-wallet
//        npm install bip39@3.1.2 bip32@5.0.1 @bitcoinerlab/secp256k1@1.2.0 bitcoinjs-lib@7.0.5
//      (same packages as the Bitcoin file; if you already installed them, skip this step)
//   3. Save this file into that folder as  new-doge-wallet.js
//   4. Turn Wi-Fi off (recommended), then run:
//        node new-doge-wallet.js
//   5. Write the 12 words on paper. Send Grok Bot ONLY the D... address.
//      Dogecoin sends are off for now, so nothing goes into Cloudflare.
//   6. Close the window, then turn Wi-Fi back on.
//
// This script never writes a file and never makes a network call.
// node new-doge-wallet.js --test-vector  only checks the published test words (abandon…about); not a real wallet.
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
if (typeof bitcoin.initEccLib === "function") bitcoin.initEccLib(ecc);

const bip32 = BIP32Factory(ecc);
const PATH = "m/44'/3'/0'/0/0";
// Dogecoin mainnet parameters.
const DOGE = {
  messagePrefix: "\x19Dogecoin Signed Message:\n",
  bech32: "doge",
  bip32: { public: 0x02facafd, private: 0x02fac398 },
  pubKeyHash: 0x1e,
  scriptHash: 0x16,
  wif: 0x9e,
};
const TEST_MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const TEST_ADDRESS = "DBus3bamQjgJULBJtYXpEzDWQRwF5iwxgC";

function fromMnemonic(mnemonic) {
  const words = String(mnemonic || "").trim().toLowerCase().split(/\s+/);
  if (words.length !== 12 || !bip39.validateMnemonic(words.join(" "))) throw new Error("invalid_mnemonic");
  const seed = bip39.mnemonicToSeedSync(words.join(" "));
  const child = bip32.fromSeed(seed, DOGE).derivePath(PATH);
  const address = bitcoin.payments.p2pkh({ pubkey: Buffer.from(child.publicKey), network: DOGE }).address;
  if (!address || !/^D[1-9A-HJ-NP-Za-km-z]{25,34}$/.test(address)) throw new Error("bad_address");
  return { mnemonic: words.join(" "), address };
}

if (typeof module !== "undefined" && module.exports) module.exports = { fromMnemonic, PATH, TEST_MNEMONIC, TEST_ADDRESS, INSTALL };
if (require.main !== module) return;

const isTest = process.argv.includes("--test-vector");
const mnemonic = isTest ? TEST_MNEMONIC : bip39.generateMnemonic(128); // 12 words, OS secure random

let w;
try { w = fromMnemonic(mnemonic); } catch (e) {
  console.error("\nCould not derive the Dogecoin address (" + (e && e.message || "error") + "). Nothing was saved.\n");
  process.exit(1);
}
if (isTest && w.address !== TEST_ADDRESS) {
  console.error("\nTEST FAILED: derived " + w.address + " but expected " + TEST_ADDRESS + ".\n");
  process.exit(1);
}

const line = "=".repeat(74);
console.log("\n" + line);
if (isTest) {
  console.log("  !!!  TEST VECTOR ONLY — NOT A REAL WALLET. Do not fund this address.  !!!");
} else {
  console.log("  !!!  WARNING — READ THIS FIRST  !!!");
  console.log("  * Write the 12 words below on PAPER. Do not photograph, email, or save them in a file.");
  console.log("  * Anyone who sees the 12 words can take everything in this Dogecoin wallet.");
  console.log("  * Never send the 12 words to anyone — not Grok Bot, not support, not a friend.");
  console.log("  * Grok Bot only needs the PUBLIC address that starts with D.");
}
console.log(line + "\n");
console.log("  12-WORD SEED (write on paper, in order; path " + PATH + "):\n");
w.mnemonic.split(" ").forEach((word, i) => console.log(`     ${String(i + 1).padStart(2)}. ${word}`));
console.log("\n  PUBLIC DOGECOIN ADDRESS (safe to share — send this one to Grok Bot):\n");
console.log("     " + w.address);
console.log("\n" + line);
if (isTest) {
  console.log("  TEST PASSED: address matches the published test vector. Nothing was saved.");
} else {
  console.log("  Next steps:");
  console.log("   1. Send Grok Bot ONLY the public address: " + w.address);
  console.log("   2. Dogecoin sends are off for now, so nothing goes into Cloudflare.");
  console.log("   3. Only send DOGE (Dogecoin network) to this address. No memo is needed.");
  console.log("   4. Close this window when you're done. Nothing was saved to disk.");
}
console.log(line + "\n");
