// REKEY-PLAN.md PR 15: the map editor's L() takes the English text only; Thai is the _TH table
// beside _ZH / _JA.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { hasThai } = require("../i18n-detect");

const GD = fs.readFileSync(path.join(__dirname, "..", "..", "godot", "scripts", "map_editor.gd"), "utf8").replace(/\r\n/g, "\n");

function table(name) {
  const a = GD.indexOf("const " + name + " := {"), b = GD.indexOf("\n}", a);
  const body = GD.slice(a, b);
  return new Set([...body.matchAll(/"((?:[^"\\\n]|\\.)*)"\s*:/g)].map((m) => JSON.parse('"' + m[1] + '"')));
}

test("L() takes one argument and Thai is looked up in _TH", () => {
  assert.match(GD, /func L\(en: String\) -> String:/);
  assert.match(GD, /"th": return _TH\.get\(en, en\)/);
  assert.ok(!/\bL\("[^"\n]*",\s*"/.test(GD), "no two-argument L(en, th) left");
});

test("the only Thai left outside _TH is the language picker label", () => {
  const a = GD.indexOf("const _TH := {"), b = GD.indexOf("\n}", a);
  const rest = GD.slice(0, a) + GD.slice(b);
  const left = rest.split("\n").filter(hasThai).map((l) => l.trim());
  assert.deepEqual(left, ['["vi", "🇻🇳 Tiếng Việt"], ["th", "🇹🇭 ไทย"]]']);
});

test("every English string the editor asks for has a Thai entry", () => {
  const th = table("_TH");
  const keys = [...GD.matchAll(/\bL\(\s*"((?:[^"\\\n]|\\.)*)"\s*\)/g)].map((m) => m[1]);
  assert.ok(keys.length > 35, "found " + keys.length);
  assert.deepEqual([...new Set(keys)].filter((k) => !th.has(k)), []);
  // the system-object table is looked up with L(s[1])
  for (const m of GD.matchAll(/\["(?:workstation|director|ceo|bed)", "([^"]*)"\]/g)) assert.ok(th.has(m[1]), m[1]);
});
