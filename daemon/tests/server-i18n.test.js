// REKEY-PLAN.md PR 12: what server.js tells the owner (errors, fail(...), status lines) is English.
// Thai users get these through th.json when the whole string is static.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { hasThai } = require("../i18n-detect");

const SRC = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8").replace(/\r\n/g, "\n");
const TH = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "i18n-seed", "th.json"), "utf8"));

// literals handed to the helpers whose text ends up in the UI
const SHOWN = /\b(?:fail|done)\(\s*(?:(?:true|false|!!?\w+),\s*)?"((?:[^"\\\n]|\\.)*)"|new Error\("((?:[^"\\\n]|\\.)*)"|\bmsg:\s*"((?:[^"\\\n]|\\.)*)"/g;

test("messages passed to fail() / done() / new Error() / msg: are not Thai", () => {
  const found = [...SRC.matchAll(SHOWN)].map((m) => m[1] || m[2] || m[3]).filter(Boolean);
  assert.ok(found.length > 40, "the matcher still finds the owner-facing messages (" + found.length + ")");
  assert.deepEqual(found.filter(hasThai), []);
});

test("the converted static messages have a Thai translation", () => {
  for (const m of ["Unknown provider", "No key pasted yet", "No endpoint found", "Connected ✓", "Works ✓", "Plugin not found",
    "A core plugin cannot be removed", "This agent has no voice set yet", "Clip too long (limit ~60 seconds)",
    "GEMINI_API_KEY (⚙ CONNECT) is required for realtime", "File larger than 80MB", "Break ☕"]) {
    assert.ok(SRC.includes(JSON.stringify(m).slice(0, -1)) || SRC.includes(m), "server.js lost: " + m);
    assert.ok(m in TH, "th.json has no entry for " + m);
  }
});

test("the voice errors the overlay matches stay English", () => {
  assert.match(SRC, /GEMINI_API_KEY \(⚙ CONNECT\) is required for speech/);
  assert.match(SRC, /"Unknown voice: "/);
});

test("the two deliberate Thai migrations are untouched", () => {
  assert.match(SRC, /OFFICE_MD_OLD_TH/);
  assert.match(SRC, /มองเห็นเฉพาะไฟล์ใน workspace/);
});

// PR 13: the prompts, channel replies and notes templates are English; what stays Thai is on purpose.
test("every Thai line left in server.js is a deliberate one", () => {
  const ALLOWED = [
    /ครับ\/ผม|ค่ะ\/ฉัน/,                       // pronoun instructions for a Thai-speaking agent
    /\[\^[^\]]*ก-๙/,                           // file-name character classes
    /OFFICE_MD_OLD_TH|^\s*"(?:# OFFICE\.md — ข้อมูล|\(เจ้าของ|และจะเปิด|## เกี่ยวกับ)/, // the old Thai template (migration matcher)
    /มองเห็นเฉพาะไฟล์|ส่งไฟล์ให้ CEO ในแชท/,   // the stale-line migration
    /^\s*(?:th: \{ f: |m: "สวัสดี)/,            // Thai voice-preview sample
    /^\s*\["\{a\}: /,                           // BANTER_TH
    /^\s*(?:th: \["วัน|"[ก-๙])/,               // MOOD_LINES.th
  ];
  const stray = SRC.split("\n").map((l, i) => [i + 1, l]).filter(([, l]) => hasThai(l) && !ALLOWED.some((re) => re.test(l)));
  assert.deepEqual(stray.map(([n, l]) => n + ": " + l.trim().slice(0, 80)), []);
});

test("ambient banter is chosen by language: Thai keeps its set, everyone else gets English", () => {
  assert.match(SRC, /const BANTER = \{ th: BANTER_TH, en: BANTER_EN \}/);
  assert.match(SRC, /BANTER\[reg\.lang === "th" \? "th" : "en"\]/);
});
