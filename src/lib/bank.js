// Question bank rules (pure, so they can be tested): checking one question and turning an uploaded CSV into questions.
const { parseCsv } = require("./csv");

const DIFFICULTY = ["easy", "medium", "hard"];
const LANGUAGES = ["en", "hi"];
const STATUSES = ["draft", "in_review", "live", "rejected"];
const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

// Returns { values } or { error }
function cleanQuestion(b = {}) {
  const text = String(b.text ?? "").trim();
  if (text.length < 10 || text.length > 600) return { error: "The question must be 10 to 600 characters." };
  const options = (Array.isArray(b.options) ? b.options : []).map(clean);
  if (options.length !== 4 || options.some((o) => !o || o.length > 200)) return { error: "Give exactly 4 options, each up to 200 characters." };
  if (new Set(options.map((o) => o.toLowerCase())).size !== 4) return { error: "The 4 options must all be different." };
  const correctIndex = Number(b.correctIndex);
  if (!Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex > 3) return { error: "Mark which option is correct." };
  const subject = clean(b.subject);
  if (!subject || subject.length > 40) return { error: "Choose a subject (up to 40 characters)." };
  const topic = clean(b.topic);
  if (topic.length > 60) return { error: "The topic must be at most 60 characters." };
  const difficulty = String(b.difficulty || "medium").toLowerCase();
  if (!DIFFICULTY.includes(difficulty)) return { error: "Difficulty must be easy, medium or hard." };
  const language = String(b.language || "en").toLowerCase();
  if (!LANGUAGES.includes(language)) return { error: "Language must be en or hi." };
  const explanation = String(b.explanation ?? "").trim();
  if (explanation.length > 1000) return { error: "The explanation must be at most 1000 characters." };
  return { values: { text, options, correctIndex, subject, topic, difficulty, language, explanation } };
}

const HEAD = { text: ["text", "question"], a: ["optiona", "a"], b: ["optionb", "b"], c: ["optionc", "c"], d: ["optiond", "d"], correct: ["correct", "answer", "correctoption"], explanation: ["explanation"], subject: ["subject"], topic: ["topic"], difficulty: ["difficulty"], language: ["language", "lang"] };
const MAX_ROWS = 500;

// CSV with a header row: text, optionA..optionD, correct (A-D or 1-4), explanation, subject, topic, difficulty, language
function parseImport(csv) {
  const rows = parseCsv(csv);
  if (rows.length < 2) return { error: "The file needs a header row and at least one question." };
  const names = rows[0].map((h) => String(h).toLowerCase().replace(/[^a-z]/g, ""));
  const col = {};
  for (const [k, aliases] of Object.entries(HEAD)) col[k] = names.findIndex((n) => aliases.includes(n));
  for (const need of ["text", "a", "b", "c", "d", "correct", "subject"]) if (col[need] < 0) return { error: `Missing column: ${need === "a" ? "optionA" : need === "b" ? "optionB" : need === "c" ? "optionC" : need === "d" ? "optionD" : need}.` };
  if (rows.length - 1 > MAX_ROWS) return { error: `At most ${MAX_ROWS} questions per file.` };
  const good = [], skipped = [];
  rows.slice(1).forEach((r, i) => {
    const get = (k) => (col[k] >= 0 ? r[col[k]] : "");
    const c = String(get("correct")).trim().toUpperCase();
    const correctIndex = /^[A-D]$/.test(c) ? "ABCD".indexOf(c) : /^[1-4]$/.test(c) ? Number(c) - 1 : -1;
    const { values, error } = cleanQuestion({ text: get("text"), options: [get("a"), get("b"), get("c"), get("d")], correctIndex, explanation: get("explanation"), subject: get("subject"), topic: get("topic"), difficulty: get("difficulty") || "medium", language: get("language") || "en" });
    if (error) skipped.push({ row: i + 2, reason: error }); else good.push(values);
  });
  return { questions: good, skipped };
}

module.exports = { DIFFICULTY, LANGUAGES, STATUSES, cleanQuestion, parseImport };
