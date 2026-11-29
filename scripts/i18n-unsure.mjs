#!/usr/bin/env node
// REKEY-PLAN.md §7. daemon/i18n-seed/_unsure.json is the sidecar of translations that are
// not certain; REKEY-UNSURE.md is generated from it. Entries are keyed by the English string
// (the future key). Exit 1 if a sidecar key no longer exists, or the markdown is stale.
//   node scripts/i18n-unsure.mjs          check
//   node scripts/i18n-unsure.mjs --write  regenerate REKEY-UNSURE.md
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEED = path.join(ROOT, "daemon", "i18n-seed");
const read = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const LEVELS = new Set(["unsure"]);

export function load() {
  const bridgeFile = path.join(SEED, "_bridge", "th-en.json");
  const bridge = fs.existsSync(bridgeFile) ? read(bridgeFile) : {};
  const thaiOf = {}; // English -> Thai source(s), while the bridge exists
  for (const [th, en] of Object.entries(bridge)) (thaiOf[en] ||= []).push(th);
  const known = new Set(Object.keys(thaiOf));
  // After the physical rekey the English strings are the seed keys themselves.
  for (const f of fs.readdirSync(SEED).filter((n) => /^[a-z]{2}\.json$/.test(n) && n !== "en.json"))
    for (const k of Object.keys(read(path.join(SEED, f)))) if (/[A-Za-z]/.test(k) && !/[฀-๿]/.test(k)) known.add(k);
  return { unsure: read(path.join(SEED, "_unsure.json")), thaiOf, known };
}

export function verify({ unsure, known }) {
  const errs = [];
  for (const [key, langs] of Object.entries(unsure)) {
    if (!known.has(key)) errs.push(`unsure key no longer exists: ${JSON.stringify(key).slice(0, 70)}`);
    for (const [lang, e] of Object.entries(langs)) {
      if (!/^[a-z]{2}$/.test(lang)) errs.push(`bad language ${lang} on ${JSON.stringify(key).slice(0, 40)}`);
      if (!LEVELS.has(e.level)) errs.push(`bad level ${e.level} on ${JSON.stringify(key).slice(0, 40)}`);
      if (!e.why) errs.push(`missing "why" on ${JSON.stringify(key).slice(0, 40)}`);
    }
  }
  return errs;
}

export function render({ unsure, thaiOf }) {
  const cell = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const rows = [];
  for (const [key, langs] of Object.entries(unsure).sort(([a], [b]) => a.localeCompare(b)))
    for (const [lang, e] of Object.entries(langs))
      rows.push(`| \`${cell(key)}\` | ${lang} | ${cell(lang === "en" ? key : e.value)} | ${cell((thaiOf[key] || []).join(" / "))} | ${cell(e.why)} | ${cell(e.suggest)} |`);
  return [
    "# REKEY-UNSURE — translations that are not certain",
    "",
    "Generated from `daemon/i18n-seed/_unsure.json` by `node scripts/i18n-unsure.mjs --write`. Do not edit by hand.",
    "See REKEY-PLAN.md §7. `en` rows are English I wrote for a Thai source; other languages list newly authored entries only.",
    "",
    "| Key (English) | Lang | Current value | Thai source | Why unsure | Alternative |",
    "|---|---|---|---|---|---|",
    ...rows,
    "",
  ].join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const data = load();
  const errs = verify(data);
  const md = render(data);
  const out = path.join(ROOT, "REKEY-UNSURE.md");
  if (process.argv.includes("--write")) fs.writeFileSync(out, md);
  else if (!fs.existsSync(out) || fs.readFileSync(out, "utf8").replace(/\r\n/g, "\n") !== md) errs.push("REKEY-UNSURE.md is stale — run: node scripts/i18n-unsure.mjs --write");
  if (errs.length) { console.error(errs.length + " problem(s):\n  " + errs.join("\n  ")); process.exit(1); }
  console.log(`unsure ok: ${Object.keys(data.unsure).length} keys`);
}
