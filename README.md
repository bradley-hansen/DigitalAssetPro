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

## Two-factor authentication (2FA)

Signed-in users can open **Security** (`security.html`, linked from the dashboard header) to verify their email, then enroll an **authenticator app (TOTP)** or **SMS**, and list/remove enrolled methods. Sign-in (email/password and Google) asks for the second factor when one is enrolled.

2FA requires **Firebase Authentication with Identity Platform** (the upgrade needs the Blaze pay-as-you-go plan; Identity Platform is free up to 50k monthly active users, SMS messages are billed per message). Until it's enabled the Security page shows "Two-factor needs the Identity Platform upgrade in Firebase console."

1. Firebase console → Authentication → Settings → **Upgrade to Firebase Authentication with Identity Platform** (accept billing / Blaze when prompted).
2. **SMS:** Authentication → Sign-in method → Advanced → **SMS Multi-factor Authentication** → Enable. Optionally set SMS region policy (e.g. allow only US). Add test phone numbers for testing if you like.
3. **TOTP (authenticator app):** not yet a console toggle; enable it once with the Identity Toolkit API (run by a project owner):

   ```bash
   curl -X PATCH "https://identitytoolkit.googleapis.com/admin/v2/projects/digitalassetpro/config?updateMask=mfa" \
     -H "Authorization: Bearer $(gcloud auth print-access-token)" \
     -H "X-Goog-User-Project: digitalassetpro" -H "Content-Type: application/json" \
     -d '{"mfa":{"state":"ENABLED","providerConfigs":[{"state":"ENABLED","totpProviderConfig":{"adjacentIntervals":5}}]}}'
   ```
   (If SMS MFA is also on, `"state":"ENABLED"` keeps it on; `providerConfigs` is just for TOTP.)
4. Sign in, open **Security**, verify your email, and add an authenticator app (and/or SMS).
