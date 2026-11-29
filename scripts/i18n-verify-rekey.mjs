#!/usr/bin/env node
// Proves the physically rekeyed seed tables are sound (REKEY-PLAN.md R7, PR 17-20).
//
//   node scripts/i18n-verify-rekey.mjs                  structural checks on every English-keyed table
//   node scripts/i18n-verify-rekey.mjs --against REV    also prove each one is the lossless rekey of
//                                                        the Thai-keyed table at git revision REV
//   node scripts/i18n-verify-rekey.mjs --flags          list entries an automated check distrusts
//
// Structural errors exit 1. Flags (placeholder mismatch, value identical to key, residual Thai,
// length ratio > 3x) are warnings: they are for a human to look at, not a gate.
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { rekey } from "./i18n-rekey.mjs";

const require = createRequire(import.meta.url);
const { hasThai, hasEnglish } = require("../daemon/i18n-detect.js");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEED = path.join(ROOT, "daemon", "i18n-seed");
const read = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const tokens = (s) => (String(s).match(/%[a-z]|\$\{[^}]*\}|\{[\w.]+\}|<\/?(?:b|i|u|a|br|em|code|kbd|span|div|strong)\b[^>]*>|&[a-z#0-9]+;/gi) || []).sort().join("\u0001");

export function verify({ against } = {}) {
  const errs = [], flags = [], rekeyed = [];
  const th = read(path.join(SEED, "th.json"));
  const merges = new Set(); // English strings whose Thai keys were merged
  for (const f of fs.readdirSync(SEED).filter((n) => /^[a-z]{2}\.json$/.test(n) && n !== "en.json" && n !== "th.json")) {
    const lang = f.slice(0, -5);
    const table = read(path.join(SEED, f));
    const keys = Object.keys(table);
    if (keys.some(hasThai)) continue; // not rekeyed yet
    rekeyed.push(lang);
    // sorted, so the diff of a later change is reviewable
    if (keys.some((k, i) => i && keys[i - 1] > k)) errs.push(`${lang}: keys are not sorted`);
    for (const [k, v] of Object.entries(table)) {
      if (typeof v !== "string" || !v.trim()) { errs.push(`${lang}: empty value for ${JSON.stringify(k).slice(0, 40)}`); continue; }
      if (hasEnglish(k) && !(k in th)) flags.push(`${lang}: key is not a bridged English string (kept from the old table): ${JSON.stringify(k).slice(0, 50)}`);
      if (hasThai(v)) flags.push(`${lang}: residual Thai: ${JSON.stringify(k).slice(0, 40)} -> ${JSON.stringify(v).slice(0, 40)}`);
      if (tokens(k) !== tokens(v)) flags.push(`${lang}: placeholder mismatch: ${JSON.stringify(k).slice(0, 40)} -> ${JSON.stringify(v).slice(0, 40)}`);
      if (v === k && k.length > 12 && !/^[\p{S}\p{P}\d\s]*$/u.test(k)) flags.push(`${lang}: value identical to key: ${JSON.stringify(k).slice(0, 50)}`);
      else if (!/^(ja|zh|ko)$/.test(lang) && k.length > 12 && (v.length > k.length * 3 || v.length * 3 < k.length)) flags.push(`${lang}: length ratio: ${JSON.stringify(k).slice(0, 40)} -> ${JSON.stringify(v).slice(0, 40)}`);
    }
    if (against) {
      let old;
      try { old = JSON.parse(execFileSync("git", ["show", `${against}:daemon/i18n-seed/${f}`], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26 })); }
      catch { errs.push(`${lang}: cannot read ${f} at ${against}`); continue; }
      const want = rekey(old, lang).table;
      const a = JSON.stringify(want), b = JSON.stringify(table);
      if (a !== b) errs.push(`${lang}: not the rekey of ${against} (${Object.keys(want).length} expected keys, ${keys.length} found)`);
      // every old value survives somewhere, unless its Thai key was dropped garbage or lost a merge
      const now = new Set(Object.values(table));
      const gone = Object.values(old).filter((v) => !now.has(v));
      if (gone.length > 80) errs.push(`${lang}: ${gone.length} old values vanished`);
    }
  }
  return { errs, flags, rekeyed };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf("--against");
  const { errs, flags, rekeyed } = verify({ against: i > 0 ? process.argv[i + 1] : undefined });
  if (process.argv.includes("--flags")) console.log(flags.join("\n"));
  if (errs.length) { console.error(errs.length + " problem(s):\n  " + errs.join("\n  ")); process.exit(1); }
  console.log(`rekey ok: ${rekeyed.length} English-keyed table(s) [${rekeyed.join(", ")}], ${flags.length} flagged for a human look`);
}
