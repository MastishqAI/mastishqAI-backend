// Goals own their subjects: a learner picks a goal first, then the subjects under it (onboarding step 3, then 4).
// Admin > Subjects edits these lists. A goal is "pre-made" (seeded) or "custom" (created in the admin panel).
const { Goal } = require("../models");
const { getSubjects } = require("./settings");

// What a pre-made goal starts with the first time the lists are read (until an admin edits them).
// A goal that is not listed here starts with the old shared subject list, so nothing a learner could pick before disappears.
const STARTER = {
  "NEET Preparation": ["Physics", "Chemistry", "Biology"],
  "JEE Preparation": ["Physics", "Chemistry", "Mathematics"],
  "Board Exams": ["Mathematics", "Physics", "Chemistry", "Biology", "English", "Hindi", "History", "Geography", "Political Science", "Economics", "Accountancy", "Computer Science", "Business Studies"],
  "Civil Services (UPSC)": ["Polity", "Modern History", "Geography", "Economy", "Environment"],
  "Olympiad / Competitive": ["Mathematics", "Physics", "Chemistry", "Biology", "Computer Science"],
  "CA / Commerce": ["Accountancy", "Business Studies", "Economics", "Statistics", "Legal Studies"],
};

const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

// subject or goal name: 2 to `max` characters
function cleanName(raw, max, what) {
  const v = clean(raw);
  if (v.length < 2 || v.length > max) return { error: `${what} must be 2 to ${max} characters.` };
  return { value: v };
}

// Every goal with its subjects, oldest first. A goal that has never had a list gets its starting list (once).
async function ensureGoalSubjects() {
  const missing = await Goal.find({ subjects: { $exists: false } }).lean();
  if (missing.length) {
    const shared = await getSubjects();
    await Promise.all(missing.map((g) => Goal.updateOne({ _id: g._id, subjects: { $exists: false } }, { $set: { subjects: STARTER[g.name] || shared, custom: !!g.custom } })));
  }
  return Goal.find().sort("order").lean();
}

module.exports = { STARTER, cleanName, ensureGoalSubjects, same, clean };
