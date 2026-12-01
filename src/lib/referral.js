const { User, Notification, RefreshToken } = require("../models");
const { flags } = require("./flags");
const { awardXp } = require("./xp");

const BONUS = 5;               // extra AI chats for each side
const MAX_REWARDED = 10;       // one learner can earn this many invite rewards (so 50 bonus chats at most)
const HOLD_HOURS = 48;

// throwaway mailbox services: a "friend" signed up with one of these is almost certainly not a real person
const DISPOSABLE = new Set(["mailinator.com", "guerrillamail.com", "guerrillamail.net", "10minutemail.com", "10minutemail.net", "tempmail.com", "temp-mail.org", "temp-mail.io", "yopmail.com", "yopmail.net",
  "trashmail.com", "throwawaymail.com", "getnada.com", "nada.email", "maildrop.cc", "sharklasers.com", "dispostable.com", "fakeinbox.com", "mintemail.com", "mohmal.com", "emailondeck.com", "tempinbox.com", "burnermail.io", "moakt.com", "mailnesia.com"]);
const isDisposable = (email = "") => DISPOSABLE.has(String(email).split("@")[1]?.toLowerCase());

// the network addresses a learner has signed in from (loopback is meaningless, so it never counts)
const LOOPBACK = new Set(["", "::1", "127.0.0.1", "::ffff:127.0.0.1"]);
async function ipsOf(userIds) {
  const rows = await RefreshToken.find({ userId: { $in: userIds } }).select("userId ip").lean();
  const by = new Map();
  for (const r of rows) { if (LOOPBACK.has(r.ip || "")) continue; const k = String(r.userId); if (!by.has(k)) by.set(k, new Set()); by.get(k).add(r.ip); }
  return by;
}
// do these two learners share a network address? (a family or a college Wi-Fi can, so an admin decides how strict to be)
async function sharesNetwork(a, b) {
  const by = await ipsOf([a, b]);
  const x = by.get(String(a)), y = by.get(String(b));
  return !!(x && y && [...x].some((ip) => y.has(ip)));
}

const hold = (id, patch) => User.updateOne({ _id: id }, { $set: patch });

// Called when a learner clears a stage. Pays out once, the first time, for someone who joined with an invite link.
// The admin's fraud checks (Referrals → Reward rules) can stop or delay the payout; nothing is lost, it is tried again next time.
async function rewardReferral(userId, { force = false } = {}) {
  const u0 = await User.findOne({ _id: userId, referredBy: { $ne: null }, referralRewarded: { $ne: true }, noReferralRewards: { $ne: true } }).select("email referredBy referralHoldUntil").lean();
  if (!u0) return false;
  const rules = flags.referral;
  if (rules.blockDisposable && isDisposable(u0.email)) { await hold(u0._id, { referralBlocked: "Disposable email" }); return false; }
  if (rules.blockSameIp && (await sharesNetwork(u0._id, u0.referredBy))) { await hold(u0._id, { referralBlocked: "Same network as the inviter" }); return false; }
  if (rules.holdRewards && !force) {
    if (!u0.referralHoldUntil) { await hold(u0._id, { referralHoldUntil: new Date(Date.now() + HOLD_HOURS * 3600e3), referralBlocked: "" }); return false; }
    if (u0.referralHoldUntil > new Date()) return false;
  }
  const u = await User.findOneAndUpdate({ _id: userId, referralRewarded: { $ne: true } }, { $set: { referralRewarded: true }, $unset: { referralBlocked: 1, referralHoldUntil: 1 } });
  if (!u) return false;
  await User.updateOne({ _id: u._id }, { $inc: { bonusChats: BONUS } });
  await Notification.create({ userId: u._id, type: "achievement", title: `+${BONUS} bonus chats`, body: "Thanks for joining through a friend's invite. Your bonus chats are ready to use." });
  const ref = await User.findOneAndUpdate({ _id: u.referredBy, referralRewardsGiven: { $lt: MAX_REWARDED }, noReferralRewards: { $ne: true } }, { $inc: { bonusChats: BONUS, referralRewardsGiven: 1 } });
  if (ref) {
    await Notification.create({ userId: ref._id, type: "achievement", title: `+${BONUS} bonus chats`, body: "A friend you invited finished their first level, so you both got extra AI chats." });
    await awardXp(ref._id, "referral", 0);                  // the inviter's points (Gamification → Successful referral), when that rule is on and under its monthly cap
  }
  return true;
}

// pays the rewards whose 48-hour review has ended (run every minute from server.js)
async function releaseHeld(now = new Date()) {
  const due = await User.find({ referralRewarded: { $ne: true }, referralHoldUntil: { $ne: null, $lte: now } }).select("_id").limit(200).lean();
  let paid = 0;
  for (const d of due) if (await rewardReferral(d._id, { force: true })) paid++;
  return paid;
}

module.exports = { rewardReferral, releaseHeld, ipsOf, sharesNetwork, isDisposable, BONUS, MAX_REWARDED, HOLD_HOURS };
