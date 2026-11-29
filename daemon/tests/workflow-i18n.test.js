// REKEY-PLAN.md PR 6: the Workflow Builder is written in English and every string it can show
// is translated for Thai users (th.json) — Thai is an ordinary target language now.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { hasThai } = require("../i18n-detect");
const { extract, declared } = require("../../scripts/i18n-window-strings.cjs");

const HTML = fs.readFileSync(path.join(__dirname, "..", "workflow.html"), "utf8").replace(/\r\n/g, "\n");
const TH = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "i18n-seed", "th.json"), "utf8"));

// Language-neutral strings: identical in every language, never had a Thai original.
const NEUTRAL = new Set(["＋ Node", "10m · 2h · 30s · until 09:00", "manual"]);

test("workflow.html has no Thai left", () => {
  const lines = HTML.split("\n").map((l, i) => [i + 1, l]).filter(([, l]) => hasThai(l));
  assert.deepEqual(lines.map(([i]) => i), []);
});

test("workflow.html: English is the source — en bypasses, every other language (th too) goes through WinLang", () => {
  assert.ok(!/LANG\s*===\s*"th"/.test(HTML), "no Thai branch");
  assert.match(HTML, /WinLang\.build\(lang,\s*\{\s*source:\s*"en"\s*\}\)/);
  assert.match(HTML, /if \(lang === "en"\) return;/);
  assert.ok(!/const TR = \{/.test(HTML), "the inline Thai->English map is gone");
});

test("UI_STRINGS lists exactly the strings the window shows through tr()/data-i18n", () => {
  assert.deepEqual(declared(HTML), extract(HTML));
});

test("every UI string has a Thai translation in th.json", () => {
  const missing = declared(HTML).filter((s) => !NEUTRAL.has(s) && !(s in TH));
  assert.deepEqual(missing, []);
  for (const s of declared(HTML)) if (s in TH) assert.ok(hasThai(TH[s]), "th value has Thai: " + s);
});
