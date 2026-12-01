const { UserStats, XpEvent, User } = require("../models");
const gam = require("./gamification");

// Levels 1-10 (from the Figma "Points, levels and badges" screen): the points at which each level starts,
// and what it unlocks (shown as a label; these are not enforced anywhere).
const LEVELS = [
  { n: 1, from: 0, unlocks: "Topic quizzes" },
  { n: 2, from: 400, unlocks: "Weak-spot sets" },
  { n: 3, from: 900, unlocks: "Full mocks" },
  { n: 4, from: 1400, unlocks: "Hard PYQ sets" },
  { n: 5, from: 2000, unlocks: "Speed drills" },
  { n: 6, from: 2700, unlocks: "Mixed-subject mocks" },
  { n: 7, from: 3000, unlocks: "Speed drills" },
  { n: 8, from: 3500, unlocks: "Mixed-subject mocks" },
  { n: 9, from: 3700, unlocks: "King badge" },
  { n: 10, from: 4000, unlocks: "King badge" },
];
let STARTS = LEVELS.map((l) => l.from);
// the admin's published level thresholds (Gamification → Levels)
function setStarts(froms) { froms.forEach((f, i) => { if (LEVELS[i]) LEVELS[i].from = f; }); STARTS = LEVELS.map((l) => l.from); }
const LEVEL_NAMES = ["", "Beginner", "Learner", "Achiever", "Scholar", "Specialist", "Master", "Champion", "Legend", "Elite", "King"];   // same names the learner app shows

function levelInfo(points) {
  const level = Math.max(1, STARTS.filter((t) => points >= t).length);
  const start = STARTS[level - 1];
  const next = STARTS[level] ?? null;
  const pct = next ? Math.round(((points - start) / (next - start)) * 100) : 100;
  return { level, start, next, pct, toNext: next ? next - points : 0 };
}
const levelFor = (points) => levelInfo(points).level;

const today = () => new Date().toISOString().slice(0, 10);

// the marks for these actions, whether they count, and the daily cap come from the admin's published Points rules
async function applyRule(userId, type, xp) {
  const rule = gam.RULE_OF[type];
  if (!rule) return xp;
  if (!gam.live.active[rule]) return 0;
  const cap = gam.live.caps[rule];
  if (cap > 0) {
    const d = new Date(Date.now() + 5.5 * 3600e3); d.setUTCHours(0, 0, 0, 0);               // start of today, India time
    if (gam.CAP_WINDOW[rule] === "month") d.setUTCDate(1);                                   // or of this month
    const types = Object.keys(gam.RULE_OF).filter((t) => gam.RULE_OF[t] === rule);
    if ((await XpEvent.countDocuments({ userId, type: { $in: types }, createdAt: { $gte: new Date(d.getTime() - 5.5 * 3600e3) } })) >= cap) return 0;
  }
  return gam.live.points[rule];
}

async function awardXp(userId, type, xp, meta = {}) {
  xp = await applyRule(userId, type, xp);
  let stats = await UserStats.findOne({ userId });
  if (!stats) stats = new UserStats({ userId });

  const t = today();
  let streakBonus = false;
  if (stats.lastActiveDate !== t) {
    const y = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
    stats.currentStreak = stats.lastActiveDate === y ? stats.currentStreak + 1 : 1;
    stats.longestStreak = Math.max(stats.longestStreak, stats.currentStreak);
    stats.lastActiveDate = t;
    streakBonus = stats.currentStreak > 0 && stats.currentStreak % 7 === 0;               // every 7th day in a row
  }
  stats.totalXp += xp;
  stats.level = levelFor(stats.totalXp);
  await stats.save();
  if (xp) await XpEvent.create({ userId, type, xp, meta });
  if (streakBonus && type !== "streak_bonus") await awardXp(userId, "streak_bonus", 0, { streak: stats.currentStreak });   // pays only while the 7-day rule is on
  return stats;
}

// Counts questions answered today and pays the "hit the daily goal" points once a day (when that rule is on).
async function dailyGoal(userId, answeredNow) {
  if (!gam.live.active.dailyGoal) return 0;
  const day = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);                // today, India time
  const stats = await UserStats.findOne({ userId });
  if (!stats) return 0;
  if (stats.dayAnsweredDate !== day) { stats.dayAnsweredDate = day; stats.dayAnswered = 0; }
  stats.dayAnswered += answeredNow;
  const goal = (await User.findById(userId).select("dailyGoal").lean())?.dailyGoal || 10;
  const due = stats.dayAnswered >= goal && stats.goalPaidDate !== day;
  if (due) stats.goalPaidDate = day;
  await stats.save();
  if (due) await awardXp(userId, "daily_goal", 0);
  return due ? 1 : 0;
}

module.exports = { setStarts, dailyGoal, awardXp, levelFor, levelInfo, LEVELS, LEVEL_NAMES };
