// Discount codes. A code takes a percentage off the monthly Pro price for as long as the learner stays subscribed
// (a Razorpay plan has one fixed price, so the discounted price gets its own plan; see razorpay.ensurePlan).
const { Coupon } = require("../models");
const { PLAN } = require("./billing");

const MIN_PAISE = 100;               // Razorpay will not charge less than Rs 1

const normCode = (c) => String(c || "").toUpperCase().replace(/[^A-Z0-9_-]/g, "").slice(0, 20);
// price in paise after the discount
const discounted = (percent, base = PLAN.amountPaise) => Math.max(MIN_PAISE, Math.round((base * (100 - percent)) / 100));

// Checks the admin form. Returns { error } or { values }.
function clean(body = {}) {
  const code = normCode(body.code);
  if (code.length < 3) return { error: "The code must be 3 to 20 letters or numbers." };
  const percent = Math.round(Number(body.percent));
  if (!(percent >= 1 && percent <= 90)) return { error: "The discount must be between 1% and 90%." };
  let validUntil = null;
  if (body.validUntil) {
    validUntil = new Date(`${String(body.validUntil).slice(0, 10)}T23:59:59+05:30`);
    if (Number.isNaN(validUntil.getTime())) return { error: "That end date does not look right." };
    if (validUntil < new Date()) return { error: "The end date is in the past." };
  }
  const maxUses = body.maxUses === "" || body.maxUses == null ? 0 : Math.round(Number(body.maxUses));
  if (!(maxUses >= 0 && maxUses <= 1000000)) return { error: "Maximum uses must be 0 (no limit) or more." };
  if (percent < 100 && discounted(percent) >= PLAN.amountPaise && PLAN.amountPaise > MIN_PAISE) return { error: "That discount would not lower the price." };
  const message = String(body.message ?? body.label ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  return { values: { code, percent, validUntil, maxUses, message, label: message.slice(0, 60), showOnPlans: body.showOnPlans === undefined ? true : body.showOnPlans === true || body.showOnPlans === "true" } };
}

const liveFilter = (code, now = new Date()) => ({
  ...(code === undefined ? {} : { code: normCode(code) }), active: true,
  $and: [{ $or: [{ validUntil: null }, { validUntil: { $gt: now } }] }, { $or: [{ maxUses: 0 }, { $expr: { $lt: ["$used", "$maxUses"] } }] }],
});

// does this code work right now? (no use is counted)
async function check(code) {
  const c = await Coupon.findOne(liveFilter(code)).lean();
  if (!c) return { error: "That code is not valid, or it has expired." };
  return { coupon: c, amountPaise: discounted(c.percent) };
}
// count one use; two people racing for the last use cannot both get it
async function redeem(code) {
  const c = await Coupon.findOneAndUpdate(liveFilter(code), { $inc: { used: 1 } }, { new: true });
  return c ? { coupon: c, amountPaise: discounted(c.percent) } : { error: "That code is not valid, or it has expired." };
}
const release = (code) => Coupon.updateOne({ code: normCode(code), used: { $gt: 0 } }, { $inc: { used: -1 } }).catch(() => {});

// the offer the Plans screen advertises: the newest live code an admin chose to show
async function featured() {
  const c = await Coupon.findOne({ ...liveFilter(), showOnPlans: true }).sort("-createdAt").lean();
  return c ? { code: c.code, percent: c.percent, message: c.message || c.label || "", amount: discounted(c.percent) / 100 } : null;
}

module.exports = { featured, normCode, discounted, clean, check, redeem, release, MIN_PAISE };
