// Pure helpers for monthly auto-pay (no database, no network).

// Razorpay webhook event name -> what we store as the subscription status
const EVENT_STATUS = {
  "subscription.authenticated": "authenticated", "subscription.activated": "active", "subscription.charged": "active", "subscription.resumed": "active",
  "subscription.pending": "pending", "subscription.halted": "halted", "subscription.cancelled": "cancelled", "subscription.completed": "completed",
  "subscription.paused": "paused", "subscription.expired": "expired",
};
const RUNNING = ["authenticated", "active", "pending"];       // the learner is still being charged every month

// What to change on the user for one webhook event. Returns null for events we ignore.
function patchFor(event, user = {}) {
  const status = EVENT_STATUS[event];
  if (!status) return null;
  const patch = { subscriptionStatus: status };
  // once a learner cancels auto-pay it never switches itself back on
  patch.autopay = RUNNING.includes(status) && !user.autopayCancelledAt;
  return patch;
}

// Is this learner still being charged each month?
const autopayOn = (u) => !!u?.autopay && RUNNING.includes(u.subscriptionStatus || "active");

// A learner may start auto-pay unless one is already running
const canSubscribe = (u) => !autopayOn(u);

// A payment that arrives twice (checkout and webhook) must only be credited once.
// `existing` is whatever was found for that payment id before inserting.
const alreadyCredited = (existing) => !!existing;

module.exports = { EVENT_STATUS, RUNNING, patchFor, autopayOn, canSubscribe, alreadyCredited };
