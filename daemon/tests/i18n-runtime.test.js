// REKEY-PLAN.md: English is the source language; every other language, th included, is an ordinary
// table keyed by the English string, and gap-fill translates from English.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const S = require("../i18n-seed");

const SEED = path.join(__dirname, "..", "i18n-seed");
const read = (f) => JSON.parse(fs.readFileSync(path.join(SEED, f), "utf8"));

test("buildSeeds: only real language tables, never _unsure.json; English has no table", () => {
  const seeds = S.buildSeeds(SEED);
  for (const l of Object.keys(seeds)) assert.match(l, /^[a-z]{2}$/);
  assert.ok(seeds.th && seeds.de && seeds.ja);
  assert.ok(!seeds.en, "English is the source language, not a table");
});

test("buildSeeds: every table is served as it is on disk, English key -> translation", () => {
  const seeds = S.buildSeeds(SEED);
  for (const l of ["de", "th", "ja"]) assert.deepEqual(seeds[l], read(l + ".json"), l);
  assert.equal(seeds.th["Cancel"], "ยกเลิก");
  assert.equal(seeds.th["Official"], "ทางการ");
  assert.equal(seeds.th["In progress"], "กำลังทำ");
  assert.ok(seeds.de["Cancel"] && seeds.de["Cancel"] !== "Cancel");
});

test("planGapFill: English prose goes out; a URL, a number, emoji or Thai never does; English never to English", () => {
  const mixed = ["Cancel", "ยกเลิก", "Cancel ยกเลิก", "https://example.com/a", "12:30", "📦", "Save as…"];
  assert.deepEqual(S.planGapFill(mixed, "de"), ["Cancel", "Save as…"]);
  assert.deepEqual(S.planGapFill(mixed, "th"), ["Cancel", "Save as…"]);
  assert.deepEqual(S.planGapFill(mixed, "en"), []);
});

test("gapPrompt translates from English into the named language", () => {
  assert.match(S.gapPrompt("German", ["Cancel"]), /from English to German/);
  assert.match(S.gapPrompt("Thai", ["Cancel"]), /from English to Thai/);
});

function loadWinLang(maps) {
  const calls = [];
  const win = {};
  const ctx = vm.createContext({
    window: win, setTimeout, Promise,
    fetch: async (url) => { calls.push(url); const l = String(url).split("lang=")[1]; return { json: async () => ({ map: maps[l] || {} }) }; },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "winlang.js"), "utf8"), ctx);
  return { WinLang: win.WinLang, calls };
}

test("WinLang: English is the source — en bypasses, every other language (th too) fetches", async () => {
  const { WinLang, calls } = loadWinLang({ th: { Cancel: "ยกเลิก" } });
  const en = await WinLang.build("en");
  assert.equal(en.tr("Cancel"), "Cancel");
  assert.equal(calls.length, 0);
  const th = await WinLang.build("th");
  assert.equal(th.tr("Cancel"), "ยกเลิก");
});
