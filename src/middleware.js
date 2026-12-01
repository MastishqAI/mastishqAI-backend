const jwt = require("jsonwebtoken");

const ACCESS_TTL = process.env.ACCESS_TOKEN_TTL || "15m";
// short-lived access token (HS256, pinned so "alg: none" / other algorithms are rejected)
const sign = (user) =>
  jwt.sign({ id: user._id.toString(), role: user.role }, process.env.JWT_SECRET, { expiresIn: ACCESS_TTL, algorithm: "HS256" });

// The token proves who someone is, but a suspended or demoted account must lose access before the token
// expires. So the account's current status and role are looked up (cached for a few seconds).
const STATE_TTL = 15000;
const states = new Map();
async function userState(id) {
  const hit = states.get(id);
  if (hit && hit.at > Date.now() - STATE_TTL) return hit.v;
  const { User } = require("./models");
  const u = await User.findById(id).select("role status adminRoleId adminAccessUntil").lean();
  const v = u ? { role: u.role, status: u.status || "active", adminRoleId: u.adminRoleId ? String(u.adminRoleId) : null, accessUntil: u.adminAccessUntil || null } : null;
  states.set(id, { v, at: Date.now() });
  if (states.size > 5000) states.clear();
  return v;
}
const forgetUser = (id) => states.delete(String(id));

async function auth(req, res, next) {
  let decoded;
  try {
    const token = (req.headers.authorization || "").split(" ")[1];
    decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] });
  } catch {
    return res.status(401).json({ success: false, message: "Invalid or expired token" });
  }
  try {
    const st = await userState(decoded.id);
    if (!st) return res.status(401).json({ success: false, message: "Invalid or expired token" });
    if (st.status === "suspended") return res.status(403).json({ success: false, code: "suspended", message: "This account has been suspended. Please contact support." });
    if (st.role === "admin" && st.accessUntil && new Date(st.accessUntil).getTime() <= Date.now()) return res.status(403).json({ success: false, code: "access_expired", message: "Your admin access has ended. Ask the Super Admin to renew it." });
    req.user = { id: decoded.id, role: st.role, adminRoleId: st.adminRoleId };
    next();
  } catch (e) { next(e); }
}

// ---- admin permissions ----
// A Super Admin (admin without a custom role) can do everything; others get what their role allows.
const roleCache = new Map();
async function permsFor(adminRoleId) {
  if (!adminRoleId) return null;                       // null = Super Admin
  const hit = roleCache.get(adminRoleId);
  if (hit && hit.at > Date.now() - STATE_TTL) return hit.perms;
  const { AdminRole } = require("./models");
  const r = await AdminRole.findById(adminRoleId).select("permissions maskPii deletedAt").lean();
  const perms = r && !r.deletedAt ? r.permissions || {} : {};          // a deleted role gives no access (restoring it gives access back)
  roleCache.set(adminRoleId, { perms, mask: !!r?.maskPii, at: Date.now() });
  return perms;
}
const forgetRoles = () => roleCache.clear();
const maskPiiFor = async (user) => {
  if (!user.adminRoleId) return false;
  await permsFor(user.adminRoleId);
  return !!roleCache.get(user.adminRoleId)?.mask;
};

// route guard: need("learners", "edit")
const need = (module, action = "view") => async (req, res, next) => {
  try {
    if (req.user?.role !== "admin") return res.status(403).json({ success: false, message: "Forbidden" });
    const { allows } = require("./lib/permissions");
    const perms = await permsFor(req.user.adminRoleId);
    if (!allows(perms, module, action)) return res.status(403).json({ success: false, code: "no_permission", message: "Your role does not allow this." });
    req.perms = perms;
    next();
  } catch (e) { next(e); }
};
const superOnly = (req, res, next) => (req.user?.role === "admin" && !req.user.adminRoleId ? next() : res.status(403).json({ success: false, code: "super_only", message: "Only the Super Admin can do this." }));

const requireRole = (...roles) => (req, res, next) =>
  roles.includes(req.user.role)
    ? next()
    : res.status(403).json({ success: false, message: "Forbidden" });

// wraps async handlers so thrown errors become JSON 500s instead of crashes
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function errorHandler(err, req, res, _next) {
  console.error(err);
  if (err.name === "CastError") return res.status(400).json({ success: false, message: "Invalid id" });
  res.status(err.status || 500).json({ success: false, message: err.message || "Server error" });
}

module.exports = { sign, auth, requireRole, wrap, errorHandler, forgetUser, need, superOnly, permsFor, forgetRoles, maskPiiFor };
