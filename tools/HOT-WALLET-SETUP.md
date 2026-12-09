# Hot wallet setup (Bradley, on your own PC)

This wallet is separate from Robinhood. The same 0x address works on **BNB Smart Chain** (Baby Doge) and **Ethereum** (SHIB, PEPE).
Nobody else, including Grok Bot, ever sees your 12 words or private key.

## 1. Make the wallet (offline, about 5 minutes)
1. Install **Node.js LTS** from https://nodejs.org (big "LTS" button, keep the default options).
2. Open **Command Prompt** (Start menu, type `cmd`).
3. Run these one at a time:
   ```
   mkdir %USERPROFILE%\hot-wallet
   cd %USERPROFILE%\hot-wallet
   npm init -y
   npm install ethers@6
   ```
4. Save `tools/new-hot-wallet.js` from the repo into that folder as `new-hot-wallet.js`.
5. Turn Wi-Fi off (recommended), then run: `node new-hot-wallet.js`
6. **Write the 12 words on paper**, in order. No photos, no files, no email, no chat.
7. Leave the window open for step 2; close it when you're done and turn Wi-Fi back on.

## 2. Add the private key to Cloudflare yourself
1. Go to https://dash.cloudflare.com and sign in.
2. **Workers & Pages** → **dap-otp** → **Settings** → **Variables and Secrets** → **+ Add**.
3. Type: **Secret**. Variable name: **`HOT_WALLET_PK`**. Value: paste the private key (starts with `0x`).
4. Click **Deploy** (or **Save and deploy**). Cloudflare stores it encrypted; nobody can read it back, including you.
5. Do not change or remove any other variable on that page.

## 3. Send Grok Bot only the public address
Send the line that starts with `0x` under **PUBLIC ADDRESS** (42 characters). Never send the 12 words or the private key.

## 4. Fund it
- **BNB on BNB Smart Chain (BEP-20)**: a little for gas (about $2–3 is plenty) plus whatever you want to use for Baby Doge buys.
- **ETH on Ethereum mainnet**: a little for gas (about $5–10; Ethereum gas costs more) plus whatever you want for SHIB / PEPE buys.
- Send to the same 0x address and pick the right network when you withdraw from an exchange. The wallet keeps a small gas reserve (0.002 BNB and 0.002 ETH) that buys won't spend.

## Limits and approvals
Max $25 per trade and $50 a day across the wallet (the bot can change these). Every Buy/Sell waits for your yes in the Grok Bot chat.
The Worker only ever signs swaps through the PancakeSwap V2 router (BSC) or the Uniswap V2 router (Ethereum) back to this same wallet,
plus the token approval for that router. It never sends coins to any other address.

## 5. Solana receive address (USDAILY, read-only)

This is a **separate** Solana wallet from the 0x EVM one. The dashboard only *shows* SOL and USDAILY
on it; there is no Solana trading route, so **do not** put a Solana key in Cloudflare.

1. In the same folder (`%USERPROFILE%\hot-wallet`), install the pinned packages (needs the internet just for this):
   ```
   cd %USERPROFILE%\hot-wallet
   npm install bip39@3.1.2 ed25519-hd-key@2.0.0 @solana/web3.js@1.98.4 bs58@5.0.0
   ```
2. Save `tools/new-solana-wallet.js` from the repo into that folder as `new-solana-wallet.js`.
3. Turn Wi-Fi off (recommended), then run: `node new-solana-wallet.js`
4. **Write the 12 words on paper**, in order. No photos, no files, no email, no chat.
5. Send Grok Bot **only** the public Solana address (base58, under **PUBLIC SOLANA ADDRESS**).
   Never send the 12 words or the secret key.
6. Receive USDAILY on Solana at that address (mint `CvbjdTr2JncrzyQG9i6wcFmwWRQZmjkZX6Tap6Mpmoon`).
   Don't send ETH, BNB, or Bitcoin there. The dashboard network picker has a Solana option
   for this address. Buy / Sell / Swap / Send stay disabled on Solana (no trading route yet).

## 6. Bitcoin wallet (view-only on the dashboard)

This is a **separate** Bitcoin wallet from the 0x EVM one and the Solana one. The dashboard Bitcoin card is **view-only**: it can show your balance and activity once you send Grok Bot the public `bc1q` address. Sends are not enabled yet.

1. In the same folder (`%USERPROFILE%\hot-wallet`), install the pinned packages (needs the internet just for this):
   ```
   cd %USERPROFILE%\hot-wallet
   npm install bip39@3.1.2 bip32@5.0.1 @bitcoinerlab/secp256k1@1.2.0 bitcoinjs-lib@7.0.5
   ```
2. Save `tools/new-btc-wallet.js` from the repo into that folder as `new-btc-wallet.js`.
3. Turn Wi-Fi off (recommended), then run: `node new-btc-wallet.js`
   Do not run `--test-vector` for a real wallet; that flag only checks a published test mnemonic.
4. **Write the 12 words on paper**, in order. No photos, no files, no email, no chat.
5. Add the **WIF** private key to Cloudflare yourself:
   **Workers & Pages** → **dap-otp** → **Settings** → **Variables and Secrets** → **+ Add**.
   Type: **Secret**. Name: **`BITCOIN_WALLET_PK`**. Value: the WIF line. Then **Deploy**.
   Do not change or remove any other variable on that page.
6. Send Grok Bot **only** the public Bitcoin address (starts with `bc1q`, under **PUBLIC BITCOIN ADDRESS**).
   Never send the 12 words or the private key.
7. Don't send ETH, BNB, Solana, or other coins to this Bitcoin address.

## 7. XRP Hot Wallet

This is a **separate** "XRP Hot Wallet" from the 0x EVM one, the Solana one, and the Bitcoin one.
It is also separate from the XRP Vault and from XRP on Coinbase. XRP sends are disabled, so **do not** put the XRP seed in Cloudflare.

1. In the same folder (`%USERPROFILE%\hot-wallet`), install the pinned package (needs the internet just for this):
   ```
   cd %USERPROFILE%\hot-wallet
   npm install xrpl@5.4.0
   ```
2. Save `tools/new-xrp-wallet.js` from the repo into that folder as `new-xrp-wallet.js`.
3. Turn Wi-Fi off (recommended), then run: `node new-xrp-wallet.js`
4. The secret (XRP family seed, ed25519) is saved **only** in `xrp-hot-wallet-secret.txt` in that folder. It is not printed on screen.
   Keep that file private: no email, no chat, no cloud. If you run the script again, it stops and keeps the existing file.
5. Send Grok Bot **only** the public XRP address (starts with `r`, under **PUBLIC XRP ADDRESS**).
   Never send the secret file or the seed.
6. Activate it: the XRP Hot Wallet is not active on the XRP Ledger until it holds at least **1 XRP** (the base reserve).
   **2 to 3 XRP** is safer. The reserve stays locked and can't be sent out.
7. No destination tag is needed when you send from Coinbase to your own XRP Hot Wallet.
   Don't send ETH, BNB, Solana, Bitcoin or other coins to this XRP address.

### XRP Vault (later, not set up yet)
The **XRP Vault** is a second, separate XRP wallet for long-term storage. When you're ready, in the same folder run:
`node new-xrp-wallet.js --vault`
It follows the same rules: the seed goes **only** into `xrp-vault-secret.txt` (never printed, never overwritten), and it never touches `xrp-hot-wallet-secret.txt`.
Keep a backup copy of that file offline. Send Grok Bot only the public `r` address. Like the Hot Wallet, it needs at least 1 XRP before it's active.
