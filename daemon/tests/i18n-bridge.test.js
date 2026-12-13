// The Thai -> English bridge (REKEY-PLAN.md, PR 2) must stay consistent with the seed
// tables until the physical rekey replaces it.
const test = require("node:test");
const assert = require("node:assert");
const { execFileSync } = require("child_process");
const path = require("path");

test("i18n bridge classifies every seed key and every collision is declared", () => {
  const script = path.join(__dirname, "..", "..", "scripts", "i18n-verify-bridge.mjs");
  try {
    execFileSync(process.execPath, [script], { encoding: "utf8", stdio: "pipe" });
  } catch (e) {
    assert.fail(String(e.stderr || e.message));
  }
});
