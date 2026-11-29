// Guards for the English-source rekey (REKEY-PLAN.md): Thai in product source may
// only shrink, and new Thai may not appear outside the keep-Thai allowlist.
const test = require("node:test");
const assert = require("node:assert");
const { execFileSync } = require("child_process");
const path = require("path");

const SCRIPT = path.join(__dirname, "..", "..", "scripts", "i18n-inventory.mjs");

test("no product file gained Thai lines beyond the committed baseline", () => {
  try {
    execFileSync(process.execPath, [SCRIPT, "--check"], { encoding: "utf8", stdio: "pipe" });
  } catch (e) {
    assert.fail(String(e.stderr || e.message));
  }
});
