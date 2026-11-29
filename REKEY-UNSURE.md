# REKEY-UNSURE — translations that are not certain

Generated from `daemon/i18n-seed/_unsure.json` by `node scripts/i18n-unsure.mjs --write`. Do not edit by hand.
See REKEY-PLAN.md §7. `en` rows are English I wrote for a Thai source; other languages list newly authored entries only.

| Key (English) | Lang | Current value | Thai source | Why unsure | Alternative |
|---|---|---|---|---|---|
| `' to an agent in Settings` | en | ' to an agent in Settings | ' ให้ agent ในหน้าตั้งค่า | Code fragment concatenated with dynamic text; word order may differ in other languages |  |
| `” — now tick it for an agent in Settings` | en | ” — now tick it for an agent in Settings | ” แล้ว — ไปติ๊กให้ agent ในหน้าตั้งค่า | Code fragment starting with a closing quote; pairs with ‘🧠 Create skill “’ |  |
| `◆ Decide` | en | ◆ Decide | ◆ ตัดสินใจ | Workflow node type (branch point) | ◆ Decision |
| `⚙ Work` | en | ⚙ Work | ⚙ ทำงาน | Workflow node type: ‘task/step’ vs ‘work’ | ⚙ Task |
| `⚡ Starts when` | en | ⚡ Starts when | ⚡ เริ่มเมื่อ | Trigger label that precedes dynamic text |  |
| `✓ Added — now tick the tool 'mcp:` | en | ✓ Added — now tick the tool 'mcp: | ✓ เพิ่มแล้ว — ไปติ๊ก tool 'mcp: | Code fragment; continues with dynamic text and a closing quote |  |
| `⤢ Fit` | en | ⤢ Fit | ⤢ พอดี | Zoom-to-fit button | ⤢ Fit to view |
| `📤 Output` | en | 📤 Output | 📤 ส่งผล | Workflow node type: ‘send result’ vs ‘output’ | 📤 Send result |
| `🧠 Create skill “` | en | 🧠 Create skill “ | 🧠 สร้างสกิล “ | Code fragment with an opening quote; continues with dynamic text |  |
| `Addable` | en | Addable | เพิ่มได้ | Hub badge; เพิ่มได้ is state-vs-action ambiguous | Can be added |
| `Browser control` | en | Browser control | คุมเบราว์เซอร์ | Short tag; ‘control’ vs ‘automation’ | Browser automation |
| `Change key` | en | Change key | เปลี่ยน key / เปลี่ยน key ใหม่ | Two Thai keys merged; ‘key’ may mean API key or hotkey depending on the screen |  |
| `Find news A` | en | Find news A | หาข่าว A | Sample node label |  |
| `Find news B` | en | Find news B | หาข่าว B | Sample node label |  |
| `In progress` | en | In progress | กำลัง / กำลังทำ | Merged กำลัง (a bare fragment) with กำลังทำ; the fragment may be concatenated with dynamic text in code | Check call sites in PR 7–10 |
| `Installable` | en | Installable | ติดตั้งได้ | Hub badge; ติดตั้งได้ may be a state or a button hint | Can be installed |
| `is a way to give your AI team “new abilities” that Claude doesn't have built in — such as browsing the web on your behalf, reading Gmail, checking the calendar, or talking to databases. Each one is a small program that runs on your machine, and agents can call it` | en | is a way to give your AI team “new abilities” that Claude doesn't have built in — such as browsing the web on your behalf, reading Gmail, checking the calendar, or talking to databases. Each one is a small program that runs on your machine, and agents can call it | คือวิธีเสริม “ความสามารถใหม่” ให้ทีม AI ที่ Claude ไม่มีมาในตัว — เช่น เปิดเว็บทำงานแทน, อ่าน Gmail, ดูปฏิทิน, คุยกับฐานข้อมูล ฯลฯ แต่ละตัวคือโปรแกรมเล็กๆ ที่รันในเครื่องคุณ แล้ว agent เรียกใช้ได้ | The Thai sentence has no subject (คือ…) and follows a heading (MCP); the English starts with ‘is’ |  |
| `is an extension of the office that anyone can write — it adds tool panels, commands your agents can run, or new abilities. Each one is a GitHub repo you can install with a single click` | en | is an extension of the office that anyone can write — it adds tool panels, commands your agents can run, or new abilities. Each one is a GitHub repo you can install with a single click | คือส่วนขยายของออฟฟิศที่ใครก็เขียนได้ — เพิ่มแผงเครื่องมือ, คำสั่งให้ agents สั่งงาน, หรือความสามารถใหม่ๆ แต่ละตัวคือ GitHub repo ที่กดติดตั้งทีเดียวก็ใช้ได้เลย | The Thai sentence has no subject (คือ…) and follows a heading (Plugin); the English starts with ‘is’ |  |
| `Language` | en | Language | ภาษา / ภาษา / Language | Two Thai keys (ภาษา, ภาษา / Language) merged into one English key; the bilingual Thai variant is lost |  |
| `Merge, then write a summary` | en | Merge, then write a summary | รวมแล้วเขียนสรุป | Sample workflow step |  |
| `Mine` | en | Mine | ของฉัน | ของฉัน — filter label; context is not visible in the key |  |
| `Not connected` | en | Not connected | ยังไม่เชื่อมต่อ / ยังไม่ได้เชื่อมต่อ | Two Thai keys (ยังไม่เชื่อมต่อ / ยังไม่ได้เชื่อมต่อ) merged; Thai had two phrasings |  |
| `Official` | en | Official | ทางการ | ทางการ — badge; could also be ‘Verified’ |  |
| `Outfit color` | en | Outfit color | สีชุด | สีชุด — ‘ชุด’ may mean outfit or a colour set |  |
| `Random colors` | en | Random colors | สุ่มสี | สุ่มสี — plural vs singular depends on the button |  |
| `Reject` | en | Reject | ปฏิเสธ | Kept distinct from ‘Don't allow’ (the approval pair); wording depends on the button's context |  |
| `Stand-in meeting 🗣` | en | Stand-in meeting 🗣 | ประชุมแทนตัวจริง 🗣 | ประชุมแทนตัวจริง describes a stand-in (แยกร่าง) attending for the owner | Meeting as your stand-in 🗣 |
| `Store data locally` | en | Store data locally | เก็บข้อมูลในเครื่อง | Short tag; เก็บข้อมูลในเครื่อง could be ‘on this device’ |  |
| `When told to start` | en | When told to start | เมื่อสั่งให้เริ่ม | Trigger option; two Thai keys (with and without …) |  |
| `When told to start…` | en | When told to start… | เมื่อสั่งให้เริ่ม… | Trigger option; two Thai keys (with and without …) |  |
