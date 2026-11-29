// Admin panel API. Everything here needs a signed-in admin; every change is written to the audit log.
const router = require("express").Router();
const mongoose = require("mongoose");
const { User, UserStats, XpEvent, Payment, UsageLog, Feedback, SupportTicket, Conversation, AuditLog, RefreshToken, StageAttempt } = require("../models");
const { auth, requireRole, wrap, forgetUser, need } = require("../middleware");
const { allows } = require("../lib/permissions");
const { revokeAllFor } = require("../lib/session");
const { levelInfo } = require("../lib/xp");
const { PLAN } = require("../lib/billing");
const { BONUS, MAX_REWARDED } = require("../lib/referral");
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
  if (u.status === "suspended") return "suspended";
  if (!u.onboarded) return "new";
  if (!lastActive || Date.now() - new Date(lastActive).getTime() > 14 * DAY) return "inactive";
  return "active";
}
const deviceOf = (ua = "") => (/Android/i.test(ua) ? "Android" : /iPhone|iPad|iOS/i.test(ua) ? "iOS" : /Windows/i.test(ua) ? "Windows" : /Mac OS/i.test(ua) ? "Mac" : /Linux/i.test(ua) ? "Linux" : "");

// ---------- A.1 Dashboard ----------
router.get("/overview", need("dashboard"), wrap(async (req, res) => {
  const n = periodDays(req.query.days);
  const now = Date.now();
  const since = new Date(now - n * DAY), before = new Date(now - 2 * n * DAY);
  const todayStart = dayStartIST();
  const weeksFrom = new Date(now - 12 * WEEK);
  const students = { role: "student" };

  const [total, joined, joinedBefore, pro, activeToday, paidNow, paidBefore, openReports, openTickets, flaggedToday,
    convosToday, aiToday, rated, weeklySignups, weeklyActive, byExam, audits, newest] = await Promise.all([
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
  ]);

  const week = (rows) => Array.from({ length: 12 }, (_, i) => rows.find((r) => (r._id?.w ?? r._id) === i)?.n || 0);
  const stats = newest.length ? await UserStats.find({ userId: { $in: newest.map((u) => u._id) } }).select("userId diagnosticDone accuracy").lean() : [];
  const good = rated.find((r) => r._id === "helpful")?.n || 0, bad = rated.find((r) => r._id === "not_helpful")?.n || 0;
  const budget = dailyBudgetInr();
  const spendToday = inr(aiToday[0]?.usd || 0);
  const piiOk = allows(req.perms, "learner_pii", "view");
  const revenue = rupees(sum(paidNow)), revenueBefore = rupees(sum(paidBefore));

  res.json({
    success: true, days: n,
    kpis: {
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
    ai: { conversationsToday: convosToday, helpfulPct: good + bad ? Math.round((good / (good + bad)) * 1000) / 10 : null, rated: good + bad, flaggedToday, spendTodayInr: spendToday, budgetInr: budget },
    activity: audits.map((a) => ({ id: a._id, actor: a.actorName || "Admin", action: a.action, target: a.targetLabel || "", detail: a.detail || null, at: a.createdAt })),
    newest: newest.map((u) => {
      const s = stats.find((x) => String(x.userId) === String(u._id));
      return { id: u._id, name: u.name, email: piiOk ? u.email : maskEmail(u.email), picture: u.picture || null, exam: u.goalName || "", pro: !!(u.plan === "pro" && u.planExpiresAt && new Date(u.planExpiresAt) > new Date()),
        diagnostic: s?.diagnosticDone ? `Done · ${Math.round(s.accuracy || 0)}%` : "Not started", joined: u.createdAt, status: statusOf(u, null) === "new" ? "new" : u.status === "suspended" ? "suspended" : "active" };
    }),
  });
}));

// ---------- A.3 Learners list ----------
router.get("/learners", need("learners"), wrap(async (req, res) => {
  const piiOk = allows(req.perms, "learner_pii", "view");
  const { limit, page, skip } = paging(req.query, { max: 50, def: 10 });
  const base = { role: "student" };
  const where = { ...base };
  if (req.query.tab === "suspended") where.status = "suspended";
  else if (req.query.tab === "active") where.status = { $ne: "suspended" };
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

  const [rows, total, all, suspended, exams] = await Promise.all([
    User.find(where).sort("-createdAt").skip(skip).limit(limit).select("name email picture goalName plan planExpiresAt status onboarded createdAt").lean(),
    User.countDocuments(where),
    User.countDocuments(base),
    User.countDocuments({ ...base, status: "suspended" }),
    User.distinct("goalName", { ...base, goalName: { $nin: [null, ""] } }),
  ]);
  const stats = rows.length ? await UserStats.find({ userId: { $in: rows.map((r) => r._id) } }).select("userId totalXp currentStreak accuracy lastActiveDate").lean() : [];
  res.json({
    success: true, total, page, pages: Math.max(1, Math.ceil(total / limit)), limit,
    counts: { all, active: all - suspended, suspended }, exams: exams.sort(),
    learners: rows.map((u) => {
      const s = stats.find((x) => String(x.userId) === String(u._id));
      const last = s?.lastActiveDate ? new Date(`${s.lastActiveDate}T12:00:00Z`) : null;
      return {
        id: u._id, name: u.name, email: piiOk ? u.email : maskEmail(u.email), picture: u.picture || null, exam: u.goalName || "",
        pro: !!(u.plan === "pro" && u.planExpiresAt && new Date(u.planExpiresAt) > new Date()),
        level: levelInfo(s?.totalXp || 0).level, points: s?.totalXp || 0, streak: s?.currentStreak || 0,
        accuracy: s?.accuracy ? Math.round(s.accuracy) : null, lastActive: last, status: statusOf(u, last), joined: u.createdAt,
      };
    }),
  });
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
  res.json({
    success: true,
    learner: {
      id: u._id, name: u.name, email: piiOk ? u.email : maskEmail(u.email), phone: piiOk ? u.phone || "" : maskPhone(u.phone), picture: u.picture || null, role: u.role,
      city: [u.district, u.state].filter(Boolean).join(", "), exam: u.goalName || "", status: statusOf(u, last),
      suspendedAt: u.suspendedAt || null, suspendReason: u.suspendReason || "", pro, planExpiresAt: pro ? u.planExpiresAt : null,
      level: levelInfo(pts).level, joined: u.createdAt, dailyGoal: u.dailyGoal, className: u.className || "", school: u.school || "",
      referredBy: referrer ? shortName(referrer.name) : "", signIn: u.googleId ? "Google" : "Email",
      lastLogin: login ? { at: login.createdAt, device: deviceOf(login.userAgent) } : null,
    },
    stats: { points: pts, rank: rank + 1, ofLearners: totalUsers, streak: stats?.currentStreak || 0, bestStreak: stats?.longestStreak || 0,
      level: levelInfo(pts).level, answered: stats?.answered || 0, accuracy: stats?.accuracy ? Math.round(stats.accuracy) : null, badges: (stats?.badges || []).length },
    mastery: mastery.map((m) => ({ subject: m._id || "General", answered: m.answered, pct: Math.round((m.correct / m.answered) * 100) })),
    activity: events.map((e) => ({ type: e.type, xp: e.xp, at: e.createdAt })),
    subscription: { active: pro, autopay: !!u.autopay, status: u.subscriptionStatus || null, expires: pro ? u.planExpiresAt : null, amount: lastPaid ? rupees(lastPaid.amount) : null, lastPaidAt: lastPaid?.paidAt || null,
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
  const reason = String(req.body.reason || "").trim().slice(0, 300);
  if (!reason) return res.status(400).json({ success: false, message: "Please write the reason for suspending." });
  const target = await suspendTarget(req, res); if (res.headersSent) return;
  const adminCount = await User.countDocuments({ role: "admin", status: { $ne: "suspended" } });
  const problem = suspendProblem({ actorId: req.user.id, target, adminCount });
  if (problem) return res.status(target ? 400 : 404).json({ success: false, message: problem });
  target.status = "suspended"; target.suspendedAt = new Date(); target.suspendReason = reason;
  await target.save();
  await revokeAllFor(target._id);          // sign them out everywhere
  forgetUser(target._id);                  // and stop their current access token straight away
  await audit(req, "learner.suspend", { targetType: "user", targetId: target._id, targetLabel: target.email, detail: { reason } });
  res.json({ success: true });
}));

router.post("/learners/:id/reinstate", need("learners", "edit"), wrap(async (req, res) => {
  const target = await suspendTarget(req, res); if (res.headersSent) return;
  if (!target || target.status !== "suspended") return res.status(400).json({ success: false, message: "This learner is not suspended." });
  target.status = "active"; target.suspendedAt = undefined; target.suspendReason = undefined;
  await target.save();
  forgetUser(target._id);
  await audit(req, "learner.reinstate", { targetType: "user", targetId: target._id, targetLabel: target.email });
  res.json({ success: true });
}));

// ---------- A.5 Subscriptions & revenue ----------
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
      refundable: p.status === "paid" && !!p.paymentId,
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
  res.json({
    success: true, days: n,
    kpis: { codes, signups: allSignups, finished: given, chatsGiven: (sum(givers) + given) * BONUS },
    funnel: [
      { label: "Invite codes created", n: codes },
      { label: "Friends who signed up", n: signups },
      { label: "Finished first level", n: finished },
      { label: "Upgraded to Pro", n: pro },
    ],
    rules: { referrerChats: BONUS, friendChats: BONUS, maxRewarded: MAX_REWARDED, trigger: "when the friend clears their first stage" },
    top: top.map((t) => {
      const p = people.find((x) => String(x._id) === String(t._id));
      return { id: t._id, name: p ? shortName(p.name) : "Deleted learner", email: p && allows(req.perms, "learner_pii", "view") ? p.email : "", exam: p?.goalName || "", picture: p?.picture || null,
        signups: t.signups, finished: t.finished, pro: t.pro, chats: (p?.referralRewardsGiven || 0) * BONUS, status: (p?.referralRewardsGiven || 0) >= MAX_REWARDED ? "capped" : "ok" };
    }),
  });
}));

// ---------- A.11 Mastishq AI ----------
const FEATURE_LABEL = { quiz: "Question generation", verify: "Answer check", tutor: "Ask AI (open chat)", ask_why: "In-question doubt chat", steps: "Step-by-step solutions", similar: "Similar questions" };
router.get("/ai", need("ai_settings"), wrap(async (req, res) => {
  const todayStart = dayStartIST();
  const monthStart = new Date(Date.now() - 30 * DAY);
  const [today, byHour, byFeature, byModel, convos, rated, flagged, flaggedCount] = await Promise.all([
    UsageLog.aggregate([{ $match: { createdAt: { $gte: todayStart } } }, { $group: { _id: null, calls: { $sum: 1 }, usd: { $sum: "$costUsd" }, searches: { $sum: "$searches" } } }]),
    UsageLog.aggregate([{ $match: { createdAt: { $gte: todayStart } } }, { $group: { _id: { $hour: { date: "$createdAt", timezone: "Asia/Kolkata" } }, n: { $sum: 1 } } }]),
    UsageLog.aggregate([{ $match: { createdAt: { $gte: todayStart } } }, { $group: { _id: "$feature", n: { $sum: 1 }, usd: { $sum: "$costUsd" } } }, { $sort: { n: -1 } }]),
    UsageLog.aggregate([{ $match: { createdAt: { $gte: monthStart } } }, { $group: { _id: "$model", n: { $sum: 1 }, usd: { $sum: "$costUsd" } } }, { $sort: { usd: -1 } }]),
    Conversation.countDocuments({ updatedAt: { $gte: todayStart } }),
    Feedback.aggregate([{ $match: { kind: { $in: ["helpful", "not_helpful"] }, createdAt: { $gte: monthStart } } }, { $group: { _id: "$kind", n: { $sum: 1 } } }]),
    Feedback.find({ kind: { $in: ["report_answer", "report_question", "not_helpful"] }, status: "new" }).sort("-createdAt").limit(8).populate("userId", "name").lean(),
    Feedback.countDocuments({ kind: { $in: ["report_answer", "report_question", "not_helpful"] }, status: "new" }),
  ]);
  const good = rated.find((r) => r._id === "helpful")?.n || 0, bad = rated.find((r) => r._id === "not_helpful")?.n || 0;
  const budget = dailyBudgetInr();
  const spend = inr(today[0]?.usd || 0);
  const KIND = { report_answer: "Reported answer", report_question: "Reported question", not_helpful: "Thumbs down" };
  res.json({
    success: true, rate: usdToInr(),
    kpis: { conversationsToday: convos, callsToday: today[0]?.calls || 0, helpfulPct: good + bad ? Math.round((good / (good + bad)) * 1000) / 10 : null, rated: good + bad,
      spendTodayInr: spend, budgetInr: budget, budgetPct: budget ? Math.min(100, Math.round((spend / budget) * 100)) : null, searchesToday: today[0]?.searches || 0 },
    byHour: Array.from({ length: 24 }, (_, h) => byHour.find((r) => r._id === h)?.n || 0),
    byFeature: byFeature.map((f) => ({ key: f._id, label: FEATURE_LABEL[f._id] || f._id || "Other", n: f.n, costInr: inr(f.usd) })),
    byModel: byModel.map((m) => ({ model: m._id || "unknown", calls: m.n, costInr: inr(m.usd) })),
    flaggedCount,
    flagged: flagged.map((f) => ({ id: f._id, learner: f.userId ? shortName(f.userId.name) : "Learner", kind: KIND[f.kind] || f.kind, text: String(f.question || f.answer || f.note || "").slice(0, 160), note: String(f.note || "").slice(0, 120), at: f.createdAt })),
  });
}));

// roles, team and audit log / content / settings and refunds live in their own files
router.use(require("./adminAccess"));
router.use(require("./adminContent"));
router.use(require("./adminSettings"));

module.exports = router;
