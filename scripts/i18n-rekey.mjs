#!/usr/bin/env node
// Physical rekey of a seed table: Thai keys -> English keys (REKEY-PLAN.md, PR 17-20).
//
//   node scripts/i18n-rekey.mjs ar,de,es          dry run: counts and what would be dropped
//   node scripts/i18n-rekey.mjs ar,de,es --write  rewrite daemon/i18n-seed/<lang>.json
//
// The result is exactly what the runtime already served for English keys (i18n-seed.js
// aliasByEnglish: bridge + th-extra), so the rekey loses nothing a surface could ask for. The
// value of every entry is untouched. Keys without Thai are kept as they are. Thai keys with no
// English (the dropped garbage in _bridge/dropped.json) are reported and dropped.
// Output: sorted, one key per line (like th.json).
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { hasThai } = require("../daemon/i18n-detect.js");
const { aliasByEnglish } = require("../daemon/i18n-seed.js");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEED = path.join(ROOT, "daemon", "i18n-seed");
const read = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const bridge = read(path.join(SEED, "_bridge", "th-en.json"));
const extra = read(path.join(SEED, "_bridge", "th-extra.json"));
const dropped = read(path.join(SEED, "_bridge", "dropped.json"));

// Inherited translations with stray Thai in them (found by i18n-verify-rekey --flags), corrected as
// they are carried over (a string = the whole value, a function = an edit of it).
// Everything else is carried over untouched.
const FIXES = {
  ar: { "📋 Assign task": "📋 إسناد مهمة" },
  es: { "create project X at &lt;alias&gt;": "Crear proyecto X en &lt;alias&gt;" },
  ja: {
    "create project X at &lt;alias&gt;": "&lt;別名&gt; にプロジェクトXを作成",
    "“<b>Run now</b>” = the team does this workflow now and reports back · “<b>Save as Skill</b>” = save it as a skill you assign to an agent in Settings and reuse anytime (or just tell an agent to “run &lt;workflow name&gt;”).": (v) => v.replace("「รัน &lt;ชื่อ workflow&gt;」", "「&lt;ワークフロー名&gt; を実行」"),
  },
  ko: {
    "“<b>Run now</b>” = have the team follow this workflow right now and report the result · “<b>Create as Skill</b>” = save it as a skill you can tick for an agent in Settings, so you can reuse it any time (or tell an agent to “run <workflow name>”)": (v) => v.replace("워크าก플로", "워크플로"),
  },
  pt: { "create project X at &lt;alias&gt;": "Criar projeto X em &lt;apelido&gt;" },
  hi: {
    "create project X at &lt;alias&gt;": "प्रोजेक्ट X को &lt;उपनाम&gt; पर बनाएं",
    "e.g., \"Thai\" / \"English\" / \"User's language\"": "जैसे \"थाई\" / \"English\" / \"उपयोगकर्ता की भाषा के अनुसार\"",
    "🎤 VOICE COMMAND HOTKEY — Press = Start recording · Press again = Transcribe + Send to Director (Transcribed via Whisper/Gemini using keys in CONNECT)": "🎤 HOTKEY वॉयस कमांड — दबाएं = रिकॉर्डिंग शुरू · फिर से दबाएं = ट्रांसक्राइब + Director को भेजें (CONNECT में मौजूद कुंजी से Whisper/Gemini द्वारा ट्रांसक्राइब किया गया)",
  },
};

export function rekey(table, lang) {
  const thaiKeys = Object.keys(table).filter(hasThai);
  const out = aliasByEnglish(Object.fromEntries(thaiKeys.map((k) => [k, table[k]])), bridge, extra);
  const native = Object.keys(table).filter((k) => !hasThai(k));
  for (const k of native) if (!(k in out)) out[k] = table[k];
  for (const [k, v] of Object.entries((lang && FIXES[lang]) || {})) if (k in out) out[k] = typeof v === "function" ? v(out[k]) : v;
  const sorted = {};
  for (const k of Object.keys(out).sort()) sorted[k] = out[k];
  const lost = thaiKeys.filter((k) => !(k in bridge));
  return { table: sorted, lost };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const langs = (process.argv[2] || "").split(",").filter((l) => /^[a-z]{2}$/.test(l));
  if (!langs.length || langs.some((l) => l === "en" || l === "th")) { console.error("usage: i18n-rekey.mjs <lang,lang,…> [--write]  (not en/th)"); process.exit(2); }
  for (const lang of langs) {
    const file = path.join(SEED, lang + ".json");
    const table = read(file);
    if (!Object.keys(table).some(hasThai)) { console.log(`${lang}: already English-keyed, skipped`); continue; }
    const { table: out, lost } = rekey(table, lang);
    const unexplained = lost.filter((k) => !(k in dropped));
    console.log(`${lang}: ${Object.keys(table).length} keys -> ${Object.keys(out).length}; dropped ${lost.length} (${lost.length - unexplained.length} listed in dropped.json)` +
      (unexplained.length ? `; UNEXPLAINED: ${unexplained.slice(0, 5).map((k) => JSON.stringify(k).slice(0, 30)).join(", ")}` : ""));
    if (unexplained.length) process.exit(1);
    if (process.argv.includes("--write")) fs.writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
  }
}
