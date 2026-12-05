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
