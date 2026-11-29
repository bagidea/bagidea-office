// Seed + gap-fill planning for the UI translation tables (REKEY-PLAN.md).
//
// English is the source language: every string the UI shows is written in English and is the key
// of each language's table. Every other language, Thai included, is one table
// daemon/i18n-seed/<lang>.json mapping the English string to its translation. Lookups are
// exact-match, trimmed, and a missing key falls back to the English string itself.
"use strict";

const fs = require("fs");
const path = require("path");
const { isTranslatable } = require("./i18n-detect");

const LANG_NAMES = {
  en: "English", th: "Thai", zh: "Simplified Chinese", ja: "Japanese", ko: "Korean",
  es: "Spanish", fr: "French", de: "German", hi: "Hindi", ar: "Arabic",
  pt: "Portuguese", ru: "Russian", id: "Indonesian", vi: "Vietnamese",
};

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };

// Table files only: "de.json", never "_unsure.json". English has no table (it is the source).
const isTable = (name) => /^[a-z]{2}\.json$/.test(name) && name !== "en.json";

// { lang: { englishString: translation } } for every table in seedDir.
function buildSeeds(seedDir) {
  const seeds = {};
  for (const f of fs.readdirSync(seedDir).filter(isTable)) seeds[f.slice(0, -5)] = readJson(path.join(seedDir, f)) || {};
  return seeds;
}

// The not-yet-cached strings worth sending to the translator: English prose only. A URL, a path,
// a number or an emoji-only string is left alone, and so is anything containing Thai (user
// content, never UI source).
function planGapFill(strings, target) {
  if (target === "en") return [];
  return strings.filter(isTranslatable);
}

function gapPrompt(langName, chunk) {
  return `Translate these UI strings from English to ${langName}. ` +
    `Keep emoji, symbols, numbers, code and placeholders (like \${...}, <...>) EXACTLY. ` +
    `Natural, concise product-UI wording. Return ONLY a JSON object mapping each ` +
    `original string to its translation.\n\n` + JSON.stringify(chunk);
}

module.exports = { LANG_NAMES, isTable, buildSeeds, planGapFill, gapPrompt };
