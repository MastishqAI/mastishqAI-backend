// Razorpay client for monthly auto-pay (Subscriptions API). The HTTP call is injectable so it can be tested without the network.
const { Setting } = require("../models");

const deps = { fetch: (...a) => fetch(...a) };
const keyId = () => (process.env.RAZORPAY_KEY_ID || "").trim();
const keySecret = () => (process.env.RAZORPAY_KEY_SECRET || "").trim();
const configured = () => !!(keyId() && keySecret());
const mode = () => (/^rzp_live_/.test(keyId()) ? "live" : "test");     // plans exist separately in test and live mode

async function call(method, path, body) {
  const r = await deps.fetch(`https://api.razorpay.com/v1${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: "Basic " + Buffer.from(`${keyId()}:${keySecret()}`).toString("base64") },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(data?.error?.description || "Payment provider error"); e.status = 502; throw e; }
  return data;
}

// A Razorpay plan cannot be edited, so each price gets its own plan; existing subscribers keep the price they signed up at.
async function ensurePlan(amountPaise) {
  const key = `${mode()}:${amountPaise}`;
  const row = await Setting.findOne({ key: "razorpayPlans" }).lean();
  if (row?.value?.[key]) return row.value[key];
  const plan = await call("POST", "/plans", {
    period: "monthly", interval: 1,
    item: { name: `Mastishq Pro monthly (Rs ${amountPaise / 100})`, amount: amountPaise, currency: "INR", description: "Mastishq.ai Pro, billed every month" },
  });
  await Setting.updateOne({ key: "razorpayPlans" }, { $set: { [`value.${key.replace(".", "_")}`]: plan.id } }, { upsert: true });
  return plan.id;
}

const createSubscription = (planId, userId) => call("POST", "/subscriptions", {
  plan_id: planId, total_count: 120, quantity: 1, customer_notify: 1, notes: { userId: String(userId), app: "mastishq" },
});
// stop at the end of the month already paid for, so the learner keeps what they paid for
const cancelAtCycleEnd = (subscriptionId) => call("POST", `/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`, { cancel_at_cycle_end: 1 });
const fetchPayment = (paymentId) => call("GET", `/payments/${encodeURIComponent(paymentId)}`);

module.exports = { deps, keyId, keySecret, configured, mode, call, ensurePlan, createSubscription, cancelAtCycleEnd, fetchPayment };
