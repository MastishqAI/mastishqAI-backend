// Nightly clean-up chosen on Settings > Data & privacy: AI chats older than the chosen number of days are removed (around 2:00 AM India time).
const { Conversation, Setting } = require("../models");
const { flags } = require("./flags");

const istDay = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const istHour = () => new Date(Date.now() + 5.5 * 3600e3).getUTCHours();

async function purgeChats(now = Date.now()) {
  const days = flags.privacy?.chatDays || 0;
  if (!days) return 0;
  const r = await Conversation.deleteMany({ updatedAt: { $lt: new Date(now - days * 864e5) } });
  return r.deletedCount || 0;
}

// runs every few minutes; does the real work once per India-time day, after 2:00 AM
async function sweep() {
  if (istHour() < 2) return;
  const key = "retention-lastrun", today = istDay();
  const row = await Setting.findOne({ key }).lean();
  if (row?.value === today) return;
  await Setting.updateOne({ key }, { $set: { value: today } }, { upsert: true });
  const n = await purgeChats();
  if (n) console.log(`Retention: removed ${n} AI chats older than ${flags.privacy.chatDays} days`);
}

module.exports = { purgeChats, sweep };
