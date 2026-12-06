// Admin panel API. Everything here needs a signed-in admin; every change is written to the audit log.
const router = require("express").Router();
const mongoose = require("mongoose");
const { User, UserStats, XpEvent, Payment, UsageLog, AiQuota, Feedback, SupportTicket, Conversation, AuditLog, RefreshToken, StageAttempt, DataRequest, BankQuestion } = require("../models");
const { auth, requireRole, wrap, forgetUser, need } = require("../middleware");
const { allows } = require("../lib/permissions");
const { revokeAllFor } = require("../lib/session");
const { levelInfo, LEVELS, LEVEL_NAMES } = require("../lib/xp");
const crypto = require("crypto");
const { toXls } = require("../lib/csv");
const suspension = require("../lib/suspension");
const { dayKey } = require("../lib/usage");
const { flags } = require("../lib/flags");
const { PLAN } = require("../lib/billing");
const { BONUS, MAX_REWARDED, HOLD_HOURS, ipsOf } = require("../lib/referral");
const { audit } = require("../lib/audit");
const { inr, pctChange, paging, suspendProblem, escapeRegex, dayStartIST, usdToInr, dailyBudgetInr, maskEmail, maskPhone } = require("../lib/admin");

router.use(auth, requireRole("admin"));

const DAY = 864e5;
const WEEK = 7 * DAY;
const periodDays = (q) => ([7, 30, 90].includes(Number(q)) ? Number(q) : 30);
const activePro = () => ({ plan: "pro", planExpiresAt: { $gt: new Date() } });
const rupees = (paise) => Math.round(paise || 0) / 100;
const utcDay = (d = new Date()) => d.toISOString().slice(0, 10);
const okId = (id) => mongoose.isValidObjectId(id);
const shortName = (n = "") => { const w = String(n).trim().split(/\s+/).filter(Boolean); return w.length ? `${w[0]}${w.length > 1 ? ` ${w[w.length - 1][0]}.` : ""}` : "Learner"; };
const sum = (rows, key = "n") => (rows[0] ? rows[0][key] || 0 : 0);

// "Active" = used the app in the last 14 days; "new" = has not finished setting up
function statusOf(u, lastActive) {
  if (u.deletionRequestedAt) return "deletion";
  if (u.status === "suspended") return "suspended";
  if (!u.onboarded) return "new";
  if (!lastActive || Date.now() - new Date(lastActive).getTime() > 14 * DAY) return "inactive";
  return "active";
}
const deviceOf = (ua = "") => (/Android/i.test(ua) ? "Android" : /iPhone|iPad|iOS/i.test(ua) ? "iOS" : /Windows/i.test(ua) ? "Windows" : /Mac OS/i.test(ua) ? "Mac" : /Linux/i.test(ua) ? "Linux" : "");

// ---------- A.1 Dashboard ----------
async function overviewData(req) {
  const n = periodDays(req.query.days);
  const now = Date.now();
  const since = new Date(now - n * DAY), before = new Date(now - 2 * n * DAY);
  const todayStart = dayStartIST();
  const weeksFrom = new Date(now - 12 * WEEK);
  const students = { role: "student" };

  const [total, joined, joinedBefore, pro, activeToday, paidNow, paidBefore, openReports, openTickets, flaggedToday,
    convosToday, aiToday, rated, weeklySignups, weeklyActive, byExam, audits, newest, avgMsRow, genRow, qToday, autopayN, expiredN] = await Promise.all([
    User.countDocuments(students),
    User.countDocuments({ ...students, createdAt: { $gte: since } }),
    User.countDocuments({ ...students, createdAt: { $gte: before, $lt: since } }),
    User.countDocuments({ ...students, ...activePro() }),
    UserStats.countDocuments({ lastActiveDate: utcDay() }),
    Payment.aggregate([{ $match: { status: "paid", paidAt: { $gte: since } } }, { $group: { _id: null, n: { $sum: "$amount" }, c: { $sum: 1 } } }]),
    Payment.aggregate([{ $match: { status: "paid", paidAt: { $gte: before, $lt: since } } }, { $group: { _id: null, n: { $sum: "$amount" } } }]),
    Feedback.countDocuments({ kind: { $in: ["report_answer", "report_question"] }, status: "new" }),
    SupportTicket.countDocuments({ status: "open" }),
    Feedback.countDocuments({ kind: { $in: ["report_answer", "not_helpful"] }, createdAt: { $gte: todayStart } }),
    Conversation.countDocuments({ updatedAt: { $gte: todayStart } }),
    UsageLog.aggregate([{ $match: { createdAt: { $gte: todayStart } } }, { $group: { _id: null, calls: { $sum: 1 }, usd: { $sum: "$costUsd" } } }]),
    Feedback.aggregate([{ $match: { kind: { $in: ["helpful", "not_helpful"] }, createdAt: { $gte: since } } }, { $group: { _id: "$kind", n: { $sum: 1 } } }]),
    User.aggregate([{ $match: { ...students, createdAt: { $gte: weeksFrom } } }, { $group: { _id: { $floor: { $divide: [{ $subtract: ["$createdAt", weeksFrom] }, WEEK] } }, n: { $sum: 1 } } }]),
    XpEvent.aggregate([{ $match: { createdAt: { $gte: weeksFrom } } },
      { $group: { _id: { w: { $floor: { $divide: [{ $subtract: ["$createdAt", weeksFrom] }, WEEK] } }, u: "$userId" } } },
      { $group: { _id: "$_id.w", n: { $sum: 1 } } }]),
    User.aggregate([{ $match: { ...students, goalName: { $nin: [null, ""] } } }, { $group: { _id: "$goalName", n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 6 }]),
    AuditLog.find().sort("-createdAt").limit(5).lean(),
    User.find(students).sort("-createdAt").limit(5).select("name email goalName onboarded status createdAt plan planExpiresAt picture").lean(),
    UsageLog.aggregate([{ $match: { createdAt: { $gte: todayStart }, ms: { $gt: 0 } } }, { $group: { _id: null, avg: { $avg: "$ms" } } }]),
    AiQuota.aggregate([{ $match: { day: dayKey() } }, { $group: { _id: null, n: { $sum: "$questions" } } }]),
    UserStats.aggregate([{ $match: { dayAnsweredDate: new Date(now + 5.5 * 3600e3).toISOString().slice(0, 10) } }, { $group: { _id: null, n: { $sum: "$dayAnswered" } } }]),
    User.countDocuments({ ...students, autopay: true, ...activePro() }),
    User.countDocuments({ ...students, plan: "pro", planExpiresAt: { $gte: new Date(now - 30 * DAY), $lt: new Date() } }),
  ]);

  const week = (rows) => Array.from({ length: 12 }, (_, i) => rows.find((r) => (r._id?.w ?? r._id) === i)?.n || 0);
  const stats = newest.length ? await UserStats.find({ userId: { $in: newest.map((u) => u._id) } }).select("userId diagnosticDone accuracy").lean() : [];
  const good = rated.find((r) => r._id === "helpful")?.n || 0, bad = rated.find((r) => r._id === "not_helpful")?.n || 0;
  const budget = dailyBudgetInr();
  const spendToday = inr(aiToday[0]?.usd || 0);
  const piiOk = allows(req.perms, "learner_pii", "view");
  const revenue = rupees(sum(paidNow)), revenueBefore = rupees(sum(paidBefore));

  return {
    success: true, days: n,
    kpis: {
      mrr: autopayN * rupees(PLAN.amountPaise),
      questionsToday: qToday[0]?.n || 0,
      churn: { n: expiredN, pct: pro + expiredN ? Math.round((expiredN / (pro + expiredN)) * 1000) / 10 : 0 },
      learners: { total, joined, change: pctChange(joined, joinedBefore) },
      activeToday: { n: activeToday, pctOfAll: total ? Math.round((activeToday / total) * 1000) / 10 : 0 },
      pro: { n: pro, pctOfAll: total ? Math.round((pro / total) * 1000) / 10 : 0 },
      revenue: { amount: revenue, change: pctChange(revenue, revenueBefore), payments: paidNow[0]?.c || 0 },
      aiCallsToday: aiToday[0]?.calls || 0,
      openReports: { n: openReports, tickets: openTickets },
    },
    growth: { signups: week(weeklySignups), active: week(weeklyActive), from: weeksFrom, weekMs: WEEK, totalSignups: week(weeklySignups).reduce((a, b) => a + b, 0) },
    planMix: { free: Math.max(0, total - pro), pro, priceInr: rupees(PLAN.amountPaise), days: PLAN.days },
    exams: byExam.map((e) => ({ name: e._id, n: e.n })),
    ai: { conversationsToday: convosToday, avgResponseSec: avgMsRow[0]?.avg ? Math.round(avgMsRow[0].avg / 100) / 10 : null, questionsToday: genRow[0]?.n || 0, helpfulPct: good + bad ? Math.round((good / (good + bad)) * 1000) / 10 : null, rated: good + bad, flaggedToday, spendTodayInr: spendToday, budgetInr: budget },
    activity: audits.map((a) => ({ id: a._id, actor: a.actorName || "Admin", action: a.action, target: a.targetLabel || "", detail: a.detail || null, at: a.createdAt })),
    newest: newest.map((u) => {
      const s = stats.find((x) => String(x.userId) === String(u._id));
      return { id: u._id, name: u.name, email: piiOk ? u.email : maskEmail(u.email), picture: u.picture || null, exam: u.goalName || "", pro: !!(u.plan === "pro" && u.planExpiresAt && new Date(u.planExpiresAt) > new Date()),
        diagnostic: s?.diagnosticDone ? `Done · ${Math.round(s.accuracy || 0)}%` : "Not started", joined: u.createdAt, status: statusOf(u, null) === "new" ? "new" : u.status === "suspended" ? "suspended" : "active" };
    }),
  };
}
router.get("/overview", need("dashboard"), wrap(async (req, res) => res.json(await overviewData(req))));

// the dashboard numbers as an Excel file (Export report)
router.get("/overview-export", need("dashboard"), wrap(async (req, res) => {
  const d = await overviewData(req), k = d.kpis;
  const rows = [
    ["Total learners", k.learners.total], [`New learners, last ${d.days} days`, k.learners.joined], ["Daily active learners", k.activeToday.n], ["Pro subscribers", k.pro.n],
    [`Revenue, last ${d.days} days (INR)`, k.revenue.amount], ["Monthly recurring revenue (INR)", k.mrr], ["Questions attempted today", k.questionsToday], ["AI calls today", k.aiCallsToday],
    ["Learners who stopped paying, last 30 days", k.churn.n], ["Open reports", k.openReports.n], ["Open support tickets", k.openReports.tickets],
    ...d.exams.map((e) => [`Learners targeting ${e.name}`, e.n]),
  ].map(([metric, value]) => ({ metric, value }));
  await audit(req, "dashboard.export", { targetType: "dashboard", targetLabel: `Last ${d.days} days` });
  res.setHeader("Content-Type", "application/vnd.ms-excel; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="dashboard-report-${new Date().toISOString().slice(0, 10)}.xls"`);
  res.send(toXls(rows, [["Metric", "metric"], ["Value", "value"]], "Dashboard"));
}));

// the search box in the top bar: learners, admins and questions in one go (each group only if the role may see it)
router.get("/search", wrap(async (req, res) => {
  const q = String(req.query.q || "").trim().slice(0, 60);
  const out = { success: true, learners: [], admins: [], questions: [] };
  if (q.length < 2) return res.json(out);
  const rx = new RegExp(escapeRegex(q), "i");
  const piiOk = allows(req.perms, "learner_pii", "view");
  if (allows(req.perms, "learners", "view")) {
    const where = { role: "student", $or: piiOk ? [{ name: rx }, { email: rx }] : [{ name: rx }] };
    out.learners = (await User.find(where).sort("-createdAt").limit(5).select("name email picture").lean()).map((u) => ({ id: u._id, name: u.name, sub: piiOk ? u.email : maskEmail(u.email), picture: u.picture || null }));
  }
  if (req.perms === null) {
    out.admins = (await User.find({ role: "admin", $or: [{ name: rx }, { email: rx }] }).limit(5).select("name email picture").lean()).map((u) => ({ id: u._id, name: u.name, sub: u.email, picture: u.picture || null }));
  }
  if (allows(req.perms, "questions", "view")) {
    out.questions = (await BankQuestion.find({ text: rx }).sort("-updatedAt").limit(5).select("text subject").lean()).map((x) => ({ id: x._id, name: String(x.text).slice(0, 90), sub: x.subject || "" }));
  }
  res.json(out);
}));

// ---------- A.3 Learners list ----------
// the same filters drive the list, the export and the counts
async function learnerWhere(req, piiOk) {
  const base = { role: "student" };
  const where = { ...base };
  if (req.query.tab === "suspended") where.status = "suspended";
  else if (req.query.tab === "deletion") where.deletionRequestedAt = { $ne: null };
  else if (req.query.tab === "active") { where.status = { $ne: "suspended" }; where.deletionRequestedAt = null; }
  const lv = Number(req.query.level);
  if (lv >= 1 && lv <= LEVELS.length) {      // level = a points range
    const from = LEVELS[lv - 1].from, to = LEVELS[lv]?.from;
    const ids = await UserStats.find({ totalXp: { $gte: from, ...(to != null && { $lt: to }) } }).distinct("userId");
    where._id = { $in: ids };
  }
  const q = String(req.query.q || "").trim().slice(0, 60);
  if (q) {
    const rx = new RegExp(escapeRegex(q), "i");
    where.$or = piiOk ? [{ name: rx }, { email: rx }, { phone: rx }] : [{ name: rx }];   // no searching by contact details they cannot see
    if (/^[a-f0-9]{24}$/i.test(q)) where.$or.push({ _id: q });
  }
  if (req.query.plan === "pro") Object.assign(where, activePro());
  else if (req.query.plan === "free") where.$nor = [activePro()];
  if (req.query.exam) where.goalName = String(req.query.exam).slice(0, 80);
  const joined = Number(req.query.joined);
  if ([7, 30, 90].includes(joined)) where.createdAt = { $gte: new Date(Date.now() - joined * DAY) };

  return { where, base };
}

const rowOf = (u, s, piiOk, me) => {
  const last = s?.lastActiveDate ? new Date(`${s.lastActiveDate}T12:00:00Z`) : null;
  const pts = s?.totalXp || 0, lvl = levelInfo(pts).level;
  return {
    id: u._id, name: u.name, email: piiOk ? u.email : maskEmail(u.email), phone: piiOk ? u.phone || "" : maskPhone(u.phone), picture: u.picture || null, exam: u.goalName || "",
    pro: !!(u.plan === "pro" && u.planExpiresAt && new Date(u.planExpiresAt) > new Date()),
    level: lvl, levelName: LEVEL_NAMES[lvl] || "", points: pts, streak: s?.currentStreak || 0,
    accuracy: s?.accuracy ? Math.round(s.accuracy) : null, lastActive: last, status: statusOf(u, last), joined: u.createdAt,
    ...(u.deletionRequestedAt ? { deletion: { at: u.deletionRequestedAt, byMe: String(u.deletionRequestedBy || "") === String(me || "") } } : {}),
  };
};
const LIST_FIELDS = "name email phone picture goalName plan planExpiresAt status onboarded createdAt deletionRequestedAt deletionRequestedBy";

router.get("/learners", need("learners"), wrap(async (req, res) => {
  const piiOk = allows(req.perms, "learner_pii", "view");
  const { limit, page, skip } = paging(req.query, { max: 50, def: 10 });
  const { where, base } = await learnerWhere(req, piiOk);
  const [rows, total, all, suspended, deletion, exams] = await Promise.all([
    User.find(where).sort("-createdAt").skip(skip).limit(limit).select(LIST_FIELDS).lean(),
    User.countDocuments(where),
    User.countDocuments(base),
    User.countDocuments({ ...base, status: "suspended" }),
    User.countDocuments({ ...base, deletionRequestedAt: { $ne: null } }),
    User.distinct("goalName", { ...base, goalName: { $nin: [null, ""] } }),
  ]);
  const stats = rows.length ? await UserStats.find({ userId: { $in: rows.map((r) => r._id) } }).select("userId totalXp currentStreak accuracy lastActiveDate").lean() : [];
  res.json({
    success: true, total, page, pages: Math.max(1, Math.ceil(total / limit)), limit,
    counts: { all, active: all - suspended - deletion, suspended, deletion }, exams: exams.sort(),
    levels: LEVELS.map((l) => ({ level: l.n, name: LEVEL_NAMES[l.n] })),
    learners: rows.map((u) => rowOf(u, stats.find((x) => String(x.userId) === String(u._id)), piiOk, req.user.id)),
  });
}));

// CSV of whatever the filters currently show (contact details stay masked unless the role may see them)
router.get("/learners-export", need("learners", "export"), wrap(async (req, res) => {
  const piiOk = allows(req.perms, "learner_pii", "view");
  const { where } = await learnerWhere(req, piiOk);
  // only the learners ticked in the list, when ids are given
  const ids = String(req.query.ids || "").split(",").filter((x) => /^[a-fd]{24}$/i.test(x)).slice(0, 500);
  const rows = await User.find(ids.length ? { $and: [where, { _id: { $in: ids } }] } : where).sort("-createdAt").limit(20000).select(LIST_FIELDS).lean();
  const stats = await UserStats.find({ userId: { $in: rows.map((r) => r._id) } }).select("userId totalXp currentStreak accuracy lastActiveDate").lean();
  const byId = new Map(stats.map((s) => [String(s.userId), s]));
  const data = rows.map((u) => rowOf(u, byId.get(String(u._id)), piiOk));
  await audit(req, "learners.export", { targetType: "learners", targetLabel: `${data.length} learners`, detail: { filters: req.query } });
  res.setHeader("Content-Type", "application/vnd.ms-excel; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="learners-${new Date().toISOString().slice(0, 10)}.xls"`);
  res.send(toXls(data, [["Name", "name"], ["Email", "email"], ["Phone", "phone"], ["Target exam", "exam"], ["Plan", (r) => (r.pro ? "Pro" : "Free")], ["Level", (r) => `L${r.level} ${r.levelName}`], ["Points", "points"],
    ["Streak", "streak"], ["Accuracy %", (r) => r.accuracy ?? ""], ["Status", "status"], ["Joined", "joined"]], "Learners"));
}));

// suspend several learners at once (same guards and audit entry as one at a time)
router.post("/learners-bulk/suspend", need("learners", "edit"), wrap(async (req, res) => {
  const ids = [...new Set((Array.isArray(req.body.ids) ? req.body.ids : []).map(String))].filter(okId).slice(0, 100);
  const p = suspension.plan(req.body);
  if (!ids.length) return res.status(400).json({ success: false, message: "Pick at least one learner." });
  if (p.error) return res.status(400).json({ success: false, message: p.error });
  const adminCount = await User.countDocuments({ role: "admin", status: { $ne: "suspended" } });
  let done = 0; const skipped = [];
  for (const id of ids) {
    const target = await User.findById(id);
    const problem = suspendProblem({ actorId: req.user.id, target, adminCount });
    if (problem || target.status === "suspended") { skipped.push(target?.email || id); continue; }
    suspension.apply(target, p);
    await target.save(); await revokeAllFor(target._id); forgetUser(target._id);
    await audit(req, "learner.suspend", { targetType: "user", targetId: target._id, targetLabel: target.email, detail: { reason: p.reason, category: p.category, duration: p.duration, until: p.until, bulk: true } });
    done++;
  }
  res.json({ success: true, suspended: done, skipped });
}));

// ---------- A.4 Learner detail ----------
router.get("/learners/:id", need("learners"), wrap(async (req, res) => {
  const piiOk = allows(req.perms, "learner_pii", "view");
  if (!okId(req.params.id)) return res.status(404).json({ success: false, message: "Learner not found" });
  const u = await User.findById(req.params.id).lean();
  if (!u) return res.status(404).json({ success: false, message: "Learner not found" });
  const stats = await UserStats.findOne({ userId: u._id }).lean();
  const [rank, referrer, friends, payments, lifetime, events, login, mastery] = await Promise.all([
    UserStats.countDocuments({ totalXp: { $gt: stats?.totalXp || 0 } }),
    u.referredBy ? User.findById(u.referredBy).select("name").lean() : null,
    User.find({ referredBy: u._id }).sort("-createdAt").limit(50).select("name referralRewarded createdAt").lean(),
    Payment.find({ userId: u._id }).sort("-createdAt").limit(20).lean(),
    Payment.aggregate([{ $match: { userId: u._id, status: "paid" } }, { $group: { _id: null, n: { $sum: "$amount" }, c: { $sum: 1 } } }]),
    XpEvent.find({ userId: u._id }).sort("-createdAt").limit(8).lean(),
    RefreshToken.findOne({ userId: u._id }).sort("-createdAt").select("createdAt userAgent").lean(),
    StageAttempt.aggregate([{ $match: { userId: u._id, status: { $ne: "in_progress" } } }, { $unwind: "$questions" },
      { $match: { "questions.selectedIndex": { $ne: null } } },
      { $group: { _id: "$subject", answered: { $sum: 1 }, correct: { $sum: { $cond: ["$questions.correct", 1, 0] } } } },
      { $sort: { answered: -1 } }, { $limit: 6 }]),
  ]);
  const totalUsers = await UserStats.countDocuments();
  const pts = stats?.totalXp || 0;
  const last = stats?.lastActiveDate ? new Date(`${stats.lastActiveDate}T12:00:00Z`) : null;
  const pro = !!(u.plan === "pro" && u.planExpiresAt && new Date(u.planExpiresAt) > new Date());
  const lastPaid = payments.find((p) => p.status === "paid");
  const firstPaid = await Payment.findOne({ userId: u._id, status: "paid" }).sort("paidAt").select("paidAt").lean();
  res.json({
    success: true,
    learner: {
      id: u._id, name: u.name, email: piiOk ? u.email : maskEmail(u.email), phone: piiOk ? u.phone || "" : maskPhone(u.phone), picture: u.picture || null, role: u.role,
      city: [u.district, u.state].filter(Boolean).join(", "), exam: u.goalName || "", status: statusOf(u, last),
      suspendedAt: u.suspendedAt || null, suspendReason: u.suspendReason || "", suspendedUntil: u.suspendedUntil || null, pro, planExpiresAt: pro ? u.planExpiresAt : null,
      level: levelInfo(pts).level, levelName: LEVEL_NAMES[levelInfo(pts).level] || "", joined: u.createdAt, dailyGoal: u.dailyGoal,
      controls: { ai: !u.aiBlocked, leaderboard: !u.hideFromBoard, referrals: !u.noReferralRewards },
      deletion: u.deletionRequestedAt ? { at: u.deletionRequestedAt, by: String(u.deletionRequestedBy || ""), byMe: String(u.deletionRequestedBy || "") === String(req.user.id), reason: u.deletionReason || "" } : null,
      canReset: !!u.passwordHash, className: u.className || "", school: u.school || "",
      referredBy: referrer ? shortName(referrer.name) : "", signIn: u.googleId ? "Google" : "Email",
      lastLogin: login ? { at: login.createdAt, device: deviceOf(login.userAgent) } : null,
    },
    stats: { points: pts, rank: rank + 1, ofLearners: totalUsers, streak: stats?.currentStreak || 0, bestStreak: stats?.longestStreak || 0,
      level: levelInfo(pts).level, answered: stats?.answered || 0, accuracy: stats?.accuracy ? Math.round(stats.accuracy) : null, badges: (stats?.badges || []).length },
    mastery: mastery.map((m) => ({ subject: m._id || "General", answered: m.answered, pct: Math.round((m.correct / m.answered) * 100) })),
    activity: events.map((e) => ({ type: e.type, xp: e.xp, at: e.createdAt })),
    subscription: { active: pro, autopay: !!u.autopay, status: u.subscriptionStatus || null, expires: pro ? u.planExpiresAt : null, amount: lastPaid ? rupees(lastPaid.amount) : null, lastPaidAt: lastPaid?.paidAt || null, startedAt: firstPaid?.paidAt || null, lastPaymentId: lastPaid ? String(lastPaid._id) : null,
      lifetime: rupees(lifetime[0]?.n || 0), passes: lifetime[0]?.c || 0, bonusChats: u.bonusChats || 0 },
    billing: payments.map((p) => ({ id: p._id, orderId: p.orderId, amount: rupees(p.amount), status: p.status, at: p.paidAt || p.createdAt })),
    referrals: friends.map((f) => ({ id: f._id, name: shortName(f.name), rewarded: !!f.referralRewarded, joined: f.createdAt })),
  });
}));

const suspendTarget = async (req, res) => {
  if (!okId(req.params.id)) { res.status(404).json({ success: false, message: "Learner not found" }); return null; }
  return User.findById(req.params.id);
};

router.post("/learners/:id/suspend", need("learners", "edit"), wrap(async (req, res) => {
  const p = suspension.plan(req.body);
  if (p.error) return res.status(400).json({ success: false, message: p.error });
  const target = await suspendTarget(req, res); if (res.headersSent) return;
  const adminCount = await User.countDocuments({ role: "admin", status: { $ne: "suspended" } });
  const problem = suspendProblem({ actorId: req.user.id, target, adminCount });
  if (problem) return res.status(target ? 400 : 404).json({ success: false, message: problem });
  suspension.apply(target, p);
  await target.save();
  await revokeAllFor(target._id);          // sign them out everywhere
  forgetUser(target._id);                  // and stop their current access token straight away
  await audit(req, "learner.suspend", { targetType: "user", targetId: target._id, targetLabel: target.email, detail: { reason: p.reason, category: p.category, duration: p.duration, until: p.until } });
  res.json({ success: true, until: p.until });
}));

router.post("/learners/:id/reinstate", need("learners", "edit"), wrap(async (req, res) => {
  const target = await suspendTarget(req, res); if (res.headersSent) return;
  if (!target || target.status !== "suspended") return res.status(400).json({ success: false, message: "This learner is not suspended." });
  suspension.clear(target);
  await target.save();
  forgetUser(target._id);
  await audit(req, "learner.reinstate", { targetType: "user", targetId: target._id, targetLabel: target.email });
  res.json({ success: true });
}));

// ---------- learner admin controls, plan change, reset link, deletion ----------
const learnerOnly = async (req, res) => {
  const t = await suspendTarget(req, res); if (res.headersSent) return null;
  if (!t || t.role !== "student") { res.status(404).json({ success: false, message: "Learner not found" }); return null; }
  return t;
};

router.patch("/learners/:id/controls", need("learners", "edit"), wrap(async (req, res) => {
  const t = await learnerOnly(req, res); if (!t) return;
  const b = req.body || {}, before = { ai: !t.aiBlocked, leaderboard: !t.hideFromBoard, referrals: !t.noReferralRewards };
  if (typeof b.ai === "boolean") t.aiBlocked = !b.ai;
  if (typeof b.leaderboard === "boolean") t.hideFromBoard = !b.leaderboard;
  if (typeof b.referrals === "boolean") t.noReferralRewards = !b.referrals;
  await t.save();
  const after = { ai: !t.aiBlocked, leaderboard: !t.hideFromBoard, referrals: !t.noReferralRewards };
  await audit(req, "learner.controls", { targetType: "user", targetId: t._id, targetLabel: t.email, detail: { before, after } });
  res.json({ success: true, controls: after });
}));

// give or take away Pro without a payment (for example a goodwill month). Learners who pay by auto-pay must cancel that first.
router.post("/learners/:id/plan", need("learners", "edit"), wrap(async (req, res) => {
  const t = await learnerOnly(req, res); if (!t) return;
  const action = req.body.action, reason = String(req.body.reason || "").trim().slice(0, 300);
  if (!reason) return res.status(400).json({ success: false, message: "Please write the reason for the change." });
  if (action === "grant") {
    const days = Math.round(Number(req.body.days));
    if (!(days >= 1 && days <= 365)) return res.status(400).json({ success: false, message: "Days must be between 1 and 365." });
    const from = t.plan === "pro" && t.planExpiresAt && t.planExpiresAt > new Date() ? t.planExpiresAt : new Date();
    t.plan = "pro"; t.planExpiresAt = new Date(from.getTime() + days * DAY);
  } else if (action === "revoke") {
    if (t.autopay && t.subscriptionStatus === "active") return res.status(400).json({ success: false, message: "This learner pays by auto-pay. Cancel the subscription first, or they would be charged again." });
    t.plan = "free"; t.planExpiresAt = new Date();
  } else return res.status(400).json({ success: false, message: "Choose grant or revoke." });
  await t.save();
  await audit(req, action === "grant" ? "learner.plan.grant" : "learner.plan.revoke", { targetType: "user", targetId: t._id, targetLabel: t.email, detail: { reason, days: req.body.days || null, until: t.planExpiresAt } });
  res.json({ success: true, planExpiresAt: t.planExpiresAt });
}));

// a one-time link (30 minutes) the Super Admin passes to the learner; only for learners who sign in with a password
router.post("/learners/:id/reset-link", need("learners", "edit"), wrap(async (req, res) => {
  const t = await learnerOnly(req, res); if (!t) return;
  if (!t.passwordHash) return res.status(400).json({ success: false, message: "This learner signs in with Google, so there is no password to reset." });
  const token = crypto.randomBytes(24).toString("hex");
  t.resetToken = crypto.createHash("sha256").update(token).digest("hex");
  t.resetTokenExpires = new Date(Date.now() + 30 * 60 * 1000);
  await t.save();
  await audit(req, "learner.reset_link", { targetType: "user", targetId: t._id, targetLabel: t.email });
  res.json({ success: true, link: `${process.env.CLIENT_URL?.split(",")[0] || "http://localhost:5173"}/reset-password?token=${token}`, minutes: 30 });
}));

// deleting an account takes two admins: one asks, another approves
router.post("/learners/:id/delete-request", need("learners", "delete"), wrap(async (req, res) => {
  const t = await learnerOnly(req, res); if (!t) return;
  const reason = String(req.body.reason || "").trim().slice(0, 300);
  if (!reason) return res.status(400).json({ success: false, message: "Please write the reason for deleting this account." });
  if (t.deletionRequestedAt) return res.status(400).json({ success: false, message: "A deletion request is already waiting for approval." });
  t.deletionRequestedAt = new Date(); t.deletionRequestedBy = req.user.id; t.deletionReason = reason;
  await t.save();
  await audit(req, "learner.delete_request", { targetType: "user", targetId: t._id, targetLabel: t.email, detail: { reason } });
  res.json({ success: true });
}));

router.post("/learners/:id/delete-cancel", need("learners", "delete"), wrap(async (req, res) => {
  const t = await learnerOnly(req, res); if (!t) return;
  if (!t.deletionRequestedAt) return res.status(400).json({ success: false, message: "There is no deletion request for this learner." });
  t.deletionRequestedAt = undefined; t.deletionRequestedBy = undefined; t.deletionReason = undefined;
  await t.save();
  await audit(req, "learner.delete_cancel", { targetType: "user", targetId: t._id, targetLabel: t.email });
  res.json({ success: true });
}));

router.post("/learners/:id/delete-approve", need("learners", "approve"), wrap(async (req, res) => {
  const t = await learnerOnly(req, res); if (!t) return;
  if (!t.deletionRequestedAt) return res.status(400).json({ success: false, message: "There is no deletion request for this learner." });
  if (String(t.deletionRequestedBy) === String(req.user.id)) return res.status(403).json({ success: false, message: "A second admin must approve this. You made the request." });
  const label = t.email, id = t._id;
  await revokeAllFor(id);
  // progress, mistakes, chats, files and notifications go; payment records stay (GST law), as the privacy settings state
  const KEEP = new Set(["Payment", "UsageLog", "AuditLog", "SupportTicket"]);
  const wiped = {};
  for (const m of Object.values(mongoose.models)) {
    if (m.modelName === "User" || KEEP.has(m.modelName) || !m.schema.path("userId")) continue;
    const r = await m.deleteMany({ userId: id }); if (r.deletedCount) wiped[m.modelName] = r.deletedCount;
  }
  await User.deleteOne({ _id: id }); forgetUser(id);
  await DataRequest.create({ kind: "deletion", source: "admin", name: t.name, requestedAt: t.deletionRequestedAt }).catch(() => {});
  await audit(req, "learner.delete", { targetType: "user", targetId: id, targetLabel: label, detail: { requestedBy: String(t.deletionRequestedBy), wiped } });
  res.json({ success: true });
}));

// ---------- A.5 Subscriptions & revenue ----------
// every payment as CSV (learner contact details follow the same masking as the rest of the panel)
router.get("/payments-export", need("subscriptions", "export"), wrap(async (req, res) => {
  const piiOk = allows(req.perms, "learner_pii", "view");
  const where = ["paid", "failed", "refunded", "created"].includes(req.query.status) ? { status: req.query.status } : {};
  const rows = await Payment.find(where).sort("-createdAt").limit(20000).populate("userId", "name email").lean();
  await audit(req, "payments.export", { targetType: "payments", targetLabel: `${rows.length} payments` });
  res.setHeader("Content-Type", "application/vnd.ms-excel; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="payments-${new Date().toISOString().slice(0, 10)}.xls"`);
  res.send(toXls(rows, [["Date", (r) => r.paidAt || r.createdAt], ["Learner", (r) => r.userId?.name || ""], ["Email", (r) => (piiOk ? r.userId?.email : maskEmail(r.userId?.email)) || ""], ["Amount (INR)", (r) => rupees(r.amount)],
    ["Method", (r) => r.method || ""], ["Status", "status"], ["Order", "orderId"], ["Payment", "paymentId"], ["Refunded on", "refundedAt"], ["Refund reason", "refundReason"]], "Payments"));
}));

router.get("/subscriptions", need("subscriptions"), wrap(async (req, res) => {
  const now = Date.now();
  const since = new Date(now - 30 * DAY), before = new Date(now - 60 * DAY);
  const yearFrom = new Date(new Date().getFullYear(), new Date().getMonth() - 11, 1);
  const [paidNow, paidBefore, activePros, expired, total, byMonth, recent, passes, onAutopay] = await Promise.all([
    Payment.aggregate([{ $match: { status: "paid", paidAt: { $gte: since } } }, { $group: { _id: null, n: { $sum: "$amount" }, c: { $sum: 1 } } }]),
    Payment.aggregate([{ $match: { status: "paid", paidAt: { $gte: before, $lt: since } } }, { $group: { _id: null, n: { $sum: "$amount" } } }]),
    User.countDocuments({ role: "student", ...activePro() }),
    User.countDocuments({ role: "student", plan: "pro", planExpiresAt: { $gte: since, $lt: new Date() } }),
    User.countDocuments({ role: "student" }),
    Payment.aggregate([{ $match: { status: "paid", paidAt: { $gte: yearFrom } } },
      { $group: { _id: { y: { $year: "$paidAt" }, m: { $month: "$paidAt" } }, n: { $sum: "$amount" }, c: { $sum: 1 } } }]),
    Payment.find().sort("-createdAt").limit(20).populate("userId", "name email picture").lean(),
    Payment.countDocuments({ status: "paid" }),
    User.countDocuments({ role: "student", autopay: true, ...activePro() }),
  ]);
  const months = Array.from({ length: 12 }, (_, i) => {
    const d = new Date(yearFrom.getFullYear(), yearFrom.getMonth() + i, 1);
    const hit = byMonth.find((r) => r._id.y === d.getFullYear() && r._id.m === d.getMonth() + 1);
    return { label: d.toLocaleString("en-US", { month: "short" }), year: d.getFullYear(), amount: rupees(hit?.n || 0), payments: hit?.c || 0 };
  });
  const rev = rupees(sum(paidNow)), revBefore = rupees(sum(paidBefore));
  res.json({
    success: true,
    kpis: {
      revenue30: { amount: rev, change: pctChange(rev, revBefore), payments: paidNow[0]?.c || 0 },
      runRate: rev * 12,
      activePro: activePros,
      autopay: onAutopay, mrr: onAutopay * rupees(PLAN.amountPaise),          // learners who are charged every month, and what that brings in monthly
      expired30: { n: expired, pct: activePros + expired ? Math.round((expired / (activePros + expired)) * 1000) / 10 : 0 },
    },
    months,
    plans: [
      { key: "free", name: "Free", priceInr: 0, learners: Math.max(0, total - activePros), editable: false },
      { key: "pro", name: "Pro · monthly auto-pay", priceInr: rupees(PLAN.amountPaise), listPriceInr: rupees(PLAN.listPricePaise), learners: activePros, editable: false },
    ],
    totalPasses: passes,
    transactions: recent.map((p) => ({
      id: p._id, learner: p.userId ? { id: p.userId._id, name: p.userId.name, picture: p.userId.picture || null } : { name: "Deleted learner" },
      amount: rupees(p.amount), status: p.status === "paid" ? "paid" : p.status === "failed" ? "failed" : p.status === "refunded" ? "refunded" : "pending", at: p.paidAt || p.createdAt,
      refundable: p.status === "paid" && !!p.paymentId, method: p.method || "",
    })),
  });
}));

// ---------- A.6 Referrals ----------
router.get("/referrals", need("referrals"), wrap(async (req, res) => {
  const n = periodDays(req.query.days);
  const since = new Date(Date.now() - n * DAY);
  const referred = { referredBy: { $ne: null } };
  const [codes, signups, finished, pro, givers, top, given] = await Promise.all([
    User.countDocuments({ referralCode: { $nin: [null, ""] } }),
    User.countDocuments({ ...referred, createdAt: { $gte: since } }),
    User.countDocuments({ ...referred, referralRewarded: true, createdAt: { $gte: since } }),
    User.countDocuments({ ...referred, ...activePro(), createdAt: { $gte: since } }),
    User.aggregate([{ $group: { _id: null, n: { $sum: "$referralRewardsGiven" } } }]),
    User.aggregate([{ $match: referred }, { $group: { _id: "$referredBy", signups: { $sum: 1 }, finished: { $sum: { $cond: ["$referralRewarded", 1, 0] } },
      pro: { $sum: { $cond: [{ $eq: ["$plan", "pro"] }, 1, 0] } } } }, { $sort: { signups: -1, finished: -1 } }, { $limit: 10 }]),
    User.countDocuments({ ...referred, referralRewarded: true }),
  ]);
  const people = await User.find({ _id: { $in: top.map((t) => t._id) } }).select("name email picture goalName referralRewardsGiven").lean();
  const allSignups = await User.countDocuments(referred);
  const piiOk = allows(req.perms, "learner_pii", "view");
  // who each top referrer invited, and which friends signed in from the inviter's own network
  const friendsAll = await User.find({ referredBy: { $in: top.map((t) => t._id) } }).sort("-createdAt").limit(2000).select("name email picture referredBy referralRewarded referralHoldUntil referralBlocked createdAt").lean();
  const ips = await ipsOf([...top.map((t) => t._id), ...friendsAll.map((f) => f._id)]);
  const proAll = await User.countDocuments({ ...referred, ...activePro() });
  res.json({
    success: true, days: n,
    kpis: { codes, signups: allSignups, finished: given, pro: proAll, chatsGiven: (sum(givers) + given) * BONUS },
    funnel: [
      { label: "Invite codes created", n: codes },
      { label: "Friends who signed up", n: signups },
      { label: "Finished first level", n: finished },
      { label: "Upgraded to Pro", n: pro },
    ],
    rules: { referrerChats: BONUS, friendChats: BONUS, maxRewarded: MAX_REWARDED, holdHours: HOLD_HOURS, trigger: "when the friend clears their first stage",
      fraud: { ...flags.referral }, canEdit: allows(req.perms, "referrals", "edit") },
    top: top.map((t) => {
      const p = people.find((x) => String(x._id) === String(t._id));
      const mine = friendsAll.filter((f) => String(f.referredBy) === String(t._id));
      const own = ips.get(String(t._id));
      const shared = own ? mine.filter((f) => [...(ips.get(String(f._id)) || [])].some((ip) => own.has(ip))).length : 0;
      const held = mine.filter((f) => !f.referralRewarded && ((f.referralHoldUntil && f.referralHoldUntil > new Date()) || f.referralBlocked)).length;
      const capped = (p?.referralRewardsGiven || 0) >= MAX_REWARDED;
      const last = mine[0];
      return { id: t._id, name: p ? shortName(p.name) : "Deleted learner", email: p && piiOk ? p.email : "", exam: p?.goalName || "", picture: p?.picture || null,
        friend: last ? { name: shortName(last.name), email: piiOk ? last.email : maskEmail(last.email), picture: last.picture || null, more: Math.max(0, mine.length - 1) } : null,
        signups: t.signups, finished: t.finished, pro: t.pro, chats: (p?.referralRewardsGiven || 0) * BONUS,
        status: shared ? "suspicious" : held ? "held" : capped ? "capped" : "ok", note: shared ? `Same network · ${shared} ${shared === 1 ? "friend" : "friends"}` : held ? `${held} reward${held === 1 ? "" : "s"} on hold` : "" };
    }),
  });
}));

// every referral as an Excel file: who invited whom, and what happened to the reward
router.get("/referrals-export", need("referrals", "export"), wrap(async (req, res) => {
  const piiOk = allows(req.perms, "learner_pii", "view");
  const friends = await User.find({ referredBy: { $ne: null } }).sort("-createdAt").limit(20000).select("name email referredBy referralRewarded referralHoldUntil referralBlocked createdAt").lean();
  const inviters = await User.find({ _id: { $in: [...new Set(friends.map((f) => String(f.referredBy)))] } }).select("name email").lean();
  const byId = new Map(inviters.map((i) => [String(i._id), i]));
  await audit(req, "referrals.export", { targetType: "referrals", targetLabel: `${friends.length} referrals` });
  res.setHeader("Content-Type", "application/vnd.ms-excel; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="referrals-${new Date().toISOString().slice(0, 10)}.xls"`);
  const mail = (e) => (e ? (piiOk ? e : maskEmail(e)) : "");
  res.send(toXls(friends, [["Inviter", (f) => byId.get(String(f.referredBy))?.name || "Deleted learner"], ["Inviter email", (f) => mail(byId.get(String(f.referredBy))?.email)], ["Friend", "name"], ["Friend email", (f) => mail(f.email)],
    ["Joined", "createdAt"], ["Finished first level", (f) => (f.referralRewarded ? "Yes" : "No")],
    ["Reward", (f) => (f.referralRewarded ? "Paid" : f.referralBlocked ? "Blocked" : f.referralHoldUntil ? "On hold" : "Not yet")], ["Reason", (f) => f.referralBlocked || ""]], "Referrals"));
}));

// fraud checks on invite rewards (Reward rules card)
router.patch("/referrals/rules", need("referrals", "edit"), wrap(async (req, res) => {
  const before = flags.referral, flagsLib = require("../lib/flags");
  const { values, error } = flagsLib.clean({ referral: req.body }, flagsLib.snapshot());
  if (error) return res.status(400).json({ success: false, message: error });
  const changed = Object.keys(values.referral).filter((k) => values.referral[k] !== before[k]);
  await flagsLib.save(values, req.user.id);
  await audit(req, "referrals.rules", { targetType: "settings", targetLabel: "Referral fraud checks", detail: { changed: changed.map((k) => `${k} ${values.referral[k] ? "on" : "off"}`) } });
  res.json({ success: true, fraud: { ...values.referral } });
}));

// roles, team and audit log / content / settings and refunds live in their own files
router.use(require("./adminAI"));
router.use(require("./adminAccess"));
router.use(require("./adminContent"));
router.use(require("./adminSettings"));
router.use(require("./adminPlatform"));
router.use(require("./adminBranding"));

module.exports = router;
