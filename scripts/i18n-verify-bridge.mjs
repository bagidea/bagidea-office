#!/usr/bin/env node
// Proves the bridge in daemon/i18n-seed/_bridge/ is consistent with the seed tables
// (REKEY-PLAN.md, PR 2). Exit 1 and print every problem if not.
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { hasThai, hasEnglish } = require("../daemon/i18n-detect.js");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEED = path.join(ROOT, "daemon", "i18n-seed");
const B = path.join(SEED, "_bridge");
const read = (f) => JSON.parse(fs.readFileSync(f, "utf8"));

const bridge = read(path.join(B, "th-en.json"));
const dropped = read(path.join(B, "dropped.json"));
const missing = new Set(read(path.join(B, "missing-english.json")));
const merges = read(path.join(B, "merges.json"));

// Tokens a translation must keep verbatim: %n, ${…}, {name}, tags, entities.
const tokens = (s) => (s.match(/%[a-z]|\$\{[^}]*\}|\{[\w.]+\}|<\/?(?:b|i|u|a|br|em|code|kbd|span|div|strong)\b[^>]*>|&[a-z#0-9]+;/gi) || []).sort().join("\u0001");

export function verify() {
  const errs = [];

  // 1. Every seed key is bridged, dropped, or explicitly waiting for English.
  const seen = new Set();
  // th.json is English-keyed (checked in 5 below); every other table is Thai-keyed until its PR 17-20 rekey.
  for (const f of fs.readdirSync(SEED).filter((n) => /^[a-z]{2}\.json$/.test(n) && n !== "th.json"))
    for (const k of Object.keys(read(path.join(SEED, f)))) if (hasThai(k)) seen.add(k); // rekeyed tables (PR 17+) have English keys
  for (const k of seen)
    if (!(k in bridge) && !(k in dropped) && !missing.has(k)) errs.push(`seed key not classified: ${JSON.stringify(k).slice(0, 60)}`);

  // 2. The three sets are disjoint, and nothing stale is listed.
  for (const k of Object.keys(dropped)) if (k in bridge) errs.push(`both bridged and dropped: ${JSON.stringify(k).slice(0, 60)}`);
  for (const k of missing) {
    if (k in bridge || k in dropped) errs.push(`missing-english also classified: ${JSON.stringify(k).slice(0, 60)}`);
    if (!seen.has(k)) errs.push(`missing-english not in any table: ${JSON.stringify(k).slice(0, 60)}`);
  }

  // 3. Bridge values are English, and keep the key's placeholders.
  for (const [k, v] of Object.entries(bridge)) {
    if (!hasEnglish(v)) errs.push(`no English letters: ${JSON.stringify(k).slice(0, 40)} -> ${JSON.stringify(v)}`);
    if (hasThai(v)) errs.push(`Thai left in English value: ${JSON.stringify(k).slice(0, 40)} -> ${JSON.stringify(v).slice(0, 40)}`);
    if (tokens(k) !== tokens(v)) errs.push(`placeholder mismatch: ${JSON.stringify(k).slice(0, 40)} -> ${JSON.stringify(v).slice(0, 40)}`);
  }

  // 4. Two Thai keys may share an English string only if declared in merges.json.
  const byEn = {};
  for (const [k, v] of Object.entries(bridge)) (byEn[v] ||= []).push(k);
  const declared = new Set(merges.map((g) => [...g].sort().join("\u0001")));
  for (const [v, ks] of Object.entries(byEn))
    if (ks.length > 1 && !declared.has([...ks].sort().join("\u0001"))) errs.push(`undeclared collision on ${JSON.stringify(v)}: ${ks.join(" | ")}`);
  for (const g of merges) {
    const vals = new Set(g.map((k) => bridge[k]));
    if (vals.size !== 1 || vals.has(undefined)) errs.push(`merge group does not share one English value: ${g.join(" | ")}`);
  }
  // 5. th.json (PR 5) is the bridge inverted: English key -> an original Thai string.
  const thFile = path.join(SEED, "th.json");
  if (fs.existsSync(thFile)) {
    const th = read(thFile);
    const extra0 = fs.existsSync(path.join(B, "th-extra.json")) ? read(path.join(B, "th-extra.json")) : {};
    for (const [en, thai] of Object.entries(th)) {
      if (!hasEnglish(en) || hasThai(en)) errs.push(`th.json key is not English: ${JSON.stringify(en).slice(0, 40)}`);
      if (!hasThai(thai)) errs.push(`th.json value has no Thai: ${JSON.stringify(en).slice(0, 40)}`);
      if (bridge[thai] !== en && extra0[en] !== thai) errs.push(`th.json entry is not an original pair: ${JSON.stringify(en).slice(0, 40)} -> ${JSON.stringify(thai).slice(0, 40)}`);
      if (tokens(en) !== tokens(thai)) errs.push(`th.json placeholder mismatch: ${JSON.stringify(en).slice(0, 40)}`);
    }
    const extra = fs.existsSync(path.join(B, "th-extra.json")) ? read(path.join(B, "th-extra.json")) : {};
    for (const [en, thai] of Object.entries(extra)) {
      if (!(thai in bridge)) errs.push(`th-extra Thai is not a bridged Thai string: ${JSON.stringify(thai).slice(0, 40)}`);
      if (en === bridge[thai]) errs.push(`th-extra repeats the bridge: ${JSON.stringify(en).slice(0, 40)}`);
      if (!hasEnglish(en) || hasThai(en)) errs.push(`th-extra key is not English: ${JSON.stringify(en).slice(0, 40)}`);
      if (tokens(en) !== tokens(thai)) errs.push(`th-extra placeholder mismatch: ${JSON.stringify(en).slice(0, 40)}`);
    }
    for (const [thai, en] of Object.entries(bridge))
      if (hasThai(thai) && !(en in th)) errs.push(`bridged English key missing from th.json: ${JSON.stringify(en).slice(0, 40)}`);
  }
  return errs;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const errs = verify();
  if (errs.length) { console.error(errs.length + " problem(s):\n  " + errs.join("\n  ")); process.exit(1); }
  console.log(`bridge ok: ${Object.keys(bridge).length} bridged, ${Object.keys(dropped).length} dropped, ${missing.size} waiting for English`);
}
