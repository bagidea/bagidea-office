// REKEY-PLAN.md PR 14: tool descriptions (constants.js) and the Godot status plates are English
// source; Thai is looked up in th.json like any other language.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { hasThai } = require("../i18n-detect");

const read = (...p) => fs.readFileSync(path.join(__dirname, "..", "..", ...p), "utf8").replace(/\r\n/g, "\n");
const TH = JSON.parse(read("daemon", "i18n-seed", "th.json"));
const GD = read("godot", "scripts", "agent_manager.gd");

test("constants.js: tool descriptions are English and have a Thai translation", () => {
  const { BUILTIN_TOOLS } = require("../constants");
  const values = Object.values(BUILTIN_TOOLS).filter((v) => typeof v === "string");
  assert.ok(values.length >= 15);
  for (const v of values) {
    assert.ok(!hasThai(v), v);
    assert.ok(v in TH, "no th.json entry for " + v);
  }
  assert.equal(read("daemon", "constants.js").split("\n").filter(hasThai).length, 0);
});

test("agent_manager.gd: plates are English, the source language is en, each plate has a Thai translation", () => {
  assert.match(GD, /const SOURCE_LANG := "en"/);
  const code = GD.split("\n").filter((l) => !/^\s*#/.test(l));
  assert.deepEqual(code.filter(hasThai).map((l) => l.trim().slice(0, 80)), []);
  const plates = [...code.join("\n").matchAll(/ui\("((?:[^"\\]|\\.)*)"\)/g)].map((m) => m[1]);
  assert.ok(plates.length >= 35, "found " + plates.length);
  assert.deepEqual([...new Set(plates)].filter((p) => !(p in TH)), []);
  // the random-pick lists are plates too
  for (const m of GD.matchAll(/ui\(\[([^\]]*)\]\.pick_random\(\)\)/g))
    for (const p of m[1].match(/"[^"]*"/g)) assert.ok(JSON.parse(p) in TH, p);
});
