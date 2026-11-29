// Script detectors shared by the daemon, the tests and the scripts.
// The overlay is one HTML file and keeps a one-line copy of the Thai regex;
// i18n-detect.test.js asserts the copy matches this module.
"use strict";

const THAI_RE = /[฀-๿]/;
const ENGLISH_RE = /[A-Za-z]/;

const hasThai = (s) => typeof s === "string" && THAI_RE.test(s);
const hasEnglish = (s) => typeof s === "string" && ENGLISH_RE.test(s);

// A URL, a file path (either slash) or an e-mail address: never prose.
const NON_PROSE_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/\S+|[\w.:-]*[\\/][\w.:\\/-]*|[\w.+-]+@[\w.-]+)$/i;

// English prose worth translating: has a Latin letter, no Thai, not a URL/path.
function isTranslatable(s) {
  if (typeof s !== "string") return false;
  const t = s.trim();
  return hasEnglish(t) && !hasThai(t) && !NON_PROSE_RE.test(t);
}

// "th" | "en" | "none" — used while sources are mid-migration.
function sourceKind(s) {
  if (hasThai(s)) return "th";
  if (hasEnglish(s)) return "en";
  return "none";
}

module.exports = { THAI_RE, ENGLISH_RE, hasThai, hasEnglish, isTranslatable, sourceKind };
