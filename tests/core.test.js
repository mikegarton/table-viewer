// Run: node --test tests/core.test.js  (no dependency). The core needs no DOM.
const test = require("node:test");
const assert = require("node:assert");
const C = require("../table-viewer-core.js");

const rows = [
  { title: "Ølaf live", verdict: "watch", value: 5, lens: "enjoy" },
  { title: " Neurosurgical", verdict: "skip", value: 1, lens: "learn" },
  { title: "@ Ascent", verdict: "skim", value: 3, lens: "learn" },
  { title: "Bravo", verdict: "watch", value: 4, lens: "enjoy" },
  { title: "Charlie", verdict: "skim", value: null, lens: "learn" },
  { title: "Delta", verdict: "watch", value: 2, lens: "health" },
];
const cols = C.inferColumns(rows, { columns: [{ key: "title" }] });
const st = (o) => Object.assign({ f: {}, n: {}, s_key: "title", s_dir: "asc", s2_key: "none", s2_dir: "asc", g_key: "none", g_fine: false, g2_key: "none", g2_fine: false }, o);

test("inference: enum and number columns", () => {
  const kind = Object.fromEntries(cols.map((c) => [c.key, c.kind]));
  assert.equal(kind.verdict, "enum");
  assert.equal(kind.value, "number");
});
test("text sort uses the shared key (accents, leading symbols)", () => {
  const out = C.filteredRowsTblVwr(cols, st({}), rows).map((r) => r.title);
  assert.deepEqual(out, ["@ Ascent", "Bravo", "Charlie", "Delta", " Neurosurgical", "Ølaf live"]);
});
test("filters and bounds; blanks fail a bound", () => {
  const out = C.filteredRowsTblVwr(cols, st({ f: { lens: "learn" }, n: { value: { min: "2" } } }), rows).map((r) => r.title);
  assert.deepEqual(out, ["@ Ascent"]);
});
test("number sort puts blanks last in both directions", () => {
  const asc = C.filteredRowsTblVwr(cols, st({ s_key: "value", s_dir: "asc" }), rows).map((r) => r.value);
  const desc = C.filteredRowsTblVwr(cols, st({ s_key: "value", s_dir: "desc" }), rows).map((r) => r.value);
  assert.equal(asc[asc.length - 1], null);
  assert.equal(desc[desc.length - 1], null);
});
test("grouped order: by value, groups by their extreme row", () => {
  const s = st({ g_key: "verdict", s_key: "value", s_dir: "desc" });
  const shown = C.filteredRowsTblVwr(cols, s, rows);
  const layout = C.groupLayoutTblVwr(cols, s, shown);
  assert.deepEqual(layout.map((g) => g.gk), ["watch", "skim", "skip"]);
  assert.deepEqual(C.shownRowsOfTblVwr(cols, s, rows).map((r) => r.title), ["Ølaf live", "Bravo", "Delta", "@ Ascent", "Charlie", " Neurosurgical"]);
});
