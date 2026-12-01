// Rules for custom admin roles: checking the form, the access level shown in the matrix, session timeout and access expiry.
const { normalize, countPerms } = require("./permissions");

const SESSION_HOURS = [0, 1, 4, 8, 12, 24, 72, 168];        // 0 = no limit beyond the normal session
const ACCESS_DAYS = [0, 7, 30, 90, 180, 365];               // 0 = never expires
const HOUR = 3600e3, DAY = 864e5;

// Checks the Create/Edit role form. Returns { values } or { error }.
function cleanRole(body = {}) {
  const name = String(body.name || "").replace(/\s+/g, " ").trim();
  if (name.length < 3 || name.length > 60) return { error: "Role name must be 3 to 60 characters." };
  if (/^super\s*admin$/i.test(name)) return { error: "That name is reserved." };
  const description = String(body.description || "").trim().slice(0, 300);
  const permissions = normalize(body.permissions);
  if (!countPerms(permissions)) return { error: "Choose at least one permission." };
  const sessionHours = body.sessionHours === undefined || body.sessionHours === "" ? 0 : Number(body.sessionHours);
  if (!SESSION_HOURS.includes(sessionHours)) return { error: "Choose a session timeout from the list." };
  const accessDays = body.accessDays === undefined || body.accessDays === "" ? 0 : Number(body.accessDays);
  if (!ACCESS_DAYS.includes(accessDays)) return { error: "Choose when access expires from the list." };
  // contact details are masked unless the role has the contact-details permission (one setting, shown two ways in the editor)
  const maskPii = !(permissions.learner_pii || []).includes("view");
  return { values: { name, description, permissions, sessionHours, accessDays, maskPii } };
}

// highest access a role has on one module: none | view | edit | full
const levelOf = (perms, m) => {
  const a = perms?.[m.key] || [];
  if (!a.length) return "none";
  if (a.length === m.actions.length) return "full";
  return a.some((x) => ["create", "edit", "delete", "approve"].includes(x)) ? "edit" : "view";
};

// when a member given this role loses access (null = never)
const accessUntil = (role, now = Date.now()) => (role?.accessDays > 0 ? new Date(now + role.accessDays * DAY) : null);
// has this sign-in lasted longer than the role allows?
const sessionExpired = (startedAt, hours, now = Date.now()) => !!hours && hours > 0 && now - new Date(startedAt).getTime() > hours * HOUR;
const accessExpired = (until, now = Date.now()) => !!until && new Date(until).getTime() <= now;

module.exports = { cleanRole, levelOf, accessUntil, sessionExpired, accessExpired, SESSION_HOURS, ACCESS_DAYS };
