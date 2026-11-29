// Turns the pages of a scanned PDF into JPEG images so the vision model can read them.
// (A scanned PDF has no text layer, and sending the PDF itself to the model returns only an apology.)
// On the server we use poppler's pdftoppm (installed with `dnf install poppler-utils`): fast and independent of the Node version.
// Where it is not installed (a developer's laptop) we fall back to pdfjs-dist + @napi-rs/canvas, which run in plain Node 20+.

const { execFile } = require("child_process");
const { promisify } = require("util");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const run = promisify(execFile);

const MAX_SIDE = 1600;      // longest edge in pixels: sharp enough for small print, small enough to keep each page cheap

async function viaPoppler(buffer, { maxPages, maxSide }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pages-"));
  try {
    const pdf = path.join(dir, "in.pdf");
    await fs.writeFile(pdf, buffer);
    const info = await run("pdfinfo", [pdf], { timeout: 30000 });     // ENOENT here means poppler is not installed
    const total = Number((info.stdout.match(/^Pages:\s+(\d+)/m) || [])[1]);
    if (!total) throw new Error("not a readable PDF");
    const last = Math.min(total, maxPages);
    await run("pdftoppm", ["-jpeg", "-jpegopt", "quality=85", "-scale-to", String(maxSide), "-f", "1", "-l", String(last), pdf, path.join(dir, "p")], { timeout: 120000 });
    const files = (await fs.readdir(dir)).filter((f) => /^p-\d+\.jpg$/.test(f)).sort();
    const pages = [];
    for (const f of files) {
      const n = Number(f.match(/^p-(\d+)\.jpg$/)[1]);
      pages.push({ n, dataUrl: `data:image/jpeg;base64,${(await fs.readFile(path.join(dir, f))).toString("base64")}` });
    }
    return { pages, total };
  } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

async function viaPdfjs(buffer, { maxPages, maxSide }) {
  const { createCanvas } = require("@napi-rs/canvas");
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: new Uint8Array(buffer), isEvalSupported: false, useSystemFonts: false, verbosity: 0 });
  const doc = await task.promise;
  const total = doc.numPages;
  const pages = [];
  try {
    for (let n = 1; n <= Math.min(total, maxPages); n++) {
      const page = await doc.getPage(n);
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(3, maxSide / Math.max(base.width, base.height));
      const viewport = page.getViewport({ scale });
      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, canvas.width, canvas.height);   // PDFs are transparent: put them on white
      await page.render({ canvasContext: ctx, viewport }).promise;
      pages.push({ n, dataUrl: `data:image/jpeg;base64,${canvas.toBuffer("image/jpeg", 85).toString("base64")}` });
      page.cleanup();
    }
  } finally { await task.destroy().catch(() => {}); }
  return { pages, total };
}

async function renderPdfPages(buffer, { maxPages = 40, maxSide = MAX_SIDE } = {}) {
  try { return await viaPoppler(buffer, { maxPages, maxSide }); }
  catch (e) { if (e.code !== "ENOENT") throw e; }          // poppler missing: use the pure-Node path
  return viaPdfjs(buffer, { maxPages, maxSide });
}

module.exports = { renderPdfPages, MAX_SIDE };
