const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const D = require("../i18n-detect");

test("hasThai / hasEnglish", () => {
  assert.ok(D.hasThai("\u0E22\u0E01\u0E40\u0E25\u0E34\u0E01"));
  assert.ok(D.hasThai("Cancel \u0E22\u0E01\u0E40\u0E25\u0E34\u0E01"));
  assert.ok(!D.hasThai("Cancel"));
  assert.ok(D.hasEnglish("Cancel"));
  assert.ok(!D.hasEnglish("\u0E22\u0E01\u0E40\u0E25\u0E34\u0E01"));
  assert.ok(!D.hasEnglish("123 \u2713"));
  assert.ok(!D.hasThai(null) && !D.hasEnglish(undefined));
});

test("isTranslatable accepts prose only", () => {
  assert.ok(D.isTranslatable("Pick a reason"));
  assert.ok(D.isTranslatable("  Cancel  "));
  const no = ["\u0E22\u0E01\u0E40\u0E25\u0E34\u0E01", "Cancel \u0E22\u0E01\u0E40\u0E25\u0E34\u0E01",
    "https://example.com/a", "C:\\x\\y.txt", "src/app.js", "a@b.co", "42", "\u2713", ""];
  for (const s of no) assert.ok(!D.isTranslatable(s), JSON.stringify(s));
});

test("sourceKind", () => {
  assert.strictEqual(D.sourceKind("\u0E22\u0E01\u0E40\u0E25\u0E34\u0E01"), "th");
  assert.strictEqual(D.sourceKind("Cancel"), "en");
  assert.strictEqual(D.sourceKind("123"), "none");
  assert.strictEqual(D.sourceKind("Cancel \u0E22\u0E01\u0E40\u0E25\u0E34\u0E01"), "th");
});

test("overlay.html keeps an identical copy of the Thai regex", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "overlay.html"), "utf8");
  const m = html.match(/const THAI = \/(.+?)\/;/);
  assert.ok(m, "overlay declares const THAI");
  // The overlay holds the literal characters; the module holds \u escapes.
  assert.strictEqual(new RegExp(m[1]).test("\u0E01"), true);
  assert.strictEqual(new RegExp(m[1]).test("\u0E7F"), true);
  assert.strictEqual(new RegExp(m[1]).test("\u0DFF"), false);
  assert.strictEqual(new RegExp(m[1]).test("\u0E80"), false);
  assert.strictEqual(new RegExp(m[1]).test("a"), false);
});
