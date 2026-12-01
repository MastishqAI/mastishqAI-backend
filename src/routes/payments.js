// Pro is a monthly subscription paid by auto-pay (Razorpay Subscriptions: UPI AutoPay or card mandate).
// Flow: /subscribe -> Razorpay Checkout -> /verify-subscription, then every month Razorpay charges and tells us by webhook.
const router = require("express").Router();
const { User, Payment } = require("../models");
const { auth, wrap, forgetUser } = require("../middleware");
const { PLAN, isPro, extendExpiry, verifyCheckout, verifySubscription, verifyWebhook } = require("../lib/billing");
const { LIMITS } = require("../lib/usage");
const { patchFor, canSubscribe, autopayOn } = require("../lib/subscription");
const rzp = require("../lib/razorpay");
const coupons = require("../lib/coupons");

const { configured, keyId, keySecret } = rzp;
const { flags } = require("../lib/flags");

// Credit one subscription payment exactly once (checkout verify and the webhook can both arrive for the same payment).
async function creditCharge(userId, payment) {
  let existing;
  try {
    existing = await Payment.findOneAndUpdate(
      { paymentId: payment.id },
      { $setOnInsert: { userId, orderId: `sub_${payment.id}`, paymentId: payment.id, amount: payment.amount || PLAN.amountPaise, currency: payment.currency || PLAN.currency, days: PLAN.days, status: "paid", paidAt: new Date(), method: payment.method || undefined } },
      { upsert: true, new: false },
    );
  } catch (e) { if (e.code === 11000) return false; throw e; }       // inserted at the same moment by the other path
  if (existing) return false;                                         // already credited
  const u = await User.findById(userId).select("planExpiresAt");
  await User.updateOne({ _id: userId }, { $set: { plan: "pro", planExpiresAt: extendExpiry(u?.planExpiresAt, PLAN.days) } });
  forgetUser(userId);
  return true;
}

// Credit a paid one-time order exactly once (older passes; checkout verify and the webhook can both arrive).
async function creditOrder(orderId, paymentId) {
  const pay = await Payment.findOneAndUpdate(
    { orderId, status: { $ne: "paid" } },
    { $set: { status: "paid", paymentId, paidAt: new Date() } },
    { new: true },
  );
  if (!pay) return false;
  const u = await User.findById(pay.userId).select("planExpiresAt");
  await User.updateOne({ _id: pay.userId }, { $set: { plan: "pro", planExpiresAt: extendExpiry(u?.planExpiresAt, pay.days) } });
  return true;
}

// what the upgrade screens need; the key ID is public, the secret never leaves the server
router.get("/config", wrap(async (_req, res) => res.json({
  success: true, enabled: configured() && flags.proEnabled, planName: flags.planName, offer: flags.proEnabled ? await coupons.featured() : null, keyId: configured() ? keyId() : null,
  amount: PLAN.amountPaise / 100, listAmount: PLAN.listPricePaise / 100, currency: PLAN.currency, days: PLAN.days, interval: "month", autopay: true,
  limits: { free: { ...LIMITS.free }, pro: { ...LIMITS.pro } },
})));

router.get("/status", auth, wrap(async (req, res) => {
  const u = await User.findById(req.user.id).select("plan planExpiresAt autopay subscriptionStatus autopayCancelledAt").lean();
  res.json({ success: true, plan: isPro(u) ? "pro" : "free", planExpiresAt: isPro(u) ? u.planExpiresAt : null, autopay: autopayOn(u), subscriptionStatus: u?.subscriptionStatus || null });
}));

// ---- monthly auto-pay ----
// does this discount code work, and what would the monthly price be? (nothing is counted here)
router.get("/coupon", auth, wrap(async (req, res) => {
  const r = await coupons.check(req.query.code);
  if (r.error) return res.status(404).json({ success: false, message: r.error });
  res.json({ success: true, code: r.coupon.code, percent: r.coupon.percent, label: r.coupon.label || "", amount: r.amountPaise / 100, listAmount: PLAN.amountPaise / 100 });
}));

router.post("/subscribe", auth, wrap(async (req, res) => {
  if (!configured()) return res.status(503).json({ success: false, message: "Payments are not available yet." });
  if (!flags.proEnabled) return res.status(503).json({ success: false, message: `${flags.planName} is not on sale right now. Please check back soon.` });
  const u = await User.findById(req.user.id).select("autopay subscriptionStatus");
  if (!canSubscribe(u)) return res.status(409).json({ success: false, message: "Auto-pay is already on for your account." });
  let amount = PLAN.amountPaise, code = null;
  if (req.body?.coupon) {
    const r = await coupons.redeem(req.body.coupon);            // reserves one use
    if (r.error) return res.status(400).json({ success: false, message: r.error });
    amount = r.amountPaise; code = r.coupon.code;
  }
  let sub;
  try {
    const planId = await rzp.ensurePlan(amount);
    sub = await rzp.createSubscription(planId, req.user.id);
  } catch (e) { if (code) await coupons.release(code); throw e; }   // the learner got nothing, so give the use back
  await User.updateOne({ _id: req.user.id }, { $set: { subscriptionId: sub.id, subscriptionStatus: "created", autopay: false, couponCode: code }, $unset: { autopayCancelledAt: 1 } });
  res.json({ success: true, subscriptionId: sub.id, keyId: keyId(), amount, currency: PLAN.currency, coupon: code });
}));

// called by the browser after Razorpay Checkout succeeds; the signature proves Razorpay (not the user) says the first payment went through
router.post("/verify-subscription", auth, wrap(async (req, res) => {
  const { razorpay_payment_id: paymentId, razorpay_subscription_id: subId, razorpay_signature: sig } = req.body || {};
  if (!verifySubscription(keySecret(), paymentId, subId, sig)) return res.status(400).json({ success: false, message: "Payment could not be verified." });
  const u = await User.findOne({ _id: req.user.id, subscriptionId: subId }).select("_id").lean();
  if (!u) return res.status(404).json({ success: false, message: "Subscription not found." });
  let amount = PLAN.amountPaise, method;
  try { const p = await rzp.fetchPayment(paymentId); if (p?.amount) amount = p.amount; method = p?.method; } catch { /* the signature already proves it; use the plan price */ }
  await creditCharge(req.user.id, { id: paymentId, amount, currency: PLAN.currency, method });
  await User.updateOne({ _id: req.user.id }, { $set: { subscriptionStatus: "active", autopay: true } });
  const fresh = await User.findById(req.user.id).select("plan planExpiresAt autopay").lean();
  res.json({ success: true, plan: isPro(fresh) ? "pro" : "free", planExpiresAt: fresh?.planExpiresAt, autopay: !!fresh?.autopay });
}));

// stop future charges; Pro stays until the month already paid for ends
router.post("/cancel-subscription", auth, wrap(async (req, res) => {
  const u = await User.findById(req.user.id).select("subscriptionId autopay subscriptionStatus");
  if (!u?.subscriptionId || !autopayOn(u)) return res.status(400).json({ success: false, message: "Auto-pay is not on for your account." });
  if (!configured()) return res.status(503).json({ success: false, message: "Payments are not available right now. Please try again later." });
  await rzp.cancelAtCycleEnd(u.subscriptionId);
  await User.updateOne({ _id: u._id }, { $set: { autopay: false, autopayCancelledAt: new Date() } });
  const fresh = await User.findById(u._id).select("plan planExpiresAt").lean();
  res.json({ success: true, planExpiresAt: isPro(fresh) ? fresh.planExpiresAt : null });
}));

// ---- one-time orders (older passes) ----
router.post("/order", auth, wrap(async (req, res) => {
  if (!configured()) return res.status(503).json({ success: false, message: "Payments are not available yet." });
  const order = await rzp.call("POST", "/orders", {
    amount: PLAN.amountPaise, currency: PLAN.currency,
    receipt: `pro_${String(req.user.id).slice(-8)}_${Date.now().toString(36)}`,
    notes: { userId: String(req.user.id), plan: "pro" },
  });
  await Payment.create({ userId: req.user.id, orderId: order.id, amount: PLAN.amountPaise, currency: PLAN.currency, days: PLAN.days });
  res.json({ success: true, orderId: order.id, amount: PLAN.amountPaise, currency: PLAN.currency, keyId: keyId() });
}));

router.post("/verify", auth, wrap(async (req, res) => {
  const { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: sig } = req.body || {};
  if (!verifyCheckout(keySecret(), orderId, paymentId, sig)) return res.status(400).json({ success: false, message: "Payment could not be verified." });
  const own = await Payment.findOne({ orderId, userId: req.user.id }).lean();
  if (!own) return res.status(404).json({ success: false, message: "Order not found." });
  await creditOrder(orderId, paymentId);
  const u = await User.findById(req.user.id).select("plan planExpiresAt").lean();
  res.json({ success: true, plan: isPro(u) ? "pro" : "free", planExpiresAt: u?.planExpiresAt });
}));

// Razorpay tells us about every monthly charge and about stopped subscriptions: set the webhook URL in the Razorpay dashboard,
// turn on the subscription.* and payment.captured events, and set RAZORPAY_WEBHOOK_SECRET.
router.post("/webhook", wrap(async (req, res) => {
  const secret = (process.env.RAZORPAY_WEBHOOK_SECRET || "").trim();
  const raw = Buffer.isBuffer(req.body) ? req.body : null;
  if (!verifyWebhook(secret, raw, req.headers["x-razorpay-signature"])) return res.status(400).json({ success: false });
  let ev; try { ev = JSON.parse(raw.toString("utf8")); } catch { return res.status(400).json({ success: false }); }
  const p = ev?.payload?.payment?.entity;
  const s = ev?.payload?.subscription?.entity;

  if (typeof ev.event === "string" && ev.event.startsWith("subscription.") && s?.id) {
    // find the learner by the subscription we created for them (the id is unguessable and the webhook is signed)
    const user = await User.findOne({ subscriptionId: s.id }).select("autopayCancelledAt");
    if (user) {
      if (ev.event === "subscription.charged" && p?.id) await creditCharge(user._id, p);
      const patch = patchFor(ev.event, user);
      if (patch) { await User.updateOne({ _id: user._id }, { $set: patch }); forgetUser(user._id); }
    }
  } else if ((ev.event === "payment.captured" || ev.event === "order.paid") && p?.order_id && p?.id) {
    const pay = await Payment.findOne({ orderId: p.order_id }).lean();
    if (pay && p.amount === pay.amount) await creditOrder(p.order_id, p.id);   // amount must match what we asked for
  }
  res.json({ success: true });
}));

module.exports = router;
module.exports.creditCharge = creditCharge;
