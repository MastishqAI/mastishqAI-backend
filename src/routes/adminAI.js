// Mastishq AI in the admin panel: overview, conversations, flagged answers (and how they are reviewed), guardrails, model & budget, prompt library.
const router = require("express").Router();
const mongoose = require("mongoose");
const { User, Conversation, Feedback, UsageLog, Notification, Prompt } = require("../models");
const { wrap, need } = require("../middleware");
const { allows } = require("../lib/permissions");
const { audit } = require("../lib/audit");
const { inr, pctChange, paging, dayStartIST, usdToInr, dailyBudgetInr, escapeRegex } = require("../lib/admin");
const flagsLib = require("../lib/flags");
const { LIMITS } = require("../lib/usage");
const { toXls } = require("../lib/csv");
const prompts = require("../lib/prompts");
const { currentPlatform, cleanPlatform, savePlatform } = require("../lib/settings");

const DAY = 864e5;
const okId = (id) => mongoose.isValidObjectId(id);
const short = (n = "") => { const w = String(n).trim().split(/\s+/).filter(Boolean); return w.length ? `${w[0]}${w.length > 1 ? ` ${w[w.length - 1][0]}.` : ""}` : "Learner"; };
const clip = (t = "", n = 140) => { const s = String(t).replace(/\s+/g, " ").trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
const CHAT = ["tutor", "ask_why"];
const FEATURE = { ask_why: ["In-question doubt chat", "messageSquare"], tutor: ["Ask AI (open chat)", "sparkles"], steps: ["Lost-marks diagnosis", "target"], similar: ["Weak-spot set generation", "zap"], quiz: ["Question generation", "bookOpen"], verify: ["Answer check", "check"], upload: ["File reading", "upload"], translate: ["Question translation", "bookOpen"] };
const FLAG_KINDS = ["report_answer", "not_helpful"];
const FLAG_LABEL = { report_answer: "Reported answer", not_helpful: "Thumbs down" };
const monthStart = () => { const d = new Date(Date.now() + 5.5 * 3600e3); d.setUTCHours(0, 0, 0, 0); d.setUTCDate(1); return new Date(d.getTime() - 5.5 * 3600e3); };
const ago = (d) => { const m = Math.max(0, Math.round((Date.now() - new Date(d).getTime()) / 60000)); return m < 1 ? "just now" : m < 60 ? `${m} min` : m < 1440 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`; };

const controls = (req) => {
  const f = flagsLib.flags;
  return { aiPaused: flagsLib.isPaused(), pausedReason: f.aiPausedReason, pausedUntil: f.aiPausedUntil, guardrails: { ...f.guardrails }, blockedTopics: [...f.blockedTopics], canEdit: allows(req.perms, "ai_settings", "edit") };
};
const flaggedBase = { kind: { $in: FLAG_KINDS }, status: "new" };

// ---------- overview (A.11) ----------
router.get("/ai", need("ai_settings"), wrap(async (req, res) => {
  const day = ["yesterday", "week"].includes(req.query.day) ? req.query.day : "today";
  const start = dayStartIST(), now = Date.now();
  const from = day === "today" ? start : day === "yesterday" ? new Date(start.getTime() - DAY) : new Date(start.getTime() - 6 * DAY);
  const to = day === "yesterday" ? start : new Date(now + DAY);
  const [today, byHour, byFeature, msRows, chatNow, chatBefore, rated, flaggedCount, flagged, monthUsd] = await Promise.all([
    UsageLog.aggregate([{ $match: { createdAt: { $gte: start } } }, { $group: { _id: null, calls: { $sum: 1 }, usd: { $sum: "$costUsd" } } }]),
    UsageLog.aggregate([{ $match: { createdAt: { $gte: from, $lt: to }, feature: { $in: CHAT } } }, { $group: { _id: { $hour: { date: "$createdAt", timezone: "Asia/Kolkata" } }, n: { $sum: 1 } } }]),
    UsageLog.aggregate([{ $match: { createdAt: { $gte: start } } }, { $group: { _id: "$feature", n: { $sum: 1 }, usd: { $sum: "$costUsd" } } }, { $sort: { n: -1 } }]),
    UsageLog.find({ createdAt: { $gte: start }, ms: { $gt: 0 } }).select("ms").limit(5000).lean(),
    UsageLog.countDocuments({ createdAt: { $gte: start }, feature: { $in: CHAT } }),
    UsageLog.countDocuments({ createdAt: { $gte: new Date(start.getTime() - 7 * DAY), $lt: new Date(now - 7 * DAY) }, feature: { $in: CHAT } }),
    Feedback.aggregate([{ $match: { kind: { $in: ["helpful", "not_helpful"] }, createdAt: { $gte: new Date(now - 30 * DAY) } } }, { $group: { _id: "$kind", n: { $sum: 1 } } }]),
    Feedback.countDocuments(flaggedBase),
    Feedback.find(flaggedBase).sort("-createdAt").limit(4).populate("userId", "name").lean(),
    UsageLog.aggregate([{ $match: { createdAt: { $gte: monthStart() } } }, { $group: { _id: null, usd: { $sum: "$costUsd" } } }]),
  ]);
  const good = rated.find((r) => r._id === "helpful")?.n || 0, bad = rated.find((r) => r._id === "not_helpful")?.n || 0;
  const ms = msRows.map((r) => r.ms).sort((a, b) => a - b);
  const p95 = ms.length ? ms[Math.min(ms.length - 1, Math.floor(ms.length * 0.95))] / 1000 : null;
  const spend = inr(today[0]?.usd || 0), budget = dailyBudgetInr();
  const hours = Array.from({ length: 24 }, (_, h) => byHour.find((r) => r._id === h)?.n || 0);
  const platform = currentPlatform();
  res.json({
    success: true, rate: usdToInr(), day,
    kpis: { conversationsToday: chatNow, vsLastWeekPct: chatBefore ? pctChange(chatNow, chatBefore) : null, helpfulPct: good + bad ? Math.round((good / (good + bad)) * 1000) / 10 : null, rated: good + bad,
      p95Sec: p95 == null ? null : Math.round(p95 * 10) / 10, spendTodayInr: spend, budgetInr: budget, budgetPct: budget ? Math.min(100, Math.round((spend / budget) * 100)) : null, callsToday: today[0]?.calls || 0 },
    byHour: hours, peakHour: Math.max(...hours) > 0 ? hours.indexOf(Math.max(...hours)) : null,
    byFeature: byFeature.map((f) => ({ key: f._id, label: FEATURE[f._id]?.[0] || f._id || "Other", icon: FEATURE[f._id]?.[1] || "zap", n: f.n, costInr: inr(f.usd) })),
    counts: { conversations: chatNow, flagged: flaggedCount },
    flagged: flagged.map((f) => ({ id: f._id, learner: f.userId ? short(f.userId.name) : "Learner", text: clip(f.question || f.answer || f.note, 110), reason: clip(f.note, 40) || FLAG_LABEL[f.kind], kind: f.kind, ago: ago(f.createdAt) })),
    controls: controls(req),
    budget: { dailyInr: budget, monthSpendInr: inr(monthUsd[0]?.usd || 0), monthlyInr: flagsLib.flags.budget.monthlyInr },
    limits: { freeChat: platform.freeLimits.chat, proChat: platform.proLimits.chat },
  });
}));

// ---------- conversations (A.11.1) ----------
const RANGE = { today: () => dayStartIST(), week: () => new Date(Date.now() - 7 * DAY), month: () => new Date(Date.now() - 30 * DAY), all: () => new Date(0) };
async function conversationItems(q = {}) {
  const since = (RANGE[q.date] || RANGE.today)();
  const [convs, rates] = await Promise.all([
    q.feature === "doubt" ? [] : Conversation.find({ updatedAt: { $gte: since } }).sort("-updatedAt").limit(400).populate("userId", "name").lean(),
    q.feature === "ask" ? [] : Feedback.find({ kind: { $in: ["helpful", "not_helpful"] }, createdAt: { $gte: since } }).sort("-createdAt").limit(400).populate("userId", "name").lean(),
  ]);
  let items = [
    ...convs.map((c) => { const first = (c.messages || []).find((m) => m.role === "user"); return { id: `c_${c._id}`, feature: "ask", featureLabel: "Ask AI", learner: c.userId ? short(c.userId.name) : "Learner", full: c.userId?.name || "", topic: clip(c.title, 40), text: clip(first?.content || c.title, 160), messages: (c.messages || []).length, rating: null, at: c.updatedAt }; }),
    ...rates.map((f) => ({ id: `f_${f._id}`, feature: "doubt", featureLabel: "Doubt chat", learner: f.userId ? short(f.userId.name) : "Learner", full: f.userId?.name || "", topic: "", text: clip(f.question || f.answer, 160), messages: 2, rating: f.kind, at: f.createdAt })),
  ];
  const needle = String(q.q || "").trim().toLowerCase();
  if (needle) items = items.filter((i) => `${i.full} ${i.text} ${i.topic}`.toLowerCase().includes(needle));
  if (["helpful", "not_helpful"].includes(q.rating)) items = items.filter((i) => i.rating === q.rating);
  return items.sort((a, b) => new Date(b.at) - new Date(a.at));
}
router.get("/ai/conversations", need("ai_settings"), wrap(async (req, res) => {
  const { limit, page, skip } = paging(req.query, { max: 50, def: 8 });
  const items = await conversationItems(req.query);
  const start = dayStartIST(), now = Date.now();
  const [chatNow, rated, flagged, a, b] = await Promise.all([
    UsageLog.countDocuments({ createdAt: { $gte: start }, feature: { $in: CHAT } }),
    Feedback.aggregate([{ $match: { kind: { $in: ["helpful", "not_helpful"] }, createdAt: { $gte: new Date(now - 30 * DAY) } } }, { $group: { _id: "$kind", n: { $sum: 1 } } }]),
    Feedback.countDocuments(flaggedBase),
    Conversation.aggregate([{ $match: { updatedAt: { $gte: new Date(now - 7 * DAY) } } }, { $group: { _id: null, avg: { $avg: { $size: "$messages" } } } }]),
    Conversation.aggregate([{ $match: { updatedAt: { $gte: new Date(now - 14 * DAY), $lt: new Date(now - 7 * DAY) } } }, { $group: { _id: null, avg: { $avg: { $size: "$messages" } } } }]),
  ]);
  const good = rated.find((r) => r._id === "helpful")?.n || 0, bad = rated.find((r) => r._id === "not_helpful")?.n || 0;
  const r1 = (x) => (x ? Math.round((x / 2) * 10) / 10 : null);     // a "message" here is a learner question and its reply
  res.json({
    success: true, total: items.length, page, pages: Math.max(1, Math.ceil(items.length / limit)), limit,
    kpis: { conversationsToday: chatNow, helpfulPct: good + bad ? Math.round((good / (good + bad)) * 1000) / 10 : null, rated: good + bad, flagged, avgMessages: r1(a[0]?.avg), prevAvgMessages: r1(b[0]?.avg) },
    items: items.slice(skip, skip + limit).map(({ full, ...i }) => ({ ...i, ago: ago(i.at) })),
  });
}));
router.get("/ai/conversations-export", need("ai_settings"), wrap(async (req, res) => {
  const items = (await conversationItems(req.query)).slice(0, 5000);
  await audit(req, "ai.export", { targetType: "ai", targetLabel: `${items.length} conversations` });
  res.setHeader("Content-Type", "application/vnd.ms-excel; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="ai-conversations-${new Date().toISOString().slice(0, 10)}.xls"`);
  res.send(toXls(items, [["When", "at"], ["Learner", "learner"], ["Feature", "featureLabel"], ["Question", "text"], ["Messages", "messages"], ["Rating", (r) => (r.rating === "helpful" ? "Helpful" : r.rating === "not_helpful" ? "Not helpful" : "")]], "Conversations"));
}));
router.get("/ai/conversations/:id", need("ai_settings"), wrap(async (req, res) => {
  const [kind, id] = String(req.params.id).split("_");
  if (!okId(id)) return res.status(404).json({ success: false, message: "Conversation not found" });
  if (kind === "c") {
    const c = await Conversation.findById(id).populate("userId", "name").lean();
    if (!c) return res.status(404).json({ success: false, message: "Conversation not found" });
    return res.json({ success: true, learner: c.userId ? short(c.userId.name) : "Learner", title: c.title || "Ask AI chat", messages: (c.messages || []).map((m) => ({ role: m.role === "user" ? "learner" : "ai", text: m.content, at: m.at })) });
  }
  const f = await Feedback.findById(id).populate("userId", "name").lean();
  if (!f) return res.status(404).json({ success: false, message: "Conversation not found" });
  res.json({ success: true, learner: f.userId ? short(f.userId.name) : "Learner", title: "Doubt chat", messages: [{ role: "learner", text: f.question || "", at: f.createdAt }, { role: "ai", text: f.answer || "", at: f.createdAt }].filter((m) => m.text) });
}));

// ---------- flagged answers (A.11.2) and the review screen (A.11.6) ----------
router.get("/ai/flagged", need("ai_settings"), wrap(async (req, res) => {
  const { limit, page, skip } = paging(req.query, { max: 50, def: 20 });
  const kind = req.query.reason === "report" ? "report_answer" : req.query.reason === "thumbs" ? "not_helpful" : null;
  const where = { ...flaggedBase, ...(kind && { kind }) };
  const now = Date.now();
  const [rows, total, all, reports, thumbs, oldest, fixed, reported7, reviewed] = await Promise.all([
    Feedback.find(where).sort("-createdAt").skip(skip).limit(limit).populate("userId", "name").lean(),
    Feedback.countDocuments(where), Feedback.countDocuments(flaggedBase),
    Feedback.countDocuments({ ...flaggedBase, kind: "report_answer" }), Feedback.countDocuments({ ...flaggedBase, kind: "not_helpful" }),
    Feedback.findOne(flaggedBase).sort("createdAt").select("createdAt").lean(),
    Feedback.countDocuments({ kind: { $in: FLAG_KINDS }, resolution: "corrected", resolvedAt: { $gte: new Date(now - 7 * DAY) } }),
    Feedback.countDocuments({ kind: "report_answer", createdAt: { $gte: new Date(now - 7 * DAY) } }),
    Feedback.find({ kind: { $in: FLAG_KINDS }, status: "resolved", resolvedAt: { $gte: new Date(now - 30 * DAY) } }).select("createdAt resolvedAt").lean(),
  ]);
  const mins = reviewed.map((r) => (new Date(r.resolvedAt) - new Date(r.createdAt)) / 60000).filter((m) => m >= 0);
  res.json({
    success: true, total, page, pages: Math.max(1, Math.ceil(total / limit)), counts: { all, report: reports, thumbs },
    kpis: { awaiting: all, oldestWaiting: oldest ? ago(oldest.createdAt) : null, fixedThisWeek: fixed, reported7d: reported7, avgReviewMin: mins.length ? Math.round(mins.reduce((a, b) => a + b, 0) / mins.length) : null },
    items: rows.map((f) => ({ id: f._id, learner: f.userId ? short(f.userId.name) : "Learner", text: clip(f.question || f.answer, 140), reason: clip(f.note, 40) || FLAG_LABEL[f.kind], kind: f.kind, ago: ago(f.createdAt), at: f.createdAt })),
    canDecide: allows(req.perms, "reports", "approve"),
  });
}));
router.get("/ai/flagged/:id", need("ai_settings"), wrap(async (req, res) => {
  if (!okId(req.params.id)) return res.status(404).json({ success: false, message: "Not found" });
  const f = await Feedback.findOne({ _id: req.params.id, kind: { $in: FLAG_KINDS } }).populate("userId", "name").populate("resolvedBy", "name").lean();
  if (!f) return res.status(404).json({ success: false, message: "That flagged answer was not found." });
  res.json({
    success: true, canDecide: allows(req.perms, "reports", "approve"),
    flag: { id: f._id, learner: f.userId ? f.userId.name : "Learner", question: f.question || "", answer: f.answer || "", reason: clip(f.note, 200) || FLAG_LABEL[f.kind], kind: f.kind, flaggedBy: `Learner · ${f.kind === "not_helpful" ? "thumbs-down" : "reported"}`,
      at: f.createdAt, waiting: ago(f.createdAt), status: f.status, resolution: f.resolution || "", correction: f.correction || "", decidedBy: f.resolvedBy?.name || "", decidedAt: f.resolvedAt || null },
  });
}));
router.post("/ai/flagged/:id/decision", need("reports", "approve"), wrap(async (req, res) => {
  if (!okId(req.params.id)) return res.status(404).json({ success: false, message: "Not found" });
  const action = req.body.action, correction = String(req.body.correction || "").trim().slice(0, 2000);
  const resolution = { publish: "corrected", original: "original_ok", dismiss: "dismissed" }[action];
  if (!resolution) return res.status(400).json({ success: false, message: "Choose a decision." });
  if (action === "publish" && correction.length < 3) return res.status(400).json({ success: false, message: "Write the corrected answer first." });
  const f = await Feedback.findOneAndUpdate({ _id: req.params.id, kind: { $in: FLAG_KINDS }, status: "new" }, { $set: { status: "resolved", resolution, resolvedBy: req.user.id, resolvedAt: new Date(), ...(action === "publish" && { correction }) } }, { new: true });
  if (!f) return res.status(409).json({ success: false, message: "Someone already decided this one, or it no longer exists." });
  if (action === "publish" && f.userId) await Notification.create({ userId: f.userId, type: "achievement", title: "We corrected an AI answer", body: clip(correction, 280), data: { feedbackId: f._id } });
  await audit(req, "ai.flag_decision", { targetType: "feedback", targetId: f._id, targetLabel: clip(f.question || f.answer, 60), detail: { decision: resolution } });
  res.json({ success: true, resolution });
}));

// ---------- model & budget (A.11.4) ----------
async function modelView(req) {
  const start = dayStartIST();
  const [byFeature, today, month] = await Promise.all([
    UsageLog.aggregate([{ $match: { createdAt: { $gte: start } } }, { $group: { _id: "$feature", usd: { $sum: "$costUsd" } } }, { $sort: { usd: -1 } }]),
    UsageLog.aggregate([{ $match: { createdAt: { $gte: start } } }, { $group: { _id: null, usd: { $sum: "$costUsd" } } }]),
    UsageLog.aggregate([{ $match: { createdAt: { $gte: monthStart() } } }, { $group: { _id: null, usd: { $sum: "$costUsd" } } }]),
  ]);
  const p = currentPlatform(), f = flagsLib.flags;
  return {
    success: true, canEdit: allows(req.perms, "ai_settings", "edit"),
    models: flagsLib.MODELS.map(([id, label]) => ({ id, label })), styles: Object.entries(flagsLib.STYLES).map(([id, label]) => ({ id, label })), lengths: Object.entries(flagsLib.LENGTHS).map(([id, v]) => ({ id, label: v[0] })),
    serverModel: process.env.OPENAI_MODEL || "gpt-4o-mini", model: { ...f.model },
    spend: { todayInr: inr(today[0]?.usd || 0), byFeature: byFeature.map((x) => ({ key: x._id, label: FEATURE[x._id]?.[0] || x._id || "Other", icon: FEATURE[x._id]?.[1] || "zap", costInr: inr(x.usd) })) },
    budget: { dailyInr: dailyBudgetInr() || 0, monthSpendInr: inr(month[0]?.usd || 0), monthlyInr: f.budget.monthlyInr, autoPause: f.budget.autoPause },
    limits: { freeChat: p.freeLimits.chat, proChat: p.proLimits.chat },
  };
}
router.get("/ai/model", need("ai_settings"), wrap(async (req, res) => res.json(await modelView(req))));
router.patch("/ai/model", need("ai_settings", "edit"), wrap(async (req, res) => {
  const before = flagsLib.snapshot();
  const { values, error } = flagsLib.clean({ model: req.body.model, budget: req.body.budget }, before);
  if (error) return res.status(400).json({ success: false, message: error });
  const platBody = {};
  if (req.body.dailyBudgetInr !== undefined) platBody.aiBudgetInr = req.body.dailyBudgetInr;
  if (req.body.freeChat !== undefined) platBody.freeLimits = { chat: req.body.freeChat };
  if (req.body.proChat !== undefined) platBody.proLimits = { chat: req.body.proChat };
  if (Object.keys(platBody).length) {
    const p = cleanPlatform(platBody, currentPlatform());
    if (p.error) return res.status(400).json({ success: false, message: p.error });
    await savePlatform(p.values, req.user.id);
  }
  await flagsLib.save(values, req.user.id);
  await audit(req, "ai.model", { targetType: "settings", targetLabel: "Mastishq AI model & budget", detail: { model: values.model, budget: values.budget } });
  res.json(await modelView(req));
}));

// ---------- prompt library (A.11.5) ----------
const latest = (p) => (p.versions || []).reduce((m, v) => Math.max(m, v.n), 0);
const statusOf = (p) => { const vs = p.versions || []; if (vs.some((v) => v.status === "live")) return "live"; if (vs.length && vs.every((v) => v.status === "retired" || v.status === "old")) return vs.some((v) => v.status === "retired") ? "retired" : "draft"; return "draft"; };
const promptRow = (p) => {
  const vs = p.versions || [], top = vs.slice().sort((a, b) => b.n - a.n)[0], live = vs.find((v) => v.status === "live"), st = statusOf(p);
  const shown = st === "live" ? live : top;
  return { id: p._id, name: p.name, feature: p.feature, featureLabel: prompts.FEATURES[p.feature], description: p.description || "", version: shown?.n || 0, status: st, hasDraft: vs.some((v) => v.status === "draft") && st === "live", summary: clip(shown?.text, 120), editedAt: shown?.at || p.updatedAt, by: shown?.by || "" };
};
router.get("/ai/prompts", need("ai_settings"), wrap(async (req, res) => {
  const rows = (await Prompt.find().sort("-updatedAt").lean()).map(promptRow);
  res.json({ success: true, features: prompts.FEATURES, prompts: rows, canEdit: allows(req.perms, "ai_settings", "edit"), counts: Object.fromEntries(Object.keys(prompts.FEATURES).map((k) => [k, rows.filter((r) => r.feature === k).length])) });
}));
router.get("/ai/prompts/:id", need("ai_settings"), wrap(async (req, res) => {
  if (!okId(req.params.id)) return res.status(404).json({ success: false, message: "Prompt not found" });
  const p = await Prompt.findById(req.params.id).lean();
  if (!p) return res.status(404).json({ success: false, message: "Prompt not found" });
  res.json({ success: true, prompt: { ...promptRow(p), versions: (p.versions || []).slice().sort((a, b) => b.n - a.n), draftText: (p.versions || []).find((v) => v.status === "draft")?.text || "", liveText: (p.versions || []).find((v) => v.status === "live")?.text || "" }, canEdit: allows(req.perms, "ai_settings", "edit") });
}));
const cleanPrompt = (b) => {
  const name = String(b.name || "").replace(/\s+/g, " ").trim(), text = String(b.text ?? "").trim();
  if (name.length < 3 || name.length > 60) return { error: "The name must be 3 to 60 characters." };
  if (!prompts.FEATURES[b.feature]) return { error: "Choose which feature this prompt is for." };
  if (text.length < 10 || text.length > 4000) return { error: "The instructions must be 10 to 4000 characters." };
  return { values: { name, feature: b.feature, description: String(b.description || "").replace(/\s+/g, " ").trim().slice(0, 140), text } };
};
router.post("/ai/prompts", need("ai_settings", "edit"), wrap(async (req, res) => {
  const { values, error } = cleanPrompt(req.body);
  if (error) return res.status(400).json({ success: false, message: error });
  const by = (await User.findById(req.user.id).select("name").lean())?.name || "Admin";
  const p = await Prompt.create({ name: values.name, feature: values.feature, description: values.description, versions: [{ n: 1, text: values.text, status: "draft", by }] });
  await audit(req, "ai.prompt", { targetType: "prompt", targetId: p._id, targetLabel: p.name, detail: { action: "created" } });
  res.status(201).json({ success: true, id: p._id });
}));
router.patch("/ai/prompts/:id", need("ai_settings", "edit"), wrap(async (req, res) => {
  if (!okId(req.params.id)) return res.status(404).json({ success: false, message: "Prompt not found" });
  const p = await Prompt.findById(req.params.id);
  if (!p) return res.status(404).json({ success: false, message: "Prompt not found" });
  const by = (await User.findById(req.user.id).select("name").lean())?.name || "Admin";
  const action = req.body.action, vs = p.versions;
  const text = req.body.text === undefined ? null : String(req.body.text).trim();
  if (text !== null && (text.length < 10 || text.length > 4000)) return res.status(400).json({ success: false, message: "The instructions must be 10 to 4000 characters." });
  if (req.body.name !== undefined) { const n = String(req.body.name).replace(/\s+/g, " ").trim(); if (n.length < 3 || n.length > 60) return res.status(400).json({ success: false, message: "The name must be 3 to 60 characters." }); p.name = n; }
  if (req.body.description !== undefined) p.description = String(req.body.description).replace(/\s+/g, " ").trim().slice(0, 140);
  const draft = () => vs.find((v) => v.status === "draft");
  if (action === "save") {
    if (text === null) return res.status(400).json({ success: false, message: "Write the instructions first." });
    const d = draft(); if (d) { d.text = text; d.by = by; d.at = new Date(); } else vs.push({ n: latest(p) + 1, text, status: "draft", by, at: new Date() });
  } else if (action === "publish") {
    if (text !== null) { const d = draft(); if (d) { d.text = text; d.by = by; d.at = new Date(); } else vs.push({ n: latest(p) + 1, text, status: "draft", by, at: new Date() }); }
    const d = draft();
    if (!d) return res.status(400).json({ success: false, message: "There is no draft to publish." });
    vs.forEach((v) => { if (v.status === "live") v.status = "old"; });
    d.status = "live"; d.by = by; d.at = new Date();
  } else if (action === "retire") { vs.forEach((v) => { if (v.status === "live") v.status = "retired"; }); }
  else if (action === "restore") {
    const v = vs.find((x) => x.n === Number(req.body.version));
    if (!v) return res.status(404).json({ success: false, message: "That version was not found." });
    const d = draft(); if (d) { d.text = v.text; d.by = by; d.at = new Date(); } else vs.push({ n: latest(p) + 1, text: v.text, status: "draft", by, at: new Date() });
  } else if (action !== undefined && action !== "details") return res.status(400).json({ success: false, message: "Choose an action." });
  p.markModified("versions");
  await p.save(); await prompts.refresh();
  await audit(req, "ai.prompt", { targetType: "prompt", targetId: p._id, targetLabel: p.name, detail: { action: action || "details" } });
  res.json({ success: true });
}));

module.exports = router;
