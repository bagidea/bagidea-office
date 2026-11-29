// REKEY-PLAN.md PR 4: the runtime answers Thai AND English keys, treats every language
// (th and en included) as an ordinary table, and gap-fills from the right source language.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const S = require("../i18n-seed");

const SEED = path.join(__dirname, "..", "i18n-seed");
const read = (f) => JSON.parse(fs.readFileSync(path.join(SEED, f), "utf8"));

test("buildSeeds: only real language tables, never _unsure.json or _bridge", () => {
  const seeds = S.buildSeeds(SEED);
  for (const l of Object.keys(seeds)) assert.match(l, /^[a-z]{2}$/);
  assert.ok(seeds.en && seeds.de && seeds.ja);
});

test("buildSeeds: en serves Thai -> English from the bridge, including the PR 3 additions", () => {
  const { en } = S.buildSeeds(SEED);
  assert.equal(en["ทางการ"], "Official");
  assert.equal(en["ยกเลิก"], "Cancel");
});

test("buildSeeds: a Thai-keyed table answers the English key as well as the Thai key", () => {
  // every shipped table is English-keyed after PR 17-20; the runtime still accepts an old Thai-keyed one
  const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "seed-"));
  fs.mkdirSync(path.join(dir, "_bridge"));
  fs.writeFileSync(path.join(dir, "_bridge", "th-en.json"), JSON.stringify({ "ยกเลิก": "Cancel" }));
  fs.writeFileSync(path.join(dir, "fr.json"), JSON.stringify({ "ยกเลิก": "Annuler" }));
  const seeds = S.buildSeeds(dir);
  assert.equal(seeds.fr["ยกเลิก"], "Annuler");
  assert.equal(seeds.fr["Cancel"], "Annuler");
});

test("buildSeeds: every shipped table is English-keyed and answers the English key", () => {
  const seeds = S.buildSeeds(SEED);
  const de = read("de.json");
  assert.equal(seeds.de["Cancel"], de["Cancel"]);
  for (const [k, v] of Object.entries(de)) assert.equal(seeds.de[k], v);
});

test("buildSeeds: a th table (added later) is served as-is, not aliased", () => {
  const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "seed-"));
  fs.mkdirSync(path.join(dir, "_bridge"));
  fs.writeFileSync(path.join(dir, "_bridge", "th-en.json"), JSON.stringify({ "ยกเลิก": "Cancel" }));
  fs.writeFileSync(path.join(dir, "th.json"), JSON.stringify({ Cancel: "ยกเลิก" }));
  fs.writeFileSync(path.join(dir, "de.json"), JSON.stringify({ "ยกเลิก": "Abbrechen" }));
  const seeds = S.buildSeeds(dir);
  assert.deepEqual(seeds.th, { Cancel: "ยกเลิก" });
  assert.deepEqual(seeds.de, { Cancel: "Abbrechen", "ยกเลิก": "Abbrechen" });
  assert.deepEqual(seeds.en, { "ยกเลิก": "Cancel" });
});

test("planGapFill: each string goes out with its own source language, never to its own language", () => {
  const mixed = ["ยกเลิก", "Cancel", "https://example.com/a", "12:30", "📦"];
  assert.deepEqual(S.planGapFill(mixed, "de"), [
    { from: "Thai", strings: ["ยกเลิก"] },
    { from: "English", strings: ["Cancel"] },
  ]);
  assert.deepEqual(S.planGapFill(mixed, "en"), [{ from: "Thai", strings: ["ยกเลิก"] }]);
  assert.deepEqual(S.planGapFill(mixed, "th"), [{ from: "English", strings: ["Cancel"] }]);
});

test("gapPrompt names the real source language", () => {
  assert.match(S.gapPrompt("English", "Thai", ["Cancel"]), /from English to Thai/);
  assert.match(S.gapPrompt("Thai", "German", ["ยกเลิก"]), /from Thai to German/);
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

test("WinLang: the default source is English — en bypasses, th fetches", async () => {
  const { WinLang, calls } = loadWinLang({ th: { Cancel: "ยกเลิก" } });
  const en = await WinLang.build("en");
  assert.equal(en.tr("Cancel"), "Cancel");
  assert.equal(calls.length, 0);
  const th = await WinLang.build("th");
  assert.equal(th.tr("Cancel"), "ยกเลิก");
});

test("WinLang: a window can still declare a Thai source (th bypasses, en fetches)", async () => {
  const { WinLang, calls } = loadWinLang({ en: { "ยกเลิก": "Cancel" } });
  const th = await WinLang.build("th", { source: "th" });
  assert.equal(th.tr("ยกเลิก"), "ยกเลิก");
  assert.equal(calls.length, 0);
  const en = await WinLang.build("en", { source: "th" });
  assert.equal(en.tr("ยกเลิก"), "Cancel");
});

test("WinLang: an English-source window bypasses en and fetches th", async () => {
  const { WinLang, calls } = loadWinLang({ th: { Cancel: "ยกเลิก" } });
  const en = await WinLang.build("en", { source: "en" });
  assert.equal(en.tr("Cancel"), "Cancel");
  assert.equal(calls.length, 0);
  const th = await WinLang.build("th", { source: "en" });
  assert.equal(th.tr("Cancel"), "ยกเลิก");
  assert.equal(th.tr("Unknown"), "Unknown");
});

test("th.json is the bridge inverted: English key -> the original Thai, served as an ordinary table", () => {
  const { execFileSync } = require("child_process");
  execFileSync(process.execPath, [path.join(__dirname, "..", "..", "scripts", "i18n-build-th.mjs"), "--check"], { stdio: "pipe" });
  const { th } = S.buildSeeds(SEED);
  assert.equal(th["Cancel"], "ยกเลิก");
  assert.equal(th["Official"], "ทางการ");
  assert.equal(th["In progress"], "กำลังทำ");
  assert.ok(Object.keys(th).length > 700);
});
