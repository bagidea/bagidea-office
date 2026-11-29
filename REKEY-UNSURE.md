# REKEY-UNSURE — translations that are not certain

Generated from `daemon/i18n-seed/_unsure.json` by `node scripts/i18n-unsure.mjs --write`. Do not edit by hand.
See REKEY-PLAN.md §7. `en` rows are English I wrote when the source was Thai; other languages list newly authored entries only.

| Key (English) | Lang | Current value | Why unsure | Alternative |
|---|---|---|---|---|
| `' to an agent in Settings` | en | ' to an agent in Settings | Code fragment concatenated with dynamic text; word order may differ in other languages |  |
| `” — assign it to an agent in Settings` | en | ” — assign it to an agent in Settings | Code fragment starting with a closing quote; pairs with ‘🧠 Created skill “’ |  |
| `✓ Added — now tick the tool 'mcp:` | en | ✓ Added — now tick the tool 'mcp: | Code fragment; continues with dynamic text and a closing quote |  |
| `⤢ Fit` | en | ⤢ Fit | Zoom-to-fit button | ⤢ Fit to view |
| `📤 Output` | en | 📤 Output | Workflow node type: ‘send result’ vs ‘output’ | 📤 Send result |
| `🧠 Created skill “` | en | 🧠 Created skill “ | Code fragment with an opening quote; continues with dynamic text |  |
| `Addable` | en | Addable | Hub badge; เพิ่มได้ is state-vs-action ambiguous | Can be added |
| `Browser control` | en | Browser control | Short tag; ‘control’ vs ‘automation’ | Browser automation |
| `Change key` | en | Change key | Two Thai keys merged; ‘key’ may mean API key or hotkey depending on the screen |  |
| `Find news A` | en | Find news A | Sample node label |  |
| `Find news B` | en | Find news B | Sample node label |  |
| `In progress` | en | In progress | Merged กำลัง (a bare fragment) with กำลังทำ; the fragment may be concatenated with dynamic text in code | Check call sites in PR 7–10 |
| `Installable` | en | Installable | Hub badge; ติดตั้งได้ may be a state or a button hint | Can be installed |
| `is a way to give your AI team “new abilities” that Claude doesn't have built in — such as browsing the web on your behalf, reading Gmail, checking the calendar, or talking to databases. Each one is a small program that runs on your machine, and agents can call it` | en | is a way to give your AI team “new abilities” that Claude doesn't have built in — such as browsing the web on your behalf, reading Gmail, checking the calendar, or talking to databases. Each one is a small program that runs on your machine, and agents can call it | The Thai sentence has no subject (คือ…) and follows a heading (MCP); the English starts with ‘is’ |  |
| `is an extension of the office that anyone can write — it adds tool panels, commands your agents can run, or new abilities. Each one is a GitHub repo you can install with a single click` | en | is an extension of the office that anyone can write — it adds tool panels, commands your agents can run, or new abilities. Each one is a GitHub repo you can install with a single click | The Thai sentence has no subject (คือ…) and follows a heading (Plugin); the English starts with ‘is’ |  |
| `Language` | en | Language | Two Thai keys (ภาษา, ภาษา / Language) merged into one English key; the bilingual Thai variant is lost |  |
| `Mine` | en | Mine | ของฉัน — filter label; context is not visible in the key |  |
| `Not connected` | en | Not connected | Two Thai keys (ยังไม่เชื่อมต่อ / ยังไม่ได้เชื่อมต่อ) merged; Thai had two phrasings |  |
| `Official` | en | Official | ทางการ — badge; could also be ‘Verified’ |  |
| `Outfit color` | en | Outfit color | สีชุด — ‘ชุด’ may mean outfit or a colour set |  |
| `Random colors` | en | Random colors | สุ่มสี — plural vs singular depends on the button |  |
| `Reject` | en | Reject | Kept distinct from ‘Don't allow’ (the approval pair); wording depends on the button's context |  |
| `Stand-in meeting 🗣` | en | Stand-in meeting 🗣 | ประชุมแทนตัวจริง describes a stand-in (แยกร่าง) attending for the owner | Meeting as your stand-in 🗣 |
| `Store data locally` | en | Store data locally | Short tag; เก็บข้อมูลในเครื่อง could be ‘on this device’ |  |

## Newly authored translations (PR 22–24)

The 469 English strings that the tables lacked (everything added to the UI while it was being rekeyed, plus a few older gaps) were translated into every language by me, not by a native speaker. None of them is listed one by one; the whole set is unverified, and the levels below say how much to trust each language.

| Lang | Level | Why |
|---|---|---|
| ar | unsure | Authored by me, not a native speaker: RTL, gender and register are unchecked; glued fragments are likely to read badly. |
| de | unsure | Authored by me; du-form and compound words unchecked by a native speaker. |
| es | unsure | Authored by me; tuteo (informal tú) used throughout, regional wording unchecked. |
| fr | unsure | Authored by me; vouvoiement used throughout, wording unchecked by a native speaker. |
| hi | unsure | Authored by me, not a native speaker: register (आप), Devanagari technical terms vs English loanwords, and glued fragments are unchecked. |
| id | unsure | Authored by me; formal Anda register used, loanword choices unchecked by a native speaker. |
| ja | unsure | Authored by me; polite です/ます register and katakana loanword choices unchecked by a native speaker. |
| ko | unsure | Authored by me; 합쇼체/해요체 mix and honorific level unchecked by a native speaker. |
| pt | unsure | Authored by me; Brazilian Portuguese (você) assumed, European variants unchecked by a native speaker. |
| ru | unsure | Authored by me; formal вы register, case endings after glued fragments and technical loanwords unchecked by a native speaker. |
| vi | unsure | Authored by me; pronoun choice (bạn) and tone marks unchecked by a native speaker; glued fragments likely awkward. |
| zh | unsure | Authored by me for Simplified Chinese; term choices (代理 for agent, 大脑 for brain) should match the existing zh table, unchecked by a native speaker. |

Fragments (a string that is only the start or the end of a sentence, such as `tasks (✓`, `d ago`, `and do it`) are the most likely to read badly: the surface glues them to other text, and word order differs by language.
