// masterCode.js — MASTER_ACCESS_CODE (Railway env var, never in git) unlocks
// every paid tier for a signed-in user, no payment. Constant-time compare;
// disabled when unset or shorter than 12 characters.
import { createHash, timingSafeEqual } from "node:crypto";

export function masterCodeMatches(input, secret = process.env.MASTER_ACCESS_CODE) {
  const want = String(secret || "").trim();
  if (want.length < 12 || typeof input !== "string") return false;
  const a = createHash("sha256").update(input.trim()).digest();
  const b = createHash("sha256").update(want).digest();
  return timingSafeEqual(a, b);
}

// The comp row id for a user: recorded like a subscription so the normal
// "best tier across active subscriptions" logic keeps it after Stripe events.
export const compSubscriptionId = (userId) => `comp_${userId}`;
