// billing.js — Stripe subscriptions. Server-side enforcement only: the webhook
// is the single source of truth that moves a user between tiers. Client-reported
// subscription state is never trusted.
import express from "express";
import Stripe from "stripe";
import { config } from "./config.js";
import { one, query } from "./db.js";
import { authRequired } from "./auth.js";
import { highestTier } from "./entitlements.js";
import { masterCodeMatches, compSubscriptionId } from "./masterCode.js";

const stripe = config.stripe.secretKey ? new Stripe(config.stripe.secretKey) : null;

// Guard: every billing route no-ops cleanly until Stripe is configured.
function requireStripe(req, res, next) {
  if (!stripe) return res.status(503).json({ error: "billing_unconfigured", message: "Stripe is not configured on this server yet." });
  next();
}

export const billingRouter = express.Router();

// Redeem the master access code: top tier (pro) with no payment. Body: { code }.
// Works even when Stripe is not configured.
const redeemAttempts = new Map();
billingRouter.post("/redeem", authRequired, async (req, res) => {
  const key = `${req.ip}|${req.user.id}`;
  const now = Date.now();
  const prev = redeemAttempts.get(key);
  const rec = prev && now - prev.t < 15 * 60 * 1000 ? prev : { n: 0, t: now };
  if (rec.n >= 5) return res.status(429).json({ error: "too_many_attempts" });
  rec.n += 1;
  redeemAttempts.set(key, rec);
  if (!masterCodeMatches(req.body?.code)) return res.status(403).json({ error: "invalid_code" });
  redeemAttempts.delete(key);
  await query(
    `INSERT INTO subscriptions (user_id, stripe_subscription_id, stripe_price_id, tier, status)
     VALUES ($1, $2, NULL, 'pro', 'active')
     ON CONFLICT (stripe_subscription_id) DO UPDATE SET tier = 'pro', status = 'active', updated_at = now()`,
    [req.user.id, compSubscriptionId(req.user.id)]
  );
  await query("UPDATE users SET tier = 'pro', updated_at = now() WHERE id = $1", [req.user.id]);
  res.json({ ok: true, tier: "pro" });
});

// Start a Checkout session for a plan. Body: { plan: "lite" | "pro" }.
billingRouter.post("/checkout", requireStripe, authRequired, async (req, res) => {
  const plan = String(req.body?.plan || "").toLowerCase();
  const priceId = config.stripe.prices[plan];
  if (!priceId) return res.status(400).json({ error: "invalid_plan", message: "Plan must be 'lite' or 'pro' and have a configured price." });

  // Reuse or create the Stripe customer for this user.
  let customerId = req.user.stripe_customer_id;
  if (!customerId) {
    const customer = await stripe.customers.create({ email: req.user.email, metadata: { user_id: String(req.user.id) } });
    customerId = customer.id;
    await query("UPDATE users SET stripe_customer_id = $1, updated_at = now() WHERE id = $2", [customerId, req.user.id]);
  }

  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    customer: customerId,
    line_items: [{ price: priceId, quantity: 1 }],
    allow_promotion_codes: true,
    success_url: `${config.appBaseUrl}/?billing=success`,
    cancel_url: `${config.appBaseUrl}/?billing=cancelled`,
    metadata: { user_id: String(req.user.id), plan },
  });
  res.json({ url: session.url });
});

// Open the Stripe billing portal (manage/cancel).
billingRouter.post("/portal", requireStripe, authRequired, async (req, res) => {
  if (!req.user.stripe_customer_id) return res.status(400).json({ error: "no_customer" });
  const session = await stripe.billingPortal.sessions.create({
    customer: req.user.stripe_customer_id,
    return_url: config.appBaseUrl,
  });
  res.json({ url: session.url });
});

// Statuses that keep a paid tier (past_due = grace while Stripe retries the card).
const ACTIVE_STATUSES = ["trialing", "active", "past_due"];

// Map a Stripe price id back to our tier name.
function tierForPrice(priceId) {
  if (priceId && priceId === config.stripe.prices.pro) return "pro";
  if (priceId && priceId === config.stripe.prices.lite) return "lite";
  return "free";
}

async function syncSubscription(sub) {
  const customerId = sub.customer;
  const user = await one("SELECT * FROM users WHERE stripe_customer_id = $1", [customerId]);
  if (!user) return;
  const priceId = sub.items?.data?.[0]?.price?.id || null;
  const active = ACTIVE_STATUSES.includes(sub.status);
  const tier = active ? tierForPrice(priceId) : "free";
  // Newer Stripe API versions moved current_period_end onto the subscription item.
  const periodEnd = sub.current_period_end || sub.items?.data?.[0]?.current_period_end || null;

  await query(
    `INSERT INTO subscriptions (user_id, stripe_subscription_id, stripe_price_id, tier, status, current_period_end, cancel_at_period_end)
     VALUES ($1,$2,$3,$4,$5,to_timestamp($6),$7)
     ON CONFLICT (stripe_subscription_id) DO UPDATE SET
       stripe_price_id = EXCLUDED.stripe_price_id, tier = EXCLUDED.tier, status = EXCLUDED.status,
       current_period_end = EXCLUDED.current_period_end, cancel_at_period_end = EXCLUDED.cancel_at_period_end, updated_at = now()`,
    [user.id, sub.id, priceId, tier, sub.status, periodEnd, sub.cancel_at_period_end || false]
  );
  // users.tier = best tier across ALL of the user's still-active subscriptions, so a
  // late "deleted" event for an old plan can't downgrade someone on a newer plan.
  const rows = await query(
    "SELECT tier FROM subscriptions WHERE user_id = $1 AND status = ANY($2::text[])",
    [user.id, ACTIVE_STATUSES]
  );
  const best = highestTier((rows.rows || rows || []).map((r) => r.tier));
  await query("UPDATE users SET tier = $1, updated_at = now() WHERE id = $2", [best, user.id]);
}

// Stripe webhook. MUST receive the raw body — index.js mounts it with
// express.raw before the JSON parser. This is the only path that changes tiers.
export async function stripeWebhookHandler(req, res) {
  if (!stripe) return res.status(503).end();
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers["stripe-signature"], config.stripe.webhookSecret);
  } catch (e) {
    return res.status(400).send(`Webhook signature verification failed: ${e.message}`);
  }
  try {
    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded": {
        const s = event.data.object;
        if (s.subscription) {
          const sub = await stripe.subscriptions.retrieve(s.subscription);
          await syncSubscription(sub);
        }
        break;
      }
      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted": {
        // Stripe does not guarantee delivery order, and a retried old event would carry a stale
        // status (e.g. a late "updated: active" after "deleted"). Re-read the subscription so the
        // tier always follows Stripe's current state, not the event snapshot.
        const snap = event.data.object;
        let current = snap;
        try {
          current = await stripe.subscriptions.retrieve(snap.id);
        } catch (e) {
          if (e?.code !== "resource_missing") throw e; // gone entirely: fall back to the event
        }
        await syncSubscription(current);
        break;
      }
      default:
        break; // ignore the rest
    }
    res.json({ received: true });
  } catch (e) {
    console.error("[billing] webhook handling error:", e);
    res.status(500).json({ error: "webhook_handler_failed" });
  }
}
