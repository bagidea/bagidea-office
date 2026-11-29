#!/usr/bin/env node
// One-off generator for daemon/i18n-seed/_bridge/ (REKEY-PLAN.md, PR 2).
// Deleted together with the bridge in the last rekey PR.
//
// th-en.json   Thai source string -> English (what an English user sees today)
// dropped.json harvested fragments that were never UI strings, with the reason
// missing-english.json  Thai keys in some table with no English yet (PR 3 writes them)
// (PR 3 emptied missing-english.json into th-en.json — do not re-run this generator over that work.)
// merges.json  Thai keys that intentionally map to the same English string
//
// English comes from overlay.html's curated DICT first (it overrides en.json at
// runtime), then en.json. Keys with no English anywhere are left for PR 3.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEED = path.join(ROOT, "daemon", "i18n-seed");
const OUT = path.join(SEED, "_bridge");

const en = JSON.parse(fs.readFileSync(path.join(SEED, "en.json"), "utf8"));

// The overlay's curated dictionary: { "<thai>": { en, zh, ja } }.
const lines = fs.readFileSync(path.join(ROOT, "daemon", "overlay.html"), "utf8").split(/\r?\n/);
const start = lines.findIndex((l) => /^\s*const DICT = \{/.test(l));
let end = start;
while (!/^  \};/.test(lines[end])) end++;
const DICT = new Function("return " + lines.slice(start, end + 1).join("\n").replace(/^\s*const DICT = /, "").replace(/;\s*$/, ""))();

// Decisions made by hand (see the PR description).
const OVERRIDE = {
  // Approve / Don't allow is the overlay's pair; "Reject" is the other, separate button.
  "ไม่อนุมัติ": "Don't allow",
  "ปฏิเสธ": "Reject",
};
const MERGES = [
  ["ภาษา", "ภาษา / Language"],
  ["ยังไม่เชื่อมต่อ", "ยังไม่ได้เชื่อมต่อ"],
  ["เปลี่ยน key ใหม่", "เปลี่ยน key"],
  ["Cancel", "ยกเลิก"],
  ["💾 Save", "💾 บันทึก"],
  ["กำลังทำงาน…", "ทำงานอยู่…"],
];

// Not strings: markup, code, comments and entity-encoded text the DOM can never produce.
function dropReason(k) {
  if (/^\s*<[a-z]/i.test(k) || /<\/?(div|span|input|button|label)\b/i.test(k)) return "markup";
  if (/^\s*(\/\/|\+\r?\n|const |let |function )/.test(k) || /[{};]\s*$/.test(k) && /=>|===/.test(k)) return "source-code";
  if (/&(lt|gt|amp|#\d+);/.test(k)) return "html-entity (the DOM never yields this text)";
  return null;
}

const bridge = {}, dropped = {};
for (const k of new Set([...Object.keys(en), ...Object.keys(DICT)])) {
  const why = dropReason(k);
  if (why) { dropped[k] = why; continue; }
  const v = OVERRIDE[k] ?? DICT[k]?.en ?? en[k];
  if (v) bridge[k] = v;
}

const sort = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, "th-en.json"), JSON.stringify(sort(bridge), null, 2) + "\n");
fs.writeFileSync(path.join(OUT, "dropped.json"), JSON.stringify(sort(dropped), null, 2) + "\n");
fs.writeFileSync(path.join(OUT, "merges.json"), JSON.stringify(MERGES, null, 2) + "\n");

const allThai = new Set();
for (const f of fs.readdirSync(SEED)) if (/^[a-z]{2}\.json$/.test(f))
  for (const k of Object.keys(JSON.parse(fs.readFileSync(path.join(SEED, f), "utf8")))) allThai.add(k);
const missing = [...allThai].filter((k) => !(k in bridge) && !(k in dropped));
fs.writeFileSync(path.join(OUT, "missing-english.json"), JSON.stringify(missing.sort(), null, 2) + "\n");
console.log(`bridge ${Object.keys(bridge).length}, dropped ${Object.keys(dropped).length}, still without English ${missing.length}`);
