# DigitalAssetPro.io

Static site hosted on GitHub Pages at **https://digitalassetpro.io** (see `CNAME`).

- `index.html` – DigitalAssetPro.io company landing page.
- `signup.html` / `signin.html` – create an account / sign in (Firebase Authentication, email + password).
- `dashboard.html` – **AI Invest** dashboard (balance, AI Portfolio Manager, balance growth chart, watchlist, AI Auto-Trader). Signed-out visitors are redirected to `signin.html`.

> **Demo data only.** Every balance, price, chart and AI recommendation on the dashboard is clearly-labeled sample data. No brokerage is connected and no real trades are placed.

## How sign-in works

Authentication is handled by [Firebase Authentication](https://firebase.google.com/docs/auth) using the Firebase JS SDK loaded from the CDN (no build step). Passwords are never stored by this site or in the browser; Firebase hashes and stores them. The only file you edit is `firebase-config.js`.

| File | Purpose |
| --- | --- |
| `firebase-config.js` | Your Firebase web-app config (paste your values here) |
| `auth.js` | Firebase init + sign up / sign in / sign out / reset helpers, friendly error messages |
| `auth-pages.js` | Form logic for `signin.html` and `signup.html` |
| `dashboard.html`, `dashboard.js` | The protected dashboard |
| `styles.css` | Shared dark-navy AI Invest styling (responsive) |

## One-time setup (about 5 minutes)

1. **Create or pick a Firebase project** at <https://console.firebase.google.com>.
   Tip: a dedicated project (e.g. `digitalassetpro`) keeps these users separate from other apps such as Pixlynote.
2. **Enable Email/Password sign-in:** Build → Authentication → *Get started* → Sign-in method → **Email/Password** → Enable → Save.
3. **Register a web app:** Project settings (gear) → General → *Your apps* → **Web** (`</>`) → give it a nickname (Firebase Hosting is not needed) → Register app.
4. **Paste the config:** copy the `firebaseConfig` values shown into `firebase-config.js`, replacing every `PASTE_...` placeholder, and commit to `main`. (These values identify the project and are safe to publish; never commit a service-account key.)
5. **Authorize your domains:** Authentication → Settings → **Authorized domains** → Add domain:
   - `digitalassetpro.io`
   - `www.digitalassetpro.io` (if you use it)
   - `bradley-hansen.github.io` (the GitHub Pages domain)
   
   (`localhost` is authorized by default for local testing.)
6. **Create your account:** open <https://digitalassetpro.io/signup.html>, enter your email and a password (8+ characters), and you'll land on the dashboard. Next time, use <https://digitalassetpro.io/signin.html>.

### Optional: stop strangers from signing up

Sign-up is open to anyone who finds `signup.html`. Once your account exists, in Firebase console → Authentication → Settings → **User actions**, turn off **Enable create (sign-up)** so only existing accounts can sign in.

## Local testing

ES modules need http, not `file://`:

```bash
python3 -m http.server 8000
# then open http://localhost:8000/signup.html
```

## Hosting notes

GitHub Pages: repo Settings → Pages → *Deploy from a branch* → `main` / root, custom domain `digitalassetpro.io`, *Enforce HTTPS* on.

## Two-factor authentication (2FA) and Google account

**Security** (`security.html`, linked from the dashboard header) has:

- **Account info**: name, email, sign-in methods, and the linked **Google account** (shown from `providerData`). **Change** unlinks it and lets you pick another Google account (a Google address can't be edited in place). **Remove** unlinks after a confirm. Removal/change is blocked if Google is the only sign-in method left. Linking uses `linkWithPopup(GoogleAuthProvider)` with clear messages for `credential-already-in-use` and `account-exists-with-different-credential`. Google linking does **not** need Identity Platform.
- **Two switches**: Text message (SMS) and Authenticator app (TOTP / Google Authenticator), using Firebase `multiFactor`. Sensitive steps re-authenticate (password, Google, or an existing 2FA code) and handle `auth/requires-recent-login`. Sign-in (`auth-pages.js` + `mfa.js`) handles `auth/multi-factor-auth-required` for both factor types.

2FA requires **Firebase Authentication with Identity Platform** (needs the Blaze pay-as-you-go plan; free up to 50k monthly active users, SMS billed per message). Until that's done the switches show "Two-factor isn't enabled for this project yet".

1. Firebase console -> Authentication -> Settings -> **Upgrade to Firebase Authentication with Identity Platform** (accept billing / Blaze when prompted).
2. **SMS:** Authentication -> Sign-in method -> Advanced -> **SMS Multi-factor Authentication** -> Enable. Optionally set an SMS region policy (e.g. allow only US).
3. **TOTP (authenticator app):** not a console toggle; enable it once with the Identity Toolkit API (project owner):

   ```bash
   curl -X PATCH "https://identitytoolkit.googleapis.com/admin/v2/projects/digitalassetpro/config?updateMask=mfa" \
     -H "Authorization: Bearer $(gcloud auth print-access-token)" \
     -H "X-Goog-User-Project: digitalassetpro" -H "Content-Type: application/json" \
     -d '{"mfa":{"state":"ENABLED","enabledProviders":["PHONE_SMS"],"providerConfigs":[{"state":"ENABLED","totpProviderConfig":{"adjacentIntervals":5}}]}}'
   ```
4. Sign in, open **Security**, flip the switches.

## Verified sign-up (email code + SMS code)

`signup.html` no longer creates accounts in the browser. It talks to the **`dap-otp` Cloudflare Worker** (`worker/dap-otp/worker.js`, deployed at `https://dap-otp.brad-g-hansen.workers.dev`):

1. `POST /otp/send {email}`: emails a 6-digit code via Resend from `no-reply@digitalassetpro.io`. The code is stored only as a salted SHA-256 hash in KV, with a 10-minute TTL. Rate limits: 1/min and 5/hour per email, 20/hour per IP.
2. `POST /otp/verify {email, code}`: allows 5 attempts and then marks the email verified for 30 minutes.
3. `POST /phone/send {email, phone}` and `POST /phone/verify {email, phone, code}`: send and check an SMS code with Twilio Verify. The Verify service "DigitalAssetPro" is created automatically if `DAP_TWILIO_VERIFY_SID` isn't set.
4. `POST /account/create {email, phone, password, name}`: works only when **both** the email and the phone were verified. It creates the Firebase user server-side, and the page then signs in.

CORS allows only `https://digitalassetpro.io` and `https://www.digitalassetpro.io`. `GET /health` shows which integrations are configured.

**Worker secrets** (Cloudflare dashboard → Workers & Pages → dap-otp → Settings → Variables and Secrets → Add → type *Secret*):
- `DAP_RESEND_API_KEY`: a Resend key with *Sending access*, restricted to `digitalassetpro.io`.
- `DAP_TWILIO_ACCOUNT_SID` and `DAP_TWILIO_AUTH_TOKEN`. These can be a Twilio API Key SID (`SK...`) and that key's secret (Basic auth). The Verify v2 URLs this Worker calls do not include an Account SID, so an `AC...` SID is not required.
- Optional: `DAP_TWILIO_VERIFY_SID` and `DAP_OTP_PEPPER`.
- Recommended: `DAP_FIREBASE_SERVICE_ACCOUNT`. Paste the whole JSON from Firebase console → Project settings → Service accounts → *Generate new private key*.

With `DAP_FIREBASE_SERVICE_ACCOUNT` set, the Worker creates users with the admin API. Those users get `emailVerified: true` and the verified `phoneNumber`. After that, you can turn off **Enable create (sign-up)** under Firebase → Authentication → Settings → User actions, so nobody can skip the codes by calling Firebase directly. Note that this also blocks *new* Google sign-ups.

Without it, the Worker uses Firebase's public sign-up endpoint and keeps the verified phone in its KV `user:<uid>` record. This is **weaker**: someone could still call Firebase's public sign-up API directly and skip the codes.


## Robinhood MCP balance on the dashboard

The signed-in **My Balance** card reads a snapshot of the Robinhood MCP account (account id `rh:1263f24a5102f81e` only) from the `dap-otp` Worker. The watchlist, growth chart and AI recommendations stay sample data. No orders are placed from the site.

- `POST /rh/snapshot` — automation only. Header `Authorization: Bearer $DAP_SYNC_TOKEN`. Body: `{ "total": 0, "buyingPower": 0, "holdings": [{ "symbol", "qty", "value", "dayChange" }], "asOf": "<ISO-8601>" }`. Stored in KV.
- `GET /rh/balance` — browser only, header `Authorization: Bearer <Firebase ID token>`. The token is verified against Google's securetoken JWKs (`aud` and `iss` must be the `digitalassetpro` project). Data is returned only if the token's `email` or `sub` (uid) is in `DAP_OWNER_EMAILS`. `404` means not synced yet.

**Worker secrets / vars**
- `DAP_SYNC_TOKEN` (secret): random bearer token for the snapshot POST.
- `DAP_OWNER_EMAILS` (var): comma-separated emails and/or Firebase UIDs that may read the balance.

**Routine sync** (on the box):

1. Read the Robinhood MCP account only (`account_id` `rh:1263f24a5102f81e`). Do not read or mention any other Robinhood account, and do not place, review or cancel orders.
2. Build a JSON object `{total, buyingPower, holdings, asOf}` (`asOf` in UTC ISO-8601).
3. Pipe it to `/home/box/agent-data/dap/push-rh-snapshot.sh` (reads JSON on stdin, POSTs it with the token file; do not print the token).
