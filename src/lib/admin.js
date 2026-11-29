// Pure helpers for the admin panel (no database, no network) so they are easy to test.

// Values an admin can change from Settings (copied here by lib/settings.js); the environment is the fallback
const cfg = { usdInr: null, budgetInr: null };
// US$ -> rupees for the cost cards. Override with USD_INR in the environment or from Settings.
const usdToInr = () => cfg.usdInr || Number(process.env.USD_INR) || 93;
const dailyBudgetInr = () => cfg.budgetInr || Number(process.env.AI_DAILY_BUDGET_INR) || null;
const inr = (usd) => Math.round((Number(usd) || 0) * usdToInr() * 100) / 100;

// "+12%" style change between two numbers; null when there is nothing to compare with
function pctChange(now, before) {
  if (!before) return now ? null : 0;
  return Math.round(((now - before) / before) * 1000) / 10;
}

// Page size and offset from query strings, kept inside safe limits
function paging(query = {}, { max = 50, def = 20 } = {}) {
  const asked = parseInt(query.limit, 10);
  const limit = asked >= 1 ? Math.min(asked, max) : def;
  const pageAsked = parseInt(query.page, 10);
  const page = pageAsked >= 1 ? pageAsked : 1;
  return { limit, page, skip: (page - 1) * limit };
}

// Who may suspend whom. Returns an error message, or "" when it is allowed.
function suspendProblem({ actorId, target, adminCount = 2 }) {
  if (!target) return "Learner not found";
  if (String(target._id) === String(actorId)) return "You cannot suspend your own account.";
  if (target.role === "admin") return adminCount <= 1 ? "You cannot suspend the last admin." : "Admins cannot be suspended from here. Change their role first.";
  if (target.status === "suspended") return "This learner is already suspended.";
  return "";
}

// a****@gmail.com  and  +91 98**** 4410  for admins who may not see contact details
const maskEmail = (e = "") => { const [u, d] = String(e).split("@"); return d ? `${u.slice(0, 1)}••••@${d}` : "••••"; };
const maskPhone = (p = "") => (p ? `${String(p).slice(0, 6)}•••• ${String(p).slice(-4)}` : "");

// escape user input before it is used inside a MongoDB $regex
const escapeRegex = (s = "") => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Start of today (India time) as a UTC Date, and the same N days earlier
function dayStartIST(now = Date.now(), daysBack = 0) {
  const ist = now + 5.5 * 3600e3;
  const midnight = ist - (ist % 86400e3) - daysBack * 86400e3;
  return new Date(midnight - 5.5 * 3600e3);
}

module.exports = { maskEmail, maskPhone, cfg, dailyBudgetInr, usdToInr, inr, pctChange, paging, suspendProblem, escapeRegex, dayStartIST };
