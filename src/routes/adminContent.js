// Content: subjects, the question bank and learner reports.
const router = require("express").Router();
const mongoose = require("mongoose");
const { User, BankQuestion, Feedback, StageAttempt } = require("../models");
const { wrap, need } = require("../middleware");
const { audit } = require("../lib/audit");
const { paging, escapeRegex } = require("../lib/admin");
const { cleanQuestion, parseImport, DIFFICULTY, STATUSES } = require("../lib/bank");
const { getSubjects, saveSubjects, cleanSubjects } = require("../lib/settings");
const { toCsv } = require("../lib/csv");

const okId = (id) => mongoose.isValidObjectId(id);
const short = (n = "") => { const w = String(n).trim().split(/\s+/).filter(Boolean); return w.length ? `${w[0]}${w.length > 1 ? ` ${w[w.length - 1][0]}.` : ""}` : "Learner"; };
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

// ---------- subjects ----------
router.get("/subjects", need("subjects"), wrap(async (req, res) => {
  const list = await getSubjects();
  const [learners, bank] = await Promise.all([
    User.aggregate([{ $match: { role: "student" } }, { $unwind: "$subjects" }, { $group: { _id: "$subjects", n: { $sum: 1 } } }]),
    BankQuestion.aggregate([{ $group: { _id: "$subject", n: { $sum: 1 } } }]),
  ]);
  res.json({ success: true, subjects: list.map((name) => ({ name, learners: learners.find((l) => same(l._id, name))?.n || 0, questions: bank.find((b) => same(b._id, name))?.n || 0 })) });
}));

router.post("/subjects", need("subjects", "create"), wrap(async (req, res) => {
  const list = await getSubjects();
  const { subjects, error } = cleanSubjects([...list, req.body.name]);
  if (error) return res.status(400).json({ success: false, message: error });
  if (subjects.length === list.length) return res.status(409).json({ success: false, message: "That subject already exists." });
  await saveSubjects(subjects, req.user.id);
  await audit(req, "subject.create", { targetType: "subject", targetLabel: String(req.body.name).trim() });
  res.status(201).json({ success: true });
}));

router.patch("/subjects", need("subjects", "edit"), wrap(async (req, res) => {
  const list = await getSubjects();
  const from = list.find((s) => same(s, req.body.from));
  if (!from) return res.status(404).json({ success: false, message: "Subject not found." });
  const to = String(req.body.to || "").replace(/\s+/g, " ").trim();
  const { subjects, error } = cleanSubjects(list.map((s) => (s === from ? to : s)));
  if (error) return res.status(400).json({ success: false, message: error });
  if (subjects.length !== list.length) return res.status(409).json({ success: false, message: "That name is already used by another subject." });
  await saveSubjects(subjects, req.user.id);
  // learners and bank questions that used the old name follow the rename
  await User.updateMany({ subjects: from }, { $set: { "subjects.$[e]": to } }, { arrayFilters: [{ e: from }] });
  await BankQuestion.updateMany({ subject: from }, { $set: { subject: to } });
  await audit(req, "subject.rename", { targetType: "subject", targetLabel: from, detail: { to } });
  res.json({ success: true });
}));

router.delete("/subjects", need("subjects", "delete"), wrap(async (req, res) => {
  const list = await getSubjects();
  const name = list.find((s) => same(s, req.query.name));
  if (!name) return res.status(404).json({ success: false, message: "Subject not found." });
  if (list.length <= 1) return res.status(400).json({ success: false, message: "Keep at least one subject." });
  const inUse = await BankQuestion.countDocuments({ subject: name });
  if (inUse) return res.status(400).json({ success: false, message: `${inUse} bank question${inUse > 1 ? "s use" : " uses"} this subject. Move or delete them first.` });
  await saveSubjects(list.filter((s) => s !== name), req.user.id);   // learners who already picked it keep their tag
  await audit(req, "subject.delete", { targetType: "subject", targetLabel: name });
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
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="question-bank-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(toCsv(rows, [["text", "text"], ["optionA", (r) => r.options?.[0]], ["optionB", (r) => r.options?.[1]], ["optionC", (r) => r.options?.[2]], ["optionD", (r) => r.options?.[3]],
    ["correct", (r) => "ABCD"[r.correctIndex]], ["explanation", "explanation"], ["subject", "subject"], ["topic", "topic"], ["difficulty", "difficulty"], ["language", "language"], ["status", "status"]]));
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

// ---------- gamification (read-only: levels and badges are defined in code) ----------
router.get("/gamification", need("gamification"), wrap(async (req, res) => {
  const { LEVELS } = require("../lib/xp");
  const { BADGES } = require("../lib/progress");
  const { UserStats } = require("../models");
  const [earned, perLevel, top, total] = await Promise.all([
    UserStats.aggregate([{ $unwind: "$badges" }, { $group: { _id: "$badges", n: { $sum: 1 } } }]),
    UserStats.aggregate([{ $group: { _id: "$level", n: { $sum: 1 } } }]),
    UserStats.find().sort("-totalXp").limit(10).populate("userId", "name role").lean(),
    UserStats.countDocuments(),
  ]);
  res.json({
    success: true, learnersWithStats: total,
    levels: LEVELS.map((l) => ({ level: l.n, from: l.from, unlocks: l.unlocks, learners: perLevel.find((p) => p._id === l.n)?.n || 0 })),
    badges: BADGES.map((b) => ({ key: b.key, name: b.name, desc: b.desc, earned: earned.find((e) => e._id === b.key)?.n || 0 })),
    leaderboard: top.filter((t) => t.userId && t.userId.role === "student").map((t, i) => ({ rank: i + 1, name: short(t.userId.name), points: t.totalXp, streak: t.currentStreak, level: t.level })),
  });
}));

module.exports = router;
