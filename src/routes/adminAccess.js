// Who the admin is, roles and permissions, the admin team (invites), and the audit log.
const router = require("express").Router();
const crypto = require("crypto");
const mongoose = require("mongoose");
const { User, AdminRole, AdminInvite, AuditLog, RefreshToken } = require("../models");
const { wrap, need, superOnly, forgetUser, forgetRoles } = require("../middleware");
const { MODULES, ACTIONS, normalize, superPerms, countPerms, totalPerms, SYSTEM_ROLES } = require("../lib/permissions");
const { audit } = require("../lib/audit");
const { paging, escapeRegex } = require("../lib/admin");
const { getOwnerId } = require("../lib/settings");
const { toCsv } = require("../lib/csv");
const { revokeAllFor } = require("../lib/session");

const DAY = 864e5;
const okId = (id) => mongoose.isValidObjectId(id);
const sha = (t) => crypto.createHash("sha256").update(t).digest("hex");
const clientUrl = () => (process.env.CLIENT_URL || "http://localhost:5173").split(",")[0].replace(/\/$/, "");
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// ---------- who am I ----------
router.get("/me", wrap(async (req, res) => {
  const u = await User.findById(req.user.id).select("name email picture adminRoleId").lean();
  const role = u.adminRoleId ? await AdminRole.findById(u.adminRoleId).select("name permissions").lean() : null;
  const isSuper = !u.adminRoleId;
  res.json({
    success: true,
    user: { id: u._id, name: u.name, email: u.email, picture: u.picture || null },
    isSuper, isOwner: String(u._id) === (await getOwnerId()),
    roleName: isSuper ? "Super Admin" : role?.name || "No role",
    perms: isSuper ? superPerms() : normalize(role?.permissions || {}),
  });
}));

// ---------- roles (Super Admin only) ----------
async function ensureSystemRoles() {
  for (const r of SYSTEM_ROLES) await AdminRole.updateOne({ name: r.name }, { $setOnInsert: r }, { upsert: true });
}
const level = (perms, m) => {
  const a = perms?.[m.key] || [];
  if (!a.length) return "none";
  if (a.length === m.actions.length) return "full";
  return a.some((x) => ["create", "edit", "delete", "approve"].includes(x)) ? "edit" : "view";
};

router.get("/roles", superOnly, wrap(async (req, res) => {
  await ensureSystemRoles();
  const [roles, counts, admins, pending, changed] = await Promise.all([
    AdminRole.find().sort("createdAt").lean(),
    User.aggregate([{ $match: { role: "admin", adminRoleId: { $ne: null } } }, { $group: { _id: "$adminRoleId", n: { $sum: 1 } } }]),
    User.countDocuments({ role: "admin" }),
    AdminInvite.countDocuments({ acceptedAt: null, revokedAt: null, expiresAt: { $gt: new Date() } }),
    AuditLog.countDocuments({ action: /^role\./, createdAt: { $gte: new Date(Date.now() - 30 * DAY) } }),
  ]);
  const supers = await User.countDocuments({ role: "admin", adminRoleId: null });
  const cards = [
    { id: "super", name: "Super Admin", description: "Full, unrestricted access to every module. Exactly one owner per workspace; cannot be edited or deleted.", system: true, locked: true, members: supers, permissions: totalPerms(), total: totalPerms() },
    ...roles.map((r) => ({ id: r._id, name: r.name, description: r.description || "", system: !!r.system, locked: false, members: counts.find((c) => String(c._id) === String(r._id))?.n || 0, permissions: countPerms(normalize(r.permissions)), total: totalPerms(), updatedAt: r.updatedAt })),
  ];
  res.json({
    success: true, cards, admins, pendingInvites: pending, changedThisMonth: changed,
    matrix: {
      roles: ["Super Admin", ...roles.map((r) => r.name)],
      rows: MODULES.map((m) => ({ key: m.key, label: m.label, levels: ["full", ...roles.map((r) => level(normalize(r.permissions), m))] })),
    },
    modules: MODULES, actions: ACTIONS,
  });
}));

function cleanRole(body = {}) {
  const name = String(body.name || "").replace(/\s+/g, " ").trim();
  if (name.length < 3 || name.length > 60) return { error: "Role name must be 3 to 60 characters." };
  if (/^super\s*admin$/i.test(name)) return { error: "That name is reserved." };
  const description = String(body.description || "").trim().slice(0, 300);
  const permissions = normalize(body.permissions);
  if (!countPerms(permissions)) return { error: "Choose at least one permission." };
  return { values: { name, description, permissions } };
}

router.get("/roles/:id", superOnly, wrap(async (req, res) => {
  if (!okId(req.params.id)) return res.status(404).json({ success: false, message: "Role not found" });
  const r = await AdminRole.findById(req.params.id).lean();
  if (!r) return res.status(404).json({ success: false, message: "Role not found" });
  const members = await User.countDocuments({ role: "admin", adminRoleId: r._id });
  res.json({ success: true, role: { id: r._id, name: r.name, description: r.description || "", system: !!r.system, permissions: normalize(r.permissions), members }, modules: MODULES });
}));

router.post("/roles", superOnly, wrap(async (req, res) => {
  const { values, error } = cleanRole(req.body);
  if (error) return res.status(400).json({ success: false, message: error });
  if (await AdminRole.findOne({ name: new RegExp(`^${escapeRegex(values.name)}$`, "i") })) return res.status(409).json({ success: false, message: "A role with this name already exists." });
  const r = await AdminRole.create({ ...values, createdBy: req.user.id });
  await audit(req, "role.create", { targetType: "role", targetId: r._id, targetLabel: r.name, detail: { permissions: countPerms(values.permissions) } });
  res.status(201).json({ success: true, id: r._id });
}));

router.patch("/roles/:id", superOnly, wrap(async (req, res) => {
  if (!okId(req.params.id)) return res.status(404).json({ success: false, message: "Role not found" });
  const r = await AdminRole.findById(req.params.id);
  if (!r) return res.status(404).json({ success: false, message: "Role not found" });
  if (r.system) return res.status(400).json({ success: false, message: "Built-in roles cannot be edited. Create a custom role instead." });
  const { values, error } = cleanRole(req.body);
  if (error) return res.status(400).json({ success: false, message: error });
  const clash = await AdminRole.findOne({ _id: { $ne: r._id }, name: new RegExp(`^${escapeRegex(values.name)}$`, "i") });
  if (clash) return res.status(409).json({ success: false, message: "A role with this name already exists." });
  const before = countPerms(normalize(r.permissions));
  Object.assign(r, values); r.markModified("permissions");
  await r.save();
  forgetRoles();
  await audit(req, "role.update", { targetType: "role", targetId: r._id, targetLabel: r.name, detail: { permissionsBefore: before, permissionsAfter: countPerms(values.permissions) } });
  res.json({ success: true });
}));

router.delete("/roles/:id", superOnly, wrap(async (req, res) => {
  if (!okId(req.params.id)) return res.status(404).json({ success: false, message: "Role not found" });
  const r = await AdminRole.findById(req.params.id);
  if (!r) return res.status(404).json({ success: false, message: "Role not found" });
  if (r.system) return res.status(400).json({ success: false, message: "Built-in roles cannot be deleted." });
  const members = await User.countDocuments({ role: "admin", adminRoleId: r._id });
  if (members) return res.status(400).json({ success: false, message: `${members} admin${members > 1 ? "s use" : " uses"} this role. Move them to another role first.` });
  await AdminInvite.updateMany({ roleId: r._id, acceptedAt: null, revokedAt: null }, { revokedAt: new Date() });
  await r.deleteOne();
  forgetRoles();
  await audit(req, "role.delete", { targetType: "role", targetId: r._id, targetLabel: r.name });
  res.json({ success: true });
}));

// ---------- admin team (Super Admin only) ----------
router.get("/team", superOnly, wrap(async (req, res) => {
  const owner = await getOwnerId();
  const [admins, roles, invites] = await Promise.all([
    User.find({ role: "admin" }).sort("createdAt").select("name email picture status adminRoleId createdAt").lean(),
    AdminRole.find().select("name").lean(),
    AdminInvite.find({ acceptedAt: null, revokedAt: null, expiresAt: { $gt: new Date() } }).sort("-createdAt").populate("roleId", "name").lean(),
  ]);
  const logins = await RefreshToken.aggregate([{ $match: { userId: { $in: admins.map((a) => a._id) } } }, { $group: { _id: "$userId", at: { $max: "$createdAt" } } }]);
  res.json({
    success: true,
    admins: admins.map((a) => ({
      id: a._id, name: a.name, email: a.email, picture: a.picture || null, status: a.status || "active", owner: String(a._id) === owner,
      roleId: a.adminRoleId ? String(a.adminRoleId) : "super", roleName: a.adminRoleId ? roles.find((r) => String(r._id) === String(a.adminRoleId))?.name || "No role" : "Super Admin",
      lastLogin: logins.find((l) => String(l._id) === String(a._id))?.at || null, joined: a.createdAt, self: String(a._id) === String(req.user.id),
    })),
    invites: invites.map((i) => ({ id: i._id, email: i.email, roleName: i.roleId?.name || "Deleted role", expiresAt: i.expiresAt, invitedAt: i.createdAt })),
    roles: roles.map((r) => ({ id: r._id, name: r.name })),
  });
}));

router.post("/team/invite", superOnly, wrap(async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  if (!EMAIL.test(email)) return res.status(400).json({ success: false, message: "Enter a valid email address." });
  if (!okId(req.body.roleId)) return res.status(400).json({ success: false, message: "Choose a role." });
  const role = await AdminRole.findById(req.body.roleId).lean();
  if (!role) return res.status(400).json({ success: false, message: "That role no longer exists." });
  const existing = await User.findOne({ email }).select("role").lean();
  if (existing?.role === "admin") return res.status(409).json({ success: false, message: "This person is already an admin." });
  await AdminInvite.updateMany({ email, acceptedAt: null, revokedAt: null }, { revokedAt: new Date() });   // one live invite per email
  const token = crypto.randomBytes(24).toString("base64url");
  const inv = await AdminInvite.create({ email, roleId: role._id, tokenHash: sha(token), invitedBy: req.user.id, expiresAt: new Date(Date.now() + 7 * DAY) });
  await audit(req, "admin.invite", { targetType: "invite", targetId: inv._id, targetLabel: email, detail: { role: role.name } });
  // the link is shown once: only its hash is stored
  res.status(201).json({ success: true, link: `${clientUrl()}/admin/login?invite=${token}`, email, role: role.name, expiresAt: inv.expiresAt });
}));

router.delete("/team/invites/:id", superOnly, wrap(async (req, res) => {
  if (!okId(req.params.id)) return res.status(404).json({ success: false, message: "Invite not found" });
  const inv = await AdminInvite.findOneAndUpdate({ _id: req.params.id, acceptedAt: null, revokedAt: null }, { revokedAt: new Date() });
  if (!inv) return res.status(404).json({ success: false, message: "Invite not found" });
  await audit(req, "admin.invite_revoke", { targetType: "invite", targetId: inv._id, targetLabel: inv.email });
  res.json({ success: true });
}));

async function teamTarget(req, res) {
  if (!okId(req.params.id)) { res.status(404).json({ success: false, message: "Admin not found" }); return null; }
  const t = await User.findOne({ _id: req.params.id, role: "admin" });
  if (!t) { res.status(404).json({ success: false, message: "Admin not found" }); return null; }
  if (String(t._id) === String(req.user.id)) { res.status(400).json({ success: false, message: "You cannot change your own access." }); return null; }
  if (String(t._id) === (await getOwnerId())) { res.status(400).json({ success: false, message: "The owner's access can only change by transferring ownership (Settings → Security)." }); return null; }
  return t;
}

router.patch("/team/:id", superOnly, wrap(async (req, res) => {
  const t = await teamTarget(req, res); if (!t) return;
  if (!okId(req.body.roleId)) return res.status(400).json({ success: false, message: "Choose a role." });
  const role = await AdminRole.findById(req.body.roleId).lean();
  if (!role) return res.status(400).json({ success: false, message: "That role no longer exists." });
  t.adminRoleId = role._id; await t.save();
  forgetUser(t._id);
  await audit(req, "admin.role_change", { targetType: "user", targetId: t._id, targetLabel: t.email, detail: { role: role.name } });
  res.json({ success: true });
}));

router.delete("/team/:id", superOnly, wrap(async (req, res) => {
  const t = await teamTarget(req, res); if (!t) return;
  t.role = "student"; t.adminRoleId = undefined; await t.save();
  await revokeAllFor(t._id);
  forgetUser(t._id);
  await audit(req, "admin.deactivate", { targetType: "user", targetId: t._id, targetLabel: t.email });
  res.json({ success: true });
}));

// ---------- audit log ----------
function auditFilter(q = {}) {
  const f = {};
  if (q.action) f.action = new RegExp(`^${escapeRegex(String(q.action).slice(0, 40))}`);
  if (q.q) { const rx = new RegExp(escapeRegex(String(q.q).slice(0, 60)), "i"); f.$or = [{ actorName: rx }, { targetLabel: rx }, { action: rx }]; }
  const from = Date.parse(q.from), to = Date.parse(q.to);
  if (from || to) f.createdAt = { ...(from && { $gte: new Date(from) }), ...(to && { $lt: new Date(to + DAY) }) };
  return f;
}
const entry = (a) => ({ id: a._id, actor: a.actorName || "Admin", action: a.action, target: a.targetLabel || "", detail: a.detail || null, at: a.createdAt, ip: a.ip || "" });

router.get("/audit", need("audit"), wrap(async (req, res) => {
  const { limit, page, skip } = paging(req.query, { max: 100, def: 20 });
  const f = auditFilter(req.query);
  const [rows, total, actions] = await Promise.all([AuditLog.find(f).sort("-createdAt").skip(skip).limit(limit).lean(), AuditLog.countDocuments(f), AuditLog.distinct("action")]);
  res.json({ success: true, total, page, pages: Math.max(1, Math.ceil(total / limit)), limit, entries: rows.map(entry), actions: actions.sort() });
}));

router.get("/audit/export", need("audit", "export"), wrap(async (req, res) => {
  const rows = await AuditLog.find(auditFilter(req.query)).sort("-createdAt").limit(5000).lean();
  await audit(req, "audit.export", { targetType: "audit", detail: { rows: rows.length } });
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="audit-log-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(toCsv(rows, [["Time", "createdAt"], ["Admin", "actorName"], ["Action", "action"], ["Target", "targetLabel"], ["Details", (r) => (r.detail ? JSON.stringify(r.detail) : "")], ["IP", "ip"]]));
}));

module.exports = router;
