const test = require("node:test");
const assert = require("node:assert/strict");
const { MODULES, normalize, superPerms, allows, countPerms, totalPerms, quickSet } = require("../src/lib/permissions");
const { toCsv, parseCsv } = require("../src/lib/csv");
const { cleanQuestion, parseImport } = require("../src/lib/bank");
const { cleanPlatform, cleanSubjects, currentPlatform, estimateCosts } = require("../src/lib/settings");

test("a Super Admin (null permissions) can do anything; a role only what it lists", () => {
  assert.equal(allows(null, "settings", "edit"), true);
  const perms = normalize({ questions: ["view", "edit"] });
  assert.equal(allows(perms, "questions", "view"), true);
  assert.equal(allows(perms, "questions", "delete"), false);
  assert.equal(allows(perms, "learners", "view"), false);
  assert.equal(allows(undefined, "questions", "view"), false);
});

test("normalize drops unknown modules, locked modules and actions a module does not have", () => {
  const out = normalize({ questions: ["view", "fly", "view"], nope: ["view"], roles: ["view", "edit"], dashboard: ["view", "delete"], learners: [] });
  assert.deepEqual(out, { questions: ["view"], dashboard: ["view"] });
});

test("quick sets stay inside what each module supports and never include locked modules", () => {
  for (const name of ["read-only", "editor", "full"]) {
    const set = quickSet(name);
    for (const [k, acts] of Object.entries(set)) {
      const m = MODULES.find((x) => x.key === k);
      assert.ok(m && !m.locked, k);
      assert.ok(acts.every((a) => m.actions.includes(a)), `${name}/${k}`);
    }
  }
  assert.ok(Object.values(quickSet("read-only")).every((a) => a.length === 1 && a[0] === "view"));
  assert.ok(countPerms(quickSet("full")) > countPerms(quickSet("editor")));
  assert.equal(countPerms(superPerms()), totalPerms());
});

test("CSV output quotes awkward values and neutralises spreadsheet formulas", () => {
  const out = toCsv([{ a: 'He said "hi", ok', b: "=SUM(A1)" }, { a: "plain", b: null }], [["A", "a"], ["B", "b"]]);
  assert.equal(out, 'A,B\r\n"He said ""hi"", ok",\'=SUM(A1)\r\nplain,\r\n');
});

test("CSV parsing handles quotes, commas, doubled quotes and line breaks inside a cell", () => {
  const rows = parseCsv('a,b,c\r\n"x, y","say ""hi""","line1\nline2"\r\n\r\nlast,,\r\n');
  assert.deepEqual(rows, [["a", "b", "c"], ["x, y", 'say "hi"', "line1\nline2"], ["last", "", ""]]);
});

const good = { text: "Which article abolishes untouchability?", options: ["Article 14", "Article 17", "Article 15", "Article 23"], correctIndex: 1, subject: "Polity", topic: "Fundamental Rights", difficulty: "Easy", language: "EN" };
test("question rules: exactly 4 different options, a marked answer and a subject", () => {
  assert.equal(cleanQuestion(good).values.difficulty, "easy");
  assert.match(cleanQuestion({ ...good, options: ["a", "b", "c"] }).error, /4 options/);
  assert.match(cleanQuestion({ ...good, options: ["A", "a", "c", "d"] }).error, /different/);
  assert.match(cleanQuestion({ ...good, correctIndex: 4 }).error, /correct/);
  assert.match(cleanQuestion({ ...good, subject: "" }).error, /subject/);
  assert.match(cleanQuestion({ ...good, text: "short" }).error, /question must be/);
});

test("CSV import creates good rows and reports the bad ones by row number", () => {
  const csv = "text,optionA,optionB,optionC,optionD,correct,subject,difficulty\n" +
    "Which article abolishes untouchability?,A14,A17,A15,A23,B,Polity,easy\n" +
    "Too short,a,b,c,d,A,Polity,easy\n" +
    "Which writ releases a person who is illegally detained?,Habeas corpus,Mandamus,Quo warranto,Certiorari,1,Polity,hard\n";
  const r = parseImport(csv);
  assert.equal(r.questions.length, 2);
  assert.equal(r.questions[0].correctIndex, 1);
  assert.equal(r.questions[1].correctIndex, 0);
  assert.deepEqual(r.skipped.map((s) => s.row), [3]);
  assert.match(parseImport("text,optionA\nx,y").error, /Missing column/);
});

test("platform settings: monthly price and Free/Pro limits are range-checked; struck-out price must beat the price; Pro is never below Free", () => {
  const base = currentPlatform();
  assert.equal(base.priceInr, 99);
  assert.equal(base.listPriceInr, 1000);
  assert.equal(cleanPlatform({ priceInr: 149, listPriceInr: 1000 }, base).values.priceInr, 149);
  assert.match(cleanPlatform({ priceInr: 0 }, base).error, /monthly price/);
  assert.match(cleanPlatform({ priceInr: 999, listPriceInr: 500 }, base).error, /struck-out/);
  assert.match(cleanPlatform({ freeLimits: { chat: -1 } }, base).error, /Free chat limit/);
  assert.match(cleanPlatform({ proLimits: { questions: 99999 } }, base).error, /Pro questions limit/);
  assert.match(cleanPlatform({ proLimits: { chat: 1 }, freeLimits: { chat: 5 } }, base).error, /Pro chat limit must be at least the free/);
  assert.match(cleanPlatform({ usdInr: 5 }, base).error, /US\$/);
  const ok = cleanPlatform({ freeLimits: { questions: 30, chat: 10, search: 0, upload: 1 }, proLimits: { questions: 100, chat: 40, search: 2, upload: 5 } }, base).values;
  assert.equal(ok.proLimits.search, 2);
  assert.equal(cleanPlatform({ listPriceInr: 0 }, { ...base, priceInr: 99 }).values.listPriceInr, 0);
});

test("cost estimate: net income per payment vs the worst case and a typical month of AI use", () => {
  const e = estimateCosts({ priceInr: 99, usdInr: 93, freeLimits: { questions: 0, chat: 0, search: 0, upload: 0 }, proLimits: { questions: 60, chat: 30, search: 0, upload: 3 } });
  assert.equal(e.netPerMonthInr, 81.57);                      // 99 x 0.8239 = 81.566
  assert.equal(e.freeWorstInr, 0);
  // per day: 60 x 0.0465 + 30 x 0.0558 + 3 x 0.744 = 2.79 + 1.674 + 2.232 = 6.696; x 30 days
  assert.ok(Math.abs(e.proWorstInr - 200.88) < 0.2, String(e.proWorstInr));
  assert.ok(Math.abs(e.proTypicalInr - e.proWorstInr * 0.35) < 0.05);
  assert.ok(e.proMarginTypicalInr > 0 && e.proMarginWorstInr < 0);   // a typical Pro user pays for themselves; one who uses every limit does not
});

test("subjects: trimmed, de-duplicated ignoring case, and at least one kept", () => {
  assert.deepEqual(cleanSubjects(["  Polity ", "polity", "Economy"]).subjects, ["Polity", "Economy"]);
  assert.match(cleanSubjects([]).error, /at least one/);
  assert.match(cleanSubjects(["x"]).error, /2 to 40/);
});
