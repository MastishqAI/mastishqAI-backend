// AI usage: cost estimates, per-call logging and the daily limits that keep OpenAI spend under control.
const { UsageLog, AiQuota, User } = require("../models");
const { isPro } = require("./billing");
const { flags, isPaused } = require("./flags");
const { dailyBudgetInr, usdToInr } = require("./admin");

// today's AI spend in US$, kept in memory (rebuilt from the log after a restart) so "pause at 100% of the daily budget" is cheap to check
let spend = { day: "", usd: 0, loaded: false };
const todayKey = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
async function spendToday() {
  const d = todayKey();
  if (spend.day !== d || !spend.loaded) {
    const start = new Date(new Date(`${d}T00:00:00+05:30`).getTime());
    const r = await UsageLog.aggregate([{ $match: { createdAt: { $gte: start } } }, { $group: { _id: null, usd: { $sum: "$costUsd" } } }]).catch(() => []);
    spend = { day: d, usd: r[0]?.usd || 0, loaded: true };
  }
  return spend.usd;
}
// has today's spend reached the daily budget, with "pause AI automatically at 100%" on?
async function overBudget() {
  if (!flags.budget.autoPause) return false;
  const budget = dailyBudgetInr();
  if (!budget) return false;
  return (await spendToday()) * usdToInr() >= budget;
}

// ESTIMATED US$ per 1M tokens (input / output). These are approximations: check OpenAI's pricing page and
// override with the OPENAI_PRICES env var, e.g. {"gpt-4o-mini":[0.15,0.6]}.
const PRICES = {
  "gpt-4o-mini": [0.15, 0.6],
  "gpt-4o": [2.5, 10],
  "gpt-4.1": [2, 8],
  "gpt-4.1-mini": [0.4, 1.6],
  "gpt-4.1-nano": [0.1, 0.4],
  "text-embedding-3-small": [0.02, 0],
  ...(() => { try { return JSON.parse(process.env.OPENAI_PRICES || "{}"); } catch { return {}; } })(),
};
const SEARCH_USD = Number(process.env.OPENAI_SEARCH_USD) || 0.025;   // per web search (approx.)

function estimateCost(model, inputTokens = 0, outputTokens = 0, searches = 0) {
  const [pin, pout] = PRICES[model] || PRICES["gpt-4o-mini"];
  return (inputTokens * pin + outputTokens * pout) / 1e6 + searches * SEARCH_USD;
}

// OpenAI returns usage in two shapes (chat completions / responses API)
const tokensOf = (u = {}) => ({ input: u.prompt_tokens ?? u.input_tokens ?? 0, output: u.completion_tokens ?? u.output_tokens ?? 0 });

// fire-and-forget: logging must never slow down or break a learner's request
function record(meter, model, usage, searches = 0, ms = 0) {
  if (!meter?.userId) return;
  const t = tokensOf(usage);
  const usd = Number(estimateCost(model, t.input, t.output, searches).toFixed(6));
  if (spend.loaded && spend.day === todayKey()) spend.usd += usd;
  UsageLog.create({
    userId: meter.userId, feature: meter.feature, model,
    inputTokens: t.input, outputTokens: t.output, searches, ms: Math.max(0, Math.round(ms || 0)),
    costUsd: Number(estimateCost(model, t.input, t.output, searches).toFixed(6)),
  }).catch((e) => console.error("usage log failed:", e.message));
}

// ---- daily limits (per learner, per day in Indian time). Free and Pro each have their own numbers, set by an admin in Settings. ----
// 0 means "not included in this plan". The defaults below apply until an admin saves different numbers.
const LIMITS = {
  free: {
    questions: Number(process.env.AI_LIMIT_QUESTIONS ?? 20),  // quiz questions generated per day (an easy quiz is 10, medium 20, hard 40)
    chat: Number(process.env.AI_LIMIT_CHAT ?? 10),            // AI tutor / Ask why / similar-question messages per day
    search: Number(process.env.AI_LIMIT_SEARCH ?? 0),         // answers that use paid web search per day
    upload: Number(process.env.AI_LIMIT_UPLOAD ?? 1),         // study files / scans read per day (each is an OpenAI read)
  },
  pro: {
    questions: Number(process.env.PRO_LIMIT_QUESTIONS ?? 60),
    chat: Number(process.env.PRO_LIMIT_CHAT ?? 30),
    search: Number(process.env.PRO_LIMIT_SEARCH ?? 0),
    upload: Number(process.env.PRO_LIMIT_UPLOAD ?? 3),
  },
};
const KEYS = ["questions", "chat", "search", "upload"];
const limitFor = (key, pro) => Number((pro ? LIMITS.pro : LIMITS.free)[key]) || 0;
const dayKey = (now = Date.now()) => new Date(now + 5.5 * 3600e3).toISOString().slice(0, 10);

// Take `units` of today's allowance (1 chat, 20 questions...). Counts first, then checks, so two requests at once can't both slip past the limit.
async function consume(user, key, units = 1, now = Date.now()) {
  if (user?.role === "admin") {                  // admins are never blocked, but their use is still counted so the Usage box and the AI cost cards are right
    const doc = await AiQuota.findOneAndUpdate({ userId: user.id, day: dayKey(now) }, { $inc: { [key]: units } }, { upsert: true, new: true }).catch(() => null);
    return { ok: true, limit: null, used: doc?.[key] ?? units };
  }
  if ((isPaused() || (key !== "questions" && (await overBudget()))) && key !== "questions") return { ok: false, limit: 0, used: 0, remaining: 0, units, paused: true };   // an admin paused Ask AI for everyone
  const u = await User.findById(user.id).select("plan planExpiresAt aiBlocked").lean();
  if (u?.aiBlocked && key !== "questions") return { ok: false, limit: 0, used: 0, remaining: 0, units, blocked: true };   // an admin switched AI off for this learner
  const limit = limitFor(key, isPro(u, now));
  if (limit <= 0) return { ok: false, limit: 0, used: 0, remaining: 0, units };
  const where = { userId: user.id, day: dayKey(now) };
  const doc = await AiQuota.findOneAndUpdate(where, { $inc: { [key]: units } }, { upsert: true, new: true });
  if (doc[key] > limit) {
    const before = doc[key] - units;
    await AiQuota.updateOne(where, { $inc: { [key]: -units } });
    if (key === "chat" && units === 1) {              // bonus chats from inviting friends
      const b = await User.findOneAndUpdate({ _id: user.id, bonusChats: { $gt: 0 } }, { $inc: { bonusChats: -1 } });
      if (b) return { ok: true, limit, used: limit, bonus: true };
    }
    return { ok: false, limit, used: Math.min(before, limit), remaining: Math.max(0, limit - before), units };
  }
  return { ok: true, limit, used: doc[key], remaining: limit - doc[key] };
}
// give units back (for example when generation failed and the learner got nothing)
const refund = (user, key, units = 1) => AiQuota.updateOne({ userId: user.id, day: dayKey() }, { $inc: { [key]: -units } }).catch(() => {});

const WHAT = { questions: ["question", "questions"], chat: ["AI message", "AI messages"], search: ["answer with web sources", "answers with web sources"], upload: ["file or scan", "files and scans"] };
function limitMessage(key, r) {
  const o = typeof r === "number" ? { limit: r } : r || {};
  const name = WHAT[key][o.limit === 1 ? 0 : 1];
  if (o.paused) return "AI is resting for a little while and will be back soon. Your daily allowance is not used.";
  if (o.blocked) return "Mastishq AI is switched off for your account. Please contact support if you think this is a mistake.";
  if (!o.limit) return `${WHAT[key][1][0].toUpperCase()}${WHAT[key][1].slice(1)} are not included in your plan.`;
  if (key === "questions" && o.units > 1 && o.remaining > 0) return `This quiz needs ${o.units} questions but you only have ${o.remaining} left today (daily limit ${o.limit}). It resets at midnight (India time).`;
  return `You've used today's limit of ${o.limit} ${name}. It resets at midnight (India time).`;
}

// What the learner has used today against their limits (the "Usage" box)
async function snapshot(user) {
  const u = await User.findById(user.id).select("plan planExpiresAt bonusChats role").lean();
  const pro = isPro(u);
  const doc = (await AiQuota.findOne({ userId: user.id, day: dayKey() }).lean()) || {};
  const unlimited = u?.role === "admin";               // admin accounts have no daily limits, but their use is shown
  const row = (k) => { const limit = unlimited ? 0 : limitFor(k, pro); return { used: unlimited ? doc[k] || 0 : Math.min(doc[k] || 0, limit), limit }; };
  return { pro, questions: row("questions"), chat: row("chat"), search: row("search"), upload: row("upload"), bonusChats: u?.bonusChats || 0, unlimited };
}

module.exports = { snapshot, PRICES, LIMITS, KEYS, limitFor, estimateCost, tokensOf, record, dayKey, consume, refund, limitMessage };
