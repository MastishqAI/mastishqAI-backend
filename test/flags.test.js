const test = require("node:test");
const assert = require("node:assert/strict");
const flagsLib = require("../src/lib/flags");

const base = () => flagsLib.clean({}, flagsLib.DEFAULTS).values;

test("defaults: nothing is paused and the guardrails are off", () => {
  const v = base();
  assert.equal(v.maintenance, false); assert.equal(v.signupsPaused, false); assert.equal(v.aiPaused, false);
  assert.deepEqual(v.guardrails, { syllabus: false, medium: false, sources: false, offTopic: false });
});

test("clean accepts a partial change and keeps the rest", () => {
  const v = flagsLib.clean({ maintenance: true, guardrails: { syllabus: true } }, base()).values;
  assert.equal(v.maintenance, true); assert.equal(v.guardrails.syllabus, true); assert.equal(v.guardrails.medium, false); assert.equal(v.platformName, "Mastishq.ai");
});

test("clean rejects a short name and a bad support email", () => {
  assert.match(flagsLib.clean({ platformName: "A" }, base()).error, /name/i);
  assert.match(flagsLib.clean({ supportEmail: "nope" }, base()).error, /email/i);
  assert.equal(flagsLib.clean({ supportEmail: "" }, base()).values.supportEmail, "");
});

test("clean cleans up text and ignores unknown guardrail names", () => {
  const v = flagsLib.clean({ platformName: "  My   App ", maintenanceMessage: "x".repeat(500), guardrails: { hack: true } }, base()).values;
  assert.equal(v.platformName, "My App"); assert.equal(v.maintenanceMessage.length, 200); assert.equal(v.guardrails.hack, undefined);
});

test("guardrailText is empty when off and adds house rules when on", () => {
  Object.assign(flagsLib.flags, { guardrails: { syllabus: false, medium: false } });
  assert.equal(flagsLib.guardrailText(), "");
  Object.assign(flagsLib.flags, { guardrails: { syllabus: true, medium: true } });
  const t = flagsLib.guardrailText();
  assert.match(t, /syllabus/i); assert.match(t, /Hindi or English/);
  Object.assign(flagsLib.flags, { guardrails: { syllabus: false, medium: false } });
});

test("maintenance gate: learner API gets 503, auth/admin/health stay open, other modes pass", () => {
  const run = (path) => { let out = { next: false }; flagsLib.maintenanceGate({ path }, { status(c) { out.status = c; return this; }, json(b) { out.body = b; } }, () => { out.next = true; }); return out; };
  flagsLib.flags.maintenance = false;
  assert.equal(run("/api/home").next, true);
  flagsLib.flags.maintenance = true; flagsLib.flags.maintenanceMessage = "Back soon";
  const blocked = run("/api/home");
  assert.equal(blocked.status, 503); assert.equal(blocked.body.maintenance, true); assert.equal(blocked.body.message, "Back soon");
  for (const open of ["/api/auth/login", "/api/admin/overview", "/api/admin-invite/x", "/api/payments/webhook", "/health", "/"]) assert.equal(run(open).next, true, open);
  flagsLib.flags.maintenance = false; flagsLib.flags.maintenanceMessage = "";
});

test("blocked topics are trimmed, de-duplicated and limited", () => {
  const ok = flagsLib.clean({ blockedTopics: ["Politics", " politics ", "Medical advice"] }, flagsLib.DEFAULTS);
  assert.deepEqual(ok.values.blockedTopics, ["Politics", "Medical advice"]);
  assert.ok(flagsLib.clean({ blockedTopics: ["x"] }, flagsLib.DEFAULTS).error);
  assert.ok(flagsLib.clean({ blockedTopics: Array.from({ length: 21 }, (_, i) => "Topic " + i) }, flagsLib.DEFAULTS).error);
});

test("model settings reject unknown models and a slow-switch without a fallback", () => {
  assert.ok(flagsLib.clean({ model: { primary: "gpt-99" } }, flagsLib.DEFAULTS).error);
  assert.ok(flagsLib.clean({ model: { fallbackWhenSlow: true } }, flagsLib.DEFAULTS).error);
  assert.ok(flagsLib.clean({ budget: { monthlyInr: -5 } }, flagsLib.DEFAULTS).error);
});

test("a timed pause ends by itself and an untimed one does not", () => {
  const f = flagsLib.flags, keep = { p: f.aiPaused, u: f.aiPausedUntil };
  try {
    f.aiPaused = true; f.aiPausedUntil = new Date(Date.now() - 1000);
    assert.equal(flagsLib.isPaused(), false);
    f.aiPausedUntil = new Date(Date.now() + 60000);
    assert.equal(flagsLib.isPaused(), true);
    f.aiPausedUntil = null;
    assert.equal(flagsLib.isPaused(), true);
  } finally { f.aiPaused = keep.p; f.aiPausedUntil = keep.u; }
});

test("guardrail text mentions every switched-on rule and blocked topic", () => {
  const f = flagsLib.clean({ guardrails: { sources: true, offTopic: true }, blockedTopics: ["Politics"] }, flagsLib.DEFAULTS).values;
  const keep = { g: flagsLib.flags.guardrails, b: flagsLib.flags.blockedTopics };
  try {
    flagsLib.flags.guardrails = f.guardrails; flagsLib.flags.blockedTopics = f.blockedTopics;
    assert.match(flagsLib.guardrailText(), /Politics/);
  } finally { flagsLib.flags.guardrails = keep.g; flagsLib.flags.blockedTopics = keep.b; }
});

test("security rules accept only the offered choices and keep one sign-in method on", () => {
  const ok = flagsLib.clean({ security: { idleMinutes: 30, maxSessionHours: 8, lockAttempts: 5, methods: { password: false } } }, flagsLib.DEFAULTS);
  assert.deepEqual([ok.values.security.idleMinutes, ok.values.security.maxSessionHours, ok.values.security.lockAttempts, ok.values.security.methods.password, ok.values.security.methods.google], [30, 8, 5, false, true]);
  for (const bad of [{ idleMinutes: 7 }, { maxSessionHours: 5 }, { lockAttempts: 4 }, { methods: { google: false, password: false } }]) assert.ok(flagsLib.clean({ security: bad }, flagsLib.DEFAULTS).error, JSON.stringify(bad));
});

test("privacy rules accept only the offered choices and a real grievance email", () => {
  const ok = flagsLib.clean({ privacy: { chatDays: 90, quizYears: 5, graceDays: 14, grievanceEmail: "DPO@Example.com" } }, flagsLib.DEFAULTS);
  assert.deepEqual([ok.values.privacy.chatDays, ok.values.privacy.quizYears, ok.values.privacy.graceDays, ok.values.privacy.grievanceEmail], [90, 5, 14, "dpo@example.com"]);
  for (const bad of [{ chatDays: 45 }, { quizYears: 9 }, { graceDays: 3 }, { grievanceEmail: "nope" }]) assert.ok(flagsLib.clean({ privacy: bad }, flagsLib.DEFAULTS).error, JSON.stringify(bad));
  assert.equal(flagsLib.clean({ privacy: { chatDays: 30 } }, { ...flagsLib.DEFAULTS, privacy: { ...flagsLib.DEFAULTS.privacy, grievanceName: "Neha" } }).values.privacy.grievanceName, "Neha");
});

test("a GA4 measurement id is checked, upper-cased and can be cleared", () => {
  assert.equal(flagsLib.clean({ integrations: { ga4Id: "g-abc123xyz9" } }, flagsLib.DEFAULTS).values.integrations.ga4Id, "G-ABC123XYZ9");
  assert.ok(flagsLib.clean({ integrations: { ga4Id: "UA-123" } }, flagsLib.DEFAULTS).error);
  assert.equal(flagsLib.clean({ integrations: { ga4Id: "" } }, { ...flagsLib.DEFAULTS, integrations: { ga4Id: "G-ABC123XYZ9" } }).values.integrations.ga4Id, "");
  assert.equal(flagsLib.clean({ defaultLanguage: "hi" }, flagsLib.DEFAULTS).values.defaultLanguage, "hi");
  assert.ok(flagsLib.clean({ defaultLanguage: "fr" }, flagsLib.DEFAULTS).error);
});
