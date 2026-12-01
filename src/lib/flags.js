// On/off switches an admin controls from the panel: maintenance mode, pausing sign-ups, pausing Ask AI, and the AI guardrails.
// Saved in the Setting collection, kept in memory so every request can check them without a database call.
const { Setting } = require("../models");

const DEFAULTS = {
  platformName: "Mastishq.ai", supportEmail: "",
  planName: "Pro", gstPercent: 18, proEnabled: true,       // the paid plan: its name, the GST inside its price, and whether it can be bought
  maintenance: false, maintenanceMessage: "",
  signupsPaused: false,
  aiPaused: false, aiPausedReason: "", aiPausedUntil: null,      // "Pause doubt chat": why, and until when (null = until resumed)
  blockedTopics: [],                                        // topics the AI politely declines
  model: { primary: "", fallback: "", style: "careful", length: "medium", fallbackWhenSlow: false },   // empty model = the server default
  budget: { monthlyInr: 0, autoPause: false },              // monthly cap shown on the AI page; autoPause stops AI chat when today's budget is used
  referral: { blockSameIp: false, blockDisposable: false, holdRewards: false },   // fraud checks on invite rewards, off until an admin turns them on
  defaultLanguage: "en",                                    // language new learners start with
  security: { idleMinutes: 0, maxSessionHours: 0, methods: { google: true, password: true }, lockAttempts: 0, lockMinutes: 15 },   // admin sign-in rules; 0 = off
  privacy: { chatDays: 0, quizYears: 3, graceDays: 7, deleteInactive: false, marketingConsent: true, parental: true, cookieBanner: true, grievanceName: "", grievanceEmail: "" },   // 0 chatDays = keep chats forever
  integrations: { ga4Id: "" },                              // Google Analytics 4 measurement ID, connected from Settings > Integrations
  guardrails: { syllabus: false, medium: false, sources: false, offTopic: false },       // off by default so the AI behaves exactly as before until an admin turns them on
};
const clone = (o) => JSON.parse(JSON.stringify(o));
const flags = clone(DEFAULTS);

// what an admin can choose on the Model & budget tab
const MODELS = [["gpt-4o-mini", "Mastishq Tutor · fast"], ["gpt-4.1-mini", "Mastishq Tutor · standard"], ["gpt-4.1", "Mastishq Tutor · advanced"], ["gpt-4o", "Mastishq Tutor · premium"]];
const STYLES = { careful: "Careful · syllabus first", quick: "Quick · short and direct", friendly: "Friendly · encouraging tone" };
const LENGTHS = { short: ["Short · about 120 words", 120, 260], medium: ["Medium · about 250 words", 250, 520], long: ["Long · about 450 words", 450, 900] };

const bool = (v) => v === true || v === "true";
const str = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

// Checks a (partial) change. Returns { values } with the full new set, or { error }.
function clean(body = {}, base = flags) {
  const v = { ...clone(DEFAULTS), ...clone(base), guardrails: { ...DEFAULTS.guardrails, ...base.guardrails }, referral: { ...DEFAULTS.referral, ...base.referral }, model: { ...DEFAULTS.model, ...base.model }, budget: { ...DEFAULTS.budget, ...base.budget }, security: { ...DEFAULTS.security, ...base.security, methods: { ...DEFAULTS.security.methods, ...(base.security || {}).methods } }, privacy: { ...DEFAULTS.privacy, ...base.privacy }, integrations: { ...DEFAULTS.integrations, ...base.integrations } };
  if (body.platformName !== undefined) { v.platformName = str(body.platformName, 40); if (v.platformName.length < 2) return { error: "The platform name must be at least 2 characters." }; }
  if (body.supportEmail !== undefined) {
    v.supportEmail = str(body.supportEmail, 120).toLowerCase();
    if (v.supportEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.supportEmail)) return { error: "That support email does not look right." };
  }
  if (body.planName !== undefined) { v.planName = str(body.planName, 30); if (v.planName.length < 2) return { error: "The plan name must be at least 2 characters." }; }
  if (body.gstPercent !== undefined) { const g = Number(body.gstPercent); if (!(Number.isFinite(g) && g >= 0 && g <= 28)) return { error: "GST must be between 0% and 28%." }; v.gstPercent = Math.round(g * 100) / 100; }
  if (body.proEnabled !== undefined) v.proEnabled = bool(body.proEnabled);
  if (body.maintenance !== undefined) v.maintenance = bool(body.maintenance);
  if (body.maintenanceMessage !== undefined) v.maintenanceMessage = str(body.maintenanceMessage, 200);
  if (body.signupsPaused !== undefined) v.signupsPaused = bool(body.signupsPaused);
  if (body.aiPaused !== undefined) {
    v.aiPaused = bool(body.aiPaused);
    if (!v.aiPaused) { v.aiPausedReason = ""; v.aiPausedUntil = null; }
    else {
      v.aiPausedReason = str(body.aiPausedReason, 100);
      const h = body.aiPausedHours === undefined || body.aiPausedHours === "" || body.aiPausedHours === null ? 0 : Number(body.aiPausedHours);
      if (!(h >= 0 && h <= 24 * 30)) return { error: "Choose how long to pause for." };
      v.aiPausedUntil = h > 0 ? new Date(Date.now() + h * 3600e3).toISOString() : null;
    }
  }
  if (body.blockedTopics !== undefined) {
    if (!Array.isArray(body.blockedTopics) || body.blockedTopics.length > 20) return { error: "At most 20 blocked topics." };
    const seen = new Set(), out = [];
    for (const raw of body.blockedTopics) {
      const t = str(raw, 40);
      if (t.length < 2) return { error: "A blocked topic must be at least 2 characters." };
      if (!seen.has(t.toLowerCase())) { seen.add(t.toLowerCase()); out.push(t); }
    }
    v.blockedTopics = out;
  }
  if (body.model) {
    const m = body.model, ids = MODELS.map((x) => x[0]);
    for (const k of ["primary", "fallback"]) if (m[k] !== undefined) { if (m[k] !== "" && !ids.includes(m[k])) return { error: "Choose a model from the list." }; v.model[k] = m[k]; }
    if (m.style !== undefined) { if (!STYLES[m.style]) return { error: "Choose an answer style from the list." }; v.model.style = m.style; }
    if (m.length !== undefined) { if (!LENGTHS[m.length]) return { error: "Choose a maximum answer length from the list." }; v.model.length = m.length; }
    if (m.fallbackWhenSlow !== undefined) v.model.fallbackWhenSlow = bool(m.fallbackWhenSlow);
    if (v.model.fallbackWhenSlow && !v.model.fallback) return { error: "Choose a fallback model first." };
  }
  if (body.budget) {
    if (body.budget.monthlyInr !== undefined) { const n = Number(body.budget.monthlyInr); if (!(Number.isFinite(n) && n >= 0 && n <= 1e8)) return { error: "The monthly budget must be 0 (none) or more." }; v.budget.monthlyInr = n; }
    if (body.budget.autoPause !== undefined) v.budget.autoPause = bool(body.budget.autoPause);
  }
  if (body.defaultLanguage !== undefined) { if (!["en", "hi"].includes(body.defaultLanguage)) return { error: "Choose English or Hindi." }; v.defaultLanguage = body.defaultLanguage; }
  if (body.security) {
    const b = body.security, S = v.security;
    if (b.idleMinutes !== undefined) { const n = Number(b.idleMinutes); if (![0, 15, 30, 60, 120].includes(n)) return { error: "Choose a sign-out time from the list." }; S.idleMinutes = n; }
    if (b.maxSessionHours !== undefined) { const n = Number(b.maxSessionHours); if (![0, 4, 8, 12, 24, 72].includes(n)) return { error: "Choose a session length from the list." }; S.maxSessionHours = n; }
    if (b.methods) for (const k of ["google", "password"]) if (b.methods[k] !== undefined) S.methods[k] = bool(b.methods[k]);
    if (!S.methods.google && !S.methods.password) return { error: "Keep at least one sign-in method switched on." };
    if (b.lockAttempts !== undefined) { const n = Number(b.lockAttempts); if (![0, 3, 5, 10].includes(n)) return { error: "Choose the number of attempts from the list." }; S.lockAttempts = n; }
  }
  if (body.privacy) {
    const b = body.privacy, P = v.privacy;
    if (b.chatDays !== undefined) { const n = Number(b.chatDays); if (![0, 30, 90, 180, 365].includes(n)) return { error: "Choose how long to keep AI chats." }; P.chatDays = n; }
    if (b.quizYears !== undefined) { const n = Number(b.quizYears); if (![1, 2, 3, 5].includes(n)) return { error: "Choose how long to keep quiz attempts." }; P.quizYears = n; }
    if (b.graceDays !== undefined) { const n = Number(b.graceDays); if (![0, 7, 14, 30].includes(n)) return { error: "Choose a grace period from the list." }; P.graceDays = n; }
    for (const k of ["deleteInactive", "marketingConsent", "parental", "cookieBanner"]) if (b[k] !== undefined) P[k] = bool(b[k]);
    if (b.grievanceName !== undefined) P.grievanceName = str(b.grievanceName, 60);
    if (b.grievanceEmail !== undefined) { P.grievanceEmail = str(b.grievanceEmail, 120).toLowerCase(); if (P.grievanceEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(P.grievanceEmail)) return { error: "That grievance officer email does not look right." }; }
  }
  if (body.integrations && body.integrations.ga4Id !== undefined) {
    const id = String(body.integrations.ga4Id || "").trim().toUpperCase();
    if (id && !/^G-[A-Z0-9]{6,14}$/.test(id)) return { error: "A GA4 measurement ID looks like G-XXXXXXXXXX." };
    v.integrations.ga4Id = id;
  }
  if (body.guardrails) for (const k of Object.keys(DEFAULTS.guardrails)) if (body.guardrails[k] !== undefined) v.guardrails[k] = bool(body.guardrails[k]);
  if (body.referral) for (const k of Object.keys(DEFAULTS.referral)) if (body.referral[k] !== undefined) v.referral[k] = bool(body.referral[k]);
  return { values: v };
}

const snapshot = () => clone(flags);
const apply = (v) => { Object.assign(flags, clone(v), { guardrails: { ...DEFAULTS.guardrails, ...v.guardrails }, referral: { ...DEFAULTS.referral, ...v.referral }, model: { ...DEFAULTS.model, ...v.model }, budget: { ...DEFAULTS.budget, ...v.budget }, security: { ...DEFAULTS.security, ...v.security, methods: { ...DEFAULTS.security.methods, ...(v.security || {}).methods } }, privacy: { ...DEFAULTS.privacy, ...v.privacy }, integrations: { ...DEFAULTS.integrations, ...v.integrations }, blockedTopics: v.blockedTopics || [] }); };

// is Ask AI paused right now? (a timed pause ends by itself)
const isPaused = () => !!flags.aiPaused && (!flags.aiPausedUntil || new Date(flags.aiPausedUntil).getTime() > Date.now());
// the model to use, and the cap on how long answers may be
const activeModel = (envDefault) => flags.model.primary || envDefault;
const maxTokens = () => LENGTHS[flags.model.length]?.[2] || 520;

async function load() {
  const row = await Setting.findOne({ key: "flags" }).lean();
  if (row?.value) apply(clean(row.value, snapshot()).values || snapshot());
}
async function save(values, userId) {
  await Setting.updateOne({ key: "flags" }, { $set: { value: values, updatedBy: userId } }, { upsert: true });
  apply(values);
}

// extra rules added to the AI's instructions when an admin has turned a guardrail on
function guardrailText() {
  const g = flags.guardrails;
  const lines = [];
  if (g.syllabus) lines.push("Stay within the exam syllabus: if the question is not about studying or exam preparation, politely say you can only help with exam preparation and offer a related study topic.");
  if (g.medium) lines.push("Reply in the same language the learner wrote in (Hindi or English).");
  if (g.offTopic) lines.push("Politely refuse chit-chat and anything unrelated to exam preparation.");
  if (g.sources) lines.push("When you use a fact, say which syllabus chapter or past-year question it comes from.");
  if (flags.blockedTopics.length) lines.push(`Never discuss these topics: ${flags.blockedTopics.join(", ")}. If asked, politely decline and say you can only help with exam preparation.`);
  const st = { careful: "Be careful: stay close to the syllabus and check each step before answering.", quick: "Keep answers short and direct.", friendly: "Use a warm, encouraging tone." }[flags.model.style];
  if (st && flags.model.style !== "careful") lines.push(st);
  const len = LENGTHS[flags.model.length];
  if (len && flags.model.length !== "medium") lines.push(`Keep answers within about ${len[1]} words.`);
  return lines.length ? `\n\nHouse rules:\n- ${lines.join("\n- ")}` : "";
}

// While maintenance mode is on, learner traffic gets a friendly 503. Sign-in, the admin panel and payment webhooks keep working.
const OPEN = [/^\/api\/auth\b/, /^\/api\/admin\b/, /^\/api\/admin-invite\b/, /^\/api\/payments\/webhook\b/, /^\/health\b/];
function maintenanceGate(req, res, next) {
  if (!flags.maintenance || OPEN.some((rx) => rx.test(req.path)) || !req.path.startsWith("/api")) return next();
  res.status(503).json({ success: false, maintenance: true, message: flags.maintenanceMessage || "We'll be right back. Mastishq is being updated and will be available again shortly." });
}

module.exports = { flags, DEFAULTS, MODELS, STYLES, LENGTHS, clean, snapshot, load, save, guardrailText, maintenanceGate, isPaused, activeModel, maxTokens };
