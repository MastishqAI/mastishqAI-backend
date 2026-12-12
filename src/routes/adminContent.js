// Content: subjects, the question bank and learner reports.
const router = require("express").Router();
const mongoose = require("mongoose");
const { User, Goal, BankQuestion, Feedback, StageAttempt } = require("../models");
const { wrap, need } = require("../middleware");
const { audit } = require("../lib/audit");
const { allows } = require("../lib/permissions");
const { paging, escapeRegex } = require("../lib/admin");
const { cleanQuestion, parseImport, DIFFICULTY, STATUSES } = require("../lib/bank");
const { ensureGoalSubjects, cleanName } = require("../lib/goalSubjects");
const { toCsv, toXls } = require("../lib/csv");

const okId = (id) => mongoose.isValidObjectId(id);
const short = (n = "") => { const w = String(n).trim().split(/\s+/).filter(Boolean); return w.length ? `${w[0]}${w.length > 1 ? ` ${w[w.length - 1][0]}.` : ""}` : "Learner"; };
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

// ---------- goals and their subjects ----------
// A learner picks a goal first, then the subjects under it. Goals are pre-made (seeded) or custom (created here).
const goalOut = (g) => ({ id: g._id, name: g.name, description: g.description || "", custom: !!g.custom, subjects: g.subjects || [] });

router.get("/subjects", need("subjects"), wrap(async (req, res) => {
  const goals = (await ensureGoalSubjects()).map(goalOut);
  res.json({ success: true, goals, totalSubjects: goals.reduce((n, g) => n + g.subjects.length, 0) });
}));

router.post("/goals", need("subjects", "create"), wrap(async (req, res) => {
  const { value, error } = cleanName(req.body.name, 60, "The goal name");
  if (error) return res.status(400).json({ success: false, message: error });
  const description = String(req.body.description || "").replace(/\s+/g, " ").trim().slice(0, 140);
  const goals = await Goal.find().select("name order").lean();
  if (goals.some((g) => same(g.name, value))) return res.status(409).json({ success: false, message: "A goal with that name already exists." });
  const g = await Goal.create({ name: value, description, order: Math.max(0, ...goals.map((x) => x.order || 0)) + 1, custom: true, subjects: [] });
  await audit(req, "goal.create", { targetType: "goal", targetLabel: value });
  res.status(201).json({ success: true, goal: goalOut(g.toObject()) });
}));

async function goalOr404(req, res, id = req.body?.goalId ?? req.query?.goalId) {
  const g = okId(id) ? await Goal.findById(id) : null;
  if (!g) { res.status(404).json({ success: false, message: "Goal not found." }); return null; }
  if (!g.subjects) { await ensureGoalSubjects(); return Goal.findById(id); }
  return g;
}

router.post("/subjects", need("subjects", "create"), wrap(async (req, res) => {
  const g = await goalOr404(req, res); if (!g) return;
  const { value, error } = cleanName(req.body.name, 40, "The subject name");
  if (error) return res.status(400).json({ success: false, message: error });
  if (g.subjects.some((x) => same(x, value))) return res.status(409).json({ success: false, message: `${g.name} already has that subject.` });
  if (g.subjects.length >= 60) return res.status(400).json({ success: false, message: "At most 60 subjects under one goal." });
  g.subjects.push(value); await g.save();
  await audit(req, "subject.create", { targetType: "subject", targetLabel: value, detail: { goal: g.name } });
  res.status(201).json({ success: true });
}));

router.patch("/subjects", need("subjects", "edit"), wrap(async (req, res) => {
  const g = await goalOr404(req, res); if (!g) return;
  const from = g.subjects.find((x) => same(x, req.body.from));
  if (!from) return res.status(404).json({ success: false, message: "Subject not found." });
  const { value: to, error } = cleanName(req.body.to, 40, "The subject name");
  if (error) return res.status(400).json({ success: false, message: error });
  if (g.subjects.some((x) => x !== from && same(x, to))) return res.status(409).json({ success: false, message: "That name is already used by another subject under this goal." });
  g.subjects = g.subjects.map((x) => (x === from ? to : x)); await g.save();
  // learners of this goal who picked it follow the rename; bank questions follow only if no other goal still uses the old name
  await User.updateMany({ goalName: g.name, subjects: from }, { $set: { "subjects.$[e]": to } }, { arrayFilters: [{ e: from }] });
  if (!(await Goal.countDocuments({ _id: { $ne: g._id }, subjects: from }))) await BankQuestion.updateMany({ subject: from }, { $set: { subject: to } });
  await audit(req, "subject.rename", { targetType: "subject", targetLabel: from, detail: { to, goal: g.name } });
  res.json({ success: true });
}));

router.delete("/subjects", need("subjects", "delete"), wrap(async (req, res) => {
  const g = await goalOr404(req, res); if (!g) return;
  const name = g.subjects.find((x) => same(x, req.query.name));
  if (!name) return res.status(404).json({ success: false, message: "Subject not found." });
  if (!(await Goal.countDocuments({ _id: { $ne: g._id }, subjects: name }))) {       // still used by another goal? then the bank questions keep a home
    const inUse = await BankQuestion.countDocuments({ subject: name });
    if (inUse) return res.status(400).json({ success: false, message: `${inUse} bank question${inUse > 1 ? "s use" : " uses"} this subject. Move or delete them first.` });
  }
  g.subjects = g.subjects.filter((x) => x !== name); await g.save();      // learners who already picked it keep their tag
  await audit(req, "subject.delete", { targetType: "subject", targetLabel: name, detail: { goal: g.name } });
  res.json({ success: true });
}));

// ---------- question bank ----------
function bankFilter(q = {}) {
  const f = {};
  if (q.subject) f.subject = String(q.subject);
  if (q.topic) f.topic = String(q.topic);
  if (DIFFICULTY.includes(q.difficulty)) f.difficulty = q.difficulty;
  if (["ai", "expert", "import"].includes(q.source)) f.source = q.source;
  if (["en", "hi"].includes(q.language)) f.language = q.language;
  if (STATUSES.includes(q.status)) f.status = q.status;
  const text = String(q.q || "").trim().slice(0, 80);
  if (text) f.$or = /^[a-f0-9]{24}$/i.test(text) ? [{ _id: text }] : [{ text: new RegExp(escapeRegex(text), "i") }];
  return f;
}
const qView = (x) => ({ id: x._id, text: x.text, options: x.options, correctIndex: x.correctIndex, explanation: x.explanation || "", subject: x.subject, topic: x.topic || "", difficulty: x.difficulty, language: x.language, source: x.source, status: x.status, updatedAt: x.updatedAt, createdAt: x.createdAt });

router.get("/questions", need("questions"), wrap(async (req, res) => {
  const { limit, page, skip } = paging(req.query, { max: 50, def: 10 });
  const f = bankFilter(req.query);
  const [rows, total, tree, status, all] = await Promise.all([
    BankQuestion.find(f).sort("-updatedAt").skip(skip).limit(limit).lean(),
    BankQuestion.countDocuments(f),
    BankQuestion.aggregate([{ $group: { _id: { s: "$subject", t: "$topic" }, n: { $sum: 1 } } }]),
    BankQuestion.aggregate([{ $group: { _id: "$status", n: { $sum: 1 } } }]),
    BankQuestion.countDocuments(),
  ]);
  const subjects = {};
  for (const r of tree) { const s = (subjects[r._id.s] ||= { name: r._id.s, n: 0, topics: [] }); s.n += r.n; if (r._id.t) s.topics.push({ name: r._id.t, n: r.n }); }
  res.json({
    success: true, total, page, pages: Math.max(1, Math.ceil(total / limit)), limit, all,
    tree: Object.values(subjects).sort((a, b) => b.n - a.n).map((s) => ({ ...s, topics: s.topics.sort((a, b) => b.n - a.n) })),
    status: Object.fromEntries(status.map((s) => [s._id, s.n])),
    questions: rows.map(qView),
  });
}));

router.get("/questions/export", need("questions", "export"), wrap(async (req, res) => {
  const rows = await BankQuestion.find(bankFilter(req.query)).sort("subject topic").limit(5000).lean();
  await audit(req, "question.export", { targetType: "question", detail: { rows: rows.length } });
  res.setHeader("Content-Type", "application/vnd.ms-excel; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="question-bank-${new Date().toISOString().slice(0, 10)}.xls"`);
  res.send(toXls(rows, [["text", "text"], ["optionA", (r) => r.options?.[0]], ["optionB", (r) => r.options?.[1]], ["optionC", (r) => r.options?.[2]], ["optionD", (r) => r.options?.[3]],
    ["correct", (r) => "ABCD"[r.correctIndex]], ["explanation", "explanation"], ["subject", "subject"], ["topic", "topic"], ["difficulty", "difficulty"], ["language", "language"], ["status", "status"]], "Question bank"));
}));

router.post("/questions/import", need("questions", "create"), wrap(async (req, res) => {
  const { questions, skipped, error } = parseImport(req.body.csv);
  if (error) return res.status(400).json({ success: false, message: error });
  if (questions.length) await BankQuestion.insertMany(questions.map((q) => ({ ...q, source: "import", status: "draft", createdBy: req.user.id })));
  await audit(req, "question.import", { targetType: "question", detail: { created: questions.length, skipped: skipped.length } });
  res.json({ success: true, created: questions.length, skipped });
}));

router.post("/questions", need("questions", "create"), wrap(async (req, res) => {
  const { values, error } = cleanQuestion(req.body);
  if (error) return res.status(400).json({ success: false, message: error });
  const q = await BankQuestion.create({ ...values, source: "expert", status: "draft", createdBy: req.user.id });
  await audit(req, "question.create", { targetType: "question", targetId: q._id, targetLabel: values.text.slice(0, 60) });
  res.status(201).json({ success: true, id: q._id });
}));

router.get("/questions/:id", need("questions"), wrap(async (req, res) => {
  if (!okId(req.params.id)) return res.status(404).json({ success: false, message: "Question not found" });
  const q = await BankQuestion.findById(req.params.id).lean();
  if (!q) return res.status(404).json({ success: false, message: "Question not found" });
  res.json({ success: true, question: qView(q) });
}));

router.patch("/questions/:id", need("questions", "edit"), wrap(async (req, res) => {
  if (!okId(req.params.id)) return res.status(404).json({ success: false, message: "Question not found" });
  const q = await BankQuestion.findById(req.params.id);
  if (!q) return res.status(404).json({ success: false, message: "Question not found" });
  const { values, error } = cleanQuestion({ ...q.toObject(), ...req.body });
  if (error) return res.status(400).json({ success: false, message: error });
  Object.assign(q, values);
  if (q.status === "live") q.status = "in_review";          // an edited live question goes back for review
  await q.save();
  await audit(req, "question.update", { targetType: "question", targetId: q._id, targetLabel: q.text.slice(0, 60) });
  res.json({ success: true, status: q.status });
}));

// draft -> in_review (edit) -> live or rejected (approve); live/rejected -> draft (edit)
const FLOW = { submit: { from: ["draft", "rejected"], to: "in_review", perm: "edit" }, approve: { from: ["in_review"], to: "live", perm: "approve" },
  reject: { from: ["in_review"], to: "rejected", perm: "approve" }, unpublish: { from: ["live"], to: "draft", perm: "edit" } };
for (const [name, step] of Object.entries(FLOW)) {
  router.post(`/questions/:id/${name}`, need("questions", step.perm), wrap(async (req, res) => {
    if (!okId(req.params.id)) return res.status(404).json({ success: false, message: "Question not found" });
    const q = await BankQuestion.findById(req.params.id);
    if (!q) return res.status(404).json({ success: false, message: "Question not found" });
    if (!step.from.includes(q.status)) return res.status(400).json({ success: false, message: `This question is ${q.status.replace("_", " ")}, so it cannot be ${name === "submit" ? "submitted" : name + "d"}.` });
    q.status = step.to; if (name === "approve" || name === "reject") q.reviewedBy = req.user.id;
    await q.save();
    await audit(req, `question.${name}`, { targetType: "question", targetId: q._id, targetLabel: q.text.slice(0, 60) });
    res.json({ success: true, status: q.status });
  }));
}

router.delete("/questions/:id", need("questions", "delete"), wrap(async (req, res) => {
  if (!okId(req.params.id)) return res.status(404).json({ success: false, message: "Question not found" });
  const q = await BankQuestion.findByIdAndDelete(req.params.id);
  if (!q) return res.status(404).json({ success: false, message: "Question not found" });
  await audit(req, "question.delete", { targetType: "question", targetId: q._id, targetLabel: q.text.slice(0, 60) });
  res.json({ success: true });
}));

// ---------- learner reports (A.8 review) ----------
const KINDS = { report_question: "Reported question", report_answer: "Reported AI answer", not_helpful: "Thumbs down" };
router.get("/reports", need("reports"), wrap(async (req, res) => {
  const { limit, page, skip } = paging(req.query, { max: 50, def: 10 });
  const f = { kind: { $in: Object.keys(KINDS) } };
  const st = req.query.status === "resolved" ? "resolved" : "new";
  const [rows, total, open, done] = await Promise.all([
    Feedback.find({ ...f, status: st }).sort("-createdAt").skip(skip).limit(limit).populate("userId", "name").lean(),
    Feedback.countDocuments({ ...f, status: st }), Feedback.countDocuments({ ...f, status: "new" }), Feedback.countDocuments({ ...f, status: "resolved" }),
  ]);
  res.json({ success: true, total, page, pages: Math.max(1, Math.ceil(total / limit)), counts: { open, resolved: done }, reports: rows.map((r) => ({
    id: r._id, kind: KINDS[r.kind], kindKey: r.kind, learner: r.userId ? short(r.userId.name) : "Learner", text: String(r.question || r.answer || "").slice(0, 200), note: String(r.note || "").slice(0, 160), at: r.createdAt, status: r.status, hasAttempt: !!(r.attemptId && r.questionId),
  })) });
}));

router.get("/reports/:id", need("reports"), wrap(async (req, res) => {
  if (!okId(req.params.id)) return res.status(404).json({ success: false, message: "Report not found" });
  const r = await Feedback.findById(req.params.id).populate("userId", "name").populate("resolvedBy", "name").lean();
  if (!r) return res.status(404).json({ success: false, message: "Report not found" });
  let question = null, signals = null;
  if (r.attemptId && r.questionId) {
    const at = await StageAttempt.findOne({ _id: r.attemptId, "questions._id": r.questionId }).select("questions.$ subject topic createdAt").lean();
    const q = at?.questions?.[0];
    if (q) {
      question = { text: q.text, options: q.options, correctIndex: q.correctIndex, explanation: q.explanation || "", subject: at.subject || "", topic: q.subtopic || at.topic || "", at: at.createdAt };
      const agg = await StageAttempt.aggregate([{ $unwind: "$questions" }, { $match: { "questions.text": q.text, "questions.selectedIndex": { $ne: null } } },
        { $group: { _id: "$questions.selectedIndex", n: { $sum: 1 }, sec: { $avg: "$questions.timeSec" } } }]);
      const total = agg.reduce((a, b) => a + b.n, 0);
      signals = { attempts: total, avgSeconds: total ? Math.round(agg.reduce((a, b) => a + (b.sec || 0) * b.n, 0) / total) : 0, options: (q.options || []).map((o, i) => ({ label: "ABCD"[i], text: o, pct: total ? Math.round(((agg.find((a) => a._id === i)?.n || 0) / total) * 100) : 0, correct: i === q.correctIndex })) };
    }
  }
  const key = r.question || null;
  const others = key ? await Feedback.find({ question: key, kind: { $in: Object.keys(KINDS) } }).sort("-createdAt").limit(20).populate("userId", "name").lean() : [r];
  res.json({
    success: true,
    report: { id: r._id, kind: KINDS[r.kind], status: r.status, text: r.question || "", answer: r.answer || "", note: r.note || "", learner: r.userId ? short(r.userId.name) : "Learner", at: r.createdAt, resolution: r.resolution || "", resolvedBy: r.resolvedBy?.name || "", resolvedAt: r.resolvedAt || null },
    question, signals,
    reports: others.map((o) => ({ id: o._id, learner: o.userId ? short(o.userId.name) : "Learner", kind: KINDS[o.kind], note: String(o.note || "").slice(0, 200), at: o.createdAt, status: o.status })),
  });
}));

router.post("/reports/:id/resolve", need("reports", "approve"), wrap(async (req, res) => {
  if (!okId(req.params.id)) return res.status(404).json({ success: false, message: "Report not found" });
  const resolution = String(req.body.resolution || "").trim().slice(0, 300);
  const r = await Feedback.findById(req.params.id);
  if (!r) return res.status(404).json({ success: false, message: "Report not found" });
  // resolve every open report about the same question text together
  const f = r.question ? { question: r.question, status: "new" } : { _id: r._id };
  const out = await Feedback.updateMany(f, { status: "resolved", resolvedBy: req.user.id, resolvedAt: new Date(), resolution });
  await audit(req, "report.resolve", { targetType: "report", targetId: r._id, targetLabel: String(r.question || r.answer || "").slice(0, 60), detail: { resolution, reports: out.modifiedCount } });
  res.json({ success: true, resolved: out.modifiedCount });
}));

// keep a corrected copy of a reported question in the bank (as a draft)
router.post("/reports/:id/save-to-bank", need("questions", "create"), wrap(async (req, res) => {
  if (!okId(req.params.id)) return res.status(404).json({ success: false, message: "Report not found" });
  const r = await Feedback.findById(req.params.id).lean();
  const at = r?.attemptId && r?.questionId ? await StageAttempt.findOne({ _id: r.attemptId, "questions._id": r.questionId }).select("questions.$ subject topic").lean() : null;
  const q = at?.questions?.[0];
  if (!q) return res.status(400).json({ success: false, message: "The original question is no longer available." });
  const { values, error } = cleanQuestion({ text: q.text, options: q.options, correctIndex: req.body.correctIndex ?? q.correctIndex, explanation: q.explanation, subject: at.subject || "General", topic: q.subtopic || at.topic, difficulty: "medium", language: "en" });
  if (error) return res.status(400).json({ success: false, message: error });
  const b = await BankQuestion.create({ ...values, source: "ai", status: "draft", createdBy: req.user.id });
  await audit(req, "question.create", { targetType: "question", targetId: b._id, targetLabel: values.text.slice(0, 60), detail: { fromReport: String(r._id) } });
  res.status(201).json({ success: true, id: b._id });
}));

// ---------- gamification: points rules, levels, badges, leaderboard ----------
// Edits are saved as a draft; learners see them only after Publish changes.
const gam = require("../lib/gamification");
// Monday 00:00 and the 1st, both in India time (what "this week" and "this month" mean on the board)
const istStart = (unit) => {
  const d = new Date(Date.now() + 5.5 * 3600e3); d.setUTCHours(0, 0, 0, 0);
  if (unit === "week") d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  if (unit === "month") d.setUTCDate(1);
  return new Date(d.getTime() - 5.5 * 3600e3);
};
const view = async (req) => {
  const { LEVELS, LEVEL_NAMES } = require("../lib/xp");
  const { BADGES } = require("../lib/progress");
  const { UserStats, XpEvent, User } = require("../models");
  const board = ["week", "month"].includes(req.query?.board) ? req.query.board : "all";
  const draft = await gam.getDraft();
  const effective = draft ? gam.clean(draft, gam.clone(gam.live)).values || gam.live : gam.live;
  const froms = effective.levels;
  const [earned, perLevel, total, streak, month] = await Promise.all([
    UserStats.aggregate([{ $unwind: "$badges" }, { $group: { _id: "$badges", n: { $sum: 1 } } }]),
    UserStats.aggregate([{ $bucket: { groupBy: "$totalXp", boundaries: [...froms, 1e13], default: "other", output: { n: { $sum: 1 } } } }]),     // learners per level, by the thresholds shown
    UserStats.countDocuments(),
    UserStats.aggregate([{ $group: { _id: null, best: { $max: "$longestStreak" }, avg: { $avg: "$currentStreak" }, three: { $sum: { $cond: [{ $gte: ["$currentStreak", 3] }, 1, 0] } }, active: { $sum: { $cond: [{ $gte: ["$currentStreak", 1] }, 1, 0] } } } }]),
    XpEvent.aggregate([{ $match: { createdAt: { $gte: istStart("month") } } }, { $group: { _id: null, n: { $sum: "$xp" } } }]),
  ]);
  // the top of the board, for the chosen period
  let ranked;
  if (board === "all") {
    const top = await UserStats.find().sort("-totalXp").limit(40).populate("userId", "name role status hideFromBoard goalName").lean();
    ranked = top.filter((t) => t.userId).map((t) => ({ u: t.userId, points: t.totalXp }));
  } else {
    const sums = await XpEvent.aggregate([{ $match: { createdAt: { $gte: istStart(board) } } }, { $group: { _id: "$userId", n: { $sum: "$xp" } } }, { $sort: { n: -1 } }, { $limit: 40 }]);
    const users = await User.find({ _id: { $in: sums.map((x) => x._id) } }).select("name role status hideFromBoard goalName").lean();
    ranked = sums.map((x) => ({ u: users.find((y) => String(y._id) === String(x._id)), points: x.n })).filter((x) => x.u);
  }
  const n = (name) => earned.find((e) => e._id === name)?.n || 0;
  const rows = ranked.filter((t) => t.u.role === "student").slice(0, 8).map((t, i) => {
    const u = t.u, suspended = u.status === "suspended", hidden = !!u.hideFromBoard;
    return { rank: i + 1, name: short(u.name), exam: u.goalName || "", points: t.points, hidden: suspended ? (effective.hideSuspended ? "Hidden · Suspended" : "") : hidden ? "Hidden by admin" : "" };
  });
  const st = streak[0] || {};
  return {
    success: true, canEdit: allows(req.perms, "gamification", "edit"), learnersWithStats: total, pointsThisMonth: month[0]?.n || 0, board,
    live: gam.live, draft: effective, hasDraft: !!draft, changes: draft ? gam.changes(gam.live, effective) : [],
    levels: LEVELS.map((l, i) => ({ level: l.n, name: LEVEL_NAMES[l.n], from: froms[i], unlocks: l.unlocks, learners: perLevel.find((p) => p._id === froms[i])?.n || 0 })),
    builtinBadges: BADGES.map((b) => ({ key: b.key, name: b.name, desc: b.desc, earned: n(b.name) })),
    customBadges: effective.badges.map((b) => ({ ...b, earned: n(b.name) })),
    streaks: { best: st.best || 0, avg: Math.round((st.avg || 0) * 10) / 10, threePlusPct: st.active ? Math.round((st.three / st.active) * 100) : 0, activeNow: st.active || 0 },
    leaderboard: rows,
  };
};
router.get("/gamification", need("gamification"), wrap(async (req, res) => res.json(await view(req))));

router.patch("/gamification/draft", need("gamification", "edit"), wrap(async (req, res) => {
  const cur = (await gam.getDraft()) || gam.live;
  const { values, error } = gam.clean(req.body, gam.clone(cur));
  if (error) return res.status(400).json({ success: false, message: error });
  if (!gam.changes(gam.live, values).length) await gam.discardDraft(); else await gam.saveDraft(values, req.user.id);   // nothing differs from live: no draft
  res.json(await view(req));
}));

router.post("/gamification/publish", need("gamification", "edit"), wrap(async (req, res) => {
  const draft = await gam.getDraft();
  if (!draft) return res.status(400).json({ success: false, message: "There are no unpublished changes." });
  const { values, error } = gam.clean(draft, gam.clone(gam.live));
  if (error) return res.status(400).json({ success: false, message: error });
  const list = gam.changes(gam.live, values);
  await gam.publish(values, req.user.id);
  await audit(req, "gamification.publish", { targetType: "settings", targetLabel: "Gamification", detail: { changes: list.map((c) => c.text) } });
  res.json(await view(req));
}));

router.post("/gamification/discard", need("gamification", "edit"), wrap(async (req, res) => {
  await gam.discardDraft();
  await audit(req, "gamification.discard", { targetType: "settings", targetLabel: "Gamification" });
  res.json(await view(req));
}));

module.exports = router;
