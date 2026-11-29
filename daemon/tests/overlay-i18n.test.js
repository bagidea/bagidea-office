// REKEY-PLAN.md PR 7-10: the main overlay is English source. Thai is an ordinary language
// (th.json), the curated DICT is keyed by English, and tr() arguments are English.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { hasThai } = require("../i18n-detect");
const { extract } = require("../../scripts/i18n-window-strings.cjs");

const HTML = fs.readFileSync(path.join(__dirname, "..", "overlay.html"), "utf8").replace(/\r\n/g, "\n");
const TH = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "i18n-seed", "th.json"), "utf8"));

function dict() {
  const a = HTML.indexOf("  const DICT = {"), b = HTML.indexOf("\n  };\n", a);
  return new Function("return " + HTML.slice(a, b + 5).replace(/^\s*const DICT = /, "").replace(/;\s*$/, ""))();
}

test("DICT is keyed by English and only carries zh / ja", () => {
  const d = dict();
  assert.ok(Object.keys(d).length > 100);
  for (const [k, v] of Object.entries(d)) {
    assert.ok(!hasThai(k), "Thai key left in DICT: " + k);
    assert.ok(/[A-Za-z]/.test(k), "DICT key has no English letters: " + k);
    assert.deepEqual(Object.keys(v).filter((l) => l !== "zh" && l !== "ja"), [], "unexpected language on " + k);
  }
});

test("tr() / t() arguments are English and Thai users have a translation for each", () => {
  const strings = extract(HTML).map((x) => x.trim()); // tr() looks the trimmed string up
  const thai = strings.filter(hasThai);
  assert.deepEqual(thai, []);
  // Thai users get th.json for every one of them.
  assert.deepEqual(strings.filter((s) => !(s in TH)), []);
});

test("the overlay no longer bypasses any language: th goes through TR like the rest", () => {
  assert.ok(!/LANG\s*===\s*"th"\s*\|\|\s*!s/.test(HTML), "tr() has no th bypass");
  assert.ok(!/if \(LANG !== "th"\) loadTR\(\)/.test(HTML));
  assert.match(HTML, /THAI\.test\(key\) && LANG !== "th"/);
});
