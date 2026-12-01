// Suspending a learner: a reason category, a note, and for how long. Timed suspensions lift themselves.
const { User } = require("../models");
const { forgetUser } = require("../middleware");

const CATEGORIES = {
  abuse: "Abusive or inappropriate chat",
  spam: "Spam or fake account",
  cheating: "Cheating or sharing answers",
  fraud: "Payment fraud or chargeback",
  other: "Other",
};
const HOURS = { "24h": 24, "7d": 24 * 7, "30d": 24 * 30, forever: null };   // null = until an admin lifts it

// Checks the form. Returns { error } or { category, duration, until, reason, note }.
function plan(body = {}, now = Date.now()) {
  // older callers send only a "reason": treat it as "Other" with that note, until an admin lifts it
  if (!body.category && body.reason) body = { ...body, category: "other", note: body.reason };
  const category = String(body.category || "");
  if (!CATEGORIES[category]) return { error: "Please choose a reason." };
  const duration = String(body.duration || "forever");
  if (!(duration in HOURS)) return { error: "Choose how long the suspension lasts." };
  const note = String(body.note || "").replace(/\s+/g, " ").trim().slice(0, 300);
  if (category === "other" && !note) return { error: "Please describe the reason." };
  const until = HOURS[duration] ? new Date(now + HOURS[duration] * 3600e3) : null;
  return { category, duration, until, note, reason: note ? `${CATEGORIES[category]}: ${note}` : CATEGORIES[category] };
}

// put the suspension on a loaded user document (the caller saves and signs them out)
function apply(user, p, now = new Date()) {
  user.status = "suspended"; user.suspendedAt = now; user.suspendReason = p.reason; user.suspendCategory = p.category; user.suspendedUntil = p.until || undefined;
}
function clear(user) {
  user.status = "active"; user.suspendedAt = undefined; user.suspendReason = undefined; user.suspendCategory = undefined; user.suspendedUntil = undefined;
}

// reinstate everyone whose timed suspension has ended; returns how many
async function liftExpired(now = new Date()) {
  const due = await User.find({ status: "suspended", suspendedUntil: { $ne: null, $lte: now } }).select("_id").lean();
  if (!due.length) return 0;
  await User.updateMany({ _id: { $in: due.map((d) => d._id) } }, { $set: { status: "active" }, $unset: { suspendedAt: 1, suspendReason: 1, suspendCategory: 1, suspendedUntil: 1 } });
  due.forEach((d) => forgetUser(d._id));
  return due.length;
}

module.exports = { CATEGORIES, HOURS, plan, apply, clear, liftExpired };
