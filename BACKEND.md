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
