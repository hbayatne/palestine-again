// adminAccess.js — free full access for named accounts only (no shared codes).
// ADMIN_EMAILS (env var on the backend) = comma list of emails, each optionally
// "email:YYYY-MM-DD" (access ends after that day, UTC). Removing an email from
// the env var revokes access on the next request; nothing is written to billing.
export const ADMIN_TIER = "pro";

export function parseAllowlist(raw = process.env.ADMIN_EMAILS) {
  const out = new Map();
  for (const part of String(raw || "").split(",")) {
    const item = part.trim();
    if (!item) continue;
    const m = item.match(/^([^:\s]+@[^:\s]+):(\d{4}-\d{2}-\d{2})$/);
    const email = (m ? m[1] : item).toLowerCase();
    if (!email.includes("@")) continue;
    const exp = m ? new Date(`${m[2]}T23:59:59Z`) : null;
    out.set(email, exp && !isNaN(exp.getTime()) ? exp : null);
  }
  return out;
}

export function isAllowlisted(email, now = new Date(), raw) {
  if (!email) return false;
  const list = parseAllowlist(raw);
  const key = String(email).trim().toLowerCase();
  if (!list.has(key)) return false;
  const exp = list.get(key);
  return !exp || now.getTime() <= exp.getTime();
}

// Apply the allowlist to a user row: allowlisted users get the top tier.
const logged = new Set();
export function withAdminAccess(user, now = new Date()) {
  if (!user || !isAllowlisted(user.email, now)) return user;
  const day = now.toISOString().slice(0, 10);
  const key = `${user.id}:${day}`;
  if (!logged.has(key)) {
    logged.add(key);
    console.log(`[access] admin allowlist grant user=${user.id} tier=${ADMIN_TIER} day=${day}`);
  }
  return { ...user, tier: ADMIN_TIER, admin_allowlist: true };
}
