#!/usr/bin/env node
// Counts lines containing Thai in product source, per file, and compares them with
// the committed baseline (scripts/i18n-baseline.json).
//
//   node scripts/i18n-inventory.mjs           print the table
//   node scripts/i18n-inventory.mjs --check   exit 1 if any file gained Thai lines or a
//                                             new file outside the allowlist has Thai
//   node scripts/i18n-inventory.mjs --write   rewrite the baseline (after a PR removed Thai)
//
// Part of the English-source rekey (REKEY-PLAN.md). The baseline only ever shrinks.
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { hasThai } = require("../daemon/i18n-detect.js");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE = path.join(ROOT, "scripts", "i18n-baseline.json");
const ALLOW = JSON.parse(fs.readFileSync(path.join(ROOT, "scripts", "i18n-allowlist.json"), "utf8")).keepThai;
const EXT = new Set([".js", ".mjs", ".cjs", ".html", ".css", ".gd", ".ps1", ".rs"]);

const allowed = (f) => ALLOW.some((p) => f.startsWith(p));

export function inventory() {
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, maxBuffer: 64 << 20 })
    .toString("utf8").split("\0").filter(Boolean);
  const counts = {}, kept = {};
  for (const f of files) {
    if (!EXT.has(path.extname(f))) continue;
    let text;
    try { text = fs.readFileSync(path.join(ROOT, f), "utf8"); } catch { continue; }
    const n = text.split(/\r?\n/).filter(hasThai).length;
    if (!n) continue;
    (allowed(f) ? kept : counts)[f] = n;
  }
  return { counts, kept };
}

const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);

function main() {
  const arg = process.argv[2];
  const { counts, kept } = inventory();

  if (arg === "--write") {
    const sorted = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
    fs.writeFileSync(BASELINE, JSON.stringify(sorted, null, 2) + "\n");
    console.log(`baseline written: ${Object.keys(sorted).length} files, ${sum(sorted)} Thai lines`);
    return;
  }

  const base = fs.existsSync(BASELINE) ? JSON.parse(fs.readFileSync(BASELINE, "utf8")) : {};

  if (arg === "--check") {
    const bad = [];
    for (const [f, n] of Object.entries(counts)) {
      if (!(f in base)) bad.push(`${f}: ${n} Thai line(s) in a file that is not in the baseline or the allowlist`);
      else if (n > base[f]) bad.push(`${f}: ${n} Thai lines, baseline allows ${base[f]}`);
    }
    if (bad.length) {
      console.error("i18n inventory check failed:\n  " + bad.join("\n  "));
      console.error("New UI text is written in English. If this is deliberate, see scripts/i18n-allowlist.json.");
      process.exit(1);
    }
    console.log(`i18n inventory ok: ${sum(counts)} Thai lines (baseline ${sum(base)})`);
    return;
  }

  const rows = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  for (const [f, n] of rows) console.log(String(n).padStart(5), f, f in base ? "" : "(not in baseline)");
  console.log(`\n${sum(counts)} Thai lines in ${rows.length} product files`);
  console.log(`${sum(kept)} Thai lines in ${Object.keys(kept).length} allowlisted files (kept on purpose)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
