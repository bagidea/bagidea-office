#!/usr/bin/env node
// Checks the translation tables in daemon/i18n-seed/ (REKEY-PLAN.md R7).
//
//   node scripts/i18n-verify-tables.mjs          structural checks, exit 1 on a problem
//   node scripts/i18n-verify-tables.mjs --flags  also list entries an automated check distrusts
//
// Every table is { "English source string": "translation" }, sorted. Errors: a key with Thai in it,
// unsorted keys, a non-string or empty value, a Thai value in a language that is not Thai, a Thai
// table whose value has no Thai. Flags (for a human to look at, never a gate): a placeholder or tag
// that differs between key and value, a value identical to its key, a length ratio over 3x.
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { hasThai, hasEnglish } = require("../daemon/i18n-detect.js");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEED = path.join(ROOT, "daemon", "i18n-seed");
const read = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
// Tokens a translation must keep verbatim: %n, ${…}, {name}, tags, entities.
const tokens = (s) => (String(s).match(/%[a-z]|\$\{[^}]*\}|\{[\w.]+\}|<\/?(?:b|i|u|a|br|em|code|kbd|span|div|strong)\b[^>]*>|&[a-z#0-9]+;/gi) || []).sort().join("\u0001");

export function verify() {
  const errs = [], flags = [], tables = [];
  for (const f of fs.readdirSync(SEED).filter((n) => /^[a-z]{2}\.json$/.test(n))) {
    const lang = f.slice(0, -5);
    const table = read(path.join(SEED, f));
    const keys = Object.keys(table);
    tables.push(lang);
    if (lang === "en") { errs.push("en.json must not exist: English is the source language"); continue; }
    if (keys.some((k, i) => i && keys[i - 1] > k)) errs.push(`${lang}: keys are not sorted`);
    for (const [k, v] of Object.entries(table)) {
      const at = `${lang}: ${JSON.stringify(k).slice(0, 50)}`;
      if (hasThai(k)) errs.push(`${at}: Thai key`);
      if (typeof v !== "string" || !v.trim()) { errs.push(`${at}: empty value`); continue; }
      if (lang === "th") {
        if (!hasThai(v)) errs.push(`${at}: Thai value has no Thai`);
        if (!hasEnglish(k)) errs.push(`${at}: key has no English`);
      } else if (hasThai(v)) errs.push(`${at}: residual Thai in the value`);
      if (tokens(k) !== tokens(v)) flags.push(`${at}: placeholder mismatch -> ${JSON.stringify(v).slice(0, 40)}`);
      if (lang !== "th" && v === k && k.length > 12 && !/^[\p{S}\p{P}\d\s]*$/u.test(k)) flags.push(`${at}: value identical to key`);
      else if (!/^(ja|zh|ko|th)$/.test(lang) && k.length > 12 && (v.length > k.length * 3 || v.length * 3 < k.length)) flags.push(`${at}: length ratio -> ${JSON.stringify(v).slice(0, 40)}`);
    }
  }
  return { errs, flags, tables };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { errs, flags, tables } = verify();
  if (process.argv.includes("--flags")) console.log(flags.join("\n"));
  if (errs.length) { console.error(errs.length + " problem(s):\n  " + errs.join("\n  ")); process.exit(1); }
  console.log(`tables ok: ${tables.length} (${tables.join(", ")}), ${flags.length} flagged for a human look`);
}
