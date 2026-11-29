// Settings: plan price and AI limits, security (sessions, ownership), integration status, data export, and refunds.
const router = require("express").Router();
const mongoose = require("mongoose");
const { User, Payment, RefreshToken, AdminRole, UserStats } = require("../models");
const { wrap, need, superOnly, forgetUser } = require("../middleware");
const { allows } = require("../lib/permissions");
const { audit } = require("../lib/audit");
const { maskEmail, maskPhone } = require("../lib/admin");
const { currentPlatform, cleanPlatform, savePlatform, estimateCosts, getOwnerId, setOwnerId } = require("../lib/settings");
const { toCsv } = require("../lib/csv");
const { revokeFamily } = require("../lib/session");
const storage = require("../lib/storage");

const okId = (id) => mongoose.isValidObjectId(id);
const deviceOf = (ua = "") => (/Android/i.test(ua) ? "Android" : /iPhone|iPad|iOS/i.test(ua) ? "iOS" : /Windows/i.test(ua) ? "Windows" : /Mac OS/i.test(ua) ? "Mac" : /Linux/i.test(ua) ? "Linux" : "Browser");

// ---------- platform settings ----------
router.get("/settings", need("settings"), wrap(async (req, res) => {
  res.json({ success: true, platform: currentPlatform(), estimate: estimateCosts(), canEdit: allows(req.perms, "settings", "edit"), canExport: allows(req.perms, "settings", "export") });
}));

router.patch("/settings/platform", need("settings", "edit"), wrap(async (req, res) => {
  const before = currentPlatform();
  const { values, error } = cleanPlatform(req.body, before);
  if (error) return res.status(400).json({ success: false, message: error });
  await savePlatform(values, req.user.id);
  const changed = Object.keys(values).filter((k) => JSON.stringify(values[k]) !== JSON.stringify(before[k]));
  await audit(req, "settings.update", { targetType: "settings", targetLabel: "Platform settings", detail: { changed, before: Object.fromEntries(changed.map((k) => [k, before[k]])), after: Object.fromEntries(changed.map((k) => [k, values[k]])) } });
  res.json({ success: true, platform: currentPlatform(), estimate: estimateCosts() });
}));

// ---------- security: admin sessions and ownership ----------
router.get("/settings/security", need("settings"), wrap(async (req, res) => {
  const admins = await User.find({ role: "admin" }).select("name email").lean();
  const rows = await RefreshToken.find({ userId: { $in: admins.map((a) => a._id) }, revokedAt: null, expiresAt: { $gt: new Date() } }).sort("-createdAt").limit(200).lean();
  const seen = new Set(), sessions = [];
  for (const r of rows) {
    if (seen.has(r.family)) continue; seen.add(r.family);
    const a = admins.find((x) => String(x._id) === String(r.userId));
    sessions.push({ family: r.family, admin: a?.name || "Admin", email: a ? (allows(req.perms, "learner_pii", "view") ? a.email : maskEmail(a.email)) : "", device: deviceOf(r.userAgent), ip: r.ip || "", at: r.createdAt, current: false });
  }
  const owner = await getOwnerId();
  const ownerUser = owner ? await User.findById(owner).select("name email").lean() : null;
  res.json({ success: true, sessions, owner: ownerUser ? { id: ownerUser._id, name: ownerUser.name, email: ownerUser.email } : null, isOwner: owner === String(req.user.id), twoStep: "Admins sign in with Google, so Google's own 2-step verification protects each account." });
}));

router.post("/settings/sessions/revoke", superOnly, wrap(async (req, res) => {
  const family = String(req.body.family || "");
  if (!family) return res.status(400).json({ success: false, message: "Choose a session." });
  const row = await RefreshToken.findOne({ family }).lean();
  if (!row) return res.status(404).json({ success: false, message: "Session not found." });
  const target = await User.findById(row.userId).select("email role").lean();
  if (target?.role !== "admin") return res.status(400).json({ success: false, message: "Only admin sessions can be ended here." });
  await revokeFamily(family);
  await audit(req, "session.revoke", { targetType: "session", targetLabel: target.email });
  res.json({ success: true });
}));

// step 2 of "Transfer ownership": what will change
router.post("/settings/transfer/check", superOnly, wrap(async (req, res) => {
  if ((await getOwnerId()) !== String(req.user.id)) return res.status(403).json({ success: false, message: "Only the current owner can transfer ownership." });
  const t = await User.findOne({ email: String(req.body.email || "").trim().toLowerCase(), role: "admin" }).select("name email adminRoleId status").lean();
  if (!t) return res.status(404).json({ success: false, message: "That person is not an admin yet. Invite them from the Admin team page first." });
  if (String(t._id) === String(req.user.id)) return res.status(400).json({ success: false, message: "You are already the owner." });
  if (t.status === "suspended") return res.status(400).json({ success: false, message: "That account is suspended." });
  const roles = await AdminRole.find().select("name").lean();
  res.json({ success: true, target: { id: t._id, name: t.name, email: t.email, currentRole: t.adminRoleId ? roles.find((r) => String(r._id) === String(t.adminRoleId))?.name || "Custom role" : "Super Admin" }, roles: roles.map((r) => ({ id: r._id, name: r.name })),
    impact: ["They become the Super Admin and owner, with unrestricted access.", "You keep admin access with the role you choose next, and can no longer manage roles, the admin team or ownership.", "Every change is written to the audit log."] });
}));

router.post("/settings/transfer", superOnly, wrap(async (req, res) => {
  if ((await getOwnerId()) !== String(req.user.id)) return res.status(403).json({ success: false, message: "Only the current owner can transfer ownership." });
  if (String(req.body.confirm || "").trim() !== "TRANSFER") return res.status(400).json({ success: false, message: "Type TRANSFER to confirm." });
  if (!okId(req.body.roleId)) return res.status(400).json({ success: false, message: "Choose the role you will keep." });
  const [t, role] = await Promise.all([User.findOne({ email: String(req.body.email || "").trim().toLowerCase(), role: "admin" }), AdminRole.findById(req.body.roleId)]);
  if (!t || String(t._id) === String(req.user.id) || t.status === "suspended") return res.status(400).json({ success: false, message: "Choose another active admin." });
  if (!role) return res.status(400).json({ success: false, message: "That role no longer exists." });
  t.adminRoleId = undefined; await t.save();
  await User.updateOne({ _id: req.user.id }, { adminRoleId: role._id });
  await setOwnerId(t._id, req.user.id);
  forgetUser(t._id); forgetUser(req.user.id);
  await audit(req, "owner.transfer", { targetType: "user", targetId: t._id, targetLabel: t.email, detail: { yourNewRole: role.name } });
  res.json({ success: true });
}));

// ---------- integrations (status only: keys live in the server environment) ----------
router.get("/settings/integrations", need("settings"), wrap(async (req, res) => {
  const env = (k) => (process.env[k] || "").trim();
  const rz = env("RAZORPAY_KEY_ID");
  res.json({ success: true, integrations: [
    { key: "razorpay", name: "Razorpay", purpose: "Pro payments", connected: !!(rz && env("RAZORPAY_KEY_SECRET")), detail: rz ? `${/^rzp_live/.test(rz) ? "Live" : "Test"} mode · webhook ${env("RAZORPAY_WEBHOOK_SECRET") ? "secret set" : "secret missing"}` : "Keys not set" },
    { key: "google", name: "Google sign-in", purpose: "Learner and admin login", connected: !!env("GOOGLE_CLIENT_ID"), detail: env("GOOGLE_CLIENT_ID") ? "Client ID set" : "Client ID missing" },
    { key: "openai", name: "OpenAI", purpose: "Quizzes, answer checks, Ask AI", connected: !!env("OPENAI_API_KEY"), detail: `Writer ${env("OPENAI_MODEL") || "gpt-4o-mini"} · checker ${env("OPENAI_VERIFY_MODEL") || "gpt-4.1"}` },
    { key: "storage", name: "File storage", purpose: "Learner uploads", connected: true, detail: storage.mode() === "s3" ? "Amazon S3" : "Local disk (set S3_BUCKET for production)" },
    { key: "email", name: "Email", purpose: "Support and notification emails", connected: false, detail: "No email provider is connected yet" },
    { key: "analytics", name: "Google Analytics 4", purpose: "Website analytics", connected: false, detail: "Not connected" },
  ], note: "Keys and secrets are kept in the server environment and are never shown here. Change them in the server's .env file and restart." });
}));

// ---------- data export (CSV) ----------
router.get("/settings/export/:what", need("settings", "export"), wrap(async (req, res) => {
  if (String(req.query.confirm || "") !== "EXPORT") return res.status(400).json({ success: false, message: "Type EXPORT to confirm." });
  const what = req.params.what;
  const pii = allows(req.perms, "learner_pii", "view");
  let csv, rows;
  if (what === "learners") {
    rows = await User.find({ role: "student" }).sort("createdAt").select("name email phone goalName plan planExpiresAt status createdAt").lean();
    const stats = await UserStats.find().select("userId totalXp currentStreak accuracy").lean();
    const by = Object.fromEntries(stats.map((s) => [String(s.userId), s]));
    csv = toCsv(rows, [["Name", "name"], ["Email", (r) => (pii ? r.email : maskEmail(r.email))], ["Phone", (r) => (pii ? r.phone : maskPhone(r.phone))], ["Target exam", "goalName"],
      ["Pro", (r) => (r.plan === "pro" && r.planExpiresAt && new Date(r.planExpiresAt) > new Date() ? "yes" : "no")], ["Status", (r) => r.status || "active"], ["Points", (r) => by[String(r._id)]?.totalXp || 0], ["Streak", (r) => by[String(r._id)]?.currentStreak || 0], ["Joined", "createdAt"]]);
  } else if (what === "payments") {
    rows = await Payment.find().sort("-createdAt").populate("userId", "name email").lean();
    csv = toCsv(rows, [["Date", (r) => r.paidAt || r.createdAt], ["Learner", (r) => r.userId?.name || ""], ["Email", (r) => (pii ? r.userId?.email : maskEmail(r.userId?.email))], ["Order", "orderId"], ["Payment", "paymentId"], ["Amount (INR)", (r) => (r.amount || 0) / 100], ["Status", "status"]]);
  } else return res.status(404).json({ success: false, message: "Unknown export." });
  await audit(req, "data.export", { targetType: "export", targetLabel: what, detail: { rows: rows.length } });
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${what}-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(csv);
}));

// ---------- refunds (A.5.1) ----------
const keyId = () => (process.env.RAZORPAY_KEY_ID || "").trim();
const keySecret = () => (process.env.RAZORPAY_KEY_SECRET || "").trim();
async function razorpayRefund(paymentId, amountPaise, notes) {
  const r = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}/refund`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + Buffer.from(`${keyId()}:${keySecret()}`).toString("base64") },
    body: JSON.stringify({ amount: amountPaise, speed: "normal", notes }),
    signal: AbortSignal.timeout(20000),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(data?.error?.description || "The payment provider refused the refund."); e.status = 502; throw e; }
  return data;
}

router.post("/payments/:id/refund", need("subscriptions", "edit"), wrap(async (req, res) => {
  if (!okId(req.params.id)) return res.status(404).json({ success: false, message: "Payment not found" });
  const reason = String(req.body.reason || "").trim().slice(0, 300);
  if (!reason) return res.status(400).json({ success: false, message: "Please write the reason for the refund." });
  if (!(keyId() && keySecret())) return res.status(503).json({ success: false, message: "Razorpay is not configured on this server, so refunds are not available." });
  // claim the payment first, so a double click cannot refund twice
  const pay = await Payment.findOneAndUpdate({ _id: req.params.id, status: "paid", paymentId: { $exists: true, $ne: null } }, { $set: { status: "refunded", refundedAt: new Date(), refundedBy: req.user.id, refundReason: reason } });
  if (!pay) return res.status(400).json({ success: false, message: "Only a paid payment that has not been refunded can be refunded." });
  try {
    const rf = await razorpayRefund(pay.paymentId, pay.amount, { reason, by: String(req.user.id) });
    await Payment.updateOne({ _id: pay._id }, { $set: { refundId: rf.id } });
  } catch (e) {
    await Payment.updateOne({ _id: pay._id }, { $set: { status: "paid" }, $unset: { refundedAt: 1, refundedBy: 1, refundReason: 1 } });   // nothing was refunded: put it back
    throw e;
  }
  // take back the Pro days that payment gave (never into the past)
  const u = await User.findById(pay.userId).select("planExpiresAt");
  if (u?.planExpiresAt) {
    const back = new Date(u.planExpiresAt.getTime() - (pay.days || 0) * 864e5);
    await User.updateOne({ _id: u._id }, { $set: { planExpiresAt: back > new Date() ? back : new Date() } });
  }
  forgetUser(pay.userId);
  await audit(req, "payment.refund", { targetType: "payment", targetId: pay._id, targetLabel: pay.orderId, detail: { amountInr: (pay.amount || 0) / 100, reason } });
  res.json({ success: true });
}));

module.exports = router;
