# HavenDue Pi payment backend (Netlify Functions)

User-to-App (U2A) Premium payment, three phases:
1. Frontend `Pi.createPayment` → `onReadyForServerApproval(paymentId)`
2. `/.netlify/functions/pi-payment-approve` verifies the user token
   (`GET api.minepi.com/v2/me`), fetches the payment, checks amount /
   `metadata.product === "premium"` / direction / owner, then calls
   `POST /v2/payments/{id}/approve` with `Authorization: Key $PI_API_KEY`.
3. `onReadyForServerCompletion(paymentId, txid)` →
   `/.netlify/functions/pi-payment-complete` re-validates, calls
   `POST /v2/payments/{id}/complete` with `{txid}`, and only then
   returns `{premium:true}`. Premium is never granted before that.

## Environment variables (per Netlify site, never in code/chat)
- `PI_API_KEY` — Server API Key from Pi Developer Portal.
  Test site: Testnet app's key. Main site: Mainnet app's key,
  only after the Incoming Multisig Wallet is approved/connected.
- `PREMIUM_PRICE_PI` — optional, defaults to `1`. Must match the
  amount the frontend sends; decide the real price before Mainnet.

## Current state
- Test copy (`test/index.html`): sandbox/Testnet, payments scope,
  buy button creates a 1 Test Pi payment. NOT yet published.
- Main app (`index.html`): unchanged, honest "coming soon".
- Tests: `node --test tests/pi-payment.test.mjs`

## Before Mainnet
- Decide Premium price; set `PREMIUM_PRICE_PI` + frontend amount.
- Remove/limit the free Premium preview.
- Persist entitlement server-side (currently device-local unlock
  after verified completion — acceptable for Testnet only).

## Cloudflare Pages migration (prepared locally 2026-12-25, NOT published)
Netlify free credits ran out (deploys paused), so the backend is
ported to Cloudflare Pages Functions. Nothing is live yet; publish
only with Konbi's explicit confirmation.

- Two Pages projects from this repo, no build command:
  - main: root directory `/`,    functions in `functions/api/*`
  - test: root directory `test`, functions in `test/functions/api/*`
- Endpoints: `/api/pi-payment-approve`, `/api/pi-payment-complete`,
  `/api/pi-payment-cancel`, `/api/pi-health` (same validation logic
  as the Netlify versions; shared lib duplicated per root:
  `functions/_lib/pi.mjs` == `test/functions/_lib/pi.mjs`).
- `_routes.json` in both roots limits Function invocation to
  `/api/*` so static traffic stays unlimited/free.
- Secrets per project (never in code/chat): `PI_API_KEY`
  (test project = Testnet key, main = Mainnet key after multisig
  approval), optional `PREMIUM_PRICE_PI`.
- Test frontend calls `HAVENDUE_TEST_BACKEND_ORIGIN` + `/api/...`
  on PiNet (placeholder `https://havendue-test.pages.dev` — confirm
  the real pages.dev name at project creation and update the
  constant + CSP connect-src if it differs).
- After projects exist: set secrets, verify `/api/pi-health`
  returns keyAccepted:true on test, update Pi portal URLs +
  domain verification for both apps, retest 1 Test Pi via PiNet.
- Rollback: `netlify/` + `netlify.toml` kept until Cloudflare is
  verified live; delete them only after a successful Testnet
  payment on Cloudflare.
- Tests: `node --test tests/pi-payment.test.mjs tests/pi-payment-cloudflare.test.mjs`
