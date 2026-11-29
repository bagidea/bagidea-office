// REKEY-PLAN.md PR 11: studio, toolshub, pluginshub, watch and win are English source.
// Thai is an ordinary language: every string they show is a key in th.json.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { hasThai } = require("../i18n-detect");

const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8").replace(/\r\n/g, "\n");
const TH = JSON.parse(read("i18n-seed/th.json"));
const WINDOWS = ["studio", "toolshub", "pluginshub", "watch", "win"];

// the English table `const UI = { en: { … } };`
function uiEn(html) {
  const a = html.indexOf("  const UI = {");
  const b = html.indexOf("\n  };\n", a);
  return new Function("return " + html.slice(a + "  const UI = ".length, b + 4).trim())().en;
}

for (const name of WINDOWS) {
  test(name + ".html has no Thai left", () => {
    const left = read(name + ".html").split("\n").filter(hasThai).map((l) => l.trim().slice(0, 100));
    assert.deepEqual(left, []);
  });
}

for (const name of ["studio", "toolshub", "pluginshub"]) {
  test(name + ".html: only an English table; each string has a Thai translation", () => {
    const html = read(name + ".html");
    assert.ok(!/\n    th: \{/.test(html), "the Thai table is gone");
    assert.match(html, /WinLang\.build\(lang, \{ source: "en" \}\)/);
    const en = uiEn(html);
    const missing = Object.entries(en).filter(([k, v]) => k !== "title" && /[A-Za-z]/.test(v) && !(v in TH)).map(([k]) => k);
    assert.deepEqual(missing, []);
  });
}

test("watch.html and win.html: tr() strings are English and translated for Thai", () => {
  const strings = [
    "live · read-only (does not interrupt the work)", "Started", "✓ Finished", "✗ Failed", "🔒 Asking permission to use ",
    "Minimize (to the taskbar)", "Maximize / restore", "Close",
  ];
  for (const s of strings) assert.ok(s in TH, "no th.json entry for " + JSON.stringify(s));
  const watch = read("watch.html"), win = read("win.html");
  for (const s of strings.slice(0, 5)) assert.ok(watch.includes(s), s);
  for (const s of strings.slice(5)) assert.ok(win.includes(s), s);
});

test("the in-window messages that carry a value use a {n} placeholder that th.json keeps", () => {
  for (const [en, th] of Object.entries(TH)) {
    if (!/\{n\}/.test(en)) continue;
    assert.ok(/\{n\}/.test(th), "th.json dropped {n}: " + en);
  }
  assert.ok(TH["Generating… {n}s so far (usually 1–3 minutes)"]);
  assert.ok(TH["✓ Added — tick the tool 'mcp:{n}' for an agent in Settings"]);
});

test("toolshub keeps a catalog's own Thai for Thai users", () => {
  const html = read("toolshub.html");
  assert.match(html, /lang === "th" && c\.th && c\.th\[k\]/);
  const pl = read("pluginshub.html");
  assert.match(pl, /lang === "th" && p\.th && p\.th\.desc/);
});
