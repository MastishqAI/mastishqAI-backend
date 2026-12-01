// Accepting an admin invite: the invited person opens the link, signs in with Google, and gets the role.
const router = require("express").Router();
const { accessUntil } = require("../lib/roleRules");
const crypto = require("crypto");
const { User, AdminInvite, AdminRole } = require("../models");
const { auth, wrap, forgetUser } = require("../middleware");
const { audit } = require("../lib/audit");
const { maskEmail } = require("../lib/admin");

const find = (token) => AdminInvite.findOne({ tokenHash: crypto.createHash("sha256").update(String(token)).digest("hex") });
const live = (i) => i && !i.acceptedAt && !i.revokedAt && i.expiresAt > new Date();

// shown on the login page before sign-in
router.get("/:token", wrap(async (req, res) => {
  const inv = await find(req.params.token);
  if (!live(inv)) return res.status(404).json({ success: false, message: "This invite link is invalid or has expired. Ask the Super Admin for a new one." });
  const role = await AdminRole.findById(inv.roleId).select("name deletedAt").lean();
  res.json({ success: true, email: maskEmail(inv.email), role: role && !role.deletedAt ? role.name : "Admin", expiresAt: inv.expiresAt });
}));

router.post("/:token/accept", auth, wrap(async (req, res) => {
  const inv = await find(req.params.token);
  if (!live(inv)) return res.status(404).json({ success: false, message: "This invite link is invalid or has expired." });
  const user = await User.findById(req.user.id);
  if (!user || user.email !== inv.email) return res.status(403).json({ success: false, message: `This invite is for ${maskEmail(inv.email)}. Sign in with that Google account.` });
  const role = await AdminRole.findById(inv.roleId);
  if (!role || role.deletedAt) return res.status(400).json({ success: false, message: "The role for this invite no longer exists." });
  if (user.role === "admin") return res.status(409).json({ success: false, message: "You are already an admin." });
  user.role = "admin"; user.adminRoleId = role._id; user.adminAccessUntil = accessUntil(role) || undefined; await user.save();
  inv.acceptedAt = new Date(); await inv.save();
  forgetUser(user._id);
  await audit(req, "admin.invite_accept", { targetType: "user", targetId: user._id, targetLabel: user.email, detail: { role: role.name } });
  res.json({ success: true });
}));

module.exports = router;
