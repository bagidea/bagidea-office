// Lists every string a pop-out window can show through tr() / data-i18n, so the window can
// hand them to the daemon (WinLang.ensure) and a test can prove each one is translated.
// Used by daemon/tests/workflow-i18n.test.js and by `node scripts/i18n-window-strings.cjs <html> --write`.
// REKEY-PLAN.md, PR 6 (reused by PR 11 for the other windows).
"use strict";
const fs = require("fs");

const STR = /"((?:[^"\\\n]|\\.)*)"/g;
const decode = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const lits = (s) => [...s.matchAll(STR)].map((m) => JSON.parse('"' + m[1] + '"'));

// the text between the brackets of a declaration like `let TYPES = [ ... ];`
function literalAfter(src, head) {
  const i = src.indexOf(head);
  if (i < 0) return undefined;
  const j = src.indexOf("\n", src.indexOf(head.endsWith("[") ? "];" : "};", i));
  return new Function("return " + src.slice(i + head.indexOf("=") + 1, j).trim().replace(/;$/, ""))();
}

function extract(html) {
  const out = new Set();
  const add = (s) => { if (typeof s === "string" && /[A-Za-z]/.test(s) && !/^data-/.test(s)) out.add(s); };
  // tr("…") and flash("…") calls, one level of nested parentheses
  const call = /\b(?:tr|flash)\(((?:[^()"]|"(?:[^"\\\n]|\\.)*"|\((?:[^()"]|"(?:[^"\\\n]|\\.)*")*\))*)\)/g;
  for (const m of html.matchAll(call)) lits(m[1]).forEach(add);
  // attributes the window re-applies on a language change
  for (const m of html.matchAll(/data-(?:i18n|i18h|ph)="([^"]*)"/g)) add(decode(m[1]));
  // tables whose values are passed through tr() later
  const types = literalAfter(html, "let TYPES = [");
  if (types) types.forEach((t) => add(t[1]));
  for (const head of ["const HINTS = {", "const TRIG_FIELDS = {", "const STATE_LABEL = {"]) {
    const o = literalAfter(html, head);
    if (o) Object.values(o).flat().forEach(add);
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}

// the literal `const UI_STRINGS = [ ... ];` inside the window
function declared(html) {
  const m = html.match(/const UI_STRINGS = \[([\s\S]*?)\n  \];/);
  return m ? new Function("return [" + m[1] + "]")() : [];
}

module.exports = { extract, declared };

if (require.main === module) {
  const file = process.argv[2];
  const eol = (t) => (t.includes("\r\n") ? "\r\n" : "\n");
  let html = fs.readFileSync(file, "utf8");
  const nl = eol(html);
  const list = extract(html.replace(/\r\n/g, "\n"));
  const body = list.map((s) => "    " + JSON.stringify(s)).join(",\n");
  if (process.argv.includes("--write")) {
    const t = html.replace(/\r\n/g, "\n");
    const re = /(const UI_STRINGS = \[\n)[\s\S]*?(\n  \];)/;
    if (!re.test(t)) throw new Error("no UI_STRINGS in " + file);
    fs.writeFileSync(file, t.replace(re, (_, a, b) => a + body + b).replace(/\n/g, nl));
  }
  console.log(list.length + " strings");
}
