// Points rules and level badges that an admin can change. Edits are saved as a DRAFT; learners see them only after "Publish changes".
// The live copy is kept in memory (and in the Setting collection) so every request can read it without a database call.
const { Setting } = require("../models");
const scoring = require("./scoring");

const DEFAULT_FROMS = [0, 400, 900, 1400, 2000, 2700, 3000, 3500, 3700, 4000];     // where each level starts (kept equal to LEVELS in xp.js; a test checks it)
const DEFAULTS = {
  points: { easy: 2, medium: 3, hard: 4, diagnostic: 50, firstStage: 20, mistakeFixed: 10, aiChat: 2, dailyGoal: 40, streak7: 100, referral: 200 },
  // the three newer rules are off until an admin turns them on, so publishing this update does not quietly change what learners earn
  active: { diagnostic: true, firstStage: true, mistakeFixed: true, aiChat: true, dailyGoal: false, streak7: false, referral: false },
  caps: { mistakeFixed: 0, aiChat: 0, referral: 10 },    // per day (referral: per month), 0 = no cap
  levels: DEFAULT_FROMS.slice(),
  hideSuspended: true,                                   // suspended and hidden learners are left off the leaderboard
  badges: [],                                            // custom badges: { id, name, afterLevel, icon }
};
const clone = (v) => JSON.parse(JSON.stringify(v));
const live = clone(DEFAULTS);

// what each row on the Points rules table is called, for the "unpublished changes" list
const LABEL = { dailyGoal: "Hit the daily goal", streak7: "7-day streak bonus", referral: "Successful referral", easy: "Correct answer · Easy", medium: "Correct answer · Medium", hard: "Correct answer · Hard", diagnostic: "Finish the diagnostic", firstStage: "Clear your first stage", mistakeFixed: "Fix a Mistake Bank item", aiChat: "Ask Mastishq AI" };
const BUILTIN_NAMES = ["rookie", "skilled", "expert", "mastermind", "legend", "king"];
const MAX_BADGES = 20, MAX_ICON = 400 * 1024;            // the icon is shrunk to 256 x 256 in the browser, so this is generous

const int = (v) => (String(v).trim() !== "" && Number.isInteger(Number(v)) ? Number(v) : NaN);

// Checks a (partial) change against `base`. Returns { values } with the full new set, or { error }.
function clean(body = {}, base = live) {
  const v = clone(base);
  if (body.points) for (const k of Object.keys(DEFAULTS.points)) {
    if (body.points[k] === undefined) continue;
    const n = int(body.points[k]);
    const lo = ["easy", "medium", "hard"].includes(k) ? 1 : 0;                  // a correct answer must always be worth something, or nothing could ever be passed
    if (!(n >= lo && n <= 1000)) return { error: `${LABEL[k]} must be a whole number from ${lo} to 1000.` };
    v.points[k] = n;
  }
  if (body.active) for (const k of Object.keys(DEFAULTS.active)) if (body.active[k] !== undefined) v.active[k] = body.active[k] === true || body.active[k] === "true";
  if (body.caps) for (const k of Object.keys(DEFAULTS.caps)) {
    if (body.caps[k] === undefined) continue;
    const n = int(body.caps[k]);
    if (!(n >= 0 && n <= 1000)) return { error: `The daily cap for ${LABEL[k]} must be 0 (no cap) to 1000.` };
    v.caps[k] = n;
  }
  if (body.levels !== undefined) {
    const f = Array.isArray(body.levels) ? body.levels.map(int) : [];
    if (f.length !== 10 || f.some((n) => !(n >= 0 && n <= 10000000))) return { error: "Give a starting number of points for each of the 10 levels." };
    if (f[0] !== 0) return { error: "Level 1 starts at 0 points." };
    for (let i = 1; i < 10; i++) if (f[i] <= f[i - 1]) return { error: `Level ${i + 1} must start at more points than level ${i}.` };
    v.levels = f;
  }
  if (body.hideSuspended !== undefined) v.hideSuspended = body.hideSuspended === true || body.hideSuspended === "true";
  if (body.badges !== undefined) {
    if (!Array.isArray(body.badges) || body.badges.length > MAX_BADGES) return { error: `At most ${MAX_BADGES} badges.` };
    const seen = new Set(BUILTIN_NAMES), out = [];
    for (const b of body.badges) {
      const name = String(b?.name || "").replace(/\s+/g, " ").trim();
      if (name.length < 2 || name.length > 30) return { error: "A badge name must be 2 to 30 characters." };
      if (seen.has(name.toLowerCase())) return { error: `There is already a badge called "${name}".` };
      seen.add(name.toLowerCase());
      const after = int(b.afterLevel);
      if (!(after >= 1 && after <= 10)) return { error: "Choose a level from 1 to 10 for the badge." };
      const icon = String(b.icon || "");
      if (!/^data:image\/(png|jpeg|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(icon)) return { error: "Add a PNG, JPG or SVG icon for the badge." };
      if (icon.length > MAX_ICON) return { error: "That icon is too large. Use an image up to 2 MB." };
      out.push({ id: String(b.id || `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24), name, afterLevel: after, icon });
    }
    v.badges = out;
  }
  return { values: v };
}

// copy a full set onto the running app: the per-answer marks feed straight into scoring
function apply(v) {
  Object.assign(live.points, v.points); Object.assign(live.active, v.active); Object.assign(live.caps, v.caps);
  live.hideSuspended = v.hideSuspended; live.badges = clone(v.badges || []);
  live.levels = (v.levels && v.levels.length === 10 ? v.levels : DEFAULT_FROMS).slice();
  require("./xp").setStarts(live.levels);                // where each level starts (loaded late on purpose: xp.js also reads this file)
  for (const k of ["easy", "medium", "hard"]) scoring.STAGES[k].pointsEach = live.points[k];
}

async function load() {
  const row = await Setting.findOne({ key: "gamification" }).lean();
  if (row?.value) { const { values } = clean(row.value, clone(DEFAULTS)); if (values) apply(values); }
}
const getDraft = async () => (await Setting.findOne({ key: "gamificationDraft" }).lean())?.value || null;
const saveDraft = (values, userId) => Setting.updateOne({ key: "gamificationDraft" }, { $set: { value: values, updatedBy: userId } }, { upsert: true });
const discardDraft = () => Setting.deleteOne({ key: "gamificationDraft" });
async function publish(values, userId) {
  await Setting.updateOne({ key: "gamification" }, { $set: { value: values, updatedBy: userId } }, { upsert: true });
  apply(values);
  await discardDraft();
}

// a plain-words list of what differs between the live and the draft set
function changes(a, b) {
  const out = [];
  for (const k of Object.keys(DEFAULTS.points)) if (a.points[k] !== b.points[k]) out.push({ key: k, text: `${LABEL[k]} points ${a.points[k]} → ${b.points[k]}` });
  for (const k of Object.keys(DEFAULTS.active)) if (a.active[k] !== b.active[k]) out.push({ key: k, text: `${LABEL[k]} turned ${b.active[k] ? "on" : "off"}` });
  for (const k of Object.keys(DEFAULTS.caps)) if (a.caps[k] !== b.caps[k]) out.push({ key: k, text: `${LABEL[k]} daily cap ${a.caps[k] || "none"} → ${b.caps[k] || "none"}` });
  if (JSON.stringify(a.levels) !== JSON.stringify(b.levels)) out.push({ key: "levels", text: "Level start points changed" });
  if (a.hideSuspended !== b.hideSuspended) out.push({ key: "hideSuspended", text: `Leaderboard ${b.hideSuspended ? "hides" : "shows"} suspended learners` });
  const ids = (x) => new Map(x.badges.map((bd) => [bd.id, bd]));
  const A = ids(a), B = ids(b);
  for (const [id, bd] of B) {
    if (!A.has(id)) out.push({ key: `badge:${id}`, text: `New badge "${bd.name}" at level ${bd.afterLevel}` });
    else { const o = A.get(id); if (o.name !== bd.name || o.afterLevel !== bd.afterLevel || o.icon !== bd.icon) out.push({ key: `badge:${id}`, text: `Badge "${o.name}" edited` }); }
  }
  for (const [id, bd] of A) if (!B.has(id)) out.push({ key: `badge:${id}`, text: `Badge "${bd.name}" deleted` });
  return out;
}

// ---- how the app uses the live numbers ----
const RULE_OF = { ai_ask: "aiChat", ai_chat: "aiChat", mistake_fixed: "mistakeFixed", daily_goal: "dailyGoal", streak_bonus: "streak7", referral: "referral" };
const CAP_WINDOW = { referral: "month" };               // every other cap counts per day     // XP event type -> rule

module.exports = { CAP_WINDOW, DEFAULT_FROMS, live, DEFAULTS, LABEL, clean, apply, load, getDraft, saveDraft, discardDraft, publish, changes, RULE_OF, clone };
