#!/usr/bin/env node
// Generates daemon/i18n-seed/th.json (REKEY-PLAN.md, PR 5): English key -> the ORIGINAL Thai
// string, by inverting the Thai -> English bridge. No machine translation is involved: the
// Thai a user sees is exactly the Thai the app has always shown.
//
// Where several Thai strings share one English string (the declared groups in merges.json)
// one has to stand for the English key. Rule: the shortest member that contains Thai;
// PREFER overrides it where that is a bare fragment.
//   node scripts/i18n-build-th.mjs          write th.json
//   node scripts/i18n-build-th.mjs --check  exit 1 if th.json is not what would be generated
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { hasThai } = require("../daemon/i18n-detect.js");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEED = path.join(ROOT, "daemon", "i18n-seed");
const OUT = path.join(SEED, "th.json");

// English key -> the Thai member that stands for it, when "shortest" would pick a fragment.
const PREFER = { "In progress": "กำลังทำ" };

export function generate() {
  const bridge = JSON.parse(fs.readFileSync(path.join(SEED, "_bridge", "th-en.json"), "utf8"));
  const byEn = {};
  for (const [th, en] of Object.entries(bridge)) (byEn[en] ||= []).push(th);
  const out = {};
  for (const [en, ths] of Object.entries(byEn)) {
    const cands = ths.filter(hasThai);
    if (!cands.length) continue; // no Thai original (e.g. an English-only key): nothing to translate back
    out[en] = PREFER[en] && cands.includes(PREFER[en])
      ? PREFER[en]
      : cands.sort((a, b) => a.length - b.length || a.localeCompare(b))[0];
  }
  // Alternates: one Thai string that reads as two different English strings in two places
  // (e.g. "ทุกวัน" is "daily at" in the workflow builder and "Daily" in a dropdown).
  const extraFile = path.join(SEED, "_bridge", "th-extra.json");
  const extra = fs.existsSync(extraFile) ? JSON.parse(fs.readFileSync(extraFile, "utf8")) : {};
  for (const [en, th] of Object.entries(extra)) {
    if (en in out && out[en] !== th) throw new Error("th-extra clashes with the bridge: " + en);
    out[en] = th;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const text = JSON.stringify(generate(), null, 2) + "\n";
  if (process.argv.includes("--check")) {
    const cur = fs.existsSync(OUT) ? fs.readFileSync(OUT, "utf8").replace(/\r\n/g, "\n") : "";
    if (cur !== text) { console.error("th.json is stale — run: node scripts/i18n-build-th.mjs"); process.exit(1); }
    console.log("th.json up to date");
  } else {
    fs.writeFileSync(OUT, text);
    console.log(`th.json: ${Object.keys(JSON.parse(text)).length} entries`);
  }
}
