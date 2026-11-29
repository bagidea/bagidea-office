# REKEY-PLAN — English as the source language and the translation key

Status: **plan only, no code written.** Target branch for every PR: `dev`.
Everything below was measured on `dev` @ `d1e1aaf`.

## 1. Goal

Today the app UI is *authored in Thai*, and the Thai string is also the lookup
key in every translation table (`"ยกเลิก" → "Cancel"`). We want:

1. **English is the string written in the source** (HTML, JS, GDScript, PowerShell).
2. **English is the key** in every translation table, in every language.
3. **Thai becomes an ordinary target language** (a new `th.json`), no longer special.
4. The Thai detector stays, and gains an English counterpart.
5. Every translation I am not absolutely sure about is listed and marked (§7).
6. It lands as many small PRs, none of them a flag day (§6).

## 2. What exists today (measured)

There are **four separate i18n mechanisms**. Only one of them is Thai-keyed
(the in-app UI); the rest are already English-keyed and must not be touched
except to reuse their guards.

| Surface | Mechanism | Key today | Action |
|---|---|---|---|
| **In-app UI** — `daemon/overlay.html` (755 Thai lines), `workflow.html` (115), `studio.html` (17), `toolshub.html` (15), `pluginshub.html` (14), `watch.html` (5), `win.html` (3) | DOM walker + `tr()` + `daemon/i18n-seed/<lang>.json` served by `GET /i18n/all`, gap-filled by `POST /i18n` (Gemini) | **Thai** | **Rekey** |
| **Daemon text** — `daemon/server.js` (195 Thai lines), `constants.js` (15, tool-status plates) | Plain string literals; some reach the UI, some are LLM prompts | Thai | **Rekey / triage** |
| **Godot** — `agent_manager.gd` (44 lines, `ui("…")`, 37 call sites), `map_editor.gd` (41, `L(en, th)`) | `agent_manager`: `/i18n/all` map. `map_editor`: inline `L(en, th)` + `_ZH`/`_JA` dicts | `agent_manager`: **Thai**. `map_editor`: already English | Rekey `agent_manager`; fold the `th` arg of `L()` into a table |
| **Rust shell** — `shell/src/main.rs` | **None.** | — | One Thai *comment* (line 131). No translatable UI. Nothing to rekey |
| **Website** — `web/assets/i18n.js` + `web/assets/i18n/*.json`, `tools-i18n`, `plugins-i18n`, `web/tools.json` | `data-i18n` | **English** | Untouched. Its tests are the model for ours |
| Scripts — `liveview.ps1` (3), `installer/build-release.ps1` (9) | Plain literals | Thai | Translate in place (no table) |

### The data

* Seed tables: `daemon/i18n-seed/{ar,de,en,es,fr,hi,id,ja,ko,pt,ru,vi,zh}.json`
  (13 files, ≈1.2 MB). `en.json` is Thai → English (625 keys); the others are
  Thai → language X.
* **Union of all keys: 751. Only 625 have an English value.** 126 keys exist in
  other languages but not in `en.json`, so *English for them has never been written down*.
* Each non-English table has ~700 keys: **38–52 keys short of `en.json`**
  (the "incomplete translations") **and ~120 keys that `en.json` lacks**.
* The ~120 "extra" keys are mostly strings the hubs showed at runtime
  (`"คุมเบราว์เซอร์"`, `"ถอนการติดตั้งแล้ว"`, …) that Gemini harvested into the
  seed. Some are **source-code fragments** harvested by mistake
  (`") เพื่อพูดสั่งงานออฟฟิศ · Hold the voice hotkey (default"`,
  `"+\r\n (s.ok === false ? \"✗ ล้มเหลว · \" …"`) — 33 keys in `en.json` are
  longer than 120 chars or contain `{ } ;`. These are garbage, not strings: **they get
  reviewed and dropped, not rekeyed.**
* `overlay.html` also carries an inline curated `DICT` (104 entries, `{en, zh, ja}`
  keyed by Thai) and 174 `tr(` / 18 `${t(` call sites.
* **Key collisions:** 4 English values are shared by two Thai keys
  (`Reject`, `Language`, `Not connected`, `Change key`). With an English key they
  would merge; each needs a human decision (merge, or disambiguate).
* Nothing in `server.js` *parses* Thai except two deliberate migrations
  (`OFFICE_MD_OLD_TH` and the regex at ~line 1030 that recognizes an old Thai
  file). **Those must stay Thai** and are protected by an allowlist (§4).
* Runtime state keyed by Thai also exists on user machines: `daemon/i18n/<lang>.json`
  (runtime cache, merged over the seed with runtime winning) and
  `localStorage["i18n_<lang>"]` in the overlay.

### The Thai detector (what exists, so we keep it)

* `daemon/overlay.html:1335` — `const THAI = /[฀-๿]/`: decides which unmatched
  strings are queued for Gemini (`_pending`). It is *also* what stops us sending
  the user's own content to a third party (Risk R1).
* The same regex is copy-pasted into test files (`field-issues-46-50`,
  `library-teams`) as the guard "no Thai in library agents / English-only sources".
* `daemon/retrieval.js:37 isThaiCjk` is **not** i18n — it is the search tokenizer.
  Leave it alone.

## 3. Target design

**Key = the English source string, verbatim**, same exact-match semantics as today
(trimmed full-string match only; dynamic content is never touched; missing key →
falls back to the source string, which is now English — never blank).

```
daemon/i18n-seed/
  de.json es.json fr.json … zh.json   # "Cancel": "Abbrechen"
  th.json                              # NEW: "Cancel": "ยกเลิก"
  _unsure.json                         # NEW: sidecar of low-confidence entries (§7)
  (en.json is deleted at the end — English needs no table)
```

* `en` becomes the bypass language (replaces today's `th` bypass in `tr()`,
  `WinLang.build`, `/i18n/all`, `POST /i18n`, Godot `_fetch_i18n`).
* The Gemini gap-fill prompt changes from "from Thai" to "from English".
* `localStorage` cache key bumped (`i18n_` → `i18n2_`) so stale Thai-keyed entries
  are ignored. Stale Thai keys in `daemon/i18n/` are harmless dead weight; the seed
  step prunes them once the last surface has moved.

### Detectors — `daemon/i18n-detect.js` (new, shared by daemon, tests, scripts)

```js
hasThai(s)         // existing /[฀-๿]/
hasEnglish(s)      // NEW  /[A-Za-z]/ — at least one Latin letter
isTranslatable(s)  // NEW  hasEnglish && !hasThai, and not URL/path/number/emoji-only
sourceKind(s)      // "th" | "en" | "none" — used during the transition
```

* The overlay is a single HTML file, so it keeps a one-line copy of the regexes;
  a test asserts the copy equals the module.
* **During the transition `needsTranslation = hasThai || (hasEnglish && keyed)`.**
  Only in the last PR does it become English-only.
* New `i18n-guard.test.js`:
  1. every seed key `hasEnglish && !hasThai`;
  2. no source file outside the **keep-Thai allowlist** contains Thai (replaces the
     copy-pasted `THAI` checks);
  3. every key used in code exists in every table (`npm run i18n:check`) — this
     matters *more* with English keys: a copy-edit to an English string silently
     orphans 13 translations. Thai keys never got copy-edited;
  4. placeholders (`${…}`, `{a}`, `<b>`, emoji) identical between key and value.

## 4. Keep-Thai allowlist (deliberately still Thai)

* `th.json`, and Thai in `web/assets/i18n.js` (the `th` table, language-name labels like `ไทย`).
* `OFFICE_MD_OLD_TH` and the legacy-file regex in `server.js` (migration matchers).
* `daemon/retrieval.js` tokenizer and `daemon/tests/retrieval.test.js` fixtures.
* Test fixtures that exercise Thai input on purpose.
* Thai-language docs/promo (`docs/DESIGN-extensibility.md` 111 lines, `REQUIREMENT.md`
  56, `promote_plan.txt`, `promo/*`) — **out of scope**; documents, not product
  strings (Q4).

## 5. Risks

| # | Risk | Mitigation |
|---|---|---|
| **R1** | **Privacy/cost regression.** Today only *Thai* text is queued to Gemini, which incidentally keeps the user's English chat, agent names and file names out of the API. An English detector cannot make that distinction — a naive port would ship user content to Google and pollute caches. | Design decision (Q1): **runtime gap-fill only for strings from `tr()` / `data-i18n` / `WinLang.ensure()`**, never for sniffed DOM text. The DOM walker still translates exact seed hits (read-only) but stops *sending* unknown text. A dev-time `i18n:check` replaces sniffing. |
| R2 | Mid-migration Thai users see English-sourced strings untranslated (the `th` bypass has nothing to match). | PR 4–5 make `th` a table language **before** any surface changes source language. |
| R3 | English copy-edit orphans all translations. | `i18n:check` in CI. |
| R4 | The 4 key collisions; Thai strings with two distinct meanings. | Resolved by hand in PR 2; recorded in `_unsure.json`. |
| R5 | Garbage keys from harvested code fragments. | Reviewed and dropped in PR 2; listed in that PR's description. |
| R6 | Translating LLM-facing Thai prompts changes agent behaviour (v1.0.5 already did this once for the main prompts). | Isolated in its own PR (13); the office-language note stays authoritative. |
| R7 | Large generated JSON diffs are unreviewable by eye. | Sorted, one key per line, plus an `i18n:verify-rekey` script that proves a bijection; CI runs it. Max 3 languages per PR. |

## 6. PR sequence

Principle: **the runtime accepts both key styles before any surface changes**
(PR 1–5, no shims, no throwaway code), then **`workflow.html` is the first surface**
(PR 6) and the pilot that proves the new path on a small file before the 755-line
overlay. Each surface then cuts over independently with no JSON churn; the physical
rekey of the JSON files happens last and mechanically.

| PR | Scope | ≈ diff (lines) | Hours |
|---|---|---|---|
| **0** | This plan (`REKEY-PLAN.md`) | docs | — |
| **1** | **Detectors + guards + inventory.** `daemon/i18n-detect.js`, replace the copy-pasted `THAI` regexes in tests, add `scripts/i18n-inventory.mjs` (baseline counts, `--check`) and the allowlist. No behaviour change. | ~250 | 3 |
| **2** | **Bridge A — existing English.** `daemon/i18n-seed/_bridge/th-en.json` from `en.json` (625 → ~590 after dropping garbage); resolve the 4 collisions; `i18n:verify-bridge`. Data only. | ~650 (data) | 4 |
| **3** | **Bridge B — write the missing English** for the **126 keys that have no English value**. First `_unsure.json` + generated `REKEY-UNSURE.md`. (If review capacity is tight, ship only the keys `workflow.html` needs here and the rest with the overlay slices that use them.) | ~300 | 4 |
| **4** | **Runtime is key-agnostic.** `seedI18n` loads each seed and, via the bridge, also serves English-keyed aliases; `/i18n/all` + `POST /i18n` treat `en` as bypass and `th` as a normal language; Gemini prompt "from English"; `WinLang` and Godot `_fetch_i18n` bypass flips to `en`; localStorage key bump. Tests. | ~300 | 6 |
| **5** | **`th.json` generated** from the bridge (English → the *original* Thai, so no machine translation). Thai users keep a fully Thai UI. | ~650 (data) | 2 |
| **6** | **`workflow.html` — the first surface and the pilot for the new runtime.** The 115 Thai lines become English source (visible text, `data-i18n` / `data-ph` attributes, the Thai/English `if (LANG==="th")` flash branches). Its inline `TR` map (Thai → English) is dropped in favour of the runtime's maps; `LANG` handling becomes `en` = bypass, everything else, including `th`, through `WinLang`. Gap-fill sends English keys. No shim. Run it in `en`, `th` and `ja` before starting the overlay. | ~130 | 3 |
| **7–10** | **`overlay.html` cutover, 4 slices** (~190 lines each, by region: static markup+CSS → inline `DICT` (rekeyed to `{zh, ja}`) + `tr()` calls → settings/modals → Ops/templates/JS strings). Each slice adds any string missing from the bridge. Slice 10 flips the overlay detector and default `LANG` to English. | 4 × ~200 | 4 × 4 |
| **11** | `studio`, `toolshub`, `pluginshub`, `watch`, `win` `.html` and `winlang.js` default `th` → `en`. | ~70 | 2 |
| **12** | `server.js` slice A — strings that reach the owner's UI (errors, `fail(...)`, toasts, status). | ~100 | 3 |
| **13** | `server.js` slice B — channel commands (`/status` …), notices, ambient-chat fixtures, voice samples, LLM-facing prompts (R6). | ~90 | 3 |
| **14** | `constants.js` tool-status plates **+** `agent_manager.gd` `ui("…")` (37 sites) — together, because the daemon emits the plate and Godot looks it up. | ~90 | 3 |
| **15** | `map_editor.gd`: drop the `th` argument of `L(en, th)` (41 lines), move Thai to a `_TH` table beside `_ZH`/`_JA`. | ~90 | 2 |
| **16** | Scripts and comments: `liveview.ps1`, `build-release.ps1`, the Rust Thai comment, `world_builder.gd` comment. | ~25 | 1 |
| **17–20** | **Physical rekey of the seed JSON**, ≤3 languages per PR (generated, sorted, verified by `i18n:verify-rekey`); drops Thai keys. | 4 × ~2 k generated | 4 × 1 |
| **21** | **Remove the scaffolding.** Delete bridge + `en.json`, drop the dual detector (English-only), invert tests, README/CONTEXT/CHANGELOG, contributor note "how to add a string". | ~200 | 3 |
| **22–24** *(optional)* | **Fill the gaps** — the 38–52 untranslated keys per language plus the new English strings, ~4 languages per PR; anything not certain goes to `_unsure.json`. | 3 × ~1.3 k | 3 × 3 |

Per-PR checklist: `npm test`; `npm run i18n:check`; smoke-test the overlay in `en`,
`th` and `ja`; Godot status plates in `en` and `th`. Each PR is independently
revertable; PRs 1–5 are prerequisites (≈ 19 h, ~2 k lines of which most is data, nothing user-visible); PR 6 is the pilot; PRs 7–16 can then be reordered or run in parallel.

## 7. Translations I am not absolutely sure about — how they are listed and marked

I can write Thai → English with good confidence. I cannot be "absolutely sure" of
any translation I author into the other 12 languages, and the ~8,500 *existing*
translations were produced by earlier tooling (Gemini or similar) and are not
verified by me.

**Mechanism.** The runtime tables stay clean (no markers inside values).
Confidence lives in a sidecar, `daemon/i18n-seed/_unsure.json`:

```json
{ "Pick a reason": { "ja": { "level": "unsure", "why": "register (polite vs plain)" } } }
```

`REKEY-UNSURE.md` is generated from it (key, language, current value, why,
suggested alternative). A test checks that every sidecar key still exists, so
entries cannot rot.

| Level | Rule |
|---|---|
| **Unsure — English** | Thai particles/tone (`ครับ/นะ/จ้า`, jokes in ambient-chat lines), idioms, `แยกร่าง` (stand-in/clone), mixed Thai-English fragments, strings whose meaning depends on UI context, the 4 collision keys. |
| **Unsure — any new translation I author** | All of `hi`, `ar`, `vi`, `ko`, `ru`, `id` unless the same phrase is already attested elsewhere in that same table; RTL/gender/register in `ar`; honorific level in `ja`/`ko`. |
| **Sure** | Single common UI words already in the table (Cancel, Delete, Save…), emoji/number-only differences, direct tech terms. |
| **Inherited, unverified** | Existing translations carried over by the rekey. Not listed one by one (≈8,500); flagged individually only if an automated check trips: placeholder mismatch, value identical to key, residual Thai, length ratio >3×, or my back-translation (for the languages I read well: de/es/fr/pt/id/zh/ja) disagrees with the English. |

Rekeying itself is **lossless** — every `(thai → value)` becomes `(english → value)`
with the value untouched — so the unsure list holds only *newly authored* or
*newly ambiguous* entries, which is where the risk is. A caveat I cannot remove:
existing translations were made from the Thai, so where my English reads
differently from the Thai nuance, the translation may be subtly off — those
divergences are what the back-translation check is for.

## 8. Effort estimate

Focused engineering time, including the verification scripts and addressing review;
excludes waiting for reviewers.

| Block | Hours |
|---|---|
| Tooling, detector, guards (PR 1) | 3 |
| Bridge + new English + `th.json` (PR 2, 3, 5) | 10 |
| Runtime key-agnostic (PR 4) | 6 |
| Surfaces: `workflow.html` 3 (PR 6), overlay 16, small windows 2, server 6, Godot 5, scripts 1 | 33 |
| Physical JSON rekey (4 PRs) + cleanup (PR 17–21) | 7 |
| **Core total (PR 1–21)** | **≈ 59 h** (≈ 7–8 working days, 21 PRs) |
| Optional gap-fill + marks (PR 22–24), ≈ 3,800 translations | + 9 h |

Calendar: ~3 weeks at normal review latency, since much of it parallelizes after
PR 6 (the pilot). Largest uncertainty: **how many Thai strings in code are in no seed at all**.
The PR 1 inventory gives the real number; I estimate 100–250, which moves the
overlay slices by ±30 %.

## 9. Open questions (with my default)

* **Q1 — Runtime sniffing (R1).** Stop sending unknown DOM text to Gemini?
  *Default: yes — gap-fill only for `tr()` / `data-i18n` / `WinLang.ensure()` sources.*
* **Q2 — Thai as `th.json`** like any other language? *Default: yes.*
* **Q3 — Fill the missing translations** (PR 22–24) in this effort, or leave them
  to the runtime fallback? *Default: do it last, flagged.*
* **Q4 — Thai-only docs** (`docs/DESIGN-extensibility.md`, `REQUIREMENT.md`,
  `promote_plan.txt`, `promo/`): translate? *Default: out of scope.*
* **Q5 — LLM-facing Thai prompts and ambient-chat lines in `server.js`:** English
  source everywhere, or keep Thai for Thai offices? *Default: English source; the
  office-language note already decides the reply language.*
