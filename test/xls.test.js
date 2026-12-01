const test = require("node:test");
const assert = require("node:assert/strict");
const { toXls } = require("../src/lib/csv");

test("toXls writes an Excel XML file with a bold header row", () => {
  const x = toXls([{ n: "Ana", v: 5 }], [["Name", "n"], ["Points", "v"]], "Learners");
  assert.ok(x.startsWith("<?xml"));
  assert.match(x, /progid="Excel.Sheet"/);
  assert.match(x, /ss:Name="Learners"/);
  assert.ok(x.includes('<Cell ss:StyleID="h"><Data ss:Type="String">Name</Data>'));
  assert.match(x, /<Data ss:Type="Number">5<\/Data>/);
});

test("toXls escapes markup, strips control characters and never turns text into a formula", () => {
  const x = toXls([{ n: "A & <B> \"q\"", f: "=1+1", c: "bad\u0001char" }], [["N", "n"], ["F", "f"], ["C", "c"]]);
  assert.ok(x.includes("A &amp; &lt;B&gt; &quot;q&quot;"));
  assert.ok(x.includes('ss:Type="String">=1+1<'));
  assert.ok(!x.includes("\u0001"));
});

test("toXls writes dates as dates and blanks as empty cells", () => {
  const x = toXls([{ d: new Date("2026-12-01T10:00:00Z"), e: null }], [["D", "d"], ["E", "e"]]);
  assert.ok(x.includes('ss:Type="DateTime">2026-12-01T10:00:00<'));
  assert.ok(x.includes('<Cell><Data ss:Type="String"></Data></Cell>'));
});

test("toXls limits the sheet name to Excel's 31 characters", () => {
  const x = toXls([], [["A", "a"]], "x".repeat(50));
  assert.match(x, new RegExp(`ss:Name="x{31}"`));
});
