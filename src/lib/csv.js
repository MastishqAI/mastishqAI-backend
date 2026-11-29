// Small CSV helpers (no dependency). Output is safe to open in a spreadsheet: cells that start with = + - @ are neutralised.

function cell(v) {
  if (v == null) return "";
  let s = v instanceof Date ? v.toISOString() : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// rows: array of objects; columns: [[header, key | fn]]
function toCsv(rows, columns) {
  const head = columns.map(([h]) => cell(h)).join(",");
  const body = rows.map((r) => columns.map(([, k]) => cell(typeof k === "function" ? k(r) : r[k])).join(","));
  return [head, ...body].join("\r\n") + "\r\n";
}

// RFC 4180-style parser: quoted fields, doubled quotes, commas and newlines inside quotes
function parseCsv(text = "") {
  const rows = [];
  let row = [], field = "", q = false;
  const s = String(text).replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"') { if (s[i + 1] === '"') { field += '"'; i++; } else q = false; } else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && s[i + 1] === "\n") i++; row.push(field); field = ""; if (row.some((x) => x !== "")) rows.push(row); row = []; }
    else field += c;
  }
  row.push(field);
  if (row.some((x) => x !== "")) rows.push(row);
  return rows;
}

module.exports = { toCsv, parseCsv, cell };
