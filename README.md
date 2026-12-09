# DigitalAssetPro.io

Static site hosted on GitHub Pages at **https://digitalassetpro.io**.

> **Personal use only, for now.** This is currently a private project for Bradley Hansen. The AI Invest dashboard is not a public service, is not offered to others, is not financial advice, and is not a brokerage. Accounts are not open to the public.

The company landing page (`index.html`) is public. Sign-in, sign-up, Security, and the dashboard are for Bradley’s own use.

## Sign-in

Sign-in uses [Firebase Authentication](https://firebase.google.com/docs/auth) (email/password and optional Google). The Firebase project stays on the free **Spark** plan. A Cloudflare Worker (`dap-otp`) handles email and phone verification at sign-up, plus a custom two-factor layer that runs after Firebase sign-in.

**Create account** (`signup.html`): email verification, then phone verification (SMS), then a password. An account is created only after both codes check out.

**Sign in** (`signin.html`):

- Email and password
- Continue with Google (a Google account can be linked, changed, or removed on the Security page; it cannot be the only remaining method if you try to remove it)
- Passwordless passkey sign-in (“Sign in with a passkey,” or browser autofill where supported)

**Two-factor authentication** (managed on `security.html`):

- Text message (Twilio Verify), authenticator app (TOTP), and passkeys (WebAuthn)
- Recovery codes, shown once when the first method is turned on
- A new device is always asked for a second factor once, including after Google sign-in — Google alone does not skip 2FA
- “Remember this device for 30 days” (on by default after a successful check) lists the device on Security and skips the code step on later visits; devices can be forgotten there
- Passwordless passkey sign-in counts as both factors and also issues or refreshes a trusted-device token

The 2FA check protects the dashboard, Security, and the balance API. It does not replace Firebase’s own sign-in, so it is a site-level layer, not Firebase MFA.

## Dashboard

The **AI Invest** dashboard (`dashboard.html`) is signed-in only (plus the 2FA check above).

- **My Balance** shows a snapshot of a single dedicated Robinhood account (cash, buying power, and holdings when present). The snapshot is pushed to the Worker and read by the dashboard; it is not live brokerage access from the page. A refresh button in the top-right of the card first updates holdings from live market prices (`GET /quotes`, qty × price; total = buying power + holdings), then asks the bot to pull a new Robinhood snapshot (`POST /rh/refresh`, 60s cooldown). The official snapshot swaps in silently when it lands (polls up to 5 minutes, resumes after a reload). `/rh/balance` is served `Cache-Control: no-store` and fetched with `cache: 'no-store'`. Cloudflare KV can still serve a colo a snapshot up to ~60s old, so after load the page quietly re-fetches for about a minute and applies a newer `asOf` when it appears.
- **Price chart.** Tapping a holding (My Balance) or a coin/stock name in the watchlist opens a CoinMarketCap-style chart (1D / 7D / 1M / 1Y / All, crosshair with price and America/New_York time). The header change is the move across the selected range; the position's gain/loss is in the "Your position" block. History comes from the Worker's cached `GET /chart?symbol=STRK&range=7d&asset=crypto` (owner + 2FA, or the bot token): Coinbase candles, then Kraken, then GeckoTerminal / DexScreener (for coins those exchanges do not list, including sub-penny tokens such as BABYDOGE), then CoinGecko for crypto, Yahoo for stocks. If the Worker's upstreams are throttled, the page falls back to GeckoTerminal, CoinGecko, or Coinbase from the browser. The modal also lists contract addresses when the asset has one.
- **Watchlist:** a Stocks / Crypto toggle. Stock rows and calls come from a value-investing engine that runs on the operator's machine and publishes to the Worker (`POST /bot/recs`, read by the dashboard with `GET /recs` behind sign-in and 2FA): SEC EDGAR fundamentals, an owner-earnings DCF (justified price-to-book for banks and insurers), margin of safety, quality checks, and candlestick/trend timing. Stock prices are the last daily close. Tap a call to see the reasoning. If no run is available the dashboard says "Recommendations unavailable" rather than showing sample numbers. Crypto rows (BTC, ETH, SOL, ZEC, XRP, DOGE, ADA, LINK) show live indicative USD prices from Coinbase (CoinGecko fallback), not Robinhood quotes, plus a speculative momentum setup from the engine. The Balance Growth chart plots the synced Robinhood MCP balance history (range selector: 1W–1Y and All). The Auto-Trader switch is a saved preference only and does not place orders. Not financial advice.
- **Wallet account (hot wallet).** A **Robinhood MCP / Wallet** toggle in My Balance switches to a separate hot wallet. Under the balance, a network picker chooses All EVM (Multi-Chain), BNB Smart Chain, Ethereum, Base, or Solana and filters the holdings list. EVM networks share one 0x receiving address (BNB Smart Chain and Base use the same address; do not send Solana, TON, or Bitcoin there); Solana uses a separate address set with `POST /bot/wallet/config` `{solAddress}` and never reuses the 0x key. Until that address is saved, the Solana tab shows **Solana wallet not set up yet**. Holdings: BNB (BSC), BABYDOGE (BSC, Base, Ethereum, and Solana CA / balance once a Solana address is set), ETH (Ethereum), SHIB and PEPE (Ethereum), plus $USDAILY on Solana (mint `CvbjdTr2JncrzyQG9i6wcFmwWRQZmjkZX6Tap6Mpmoon`, price from GeckoTerminal/DexScreener). Each row has chain badges. Total wallet balance and Available BNB stay live (never hardcoded). Tapping a coin opens its wallet sheet (network chips, per-network rows, contract addresses with copy and explorer links, Buy/Sell). Buy/Sell only creates an approval request (`POST /wallet/orders`, same signed order webhook with `venue: "hot_wallet"`); the Worker signs a swap only when the bot calls `POST /bot/wallet/execute` after Bradley says yes in chat. Swaps: PancakeSwap V2 (BNB↔BABYDOGE) and Uniswap V2 (ETH↔SHIB, ETH↔PEPE), allowlisted contracts only, $25/trade and $50/day caps, gas-reserve check. The private key is the Cloudflare secret `HOT_WALLET_PK` (set by Bradley in the dashboard; see `tools/HOT-WALLET-SETUP.md` and `tools/new-hot-wallet.js`). Balance reads race several public RPCs with a timeout; if every node fails for an asset, the Worker returns the last known good amount (flagged stale) instead of dropping the row.
- **Trade ticket and Orders panel** (stocks and crypto): the ticket only *queues* an order request (buy/sell, dollars or shares/coins, market or limit). Every request waits as “Awaiting approval” until Bradley approves it in the Grok Bot chat; only then is it placed in the Robinhood MCP account. Grok Bot can also suggest orders, which appear in the same queue. **Extended hours (stocks only):** the ticket's *Extended hours* checkbox (or `marketHours: "extended_hours"` on `POST /orders` / `/bot/orders`) marks a stock order for premarket (4:00–9:30 AM ET) or after hours (4:00–8:00 PM ET). It is limit-only: whole shares plus a required limit price (the Worker returns `extended_hours_limit_only` / `extended_hours_stocks_only` / `extended_hours_closed` on weekends); the approval hash covers it. When Bradley approves, the bot places it with the Robinhood MCP `place_equity_order` using `type: "limit"`, `limit_price`, `quantity` (whole shares) and `market_hours: "extended_hours"` (regular orders omit it). The Auto-Trader never sets it. Premarket / after-hours prices come from `GET /quotes?symbols=AAPL:stock&ext=1` (`ext` object and a market `session`: premarket, regular, after_hours, closed; Yahoo 1-minute extended bars vs the official regular close; see `worker/dap-otp/exthours.js`). The Orders panel shows each order’s status (Awaiting approval, Placed, Filled, Declined, …) and lets you cancel requests that are still awaiting approval.

## For developers

Cloudflare may cache site files for several hours. Every local module import and `<script>` / config URL shares one cache tag, currently **`?v=47`**. When you change any of those files, bump **all** of the tags together. Mixing versions (a new `dashboard.js` loaded with a stale `auth.js`, for example) will break sign-in or the dashboard on phones and other cached clients.

To preview locally, serve over HTTP (ES modules will not load from `file://`):

```bash
python3 -m http.server 8000
```

Then open `http://localhost:8000/`.
