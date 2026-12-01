const test = require("node:test");
const assert = require("node:assert/strict");
const { cleanRole, levelOf, accessUntil, sessionExpired, accessExpired, SESSION_HOURS, ACCESS_DAYS } = require("../src/lib/roleRules");
const { MODULES } = require("../src/lib/permissions");

const mod = (key) => MODULES.find((m) => m.key === key);

test("a good role is accepted and cleaned", () => {
  const { values, error } = cleanRole({ name: "  Content   Reviewer ", description: "  Reviews  ", permissions: { questions: ["view", "approve", "bogus"], nope: ["view"] }, sessionHours: "8", accessDays: 30 });
  assert.equal(error, undefined);
  assert.equal(values.name, "Content Reviewer"); assert.deepEqual(values.permissions, { questions: ["view", "approve"] });
  assert.equal(values.sessionHours, 8); assert.equal(values.accessDays, 30);
});

test("name, permissions and the two limits are checked", () => {
  assert.match(cleanRole({ name: "ab", permissions: { dashboard: ["view"] } }).error, /3 to 60/);
  assert.match(cleanRole({ name: "Super  Admin", permissions: { dashboard: ["view"] } }).error, /reserved/);
  assert.match(cleanRole({ name: "Good name", permissions: {} }).error, /at least one/);
  assert.match(cleanRole({ name: "Good name", permissions: { dashboard: ["view"] }, sessionHours: 5 }).error, /session timeout/i);
  assert.match(cleanRole({ name: "Good name", permissions: { dashboard: ["view"] }, accessDays: 13 }).error, /expires/i);
  const d = cleanRole({ name: "Good name", permissions: { dashboard: ["view"] } }).values;
  assert.equal(d.sessionHours, 0); assert.equal(d.accessDays, 0);
});

test("contact details are masked unless the role has the contact-details permission", () => {
  assert.equal(cleanRole({ name: "Masked one", permissions: { dashboard: ["view"] } }).values.maskPii, true);
  assert.equal(cleanRole({ name: "Sees pii", permissions: { dashboard: ["view"], learner_pii: ["view"] } }).values.maskPii, false);
});

test("the access level shown in the matrix: none, view, edit, full", () => {
  assert.equal(levelOf({}, mod("questions")), "none");
  assert.equal(levelOf({ questions: ["view"] }, mod("questions")), "view");
  assert.equal(levelOf({ questions: ["view", "export"] }, mod("questions")), "view");
  assert.equal(levelOf({ questions: ["view", "edit"] }, mod("questions")), "edit");
  assert.equal(levelOf({ questions: ["view", "approve"] }, mod("questions")), "edit");
  assert.equal(levelOf({ questions: [...mod("questions").actions] }, mod("questions")), "full");
  assert.equal(levelOf({ dashboard: ["view"] }, mod("dashboard")), "full");        // the only action it has
});

test("access ends N days after the role is given; 0 means never", () => {
  const now = Date.parse("2026-12-01T00:00:00Z");
  assert.equal(accessUntil({ accessDays: 7 }, now).toISOString(), "2026-12-08T00:00:00.000Z");
  assert.equal(accessUntil({ accessDays: 0 }, now), null);
  assert.equal(accessUntil(null, now), null);
  assert.equal(accessExpired(new Date(now - 1), now), true);
  assert.equal(accessExpired(new Date(now + 1000), now), false);
  assert.equal(accessExpired(null, now), false);
});

test("a session is too old once it passes the role's hours; 0 means no limit", () => {
  const now = Date.parse("2026-12-01T12:00:00Z");
  assert.equal(sessionExpired(new Date(now - 2 * 3600e3), 1, now), true);
  assert.equal(sessionExpired(new Date(now - 30 * 60e3), 1, now), false);
  assert.equal(sessionExpired(new Date(now - 100 * 3600e3), 0, now), false);
  assert.equal(sessionExpired(new Date(now - 100 * 3600e3), undefined, now), false);
});

test("the allowed lists include 'none' and the design's 8 hours", () => {
  assert.ok(SESSION_HOURS.includes(0) && SESSION_HOURS.includes(8)); assert.ok(ACCESS_DAYS.includes(0));
});
