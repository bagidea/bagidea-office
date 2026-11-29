# Translations — how the office's UI languages work

The UI is written in **English**. English is the source language and the **key** of every
translation: there is no Thai (or any other) source text in the code any more.

```
daemon/i18n-seed/
  ar.json de.json es.json fr.json hi.json id.json
  ja.json ko.json pt.json ru.json th.json vi.json zh.json     # 13 tables
  _unsure.json                                                 # translations nobody is certain of
```

Each table is `{ "English source string": "translation" }`, sorted by key. Thai is an ordinary
language: `th.json` is just another table. English has no table — it is the source — and a string a
table does not have simply shows in English (never blank).

## How a string reaches the screen

1. The code writes the English string — in markup, or through `tr("…")` / `t("…")` in the overlay,
   `WL.tr("…")` in a pop-out window, `ui("…")` in Godot, `L("…")` in the map editor.
2. For any language other than English the surface looks the exact (trimmed) string up in that
   language's table. The daemon serves the tables at `GET /i18n/all?lang=xx`; `daemon/i18n/xx.json`
   is the runtime copy (the seed filled in at startup, anything the translator added on top wins).
3. A miss is sent to the translator (`POST /i18n`, Gemini, needs the key in ⚙ CONNECT), cached to
   `daemon/i18n/xx.json`, and shows up on the next sweep. Only **English strings the code itself
   passes through `tr()`** are ever sent; page text that merely looks English (chat, names, file
   names) is never queued.

Dynamic content is never translated. A string with a value glued to it should be split so the
fixed part is its own key (`tr("Working for") + " " + name`), or use a placeholder that is filled in
after the lookup (`tr("Generating… {n}s so far").replace("{n}", n)`).

## Adding a string

1. Write it in English where it is used. Wrap it in the surface's helper if it is built in code.
2. Add it to `daemon/i18n-seed/th.json` (alphabetical position — `npm run i18n:verify` checks the order).
3. Add it to the other tables if you can; if you cannot, leave it: the translator fills the gap at
   runtime, and a later pass can ship it in the tables. (Right now every table has every key
   `th.json` has — keep it that way, or list the language you skipped in your PR.)
4. `npm run i18n:verify` (table structure), `npm run i18n:check` (no Thai source crept back in) and
   `node --test daemon/tests/i18n-*.test.js daemon/tests/*-i18n.test.js`.

Keep placeholders (`${…}`, `{n}`, `%d`, tags, `&lt;`) exactly as they are in the English key.

## Where Thai is still written, on purpose

`npm run i18n:inventory` counts Thai lines outside the allowed places (`scripts/i18n-allowlist.json`).
What stays Thai: the Thai table, the migration matchers for old Thai OFFICE.md files, file-name
character classes, the Thai ambient-chat fixtures (`BANTER_TH`, `MOOD_LINES.th`) and voice sample,
the Thai yes/no words and question phrases the daemon recognises in what a user types, and
native-language names in pickers.

## Uncertain translations

`daemon/i18n-seed/_unsure.json` lists entries that were authored without being certain (register,
honorifics, ambiguous UI context). `REKEY-UNSURE.md` is generated from it
(`node scripts/i18n-unsure.mjs --write`); a test fails if a listed key no longer exists. Native
speakers: please correct a table entry and delete it from the sidecar.
