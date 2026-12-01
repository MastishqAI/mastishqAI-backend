// Settings > Branding (A.19.3): logo, dark logo and favicon, plus the sender name and footer used in emails.
// Changes are kept as a draft until the admin publishes them. Published logos are served publicly at /api/brand/:slot.
const router = require("express").Router();
const { Setting, User } = require("../models");
const { wrap, need } = require("../middleware");
const { audit } = require("../lib/audit");

const KEY = "branding";
const SLOTS = { logo: "Primary logo", logoDark: "Logo on dark", favicon: "Favicon & app icon" };
const MAX_BYTES = 200 * 1024;
const MIME = { logo: ["image/svg+xml", "image/png", "image/jpeg", "image/webp"], logoDark: ["image/svg+xml", "image/png", "image/jpeg", "image/webp"], favicon: ["image/svg+xml", "image/png", "image/x-icon", "image/vnd.microsoft.icon"] };
const TEXT = ["senderName", "emailFooter"];

const empty = () => ({ logo: null, logoDark: null, favicon: null, senderName: "", emailFooter: "" });
async function load() {
  const row = await Setting.findOne({ key: KEY }).lean();
  const v = row?.value || {};
  return { draft: { ...empty(), ...(v.draft || v.published || {}) }, published: { ...empty(), ...(v.published || {}) }, version: v.version || 0, editedAt: v.editedAt || null, editedBy: v.editedBy || "", publishedAt: v.publishedAt || null };
}
const save = (b) => Setting.updateOne({ key: KEY }, { $set: { value: b } }, { upsert: true });

const sameAsset = (a, b) => (a?.data || "") === (b?.data || "");
const changes = (d, p) => [
  ...Object.keys(SLOTS).filter((k) => !sameAsset(d[k], p[k])).map((k) => SLOTS[k]),
  ...TEXT.filter((k) => (d[k] || "") !== (p[k] || "")).map((k) => (k === "senderName" ? "Sender name" : "Email footer")),
];
const asset = (a) => (a ? { name: a.name, mime: a.mime, size: a.size, at: a.at, dataUrl: `data:${a.mime};base64,${a.data}` } : null);
const out = (b) => ({
  success: true,
  draft: { logo: asset(b.draft.logo), logoDark: asset(b.draft.logoDark), favicon: asset(b.draft.favicon), senderName: b.draft.senderName, emailFooter: b.draft.emailFooter },
  published: { logo: !!b.published.logo, logoDark: !!b.published.logoDark, favicon: !!b.published.favicon, senderName: b.published.senderName, emailFooter: b.published.emailFooter },
  changes: changes(b.draft, b.published), version: b.version, editedAt: b.editedAt, editedBy: b.editedBy, publishedAt: b.publishedAt,
  limits: { maxKb: MAX_BYTES / 1024, mime: MIME },
});
const touch = async (req, b) => { b.editedAt = new Date(); b.editedBy = (await User.findById(req.user.id).select("name").lean())?.name || "Admin"; };

router.get("/branding", need("settings"), wrap(async (req, res) => res.json({ ...out(await load()), canEdit: true })));

router.post("/branding/logo", need("settings", "edit"), wrap(async (req, res) => {
  const slot = String(req.body.slot || "");
  if (!SLOTS[slot]) return res.status(400).json({ success: false, message: "Choose which image to replace." });
  const mime = String(req.body.mime || "").toLowerCase();
  if (!MIME[slot].includes(mime)) return res.status(400).json({ success: false, message: `Use ${slot === "favicon" ? "an SVG, PNG or ICO" : "an SVG, PNG, JPG or WebP"} file.` });
  const data = String(req.body.data || "").replace(/^data:[^,]*,/, "");
  if (!/^[A-Za-z0-9+/=]+$/.test(data)) return res.status(400).json({ success: false, message: "That file could not be read." });
  const buf = Buffer.from(data, "base64");
  if (!buf.length) return res.status(400).json({ success: false, message: "That file is empty." });
  if (buf.length > MAX_BYTES) return res.status(400).json({ success: false, message: `The file is too large. Keep it under ${MAX_BYTES / 1024} KB.` });
  if (mime === "image/svg+xml" && /<script|on\w+\s*=|javascript:|<foreignObject/i.test(buf.toString("utf8"))) return res.status(400).json({ success: false, message: "That SVG contains scripts, which are not allowed." });
  const b = await load();
  b.draft[slot] = { name: String(req.body.name || "image").replace(/[^\w. -]/g, "").slice(0, 80) || "image", mime, size: buf.length, data: buf.toString("base64"), at: new Date() };
  await touch(req, b); await save(b);
  await audit(req, "branding.edit", { targetType: "settings", targetLabel: SLOTS[slot], detail: { action: "replaced", size: buf.length } });
  res.json(out(b));
}));

router.delete("/branding/logo/:slot", need("settings", "edit"), wrap(async (req, res) => {
  const slot = req.params.slot;
  if (!SLOTS[slot]) return res.status(404).json({ success: false, message: "Not found" });
  const b = await load(); b.draft[slot] = null; await touch(req, b); await save(b);
  await audit(req, "branding.edit", { targetType: "settings", targetLabel: SLOTS[slot], detail: { action: "removed" } });
  res.json(out(b));
}));

router.patch("/branding", need("settings", "edit"), wrap(async (req, res) => {
  const b = await load();
  if (req.body.senderName !== undefined) { const n = String(req.body.senderName).replace(/\s+/g, " ").trim().slice(0, 80); if (n.length < 2) return res.status(400).json({ success: false, message: "The sender name must be at least 2 characters." }); b.draft.senderName = n; }
  if (req.body.emailFooter !== undefined) b.draft.emailFooter = String(req.body.emailFooter).trim().slice(0, 300);
  await touch(req, b); await save(b);
  await audit(req, "branding.edit", { targetType: "settings", targetLabel: "Email sender & footer", detail: { action: "edited" } });
  res.json(out(b));
}));

router.post("/branding/discard", need("settings", "edit"), wrap(async (req, res) => {
  const b = await load(); b.draft = { ...empty(), ...b.published }; await touch(req, b); await save(b);
  await audit(req, "branding.edit", { targetType: "settings", targetLabel: "Branding", detail: { action: "discarded" } });
  res.json(out(b));
}));

router.post("/branding/publish", need("settings", "edit"), wrap(async (req, res) => {
  const b = await load();
  const list = changes(b.draft, b.published);
  if (!list.length) return res.status(400).json({ success: false, message: "There is nothing to publish." });
  b.published = JSON.parse(JSON.stringify(b.draft)); b.version += 1; b.publishedAt = new Date(); await touch(req, b); await save(b);
  await audit(req, "branding.publish", { targetType: "settings", targetLabel: "Branding", detail: { changes: list, version: b.version } });
  res.json(out(b));
}));

// public: what the learner app shows
const publicRouter = require("express").Router();
const NAME = { logo: "logo", "logo-dark": "logoDark", favicon: "favicon" };
publicRouter.get("/brand", wrap(async (req, res) => {
  const b = await load();
  res.json({ success: true, version: b.version, logo: !!b.published.logo, logoDark: !!b.published.logoDark, favicon: !!b.published.favicon });
}));
publicRouter.get("/brand/:slot", wrap(async (req, res) => {
  const slot = NAME[req.params.slot];
  const a = slot && (await load()).published[slot];
  if (!a) return res.status(404).end();
  res.setHeader("Content-Type", a.mime);
  res.setHeader("Cache-Control", "public, max-age=300");
  res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  res.send(Buffer.from(a.data, "base64"));
}));

module.exports = router;
module.exports.publicRouter = publicRouter;
