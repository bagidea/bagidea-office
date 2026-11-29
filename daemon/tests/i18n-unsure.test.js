// REKEY-PLAN.md §7: the unsure sidecar must not rot, and REKEY-UNSURE.md must match it.
const test = require("node:test");
const assert = require("node:assert");
const { execFileSync } = require("child_process");
const path = require("path");

test("unsure sidecar keys exist and REKEY-UNSURE.md is up to date", () => {
  const script = path.join(__dirname, "..", "..", "scripts", "i18n-unsure.mjs");
  try {
    execFileSync(process.execPath, [script], { encoding: "utf8", stdio: "pipe" });
  } catch (e) {
    assert.fail(String(e.stderr || e.message));
  }
});
