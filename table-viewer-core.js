/* table-viewer core — the page-independent half of table-viewer v3.
   No DOM, no storage, no window: column inference, the shared sort key,
   comparison, filters and bounds, grouping and the grouped order. The table
   and grid renderers in table-viewer-v3.js draw from it, and a test or a
   server can load it alone (Node: require("./table-viewer-core.js")).

   Split out of table-viewer-v2.js on 2026-12-01 (cliff notes viewer plan,
   step 2). The functions are v2's, moved, not rewritten; the state they read
   is v2's state object: { f, n, s_key, s_dir, s2_key, s2_dir, g_key, g_fine,
   g2_key, g2_fine }. */
(function (root) {
  "use strict";
  const GROUPS_GOOD_MIN = 5;               // group-viability a: 5 to 20 groups is the useful range (Mike's figures)
  const GROUPS_GOOD_MAX = 20;              // group-viability a; also the most groups a form aims at
  const ROWS_PER_GROUP_MIN = 2;            // group-viability a: fewer rows a group than this is one row per group
  const FINER_FACTOR = 10;                 // d4 a: the finer entry aims at groups one order of magnitude smaller
  const FINER_ABOVE_ROWS = 100;            // d4 a: the finer entry is offered above this many rows (Mike's n > 100)
  const ZERO_BAND_MIN_SHARE = 0.1;         // d4 a: zero gets its own band when it holds this share of the values

  // ---------- helpers ----------
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const isBlank = (v) => v === null || v === undefined || v === "";
  // A json or array value reads as compact JSON, never "[object Object]".
  const asText = (v) => v !== null && typeof v === "object" ? JSON.stringify(v) : String(v);
  const KEYLIKE = /^[A-Za-z0-9_.:-]{1,80}$/;
  const DATELIKE = /^\d{4}-\d{2}-\d{2}/;
  const NUMLIKE = /^-?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?([eE][-+]?\d+)?$/;
  function asNumber(v) {
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    if (typeof v === "string" && NUMLIKE.test(v.trim())) return Number(v.replace(/,/g, ""));
    return null;
  }
  function asBool(v) {
    if (typeof v === "boolean") return v;
    const s = String(v).trim().toLowerCase();
    return s === "true" || s === "yes" ? true : s === "false" || s === "no" ? false : null;
  }
  function asDate(v) {
    if (v instanceof Date) return v.getTime();
    if (typeof v === "string" && DATELIKE.test(v)) { const t = Date.parse(v); return Number.isNaN(t) ? null : t; }
    return null;
  }

  // ---------- inference (section C) ----------
  function inferKind(values) {
    const filled = values.filter((v) => !isBlank(v));
    if (!filled.length) return "empty";
    const distinct = new Set(filled.map(asText)).size;
    // bool, date and number come before id: a metric column with all-distinct
    // values is a metric, not a key (found in the first browser test).
    if (filled.every((v) => asBool(v) !== null)) return "bool";
    if (filled.every((v) => asDate(v) !== null)) return "date";
    if (filled.every((v) => asNumber(v) !== null)) return "number";
    if (filled.length === values.length && distinct === filled.length && filled.every((v) => KEYLIKE.test(String(v)))) return "id";
    if (distinct <= values.length / 2 && filled.length >= 3) return "enum"; // d18 b; no cap on the count (group-viability a)
    return "text";
  }
  function inferDecimals(values) {
    let d = 0;
    for (const v of values) { const n = asNumber(v); if (n === null) continue; const s = String(v); const i = s.indexOf("."); if (i >= 0) d = Math.max(d, Math.min(4, s.length - i - 1)); }
    return d;
  }
  function inferColumns(rows, spec) {
    const keys = []; const seen = new Set();
    for (const c of (spec.columns || [])) if (c.key && !seen.has(c.key)) { keys.push(c.key); seen.add(c.key); }
    for (const r of rows) for (const k of Object.keys(r || {})) if (!seen.has(k)) { keys.push(k); seen.add(k); }
    const byKey = new Map((spec.columns || []).map((c) => [c.key, c]));
    const cols = [];
    for (const key of keys) {
      const given = byKey.get(key) || {};
      const values = rows.map((r) => (r ? r[key] : undefined));
      const kind = given.kind || inferKind(values);
      if (kind === "empty" && !given.kind) continue;              // never shown, never offered
      cols.push({
        key,
        label: given.label || key.replace(/_/g, " "),
        unit: given.unit || "",
        decimals: given.decimals != null ? given.decimals : (kind === "number" ? inferDecimals(values) : 0),
        kind,
        text: given.text || "wrap",                                 // d34 b
        visible: given.visible !== false,                           // d23 b; unlisted columns visible
        listed: byKey.has(key),
        render: typeof given.render === "function" ? given.render : null,
        mark: typeof given.mark === "function" ? given.mark : null,
      });
    }
    return cols;
  }

  // The one key a text column sorts and groups on (rulings text-sort-symbols a
  // and latin-fold-extended a, 2026-10-29): the text from its first letter or
  // digit, accents folded as NFD decomposes them, and the Latin letters NFD
  // leaves whole folded to their base letters. null when the value holds no
  // letter or digit. Display, filters and the find box keep the raw text.
  const LETTER = /[\p{L}\p{N}]/u;
  const LATIN_FOLD = {
    "Ø": "O", "ø": "o", "Æ": "AE", "æ": "ae", "Œ": "OE", "œ": "oe", "Ł": "L", "ł": "l",
    "ß": "SS", "ẞ": "SS", "Đ": "D", "đ": "d", "Ð": "D", "ð": "d", "Þ": "TH", "þ": "th",
    "Ħ": "H", "ħ": "h", "ı": "i", "Ŧ": "T", "ŧ": "t", "Ŋ": "N", "ŋ": "n", "ĸ": "k",
    "Ŀ": "L", "ŀ": "l", "ŉ": "n", "ſ": "s", "Ĳ": "IJ", "ĳ": "ij",
    "Ɓ": "B", "ƀ": "b", "Ƀ": "B", "Ƈ": "C", "ƈ": "c", "Ɗ": "D", "Ɖ": "D", "Ƒ": "F", "ƒ": "f",
    "Ɠ": "G", "Ǥ": "G", "ǥ": "g", "Ɨ": "I", "Ƙ": "K", "ƙ": "k", "Ƚ": "L", "ƚ": "l", "Ɲ": "N",
    "Ƥ": "P", "ƥ": "p", "Ƭ": "T", "ƭ": "t", "Ʈ": "T", "Ʋ": "V", "Ƴ": "Y", "ƴ": "y", "Ƶ": "Z", "ƶ": "z",
    "Ⱥ": "A", "ⱥ": "a", "Ȼ": "C", "ȼ": "c", "Ɇ": "E", "ɇ": "e", "Ɉ": "J", "ɉ": "j", "Ɍ": "R", "ɍ": "r", "Ɏ": "Y", "ɏ": "y"
  };
  const LATIN_FOLD_RE = new RegExp("[" + Object.keys(LATIN_FOLD).join("") + "]", "g");
  const sortKeyCache = new Map();
  function sortKeyTblVwr(v) {
    const raw = asText(v);
    if (sortKeyCache.has(raw)) return sortKeyCache.get(raw);
    const s = raw.normalize("NFD").replace(/\p{M}/gu, "").replace(LATIN_FOLD_RE, (c) => LATIN_FOLD[c]);   // É sorts as E, Ø as O
    const i = s.search(LETTER);
    const key = i < 0 ? null : s.slice(i);
    if (sortKeyCache.size > 20000) sortKeyCache.clear();
    sortKeyCache.set(raw, key);
    return key;
  }
  function compareBy(col, dir) {
    const sign = dir === "asc" ? 1 : -1;
    return (a, b) => {
      const x = a[col.key], y = b[col.key];
      const xb = isBlank(x), yb = isBlank(y);
      if (xb && yb) return 0; if (xb) return 1; if (yb) return -1;   // nulls last, both directions
      if (col.kind === "number") return sign * ((asNumber(x) ?? 0) - (asNumber(y) ?? 0));
      if (col.kind === "date") return sign * ((asDate(x) ?? 0) - (asDate(y) ?? 0));
      if (col.kind === "bool") return sign * ((asBool(x) ? 1 : 0) - (asBool(y) ? 1 : 0));
      // text: by the shared key (leading spaces, punctuation, symbols and emoji
      // ignored); a value with no letter or digit after every lettered one, in both
      // directions, before the blanks (text-sort-symbols a)
      const kx = sortKeyTblVwr(x), ky = sortKeyTblVwr(y), opt = { numeric: true, sensitivity: "base" };
      if (kx === null && ky === null) return String(x).localeCompare(String(y), undefined, opt);
      if (kx === null) return 1; if (ky === null) return -1;
      return sign * kx.localeCompare(ky, undefined, opt);
    };
  }

  // ---------- grouping (E6; rulings group-by-scope-reach c, group-viability a,
  // d3 b, d4 a, d11 c of 2026-10-27 and 2026-10-28) ----------
  // groupingOf(col, rows, finer) -> { words, groups, grade, of(row) -> group label }
  // Every column groups; the form follows the column:
  //   by value     2 to GROUPS_GOOD_MAX values that repeat, and every bool;
  //   periods      dates and YYYY or YYYY-MM strings, by day, month or year, the
  //                finest grain at GROUPS_GOOD_MAX groups or fewer (d11 c);
  //   value bands  numbers: equal-count bands of a 1, 2 or 5 x 10^k row count,
  //                tied values kept in one band, zero a band of its own when it
  //                holds ZERO_BAND_MIN_SHARE of the values (d4 a);
  //   letters      text and ids by the first letter or digit (the sort key, so
  //                the groups and the rows' sort agree), accents and leading
  //                punctuation, symbols and emoji set aside, Ø, Æ, Œ, Ł, ß, Đ, Þ,
  //                Ħ, ı and kin folded to their base letters (d39 latin-fold-extended
  //                a), thin neighbours merged into
  //                ranges so no more than GROUPS_GOOD_MAX groups (d3 b); letters
  //                that are not Latin A to Z form one group, "other scripts"
  //                (d32 group-other-scripts a).
  // Group order (d31 letter-group-order b, 2026-10-29): letters, periods and
  // bands order their own groups, whatever the Sort: 0–9, A to Z, other scripts,
  // "#"; periods oldest first; bands low to high; the blank group last. Groups
  // by value order by their extreme row under the Sort (group-order-rule a).
  // finer aims at FINER_FACTOR times the groups (d4 a: an order of magnitude
  // smaller groups). The grade reads the group count and the rows per group.
  const BLANK_GROUP = "(blank)";
  const OTHER_SCRIPTS_GROUP = "other scripts";   // d32 group-other-scripts a: every letter that is not Latin A to Z, one group
  const PERIODLIKE = /^\d{4}(-\d{2})?$/;
  function gradeOf(groups, rows) {
    if (groups >= GROUPS_GOOD_MIN && groups <= GROUPS_GOOD_MAX && rows / groups >= ROWS_PER_GROUP_MIN) return "good";
    if (groups >= 2 && rows / groups >= ROWS_PER_GROUP_MIN) return "possible";
    return "useless";
  }
  function fmtNumber(col, n) { return n.toLocaleString(undefined, { minimumFractionDigits: col.decimals, maximumFractionDigits: col.decimals }); }
  function byValue(col, rows) {
    const label = (v) => isBlank(v) ? BLANK_GROUP : col.kind === "bool" ? (asBool(v) === null ? asText(v) : asBool(v) ? "yes" : "no") : col.kind === "number" && asNumber(v) !== null ? fmtNumber(col, asNumber(v)) : asText(v);
    return { words: "by value", of: (r) => label(r[col.key]) };
  }
  function periodOf(v, grain) {
    let s;
    if (typeof v === "string" && PERIODLIKE.test(v.trim())) s = v.trim();
    else { const t = asDate(v); if (t === null) return null; s = new Date(t).toISOString(); }
    const len = grain === "year" ? 4 : grain === "month" ? 7 : 10;
    return s.length >= len ? s.slice(0, len) : null;
  }
  function byPeriod(col, rows, maxGroups) {
    const vals = rows.map((r) => r[col.key]).filter((v) => !isBlank(v));
    const grains = ["day", "month", "year"].filter((g) => vals.some((v) => periodOf(v, g) !== null) && vals.every((v) => periodOf(v, g) !== null));
    let grain = grains[grains.length - 1] || "year";
    for (const g of grains) { if (new Set(vals.map((v) => periodOf(v, g))).size <= maxGroups) { grain = g; break; } }
    // periods run oldest first, the blank group last (d31 letter-group-order b)
    const order = (a, b) => (a === BLANK_GROUP) - (b === BLANK_GROUP) || a.localeCompare(b, undefined, { numeric: true });
    return { words: "by " + grain, order, of: (r) => { const v = r[col.key]; return isBlank(v) ? BLANK_GROUP : periodOf(v, grain) || asText(v); } };
  }
  function byBands(col, rows, maxGroups) {
    const nums = rows.map((r) => asNumber(r[col.key])).filter((n) => n !== null).sort((a, b) => a - b);
    const zeros = nums.filter((n) => n === 0).length;
    const zeroBand = zeros > 0 && zeros < nums.length && zeros >= ZERO_BAND_MIN_SHARE * nums.length;
    const rest = zeroBand ? nums.filter((n) => n !== 0) : nums;
    const room = Math.max(1, maxGroups - (zeroBand ? 1 : 0) - (nums.length < rows.length ? 1 : 0));   // the zero and blank groups count toward the most
    let size = 1;
    for (let k = 1; Math.ceil(rest.length / size) > room; k++) size = [1, 2, 5][k % 3] * Math.pow(10, Math.floor(k / 3));
    const bands = [];
    for (let i = 0; i < rest.length;) {
      let j = Math.min(i + size, rest.length) - 1;
      while (j + 1 < rest.length && rest[j + 1] === rest[j]) j++;   // a tie stays in one band
      bands.push({ lo: rest[i], hi: rest[j] }); i = j + 1;
    }
    const name = (b) => b.lo === b.hi ? fmtNumber(col, b.lo) : fmtNumber(col, b.lo) + " – " + fmtNumber(col, b.hi);
    const of = (r) => {
      const n = asNumber(r[col.key]); if (n === null) return BLANK_GROUP;
      if (zeroBand && n === 0) return fmtNumber(col, 0);
      let lo = 0, hi = bands.length - 1;                          // the first band whose top is at or above n
      while (lo < hi) { const m = (lo + hi) >> 1; if (bands[m].hi >= n) hi = m; else lo = m + 1; }
      return bands.length ? name(bands[lo]) : BLANK_GROUP;
    };
    // bands run low to high, the zero band at zero, the blank group last (d31 letter-group-order b)
    const place = new Map(bands.map((b) => [name(b), b.lo]));
    if (zeroBand) place.set(fmtNumber(col, 0), 0);
    const order = (a, b) => (a === BLANK_GROUP) - (b === BLANK_GROUP) || (place.get(a) ?? 0) - (place.get(b) ?? 0);
    return { words: "bands of ~" + size.toLocaleString() + (size === 1 ? " row" : " rows"), order, of };
  }
  function letterUnit(v, len) {
    const s = sortKeyTblVwr(v); if (s === null) return "#";        // the shared sort key: É is E, Ø is O, leading symbols skipped
    const i = 0;
    if (/\p{N}/u.test(s[i])) return "0–9";
    const u = s[i].toUpperCase();
    if (!/^[A-Z]$/.test(u)) return OTHER_SCRIPTS_GROUP;            // Cyrillic, Han, Greek, Arabic ... (d32 group-other-scripts a)
    const n = s[i + 1];                                            // a second letter must itself be a digit or Latin A to Z
    if (len > 1 && n && LETTER.test(n) && (/\p{N}/u.test(n) || /^[A-Za-z]$/.test(n))) return u + n.toLowerCase();
    return u;
  }
  const unitRank = (u) => u === "0–9" ? 0 : u === "#" ? 3 : u === OTHER_SCRIPTS_GROUP ? 2 : 1;
  function byLetters(col, rows, maxGroups, finer) {
    const vals = rows.map((r) => r[col.key]).filter((v) => !isBlank(v));
    const countUnits = (len) => { const m = new Map(); for (const v of vals) { const u = letterUnit(v, len); m.set(u, (m.get(u) || 0) + 1); } return m; };
    let len = finer ? 2 : 1, counts = countUnits(len);
    // every value starting alike (one letter holds more than half, or fewer
    // than GROUPS_GOOD_MIN letters in all): the second letter separates them
    if (!finer && vals.length >= 2 * GROUPS_GOOD_MIN && (counts.size < GROUPS_GOOD_MIN || Math.max(...counts.values()) > vals.length / 2)) { len = 2; counts = countUnits(len); }
    const units = [...counts.keys()].sort((a, b) => unitRank(a) - unitRank(b) || a.localeCompare(b));
    // phone-book merge: walk the units in order and close a range once it holds
    // its share of the rows; a unit holding a share by itself stands alone, and
    // ranges never join digits, letters and symbols
    const target = vals.length / Math.max(1, maxGroups - (vals.length < rows.length ? 1 : 0));   // the blank group counts toward the most
    const groupOf = new Map(); let run = [], acc = 0;
    const close = () => { if (!run.length) return; const lab = run.length === 1 ? run[0] : run[0] + "–" + run[run.length - 1]; for (const u of run) groupOf.set(u, lab); run = []; acc = 0; };
    units.forEach((u, i) => {
      if (run.length && (unitRank(run[0]) !== unitRank(u) || counts.get(u) >= target)) close();
      run.push(u); acc += counts.get(u);
      if (acc >= target || i === units.length - 1) close();
    });
    // the groups' own order: 0–9, the letters A to Z, other scripts, "#", the blank group last (d31 letter-group-order b)
    const place = new Map(); units.forEach((u, i) => { if (!place.has(groupOf.get(u))) place.set(groupOf.get(u), i); });
    const at = (g) => g === BLANK_GROUP ? units.length + 1 : place.has(g) ? place.get(g) : units.length;
    return { words: len > 1 ? "two letters" : "letters", order: (a, b) => at(a) - at(b), of: (r) => { const v = r[col.key]; return isBlank(v) ? BLANK_GROUP : groupOf.get(letterUnit(v, len)) || "#"; } };
  }
  function groupingOf(col, rows, finer) {
    const vals = rows.map((r) => r[col.key]).filter((v) => !isBlank(v));
    // the most groups a form aims at, never so many that a group holds fewer
    // than ROWS_PER_GROUP_MIN rows on average
    const maxGroups = Math.max(1, Math.min(finer ? GROUPS_GOOD_MAX * FINER_FACTOR : GROUPS_GOOD_MAX, Math.floor(rows.length / ROWS_PER_GROUP_MIN)));
    const distinct = new Set(vals.map(asText)).size;
    const period = col.kind === "date" || (vals.length > 0 && vals.every((v) => typeof v === "string" && PERIODLIKE.test(v.trim())));
    let g;
    if (col.kind === "bool") g = finer ? null : byValue(col, rows);
    else if (period) g = byPeriod(col, rows, maxGroups);
    else if (distinct >= 2 && distinct <= GROUPS_GOOD_MAX && rows.length / distinct >= ROWS_PER_GROUP_MIN) g = finer ? null : byValue(col, rows);
    else if (col.kind === "number") g = byBands(col, rows, maxGroups);
    else g = byLetters(col, rows, maxGroups, finer);
    if (!g) return null;
    const groups = new Set(rows.map(g.of)).size;
    return Object.assign(g, { groups, grade: gradeOf(groups, rows.length) });
  }

  // ---------- the rows shown (moved out of v2's mountTable, 2026-12-01) ----------
  const enumColsOf = (cols) => cols.filter((c) => c.kind === "enum");
  const numColsOf = (cols) => cols.filter((c) => c.kind === "number");
  // A row passes when it matches every enum filter (exceptKey's aside, for that
  // filter's own counts) and sits inside every number bound.
  function passesFiltersTblVwr(cols, st, row, exceptKey) {
    for (const c of enumColsOf(cols)) {
      const want = st.f[c.key];
      if (!want || want === "all" || c.key === exceptKey) continue;
      if (String(row[c.key] ?? "") !== want) return false;
    }
    for (const c of numColsOf(cols)) {
      const b = st.n[c.key]; if (!b) continue;
      const lo = b.min == null || b.min === "" ? null : Number(b.min);
      const hi = b.max == null || b.max === "" ? null : Number(b.max);
      if (lo === null && hi === null) continue;
      const v = asNumber(row[c.key]);
      if (v === null) return false;
      if (lo !== null && v < lo) return false;
      if (hi !== null && v > hi) return false;
    }
    return true;
  }
  // The order: the sort, then the then-sort on its ties (d17 b).
  function rowCompareTblVwr(cols, st) {
    const map = new Map(cols.map((c) => [c.key, c]));
    const c1 = map.get(st.s_key);
    if (!c1) return () => 0;
    const first = compareBy(c1, st.s_dir);
    const c2 = st.s2_key !== "none" && st.s2_key !== st.s_key ? map.get(st.s2_key) : null;
    if (!c2) return first;
    const second = compareBy(c2, st.s2_dir);
    return (a, b) => first(a, b) || second(a, b);
  }
  // A cache of groupingOf over one set of shown rows, keyed by column and fine.
  function groupingCacheTblVwr(cols, shown) {
    const map = new Map(cols.map((c) => [c.key, c])); const cache = new Map();
    const get = (key, fine) => {
      const ck = key + (fine ? "\u001ffine" : "");
      if (!cache.has(ck)) { const c = map.get(key); cache.set(ck, c ? groupingOf(c, shown, fine) : null); }
      return cache.get(ck);
    };
    get.peek = (key, fine) => cache.get(key + (fine ? "\u001ffine" : ""));
    return get;
  }
  // The groups of the rows shown, in the order a renderer draws them (E6, d9 a,
  // d31 letter-group-order b, group-order-rule a): [{ gk, idx, inner }], idx
  // the row indexes into shown, inner [label, indexes] pairs or null. null when
  // the rows are not grouped. groupingFor is a groupingCacheTblVwr.
  function groupLayoutTblVwr(cols, st, shown, groupingFor) {
    const map = new Map(cols.map((c) => [c.key, c]));
    groupingFor = groupingFor || groupingCacheTblVwr(cols, shown);
    if (!(st.g_key !== "none" && map.has(st.g_key) && groupingFor(st.g_key, st.g_fine))) return null;
    const outerG = groupingFor(st.g_key, st.g_fine);
    const innerG = st.g2_key !== "none" && st.g2_key !== st.g_key && map.has(st.g2_key) ? groupingFor(st.g2_key, st.g2_fine) : null;
    const cmp = rowCompareTblVwr(cols, st);
    const collect = (idx, g) => { const m = new Map(); for (const i of idx) { const k = g.of(shown[i]); if (!m.has(k)) m.set(k, []); m.get(k).push(i); } return m; };
    const extreme = (idx) => { let best = null; for (const i of idx) { if (isBlank(shown[i][st.s_key])) continue; if (best === null || cmp(shown[i], shown[best]) < 0) best = i; } return best; };
    const ordered = (m, g) => [...m.entries()].sort((a, b) => { if (g.order) return g.order(a[0], b[0]); const x = extreme(a[1]), y = extreme(b[1]); if (x === null && y === null) return 0; if (x === null) return 1; if (y === null) return -1; return cmp(shown[x], shown[y]); });
    return ordered(collect(shown.map((_, i) => i), outerG), outerG).map(([gk, idx]) => ({ gk, idx, inner: innerG ? ordered(collect(idx, innerG), innerG) : null }));
  }
  // The rows passing the filters and bounds, sorted (before grouping).
  function filteredRowsTblVwr(cols, st, rows) {
    return rows.filter((r) => passesFiltersTblVwr(cols, st, r, null)).sort(rowCompareTblVwr(cols, st));
  }
  // The rows as a renderer shows them: sorted, or in the groups' order with the
  // sort inside each, rows of folded groups included at their group's place.
  function shownRowsOfTblVwr(cols, st, rows, groupingFor) {
    const shown = filteredRowsTblVwr(cols, st, rows);
    const layout = groupLayoutTblVwr(cols, st, shown, groupingFor);
    if (!layout) return shown;
    return layout.flatMap(({ idx, inner }) => (inner ? inner.flatMap(([, iidx]) => iidx) : idx).map((i) => shown[i]));
  }

  const api = {
    version: "3", GROUPS_GOOD_MIN, GROUPS_GOOD_MAX, ROWS_PER_GROUP_MIN, FINER_FACTOR, FINER_ABOVE_ROWS,
    esc, isBlank, asText, asNumber, asBool, asDate, inferKind, inferDecimals, inferColumns, sortKeyTblVwr, compareBy,
    groupingOf, gradeOf, fmtNumber, passesFiltersTblVwr, rowCompareTblVwr, groupingCacheTblVwr, groupLayoutTblVwr,
    filteredRowsTblVwr, shownRowsOfTblVwr,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.TableViewerCore = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
