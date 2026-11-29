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
  // The English strings are the keys of every table.
  const known = new Set();
  for (const f of fs.readdirSync(SEED).filter((n) => /^[a-z]{2}\.json$/.test(n)))
    for (const k of Object.keys(read(path.join(SEED, f)))) known.add(k);
  const af = path.join(SEED, "_authored.json");
  const authored = fs.existsSync(af) ? read(af) : { keys: [], languages: {} };
  const tables = {};
  for (const l of Object.keys(authored.languages)) tables[l] = read(path.join(SEED, l + ".json"));
  return { unsure: read(path.join(SEED, "_unsure.json")), known, authored, tables };
}

export function verify({ unsure, known, authored, tables }) {
  const errs = [];
  // _authored.json: the English strings that had no translation and were written in PR 22-24
  for (const k of authored.keys) if (!known.has(k)) errs.push(`authored key no longer exists: ${JSON.stringify(k).slice(0, 70)}`);
  for (const [lang, e] of Object.entries(authored.languages)) {
    if (!LEVELS.has(e.level) || !e.why) errs.push(`bad authored entry for ${lang}`);
    const missing = authored.keys.filter((k) => !(k in tables[lang]));
    if (missing.length) errs.push(`${lang}: ${missing.length} authored keys have no translation, e.g. ${JSON.stringify(missing[0]).slice(0, 50)}`);
  }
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

export function render({ unsure, authored }) {
  const cell = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const rows = [];
  for (const [key, langs] of Object.entries(unsure).sort(([a], [b]) => a.localeCompare(b)))
    for (const [lang, e] of Object.entries(langs))
      rows.push(`| \`${cell(key)}\` | ${lang} | ${cell(lang === "en" ? key : e.value)} | ${cell(e.why)} | ${cell(e.suggest)} |`);
  return [
    "# REKEY-UNSURE — translations that are not certain",
    "",
    "Generated from `daemon/i18n-seed/_unsure.json` by `node scripts/i18n-unsure.mjs --write`. Do not edit by hand.",
    "See REKEY-PLAN.md §7. `en` rows are English I wrote when the source was Thai; other languages list newly authored entries only.",
    "",
    "| Key (English) | Lang | Current value | Why unsure | Alternative |",
    "|---|---|---|---|---|",
    ...rows,
    "",
    "## Newly authored translations (PR 22–24)",
    "",
    `The ${authored.keys.length} English strings that the tables lacked (everything added to the UI while it was being rekeyed, plus a few older gaps) were translated into every language by me, not by a native speaker. None of them is listed one by one; the whole set is unverified, and the levels below say how much to trust each language.`,
    "",
    "| Lang | Level | Why |",
    "|---|---|---|",
    ...Object.entries(authored.languages).sort(([a], [b]) => a.localeCompare(b)).map(([l, e]) => `| ${l} | ${e.level} | ${cell(e.why)} |`),
    "",
    "Fragments (a string that is only the start or the end of a sentence, such as `tasks (✓`, `d ago`, `and do it`) are the most likely to read badly: the surface glues them to other text, and word order differs by language.",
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
