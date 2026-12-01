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

// An Excel file (.xls, "XML Spreadsheet 2003"): opens directly in Excel, Google Sheets and LibreOffice, no extra library.
// Text cells are stored as text, so a value like =1+1 is never run as a formula.
const esc = (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
function xcell(v) {
  if (v == null || v === "") return '<Cell><Data ss:Type="String"></Data></Cell>';
  if (typeof v === "number" && Number.isFinite(v)) return `<Cell><Data ss:Type="Number">${v}</Data></Cell>`;
  if (v instanceof Date) return `<Cell ss:StyleID="d"><Data ss:Type="DateTime">${v.toISOString().slice(0, 19)}</Data></Cell>`;
  return `<Cell><Data ss:Type="String">${esc(v)}</Data></Cell>`;
}
function toXls(rows, columns, sheet = "Sheet1") {
  const head = `<Row>${columns.map(([h]) => `<Cell ss:StyleID="h"><Data ss:Type="String">${esc(h)}</Data></Cell>`).join("")}</Row>`;
  const body = rows.map((r) => `<Row>${columns.map(([, k]) => xcell(typeof k === "function" ? k(r) : r[k])).join("")}</Row>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?><?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
<Styles><Style ss:ID="h"><Font ss:Bold="1"/><Interior ss:Color="#E8F4FD" ss:Pattern="Solid"/></Style><Style ss:ID="d"><NumberFormat ss:Format="yyyy\-mm\-dd\ hh:mm"/></Style></Styles>
<Worksheet ss:Name="${esc(String(sheet).slice(0, 31))}"><Table>${head}${body}</Table></Worksheet></Workbook>`;
}

module.exports = { toCsv, toXls, parseCsv, cell };
