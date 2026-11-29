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
  assert.deepEqual(strings.filter(hasThai), []);
  // Thai users get th.json for every one of them.
  assert.deepEqual(strings.filter((s) => !(s in TH)), []);
});

test("the overlay no longer bypasses any language: th goes through TR like the rest", () => {
  assert.ok(!/LANG\s*===\s*"th"\s*\|\|\s*!s/.test(HTML), "tr() has no th bypass");
  assert.ok(!/if \(LANG !== "th"\) loadTR\(\)/.test(HTML));
  assert.match(HTML, /THAI\.test\(key\) && LANG !== "th"/);
});

test("the only Thai left in overlay.html is the detector and the matcher of the daemon's Thai errors", () => {
  const left = HTML.split("\n").filter((l) => hasThai(l)).map((l) => l.trim());
  assert.equal(left.length, 2, left.join("\n"));
  assert.ok(left.some((l) => l.startsWith("const THAI = ")), "the Thai detector");
  assert.ok(left.some((l) => /GEMINI_API_KEY\|/.test(l)), "the voice-error matcher (server.js moves to English in PR 12/13)");
});

test("English is sent for translation only by tr(), never sniffed from the page", () => {
  assert.match(HTML, /function tr\(s\) \{[\s\S]{0,700}ENGLISH\.test\(k\) && !THAI\.test\(k\)[\s\S]{0,200}_pending\.add\(k\)/);
  // the DOM walker queues Thai only (the daemon's own messages), never English
  const walk = HTML.slice(HTML.indexOf("function applyI18n"), HTML.indexOf("async function fetchTR"));
  assert.ok(!/ENGLISH/.test(walk), "applyI18n does not queue English");
  assert.equal((walk.match(/_pending\.add\(key\)/g) || []).length, 2);
});

test("the LLM-facing attachment prompt is not routed through tr()", () => {
  const needle = 'prompt += "' + "\\n\\n[User attachment — Open with Read]:\\n" + '"';
  assert.ok(HTML.includes(needle), "attachment marker stays a plain string");
});
