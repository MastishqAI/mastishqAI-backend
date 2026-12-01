// Who the admin is, roles and permissions, the admin team (invites), and the audit log.
const router = require("express").Router();
const crypto = require("crypto");
const mongoose = require("mongoose");
const { User, AdminRole, AdminInvite, AuditLog, RefreshToken, Feedback } = require("../models");
const { wrap, need, superOnly, forgetUser, forgetRoles } = require("../middleware");
const { MODULES, ACTIONS, normalize, superPerms, countPerms, totalPerms, SYSTEM_ROLES } = require("../lib/permissions");
const { audit } = require("../lib/audit");
const { paging, escapeRegex } = require("../lib/admin");
const { getOwnerId } = require("../lib/settings");
const { toCsv, toXls } = require("../lib/csv");
const { cleanRole, levelOf, accessUntil } = require("../lib/roleRules");
const { revokeAllFor } = require("../lib/session");

const DAY = 864e5;
const okId = (id) => mongoose.isValidObjectId(id);
const sha = (t) => crypto.createHash("sha256").update(t).digest("hex");
const clientUrl = () => (process.env.CLIENT_URL || "http://localhost:5173").split(",")[0].replace(/\/$/, "");
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// ---------- who am I ----------
router.get("/me", wrap(async (req, res) => {
  const u = await User.findById(req.user.id).select("name email picture adminRoleId").lean();
  const role = u.adminRoleId ? await AdminRole.findById(u.adminRoleId).select("name permissions deletedAt").lean() : null;
  const isSuper = !u.adminRoleId;
  const gone = !role || !!role.deletedAt;                // a deleted role gives no access
  const perms = isSuper ? superPerms() : normalize(gone ? {} : role.permissions || {});
  // the red count next to "Reported Question" and on the bell: learner reports nobody has looked at yet
  const reports = perms.reports?.includes("view") ? await Feedback.countDocuments({ kind: { $in: ["report_answer", "report_question"] }, status: "new" }) : 0;
  res.json({
    success: true,
    user: { id: u._id, name: u.name, email: u.email, picture: u.picture || null },
    isSuper, isOwner: String(u._id) === (await getOwnerId()),
    roleName: isSuper ? "Super Admin" : gone ? "No role" : role.name,
    perms, badges: { reports },
  });
}));

// ---------- roles (Super Admin only) ----------
async function ensureSystemRoles() {
  for (const r of SYSTEM_ROLES) await AdminRole.updateOne({ name: r.name }, { $setOnInsert: r }, { upsert: true });
}
const short = (n = "") => { const w = String(n).trim().split(/\s+/).filter(Boolean); return w.length ? `${w[0]}${w.length > 1 ? ` ${w[w.length - 1][0]}.` : ""}` : "Admin"; };
const memberOf = (people, id) => people.filter((p) => (id === "super" ? !p.adminRoleId : String(p.adminRoleId) === String(id)));
const person = (p) => ({ id: p._id, name: p.name, short: short(p.name), picture: p.picture || null });
// admins who can be given a role from the Create role screen (never the owner or a Super Admin)
const assignables = async () => (await User.find({ role: "admin", adminRoleId: { $ne: null } }).sort("name").select("name email picture adminRoleId").lean()).map((p) => ({ ...person(p), email: p.email }));

router.get("/roles", superOnly, wrap(async (req, res) => {
  await ensureSystemRoles();
  const [everyRole, people, pending, changed, last, waiting] = await Promise.all([
    AdminRole.find().sort("createdAt").lean(),
    User.find({ role: "admin" }).sort("createdAt").select("name picture adminRoleId").lean(),
    AdminInvite.countDocuments({ acceptedAt: null, revokedAt: null, expiresAt: { $gt: new Date() } }),
    AuditLog.countDocuments({ action: /^role\./, createdAt: { $gte: new Date(Date.now() - 30 * DAY) } }),
    AuditLog.findOne({ action: /^role\./ }).sort("-createdAt").select("targetLabel createdAt").lean(),
    AdminInvite.aggregate([{ $match: { acceptedAt: null, revokedAt: null, expiresAt: { $gt: new Date() } } }, { $group: { _id: "$roleId", n: { $sum: 1 } } }]),
  ]);
  const roles = everyRole.filter((r) => !r.deletedAt), deletedRoles = everyRole.filter((r) => r.deletedAt);
  const isWaiting = (r) => !r.system && waiting.some((w) => String(w._id) === String(r._id)) && !people.some((p) => String(p.adminRoleId) === String(r._id));   // invited, nobody has accepted yet
  const card = (id, r, extra) => { const m = memberOf(people, id); return { ...extra, members: m.length, people: m.slice(0, 3).map(person), names: m.slice(0, 6).map((p) => short(p.name)) }; };
  const cards = [
    card("super", null, { id: "super", name: "Super Admin", description: "Full, unrestricted access to every module, setting and role. Exactly one per workspace.", kind: "system", system: true, locked: true, permissions: totalPerms(), total: totalPerms() }),
    ...roles.map((r) => card(r._id, r, { id: r._id, name: r.name, description: r.description || "", kind: r.system ? "template" : "custom", system: !!r.system, locked: false, pending: isWaiting(r), permissions: countPerms(normalize(r.permissions)), total: totalPerms(), updatedAt: r.updatedAt })),
  ];
  const pendingRoles = cards.filter((c) => c.pending);
  const deleted = deletedRoles.map((r) => card(r._id, r, { id: r._id, name: r.name, description: r.description || "", deletedAt: r.deletedAt, permissions: countPerms(normalize(r.permissions)), total: totalPerms() }));
  res.json({
    success: true, cards, admins: people.length, pendingInvites: pending, changedThisMonth: changed, lastChange: last ? { name: last.targetLabel || "A role", at: last.createdAt } : null,
    pendingApproval: { count: pendingRoles.length, names: pendingRoles.map((c) => c.name) }, deleted,
    matrix: {
      roles: ["Super Admin", ...roles.map((r) => r.name)],
      rows: MODULES.map((m) => ({ key: m.key, label: m.label, levels: ["full", ...roles.map((r) => levelOf(normalize(r.permissions), m))] })),
    },
    modules: MODULES, actions: ACTIONS, assignable: await assignables(),
  });
}));

// the access matrix as an Excel file
router.get("/roles-export", superOnly, wrap(async (req, res) => {
  await ensureSystemRoles();
  const roles = await AdminRole.find({ deletedAt: null }).sort("createdAt").lean();
  const LV = { full: "Full", edit: "Edit", view: "View", none: "—" };
  const cols = [["Module", "label"], ["Super Admin", () => "Full"], ...roles.map((r) => [r.name, (m) => LV[levelOf(normalize(r.permissions), m)]])];
  await audit(req, "roles.export", { targetType: "roles", targetLabel: "Access matrix" });
  res.setHeader("Content-Type", "application/vnd.ms-excel; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="access-matrix-${new Date().toISOString().slice(0, 10)}.xls"`);
  res.send(toXls(MODULES, cols, "Access matrix"));
}));

router.get("/roles/:id", superOnly, wrap(async (req, res) => {
  if (!okId(req.params.id)) return res.status(404).json({ success: false, message: "Role not found" });
  const r = await AdminRole.findById(req.params.id).lean();
  if (!r || r.deletedAt) return res.status(404).json({ success: false, message: "Role not found" });
  const members = await User.find({ role: "admin", adminRoleId: r._id }).select("name picture").lean();
  res.json({ success: true, role: { id: r._id, name: r.name, description: r.description || "", system: !!r.system, permissions: normalize(r.permissions), members: members.length, people: members.map(person), sessionHours: r.sessionHours || 0, accessDays: r.accessDays || 0 }, modules: MODULES, assignable: await assignables() });
}));

// give an existing admin this role right away (the "Assign to" field)
async function assign(req, role, userId) {
  if (!userId) return null;
  if (!okId(userId)) return "Choose a member from the list.";
  const t = await User.findOne({ _id: userId, role: "admin", adminRoleId: { $ne: null } });
  if (!t) return "That member cannot be given a role from here.";
  if (String(t._id) === String(req.user.id)) return "You cannot change your own access.";
  t.adminRoleId = role._id; t.adminAccessUntil = accessUntil(role) || undefined; await t.save();
  forgetUser(t._id);
  await audit(req, "admin.role_change", { targetType: "user", targetId: t._id, targetLabel: t.email, detail: { role: role.name } });
  return null;
}

router.post("/roles", superOnly, wrap(async (req, res) => {
  const { values, error } = cleanRole(req.body);
  if (error) return res.status(400).json({ success: false, message: error });
  const clash = await AdminRole.findOne({ name: new RegExp(`^${escapeRegex(values.name)}$`, "i") });
  if (clash) return res.status(409).json({ success: false, message: clash.deletedAt ? "A deleted role has this name. Restore it from the Deleted roles tab, or choose another name." : "A role with this name already exists." });
  // check the invite details before anything is saved
  const inv = req.body.invite || {};
  if (inv.email) {
    const bad = await inviteProblem(inv.email);
    if (bad) return res.status(400).json({ success: false, message: bad });
  }
  const r = await AdminRole.create({ ...values, createdBy: req.user.id });
  await audit(req, "role.create", { targetType: "role", targetId: r._id, targetLabel: r.name, detail: { permissions: countPerms(values.permissions) } });
  let problem = await assign(req, r, req.body.assignTo);
  const invite = inv.email ? await makeInvite(req, r, inv.email, inv.name) : null;
  res.status(201).json({ success: true, id: r._id, ...(problem && { warning: problem }), ...(invite && { invite }) });
}));

router.patch("/roles/:id", superOnly, wrap(async (req, res) => {
  if (!okId(req.params.id)) return res.status(404).json({ success: false, message: "Role not found" });
  const r = await AdminRole.findById(req.params.id);
  if (!r || r.deletedAt) return res.status(404).json({ success: false, message: "Role not found" });
  if (r.system) return res.status(400).json({ success: false, message: "Built-in roles cannot be edited. Create a custom role instead." });
  const { values, error } = cleanRole(req.body);
  if (error) return res.status(400).json({ success: false, message: error });
  const clash = await AdminRole.findOne({ _id: { $ne: r._id }, name: new RegExp(`^${escapeRegex(values.name)}$`, "i") });
  if (clash) return res.status(409).json({ success: false, message: clash.deletedAt ? "A deleted role has this name. Restore it or choose another name." : "A role with this name already exists." });
  const before = countPerms(normalize(r.permissions));
  Object.assign(r, values); r.markModified("permissions");
  await r.save();
  forgetRoles();
  await audit(req, "role.update", { targetType: "role", targetId: r._id, targetLabel: r.name, detail: { permissionsBefore: before, permissionsAfter: countPerms(values.permissions) } });
  const problem = await assign(req, r, req.body.assignTo);
  res.json({ success: true, ...(problem && { warning: problem }) });
}));

// Deleting a role is allowed even while admins use it: they lose access at once and are signed out,
// and stay in the team list with "No role" until the Super Admin gives them another one.
router.delete("/roles/:id", superOnly, wrap(async (req, res) => {
  if (!okId(req.params.id)) return res.status(404).json({ success: false, message: "Role not found" });
  const r = await AdminRole.findById(req.params.id);
  if (!r || r.deletedAt) return res.status(404).json({ success: false, message: "Role not found" });
  if (r.system) return res.status(400).json({ success: false, message: "Built-in roles cannot be deleted." });
  const members = await User.find({ role: "admin", adminRoleId: r._id }).select("name").lean();
  for (const m of members) { await revokeAllFor(m._id); forgetUser(m._id); }
  await AdminInvite.updateMany({ roleId: r._id, acceptedAt: null, revokedAt: null }, { revokedAt: new Date() });
  r.deletedAt = new Date(); r.deletedBy = req.user.id; await r.save();            // kept, so it can be restored
  forgetRoles();
  await audit(req, "role.delete", { targetType: "role", targetId: r._id, targetLabel: r.name, detail: { members: members.map((m) => m.name) } });
  res.json({ success: true, affected: members.length });
}));

// bring a deleted role back: its members get their access again the next time they sign in
router.post("/roles/:id/restore", superOnly, wrap(async (req, res) => {
  if (!okId(req.params.id)) return res.status(404).json({ success: false, message: "Role not found" });
  const r = await AdminRole.findById(req.params.id);
  if (!r || !r.deletedAt) return res.status(404).json({ success: false, message: "That role is not in Deleted roles." });
  const clash = await AdminRole.findOne({ _id: { $ne: r._id }, deletedAt: null, name: new RegExp(`^${escapeRegex(r.name)}$`, "i") });
  if (clash) return res.status(409).json({ success: false, message: "A role with this name exists now. Rename or delete it first." });
  r.deletedAt = undefined; r.deletedBy = undefined; await r.save();
  forgetRoles();
  const members = await User.find({ role: "admin", adminRoleId: r._id }).select("_id").lean();
  members.forEach((m) => forgetUser(m._id));
  await audit(req, "role.restore", { targetType: "role", targetId: r._id, targetLabel: r.name, detail: { members: members.length } });
  res.json({ success: true, members: members.length });
}));

// ---------- invites (used by Create role and by Admin team) ----------
async function inviteProblem(email) {
  const e = String(email || "").trim().toLowerCase();
  if (!EMAIL.test(e)) return "Enter a valid email address.";
  const existing = await User.findOne({ email: e }).select("role").lean();
  if (existing?.role === "admin") return "This person is already an admin. Choose them under \"Assign to a member\" or change their role in Admin team.";
  return "";
}
async function makeInvite(req, role, email, name) {
  const e = String(email).trim().toLowerCase();
  await AdminInvite.updateMany({ email: e, acceptedAt: null, revokedAt: null }, { revokedAt: new Date() });   // one live invite per email
  const token = crypto.randomBytes(24).toString("base64url");
  const inv = await AdminInvite.create({ email: e, name: String(name || "").replace(/\s+/g, " ").trim().slice(0, 80), roleId: role._id, tokenHash: sha(token), invitedBy: req.user.id, expiresAt: new Date(Date.now() + 7 * DAY) });
  await audit(req, "admin.invite", { targetType: "invite", targetId: inv._id, targetLabel: e, detail: { role: role.name } });
  // the link is shown once: only its hash is stored
  return { link: `${clientUrl()}/admin/login?invite=${token}`, email: e, name: inv.name, role: role.name, expiresAt: inv.expiresAt };
}

// ---------- admin team (Super Admin only) ----------
router.get("/team", superOnly, wrap(async (req, res) => {
  const owner = await getOwnerId();
  const [admins, roles, invites] = await Promise.all([
    User.find({ role: "admin" }).sort("createdAt").select("name email picture status adminRoleId createdAt").lean(),
    AdminRole.find({ deletedAt: null }).select("name").lean(),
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
  if (!role || role.deletedAt) return res.status(400).json({ success: false, message: "That role no longer exists." });
  const existing = await User.findOne({ email }).select("role").lean();
  if (existing?.role === "admin") return res.status(409).json({ success: false, message: "This person is already an admin." });
  const inv = await makeInvite(req, role, email, req.body.name);
  res.status(201).json({ success: true, link: inv.link, email, role: role.name, expiresAt: inv.expiresAt });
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
  if (!role || role.deletedAt) return res.status(400).json({ success: false, message: "That role no longer exists." });
  t.adminRoleId = role._id; t.adminAccessUntil = accessUntil(role) || undefined; await t.save();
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
  res.setHeader("Content-Type", "application/vnd.ms-excel; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="audit-log-${new Date().toISOString().slice(0, 10)}.xls"`);
  res.send(toXls(rows, [["Time", "createdAt"], ["Admin", "actorName"], ["Action", "action"], ["Target", "targetLabel"], ["Details", (r) => (r.detail ? JSON.stringify(r.detail) : "")], ["IP", "ip"]], "Audit log"));
}));

module.exports = router;
