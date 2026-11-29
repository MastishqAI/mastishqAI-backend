// Platform settings that an admin can change without a redeploy: the Pro price, the free and Pro daily limits, AI budget and the subject list.
// They are saved in the Setting collection and copied onto the live config objects (PLAN, LIMITS) when saved and at start-up.
const { Setting, User } = require("../models");
const { PLAN } = require("./billing");
const usage = require("./usage");
const adminCfg = require("./admin").cfg;

const DEFAULT_SUBJECTS = [
  "Mathematics", "Physics", "Chemistry", "Biology", "English", "Hindi",
  "History", "Geography", "Political Science", "Economics", "Accountancy",
  "Computer Science", "Business Studies", "Environmental Science", "Sanskrit",
  "Psychology", "Sociology", "Physical Education", "Art & Design", "Music",
  "Statistics", "Legal Studies", "Entrepreneurship", "Information Practices",
];

const KEYS = usage.KEYS;                                   // questions, chat, search, upload
const int = (v) => (Number.isInteger(Number(v)) && String(v).trim() !== "" ? Number(v) : NaN);
const num = (v) => (String(v).trim() === "" ? NaN : Number(v));

// What is live right now (used to fill the Settings form)
function currentPlatform() {
  return {
    priceInr: PLAN.amountPaise / 100, listPriceInr: PLAN.listPricePaise / 100,
    freeLimits: { ...usage.LIMITS.free }, proLimits: { ...usage.LIMITS.pro },
    aiBudgetInr: adminCfg.budgetInr ?? (Number(process.env.AI_DAILY_BUDGET_INR) || 0), usdInr: adminCfg.usdInr ?? (Number(process.env.USD_INR) || 93),
  };
}

// Checks the form. Returns { values } (a full, valid set) or { error }.
function cleanPlatform(body = {}, base = currentPlatform()) {
  const v = { ...base, freeLimits: { ...base.freeLimits }, proLimits: { ...base.proLimits } };
  const set = (apply, raw, parse, ok, msg) => {
    if (raw === undefined) return null;
    const n = parse(raw);
    if (!ok(n)) return msg;
    apply(n);
    return null;
  };
  const errors = [
    set((n) => { v.priceInr = n; }, body.priceInr, num, (n) => n >= 1 && n <= 100000, "The monthly price must be between ₹1 and ₹1,00,000."),
    set((n) => { v.listPriceInr = n; }, body.listPriceInr, num, (n) => n >= 0 && n <= 1000000, "The struck-out price must be 0 (hidden) or more."),
    set((n) => { v.aiBudgetInr = n; }, body.aiBudgetInr, num, (n) => n >= 0 && n <= 10000000, "Daily AI budget must be 0 (none) or more."),
    set((n) => { v.usdInr = n; }, body.usdInr, num, (n) => n >= 50 && n <= 200, "Rupees per US$ must be between 50 and 200."),
  ];
  for (const [field, label] of [["freeLimits", "Free"], ["proLimits", "Pro"]]) {
    for (const k of KEYS) errors.push(set((n) => { v[field][k] = n; }, body[field]?.[k], int, (n) => n >= 0 && n <= 5000, `${label} ${k} limit must be a whole number from 0 (not included) to 5000.`));
  }
  const err = errors.find(Boolean);
  if (err) return { error: err };
  if (v.listPriceInr && v.listPriceInr <= v.priceInr) return { error: "The struck-out price must be higher than the monthly price, or 0 to hide it." };
  for (const k of KEYS) if (Number(v.proLimits[k]) < Number(v.freeLimits[k])) return { error: `Pro ${k} limit must be at least the free limit.` };
  return { values: v };
}

function applyPlatform(v) {
  PLAN.amountPaise = Math.round(v.priceInr * 100);
  PLAN.listPricePaise = Math.round((v.listPriceInr || 0) * 100);
  Object.assign(usage.LIMITS.free, v.freeLimits);
  Object.assign(usage.LIMITS.pro, v.proLimits);
  adminCfg.budgetInr = v.aiBudgetInr || null;
  adminCfg.usdInr = v.usdInr || null;
}

async function loadAll() {
  const row = await Setting.findOne({ key: "platform" }).lean();
  // values saved by the older one-time-pass version (no freeLimits) are ignored, so the new monthly defaults apply
  if (row?.value?.freeLimits && row?.value?.proLimits) {
    const { values } = cleanPlatform(row.value);
    if (values) applyPlatform(values);
  }
}

async function savePlatform(values, userId) {
  await Setting.updateOne({ key: "platform" }, { $set: { value: values, updatedBy: userId } }, { upsert: true });
  applyPlatform(values);
}

// What the daily limits could cost, so an admin can see whether the price covers them. Rough list-price estimates in US$.
const UNIT_USD = { questions: 0.0005, chat: 0.0006, search: 0.026, upload: 0.008 };
const NET_SHARE = 0.8239;               // of a payment that is left after 18% GST, the Razorpay fee and GST on the fee
const TYPICAL_USE = 0.35;               // a typical learner uses about a third of the daily limit
function estimateCosts(p = currentPlatform()) {
  const fx = Number(p.usdInr) || 93;
  const perDay = (limits) => KEYS.reduce((sum, k) => sum + (Number(limits[k]) || 0) * UNIT_USD[k] * fx, 0);
  const net = Math.round(p.priceInr * NET_SHARE * 100) / 100;
  const proWorst = Math.round(perDay(p.proLimits) * 30 * 100) / 100;
  const freeWorst = Math.round(perDay(p.freeLimits) * 30 * 100) / 100;
  const proTypical = Math.round(proWorst * TYPICAL_USE * 100) / 100;
  return { netPerMonthInr: net, proWorstInr: proWorst, proTypicalInr: proTypical, freeWorstInr: freeWorst, freeTypicalInr: Math.round(freeWorst * TYPICAL_USE * 100) / 100,
    proMarginTypicalInr: Math.round((net - proTypical) * 100) / 100, proMarginWorstInr: Math.round((net - proWorst) * 100) / 100, typicalShare: TYPICAL_USE };
}

// subjects shown in onboarding
function cleanSubjects(list) {
  if (!Array.isArray(list)) return { error: "Subjects must be a list." };
  const seen = new Set(), out = [];
  for (const raw of list) {
    const s = String(raw || "").replace(/\s+/g, " ").trim();
    if (!s) continue;
    if (s.length < 2 || s.length > 40) return { error: `"${s.slice(0, 20)}…" must be 2 to 40 characters.` };
    if (seen.has(s.toLowerCase())) continue;
    seen.add(s.toLowerCase()); out.push(s);
  }
  if (out.length < 1) return { error: "Keep at least one subject." };
  if (out.length > 60) return { error: "At most 60 subjects." };
  return { subjects: out };
}
async function getSubjects() {
  const row = await Setting.findOne({ key: "subjects" }).lean();
  return Array.isArray(row?.value) && row.value.length ? row.value : DEFAULT_SUBJECTS;
}
const saveSubjects = (list, userId) => Setting.updateOne({ key: "subjects" }, { $set: { value: list, updatedBy: userId } }, { upsert: true });

// the owner is the one Super Admin who can transfer ownership; until chosen, the oldest Super Admin
async function getOwnerId() {
  const row = await Setting.findOne({ key: "ownerId" }).lean();
  if (row?.value) {
    const u = await User.findOne({ _id: row.value, role: "admin", adminRoleId: null }).select("_id").lean();
    if (u) return String(u._id);
  }
  const first = await User.findOne({ role: "admin", adminRoleId: null, status: { $ne: "suspended" } }).sort("createdAt").select("_id").lean();
  return first ? String(first._id) : null;
}
const setOwnerId = (id, userId) => Setting.updateOne({ key: "ownerId" }, { $set: { value: String(id), updatedBy: userId } }, { upsert: true });

module.exports = { DEFAULT_SUBJECTS, currentPlatform, cleanPlatform, applyPlatform, loadAll, savePlatform, estimateCosts, cleanSubjects, getSubjects, saveSubjects, getOwnerId, setOwnerId };
