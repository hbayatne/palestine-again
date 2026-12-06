# Stripe checklist for every app we own (current and future)

Default account: **the company Stripe account** unless a product clearly needs its own account.
Rule: code reads keys from env vars only. Test mode now; going live means changing env var VALUES only, never code.

## 1. Env var names (standard set)
| Name | Value shape | Where used |
|---|---|---|
| `STRIPE_SECRET_KEY` | `rk_test_…` / `rk_live_…` (restricted key preferred) or `sk_test_…` / `sk_live_…` | server only |
| `STRIPE_WEBHOOK_SECRET` | `whsec_…` from the Dashboard endpoint (test and live endpoints have different secrets) | server only |
| `STRIPE_PUBLISHABLE_KEY` (or `VITE_STRIPE_PUBLISHABLE_KEY` for Vite builds) | `pk_test_…` / `pk_live_…` | browser, only if using embedded Elements |
| `STRIPE_PRICE_<PLAN>` | `price_…` recurring Price per plan (Price IDs differ between test and live) | subscriptions |
| `PUBLIC_BASE_URL` | `https://<public host>` | success/cancel/portal return URLs |
| `<APP>_LINK_<PACKAGE>` (e.g. `CGA_LINK_STARTER`) | `https://buy.stripe.com/…` | Payment Link buttons; hide the button when unset |
Mode check: an app should report `test`/`live` from the key prefix (`sk_live_`/`rk_live_` = live) on an admin-only status page.

## 2. Checkout Sessions vs Payment Links
- **Payment Links**: no code. Good for fixed packages, deposits, a "pay us" button on a website, or texting a link. Customer-chosen amounts are supported. Fulfilment is manual or by webhook. "Copy to live mode" (Payment Links > ⋯) copies a test link once the account is activated.
- **Checkout Sessions**: server creates a session per purchase. Use when the payment must be tied to a user, a deal or a vehicle (metadata, `client_reference_id`), for subscriptions that unlock features, or for dynamic amounts.
- Never send `payment_method_types`. Methods (cards, wallets, ACH/us_bank_account) come from Dashboard > Settings > Payments > Payment methods, which are set separately in test and live mode. Use a payment method configuration or `excluded_payment_method_types` to restrict.

## 3. Webhook events to handle (endpoint `POST /api/stripe/webhook`, raw body, signature verified)
- One-time payments: `checkout.session.completed` (check `payment_status`: `paid` vs `unpaid` for ACH), `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `payment_intent.succeeded`, `payment_intent.processing`, `payment_intent.payment_failed`.
- Subscriptions: `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, `invoice.payment_failed`.
- Refunds/disputes (record, alert a human): `charge.refunded`, `charge.dispute.created`.
- Handler rules: verify signature, be idempotent on `event.id`, return 2xx fast, never 500 on unknown types, never trust the success page for fulfilment.

## 4. Entitlement
- The webhook is the only writer of plan/paid status. Store `stripe_customer_id`, `stripe_subscription_id`, tier, status, `current_period_end` per user.
- Unlock for status `active` or `trialing`; lock on `canceled`, `unpaid`, `incomplete_expired` (decide on a `past_due` grace period).
- Put the user id and tier in `client_reference_id` and `metadata` (and `subscription_data.metadata`) so events map back to the account.

## 5. Customer portal
- Server looks up the SIGNED-IN user's own `stripe_customer_id` and creates the portal session. Never accept a customer id from the request body.
- Configure the portal (cancel, change plan, update card, invoices) in the Dashboard in both modes.

## 6. ACH (us_bank_account)
- Enable in Payment methods (test and live). Fees ~0.8% capped at $5, versus cards ~2.9% + 30¢ (~$145 on $5k). Default for car deposits/down payments.
- Funds settle in a few business days: mark "processing" on `checkout.session.completed` with `payment_status=unpaid` / `payment_intent.processing`, and "paid" only on `async_payment_succeeded` / `payment_intent.succeeded`. Handle failures (`async_payment_failed`, `payment_intent.payment_failed`) by reopening the deposit and alerting staff.

## 7. Test → live switch (env vars only)
1. Activate the Stripe account (business details, ID, EIN, bank).
2. Recreate in live mode: Products/Prices (new `price_…` ids), Payment Links (Copy to live mode), webhook endpoint (new `whsec_…`), payment methods, portal settings, branding.
3. In Railway Variables, replace `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_*`, publishable key and `*_LINK_*` with the live values. Redeploy only with Hadi's OK.
4. Check the admin status page shows `live`, make one small real payment, refund it.

## 8. Key storage
- Keys live ONLY in Railway service Variables (Hadi pastes them himself). Never in git, chat, docs, screenshots, logs or `.replit`/`.env` files that are committed. `.env.example` holds names with empty values.
- Use restricted keys (`rk_`) with only the permissions the app needs. Rotate any key that was ever committed or pasted.

## 9. db:push / migration safety
- Billing schema changes must be ADDITIVE: new tables or new nullable/defaulted columns. No drops, renames or type changes.
- Prove it before merge: generate a migration from `main`'s schema and from the PR's schema (`drizzle-kit generate` twice) and grep the second one for `DROP|RENAME|ALTER COLUMN|TRUNCATE` (must be 0).
- `drizzle-kit push` compares against the LIVE database, so drift between prod and `main` can still produce drops. Never run it with `--force` in a pre-deploy command; without `--force` a data-loss prompt fails the deploy instead of dropping data.

## 10. Receipts and branding
- Dashboard > Settings > Branding: logo, icon, colors (both modes). Settings > Public details: business name, support email/phone, website. Statement descriptor e.g. `CAR PLACE DALLAS` (≤22 chars).
- Settings > Customer emails: turn on successful-payment and refund receipts.
- Customer-facing text never calls Hadi "the owner".
