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
