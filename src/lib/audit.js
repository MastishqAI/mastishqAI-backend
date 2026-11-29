// Writes one AuditLog row per admin action. Never throws: a logging problem must not undo a real change.
const { AuditLog, User } = require("../models");

async function audit(req, action, { targetType, targetId, targetLabel, detail } = {}) {
  try {
    const actor = await User.findById(req.user.id).select("name").lean();
    await AuditLog.create({
      actorId: req.user.id, actorName: actor?.name || "", action,
      targetType, targetId: targetId ? String(targetId) : undefined, targetLabel, detail, ip: req.ip,
    });
  } catch (e) { console.error("audit log failed:", e.message); }
}

module.exports = { audit };
