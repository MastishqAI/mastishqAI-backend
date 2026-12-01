// Settings screens in the admin panel (A.19): the General, Security and Data & privacy settings that are saved with "Save changes".
const router = require("express").Router();
const { User, RefreshToken, Conversation, DataRequest, Notification, Payment } = require("../models");
const { wrap, need, superOnly } = require("../middleware");
const { allows } = require("../lib/permissions");
const { audit } = require("../lib/audit");
const flagsLib = require("../lib/flags");

const env = (k) => (process.env[k] || "").trim();

// The nine services in the Integrations tab. A service is "connected" only when its keys are set in the server environment.
function catalog() {
  const rz = env("RAZORPAY_KEY_ID");
  const has = (...k) => k.every((x) => env(x));
  const row = (key, name, category, blurb, about, ok, detail, learn) => ({ key, name, category, blurb, about, status: ok ? "connected" : "not_connected", detail, learn });
  return [
    row("razorpay", "Razorpay", "Payments", "Payments, UPI & refunds", "Payments, UPI, cards & refunds for plans and coupons", has("RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET"), rz ? `${/^rzp_live/.test(rz) ? "Live" : "Test"} mode · webhook ${env("RAZORPAY_WEBHOOK_SECRET") ? "secret set" : "secret missing"}` : "Keys are not set on the server", "https://razorpay.com/docs/"),
    row("sendgrid", "SendGrid", "Email", "Transactional & campaign email", "Transactional & campaign email with domain authentication", has("SENDGRID_API_KEY"), has("SENDGRID_API_KEY") ? "API key set" : "No email provider is connected yet", "https://docs.sendgrid.com/"),
    row("firebase", "Firebase", "Push notifications", "Push notifications", "Android, iOS and web push for streaks and reminders", has("FIREBASE_PROJECT_ID"), has("FIREBASE_PROJECT_ID") ? "Project set" : "Not connected", "https://firebase.google.com/docs/cloud-messaging"),
    row("whatsapp", "WhatsApp Business", "Messaging", "Exam reminders via Meta Cloud API", "Exam reminders and OTP fallback via Meta Cloud API", has("WHATSAPP_TOKEN"), has("WHATSAPP_TOKEN") ? "Access token set" : "Needs a Meta access token", "https://developers.facebook.com/docs/whatsapp"),
    row("msg91", "MSG91", "SMS & OTP", "OTP and DLT-approved SMS", "OTP and DLT-approved SMS templates for India", has("MSG91_AUTH_KEY"), has("MSG91_AUTH_KEY") ? "Auth key set" : "Not connected", "https://docs.msg91.com/"),
    row("ga4", "Google Analytics 4", "Analytics", "Web & app analytics", "Web & app analytics, funnels and conversion events", !!(flagsLib.flags.integrations.ga4Id || env("GA4_MEASUREMENT_ID")), flagsLib.flags.integrations.ga4Id || env("GA4_MEASUREMENT_ID") ? `Measurement ID ${flagsLib.flags.integrations.ga4Id || env("GA4_MEASUREMENT_ID")}` : "Track sign-ups, purchases and quiz completions", "https://support.google.com/analytics/"),
    row("zoom", "Zoom", "Live classes", "Live classes", "Schedule live doubt-clearing sessions from the admin console", has("ZOOM_ACCOUNT_ID"), has("ZOOM_ACCOUNT_ID") ? "Account set" : "Needs a Zoom Pro or Business account", "https://developers.zoom.us/docs/"),
    row("gdrive", "Google Drive", "Storage", "Storage", "Import question banks and PDFs straight from shared drives", has("GDRIVE_CLIENT_ID"), has("GDRIVE_CLIENT_ID") ? "Client set" : "Read-only access to folders you pick", "https://developers.google.com/drive"),
    row("slack", "Slack", "Alerts", "Alerts", "Send payment failures and moderation flags to a channel", has("SLACK_WEBHOOK_URL"), has("SLACK_WEBHOOK_URL") ? "Webhook set" : "Posts to one channel you choose", "https://api.slack.com/messaging/webhooks"),
  ];
}

const isSuper = (req) => req.user?.role === "admin" && !req.user.adminRoleId;

// Everything the General / Security / Data & privacy tabs show and edit
const view = (req) => {
  const f = flagsLib.snapshot();
  return {
    general: { platformName: f.platformName, supportEmail: f.supportEmail, defaultLanguage: f.defaultLanguage, timezone: "Asia/Kolkata", maintenance: f.maintenance, maintenanceMessage: f.maintenanceMessage, signupsPaused: f.signupsPaused },
    security: f.security,
    privacy: f.privacy,
    canEdit: allows(req.perms, "settings", "edit"),
    isSuper: isSuper(req),
    integrations: catalog(),
  };
};

const DAY = 864e5, LEGAL_DAYS = 30;
router.get("/settings/config", need("settings"), wrap(async (req, res) => {
  const [admins, open] = await Promise.all([User.countDocuments({ role: "admin" }), User.countDocuments({ deletionRequestedAt: { $ne: null } })]);
  res.json({ success: true, ...view(req), admins, requests: { open } });
}));

// "Save changes" in the header: only what was edited is sent. Security and privacy rules belong to the Super Admin.
router.patch("/settings/config", need("settings", "edit"), wrap(async (req, res) => {
  const b = req.body || {};
  if ((b.security || b.privacy) && !isSuper(req)) return res.status(403).json({ success: false, code: "super_only", message: "Only the Super Admin can change Security and Data & privacy settings." });
  const before = flagsLib.snapshot();
  const patch = { ...(b.general || {}) };
  delete patch.platformName;                                    // the platform name is fixed here; it is changed from Branding
  if (b.security) patch.security = b.security;
  if (b.privacy) patch.privacy = b.privacy;
  const { values, error } = flagsLib.clean(patch, before);
  if (error) return res.status(400).json({ success: false, message: error });
  await flagsLib.save(values, req.user.id);
  const diff = {};
  for (const k of ["supportEmail", "defaultLanguage", "maintenance", "maintenanceMessage", "signupsPaused", "security", "privacy"]) if (JSON.stringify(values[k]) !== JSON.stringify(before[k])) diff[k] = { from: before[k], to: values[k] };
  if (Object.keys(diff).length) await audit(req, "settings.update", { targetType: "settings", targetLabel: Object.keys(diff).includes("security") ? "Security settings" : Object.keys(diff).includes("privacy") ? "Data & privacy settings" : "General settings", detail: { changed: Object.keys(diff), diff } });
  res.json({ success: true, ...view(req) });
}));

// "Transfer ownership" step 1: the other active admins the owner can choose from
router.get("/settings/transfer/candidates", superOnly, wrap(async (req, res) => {
  const [admins, roles] = await Promise.all([User.find({ role: "admin", _id: { $ne: req.user.id }, status: { $ne: "suspended" } }).select("name email adminRoleId createdAt").sort("name").lean(), require("../models").AdminRole.find().select("name").lean()]);
  res.json({ success: true, admins: admins.map((a) => ({ id: a._id, name: a.name, email: a.email, role: a.adminRoleId ? roles.find((r) => String(r._id) === String(a.adminRoleId))?.name || "Custom role" : "Super Admin", since: a.createdAt })), needsPassword: !!(await User.findById(req.user.id).select("passwordHash").lean())?.passwordHash });
}));

// ---------- Data & privacy: the request register ----------
const REGION = { "ap-south-1": "India · Mumbai (ap-south-1)", "ap-south-2": "India · Hyderabad (ap-south-2)" };
router.get("/settings/privacy", need("settings"), wrap(async (req, res) => {
  const f = flagsLib.flags, now = Date.now();
  const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
  const [pending, exports, deletions, doneAdmin, recent] = await Promise.all([
    User.find({ deletionRequestedAt: { $ne: null } }).select("name deletionRequestedAt deletionReason").sort("deletionRequestedAt").limit(100).lean(),
    DataRequest.countDocuments({ kind: "export", completedAt: { $gte: monthStart } }),
    DataRequest.countDocuments({ kind: "deletion", completedAt: { $gte: monthStart } }),
    DataRequest.find({ source: "admin", completedAt: { $gte: monthStart } }).select("requestedAt completedAt").lean(),
    DataRequest.find().sort("-completedAt").limit(15).lean(),
  ]);
  const days = (d) => Math.floor((now - new Date(d).getTime()) / DAY);
  const dueThisWeek = pending.filter((u) => LEGAL_DAYS - days(u.deletionRequestedAt) <= 7).length;
  const avgDays = doneAdmin.length ? Math.round((doneAdmin.reduce((a, r) => a + (new Date(r.completedAt) - new Date(r.requestedAt)), 0) / doneAdmin.length / DAY) * 10) / 10 : null;
  const region = env("AWS_REGION") || env("S3_REGION");
  const requests = [
    ...pending.map((u) => ({ id: String(u._id), kind: "deletion", who: u.name, status: "pending", when: u.deletionRequestedAt, dueInDays: Math.max(0, LEGAL_DAYS - days(u.deletionRequestedAt)), note: u.deletionReason || "" })),
    ...recent.map((r) => ({ id: String(r._id), kind: r.kind, who: r.name || "Learner", status: r.status, when: r.completedAt, source: r.source })),
  ];
  res.json({ success: true, canEdit: allows(req.perms, "settings", "edit"), isSuper: isSuper(req),
    stats: { open: pending.length, dueThisWeek, exports, deletions, avgDays, legalDays: LEGAL_DAYS, graceDays: f.privacy.graceDays },
    requests,
    protection: { grievanceName: f.privacy.grievanceName, grievanceEmail: f.privacy.grievanceEmail, region: REGION[region] || (region ? region : "Not set"), inIndia: /^ap-south/.test(region), processors: ["OpenAI", "Razorpay", "Google", "Amazon Web Services"] },
  });
}));

// Razorpay "Manage": real numbers from our own payment records
router.get("/settings/integrations/razorpay", need("settings"), wrap(async (req, res) => {
  const key = env("RAZORPAY_KEY_ID"), now = new Date();
  const dayStart = new Date(now.getTime() + 5.5 * 3600e3); dayStart.setUTCHours(0, 0, 0, 0); const today = new Date(dayStart.getTime() - 5.5 * 3600e3);
  const week = new Date(now.getTime() - 7 * 864e5);
  const [paidToday, w, last] = await Promise.all([
    Payment.find({ status: { $in: ["paid", "refunded"] }, paidAt: { $gte: today } }).select("amount").lean(),
    Payment.aggregate([{ $match: { createdAt: { $gte: week }, status: { $in: ["paid", "refunded", "failed"] } } }, { $group: { _id: "$status", n: { $sum: 1 } } }]),
    Payment.findOne({ status: { $in: ["paid", "refunded"] } }).sort("-paidAt").select("paidAt").lean(),
  ]);
  const by = Object.fromEntries(w.map((x) => [x._id, x.n]));
  const ok = (by.paid || 0) + (by.refunded || 0), all = ok + (by.failed || 0);
  res.json({ success: true, connected: !!(key && env("RAZORPAY_KEY_SECRET")), keyId: key ? `${key.slice(0, key.indexOf("_", 5) > 0 ? key.indexOf("_", 5) : 8)}_••••••••${key.slice(-4)}` : "", mode: /^rzp_live/.test(key) ? "Live" : key ? "Test" : "–",
    webhookUrl: `${(process.env.PUBLIC_API_URL || "").replace(/\/$/, "") || `${req.protocol}://${req.get("host")}`}/api/payments/webhook`, webhookSecretSet: !!env("RAZORPAY_WEBHOOK_SECRET"),
    paymentsToday: paidToday.length, collectedTodayInr: Math.round(paidToday.reduce((a, p) => a + (p.amount || 0), 0) / 100), successRate: all ? Math.round((ok / all) * 1000) / 10 : null, lastPaymentAt: last?.paidAt || null });
}));

// Google Analytics 4: connect or disconnect from the panel (the learner app loads the tag when an ID is saved)
router.patch("/settings/integrations/ga4", need("settings", "edit"), wrap(async (req, res) => {
  const before = flagsLib.snapshot();
  const { values, error } = flagsLib.clean({ integrations: { ga4Id: req.body.measurementId || "" } }, before);
  if (error) return res.status(400).json({ success: false, message: error });
  await flagsLib.save(values, req.user.id);
  await audit(req, "settings.update", { targetType: "settings", targetLabel: "Google Analytics 4", detail: { before: before.integrations.ga4Id, after: values.integrations.ga4Id } });
  res.json({ success: true, integrations: catalog() });
}));

// The admin console reads this to sign admins out when they are idle
router.get("/session-rules", wrap(async (req, res) => res.json({ success: true, idleMinutes: flagsLib.flags.security.idleMinutes })));

// "Keep AI chat history for": saves the period (and can warn the learners whose chats will go tonight)
router.post("/settings/chat-retention", superOnly, wrap(async (req, res) => {
  const days = Number(req.body.days);
  if (![0, 30, 90, 180, 365].includes(days)) return res.status(400).json({ success: false, message: "Choose how long to keep AI chats." });
  const before = flagsLib.snapshot();
  const { values, error } = flagsLib.clean({ privacy: { chatDays: days } }, before);
  if (error) return res.status(400).json({ success: false, message: error });
  await flagsLib.save(values, req.user.id);
  let notified = 0;
  if (days && req.body.notify) {
    const ids = await Conversation.distinct("userId", { updatedAt: { $lt: new Date(Date.now() - days * 864e5) } });
    if (ids.length) { await Notification.insertMany(ids.map((userId) => ({ userId, type: "achievement", title: "Older AI chats will be removed tonight", body: `Chats older than ${days === 365 ? "1 year" : days + " days"} are deleted automatically. Download your data from Profile if you want to keep them.` }))); notified = ids.length; }
  }
  await audit(req, "settings.update", { targetType: "settings", targetLabel: "AI chat retention", detail: { before: before.privacy.chatDays, after: days, notified } });
  res.json({ success: true, chatDays: days, notified });
}));

// "These chats will be deleted tonight": how many AI chats are older than the chosen number of days
router.get("/settings/retention-preview", need("settings"), wrap(async (req, res) => {
  const days = Number(req.query.days);
  if (![0, 30, 90, 180, 365].includes(days)) return res.status(400).json({ success: false, message: "Choose how long to keep AI chats." });
  const chats = days ? await Conversation.countDocuments({ updatedAt: { $lt: new Date(Date.now() - days * 864e5) } }) : 0;
  res.json({ success: true, days, chats });
}));

module.exports = router;
module.exports.catalog = catalog;
