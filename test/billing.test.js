const test = require("node:test");
const assert = require("node:assert/strict");
const { isPro, extendExpiry, verifyCheckout, verifySubscription, verifyWebhook, hmac, PLAN } = require("../src/lib/billing");
const { patchFor, canSubscribe, autopayOn, alreadyCredited } = require("../src/lib/subscription");

const NOW = Date.parse("2026-11-16T00:00:00Z");

test("Pro is active only before the expiry date", () => {
  assert.equal(isPro({ plan: "pro", planExpiresAt: new Date(NOW + 1000) }, NOW), true);
  assert.equal(isPro({ plan: "pro", planExpiresAt: new Date(NOW - 1000) }, NOW), false);
  assert.equal(isPro({ plan: "free", planExpiresAt: new Date(NOW + 1000) }, NOW), false);
  assert.equal(isPro({ plan: "pro" }, NOW), false);
  assert.equal(isPro(null, NOW), false);
});

test("paying again adds time to what is left; an expired plan starts from now", () => {
  const left = new Date(NOW + 10 * 86400e3);
  assert.equal(extendExpiry(left, 30, NOW).getTime(), NOW + 40 * 86400e3);
  assert.equal(extendExpiry(new Date(NOW - 5 * 86400e3), 30, NOW).getTime(), NOW + 30 * 86400e3);
  assert.equal(extendExpiry(undefined, 30, NOW).getTime(), NOW + 30 * 86400e3);
});

test("checkout signature: valid passes; tampered, wrong secret or missing fails", () => {
  const sig = hmac("s3cret", "order_1|pay_1");
  assert.equal(verifyCheckout("s3cret", "order_1", "pay_1", sig), true);
  assert.equal(verifyCheckout("s3cret", "order_1", "pay_2", sig), false);
  assert.equal(verifyCheckout("other", "order_1", "pay_1", sig), false);
  assert.equal(verifyCheckout("s3cret", "order_1", "pay_1", undefined), false);
  assert.equal(verifyCheckout("", "order_1", "pay_1", sig), false);
});

test("webhook signature is checked over the raw body", () => {
  const body = Buffer.from('{"event":"payment.captured"}');
  const sig = hmac("whsec", body);
  assert.equal(verifyWebhook("whsec", body, sig), true);
  assert.equal(verifyWebhook("whsec", Buffer.from('{"event":"x"}'), sig), false);
  assert.equal(verifyWebhook("", body, sig), false);
});

test("default price is Rs 99 a month (Rs 1,000 struck out); each payment adds 30 days", () => {
  assert.equal(PLAN.amountPaise, 9900);
  assert.equal(PLAN.listPricePaise, 100000);
  assert.equal(PLAN.days, 30);
});

test("auto-pay checkout signature is HMAC of payment_id|subscription_id; tampered or missing parts fail", () => {
  const sig = hmac("secret", "pay_1|sub_1");
  assert.equal(verifySubscription("secret", "pay_1", "sub_1", sig), true);
  assert.equal(verifySubscription("secret", "pay_1", "sub_2", sig), false);
  assert.equal(verifySubscription("other", "pay_1", "sub_1", sig), false);
  assert.equal(verifySubscription("secret", "", "sub_1", sig), false);
  assert.equal(verifySubscription("secret", "pay_1", "sub_1", "x"), false);
  assert.equal(verifySubscription("secret", "sub_1|pay_1".split("|")[1], "sub_1", hmac("secret", "sub_1|pay_1")), false);   // order matters
});

test("webhook events map to a subscription status; stopped ones switch auto-pay off", () => {
  assert.deepEqual(patchFor("subscription.charged"), { subscriptionStatus: "active", autopay: true });
  assert.deepEqual(patchFor("subscription.authenticated"), { subscriptionStatus: "authenticated", autopay: true });
  assert.deepEqual(patchFor("subscription.pending"), { subscriptionStatus: "pending", autopay: true });
  for (const [ev, st] of [["subscription.halted", "halted"], ["subscription.cancelled", "cancelled"], ["subscription.completed", "completed"], ["subscription.paused", "paused"], ["subscription.expired", "expired"]]) {
    assert.deepEqual(patchFor(ev), { subscriptionStatus: st, autopay: false });
  }
  assert.equal(patchFor("payment.captured"), null);
});

test("a learner who cancelled auto-pay is never switched back on by a late webhook", () => {
  assert.deepEqual(patchFor("subscription.charged", { autopayCancelledAt: new Date() }), { subscriptionStatus: "active", autopay: false });
});

test("only one running auto-pay per learner; the same payment is credited once", () => {
  assert.equal(canSubscribe({ autopay: true, subscriptionStatus: "active" }), false);
  assert.equal(canSubscribe({ autopay: false, subscriptionStatus: "cancelled" }), true);
  assert.equal(canSubscribe({}), true);
  assert.equal(autopayOn({ autopay: true, subscriptionStatus: "halted" }), false);
  assert.equal(alreadyCredited(null), false);
  assert.equal(alreadyCredited({ _id: 1 }), true);
});

test("each monthly payment extends from the end of the month already paid, so charges never overlap or lose days", () => {
  const first = extendExpiry(undefined, 30, NOW);
  assert.equal(first.getTime(), NOW + 30 * 864e5);
  const second = extendExpiry(first, 30, NOW + 29 * 864e5);
  assert.equal(second.getTime(), NOW + 60 * 864e5);
});
