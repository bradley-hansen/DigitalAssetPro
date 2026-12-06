// new-solana-wallet.js — makes a brand-new Solana wallet OFFLINE on your own PC.
// Run it yourself. It prints the 12-word seed, the public Solana address, and the secret key ONE time and saves nothing.
// The address is Phantom / Solflare compatible (BIP39 + path m/44'/501'/0'/0').
// No Cloudflare secret is needed: the dashboard only receives USDAILY and SOL (read-only). There is no Solana trading route.
//
// Windows, in your existing hot-wallet folder (Node.js LTS, including v26):
//   1. Open the Start menu, type  cmd  and open "Command Prompt".
//   2. Install the pinned packages (one line; needs the internet just for this install):
//        cd %USERPROFILE%\hot-wallet
//        npm install bip39@3.1.2 ed25519-hd-key@2.0.0 @solana/web3.js@1.98.4 bs58@5.0.0
//   3. Save this file into that folder as  new-solana-wallet.js
//      (same folder as new-hot-wallet.js; it does not change your EVM wallet).
//   4. Unplug the network cable / turn Wi-Fi off (recommended), then run:
//        node new-solana-wallet.js
//   5. Write the 12 words on paper. The public address is the only thing you send to Grok Bot.
//   6. Close the window, then type  cls  in any other open Command Prompt windows. Turn Wi-Fi back on.
"use strict";

function load(name, install) {
  try { return require(name); } catch {
    console.error("\n" + name + " is not installed here. In this folder run:\n  " + install + "\n");
    process.exit(1);
  }
}

const INSTALL = "npm install bip39@3.1.2 ed25519-hd-key@2.0.0 @solana/web3.js@1.98.4 bs58@5.0.0";
const bip39 = load("bip39", INSTALL);
const { derivePath } = load("ed25519-hd-key", INSTALL);
const { Keypair } = load("@solana/web3.js", INSTALL);
const bs58 = load("bs58", INSTALL);

if (typeof bip39.generateMnemonic !== "function" || typeof bip39.mnemonicToSeedSync !== "function") {
  console.error("\nThis script needs bip39@3. Run:  " + INSTALL + "\n");
  process.exit(1);
}
if (typeof derivePath !== "function") {
  console.error("\nThis script needs ed25519-hd-key@2. Run:  " + INSTALL + "\n");
  process.exit(1);
}
if (!Keypair || typeof Keypair.fromSeed !== "function") {
  console.error("\nThis script needs @solana/web3.js v1 (Keypair.fromSeed). Run:  " + INSTALL + "\n");
  process.exit(1);
}
if (typeof bs58.encode !== "function") {
  console.error("\nThis script needs bs58@5. Run:  " + INSTALL + "\n");
  process.exit(1);
}

const PATH = "m/44'/501'/0'/0'";

function fromMnemonic(mnemonic) {
  const seed = bip39.mnemonicToSeedSync(mnemonic);
  const { key } = derivePath(PATH, seed.toString("hex"));
  const kp = Keypair.fromSeed(key);
  return { mnemonic, address: kp.publicKey.toBase58(), secret: bs58.encode(Buffer.from(kp.secretKey)) };
}

// Used only by the offline test harness (node -e "require('./new-solana-wallet.js').fromMnemonic(...)").
// Running the file normally never takes this path.
if (typeof module !== "undefined" && module.exports) module.exports = { fromMnemonic, PATH };

if (require.main !== module) return;

const mnemonic = bip39.generateMnemonic(128); // 12 words, OS secure random
if (!bip39.validateMnemonic(mnemonic) || mnemonic.split(" ").length !== 12) {
  console.error("\nCould not generate a valid 12-word seed. Try again.\n");
  process.exit(1);
}
const w = fromMnemonic(mnemonic);
const kp2 = Keypair.fromSecretKey(bs58.decode(w.secret));
if (kp2.publicKey.toBase58() !== w.address) {
  console.error("\nInternal check failed: the secret key does not match the address. Nothing was saved.\n");
  process.exit(1);
}

const line = "=".repeat(74);
const warn = [
  line,
  "  !!!  WARNING — READ THIS FIRST  !!!",
  "  * Write the 12 words below on PAPER. Do not photograph them, email them, or save them in a file.",
  "  * Anyone who sees the 12 words or the secret key can take everything in this Solana wallet.",
  "  * Never send the 12 words or the secret key to anyone — not Grok Bot, not support, not a friend.",
  "  * Grok Bot only needs the PUBLIC Solana address (the base58 line below).",
  "  * This is a HOT wallet: keep only small amounts in it (USDAILY you want to see on the dashboard, plus a little SOL later if you need it).",
  "  * Do not put the secret key in Cloudflare. There is no Solana trading route, so no Solana key is stored there.",
  line,
].join("\n");

console.log("\n" + warn + "\n");
console.log("  12-WORD SEED (write on paper, in order; Phantom path " + PATH + "):\n");
w.mnemonic.split(" ").forEach((word, i) => console.log(`     ${String(i + 1).padStart(2)}. ${word}`));
console.log("\n  PUBLIC SOLANA ADDRESS (safe to share — send this one to Grok Bot):\n");
console.log("     " + w.address);
console.log("\n  SECRET KEY (base58, 64-byte, importable into Phantom or Solflare — do not send this):\n");
console.log("     " + w.secret);
console.log("\n" + line);
console.log("  Next steps:");
console.log("   1. Send Grok Bot ONLY the public Solana address: " + w.address);
console.log("   2. Grok Bot will save it on the dashboard as a receive address (read-only). No Cloudflare secret.");
console.log("   3. Receive USDAILY on Solana at that address (mint CvbjdTr2JncrzyQG9i6wcFmwWRQZmjkZX6Tap6Mpmoon).");
console.log("      Don't send ETH, BNB, or Bitcoin there.");
console.log("   4. Close this window when you're done. Nothing was saved to disk.");
console.log(line + "\n");
