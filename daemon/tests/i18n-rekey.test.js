// REKEY-PLAN.md PR 17+: seed tables are physically rekeyed to English, a few languages per PR.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { hasThai } = require("../i18n-detect");
const S = require("../i18n-seed");

const SEED = path.join(__dirname, "..", "i18n-seed");
const read = (f) => JSON.parse(fs.readFileSync(path.join(SEED, f), "utf8"));
const REKEYED = ["ar", "de", "es", "fr", "hi", "id", "ja", "ko", "pt", "ru", "vi", "zh"];

test("rekeyed tables: English keys only, sorted, every key a bridged English string", async () => {
  const { verify } = await import("../../scripts/i18n-verify-rekey.mjs");
  const { errs, rekeyed } = verify();
  assert.deepEqual(errs, []);
  for (const l of REKEYED) assert.ok(rekeyed.includes(l), l + " is rekeyed");
  for (const l of REKEYED) assert.deepEqual(Object.keys(read(l + ".json")).filter(hasThai), [], l);
});

test("rekeying is idempotent and keeps every value", async () => {
  const { rekey } = await import("../../scripts/i18n-rekey.mjs");
  for (const l of REKEYED) {
    const t = read(l + ".json");
    assert.deepEqual(rekey(t, l).table, t, l);
  }
});

test("the runtime answers the English key of a rekeyed table, and the real translation", () => {
  const seeds = S.buildSeeds(SEED);
  const de = read("de.json");
  assert.equal(seeds.de["Cancel"], de["Cancel"]);
  assert.ok(seeds.de["Cancel"] && seeds.de["Cancel"] !== "Cancel");
  // no empty answers
  for (const l of REKEYED) assert.deepEqual(Object.entries(seeds[l]).filter(([, v]) => !v), [], l);
});

test("merged Thai keys no longer let an empty value hide the real translation", () => {
  const seeds = S.buildSeeds(SEED);
  for (const l of Object.keys(seeds).filter((x) => x !== "en"))
    assert.ok(seeds[l]["In progress"], l + " has In progress");
});

test("no shipped table is Thai-keyed any more: the 12 languages are English-keyed, th is English -> Thai", () => {
  const langs = fs.readdirSync(SEED).filter((f) => /^[a-z]{2}\.json$/.test(f) && f !== "en.json" && f !== "th.json").map((f) => f.slice(0, 2)).sort();
  assert.deepEqual(langs, [...REKEYED].sort());
  assert.deepEqual(Object.keys(read("th.json")).filter(hasThai), []);
});
