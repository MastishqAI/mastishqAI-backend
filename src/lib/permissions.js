// Admin permissions: which modules exist, which actions each supports, and who may do what.
// Pure functions (no database) so they are easy to test. A Super Admin (an admin with no custom role) can do everything.

const ACTIONS = ["view", "create", "edit", "delete", "approve", "export"];

const M = (group, key, label, desc, actions, extra = {}) => ({ group, key, label, desc, actions, ...extra });
const MODULES = [
  M("Overview", "dashboard", "Dashboard", "Platform KPIs, growth and attention queues", ["view"]),
  M("Learners", "learners", "Learner profiles", "Profile, progress and streaks; suspend, reinstate, change plan, delete (a second admin approves)", ["view", "edit", "delete", "approve", "export"]),
  M("Learners", "learner_pii", "Learner contact details (PII)", "Unmasked email and phone number", ["view"]),
  M("Learners", "subscriptions", "Subscriptions", "Plans, payments and refunds", ["view", "edit", "export"]),
  M("Learners", "referrals", "Referrals", "Invite codes, reward rules and fraud checks", ["view", "edit", "export"]),
  M("Content", "questions", "Question bank", "Questions, answers, tags and difficulty", ["view", "create", "edit", "delete", "approve", "export"]),
  M("Content", "subjects", "Subjects", "Subjects learners pick at onboarding", ["view", "create", "edit", "delete"]),
  M("AI & Trust", "ai_settings", "Mastishq AI", "Usage, cost and daily limits", ["view", "edit"]),
  M("AI & Trust", "reports", "Reports & flagged answers", "Learner reports on questions and AI answers", ["view", "approve"]),
  M("Engagement", "gamification", "Gamification", "Points rules, badges and leaderboard; changes go live on Publish", ["view", "edit"]),
  M("Administration", "roles", "Roles & permissions", "Locked: only the Super Admin can manage roles", ["view", "create", "edit", "delete"], { locked: true }),
  M("Administration", "admin_team", "Admin team", "Invite, change role and deactivate admins", ["view", "create", "edit", "delete"], { locked: true }),
  M("Administration", "audit", "Audit log", "Every admin action, read-only", ["view", "export"]),
  M("Administration", "settings", "Platform settings", "Plan price, AI limits, security and data export", ["view", "edit", "export"], { sensitive: true }),
];
const BY_KEY = Object.fromEntries(MODULES.map((m) => [m.key, m]));

// keep only known modules and actions that module supports
function normalize(perms = {}) {
  const out = {};
  for (const [key, acts] of Object.entries(perms || {})) {
    const m = BY_KEY[key];
    if (!m || m.locked || !Array.isArray(acts)) continue;
    const ok = [...new Set(acts)].filter((a) => m.actions.includes(a));
    if (ok.length) out[key] = ok;
  }
  return out;
}

// Super Admin: every action on every module
const superPerms = () => Object.fromEntries(MODULES.map((m) => [m.key, [...m.actions]]));

// perms === null means Super Admin
const allows = (perms, module, action = "view") => {
  if (perms === null) return true;
  return !!perms && Array.isArray(perms[module]) && perms[module].includes(action);
};

const countPerms = (perms) => Object.values(perms || {}).reduce((n, a) => n + a.length, 0);
const totalPerms = () => MODULES.reduce((n, m) => n + m.actions.length, 0);

// the three quick sets in the "Create role" screen
function quickSet(name) {
  const out = {};
  for (const m of MODULES) {
    if (m.locked) continue;
    if (name === "read-only") out[m.key] = m.actions.includes("view") ? ["view"] : [];
    else if (name === "editor") out[m.key] = m.actions.filter((a) => ["view", "create", "edit"].includes(a));
    else if (name === "full") out[m.key] = m.actions.filter((a) => a !== "delete" || m.key !== "settings");
  }
  return normalize(out);
}

// built-in roles created on first use
const SYSTEM_ROLES = [
  { name: "Data Analyst", description: "Read-only access to dashboards and reports. Cannot change anything or see contact details.", system: true, maskPii: true,
    permissions: normalize({ dashboard: ["view"], learners: ["view"], subscriptions: ["view"], referrals: ["view"], questions: ["view"], ai_settings: ["view"], gamification: ["view"], audit: ["view"] }) },
];

module.exports = { ACTIONS, MODULES, normalize, superPerms, allows, countPerms, totalPerms, quickSet, SYSTEM_ROLES };
