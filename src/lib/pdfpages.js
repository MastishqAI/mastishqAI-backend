// Turns the pages of a scanned PDF into JPEG images so the vision model can read them.
// (A scanned PDF has no text layer, and sending the PDF itself to the model returns only an apology.)
// pdfjs-dist (Apache-2.0) draws the page; @napi-rs/canvas (MIT) provides the canvas. Both run in plain Node, no system tools needed.

const MAX_SIDE = 1600;      // longest edge in pixels: sharp enough for small print, small enough to keep each page cheap

async function renderPdfPages(buffer, { maxPages = 40, maxSide = MAX_SIDE } = {}) {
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

module.exports = { renderPdfPages, MAX_SIDE };
