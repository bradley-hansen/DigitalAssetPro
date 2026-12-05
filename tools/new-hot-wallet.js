// new-hot-wallet.js — makes a brand-new EVM hot wallet OFFLINE on your own PC (works for BSC and Ethereum).
// Run it yourself. It prints the 12-word seed, the 0x address, and the private key ONE time and saves nothing.
//
// Windows, first time (about 5 minutes):
//   1. Install Node.js LTS from https://nodejs.org (click the big "LTS" button, run the installer, keep the defaults).
//   2. Open the Start menu, type  cmd  and open "Command Prompt".
//   3. Make a folder and install ethers v6:
//        mkdir %USERPROFILE%\hot-wallet
//        cd %USERPROFILE%\hot-wallet
//        npm init -y
//        npm install ethers@6
//   4. Save this file into that folder as  new-hot-wallet.js
//   5. Unplug the network cable / turn Wi-Fi off (recommended), then run:
//        node new-hot-wallet.js
//   6. Write the 12 words on paper. Copy the private key into the Cloudflare secret HOT_WALLET_PK (see the steps it prints).
//   7. Close the window, then type  cls  in any other open Command Prompt windows. Turn Wi-Fi back on.
"use strict";
let ethers;
try { ({ ethers } = require("ethers")); } catch {
  console.error("\nethers is not installed here. In this folder run:  npm install ethers@6\n");
  process.exit(1);
}
if (!ethers.Wallet || !ethers.Wallet.createRandom || !String(ethers.version || "").startsWith("6")) {
  console.error("\nThis script needs ethers v6. Run:  npm install ethers@6\n");
  process.exit(1);
}

const w = ethers.Wallet.createRandom();           // fresh random key from the OS secure random generator
const line = "=".repeat(74);
const warn = [
  line,
  "  !!!  WARNING — READ THIS FIRST  !!!",
  "  * Write the 12 words below on PAPER. Do not photograph them, email them, or save them in a file.",
  "  * Anyone who sees the 12 words or the private key can take everything in this wallet.",
  "  * Never send the 12 words or the private key to anyone — not Grok Bot, not support, not a friend.",
  "  * Grok Bot only needs the PUBLIC 0x address.",
  "  * This is a HOT wallet: keep only small amounts in it.",
  line,
].join("\n");

console.log("\n" + warn + "\n");
console.log("  12-WORD SEED (write on paper, in order):\n");
w.mnemonic.phrase.split(" ").forEach((word, i) => console.log(`     ${String(i + 1).padStart(2)}. ${word}`));
console.log("\n  PUBLIC ADDRESS (safe to share — send this one to Grok Bot):\n");
console.log("     " + w.address);
console.log("\n  PRIVATE KEY (paste ONLY into the Cloudflare secret HOT_WALLET_PK, then forget it):\n");
console.log("     " + w.privateKey);
console.log("\n" + line);
console.log("  Next steps:");
console.log("   1. Cloudflare dashboard > Workers & Pages > dap-otp > Settings > Variables and Secrets > + Add");
console.log("      Type: Secret   Name: HOT_WALLET_PK   Value: the private key above   > Deploy");
console.log("   2. Send Grok Bot ONLY the public address: " + w.address);
console.log("   3. Fund it: a little BNB on BNB Smart Chain (gas + Baby Doge buys) and a little ETH on Ethereum");
console.log("      (gas + SHIB/PEPE buys). The same 0x address works on both networks.");
console.log("   4. Close this window when you're done. Nothing was saved to disk.");
console.log(line + "\n");
