// REKEY-PLAN.md: every translation table is { English source string: translation }, th included.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { hasThai } = require("../i18n-detect");

const SEED = path.join(__dirname, "..", "i18n-seed");
const read = (f) => JSON.parse(fs.readFileSync(path.join(SEED, f), "utf8"));
const LANGS = ["ar", "de", "es", "fr", "hi", "id", "ja", "ko", "pt", "ru", "th", "vi", "zh"];

test("the seed directory holds exactly the 13 tables (English is the source, no en.json, no bridge)", () => {
  const tables = fs.readdirSync(SEED).filter((f) => /^[a-z]{2}\.json$/.test(f)).map((f) => f.slice(0, 2)).sort();
  assert.deepEqual(tables, LANGS);
  assert.ok(!fs.existsSync(path.join(SEED, "_bridge")));
});

test("no key of any table has Thai in it; th values are Thai, no other value is", async () => {
  const { verify } = await import("../../scripts/i18n-verify-tables.mjs");
  const { errs, tables } = verify();
  assert.deepEqual(errs, []);
  assert.deepEqual([...tables].sort(), LANGS);
  for (const l of LANGS) assert.deepEqual(Object.keys(read(l + ".json")).filter(hasThai), [], l);
});

test("merged strings are never served empty", () => {
  for (const l of LANGS) assert.ok(read(l + ".json")["In progress"], l);
});

// REKEY-PLAN.md PR 22-24: every English string Thai has is translated in these languages too.
const FILLED = ["ar", "de", "es", "fr", "hi", "id", "ja", "ko", "pt", "ru", "vi", "zh"];
test("filled languages have a translation for every English string that th.json has", () => {
  const th = Object.keys(read("th.json"));
  for (const l of FILLED) {
    const t = read(l + ".json");
    assert.deepEqual(th.filter((k) => !(k in t)), [], l);
  }
});
