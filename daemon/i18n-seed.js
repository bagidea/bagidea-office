// Seed + gap-fill planning for the UI translation tables (REKEY-PLAN.md, PR 4).
//
// The runtime is key-agnostic while surfaces migrate from Thai to English source:
// every language's cache answers BOTH a Thai key (surfaces not migrated yet) and the
// English key of the same string (surfaces already migrated). Lookups are exact-match,
// so serving both costs nothing and no surface has to change in lockstep.
"use strict";

const fs = require("fs");
const path = require("path");
const { sourceKind, isTranslatable } = require("./i18n-detect");

const LANG_NAMES = {
  en: "English", th: "Thai", zh: "Simplified Chinese", ja: "Japanese", ko: "Korean",
  es: "Spanish", fr: "French", de: "German", hi: "Hindi", ar: "Arabic",
  pt: "Portuguese", ru: "Russian", id: "Indonesian", vi: "Vietnamese",
};

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };

// Table files only: "de.json", never "_unsure.json" or the "_bridge/" directory.
const isTable = (name) => /^[a-z]{2}\.json$/.test(name);

// English-keyed copy of a Thai-keyed table, via the Thai -> English bridge.
// If two Thai keys share one English string (merges.json) the first in sort order wins.
function aliasByEnglish(table, bridge, extra) {
  const out = {};
  for (const th of Object.keys(table).sort()) {
    const en = bridge[th];
    if (en && !(en in out) && typeof table[th] === "string" && table[th] !== "") out[en] = table[th];
  }
  // alternates: another English string for a Thai string the bridge already maps once
  for (const [en, th] of Object.entries(extra || {}))
    if (!(en in out) && typeof table[th] === "string" && table[th] !== "") out[en] = table[th];
  return out;
}

// { lang: { key: value } } for every table in seedDir.
//   en  -> the bridge itself (Thai -> English), over the legacy en.json
//   th  -> as-is (English -> Thai, added by a later PR; may not exist yet)
//   any other language -> its Thai-keyed table plus English-keyed aliases
function buildSeeds(seedDir) {
  const bridge = readJson(path.join(seedDir, "_bridge", "th-en.json")) || {};
  const extra = readJson(path.join(seedDir, "_bridge", "th-extra.json")) || {};
  const seeds = {};
  for (const f of fs.readdirSync(seedDir).filter(isTable)) {
    const lang = f.slice(0, -5);
    const table = readJson(path.join(seedDir, f)) || {};
    if (lang === "en") seeds.en = { ...table, ...bridge };
    else if (lang === "th") seeds.th = table;
    else seeds[lang] = { ...aliasByEnglish(table, bridge, extra), ...table };
  }
  if (!seeds.en && Object.keys(bridge).length) seeds.en = { ...bridge };
  return seeds;
}

// Which of the not-yet-cached strings should go to the translator, grouped by source
// language. A string already in the target language is left alone, and so is anything
// that is neither Thai nor English prose (URLs, numbers, emoji-only).
function planGapFill(strings, target) {
  const groups = { Thai: [], English: [] };
  for (const s of strings) {
    const kind = sourceKind(s);
    if (kind === "th" && target !== "th") groups.Thai.push(s);
    else if (kind === "en" && target !== "en" && isTranslatable(s)) groups.English.push(s);
  }
  return Object.entries(groups).filter(([, v]) => v.length).map(([from, list]) => ({ from, strings: list }));
}

function gapPrompt(from, langName, chunk) {
  return `Translate these UI strings from ${from} to ${langName}. ` +
    `Keep emoji, symbols, numbers, code and placeholders (like \${...}, <...>) EXACTLY. ` +
    `Natural, concise product-UI wording. Return ONLY a JSON object mapping each ` +
    `original string to its translation.\n\n` + JSON.stringify(chunk);
}

module.exports = { LANG_NAMES, isTable, aliasByEnglish, buildSeeds, planGapFill, gapPrompt };
