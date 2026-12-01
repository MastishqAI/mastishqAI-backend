// Admin-written instructions added to the AI's built-in prompt for one feature. Only the LIVE version of a prompt is used.
// Kept in memory so every AI call can read it without a database call; refreshed at start-up and whenever a prompt changes.
const { Prompt } = require("../models");

const FEATURES = { ask_why: "Doubt chat", tutor: "Ask AI", steps: "Lost-marks diagnosis" };
let live = {};                                           // feature -> text

async function refresh() {
  const rows = await Prompt.find().lean();
  const next = {};
  for (const p of rows) {
    const v = (p.versions || []).find((x) => x.status === "live");
    if (v?.text && p.feature) next[p.feature] = [next[p.feature], v.text].filter(Boolean).join("\n");
  }
  live = next;
}
// extra instructions for a feature, ready to append to its system prompt ("" when there are none)
const extra = (feature) => (live[feature] ? `\n\nExtra instructions from the Mastishq team:\n${live[feature]}` : "");

module.exports = { FEATURES, refresh, extra };
