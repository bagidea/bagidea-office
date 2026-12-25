// BagIdea Office — daemon v3 (Layer 0).
// Zero-dependency event hub + Claude Code adapter + permission broker:
//   HTTP :8787  GET  /              → Layer-2 overlay (chat panel web app)
//   WS   :8787  GET  /ws (upgrade)  → event stream for renderers + overlays
//                                      (new clients get a journal replay first)
//               POST /chat          → spawn a real Claude Code session
//               POST /event         → adapters push events (hooks, tests)
//               POST /perm/request  → PreToolUse hook long-polls for a decision
//               POST /perm/respond  → overlay/user answers {id, decision}
//               GET  /health
//
// Every event is journaled to journal.jsonl — restarted clients replay the
// tail to rebuild their state.

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");

const {
  REPLAY_COUNT,
  MAX_STAFF,
  BUILTIN_TOOLS,
  BUILTIN_TOOLS_EN,
  SKILL_LIBRARY,
  DEFAULT_MAIN_AGENT,
  DEFAULT_CEO_AGENT
} = require("./constants");
const maintenance = require("./maintenance");
const retrieval = require("./retrieval");
const skillsSync = require("./skills");
const providers = require("./providers");
const execBackend = require("./exec-backend");
const textonly = require("./textonly");
const maxout = require("./maxout");             // opt-in per-run output cap (POST /chat maxOutputTokens)
const localclient = require("./localclient");
const worktree = require("./worktree");
const semantic = require("./semantic");
const media = require("./media");
const proxy = require("./proxy");
const { RunWatchdog, runIdleMsFor, runTotalMsFor } = require("./watchdog");
const { stripStatus, verdict: autoVerdict, readStatus } = require("./autopilot");
const projtrust = require("./projecttrust");
const joborder = require("./joborder");
const { wireWorkspaceSettings } = require("./wire-hooks-runtime");
const { killTree } = require("./kill-tree");   // cross-platform child reap (issue #15 review)
const devmode = require("./devmode");           // 🛠 Dev Mode: redacted tool detail for task.progress
const createToolDetails = require("./tooldetail");  // 🛠 Dev Mode: per-thread tool details for history rows
const localslots = require("./localslots");     // 🧠 cap on concurrent LM Studio spawns (KV-cache decode errors)

// Issue #15 (Bug 1) — main runs need both a hard wall-clock cap and an idle
// detector, or a stuck CLI retry loop pins a task in "started" until the CLI
// gives up on its own (observed: 14 min). Sub-agents already have a 6-min
// watchdog; these apply to the main runClaude() path.
const RUN_TOTAL_MS = Number(process.env.OFFICE_RUN_TOTAL_MS) || 30 * 60000;  // 30 min hard cap
const LOCAL_RUN_TOTAL_MS = Number(process.env.OFFICE_LOCAL_RUN_TOTAL_MS) || 60 * 60000;  // 60 min cap for local-proxy brains (SHINO D1)
const RUN_IDLE_MS = Number(process.env.OFFICE_RUN_IDLE_MS) || 5 * 60000;     // 5 min no-progress


// OEP_WORKSPACE / OEP_STATE_DIR let a test boot this daemon against a throwaway
// workspace + state dir (card wmuhc2fwa3j). Unset = the real install, unchanged.
// STATE_DIR holds every file the daemon writes; bundled assets stay on __dirname.
const WORKSPACE = process.env.OEP_WORKSPACE || path.join(__dirname, "..", "workspace");
const STATE_DIR = process.env.OEP_STATE_DIR || __dirname;
if (process.env.OEP_WORKSPACE || process.env.OEP_STATE_DIR)
  console.log(`[oep] isolated state: workspace=${WORKSPACE} state=${STATE_DIR}`);
// Server-local paths (the refactor moved REPLAY_COUNT to constants.js but these
// two are used right here — broadcast() journals to JOURNAL, GET / serves OVERLAY).
const OVERLAY = path.join(__dirname, "overlay.html");
const JOURNAL = path.join(STATE_DIR, "journal.jsonl");

const wsClients = new Set();
const pendingPerms = new Map(); // id -> {res, timer, agent, tool}
let taskCounter = 0;

// ---------------------------------------------------------------- registry
// Persistent staff roster + roles (skills/tools libraries ride along).
// main = Claude, the undeletable Director; ceo = the human owner's avatar.

const REGISTRY = path.join(STATE_DIR, "registry.json");
let reg;

// An MCP server is either a local program to launch (command + args) or a hosted
// HTTP endpoint. Both arrive through the same one-line box, because a URL tells
// them apart on its own — nothing extra for the owner to pick. Shared by every
// place that writes an --mcp-config, so the two never drift.
function mcpEntry(spec) {
  const s = String((spec && spec.command) || "").trim();
  if (/^https?:[/][/]/i.test(s)) return { type: "http", url: s.split(/\s+/)[0] };
  const parts = s.split(/\s+/);
  return { command: parts[0], args: parts.slice(1) };
}

// Starter skill library — the capability pack every office ships with, in the
// spirit of the curated skills other agent stacks bundle. Each entry is plain
// instruction content injected into an assigned agent's persona. They're
// seeded into reg.skills as `builtin` (refreshed on update, never clobbering a
// user's own skills) and assignable from the editor. Auto-learned skills
// (maybeLearnSkill) grow the library further while the office runs.
function loadReg() {
  try { reg = JSON.parse(fs.readFileSync(REGISTRY, "utf8")); } catch { reg = {}; }
  reg.agents = reg.agents || {};
  reg.apiKeys = reg.apiKeys || {};      // ENV_NAME → value (injected into runs)
  reg.channels = reg.channels || {};    // telegram/discord/line connector config
  // MAIN keys power program features (voice, TTS, image…). Canonical names —
  // migrate the short forms users typed before this distinction existed.
  if (reg.apiKeys.OPENAI && !reg.apiKeys.OPENAI_API_KEY) {
    reg.apiKeys.OPENAI_API_KEY = reg.apiKeys.OPENAI;
    delete reg.apiKeys.OPENAI;
  }
  if (reg.apiKeys.GEMINI && !reg.apiKeys.GEMINI_API_KEY) {
    reg.apiKeys.GEMINI_API_KEY = reg.apiKeys.GEMINI;
    delete reg.apiKeys.GEMINI;
  }
  // Per-agent model/provider routing (the swappable brain). Per-provider creds +
  // optional baseUrl/model overrides live here; agents opt in via a.provider.
  reg.providerConfig = reg.providerConfig || {};   // { glm:{token}, litellm:{baseUrl,token}, ... }
  reg.roles = reg.roles || ["Director", "Founder", "Researcher", "Engineer",
    "Designer", "Analyst", "Operator", "Specialist"];
  reg.skills = reg.skills || {};
  // Seed / refresh the builtin starter library. We own entries flagged
  // `builtin` (so updates propagate new wording), but never touch a user's
  // own skills or auto-learned ones.
  for (const [id, sk] of Object.entries(SKILL_LIBRARY)) {
    const cur = reg.skills[id];
    if (!cur || cur.builtin) reg.skills[id] = { ...sk, builtin: true };
  }
  reg.tools = Object.keys(BUILTIN_TOOLS);
  reg.mcpServers = reg.mcpServers || {};
  // Named places a run can happen. Empty = everything runs on this machine,
  // which is how the office worked before backends existed.
  reg.execBackends = reg.execBackends || {};
  reg.ghostWorktrees = reg.ghostWorktrees === true;   // opt-in, see runSub
  // Meaning-based recall on top of the word index. Off unless the owner points
  // it at an embeddings endpoint — a local Ollama costs nothing and never
  // leaves the machine, which is the shape this office prefers.
  reg.semantic = reg.semantic || { enabled: false, baseUrl: "", model: "", key: "" };
  // One-time seed: a ready-to-use WEB capability (Playwright MCP, the Claude Code
  // browser standard). Tick "🔌 web" on an agent's tools and it can navigate,
  // click, type, submit forms and screenshot real pages. Runs --isolated (a fresh
  // profile, NOT logged in — fresh state each run) and --headed so you can watch
  // it work. Seeded once (reg.seededWebMcp) so removing it in the UI sticks.
  if (!reg.seededWebMcp) {
    if (!reg.mcpServers.web)               // 👀 visible — watch it work
      reg.mcpServers.web = { command: "npx -y @playwright/mcp@latest --headed --isolated" };
    reg.seededWebMcp = true;
  }
  if (!reg.seededWebBg) {
    if (!reg.mcpServers["web-bg"])         // 🤫 headless — runs in the background
      reg.mcpServers["web-bg"] = { command: "npx -y @playwright/mcp@latest --headless --isolated" };
    reg.seededWebBg = true;
  }
  reg.places = reg.places || {};  // shorthand locations: "ห้องสมุด" → folder
  // Default main agent: SHINO — the owner's (CEO's) second-in-command who runs
  // the floor. A manager, not an individual contributor: few hands-on tools,
  // delegation as his craft. Playful but serious about the work.
  if (!reg.agents.main) reg.agents.main = DEFAULT_MAIN_AGENT;
  if (!reg.agents.ceo) reg.agents.ceo = DEFAULT_CEO_AGENT;
  // One-time: hand the EXISTING Director the web skill too (it's now a default,
  // and web browsing is a flagship capability). Fresh installs already have it via
  // DEFAULT_MAIN_AGENT. Gated so removing it in the UI sticks.
  if (!reg.seededDirectorWeb) {
    const m = reg.agents.main;
    if (m && Array.isArray(m.skills) && !m.skills.includes("web-automation"))
      m.skills.push("web-automation");
    reg.seededDirectorWeb = true;
  }
  // Default office rhythms for a fresh install (owner can change in settings).
  if (reg.heartbeatMin === undefined) reg.heartbeatMin = 60; // Director check-in
  if (reg.socialMin === undefined) reg.socialMin = 120;      // agents socialize (economical default)
  if (reg.proposalMin === undefined) reg.proposalMin = 120;  // min gap between CEO pitches
  if (reg.channelNotify === undefined) reg.channelNotify = true; // work milestones → Telegram/Discord/…
  if (reg.autoApprove === undefined) reg.autoApprove = false; // auto-allow every tool prompt (unattended runs)
  if (reg.autoPilot === undefined) reg.autoPilot = false;     // 🤖 keep working without asking the owner
  if (!reg.projectTrust) reg.projectTrust = {};               // project dir → approved hook fingerprint (#39)
  saveReg();
}
function saveReg() { fs.writeFileSync(REGISTRY, JSON.stringify(reg, null, 2)); }
loadReg();

// 🌱 Eco mode (reg.ecoMode): ONE switch that cuts the office's idle token burn —
// self-driven rhythms stretch to gentle floors (heartbeat ≥3h, social ≥6h,
// pitches ≥6h) and the delegated-work QA double-pass is skipped. Direct orders
// are never throttled: eco only slows what the office does BY ITSELF.
// 0 still means "off entirely" for any rhythm the owner disabled.
function ecoFloor(v, floor) { return reg.ecoMode && v !== 0 ? Math.max(v, floor) : v; }

// Live (not journaled): registry.json is the persistence; every WS client
// also gets a fresh snapshot on connect.
// Hire cap: the office floor is small and sub-agents (👻 ghosts) handle
// parallel load — keep the staff to MAX_STAFF (CEO not counted). Shared by the
// hire endpoint and the roster sync (so the UI can show "N/MAX").
function staffCount() {
  return Object.keys(reg.agents).filter((k) => k !== "ceo").length;
}

// ---- Workflow Builder (human-language nodes the Director analyzes) ----------
// Nodes form a graph via edges (A → B = do B after A). A node with several
// outgoing edges = parallel branches; several incoming = wait for all, then
// continue. Falls back to top→bottom by Y when no edges are drawn.
// Pre-1.3 behaviour, kept for `legacy:true`: the whole drawing as one order to
// the Director. The engine is the default now.
function runWorkflowViaDirector(w, res) {
  queueDirectorTurn((release) => {
    ceoFlow(
      "Execute this workflow now. Do each step in order. When a node has SEVERAL " +
      "OUTGOING arrows, those branches run in PARALLEL — and you must REALLY run " +
      "them in parallel by ending your reply with one `SUB: <branch task>` line per " +
      "branch (they become real ghost clones the owner can watch split off). Do NOT " +
      "just say you split — emit the SUB: lines. A node with several incoming arrows " +
      "waits for all branches, then continues from their merged results. Report the " +
      "final result.\n\n" + workflowToText(w),
      undefined, undefined,
      { logPrompt: "🔀▶ workflow (legacy): " + (w.name || ""),
        onDone: (out, ok) => {
          release();
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: !!ok, result: ok && out ? out : "the run did not complete — try again" }));
        } });
  });
}
function workflowToText(w) {
  const nodes = w.nodes || [];
  const edges = w.edges || [];
  const byId = {}; for (const n of nodes) byId[n.id] = n;
  const label = (id) => { const n = byId[id]; return n ? `[${n.type || "step"}] ${(n.text || "").trim()}` : id; };
  let s = `Workflow: ${w.name || "(untitled)"}\n\nSteps:\n`;
  nodes.slice().sort((a, b) => (a.y || 0) - (b.y || 0))
    .forEach((n, i) => { s += `(${i + 1}) ${label(n.id)}\n`; });
  if (edges.length) {
    s += "\nFlow (A → B = do B after A; a node with several outgoing arrows runs those " +
      "branches in PARALLEL; a node with several incoming arrows WAITS for all of them " +
      "before continuing):\n";
    for (const e of edges) s += `- ${label(e.from)}  →  ${label(e.to)}\n`;
  } else {
    s += "\n(No connections drawn — treat the steps in order, top to bottom.)\n";
  }
  return s;
}
// Turn an ordered list of plain-language steps into a Builder workflow ({id,name,
// nodes,edges}) — a trigger entry node, then one action node per step, chained top to
// bottom. Shared by the agent WORKFLOW: protocol and the Director-draft endpoint.
function buildWorkflowFromSteps(name, steps) {
  const clean = (steps || []).map((s) => String(s || "").trim()).filter(Boolean).slice(0, 24);
  const nodes = [], edges = [];
  let i = 1, y = 40; const x = 80;
  const push = (type, text) => { const id = "n" + (i++); nodes.push({ id, type, text: String(text).slice(0, 300), x, y }); y += 150; return id; };
  let prev = push("trigger", "When told to start");
  clean.forEach((s) => { const id = push("action", s); edges.push({ from: prev, to: id }); prev = id; });
  return { name: String(name || "Workflow").slice(0, 60), nodes, edges };
}

// Catch `WORKFLOW: <name> :: step1 ; step2 ; step3` lines in an agent's reply (steps
// split on ; > → • | or numbering) and save each as an editable workflow file. Returns
// { text } with the lines stripped, and { created:[{id,name}] }.
function harvestWorkflows(text) {
  const created = [], keep = [];
  for (const ln of String(text || "").split("\n")) {
    const m = ln.match(/^\s*WORKFLOW:\s*(.+?)\s*::\s*(.+)$/i);
    if (!m) { keep.push(ln); continue; }
    const name = m[1].trim();
    const steps = m[2].split(/\s*(?:;|>|→|•|\||(?:^|\s)\d+[.)])\s*/).map((s) => s.trim()).filter(Boolean);
    if (!name || !steps.length) { keep.push(ln); continue; }
    try {
      const w = buildWorkflowFromSteps(name, steps);
      w.id = "wf_" + Date.now() + "_" + created.length;
      const dir = path.join(WORKSPACE, "workflows"); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, w.id + ".json"), JSON.stringify(w, null, 2));
      created.push({ id: w.id, name: w.name });
      broadcast({ type: "workflow.created", id: w.id, name: w.name });
    } catch (e) { console.error("[workflow] save failed:", e && e.message); keep.push(ln); }
  }
  return { text: keep.join("\n"), created };
}

const WORKFLOW_ANALYZE_PROMPT = [
  "The user has laid out a workflow in plain language (an ordered list of nodes) below. As the Director,",
  "analyse how to make it real — do not execute anything now, only plan. Answer as short,",
  "easy-to-read bullet points, in the user's language:",
  "1) A 1–2 line summary of what this workflow does",
  "2) Which skill/tool each step needs (e.g. WebSearch, Bash, Write) — if no suitable skill exists yet, say what skill should be created and what it would do",
  "3) Whether any extra permission/tool must be enabled for an agent",
  "4) Which agent should own it, or whether a new agent should be hired (and for what role)",
  "5) Questions / gaps the user must decide before running it for real",
].join("\n");

// Which program features the MAIN keys currently unlock — booleans only,
// never the keys themselves. Rides on roster.sync so the UI gates live.
function featuresMap() {
  const k = reg.apiKeys || {};
  const oa = !!k.OPENAI_API_KEY, gm = !!k.GEMINI_API_KEY;
  return { openai: oa, gemini: gm,
    stt: oa || gm, tts: gm, live: gm, image: oa || gm };
}

// How many physical monitors the shell detected at attach time (it writes the
// count to daemon/monitors.txt). The UI shows a display picker only when >1, and
// lists exactly this many — no more guessing "3" when there's one screen.
function monitorCount() {
  try {
    const n = parseInt(fs.readFileSync(path.join(STATE_DIR, "monitors.txt"), "utf8").trim(), 10);
    return n >= 1 ? n : 1;
  } catch { return 1; }
}

function rosterEvt() {
  return { type: "roster.sync", agents: reg.agents, roles: reg.roles,
    tools: reg.tools, builtinTools: BUILTIN_TOOLS, mcp: reg.mcpServers,
    backends: reg.execBackends || {}, backend: reg.execBackend || "local",
    skills: reg.skills, autoSkills: reg.autoSkills !== false,
    ghostWorktrees: reg.ghostWorktrees === true,
    semantic: semantic.stats(),
    verifyDelegated: reg.verifyDelegated === true,
    ecoMode: reg.ecoMode === true,
    autoApprove: reg.autoApprove === true,
    autoPilot: reg.autoPilot === true, autoPilotMax: AUTOPILOT_MAX,
    sound: reg.sound !== false, heartbeatMin: Number(reg.heartbeatMin || 0),
    features: featuresMap(), tts: reg.tts !== false,
    socialMin: Number(reg.socialMin !== undefined ? reg.socialMin : 60),
    proposalMin: Number(reg.proposalMin !== undefined ? reg.proposalMin : 120),
    maxStaff: MAX_STAFF, staffCount: staffCount(),
    lang: reg.lang || "en", daylight: reg.daylight ?? "auto",
    monitor: reg.monitor || 0, monitors: monitorCount(),
    devMode: reg.devMode === true };
}

// Relaunch the whole stack (shell → daemon → godot) detached, so it survives
// killAll killing THIS daemon. Used after a monitor change so the wallpaper
// re-attaches to the chosen screen without the user typing `bagidea restart`.
function triggerRestart() {
  try {
    const { spawn } = require("child_process");
    const cli = path.join(__dirname, "..", "cli", "bagidea.js");
    const root = path.join(__dirname, "..");
    if (process.platform === "win32") {
      // Launch through `start` so the restarter is ORPHANED from this daemon's
      // process tree. The restarter runs `bagidea restart`, whose killAll does
      // `taskkill /T` on the daemon — and /T kills the daemon's whole child tree.
      // A plain detached spawn is still our child (PPID), so it would be killed
      // mid-flight before it could relaunch. `start` re-parents it away.
      spawn("cmd", ["/c", "start", "", "/min", process.execPath, cli, "restart"],
        { detached: true, stdio: "ignore", windowsHide: true, cwd: root }).unref();
    } else {
      spawn(process.execPath, [cli, "restart"],
        { detached: true, stdio: "ignore", cwd: root }).unref();
    }
  } catch (e) { console.error("[restart]", e.message); }
}

// Structured persona → one compiled system prompt (editor v2 fields).
function personaText(a) {
  let p = a.prompt || "";
  const px = a.persona || {};
  if (px.expertise) p += `\n\nExpertise / scope of work:\n${px.expertise}`;
  if (px.personality) p += `\n\nPersonality and tone:\n${px.personality}`;
  if (px.language) p += `\n\nPrimary language to reply in: ${px.language}`;
  if (px.rules) p += `\n\nWorking rules (always respect these):\n${px.rules}`;
  // The assigned voice fixes the agent's gender (♀/♂ on the preset) — state it so
  // the agent refers to itself consistently in any language (Thai ครับ/ผม vs ค่ะ/ฉัน,
  // pronouns, honorifics) and never contradicts the voice the CEO actually hears.
  if (a.voice && VOICE_PRESETS[a.voice]) {
    // The Thai particles stay as an EXAMPLE inside an English instruction: they
    // are content, not scaffolding, and a Thai-speaking office still needs them.
    p += voiceGender(a.voice) === "m"
      ? "\n\nYour gender: male — always refer to yourself and speak as a man, in " +
        "whatever language you reply in (in Thai use ครับ/ผม), matching the voice the " +
        "owner actually hears. Never speak as a woman."
      : "\n\nYour gender: female — always refer to yourself and speak as a woman, in " +
        "whatever language you reply in (in Thai use ค่ะ/ฉัน/ดิฉัน), matching the voice the " +
        "owner actually hears. Never speak as a man.";
  }
  return p;
}
// The office's language, named in English so the instruction survives whatever
// language the rest of the turn is in. Agents used to infer the reply language
// from the scaffolding around them, which is why an English office could get Thai
// answers (issue #49) — the scaffolding was Thai.
//
// A persona's own `language` field still wins: someone who set an agent to answer
// in German meant it. This is the default for everyone who never set one.
const LANG_NAMES = {
  en: "English", th: "Thai", zh: "Chinese", es: "Spanish", hi: "Hindi",
  ar: "Arabic", pt: "Portuguese", ru: "Russian", ja: "Japanese", de: "German",
  fr: "French", ko: "Korean", id: "Indonesian", vi: "Vietnamese",
};
function officeLangNote(a) {
  if (a && a.persona && a.persona.language) return "";   // the owner was explicit
  const code = String((reg && reg.lang) || "en").slice(0, 2).toLowerCase();
  const name = LANG_NAMES[code];
  if (!name) return "";
  return `\nThis office is set to ${name}. Reply in ${name} unless the owner writes ` +
    `to you in another language, in which case match theirs.\n`;
}
// Same rule as officeLangNote, phrased for a spoken call.
function liveLangLine() {
  const code = String((reg && reg.lang) || "en").slice(0, 2).toLowerCase();
  const name = LANG_NAMES[code] || "English";
  return `Speak ${name} unless the owner speaks another language, in which case match theirs.`;
}
function pushRoster() { broadcast(rosterEvt(), false); }

function slugId(name) {
  const s = String(name).toLowerCase().replace(/[^a-z0-9ก-๙]+/g, "-")
    .replace(/^-+|-+$/g, "").slice(0, 24);
  return s || "agent" + Date.now() % 10000;
}

// Hermes-style auto-skills: after a real multi-tool task, a quick
// reflection call decides whether the work distills into a reusable skill.
// New skills land in the registry, auto-assigned to the agent that earned
// them, and the office hears about it (skill.created).
let _lastSkillLearn = 0;
const SKILL_COOLDOWN_MS = 15 * 60 * 1000;
// `failed` = the task ended badly. That is the single most informative moment
// a skill ever gets: whatever it told the agent to do did not work. A failed
// run reflects for REVISION only — it has no success to generalise from.
async function maybeLearnSkill(agent, task, prompt, acts, finalText, projId, failed) {
  if (reg.autoSkills === false) return;
  // Adaptive: reflection is a full Claude run, so on a MATURE office (already has a
  // healthy auto-learned library) firing it after every task ~doubled the bill — throttle
  // there (>=5 tools, once / 15 min). But while the office is YOUNG, learn EAGERLY
  // (>=3 tools, no cooldown) so a new user actually SEES their agents grow skills — that's
  // the whole point of the feature. ("auto" marks a self-learned skill; builtins don't count.)
  const learned = Object.values(reg.skills).filter((s) => s.auto).length;
  const young = learned < 8;
  // A failure carrying a skill that might have caused it is worth a reflection
  // every time: they are rare, and it is the one moment the office can learn
  // that its own written instructions are wrong.
  const ownSkills = ((reg.agents[agent] || {}).skills || [])
    .map((id) => ({ id, sk: reg.skills[id] }))
    .filter((x) => x.sk && x.sk.auto)
    .slice(0, 6);
  if (failed && !ownSkills.length) return;
  if (!failed) {
    if (acts.length < (young ? 3 : 5)) return;
    if (!young && Date.now() - _lastSkillLearn < SKILL_COOLDOWN_MS) return;
  }
  _lastSkillLearn = Date.now();
  const existing = Object.values(reg.skills).map((s) => s.name).join(", ") || "(none)";
  // ONE reflection call distills both: a reusable skill AND durable memory
  // facts (Hermes-style growth without doubling the token bill).
  const agentEntry = reg.agents && reg.agents[agent];
  const out = await claudeText(
    `An AI office agent "${agent}" just completed a task.\n` +
    `Task prompt: ${String(prompt).slice(0, 600)}\n` +
    `Tools used in order: ${acts.join(" -> ")}\n` +
    `Final report: ${String(finalText).slice(0, 800)}\n\n` +
    `Existing skills: ${existing}\n\n` +
    `Two reflections, output STRICT JSON only:\n` +
    `{"skill": {"name":"short-kebab-name","description":"one line",` +
    `"content":"imperative step-by-step instructions, max 12 lines"} | null,\n` +
    ` "memory": ["short durable fact about the OWNER/preferences ` +
    `worth remembering across conversations (Thai)", ...max 2] | null,\n` +
    (projId ? ` "projectMemory": ["short durable fact specific to THIS project ` +
      `worth remembering (Thai)", ...max 2] | null}\n` : ` "projectMemory": null}\n`) +
    (ownSkills.length
      ? `\nThis agent's own auto-learned skills, which you MAY revise:\n` +
        ownSkills.map((x) => `[${x.id}] ${x.sk.name}: ${String(x.sk.content).slice(0, 400)}`).join("\n") +
        `\n\nAlso output: "refine": {"id":"<one id from the list above>",` +
        `"content":"the FULL corrected instructions","why":"one line: what was wrong"} | null\n` +
        (failed
          ? `This task FAILED. If one of those skills gave advice that led it wrong, ` +
            `revise that skill. Output null for "skill" — there is no success here to generalise.\n`
          : `refine = null unless a skill above is actually WRONG or missing a step ` +
            `this task proved necessary. Rewriting it to say the same thing differently is not an improvement.\n`)
      : "") +
    `skill = null unless this contains a REUSABLE, GENERALIZABLE procedure ` +
    `not covered by an existing skill. memory/projectMemory = null unless ` +
    `genuinely worth remembering forever. Be strict; most tasks yield nulls.`,
    { provider: agentEntry && agentEntry.provider, model: agentEntry && agentEntry.model });
  const m = out.match(/\{[\s\S]*\}/);
  if (!m) return;
  try {
    const j = JSON.parse(m[0]);
    if (Array.isArray(j.memory)) memAppend(agent, j.memory.slice(0, 2));
    if (projId && Array.isArray(j.projectMemory)) projMemAppend(projId, j.projectMemory.slice(0, 2));
    // Revise before creating: if this run proved an existing skill wrong, that
    // matters more than adding another one beside it.
    const rf = j.refine;
    if (rf && rf.id && rf.content && ownSkills.some((x) => x.id === rf.id)) {
      const cur = reg.skills[rf.id];
      // Only ever a skill the office wrote itself. A builtin is part of the
      // office's contract and a hand-edited skill is the owner's writing —
      // neither is the model's to rewrite.
      if (skillsSync.canRefine(cur) && String(rf.content).trim() !== String(cur.content).trim()) {
        // 🧪 The regression gate: with test cases on file, the candidate text must
        // pass every one before it replaces what works. A refusal is visible —
        // the owner sees why the office declined to "improve" itself.
        let verdict = { ok: true, skipped: true };
        try { verdict = await skillTests.gate(rf.id, rf.content); } catch (e) { console.error("[skills] gate:", e && e.message); }
        if (!verdict.ok) {
          const failed = verdict.results.filter((x) => !x.pass);
          broadcast({ type: "skill.refine.blocked", agent, task, skill: cur.name, why: String(rf.why || "").slice(0, 200), failed: failed.length, total: verdict.results.length });
          try { notify.send({ kind: "system", title: `🧪 Kept "${cur.name}" as it was`, body: `${agent} proposed a correction (${String(rf.why || "").slice(0, 120)}) but ${failed.length}/${verdict.results.length} test case(s) fail with the new text.` }); } catch {}
          return finishLearn();
        }
        cur.prev = cur.content;            // one step back is always available
        cur.content = String(rf.content).slice(0, 4000);
        cur.revs = (cur.revs || 0) + 1;
        cur.refinedBy = agent;
        cur.refinedWhy = String(rf.why || "").slice(0, 200);
        saveReg();
        pushRoster();
        if (retrievalOk) try { retrieval.reindexSkill(rf.id, cur); retrieval.persist(); } catch {}
        try { if (reg.nativeSkills !== false) skillsSync.syncAgent(AGENTS_DIR, agent, (reg.agents[agent] || {}).skills || [], reg.skills); } catch {}
        broadcast({ type: "skill.refined", agent, task, skill: cur.name, why: cur.refinedWhy });
      }
    }
    return finishLearn();
    // A refused refinement still lets this run's NEW skill (if any) be learned.
    function finishLearn() {
    const sk = j.skill;
    if (!sk || !sk.name || !sk.content) return;
    const id = slugId(sk.name);
    if (reg.skills[id]) return;
    reg.skills[id] = {
      name: String(sk.name).slice(0, 60),
      description: String(sk.description || "").slice(0, 200),
      content: String(sk.content).slice(0, 4000),
      auto: true, by: agent,
    };
    const a = reg.agents[agent];
    if (a && !a.skills.includes(id)) a.skills.push(id);
    saveReg();
    pushRoster();
    if (retrievalOk) try { retrieval.reindexSkill(id, reg.skills[id]); retrieval.persist(); } catch {}
    try { if (reg.nativeSkills !== false) skillsSync.syncAgent(AGENTS_DIR, agent, (reg.agents[agent] || {}).skills || [], reg.skills); } catch {}
    broadcast({ type: "skill.created", agent, task, skill: reg.skills[id].name });
    }
  } catch {}
}

// ---------------------------------------------------------------- sessions
// Named chat sessions per agent. Default behavior: every /chat continues
// the agent's latest session (continuous memory); "new" starts a thread;
// an explicit key resumes that thread and makes it the latest again.

const SESSIONS = path.join(STATE_DIR, "sessions.json");
let sess = {};
let sessLoaded = false;   // false: missing/unreadable sessions.json — never sweep tool details against it
try { sess = JSON.parse(fs.readFileSync(SESSIONS, "utf8")); sessLoaded = true; } catch {}
function saveSess() { fs.writeFileSync(SESSIONS, JSON.stringify(sess, null, 2)); }

// One-time boot housekeeping (P0): keep journal + sessions from growing forever
// on long-running offices. Both fail-open — any error leaves today's state intact.
try {
  const r = maintenance.rotateJournal(JOURNAL);
  if (r.rotated) console.log(`[maint] journal trimmed ${r.before} -> ${r.kept} lines`);
} catch (e) { console.error("[maint] journal:", e.message); }
try {
  const p = maintenance.pruneSessions(sess);
  if (p.changed) { sess = p.sess; saveSess(); console.log(`[maint] pruned ${p.dropped} stale session thread(s)`); }
} catch (e) { console.error("[maint] sessions:", e.message); }
// 🛠 Dev Mode: every tool call's redacted detail, per thread, so history rows
// can show it later (see tooldetail.js). Swept with the threads it belongs to —
// but only once this process owns the office (server.listen below): a second
// daemon started by mistake exits on EADDRINUSE without touching the store.
const toolDetails = createToolDetails({ dir: path.join(STATE_DIR, "tooldetail") });
function sweepToolDetails() {
  // Never against a sessions.json that failed to load (everything would look
  // orphaned). Every port sweeps — an office moved to OEP_PORT=8790 must still
  // prune — and a test daemon booted from this folder without its own
  // OEP_STATE_DIR is covered by tooldetail.sweep itself: files younger than a
  // day are never touched and the sweep never compacts.
  if (!sessLoaded) return;
  try {
    const t = toolDetails.sweep(sess);
    if (t.removed || t.compacted) console.log(`[maint] tool details: removed ${t.removed}, compacted ${t.compacted}`);
  } catch (e) { console.error("[maint] tool details:", e.message); }
}
function latestSession(agent) {
  const l = sess[agent] || [];
  return l.length ? l.reduce((a, b) => (a.ts > b.ts ? a : b)) : null;
}

// The swappable brain: which backend an agent's `claude` spawn talks to. Returns
// env overrides (ANTHROPIC_BASE_URL/_AUTH_TOKEN) + --model args; "claude"/unset/
// unconfigured → empties, so the spawn is unchanged (fail-open). See providers.js.
// `override` (the opt-in failover brain) wins over the agent's own provider/model.
function brainRoute(agentId, override) {
  const a = agentId && reg.agents ? reg.agents[agentId] : null;
  const provider = (override && override.provider) || (a && a.provider) || reg.defaultProvider || "claude";
  const model = (override && override.model) || (a && a.model) || "";
  return providers.resolve(provider, model, reg, { proxyBase: "http://127.0.0.1:" + OEP_PORT });
}

// How many sustained api_retry hits (all 5xx) before the OPT-IN failover kicks in.
// The claude CLI itself retries ~10× over ~2 min; we cut in earlier so a dead brain
// doesn't burn the whole window before switching. 0 disables the early cut entirely.
const FAILOVER_AFTER = 3;

// OPT-IN office-wide emergency fallback brain. When the owner has set one
// (reg.fallbackProvider), an agent whose own brain is SUSTAINEDLY overloaded (repeated
// 5xx) is re-run on this brain instead of dying on the retry loop. Unset → null → the
// office behaves exactly as before (fail-open; the same brain just retries hard). Never
// falls back onto the same provider, and only onto one that's actually usable: Claude
// (login/plan), a LOCAL server (Ollama / LM Studio — no key needed), or a cloud
// provider with a credential (token / baseUrl / openai+gemini main key). The decision
// lives in fallback.js (pickFallback) so it is unit-tested.
const fallbackBrain = require("./fallback");
function officeFallback(curProvider) {
  return fallbackBrain.pickFallback(reg, curProvider, providers.PROVIDERS);
}

// A failure that means "the request was too big for this backend" — either a real
// context-window overflow or a low rate/TPM ceiling. These never succeed on retry of
// the same request, so they're the trigger for auto-compact + fresh-thread recovery.
// Matches ONLY genuine "can never fit" failures — a context-window overflow or the
// proxy's "larger than your account ... can never fit" 400. Deliberately excludes
// transient rolling-window rate limits (those surface as a retryable 429 and claude
// just backs off) so recovery never churns on a temporary TPM blip.
const OVERFLOW_RE = /larger than your account|can never fit|context[_ ]?length|context_length_exceeded|maximum context|context window|prompt is too long|input is too long|string too long|reduce the (length|number)|too many tokens|exceeds the maximum (context|number of tokens|token)|max \d+\s*[kmg]?b|request too large.{0,40}smaller file|payload too large|request entity too large|content[- ]?too large/i;
function isOverflowError(t) { return !!t && OVERFLOW_RE.test(String(t)); }
// Token-overflow vs request-PAYLOAD-overflow: the patterns above also catch byte-size
// caps (Groq's "max 32MB / smaller file", HTTP 413 / payload-too-large) — distinct from
// a token *rate* limit (OpenAI's "Request too large ... Limit L, Requested N" on TPM,
// which must pause/resume, not compact). The payload patterns don't match that TPM text
// (no "max ..MB", no "smaller file", no "413"), so a 32MB rejection now triggers the
// same summarize-and-restart-on-a-fresh-thread recovery as a context overflow instead of
// surfacing a raw error — the fresh thread drops the image-heavy history that bloated it.

// A TEMPORARY ceiling that DOES clear with time — usage/rate/quota limits, 429s, an
// overloaded backend. Unlike overflow, retrying the SAME request later succeeds, so
// these pause the task for auto-resume once the window resets (NOT a hard failure).
// Guard against matching context-overflow text (handled separately above).
const RATELIMIT_RE = /rate limit|rate-limit|\b429\b|too many requests|usage limit|quota|limit reached|limit will reset|resets at|try again later|overloaded|capacity|temporarily unavailable|service unavailable|\b503\b|insufficient_quota|billing/i;
function isRateLimit(t) { const s = String(t || ""); return !!s && RATELIMIT_RE.test(s) && !isOverflowError(s); }

// Per-backend INPUT-token budget for ONE request — the trigger for Claude-Code-style
// proactive compaction. Set near each model's context window minus headroom for the
// system prompt + tool schemas the office always sends (~25k). 0 = never compact
// (let the model self-manage). Unknown/custom → providerConfig.contextBudget,
// else a safe default. Overridable per provider via providerConfig[p].contextBudget.
// Claude's window is ~1M, so a long resumed thread can grow huge (and bill huge per
// turn) before Claude self-compacts near the limit — cap it at 200k so the office
// proactively compacts long threads and keeps per-turn cost down. (Set 0 to revert.)
const CTX_BUDGET = { claude: 200000, glm: 160000, deepseek: 800000, qwen: 230000,
  minimax: 180000, moonshot: 210000, kimicode: 210000, openai: 115000, gemini: 800000,
  openrouter: 100000, nvidia: 100000 };
function provBudget(agent) {
  const a = reg.agents && reg.agents[agent];
  const p = (a && a.provider) || reg.defaultProvider || "claude";
  const pc = (reg.providerConfig || {})[p] || {};
  const b = Number(pc.contextBudget);
  if (b > 0) return b;                         // explicit per-provider override wins
  if (p === "claude") return CTX_BUDGET.claude; // 0 = let Claude self-compact
  // Derive from the model's real window (live or researched) so the compaction point
  // tracks each model — leave ~20% headroom for the reply + office preamble overhead.
  const w = modelWindow(p, pc.model || (a && a.model));
  if (w > 0) return Math.round(w * 0.8);
  return (p in CTX_BUDGET ? CTX_BUDGET[p] : 100000);
}
// Is this thread too big to keep resuming?
//
// This used to guess, from the byte size of the claude transcript at bytes/4.
// That estimate can drift arbitrarily far from the truth — a tool-heavy thread
// (file dumps, JSON tool-call/tool-result envelopes, repeated keys) does not
// tokenize at ~4 chars/token the way prose does — and it is statted by `sid`, so
// a session id that moves leaves it measuring an old, small file forever. Either
// way the safety net silently stops existing: an office in the field ran a
// thread to 9,557,283 input tokens against a 200,000 budget without one
// compaction (issue #46).
//
// We do not have to estimate. The API reports the real input-token count after
// every turn and we already stamp it on the thread as `lastUsage.in` — it is the
// exact number the context meter displays. Use it, and keep the file-size guess
// only for a thread that has not completed a turn yet.
function overBudget(agent, entry, cwd) {
  const budget = provBudget(agent);
  if (!budget || !entry) return false;  // 0 = claude self-compacts
  const real = Number(entry.lastUsage && entry.lastUsage.in) || 0;
  if (real > 0) return real > budget;
  if (!entry.sid) return false;
  try {
    const enc = String(cwd).replace(/[^a-zA-Z0-9]/g, "-");
    const f = path.join(require("os").homedir(), ".claude", "projects", enc, entry.sid + ".jsonl");
    const estTokens = Math.round(fs.statSync(f).size / 4) + 25000;
    return estTokens > budget;
  } catch { return false; }
}

// Context window per backend — the LAST-RESORT fallback when a model isn't known and
// the provider didn't advertise a length. Per-MODEL windows (MODEL_CTX / live) and the
// per-provider override (providerConfig.contextWindow) both take precedence.
// Claude defaults to 1M because the current generation (Opus 4.8 / Sonnet 4.6) ships a
// 1M-token window as standard; an agent on the BLANK default model lands here. The only
// 200k Claude is Haiku 4.5, which is caught explicitly in MODEL_CTX when chosen.
const CTX_WINDOW = { claude: 1000000, glm: 200000, deepseek: 1000000, qwen: 256000,
  minimax: 200000, moonshot: 262144, kimicode: 262144, openai: 128000, gemini: 1000000,
  openrouter: 128000, nvidia: 128000 };

// Per-MODEL context windows (input tokens), researched against each provider's docs.
// A live value captured from the provider's /models endpoint (modelCtx) wins over this,
// and providerConfig[p].contextWindow overrides everything. Matched: exact id → vendor-
// stripped id → family substring. Keep ids lowercase except where the API is case-exact.
const MODEL_CTX = {
  // Claude — 1M is standard on the 4.6/4.8 generation; Haiku stays 200k.
  "claude-opus-4-8": 1000000, "claude-sonnet-4-6": 1000000, "claude-haiku-4-5": 200000,
  "opus": 1000000, "sonnet": 1000000, "haiku": 200000,
  // DeepSeek — v4-pro / v4-flash both 1M (output up to 384k).
  "deepseek-v4-pro": 1000000, "deepseek-v4-flash": 1000000,
  // Gemini 2.5 — ~1,048,576 (no 2M on the 2.5 series; that was 1.5 Pro).
  "gemini-2.5-pro": 1048576, "gemini-2.5-flash": 1048576,
  // GLM (Z.AI) — GLM-5.2 ships a real 1M window, but ONLY via the "glm-5.2[1m]" model
  // id; plain "glm-5.2" serves the ~200k default. Map both so the meter + compaction
  // budget are accurate either way, and the owner can opt into 1M by picking [1m].
  "glm-5.2[1m]": 1000000, "glm-5.2": 200000,
  "glm-4.6": 200000, "glm-4.5": 128000,
  // Qwen3-Coder — plus/flash serve 1M via the API; the open "next" build is 256k.
  "qwen3-coder-plus": 1048576, "qwen3-coder-flash": 1048576, "qwen3-coder-next": 262144,
  // MiniMax (key stored lowercase — modelWindow lowercases before lookup).
  "minimax-m3": 1000000, "minimax-m2": 204800,
  // Kimi / Moonshot — current K2 series all serve 256k; the Kimi Code plan's
  // kimi-for-coding is 256k too (its docs set CLAUDE_CODE_AUTO_COMPACT_WINDOW=262144).
  "kimi-k2.6": 262144, "kimi-k2.5": 262144, "kimi-k2": 262144, "kimi-latest": 262144,
  "kimi-for-coding": 262144,
  // OpenAI — 4o family 128k; the 4.1 family ~1M; o-series reasoning 200k.
  "gpt-4o": 128000, "gpt-4o-mini": 128000,
  "gpt-4.1": 1047576, "gpt-4.1-mini": 1047576, "gpt-4.1-nano": 1047576,
  "o3": 200000, "o4-mini": 200000,
  // xAI Grok — 3 = 131k, 4 = 256k, 4.3 = 1M (legacy slugs now redirect to 4.3).
  "grok-3": 131072, "grok-3-mini": 131072, "grok-4": 256000, "grok-4.3": 1000000,
  // Mistral — Large 3 (2512) 256k; Codestral 25.08 256k, older 128k.
  "mistral-large-latest": 256000, "mistral-large-2512": 256000,
  "codestral-latest": 128000, "codestral-2508": 256000,
  // Common open-weight models on the inference hosts (live values override these).
  "deepseek-v3": 131072, "deepseek-r1": 131072, "qwen2.5-coder": 32768,
};
// Family fallbacks — matched by substring when an exact id isn't listed. Ordered
// most-specific first (e.g. grok-4.3 before grok-4 before grok). Live + exact win.
const MODEL_CTX_FAMILY = [
  ["gemini-2.5", 1048576], ["gemini-1.5-pro", 2097152], ["gemini-1.5", 1048576],
  ["deepseek-v4", 1000000], ["deepseek-v3", 131072], ["deepseek-r1", 131072],
  ["claude-opus-4", 1000000], ["claude-sonnet-4", 1000000], ["claude-haiku", 200000],
  ["glm-5.2[1m]", 1000000], ["glm-5.2", 200000], ["glm-5", 200000],
  ["glm-4.6", 200000], ["glm-4.5", 128000], ["glm-4", 128000],
  ["qwen3-coder-plus", 1048576], ["qwen3-coder-flash", 1048576],
  ["qwen3-coder", 262144], ["qwen3-next", 262144], ["qwen3", 262144],
  ["qwen2.5-coder", 32768],
  ["minimax-m3", 1000000], ["minimax", 204800],
  ["kimi", 262144],
  ["gpt-4.1", 1047576], ["gpt-4o", 128000], ["o4-mini", 200000],
  ["grok-4.3", 1000000], ["grok-4", 256000], ["grok-3", 131072], ["grok", 131072],
  ["mistral-large", 256000], ["codestral", 128000], ["mistral", 128000],
  ["llama-3.3", 131072], ["llama-3.1", 131072], ["llama3.1", 131072],
  ["llama-4", 1000000], ["llama", 131072],
];
// Resolve a model's context window (tokens) or null if unknown.
function modelWindow(provider, model) {
  const raw = String(model || "");
  if (!raw) return null;
  const live = ((reg.providerConfig || {})[provider] || {}).modelCtx || {};
  if (Number(live[raw]) > 0) return Number(live[raw]);
  const id = raw.toLowerCase();
  const norm = id.replace(/^[a-z0-9_.-]+\//, "");   // drop "openai/", "deepseek-ai/", …
  if (Number(live[norm]) > 0) return Number(live[norm]);
  if (MODEL_CTX[id]) return MODEL_CTX[id];
  if (MODEL_CTX[norm]) return MODEL_CTX[norm];
  for (const [sub, w] of MODEL_CTX_FAMILY) if (id.includes(sub) || norm.includes(sub)) return w;
  return null;
}
// Pull a model's context length from a /models list entry (field name varies by API:
// OpenRouter context_length / top_provider.context_length, vLLM max_model_len, etc.).
function ctxFromModelObj(m) {
  if (!m || typeof m !== "object") return 0;
  return Number(m.context_length || m.context_window || m.max_context_length ||
    m.max_model_len || (m.top_provider && m.top_provider.context_length) || 0) || 0;
}
// Capture live per-model context windows from a provider's /models response, so the
// usage meter + compaction budget self-tune to what the provider actually serves.
function captureModelCtx(provider, data) {
  try {
    const map = {};
    for (const m of (data || [])) {
      const c = ctxFromModelObj(m);
      if (m && m.id && c > 0) map[String(m.id)] = c;
    }
    if (!Object.keys(map).length) return;
    reg.providerConfig = reg.providerConfig || {};
    reg.providerConfig[provider] = reg.providerConfig[provider] || {};
    reg.providerConfig[provider].modelCtx = map;
    saveReg();
  } catch {}
}

// ------------------------------------------------------------ LIVE model lists
// Every provider's picker should show what the vendor serves TODAY, not what was
// hardcoded on release day. Everyone but Anthropic exposes an OpenAI-style
// /models that takes their own key. Anthropic's needs the machine's Claude auth:
//   1) ANTHROPIC_API_KEY (registry or env) — the documented way, and
//   2) the Claude Code CLI's own local token, since most offices run on a
//      subscription login and have no API key at all. It is the same credential
//      `claude` already uses on this machine, read-only, and it is sent nowhere
//      but api.anthropic.com.
// Failure NEVER breaks anything — the curated fallback list in providers.js stays.
function claudeCliToken() {
  const pick = (raw) => {
    try {
      const j = JSON.parse(raw);
      const o = j.claudeAiOauth || j;
      if (!o || !o.accessToken) return null;
      // Expired: let the CLI refresh it on its next run rather than using a dead one.
      if (o.expiresAt && Number(o.expiresAt) < Date.now()) return null;
      return String(o.accessToken);
    } catch { return null; }
  };
  try {
    const f = path.join(require("os").homedir(), ".claude", ".credentials.json");
    if (fs.existsSync(f)) { const t = pick(fs.readFileSync(f, "utf8")); if (t) return t; }
  } catch {}
  if (process.platform === "darwin") {
    // macOS stores them in the Keychain instead of a file.
    try {
      const out = require("child_process").execFileSync("security",
        ["find-generic-password", "-s", "Claude Code-credentials", "-w"],
        { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
      const t = pick(out); if (t) return t;
    } catch {}
  }
  return null;
}
function claudeAuthHeaders() {
  const key = (reg.apiKeys || {}).ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY;
  if (key) return { "x-api-key": key, "anthropic-version": "2023-06-01" };
  const tok = claudeCliToken();
  if (tok) return { authorization: "Bearer " + tok, "anthropic-version": "2023-06-01",
                    "anthropic-beta": "oauth-2025-04-20" };
  return null;
}
async function fetchClaudeModels(signal) {
  const h = claudeAuthHeaders();
  if (!h) return { ok: false, msg: "no Claude API key / login yet to list models with" };
  const url = (providers.PROVIDERS.claude || {}).modelsUrl || "https://api.anthropic.com/v1/models?limit=100";
  const r = await fetch(url, { headers: h, signal });
  if (!r.ok) return { ok: false, msg: "Anthropic answered HTTP " + r.status };
  const j = await r.json();
  // The API returns newest-first, which is exactly the picker order we want.
  const models = proxy.cleanModels((j.data || []).map((m) => m.id));
  return models.length ? { ok: true, models } : { ok: false, msg: "empty list" };
}
// Pull ONE provider's live list and cache it on reg.providerConfig[id].models.
// Used by the ↻ buttons and by the boot + 12h sweep, so a model that shipped
// today shows up without waiting for an office release.
async function refreshProviderModels(id) {
  const spec = providers.PROVIDERS[id];
  reg.providerConfig = reg.providerConfig || {};
  const pc = reg.providerConfig[id] || {};
  const kind = spec ? spec.format : pc.kind;
  const signal = AbortSignal.timeout ? AbortSignal.timeout(12000) : undefined;
  const store = (models) => {
    reg.providerConfig[id] = reg.providerConfig[id] || {};
    reg.providerConfig[id].models = models;
    reg.providerConfig[id].modelsAt = Date.now();
    try { saveReg(); } catch {}
    broadcast({ type: "models.refreshed", provider: id, models, at: Date.now() }, false);
    return { ok: true, n: models.length, models };
  };
  const fail = (msg) => ({ ok: false, n: 0, msg });
  try {
    if (id === "claude") {
      const r = await fetchClaudeModels(signal);
      return r.ok ? store(r.models) : fail(r.msg);
    }
    if (!kind) return fail("unknown provider");
    let murl, headers;
    if (kind === "openai") {
      const up = proxy.upstreamFor(id, reg);
      murl = up && up.models;
      if (!murl) return fail("no endpoint found");
      if (!up.key && !(spec && spec.local)) return fail("no key set yet");
      headers = up.key ? { authorization: "Bearer " + up.key } : {};
    } else {
      murl = pc.modelsUrl || (spec && spec.modelsUrl);
      if (!murl) return fail("this provider has no /models endpoint");
      if (!pc.token) return fail("no key set yet");
      headers = { authorization: "Bearer " + pc.token };
    }
    const r = await fetch(murl, { headers, signal });
    if (!r.ok) return fail("HTTP " + r.status);
    const j = await r.json();
    captureModelCtx(id, j.data);
    const models = proxy.cleanModels((j.data || []).map((m) => m.id)).slice(0, 300);
    return models.length ? store(models) : fail("empty list");
  } catch (e) { return fail(String((e && e.message) || e)); }
}
// Claude + every connected provider. Serial on purpose: a handful of GETs, no rush.
async function refreshAllModels(reason) {
  const out = {};
  const ids = ["claude"].concat(Object.keys(reg.providerConfig || {}).filter(
    (id) => id !== "claude" && reg.providerConfig[id] && reg.providerConfig[id].connected));
  for (const id of ids) out[id] = await refreshProviderModels(id);
  const ok = Object.values(out).filter((r) => r && r.ok).length;
  console.log(`[models] refreshed ${ok}/${ids.length} provider(s)${reason ? " (" + reason + ")" : ""}`);
  return out;
}
setTimeout(() => { refreshAllModels("boot").catch(() => {}); }, 20000);
setInterval(() => { refreshAllModels("12h").catch(() => {}); }, 12 * 3600000);

function ctxWindow(agent) {
  const a = reg.agents && reg.agents[agent];
  const p = (a && a.provider) || reg.defaultProvider || "claude";
  const pc = (reg.providerConfig || {})[p] || {};
  if (Number(pc.contextWindow) > 0) return Number(pc.contextWindow);
  const w = modelWindow(p, pc.model || (a && a.model));
  return w > 0 ? w : (CTX_WINDOW[p] || 128000);
}
// Short "provider/model" tag shown in the chat history (which brain produced a line).
function modelTag(agent) {
  const a = (reg.agents && reg.agents[agent]) || {};
  const p = a.provider || reg.defaultProvider || "claude";
  if (p === "claude") return a.model ? "claude/" + a.model : "claude";
  return a.model ? p + "/" + a.model : p;
}

// Plain headless claude call → final text (prompt drafting, reflections).
// opts.provider/opts.model route this one-shot to a non-Claude backend too.
function claudeText(prompt, opts = {}) {
  return new Promise((resolve) => {
    // opts.tools: a comma string of allowed tools. With it, the meeting agent
    // can look real things up (WebSearch/WebFetch/Read…). The broker settings
    // ride along so anything OUTSIDE the allowed set still asks the owner to
    // allow — same flow as a real task, just only when genuinely needed.
    const args = ["-p"];
    if (opts.tools) {
      args.push("--allowedTools", opts.tools,
        "--settings", path.join(WORKSPACE, ".claude", "settings.json"));
    }
    const route = providers.resolve(opts.provider, opts.model, reg);
    if (route.modelArgs.length) args.push(...route.modelArgs);
    const child = spawn("claude", args, {
      cwd: WORKSPACE, shell: true,
      env: { ...process.env, ...(reg.apiKeys || {}), ...route.env, OFFICE_ADAPTER: "1",
        ...(opts.env || {}) },
    });
    // opts.track {agent, title}: surface this headless run (a meeting turn, a
    // break-room chat) as a REAL task row so the owner sees WHO is working, not a
    // silent background process. Best-effort — the terminal event always fires.
    let tid = null;
    if (opts.track && opts.track.agent) {
      tid = "t" + ++taskCounter;
      broadcast({ type: "task.started", agent: opts.track.agent, task: tid,
        title: String(opts.track.title || "task").replace(/\s+/g, " ").slice(0, 90) });
    }
    const endTask = (ok) => {
      if (!tid) return;
      broadcast({ type: ok ? "task.completed" : "task.failed", agent: opts.track.agent, task: tid });
      tid = null;
    };
    let settled = false;
    const done = (v) => { if (settled) return; settled = true; resolve(v); };
    // opts.signal: an AbortSignal — the caller gave up (a copilot timeout); kill the
    // child so it stops spending tokens instead of running on to completion unseen.
    if (opts.signal) {
      const onAbort = () => { try { killTree(child); } catch {} endTask(false); done(""); };
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }
    child.stdin.write(prompt);
    child.stdin.end();
    let out = "";
    child.stdout.setEncoding("utf8");   // multibyte-safe across chunk boundaries (Thai etc.)
    child.stdout.on("data", (c) => (out += c));
    child.on("close", () => { endTask(true); done(out.trim()); });
    child.on("error", () => { endTask(false); done(""); });
  });
}

// 🧠 Shino copilot core (daemon/copilot.js): every copilot job — ✨ persona, 🪄 workflow
// draft, 🔍 workflow analyze — runs ONE-SHOT as the Director on the
// Provider + Model the owner picked (reg.copilot; "" = the Director's own brain). Other
// modules reach the same instance with require("./copilot").get().
const shinoCopilot = require("./copilot").init({ getReg: () => reg, saveReg, claudeText, broadcast, upstreamFor: proxy.upstreamFor,
  // A copilot call on a gated local brain (LM Studio) takes a slot like every other run,
  // so it can't be the request that overflows the shared KV cache; its tokens land in the
  // same per-brain stats the dashboard shows (localSlots / brainBump are defined below —
  // they are only called per request, long after startup).
  slotLane: (provider) => localSlots.laneFor(provider),
  onUsage: (provider, usage) => brainBump(provider, usage.in, usage.out, "main") });

// ---------------------------------------------------------------- websocket

function wsAccept(key) {
  return crypto
    .createHash("sha1")
    .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
}

// Server→client text frame (we never need to parse client frames).
function wsFrame(str) {
  const b = Buffer.from(str, "utf8");
  let head;
  if (b.length < 126) head = Buffer.from([0x81, b.length]);
  else if (b.length < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x81;
    head[1] = 126;
    head.writeUInt16BE(b.length, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x81;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(b.length), 2);
  }
  return Buffer.concat([head, b]);
}

function journalTail(n) {
  try {
    const lines = fs.readFileSync(JOURNAL, "utf8").trim().split("\n");
    return lines.slice(-n);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------- bus

let onBroadcastHook = null;   // set once triggers exist (event triggers listen here)
function broadcast(evt, journal = true) {
  evt.ts = Date.now();
  const json = JSON.stringify(evt);
  // journal may be an OBJECT: the leaner event to persist instead of evt
  // (Dev Mode task.progress ships tool input live, but never to disk).
  const persistedJson = journal && journal !== true
    ? JSON.stringify({ ...journal, ts: evt.ts }) : json;
  if (journal) fs.appendFile(JOURNAL, persistedJson + "\n", () => {});
  const frame = wsFrame(json);
  for (const s of wsClients) s.write(frame);
  if (evt.type !== "world.pos") console.log("[oep] →", persistedJson);
  if (onBroadcastHook) { try { onBroadcastHook(evt); } catch (e) { console.error("[trigger] event hook", e && e.message); } }
}

// ---------------------------------------------------------------- office ops
// Standing work orders (jobs), the shared note board, and the calendar —
// plus the Director's heartbeat. One 30-second scheduler ticks everything.

const JOBS = path.join(STATE_DIR, "jobs.json");
const NOTES = path.join(STATE_DIR, "notes.json");
const CAL = path.join(STATE_DIR, "calendar.json");
const NOTES_MD = path.join(WORKSPACE, "notes.md");

function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}
// ---- 🧠 office memory (Hermes-style, token-lean) --------------------------
// Two layers, both PLAIN FILES the agents can read and grep themselves:
//   workspace/OFFICE.md        — shared knowledge about the owner/org
//   workspace/memory/<id>.md   — what each agent has learned, one bullet
//                                per fact, auto-distilled after real work
// Injection stays TINY: fresh sessions get only the last few bullets plus
// pointers — full recall is on-demand (Read/Grep), never preloaded.
const OFFICE_MD = path.join(WORKSPACE, "OFFICE.md");
const MEM_DIR = path.join(WORKSPACE, "memory");
fs.mkdirSync(MEM_DIR, { recursive: true });
const OFFICE_MD_DEFAULT =
  "# OFFICE.md — shared office knowledge\n\n" +
  "(The owner can edit this from the 🗂 NOTES tab. Every agent knows where this " +
  "file is and reads it only when it's relevant to the work. Write in any language.)\n\n" +
  "## About the owner\n- \n\n## Office rules\n- \n";
// English by default (this is a global product); agents may append in any
// language later. Also migrate the OLD Thai default in place: it's a single
// shared file regardless of UI language, so when it's still the untouched
// Thai template we replace it with the English one (never clobber real content).
const OFFICE_MD_OLD_TH =
  "# OFFICE.md — ข้อมูลกลางของออฟฟิศ\n\n" +
  "(เจ้าของแก้ไฟล์นี้ได้จากหน้า 🗂 NOTES — agents ทุกตัวรู้ว่าไฟล์นี้อยู่ที่ไหน " +
  "และจะเปิดอ่านเมื่อเกี่ยวข้องกับงานเท่านั้น)\n\n" +
  "## เกี่ยวกับเจ้าของ\n- \n\n## กฎของออฟฟิศ\n- \n";
if (!fs.existsSync(OFFICE_MD)) {
  fs.writeFileSync(OFFICE_MD, OFFICE_MD_DEFAULT);
} else {
  try {
    if (fs.readFileSync(OFFICE_MD, "utf8").trim() === OFFICE_MD_OLD_TH.trim())
      fs.writeFileSync(OFFICE_MD, OFFICE_MD_DEFAULT);
  } catch {}
}
// Migrate: an older OFFICE.md told agents to copy media into workspace/uploads
// ("the chat renderer only sees files in workspace") — that's been false since the
// chat renders media from ANY path. If the stale line is present, fix it in place.
try {
  let md = fs.readFileSync(OFFICE_MD, "utf8");
  if (/มองเห็นเฉพาะไฟล์ใน workspace|copy เข้า `workspace\/uploads\/` ก่อนเสมอ/.test(md)) {
    md = md.replace(
      /^- \*\*ส่งไฟล์ให้ CEO ในแชท[^\n]*$/m,
      "- **ส่งไฟล์ให้ CEO ในแชท (รูป/วิดีโอ/เสียง)**: แปะ full path ของไฟล์ในบรรทัดของมันเอง — ไฟล์อยู่ที่ไหนก็ได้บนเครื่อง (Desktop, Downloads, ไดรฟ์อื่น, โปรเจค, workspace ฯลฯ) ออฟฟิศ render ในแชทได้หมด **ไม่ต้อง copy เข้า workspace ก่อน** — ห้ามบอกแค่ที่อยู่หรือแปะลิงก์ดาวน์โหลด ให้ส่ง path ตรงๆ แล้วแชทจะแสดงให้เอง");
    fs.writeFileSync(OFFICE_MD, md);
  }
} catch {}

// 🔀 One-time cleanup: older versions SEEDED example workflows into
// workspace/workflows. Examples now live read-only in the bundle, so drop any
// stale workspace copies (id starts with "example-") to avoid duplicates. The
// user's own workflows (wf_* ids) are left untouched.
(function dropSeededExamples() {
  try {
    const dir = path.join(WORKSPACE, "workflows");
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".json")) continue;
      try {
        const w = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
        if (String(w.id || "").startsWith("example-")) fs.unlinkSync(path.join(dir, f));
      } catch {}
    }
  } catch {}
})();

// 🧹 Retire the short-lived "custom character" experiment: any agent left on
// avatar 0 (or with leftover tint colors) is moved back to a normal NPC sheet so
// it renders properly. One-time, idempotent.
(function dropCustomAvatars() {
  let changed = false;
  for (const id of Object.keys(reg.agents || {})) {
    const a = reg.agents[id];
    if (!a) continue;
    if (!(a.avatar >= 1 && a.avatar <= 12)) {
      let h = 0; for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) | 0;
      a.avatar = (Math.abs(h) % 12) + 1;
      changed = true;
    }
    if (a.skin || a.hair || a.suit) { delete a.skin; delete a.hair; delete a.suit; changed = true; }
  }
  if (changed) try { saveReg(); } catch {}
})();

// 🌐 Ship pre-translated UI caches: merge daemon/i18n-seed/<lang>.json into the
// runtime cache (daemon/i18n/) on startup, so the UI shows in the chosen
// language even with NO Gemini key. Runtime entries win (they may be newer or
// hand-edited); the bundled seed only fills the gaps.
(function seedI18n() {
  try {
    const seedDir = path.join(__dirname, "i18n-seed");
    const runDir = path.join(STATE_DIR, "i18n");
    if (!fs.existsSync(seedDir)) return;
    fs.mkdirSync(runDir, { recursive: true });
    for (const f of fs.readdirSync(seedDir)) {
      if (!f.endsWith(".json")) continue;
      let seed = {}, run = {};
      try { seed = JSON.parse(fs.readFileSync(path.join(seedDir, f), "utf8")); } catch {}
      try { run = JSON.parse(fs.readFileSync(path.join(runDir, f), "utf8")); } catch {}
      const out = path.join(runDir, f), tmp = out + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify({ ...seed, ...run }));
      fs.renameSync(tmp, out); // atomic — never leaves a half-written cache
    }
  } catch {}
})();

// Is a process with this image name running? Sync (~100ms) — used only on the
// rare editor-open fallback path, to grace OLD shells whose alive-flag was
// written once at boot and never refreshed.
function procAlive(name) {
  try {
    const { execFileSync } = require("child_process");
    if (process.platform === "win32")
      return execFileSync("tasklist", ["/FI", `IMAGENAME eq ${name}.exe`, "/NH"],
        { encoding: "utf8", timeout: 4000 }).toLowerCase().includes(name.toLowerCase());
    return execFileSync("pgrep", ["-f", name], { encoding: "utf8", timeout: 4000 }).trim().length > 0;
  } catch { return false; }
}

function memFile(agent) {
  return path.join(MEM_DIR, String(agent).replace(/[^\w-]/g, "_") + ".md");
}
function memTail(agent, n) {
  try {
    const lines = fs.readFileSync(memFile(agent), "utf8").split("\n")
      .filter((l) => l.trim().startsWith("- "));
    return lines.slice(-n);
  } catch { return []; }
}
function memAppend(agent, facts) {
  if (!facts || !facts.length) return;
  const file = memFile(agent);
  let cur = "";
  try { cur = fs.readFileSync(file, "utf8"); } catch {}
  const fresh = facts
    .map((f) => String(f).replace(/\s+/g, " ").trim().slice(0, 200))
    .filter((f) => f && !cur.includes(f));
  if (!fresh.length) return;
  if (!cur) cur = `# Memory of ${agent}\n\n`;
  fs.appendFileSync(file, fresh.map((f) => `- ${f}`).join("\n") + "\n");
  // Keep the retrieval index in step with the new facts (no-op until P1 init).
  try { if (retrievalOk) { retrieval.reindexFile("mem", path.basename(file, ".md"), file); retrieval.persist(); } } catch {}
  broadcast({ type: "memory.learned", agent, count: fresh.length }, false);
}

// ---- retrieval index (P1) -------------------------------------------------
// Relevance lookup over memory / project / owner / skill / meeting-archive, so
// agents can recall only what's relevant instead of dumping everything. Built
// from the office's own files on boot; fail-open (retrievalOk stays false on
// any error and every consumer falls back to today's behavior).
let retrievalOk = false;
const RETRIEVAL_INDEX = path.join(WORKSPACE, "index", "retrieval.json");
try {
  retrieval.init({
    indexFile: RETRIEVAL_INDEX,
    memDir: MEM_DIR,
    officeMd: OFFICE_MD,
    projectsDir: path.join(WORKSPACE, "projects"),
    meetingsDir: path.join(WORKSPACE, "meetings"),
    skills: reg.skills,
  });
  retrievalOk = true;
  console.log("[retrieval]", JSON.stringify(retrieval.stats()));
} catch (e) { console.error("[retrieval] init:", e.message); }

// The semantic tier rides alongside the word index: same documents, a vector
// each. Everything about it is best-effort — if the endpoint is missing or
// down, retrieval keeps working exactly as it did before it existed.
const SEMANTIC_CACHE = path.join(WORKSPACE, "index", "semantic.json");
function semanticConfigure() {
  const spec = reg.semantic || {};
  // The key is named, not stored twice: it comes from 🔗 CONNECT like every
  // other credential, so it is never duplicated into the retrieval settings.
  const key = spec.keyName ? (reg.apiKeys || {})[spec.keyName] || "" : "";
  const ok = semantic.configure({ ...spec, key }, SEMANTIC_CACHE);
  if (ok) semantic.load();
  return ok;
}
// Re-embed whatever changed. Debounced, because a burst of note edits should
// cost one pass, not one per line.
let semanticTimer = null;
function semanticSync(delay = 4000) {
  if (!retrievalOk || !semantic.ready()) return;
  clearTimeout(semanticTimer);
  semanticTimer = setTimeout(() => {
    semantic.indexDocs(retrieval.allDocs())
      .then((n) => { if (n) console.log("[semantic] embedded " + n + " document(s)"); })
      .catch((e) => console.error("[semantic]", e.message));
  }, delay);
  if (semanticTimer.unref) semanticTimer.unref();
}
try {
  if (semanticConfigure()) {
    console.log("[semantic]", JSON.stringify(semantic.stats()));
    semanticSync(8000);   // after boot settles, not during it
  }
} catch (e) { console.error("[semantic] init:", e.message); }
// Self-heal when the owner edits OFFICE.md outside the daemon.
try {
  fs.watchFile(OFFICE_MD, { interval: 5000 }, () => {
    if (!retrievalOk) return;
    try { retrieval.reindexFile("user", "OFFICE", OFFICE_MD); retrieval.persist(); } catch {}
  });
} catch {}

// ---- native skills (P3) ---------------------------------------------------
// Each agent's assigned skills are projected to workspace/agents/<id>/.claude/
// skills/*/SKILL.md and exposed to its sessions via --add-dir, so skill bodies
// disclose on demand instead of bloating every preamble. Flag-reversible:
// set reg.nativeSkills = false to fall back to inline injection.
const AGENTS_DIR = path.join(WORKSPACE, "agents");
try {
  if (reg.nativeSkills !== false) {
    const s = skillsSync.syncAll(AGENTS_DIR, reg.agents, reg.skills);
    console.log(`[skills] native sync: wrote ${s.wrote}, pruned ${s.pruned}`);
  }
} catch (e) { console.error("[skills] boot sync:", e.message); }
// The note every fresh session carries — pointers + a short tail, never the
// whole archive.
// Per-project memory (office-owned — NEVER written into the user's repo).
function projMemFile(projId) {
  return path.join(WORKSPACE, "projects", String(projId).replace(/[^\w-]/g, "_"), "MEMORY.md");
}
function projMemAppend(projId, facts) {
  if (!projId || !facts || !facts.length) return;
  const file = projMemFile(projId);
  let cur = ""; try { cur = fs.readFileSync(file, "utf8"); } catch {}
  const fresh = facts.map((f) => String(f).replace(/\s+/g, " ").trim().slice(0, 200))
    .filter((f) => f && !cur.includes(f));
  if (!fresh.length) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!cur) fs.writeFileSync(file, `# Project memory: ${projId}\n\n`);
  fs.appendFileSync(file, fresh.map((f) => `- ${f}`).join("\n") + "\n");
  try { if (retrievalOk) { retrieval.reindexFile("proj", path.basename(path.dirname(file)), file); retrieval.persist(); } } catch {}
}

// Strip prompt scaffolding (xml-ish tags, DELEGATE/PROJECT/SUB protocol words)
// so the retrieval query reflects the actual task, not the wrapper.
function cleanForQuery(text) {
  return String(text || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\b(DELEGATE|PROJECT|SUB|SPEAK|PROPOSAL)\s*:/gi, " ")
    .replace(/\s+/g, " ").trim().slice(0, 400);
}

// The Hermes step: inject the memory that's RELEVANT to this task (top-K across
// the agent's own memory, this project's memory, and owner facts) instead of
// dumping the last 8 bullets. Pointers stay so full recall is one Read/​/recall
// away. Fail-open: no index / flag off / no match → exactly the old last-8 dump.
// qvec: an already-embedded query, when the caller was somewhere it could
// await one. Absent, this is plain BM25 — which is what it always was.
function memoryNote(agent, taskText, projId, qvec) {
  const memRef = path.basename(memFile(agent), ".md");
  const header = `\n<office-memory>\n` +
    `Shared office knowledge: workspace/OFFICE.md (read it only when it concerns the work)\n` +
    `Your permanent memory notebook: workspace/memory/${memRef}.md ` +
    `— when you learn an important fact about the owner or the work that should survive this conversation, append a short "- ..." line yourself\n` +
    (projId ? `This project's memory: ${projMemFile(projId).replace(WORKSPACE + path.sep, "")}\n` : "") +
    `Search all past memory at GET /recall?q=<query> (skill: archive-search)\n`;
  let recall = "";
  const q = cleanForQuery(taskText);
  if (retrievalOk && reg.retrieval !== false && q) {
    try {
      const tiers = projId ? ["mem", "proj", "user"] : ["mem", "user"];
      const refs = { mem: memRef, user: true };
      if (projId) refs.proj = projId;
      const hits = retrieval.search(q, { tiers, refs, k: 6, qvec,
        boost: { proj: 1.3, mem: 1.2, user: 1.0 } });
      const lines = []; let used = 0;
      for (const h of hits) {
        const t = h.text.replace(/\s+/g, " ").trim();
        if (used + t.length > 1500) break;
        lines.push(`- ${t}`); used += t.length;
      }
      if (lines.length) recall = `Memory relevant to this task:\n${lines.join("\n")}\n`;
    } catch { /* fall through to the tail */ }
  }
  if (!recall) {
    const tail = memTail(agent, 8);
    if (tail.length) recall = `Your latest memory:\n${tail.join("\n")}\n`;
  }
  return header + recall + `</office-memory>\n`;
}

// ---- 📊 office stats: per-day run counts + spend, for the dashboard.
const STATS = path.join(STATE_DIR, "stats.json");
let stats = loadJson(STATS, {});
function statBump(field, agent, cost) {
  const day = new Date().toISOString().slice(0, 10);
  const d = (stats[day] = stats[day] || { runs: 0, done: 0, failed: 0, cost: 0, agents: {} });
  if (field) d[field] = (d[field] || 0) + 1;
  if (agent && field === "runs") d.agents[agent] = (d.agents[agent] || 0) + 1;
  if (cost) d.cost = Math.round((d.cost + cost) * 10000) / 10000;
  clearTimeout(statBump._t);
  statBump._t = setTimeout(() =>
    fs.writeFile(STATS, JSON.stringify(stats, null, 1), () => {}), 1500);
}

// Rough per-use cost ESTIMATES for the secondary tools (USD). Unlike Claude,
// these APIs don't return a real cost, so the dashboard labels them "≈". Tune
// freely — public pricing moves. (One place to edit.)
const COST_RATES = {
  gemini_tts_per_char:    0.000016,  // Gemini 2.5 Flash TTS, per input char
  gemini_image_each:      0.039,     // Gemini 2.5 Flash image, per image
  gemini_i18n_per_char:   0.0000004, // flash-latest translate, per char (tiny)
  gemini_transcribe_each: 0.002,     // Gemini STT fallback, per clip (~30s)
  openai_whisper_each:    0.003,     // OpenAI Whisper, per clip (~30s @ $0.006/min)
  openai_image_each:      0.04,      // OpenAI image, per image
  gemini_video_each:      0.70,      // Gemini Omni, per 10 s clip — an order of magnitude
                                     // above everything else here, which is why
                                     // the Studio says the price before you press
};
// Add an ESTIMATED secondary-tool spend under stats[day].aux[provider].
function auxCost(provider, usd) {
  if (!usd || usd <= 0) return;
  const day = new Date().toISOString().slice(0, 10);
  const d = (stats[day] = stats[day] || { runs: 0, done: 0, failed: 0, cost: 0, agents: {} });
  d.aux = d.aux || { gemini: 0, openai: 0 };
  d.aux[provider] = Math.round(((d.aux[provider] || 0) + usd) * 1e6) / 1e6;
  clearTimeout(statBump._t);
  statBump._t = setTimeout(() =>
    fs.writeFile(STATS, JSON.stringify(stats, null, 1), () => {}), 1500);
}

// Swapped-in brains don't return a real bill, so estimate from token usage. Rough
// public $/1M [input, output]; tune freely. (openrouter/nvidia vary by model — rough.)
const BRAIN_PRICES = {
  glm: [0.6, 2.2], deepseek: [0.28, 1.1], qwen: [0.4, 1.2], minimax: [0.3, 1.2],
  openai: [2.5, 10], gemini: [0.15, 0.6], openrouter: [1, 3], nvidia: [0, 0],
  codex: [1.25, 10],   // 🧑‍💻 Codex runs on the owner's OpenAI plan or key — an estimate, labelled as one
};
// Accumulate a swapped-in brain's token spend under stats[day].brains[provider].
function brainBump(provider, inTok, outTok, agent, projId) {
  if (!provider || provider === "claude") return;
  {
    const pr0 = BRAIN_PRICES[provider] || [0, 0];
    const est = (inTok || 0) / 1e6 * pr0[0] + (outTok || 0) / 1e6 * pr0[1];
    if (est > 0 && typeof budget !== "undefined") budget.attribute(agent, projId, est);
  }
  const day = new Date().toISOString().slice(0, 10);
  const d = (stats[day] = stats[day] || { runs: 0, done: 0, failed: 0, cost: 0, agents: {} });
  d.brains = d.brains || {};
  const b = (d.brains[provider] = d.brains[provider] || { in: 0, out: 0, cost: 0, runs: 0 });
  b.in += inTok || 0; b.out += outTok || 0; b.runs += 1;
  const pr = BRAIN_PRICES[provider] || [0, 0];
  b.cost = Math.round((b.cost + (inTok || 0) / 1e6 * pr[0] + (outTok || 0) / 1e6 * pr[1]) * 1e6) / 1e6;
  clearTimeout(statBump._t);
  statBump._t = setTimeout(() =>
    fs.writeFile(STATS, JSON.stringify(stats, null, 1), () => {}), 1500);
}

let jobs = loadJson(JOBS, []);    // {id, agent, prompt, mode, at, time, daily, everyMin, enabled, lastRun, lastDay, done, sessionKey, running}
// Job ids used to be "j" + Date.now(), which is only unique if nothing ever
// creates two jobs in the same millisecond. A plugin queueing a meeting's action
// items did exactly that and got DUPLICATE ids — and since /jobs/update finds a
// job with jobs.find(), each "create it, then disable it" disabled the first
// twin and left the second enabled. Two of those fired work that was explicitly
// meant to sit and wait for a human (issue #50).
//
// The counter starts above the largest id already on disk, so an id that
// jobs.json still holds can never be handed out again after a restart.
let jobSeqMs = 0, jobSeq = 0;
function nextJobId() {
  const now = Date.now();
  if (now !== jobSeqMs) { jobSeqMs = now; jobSeq = 0; }  // fresh ms, fresh run
  // Keep the millisecond in the id (readable, and it still sorts), but never
  // hand back one that already exists — from this run or a previous one.
  let id;
  do { id = "j" + now + (jobSeq ? "-" + jobSeq : ""); jobSeq++; }
  while (jobs.some((j) => j && j.id === id));
  return id;
}
let notes = loadJson(NOTES, []);  // {id, who, text, ts}
// 📅 The calendar is a module now (v1.4): recurrence, all-day events, ICS in/out,
// reminders per occurrence. calendar.json on disk is the same file it always was.
const calendar = require("./calendar")({
  file: CAL, broadcast, log: (m) => console.log(m),
  remind: (ev, occ) => {
    broadcast({ type: "reminder", agent: "main", text: ev.title, at: occ.at });
    try { notify.send({ kind: "reminder", title: "📅 " + ev.title, body: new Date(occ.at).toLocaleString() + (occ.minutes ? ` · in ${occ.minutes} min` : ""), link: "calendar:" + ev.id, agent: ev.agent || undefined }); } catch {}
    runClaude("main",
      `Remind the CEO right now about this appointment: "${ev.title}" at ` +
      `${new Date(occ.at).toLocaleString()} (in about ${Math.max(1, occ.minutes)} minutes)` +
      (ev.notes ? `. Notes: ${String(ev.notes).slice(0, 300)}` : "") +
      `. Write a short, friendly reminder of 1–2 sentences, in the office language.` + officeLangNote(),
      { noSub: true, logPrompt: `🔔 Reminder: ${ev.title}` });
  },
});
// Clean up one-shot jobs that already fired (no `running` survives a restart) —
// run-now or one-time scheduled orders have nothing left to do, so they should
// not linger as dead, uneditable rows.
{
  const _n = jobs.length;
  jobs = jobs.filter((j) => {
    const oneShot = j.mode === "now" || (j.mode === "at" && !j.daily);
    return !(oneShot && (j.lastRun || j.done));
  }).map((j) => { delete j.running; return j; });
  if (jobs.length !== _n) fs.writeFileSync(JOBS, JSON.stringify(jobs, null, 2));
}
const saveJobs = () => fs.writeFileSync(JOBS, JSON.stringify(jobs, null, 2));

// The note board lives twice: notes.json for the UI, notes.md inside the
// agents' workspace so they can READ it and APPEND bullets themselves.
let writingNotesMd = false;
function saveNotes() {
  fs.writeFileSync(NOTES, JSON.stringify(notes, null, 2));
  writingNotesMd = true;
  const md = "# Office Notes — the shared note board\n" +
    "(agents: you may read this, and append a line \"- text\" to leave a note for the CEO)\n\n" +
    notes.map((n) => `- ${n.text}`).join("\n") + "\n";
  fs.writeFileSync(NOTES_MD, md);
  setTimeout(() => { writingNotesMd = false; }, 1500);
  broadcast({ type: "notes.changed", count: notes.length }, false);
}
if (!fs.existsSync(NOTES_MD)) saveNotes();
fs.watchFile(NOTES_MD, { interval: 3000 }, () => {
  if (writingNotesMd) return;
  // An agent edited the board: bullet lines become the new truth.
  try {
    const lines = fs.readFileSync(NOTES_MD, "utf8").split("\n")
      .map((l) => l.match(/^\s*[-*]\s+(.+)$/)).filter(Boolean).map((m) => m[1].trim());
    notes = lines.map((text) => {
      const old = notes.find((n) => n.text === text);
      return old || { id: "n" + Date.now() + Math.floor(Math.random() * 999),
        who: "agent", text, ts: Date.now() };
    });
    fs.writeFileSync(NOTES, JSON.stringify(notes, null, 2));
    broadcast({ type: "notes.changed", count: notes.length, by: "agent" });
  } catch {}
});

// ---- 📁 projects: real workspaces agents (and you) actually work in.
// A project = name + directory. Agents run with cwd there when a thread is
// bound to it; you can pop a terminal (claude -c) in it yourself, and the
// daemon detects whether that window is still open via a marker the
// launcher bakes into the process command line.

const PROJECTS_FILE = path.join(STATE_DIR, "projects.json");
let projects = loadJson(PROJECTS_FILE, []);  // {id, name, dir, ts, created}
// Migration: entries from before the `created` flag all came from the
// create flow (browse-registering didn't exist yet) — they're ours.
let migrated = false;
for (const p of projects) if (p.created === undefined) { p.created = true; migrated = true; }
const saveProjects = () => fs.writeFileSync(PROJECTS_FILE, JSON.stringify(projects, null, 2));
if (migrated) saveProjects();
let projWin = {};           // project id -> visible (true) / hidden (false)
const projRuns = {};        // project id -> active AI run count
const projAgents = {};      // project id -> {agentId: run count} (who's working)
const projChildren = {};    // project id -> Set<ChildProcess> (so the owner can stop the work and take over)
const runChildren = new Map();  // task id -> { child, agent } — cancel a running task mid-flight
function agentRunning(agent) { for (const v of runChildren.values()) if (v.agent === agent) return true; return false; }
// 🧠 Local-model slot gate: at most N concurrent spawns on LM Studio (default 4;
// reg.providerConfig.lmstudio.maxConcurrent or LMSTUDIO_MAX_CONCURRENT). Eight
// delegates each opening with a ~60k-token prompt overran the shared KV cache on
// 25 Sep (36× "failed to decode, ret = 1") — the daemon only throttled scheduled
// jobs. Extra runs queue, say so in their session log, and start as slots free.
const localSlots = localslots.createSlots({ getReg: () => reg });

// ⏸ Paused work — tasks interrupted by a TEMPORARY limit (rate/usage/overload) or by a
// daemon restart, kept so the office RESUMES them instead of silently dropping the work.
// Keyed by the agent's thread key (one paused entry per thread). Persisted so a restart
// can pick up where it left off. Entry: { agent, prompt, project, key, ts, tries, state }
// state: "active" = running right now (so a restart knows it was mid-task) · "paused" =
// waiting for the cooldown to elapse, then auto-resumed on its own --resume thread.
const PAUSED_FILE = path.join(STATE_DIR, "paused.json");
let pausedWork = loadJson(PAUSED_FILE, []);
let _pausedTimer = null;
function savePaused() {
  if (_pausedTimer) return;
  _pausedTimer = setTimeout(() => { _pausedTimer = null;
    try { fs.writeFileSync(PAUSED_FILE, JSON.stringify(pausedWork)); } catch {} }, 400);
}
function pauseFind(key) { return pausedWork.find((w) => w.key === key); }
function pauseClear(key) {
  const n = pausedWork.length;
  pausedWork = pausedWork.filter((w) => w.key !== key);
  if (pausedWork.length !== n) savePaused();
}
// Mark a resumable task as ACTIVE (running now). Survives a restart as "was mid-task".
function pauseActive(agent, prompt, project, key, tries) {
  if (!key) return;
  const w = pauseFind(key);
  if (w) { w.state = "active"; w.agent = agent; w.prompt = prompt; w.project = project; w.tries = tries || 0; }
  else pausedWork.push({ agent, prompt, project, key, ts: Date.now(), tries: tries || 0, state: "active" });
  savePaused();
}
// A temporary limit hit the task → leave it PAUSED for the resume tick (with backoff).
function pausePause(agent, prompt, project, key) {
  if (!key) return;
  const w = pauseFind(key);
  if (w) { w.state = "paused"; w.ts = Date.now(); }
  else pausedWork.push({ agent, prompt, project, key, ts: Date.now(), tries: 0, state: "paused" });
  savePaused();
}
// Boot: anything left "active" was killed mid-task by the restart — treat it as paused
// so the resume tick continues it. (Clear stuck-active for the CEO/non-agents defensively.)
(function reclaimPausedOnBoot() {
  let changed = false;
  for (const w of pausedWork) if (w.state === "active") { w.state = "paused"; w.ts = 0; changed = true; }
  if (changed) savePaused();
})();
const WINPROJ = path.join(__dirname, "winproj.ps1");
const MACPROJ = path.join(__dirname, "macproj.sh");
const LIVEVIEW = path.join(__dirname, "liveview.ps1");

// Cheap cached probe for `zenity` on PATH. Only meaningful on Linux; used by
// the /platform endpoint's nativePick hint. Synchronous so the endpoint can
// stay a plain JSON write — the result is memoized after the first call.
let _zenityCache = null;
function canZenity() {
  if (process.platform !== "linux") return false;
  if (_zenityCache !== null) return _zenityCache;
  try {
    // `command -v` is POSIX and always available in sh; throws when zenity
    // is not on PATH — that's the "not installed" case.
    require("child_process").execFileSync("sh", ["-c", "command -v zenity"],
      { stdio: "ignore" });
    _zenityCache = true;
  } catch {
    _zenityCache = false;
  }
  return _zenityCache;
}

function winproj(action, id, cb) {
  // Cross-platform project-window show/hide/stop/sweep.
  // Windows: PowerShell helper (winproj.ps1) walks the win32 window tree.
  // macOS:   AppleScript helper (macproj.sh) walks Terminal.app tabs.
  // Linux:   no window tracking (projects open in user's terminal of choice).
  if (process.platform === "win32") {
    const { execFile } = require("child_process");
    execFile("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass",
      "-File", WINPROJ, action, String(id || "")],
      { timeout: 20000, windowsHide: true }, (e, out) => cb && cb(e, out));
  } else if (process.platform === "darwin") {
    const { execFile } = require("child_process");
    execFile("/bin/bash", [MACPROJ, action, String(id || "")],
      { timeout: 20000 }, (e, out) => cb && cb(e, out));
  } else {
    if (cb) cb(null, "");
  }
}

function projectDir(id) {
  const p = projects.find((x) => x.id === id);
  return p ? p.dir : null;
}

// ~/.claude.json is where the Claude Code CLI keeps its first-run state. We read
// it in two places (onboarding + per-project trust); a never-logged-in user has
// no such file at all, so tolerate a missing/corrupt file by starting fresh
// instead of throwing (the old JSON.parse-inside-try silently no-op'd, leaving
// the very stalls these helpers exist to prevent).
function claudeJsonPath() { return path.join(require("os").homedir(), ".claude.json"); }
function readClaudeJson() {
  try { return JSON.parse(fs.readFileSync(claudeJsonPath(), "utf8")) || {}; }
  catch { return {}; }
}

// The CLI is our agent runtime for EVERY brain — GLM/DeepSeek/Qwen included; only
// the model behind it changes (providers.js). But it stalls on its interactive
// first-run wizard until ~/.claude.json marks onboarding done. A user who never
// logged into Claude has no such file, so every headless `claude -p` spawn — even
// one routed to GLM via ANTHROPIC_AUTH_TOKEN — hangs on a prompt it can't show,
// dying BEFORE it ever reaches the third-party model. Seeding this one flag lets a
// pure third-party-brain user (zero Anthropic account) run agents. It's exactly the
// flag the wizard sets on completion; we never downgrade an existing value.
function ensureOnboarded() {
  try {
    const j = readClaudeJson();
    if (j.hasCompletedOnboarding === true) return;
    j.hasCompletedOnboarding = true;
    fs.writeFileSync(claudeJsonPath(), JSON.stringify(j, null, 2));
    console.log("[claude] seeded hasCompletedOnboarding — skip first-run wizard");
  } catch (e) { console.error("[claude] onboarding seed failed:", e && e.message); }
}

// Headless claude in an untrusted folder stalls on the trust dialog it can
// never show. Pre-trust project dirs in ~/.claude.json (same flag the
// interactive "Yes, I trust this folder" sets). Creates the file if absent.
//
// Issue #39 — but NOT unconditionally: a folder that ships its own command hooks
// would execute them at session start, outside the Security Center. Those need the
// owner's word first, once per exact setup (see projecttrust.js). Returns TRUE when
// the folder is trusted and a session may open in it, FALSE while it waits on the
// owner. A folder with no hooks is trusted silently, exactly as before.
const trustKey = (dir) =>
  String(dir).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const pendingTrust = new Map();   // trustKey → { id, dir, hash, hooks, scripts, queue[] }

function ensureTrusted(dir, ctx) {
  const fp = projtrust.fingerprint(dir);
  if (fp.hash && (reg.projectTrust || {})[trustKey(dir)] !== fp.hash) {
    askTrust(dir, fp, ctx);
    return false;
  }
  try {
    const file = claudeJsonPath();
    const j = readClaudeJson();
    j.projects = j.projects || {};
    const key = String(dir).replace(/\\/g, "/").replace(/\/+$/, "");
    const cur = j.projects[key] || {};
    if (cur.hasTrustDialogAccepted === true) return true;
    j.projects[key] = { ...cur, hasTrustDialogAccepted: true };
    fs.writeFileSync(file, JSON.stringify(j, null, 2));
    console.log("[proj] pre-trusted", key);
  } catch (e) { console.error("[proj] trust", e.message); }
  return true;
}

// Put the exact commands in front of the owner and hold the work. One card per
// folder+fingerprint — a second run into the same project joins the same card
// instead of stacking another. The card stays until it's answered (unlike a tool
// prompt, nothing is mid-flight waiting on a 50s timer).
function askTrust(dir, fp, ctx) {
  const key = trustKey(dir);
  const pend = pendingTrust.get(key);
  if (pend && pend.hash === fp.hash) return pend;
  // Name it the way the owner knows it. At REGISTRATION time the project isn't in
  // the list yet, so the caller's name is the only one there is.
  const proj = projects.find((p) => trustKey(p.dir) === key) ||
    (ctx && ctx.project && projects.find((p) => p.id === ctx.project)) || null;
  const known = !!(reg.projectTrust || {})[key];   // approved before → this is a CHANGE
  const rec = { id: "tr" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    dir, hash: fp.hash, hooks: fp.hooks, scripts: fp.scripts,
    project: (proj && proj.name) || (ctx && ctx.name) || path.basename(dir), changed: known,
    // The folder changed while a card was already up: the old card is void, but
    // the work parked on it must move to the new one, not be stranded.
    queue: pend ? pend.queue : [] };
  if (pend) broadcast({ type: "trust.withdrawn", trust: pend.id, project: pend.project });
  pendingTrust.set(key, rec);
  broadcast({ type: "trust.requested", trust: rec.id, dir, project: rec.project,
    changed: known, agent: (ctx && ctx.agent) || undefined,
    hooks: fp.hooks, scripts: fp.scripts.map((s) => ({ rel: s.rel, outside: s.outside })) });
  approvals.ask({ kind: "project-trust", ref: rec.id, agent: (ctx && ctx.agent) || "",
    title: (known ? `Project “${rec.project}” changed its own hooks` : `Project “${rec.project}” ships its own hooks`),
    detail: "Commands that would run the moment a session opens there:" + N_LITERAL +
      fp.hooks.map((h) => "  " + h).join(N_LITERAL) + N_LITERAL + "Work in that project is parked until you answer.",
    meta: { dir, project: rec.project } });
  console.log("[proj] trust HELD", key, fp.hooks.length, "hook(s)");
  return rec;
}

// Owner's answer. allow → remember THIS fingerprint (a later edit re-asks) and
// release everything that was waiting on the folder; deny → drop the waiting work
// and say so, rather than leaving it queued forever.
function resolveTrust(id, allow) {
  let key = null;
  for (const [k, v] of pendingTrust) if (v.id === id) { key = k; break; }
  if (key === null) return false;
  const rec = pendingTrust.get(key);
  pendingTrust.delete(key);
  { const ap = approvals.byRef("project-trust", id); if (ap) approvals.respond(ap.id, allow ? "allow" : "deny", { by: "ui" }); }
  if (allow) {
    reg.projectTrust = reg.projectTrust || {};
    reg.projectTrust[key] = rec.hash;
    saveReg();
    ensureTrusted(rec.dir);
    broadcast({ type: "trust.approved", trust: id, project: rec.project, dir: rec.dir });
    for (const fn of rec.queue) { try { fn(); } catch (e) { console.error("[proj] trust resume", e.message); } }
  } else {
    broadcast({ type: "trust.denied", trust: id, project: rec.project, dir: rec.dir });
    for (const fn of rec.queue) { try { fn(null); } catch {} }
  }
  return true;
}

// Park a run until the folder is trusted. `fn(ok)` is called with no argument on
// approval (re-run it) and with null on denial (tell whoever was waiting).
function waitForTrust(dir, fn) {
  const rec = pendingTrust.get(trustKey(dir));
  if (rec) rec.queue.push(fn);
}

// Mentioning a registered project by name in chat binds the thread to it:
// the agent runs INSIDE that directory and the project lights up 🤖.
// Matching is forgiving: case- and space-insensitive.
function projectFromPrompt(prompt) {
  // Auto-route into a project only when its name appears clearly in the task —
  // and don't get dragged in by a coincidental substring (e.g. a task "build a
  // web scraper" must NOT enter a project named "web"). For Latin/ASCII names we
  // require a WHOLE-WORD match; Thai/CJK has no word boundaries, so we fall back
  // to a squashed substring there. Min length 4, and only when EXACTLY one
  // project matches. Deliberate routing uses the Director's `@ <project>`.
  const text = String(prompt);
  const lower = text.toLowerCase();
  const squash = (s) => String(s).toLowerCase().replace(/\s+/g, "");
  const sqText = squash(text);
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const hits = projects.filter((p) => {
    const nm = p.name || "";
    if (nm.length < 4) return false;
    if (/^[\x00-\x7f]+$/.test(nm)) {   // Latin/ASCII name → whole-word match
      try { return new RegExp("(^|[^a-z0-9])" + esc(nm.toLowerCase()) + "($|[^a-z0-9])", "i").test(lower); }
      catch { return false; }
    }
    return sqText.includes(squash(nm));  // Thai/CJK → boundary-less substring
  });
  return hits.length === 1 ? hits[0].id : null;
}

// Project by display name (the Director's `@ <project>` routing).
function projectByName(name) {
  const n = String(name || "").trim().toLowerCase();
  const p = projects.find((x) => x.name.toLowerCase() === n);
  return p ? p.id : null;
}

// Create/register a project — the ONE path everything uses (HTTP API and
// the Director's PROJECT: protocol line). Throws readable Thai errors.
function createProject(name, place, pathArg) {
  name = String(name || "").trim().slice(0, 60);
  if (!name) throw new Error("no name");
  let dir = String(pathArg || "").trim();
  if (!dir && place && reg.places[place]) dir = path.join(reg.places[place], name);
  if (!dir) throw new Error("need place or path");
  if (process.platform === "win32") {
    dir = dir.replace(/\//g, "\\");
  }
  // Separator-proof normalization for every duplicate check.
  const norm = (s) => {
    if (process.platform === "win32") {
      return String(s).replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
    }
    return String(s).replace(/\/+$/, "").toLowerCase();
  };
  if (projects.some((x) => norm(x.dir) === norm(dir)))
    throw new Error("this project is already registered (same path)");
  if (projects.some((x) => x.name.toLowerCase() === name.toLowerCase()))
    throw new Error("a project with this name already exists — not registering it twice");
  if (Object.values(reg.places).some((f) => norm(f) === norm(dir)))
    throw new Error("this path is a place's own folder — a project must be a subfolder inside it");
  const existed = fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true });
  // Registering an EXISTING folder is the moment consent is really being asked for
  // (a folder we just created can't ship hooks). If it carries any, the card goes up
  // now, while the owner is looking at the screen — registration itself still
  // succeeds; it's the first session inside it that waits.
  ensureTrusted(dir, { name });
  // Only folders WE created may ever be disk-deleted from the UI.
  const proj = { id: "p" + Date.now(), name, dir, ts: Date.now(), created: !existed };
  projects.push(proj);
  saveProjects();
  broadcast({ type: "projects.changed" }, false);
  return proj;
}

// claude keeps sessions under ~/.claude/projects/<path-as-dashes>/*.jsonl.
function claudeSessionDir(dir) {
  return path.join(require("os").homedir(), ".claude", "projects",
    String(dir).replace(/[^a-zA-Z0-9]/g, "-"));
}
// Newest session id — `claude -c` ignores headless-born sessions, so the
// open button resumes the latest sid EXPLICITLY (proven to work).
function newestSid(dir) {
  try {
    const p = claudeSessionDir(dir);
    const files = fs.readdirSync(p).filter((f) => f.endsWith(".jsonl"))
      .map((f) => ({ f, t: fs.statSync(path.join(p, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    return files.length ? files[0].f.replace(/\.jsonl$/, "") : null;
  } catch { return null; }
}

// Windows Terminal renders Thai beautifully — use it when available.
// Invoke by ABSOLUTE path: a hidden-started daemon can lack LOCALAPPDATA
// and even the WindowsApps PATH entry, which silently forced the conhost
// fallback before.
const WT_EXE = path.join(require("os").homedir(),
  "AppData", "Local", "Microsoft", "WindowsApps", "wt.exe");
// App-execution aliases stat() as EACCES (existsSync = false even though
// the file is right there) — detect via the directory listing instead.
const HAS_WT = (() => {
  try { return fs.readdirSync(path.dirname(WT_EXE)).includes("wt.exe"); }
  catch { return false; }
})();

// Terminal liveness + visibility: every project window carries a
// BAGIDEA_PROJ_<id> marker; winproj.ps1 sweeps them (1 = visible window,
// 0 = running hidden in the background).
function sweepProjects() {
  winproj("sweep", "", (e, out) => {
    const next = {};
    for (const line of String(out || "").split("\n")) {
      const m = line.trim().match(/^([\w-]+)\s+([01])$/);
      if (m) next[m[1]] = m[2] === "1";
    }
    const changed = JSON.stringify(next) !== JSON.stringify(projWin);
    projWin = next;
    if (changed) broadcast({ type: "projects.changed" }, false);
  });
}

// Every agent knows the project map — say a project's name in chat and
// they work its real directory, full authority, summary on finish.
function projectNote() {
  const codexNote = typeof codex !== "undefined" ? codex.agentNote() : "";
  if (!projects.length && !Object.keys(reg.places).length &&
      !Object.keys(reg.apiKeys || {}).length && !featuresMap().image && !codexNote) return "";
  const keysLine = Object.keys(reg.apiKeys || {}).length
    ? `\nAPI keys already set in your environment (usable right away): ${Object.keys(reg.apiKeys).join(", ")}`
    : "";
  const sysTools = (featuresMap().image || codexNote) ? `
Office-wide tools (call them from Bash):` + (featuresMap().image ? `
- 🖼 Generate an image: curl -s -X POST http://127.0.0.1:8787/gen/image -H "content-type: application/json" -d "{\\"prompt\\":\\"<english prompt>\\"}"
  → returns {"path": "..."} — put that path in your reply and the owner's chat shows the picture.
- ✏️ Edit an existing image: curl -s -X POST http://127.0.0.1:8787/gen/image/edit -H "content-type: application/json" -d "{\\"url\\":\\"/uploads/<file>.png\\",\\"prompt\\":\\"<english instruction>\\"}"
  → a new file; the original is kept, so you can iterate.
  (🎬 video lives in the Media Studio — the owner runs it there; it is billed per clip)` : "") + codexNote : "";
  // Cap to the 12 most-recent projects so the note stays bounded as they pile up
  // (the full list is always one GET /registry away).
  const recent = projects.slice(-12);
  const more = projects.length > recent.length ? `\n(…${projects.length - recent.length} more — see them all at GET /registry)` : "";
  const list = (recent.map((p) => `- ${p.name} → ${p.dir}`).join("\n") || "(none)") + more;
  const places = Object.entries(reg.places)
    .map(([n, f]) => `- "${n}" → ${f}`).join("\n") || "(none)";
  return `

<office-projects>
Projects registered in the office:
${list}
Places where projects live (short names):
${places}
When the owner refers to one of these projects, work directly on the files at its path, right away —
you have full authority over the work you were given; when done, summarize the result clearly for
whoever ordered it.
Important: always check the list above first — an existing project must NOT be registered again, and a
place's folder must not be used directly as a project path (the office refuses it).
Absolutely never: remove or unregister a project (the API's remove/removeDisk) unless the owner
explicitly asks.
Any testing (a website, say) goes through a background method first (curl / headless / a script);
do not open windows that disturb the owner. If opening one is truly unavoidable, run the command
plainly and the Security Center will ask the owner to allow it.
Iron rule: every server or process you start for testing (dev server, next start, …) must be shut
down before you finish — never leave a process running on the owner's machine.${keysLine}${sysTools}${
  (typeof plugins !== "undefined" && plugins.agentNote()) || ""}
</office-projects>`;
}

function projectStatus() {
  return projects.map((p) => ({ ...p,
    open: p.id in projWin, visible: !!projWin[p.id],
    ai: (projRuns[p.id] || 0) > 0,
    agents: Object.keys(projAgents[p.id] || {}) }));
}

// Serious window watching: sweep every 5s, plus on every /projects read.
setInterval(sweepProjects, 5000);

// ---- job runner: per-agent queue + a global cap so the machine breathes.
const agentBusy = new Set();
const jobQueue = [];
function dispatchJob(job) {
  // Office-wide concurrency for SCHEDULED jobs so the machine breathes. One agent's
  // limit shouldn't wedge the whole queue behind a cap of two — bump the default and
  // let it be tuned (reg.maxJobs); eco mode keeps it to a single lane.
  const jobCap = reg.ecoMode ? 1 : Math.max(1, reg.maxJobs || 3);
  if (agentBusy.has(job.agent) || agentBusy.size >= jobCap) {
    if (!jobQueue.includes(job)) jobQueue.push(job);
    return;
  }
  agentBusy.add(job.agent);
  job.lastRun = Date.now();
  job.running = true;  // drives the "กำลังทำงาน" state in the UI
  saveJobs();
  broadcast({ type: "job.started", agent: job.agent, title: job.prompt.slice(0, 60), job: job.id });
  broadcast({ type: "jobs.changed" }, false);
  // 📋 The board shows a fired job as a card in "doing" (one card per job; a
  // repeating job's card comes back to doing on every run).
  let jobCard = null;
  try {
    jobCard = tasks.bySource("job", job.id);
    if (jobCard) tasks.move(jobCard.id, "doing");
    else jobCard = tasks.create({ title: "🔁 " + job.prompt.slice(0, 120), detail: job.prompt, kind: "job", owner: job.agent, status: "doing", source: { kind: "job", ref: job.id } });
  } catch (e) { console.error("[tasks] job card", e && e.message); }
  // A repeating order (every-N, or a daily time) stays; a one-shot (run-now or a
  // one-time scheduled time) has nothing left to do once it finishes — so it's
  // removed instead of lingering as a dead, uneditable row.
  const oneShot = job.mode === "now" || (job.mode === "at" && !job.daily);
  // A fired job is an ORDER, run exactly like one the owner just typed: the
  // Director gets the DELEGATE protocol AND a parser on the way out (without it
  // his DELEGATE lines were printed as prose and nothing was ever dispatched —
  // the office answered the schedule and went quiet), and 🤖 AUTO rides the turn
  // so work that isn't finished opens its own next turn. See daemon/joborder.js.
  const director = joborder.isDirectorJob(job.agent);
  const keyRef = { key: job.sessionKey || "" }, dele = { hit: false };
  const text = joborder.jobPrompt(job.prompt, {
    director, directorNote: director ? directorNote() : "", autoNote: autoNote() });
  runClaude(job.agent, text, {
    session: job.sessionKey || "new",
    logPrompt: "📋 [scheduled job] " + job.prompt,
    // Built at filter time, not now: a first firing has no thread yet, and the
    // report-back must resume the thread this job actually ran on (onEntry has
    // filled keyRef by then) so the Director answers with his own order in view.
    filterText: (t) => stripStatus(
      director ? makeDelegateFilter(0, keyRef.key || undefined,
        () => { dele.hit = true; })(t) : t),
    onEntry: (key) => {
      job.sessionKey = key; keyRef.key = key;
      autoRounds.delete(key);   // each firing is a fresh chain, not a continuation
      saveJobs();
    },
    // The lane frees when this turn ends — a hand-off or an AUTO chain can outlive
    // it, and holding the slot open would wedge every other scheduled job behind it.
    onDone: autoContinue(job.agent, undefined, keyRef, (out, ok) => {
      agentBusy.delete(job.agent);
      job.running = false;
      if (jobCard) { try { if (oneShot || ok) tasks.move(jobCard.id, "done"); else tasks.move(jobCard.id, "waiting"); if (oneShot) tasks.remove(jobCard.id); } catch {} }
      if (oneShot) jobs = jobs.filter((j) => j.id !== job.id);
      saveJobs();
      broadcast({ type: "jobs.changed" }, false);
      const next = jobQueue.shift();
      if (next) dispatchJob(next);
    }, director, dele),
  });
}

// One place a standing order is born — the route and ctx.schedule() for plugins.
function createJob(p) {
  if (!p.agent || !reg.agents[p.agent] || p.agent === "ceo") throw new Error("bad agent");
  if (!p.prompt) throw new Error("no prompt");
  const job = {
    id: nextJobId(),
    agent: p.agent,
    prompt: String(p.prompt).slice(0, 4000),
    mode: ["now", "at", "every"].includes(p.mode) ? p.mode : "now",
    at: Number(p.at) || 0,
    time: String(p.time || "").slice(0, 5),
    daily: !!p.daily,
    everyMin: Math.max(5, Number(p.everyMin) || 10),  // floor: 5 min
    // Honour a caller that asks for a job to land switched OFF. This is the
    // only way to queue work that waits for a human to approve it, and it
    // used to be impossible: the field was hardcoded true.
    enabled: p.enabled === false ? false : true,
    created: Date.now(),
  };
  jobs.push(job);
  saveJobs();
  if (!job.enabled) approvals.ask({ kind: "job", ref: job.id, agent: job.agent,
    title: `Job for ${(reg.agents[job.agent] || {}).name || job.agent}: ${job.prompt.slice(0, 80)}`,
    detail: job.prompt });
  // ...and don't fire a "now" job that was created disabled. dispatchJob()
  // itself never consults .enabled — only the scheduler's jobDue() does,
  // and that never looks at mode:"now" — so this is the only gate there is.
  if (job.mode === "now" && job.enabled) dispatchJob(job);
  return job;
}

// 📦 The plugin library on disk (daemon/plugin-library/<id>/plugin.json).
function pluginLibrary() {
  const root = path.join(__dirname, "plugin-library");
  const out = [];
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()); } catch { return out; }
  const installed = new Set(plugins.list().map((p) => p.id));
  for (const e of entries) {
    try {
      const man = JSON.parse(fs.readFileSync(path.join(root, e.name, "plugin.json"), "utf8"));
      out.push({ id: man.id || e.name, name: man.name, version: man.version, description: man.description, commands: (man.commands || []).length,
        panel: !!man.panel, library: man.library || {}, installed: installed.has(man.id || e.name) || fs.existsSync(path.join(__dirname, "..", "plugins", man.id || e.name)), dir: path.join(root, e.name) });
    } catch (err) { console.error("[library] bad manifest " + e.name + ": " + err.message); }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
// 👥 Team templates on disk (daemon/teams/<id>.json).
function teamTemplates() {
  const root = path.join(__dirname, "teams");
  const out = [];
  try {
    for (const f of fs.readdirSync(root).filter((x) => x.endsWith(".json"))) {
      try { const t = JSON.parse(fs.readFileSync(path.join(root, f), "utf8")); if (t && t.id && Array.isArray(t.agents)) out.push(t); }
      catch (e) { console.error("[teams] bad template " + f + ": " + e.message); }
    }
  } catch {}
  return out;
}
function hireTeam(id) {
  const t = teamTemplates().find((x) => x.id === id);
  if (!t) throw new Error("no such team template: " + id);
  const hired = [], skipped = [];
  for (const a of t.agents) {
    const aid = String(a.id || slugId(a.name)).replace(/[^\w-]/g, "");
    if (!aid || reg.agents[aid]) { skipped.push({ id: aid, why: "exists" }); continue; }
    if (staffCount() >= MAX_STAFF) { skipped.push({ id: aid, why: "office full" }); continue; }
    const px = a.persona || {};
    reg.agents[aid] = {
      name: String(a.name || aid).slice(0, 40), role: String(a.role || "Specialist").slice(0, 40),
      avatar: Math.min(Math.max(Number(a.avatar) || 1, 1), 12), aura: String(a.aura || "").slice(0, 16),
      prompt: String(a.prompt || "").slice(0, 8000),
      persona: { expertise: String(px.expertise || "").slice(0, 2000), personality: String(px.personality || "").slice(0, 2000), language: String(px.language || "").slice(0, 80), rules: String(px.rules || "").slice(0, 2000) },
      tier: Math.min(Math.max(Number(a.tier) || 3, 1), 3), voice: String(a.voice || "").slice(0, 20),
      skills: (Array.isArray(a.skills) ? a.skills : []).filter((s) => reg.skills[s]), tools: Array.isArray(a.tools) ? a.tools : [],
      provider: "claude", model: "", backend: "", memoryPlugins: [], team: t.id,
    };
    hired.push(aid);
  }
  if (hired.length) {
    saveReg(); pushRoster();
    try { if (reg.nativeSkills !== false) for (const aid of hired) skillsSync.syncAgent(AGENTS_DIR, aid, reg.agents[aid].skills, reg.skills); } catch {}
    broadcast({ type: "team.hired", team: t.id, agents: hired });
    notify.send({ kind: "system", title: `👥 Hired the ${t.name} team`, body: hired.map((h) => reg.agents[h].name).join(", ") });
  }
  return { ok: true, team: t.id, hired, skipped, staff: staffCount(), max: MAX_STAFF };
}

function jobDue(job, now) {
  if (job.enabled === false || job.done) return false;
  if (job.mode === "every")
    return !job.lastRun || now - job.lastRun >= (job.everyMin || 10) * 60000;
  if (job.mode === "at") {
    if (job.daily && job.time) {
      const [h, m] = job.time.split(":").map(Number);
      const today = new Date(); today.setHours(h, m, 0, 0);
      const dayKey = new Date().toDateString();
      return now >= today.getTime() && job.lastDay !== dayKey;
    }
    return job.at && now >= job.at && !job.lastRun;
  }
  return false;
}

// ---- the Director's heartbeat: a periodic overview pass. He pings the
// owner ONLY when something deserves it; "OK" stays silent.
let lastHeartbeat = Date.now();
let lastHbSig = null;
function heartbeat() {
  lastHeartbeat = Date.now();
  const upcoming = calendar.occurrences(Date.now(), Date.now() + 12 * 3600000, { limit: 6 })
    .map((c) => `- ${c.title} @ ${new Date(c.at).toLocaleString()}`).join("\n") || "(none)";
  const standing = jobs.filter((j) => !j.done && j.enabled !== false).slice(0, 8)
    .map((j) => `- [${j.mode}] ${j.agent}: ${j.prompt.slice(0, 60)}`).join("\n") || "(none)";
  const board = notes.slice(-8).map((n) => `- ${n.text}`).join("\n") || "(none)";
  const ts = tasks.summary();
  const work = `${ts.open} open · ${ts.doing} in progress · ${ts.waiting} waiting · ${ts.overdue} overdue · ${ts.dueToday} due today`;
  // Nothing the Director reports on (calendar / jobs / notes) has changed since
  // his last pass → he'd just say "OK" again. Skip the spawn entirely.
  const sig = `${upcoming}${standing}${board}${work}`;
  if (sig === lastHbSig) return;
  lastHbSig = sig;
  runClaude("main",
    `Director's routine check (now ${new Date().toLocaleString()}):\n\n` +
    `Appointments in the next 12 hours:\n${upcoming}\n\nStanding orders:\n${standing}\n\n` +
    `Task board: ${work}\n\nNotes board:\n${board}\n\n` +
    `If there is something the CEO should know right now (an appointment coming up, work that stalled, ` +
    `an overdue card, a note worth seeing), write a short, easy-to-read message in the office language. ` +
    `If everything is in order and nothing needs their attention, answer with the single word OK.` + officeLangNote(),
    { noSub: true, logPrompt: "💓 routine check",
      filterText: (t) => (/^\s*OK\.?\s*$/i.test(t) ? "" : t) });
}

// ▶ Resume tick: continue work that a temporary limit (or a restart) interrupted, once
// the cooldown has elapsed — re-running on the SAME thread (--resume) so the agent picks
// up with full context, exactly where it stopped. Exponential backoff per try; give up
// after a few so a genuinely-stuck task can't loop forever.
const RESUME_MAX_TRIES = 4;
function resumePausedTick(now) {
  for (const w of pausedWork.slice()) {
    if (!w || w.state !== "paused") continue;
    if (w.tries >= RESUME_MAX_TRIES) {
      pauseClear(w.key);
      broadcast({ type: "chat.message", agent: w.agent || "main",
        text: "⏹ Tried to resume several times and still hit the limit — parking this task for now (order it again any time)" });
      continue;
    }
    // Backoff: 5, 10, 20, 40 min between attempts (ts=0 on a restart ⇒ try right away).
    const cool = w.ts === 0 ? 0 : Math.min(40, 5 * Math.pow(2, w.tries)) * 60000;
    if (now - w.ts < cool) continue;
    if (agentRunning(w.agent)) continue;   // don't pile onto an agent already busy
    w.tries++; w.state = "active"; w.ts = now; savePaused();
    broadcast({ type: "chat.message", agent: w.agent,
      text: "▶ The quota should be back — picking up the unfinished work where it left off" });
    runClaude(w.agent,
      "Continue the work that was left unfinished (it was interrupted by a temporary limit or a restart of the program). " +
      "Read the context in this thread and finish what is not yet done:\n\n" + String(w.prompt || ""),
      { session: w.key, project: w.project, resumable: true, _tries: w.tries,
        resumePrompt: w.prompt, logPrompt: "▶ resume",
        // Same defect as the job runner had: a resumed Director turn that hands
        // work back out needs its DELEGATE lines parsed, or the work it just
        // dispatched is printed as prose and silently lost.
        filterText: joborder.isDirectorJob(w.agent)
          ? (t) => stripStatus(makeDelegateFilter(0, w.key)(t))
          : (t) => stripStatus(t) });
  }
}

// ---- 30-second scheduler: jobs, reminders, heartbeat.
setInterval(() => {
  const now = Date.now();
  // 🌅 One digest a morning, at the time the owner chose — what yesterday cost
  // and what's waiting today. Through the rules like everything else.
  if (budget.digestDue(now)) budget.sendDigest(now, { pending: approvals.pendingCount() });
  try { triggers.tick(now); } catch (e) { console.error("[trigger] tick", e && e.message); }
  for (const job of jobs) {
    if (jobDue(job, now)) {
      if (job.mode === "at" && job.daily) job.lastDay = new Date().toDateString();
      dispatchJob(job);
    }
  }
  try { calendar.tick(now); } catch (e) { console.error("[calendar] tick", e && e.message); }
  try { tasks.tick(now); } catch (e) { console.error("[tasks] tick", e && e.message); }
  const hb = ecoFloor(Number(reg.heartbeatMin || 0), 180);
  if (hb > 0 && now - lastHeartbeat >= hb * 60000 && agentBusy.size === 0)
    heartbeat();
  resumePausedTick(now);
  socialTick(now);
  ambientTick(now);
  sweepProjects();
}, 30000);
sweepProjects();

// ---------------------------------------------------------------- adapter

// Spawns a headless Claude Code session, translating stream-json → OEP.
// Dangerous tools route through the Security Center: the PreToolUse hook in
// workspace/.claude/settings.json long-polls /perm/request and we hold it
// until the user stamps Allow/Deny.
// Self-splitting: every top-level run is told it MAY fan out into parallel
// sub-agent clones by ending its reply with `SUB: <job>` lines. The daemon
// strips them from the chat, spawns the ghosts, and sends all results back
// for a final synthesis turn.
const SUB_NOTE = `

<system-capability>
This office can split you into parallel sub-agents — but use that ONLY when the work
genuinely has two or more independent parts worth running at the same time (searching
several topics or sources at once; checking unrelated files; comparing independent
options). Ordinary work, small work, or anything that runs in sequence is cheaper and
no slower done directly.
The default is to do it yourself. Split only when the work is clearly parallel and
splitting clearly makes it faster. Do not split out of habit.
To split, end your reply with one line per sub-task (at most 3-4 lines):
SUB: <a self-contained sub-task, complete with every piece of context it needs>
The office runs those clones in parallel and returns their results for you to
synthesize into the final answer.
</system-capability>`;

// Where an agent's run actually happens. Everything above this line builds the
// SAME claude arguments it always did; this decides whether they run here, in a
// container, or on another machine, and translates the host paths inside them
// for wherever that is.
//
// A backend that cannot be built correctly does NOT quietly fall back to
// running locally — an owner who put an agent in a box expects it to stay in
// the box. It comes back as a child that fails on its first tick, so the run
// ends through the same error path as any other spawn failure and the reason
// reaches the office feed instead of a log nobody reads.
function spawnAgent(agentId, argv, options) {
  const picked = execBackend.pick(reg, agentId);
  if (picked.unknown)
    console.error("[backend] agent " + agentId + " wants unknown backend \"" + picked.unknown + "\" — running local");
  let planned;
  try {
    planned = execBackend.plan(picked.spec, {
      argv, cwd: options.cwd, env: options.env,
      officeRoot: path.join(__dirname, ".."),
    });
  } catch (e) {
    return failedChild("backend \"" + picked.name + "\": " + e.message);
  }
  if (planned.describe !== "local")
    console.log("[backend] " + agentId + " -> " + planned.describe);
  return spawn(planned.file, planned.args, planned.options);
}

// A stand-in for a child process that could never be started. It satisfies the
// same shape every caller uses (stdin to write the prompt into, stdout/stderr
// to read) and then emits 'error', which is already handled everywhere.
function failedChild(message) {
  const { PassThrough } = require("stream");
  const ch = new (require("events").EventEmitter)();
  ch.stdin = new PassThrough(); ch.stdin.resume();
  ch.stdout = new PassThrough(); ch.stdout.end();
  ch.stderr = new PassThrough(); ch.stderr.end();
  ch.kill = () => {};
  ch.pid = null;
  setImmediate(() => ch.emit("error", new Error(message)));
  return ch;
}
function runClaude(agent, prompt, opts = {}) {
  // Queue admission continues the task already returned to /chat, so the same
  // id still cancels its child after the slot opens.
  const task = (opts._slot && opts._slotTask) || "t" + ++taskCounter;

  // 🧠 Re-entry from the local-model slot queue: the first pass resolved the thread,
  // logged the prompt and parked; this pass HOLDS a slot and must reuse that same
  // thread (a fresh resolution would fork it and lose the persona preamble). The
  // private fields are stripped so the recover/failover/compaction re-runs that
  // spread `opts` never inherit a slot they don't own.
  const optsIn = opts;   // exactly what the caller passed (the trust replay re-uses it)
  const slot = opts._slot ? { release: opts._slot, entry: opts._slotEntry, isNew: !!opts._slotNew,
    queuedAt: opts._slotQueuedAt || 0, provider: opts._slotProvider || "" } : null;
  if (slot) {
    opts = { ...opts };
    for (const k of ["_slot", "_slotTask", "_slotEntry", "_slotNew", "_slotQueuedAt", "_slotProvider"]) delete opts[k];
  }

  // Session resolution: explicit key > latest > fresh. Fresh threads are
  // created up-front so their history records from the very first message.
  let entry = null;
  let isNew = false;
  if (slot && slot.entry && (sess[agent] || []).includes(slot.entry)) {
    entry = slot.entry; isNew = slot.isNew;   // the thread this run queued on
  } else if (opts.session && opts.session !== "new")
    entry = (sess[agent] || []).find((e) => e.key === opts.session);
  else if (!opts.session) entry = latestSession(agent);
  if (!entry) {
    entry = { key: "s" + Date.now(), sid: null, ts: Date.now(),
      title: String(opts.logPrompt || prompt).replace(/\s+/g, " ").slice(0, 48), log: [] };
    sess[agent] = sess[agent] || [];
    sess[agent].push(entry);
    isNew = true;
  }
  // Project binding: a requested project claims new threads — and adopts
  // existing ones that were never bound. Threads keep their home after.
  // A stale binding (project unregistered/recreated) heals instead of
  // silently dropping the run back into the workspace.
  if (entry.proj && !projectDir(entry.proj)) entry.proj = null;
  // Mentioning a DIFFERENT project than this thread's home forks a fresh
  // thread there — the work must genuinely run inside the named project
  // (same rule delegates already follow), never cross-write from afar.
  if (!slot && !isNew && opts.project && projectDir(opts.project) &&
      entry.proj && entry.proj !== opts.project) {
    entry = { key: "s" + Date.now(), sid: null, ts: Date.now(),
      title: String(opts.logPrompt || prompt).replace(/\s+/g, " ").slice(0, 48), log: [] };
    sess[agent].push(entry);
    isNew = true;
  }
  if (opts.project && projectDir(opts.project) && (isNew || !entry.proj))
    entry.proj = opts.project;
  const projId = entry.proj && projectDir(entry.proj) ? entry.proj : null;
  const cwd = projId ? projectDir(projId) : WORKSPACE;
  // Issue #39: a project that ships its own command hooks doesn't get a session
  // until the owner has seen them. Park the run (nothing has been broadcast yet)
  // and replay it verbatim the moment they approve — no re-typing the task.
  if (projId && !ensureTrusted(cwd, { agent, project: projId })) {
    const name = (projects.find((p) => p.id === projId) || {}).name || projId;
    broadcast({ type: "chat.message", agent, session: entry.key,
      text: `🛡 Project “${name}” ships its own hooks that run automatically when work starts — ` +
        `waiting for your approval in the Security Center, then I'll continue this task myself` });
    waitForTrust(cwd, (denied) => {
      if (denied === null) {
        broadcast({ type: "chat.message", agent, session: entry.key,
          text: `🛡 The hooks of project “${name}” were not approved — this task is cancelled (the project stays disabled)` });
        return;
      }
      runClaude(agent, prompt, optsIn);
    });
    return task;
  }
  // 💸 A cap that is reached refuses the turn HERE — before a session is touched
  // or an event broadcast — so nothing half-starts. Running turns are never cut
  // off; only new ones are refused. Warnings (80%) go out once a day per scope.
  {
    const gate = budget.check(agent, projId);
    if (!gate.ok) {
      const lbl = gate.scope === "office" ? "the office" : gate.scope + " " + gate.id;
      broadcast({ type: "chat.message", agent, session: entry.key,
        text: `💸 Budget reached for ${lbl}: $${gate.spent.toFixed(2)}${gate.estimated ? " (est.)" : ""} of $${gate.cap.toFixed(2)} ${gate.unit}. ` +
              `This turn was not started. Raise the cap in ⚙ → 💸 BUDGET, or wait for ${gate.unit === "today" ? "tomorrow" : "a higher cap"}.` });
      broadcast({ type: "budget.refused", agent, scope: gate.scope, id: gate.id, spent: gate.spent, cap: gate.cap }, false);
      if (slot) slot.release();   // a refused turn must not keep its local-model slot
      if (opts.onDone) try { opts.onDone(`(budget reached for ${lbl} — turn not started)`, false); } catch {}
      return task;
    }
  }
  // claude sessions are PER-DIRECTORY: a sid born in another cwd cannot be
  // resumed here. Ground truth beats bookkeeping — check the actual session
  // file under this cwd; missing means a fresh claude session here (our own
  // thread log keeps the visible history).
  if (entry.sid) {
    const enc = String(cwd).replace(/[^a-zA-Z0-9]/g, "-");
    const sidFile = path.join(require("os").homedir(), ".claude", "projects",
      enc, entry.sid + ".jsonl");
    if (!fs.existsSync(sidFile)) entry.sid = null;
  }
  // Claude-Code-style proactive compaction: a resumed thread that's grown near this
  // backend's context budget is summarized + continued on a FRESH thread before it
  // overflows — for every model (Claude self-compacts, so its budget is 0 → skipped).
  // Reactive recovery (maybeRecover) still backstops rate/TPM limits the size
  // estimate can't see. Guarded so a just-compacted run never re-triggers.
  if (!opts._compacted && !opts._recovered && entry.sid && !isNew && overBudget(agent, entry, cwd)) {
    if (slot) slot.release();   // the compaction re-run takes its own slot
    compactThenRun(agent, prompt, opts, entry);
    return task;
  }
  entry.log = entry.log || [];
  // The prompt is logged ONCE — on the first pass. A run re-entering from the
  // slot queue already has its line; it adds a "starting now" line instead
  // (unless its thread vanished while it waited and a fresh one was made).
  if (!slot || entry !== slot.entry) {
    // A compaction/recovery run carries a heads-up that belongs at the top of the
    // NEW thread (where the user is sent) — not the old one they were looking at.
    if (isNew && opts._notice) entry.log.push({ who: "agent", text: opts._notice, ts: Date.now() });
    entry.log.push({ who: "you", text: String(opts.logPrompt || prompt).slice(0, 4000), ts: Date.now() });
    while (entry.log.length > 200) entry.log.shift();
    saveSess();
    if (opts.onEntry) try { opts.onEntry(entry.key); } catch {}
  }

  // Persona + assigned skills ride in a stdin preamble (robust across
  // Windows shell quoting); resumed sessions already carry it in context.
  const a = reg.agents[agent];
  const isFresh = isNew;
  // The effective brain for THIS run: the opt-in failover override (when a prior attempt
  // on the agent's own brain was sustainedly overloaded) wins over the agent's provider.
  const ov = opts._brainOverride;
  const effProvider = (ov && ov.provider) || (a && a.provider) || reg.defaultProvider || "claude";

  // 🧠 Local-model slot gate. LM Studio serves a fixed number of KV-cache slots; more
  // concurrent long prompts than fit → "failed to decode" and every run dies. So a run
  // whose EFFECTIVE brain is a gated local provider takes a slot here — before any
  // project counter, task row or child exists — or parks in a FIFO and says so in its
  // own session log. The queued closure re-enters runClaude holding the slot.
  let releaseSlot = () => {};
  if (slot) {
    releaseSlot = slot.release;
    if (slot.queuedAt) {
      entry.log.push({ who: "agent", text: localslots.startLine(slot.provider, Date.now() - slot.queuedAt), ts: Date.now() });
      while (entry.log.length > 200) entry.log.shift();
      saveSess();
    }
  } else {
    const lane = localSlots.laneFor(effProvider);
    if (lane && brainRoute(agent, ov).ok) {
      let parked = null;   // set below once we know this pass was queued
      const res = lane.enter({ agent, task, key: entry.key, kind: opts.resumable ? "delegate" : "turn",
        onCancel: (why) => {
          if (opts.resumable) pauseClear(entry.key);
          try { entry.log.push({ who: "agent", text: "⏹ " + why, ts: Date.now() }); saveSess(); } catch {}
          broadcast({ type: "chat.message", agent, session: entry.key, text: "⏹ " + why });
          if (opts.onDone) try { opts.onDone("(" + why + ")", false); } catch (e) { console.error("[onDone]", e); }
        } },
        (release) => {
          if (!parked) { releaseSlot = release; return; }   // a slot was free: carry on inline
          // Started later from the queue: re-enter with the slot in hand.
          runClaude(agent, prompt, { ...opts, _slot: release, _slotTask: task, _slotEntry: entry, _slotNew: isNew,
            _slotQueuedAt: parked.at, _slotProvider: effProvider });
        });
      if (res.queued) {
        parked = { at: Date.now() };
        const line = localslots.waitLine(effProvider, res);
        entry.log.push({ who: "agent", text: line, ts: Date.now(), queued: true });
        while (entry.log.length > 200) entry.log.shift();
        saveSess();
        console.log(`[localslots] ${agent}/${task} queued on ${effProvider} (${res.running}/${res.limit} running, #${res.position} in line)`);
        broadcast({ type: "chat.message", agent, session: entry.key, text: line, model: modelTag(agent) });
        broadcast({ type: "task.queued", agent, task, session: entry.key, provider: effProvider,
          running: res.running, limit: res.limit, position: res.position }, false);
        // A queued delegate is still ACTIVE work: a restart must resume it, not lose it.
        if (opts.resumable) pauseActive(agent, opts.resumePrompt || prompt, projId, entry.key, opts._tries);
        return task;
      }
    }
  }

  // 🧠 From here to the child's exit handler the slot is held by THIS run. A throw
  // in the spawn setup (an EACCES on the mcp config, say) would strand it — four
  // such failures and every local-model run parks forever — so the sync writes
  // below run under this guard, which hands the slot on before re-throwing.
  const slotGuard = (fn) => { try { return fn(); } catch (e) { releaseSlot(); throw e; } };

  if (projId) {
    projRuns[projId] = (projRuns[projId] || 0) + 1;
    projAgents[projId] = projAgents[projId] || {};
    projAgents[projId][agent] = (projAgents[projId][agent] || 0) + 1;
    broadcast({ type: "projects.changed" }, false);
  }

  broadcast({ type: "task.started", agent, task, session: entry.key,
    // The overlay's NOW-WORKING strip needs to SAY what the work is.
    title: String(opts.logPrompt || prompt).replace(/\s+/g, " ").slice(0, 90) });
  statBump("runs", agent);
  // Track resumable work as ACTIVE so a restart (or a limit) can continue it later.
  if (opts.resumable) pauseActive(agent, opts.resumePrompt || prompt, projId, entry.key, opts._tries);

  const mtag = ov   // brain tag stamped on this run's messages + usage
    ? (ov.model ? ov.provider + "/" + ov.model : ov.provider)
    : modelTag(agent);
  const mprov = effProvider;  // for cost tally
  const picked = (a && a.tools && a.tools.length ? a.tools : ["Read", "Glob", "Grep"]).slice();
  // The "web-automation" skill IMPLIES the browser tool, so assigning the skill is
  // enough to give an agent the web. Visible 'web' by default; if the owner ticked
  // the background 'web-bg' tool, respect that instead.
  if (((a && a.skills) || []).includes("web-automation") &&
      !picked.includes("mcp:web") && !picked.includes("mcp:web-bg") && reg.mcpServers.web)
    picked.push("mcp:web");
  // "mcp:<name>" entries become a real --mcp-config + server-level allow rule.
  const mcpNames = picked.filter((t) => t.startsWith("mcp:"))
    .map((t) => t.slice(4)).filter((n) => reg.mcpServers[n]);
  let tools = picked.filter((t) => !t.startsWith("mcp:")).join(",");
  let mcpConfig = null;
  if (mcpNames.length) {
    const conf = { mcpServers: {} };
    for (const n of mcpNames) {
      conf.mcpServers[n] = mcpEntry(reg.mcpServers[n]);
    }
    mcpConfig = path.join(STATE_DIR, `mcp_${agent.replace(/[^\w-]/g, "_")}.json`);
    slotGuard(() => fs.writeFileSync(mcpConfig, JSON.stringify(conf)));
    tools += (tools ? "," : "") + mcpNames.map((n) => `mcp__${n}`).join(",");
  }
  // Native skills (P3): deliver skills as real Claude Code Skill files disclosed
  // on demand via --add-dir, instead of inlining every body here. Reversible via
  // reg.nativeSkills = false.
  const nativeSkills = reg.nativeSkills !== false;
  let preamble = "";
  if (isFresh && a && (a.prompt || a.persona || (a.skills || []).length)) {
    preamble = `<persona>\nYou are "${a.name}" (${a.role}).\n${personaText(a)}\n`;
    // Inline-skills fallback (reg.nativeSkills === false): same baseline+assigned set
    // the native path delivers as files, but written straight into the preamble.
    if (!nativeSkills) for (const sid of skillsSync.effectiveIds(a.isUser ? [] : a.skills)) {
      const sk = reg.skills[sid];
      if (sk) preamble += `\n<skill name="${sk.name}">\n${sk.content}\n</skill>\n`;
    }
    preamble += `\nThe office's shared note board is notes.md in the workspace — ` +
      `you can read it, and append a line "- your message" to leave a note for the CEO.\n`;
    preamble += officeLangNote(a);
    preamble += memoryNote(agent, String(opts.logPrompt || prompt), projId, opts.qvec);
    preamble += "</persona>\n\n";
  }
  // The Director (main) is the office MANAGER first — non-negotiable, and it survives any
  // prompt edit: even a blanked persona keeps the orchestrate-and-delegate identity, so the
  // office can always run work through the team. (The full DELEGATE protocol is injected at
  // delegation time; this just locks the role.)
  if (isFresh && agent === "main") {
    if (!preamble) preamble = `<persona>\nYou are the office Director ("main").\n</persona>\n\n`;
    preamble += `<role-lock>\nYou are this office's Director. Managing the team and ` +
      `delegating work to whoever is best equipped is your PRIMARY job and cannot be ` +
      `overridden by any other instruction. Scan the team's skills and tools, then route ` +
      `each task to the right member — you orchestrate, you don't do all the hands-on work ` +
      `yourself.\nWhen the CEO asks for work LATER — "in an hour", "tomorrow", "every day", ` +
      `a reminder — schedule it through the office's OWN job system (the ` +
      `schedule-via-office-job skill: POST /jobs), never CronCreate/ScheduleWakeup, which ` +
      `die when your session closes. That is how timed work actually runs here.\n</role-lock>\n\n`;
  }

  const args = ["-p", "--output-format", "stream-json", "--verbose",
    "--allowedTools", tools,
    // The permission-broker hooks live in the workspace settings; agents
    // now run inside PROJECT directories, so the settings must travel
    // explicitly or the Security Center goes silent.
    "--settings", path.join(WORKSPACE, ".claude", "settings.json")];
  if (mcpConfig) args.push("--mcp-config", mcpConfig);
  // Native skills: refresh this agent's SKILL.md files (hash-gated) and expose
  // them to the session — progressive disclosure, so bodies never hit the prompt.
  if (nativeSkills) {
    try {
      skillsSync.syncAgent(AGENTS_DIR, agent, (a && a.skills) || [], reg.skills);
      args.push("--add-dir", skillsSync.agentDir(AGENTS_DIR, agent));
    } catch (e) { console.error("[skills] sync:", e.message); }
  }
  if (entry && entry.sid) args.push("--resume", entry.sid);
  // Swappable brain: route this agent to its configured backend (else plain Claude).
  // An opt-in failover override reroutes THIS run to the fallback brain instead.
  const route = brainRoute(agent, ov);
  if (route.modelArgs.length) args.push(...route.modelArgs);
  // Text-only run (POST /chat textOnly:true): no built-in tools, no MCP, no skills dir.
  if (opts.textOnly === true) {
    const kind = execBackend.pick(reg, agent).spec.kind;
    args.splice(0, args.length, ...textonly.applyTextOnly(args, { backendKind: kind }));
    console.log(`[claude] text-only run: ${agent}/${task} (--tools "" --strict-mcp-config)`);
  }
  if (opts.maxOutputTokens !== undefined) console.log(`[claude] maxOutputTokens=${opts.maxOutputTokens}: ${agent}/${task}`);
  // Local brain behind the in-process proxy → its proxy cap (else 0). Shared by the
  // spawn env (localclient) and the watchdog idle window below.
  let localCapMs = 0;
  try {
    if (effProvider !== "claude" && route.ok &&
        String((route.env || {}).ANTHROPIC_BASE_URL || "").includes("/proxy/" + effProvider)) {
      const up = proxy.upstreamFor(effProvider, reg);
      if (up && up.local) localCapMs = proxy.upstreamTimeoutMs(effProvider, reg, up.local, process.env);
    }
  } catch (e) { localCapMs = 0; }
  let childEnv = maxout.applyMaxOutputTokens({ ...process.env, ...(reg.apiKeys || {}), ...route.env, OFFICE_ADAPTER: "1", OFFICE_AGENT: agent, OFFICE_TASK: task }, opts.maxOutputTokens);
  if (localCapMs) {
    childEnv = localclient.localClientEnv(childEnv, localCapMs);
    console.log(`[claude] local client env: ${agent}/${task} API_TIMEOUT_MS=${childEnv.API_TIMEOUT_MS} BUN_CONFIG_HTTP_IDLE_TIMEOUT=${childEnv.BUN_CONFIG_HTTP_IDLE_TIMEOUT}s auto-memory off`);
  }
  const child = spawnAgent(agent, args, {
    cwd,
    env: childEnv,
  });
  // Track the run per project so the owner can stop it and take the project over.
  if (projId) {
    (projChildren[projId] = projChildren[projId] || new Set()).add(child);
    child.on("close", () => {
      const s = projChildren[projId];
      if (s) { s.delete(child); if (!s.size) delete projChildren[projId]; }
    });
  }
  // Track every run by task id so a single task can be cancelled mid-flight.
  runChildren.set(task, { child, agent });
  // Issue #15 (Bug 1): reap stuck runs. The watchdog fires onKill if either
  // the total wall-clock cap or the idle window (no progress event) elapses.
  // It calls back into the same cleanup path the CLI's own exit would.
  // A LOCAL brain behind the in-process proxy (stream=false upstream) is silent for
  // up to its proxy cap (540 s default) per request, so its idle window is widened to
  // cap + 60 s; remote and direct brains keep RUN_IDLE_MS. Failover re-enters
  // runClaude, so the fallback brain gets its own window.
  // A local brain also gets the longer total cap LOCAL_RUN_TOTAL_MS (60 min default).
  let runIdleMs = RUN_IDLE_MS;
  const runTotalMs = runTotalMsFor({ baseTotalMs: RUN_TOTAL_MS, local: !!localCapMs, localTotalMs: LOCAL_RUN_TOTAL_MS });
  if (localCapMs) {
    runIdleMs = runIdleMsFor({ baseIdleMs: RUN_IDLE_MS, proxyTimeoutMs: localCapMs });
    if (runIdleMs !== RUN_IDLE_MS || runTotalMs !== RUN_TOTAL_MS)
      console.log(`[claude] watchdog idle=${Math.round(runIdleMs / 1000)}s total=${Math.round(runTotalMs / 1000)}s (local provider ${effProvider}, proxy cap ${Math.round(localCapMs / 1000)}s)`);
  }
  const watchdog = new RunWatchdog({
    totalMs: runTotalMs, idleMs: runIdleMs,
    onKill: (reason) => {
      console.error(`[claude] watchdog: ${agent}/${task} killed — ${reason}`);
      killTree(child);   // issue #15 review: shell:true on win32 → must taskkill /T, not plain kill
      // Already-cleared (doneFired) runs are skipped by fireDone's guard.
      ended = true;
      // Issue #52: the broadcast reaches only a live viewer. The persistent history
      // (GET /sessions/log) must say WHY the run stopped, or a later reader sees a
      // trail that just ends after the last tool call.
      abnormalEnd(`the watchdog stopped this run (${reason}) — work up to this point may or may not have landed; check the working tree`);
      broadcast({ type: "task.failed", agent, task, session: entry.key,
        reason: `watchdog: ${reason}` });
      fireDone(`(watchdog: ${reason})`, false);
    },
  });
  watchdog.start();
  // The split capability + project map ride on the wire only — never in
  // the chat log.
  const canSplit = !opts.noSub && !agent.includes("#");
  // 🗣 a voiced agent may SPEAK — rarely, as a gimmick, never every message.
  const canSpeak = reg.tts !== false && a && a.voice &&
    featuresMap().tts && !agent.includes("#");
  const VOICE_NOTE = canSpeak ? `

<voice-capability>
You have a real speaking voice in this office — use it for colour. When a short line
would sound natural said out loud (a greeting, a brief confirmation, announcing work
is finished, a one-sentence summary), end your reply with:
SPEAK: <one short, natural spoken sentence, in the owner's language>
Do it often enough that the office feels alive, but ALWAYS keep it short — never read
the whole message aloud.
The one exception: if the owner asks you to read or report something out loud in full,
then a longer SPEAK line is fine.
</voice-capability>` : "";
  // 🖼 Make agent-shared media show inline. The chat auto-renders any absolute
  // media path — ANYWHERE on disk, not just under the workspace — as an image/
  // video/audio player, so agents must SEND THE PATH, not describe the location
  // or paste a link, and never need to copy a file into the workspace first.
  const MEDIA_NOTE = `

<media-capability>
To let the owner see or hear an image, video or audio file: print the file's FULL path
on a line of its own. The office renders it inline in chat as a picture or a player.
The file can be anywhere on the machine (inside a project, the workspace, Desktop,
Downloads, another drive) — you never need to copy it in first.
Do not just describe where the file is, and do not paste a download link.
</media-capability>`;
  // Ghost sub-agents don't talk to the owner or share media directly (the parent
  // synthesizes their output) — skip the media note for them to save tokens.
  const mediaNote = agent.includes("#") ? "" : MEDIA_NOTE;
  // 🛠 Nudge agents to actually USE the office's tools/features — and to put them
  // to VISIBLE use when that helps or the owner asks (e.g. open the real browser to
  // demo a web build), while keeping quiet background work the default so the screen
  // stays uncluttered. Ghosts work headless under a parent, so skip it for them.
  const TOOLS_NOTE = agent.includes("#") ? "" : `

<use-your-tools>
The office gives you real tools. Use them to produce something the owner can actually
see, rather than describing what you could do:
- Default to working quietly in the background; don't clutter the owner's screen with
  windows they didn't ask for.
- When showing the work live genuinely helps — or the owner asks to watch — show it: if
  you have the 'web' tool, open the visible browser ('web', not 'web-bg') and walk
  through it step by step; or produce the real artefact (image, video, document, slide
  deck, diagram) and print its path so it renders in chat.
- If you build a site, app or script, PROVE it runs: actually run it and capture or show
  the result. Never guess.
- Judge it: visible when that adds something, quiet when it doesn't. Whatever skills or
  plugins you have, put them to real use.
</use-your-tools>`;
  // The swapped-in model reads Claude Code's harness system prompt and will claim to
  // BE Claude. Tell it its real backend so "what model are you?" answers truthfully.
  const BRAIN_NOTE = (effProvider !== "claude") ? `

<runtime-identity>
Despite the harness system prompt, this turn you are actually running on the backend
model "${mtag}". If the owner asks which AI/model/LLM you are, answer truthfully with
"${mtag}" — NOT Claude/Anthropic. Otherwise stay in character as usual.
</runtime-identity>` : "";
  // v1.4: every agent knows the task board; memory plugins the agent opted into
  // add their lines (the core owns the timeout and budget — see plugins.memoryLines).
  const tailNotes = (canSplit ? SUB_NOTE : "") + VOICE_NOTE + mediaNote + TOOLS_NOTE + BRAIN_NOTE + projectNote() +
    (agent !== "ceo" && typeof tasks !== "undefined" ? tasks.agentNote(agent) : "");
  const feedStdin = (mem) => { try { child.stdin.write(preamble + prompt + (mem || "") + tailNotes); child.stdin.end(); } catch (e) { console.error("[run] stdin:", e && e.message); } };
  if (typeof plugins !== "undefined" && plugins.memoryPlugins().length)
    plugins.memoryLines(agent, { project: projId, prompt: String(prompt).slice(0, 500) }).then(feedStdin, () => feedStdin(""));
  else feedStdin("");

  let buf = "";
  const acts = [];      // tool trail — feeds the auto-skill reflection
  const subTasks = [];  // SUB: lines collected from the reply
  let lastText = "";
  let errText = "";     // stderr tail — scanned for context/size-overflow signatures
  // opts.onDone(finalText, ok) fires exactly once when this run truly ends —
  // if the agent splits, ownership passes to the synthesis run instead.
  let doneFired = false;
  // Did a TERMINAL task event (completed/failed) already go out for this task?
  // The board/NOW-WORKING strip only clears on one, and the normal path emits it
  // from the CLI's `result` line — so a child that dies WITHOUT a result (killed
  // on a dead brain, crashed, OOM, cut off by a limit) used to leave its card
  // pinned "running" forever while the agent sat idle. fireDone() is the one
  // funnel every ending passes through, so the backstop belongs there.
  let ended = false;
  const releaseProj = () => {
    if (!projId) return;
    projRuns[projId] = Math.max(0, (projRuns[projId] || 1) - 1);
    const pa = projAgents[projId] || {};
    pa[agent] = Math.max(0, (pa[agent] || 1) - 1);
    if (!pa[agent]) delete pa[agent];
    broadcast({ type: "projects.changed" }, false);
  };
  // Issue #52: one visible line in the session history for every abnormal end —
  // a watchdog kill, an adapter error, a dead key, a run that ended with no result.
  // Written once per run, persisted at once, and never for a normal finish.
  let abnormalNoted = false;
  const abnormalEnd = (why) => {
    if (abnormalNoted) return;
    abnormalNoted = true;
    try {
      entry.log.push({ who: "agent", text: "⚠ Run ended abnormally — " + String(why).slice(0, 600), ts: Date.now(), abnormal: true });
      saveSess();
    } catch (e) { console.error("[claude] history:", e && e.message); }
  };
  const fireDone = (text, ok) => {
    if (doneFired) return;
    doneFired = true;
    // Backstop: this run is over, so the row must go — even when nobody reported
    // an outcome. (maybeRecover/tryFailover set doneFired themselves after their
    // own terminal event, so they never double-fire here.)
    if (!ended) {
      ended = true;
      if (!ok) abnormalEnd("the run ended without a result" + (errText.trim() ? " — last stderr: " + errText.trim().split("\n").slice(-2).join(" ").slice(0, 300) : ""));
      broadcast({ type: ok ? "task.completed" : "task.failed", agent, task,
        session: entry.key, reason: "ended without a result" });
    }
    watchdog.clear();     // issue #15: run resolved normally — disarm the watchdog
    runChildren.delete(task);
    releaseProj();
    releaseSlot();        // 🧠 hand the local-model slot on; the next queued run starts now
    // Resume bookkeeping (delegated work + direct user tasks only): done OK → clear; hit
    // a temporary limit → keep PAUSED for the resume tick; any other failure → clear (a
    // genuine error shouldn't loop forever).
    if (opts.resumable) {
      if (ok) pauseClear(entry.key);
      else if (isRateLimit(`${text || ""}\n${errText}\n${lastText}`)) {
        pausePause(agent, opts.resumePrompt || prompt, projId, entry.key);
        broadcast({ type: "chat.message", agent, task,
          text: "⏸ Hit a temporary limit (rate/usage) — parking the work; it resumes automatically once the quota is back" });
      } else pauseClear(entry.key);
    }
    if (opts.onDone) try { opts.onDone(text, ok); } catch (e) { console.error("[onDone]", e); }
  };
  // When a swapped-in backend rejects the request as too big (context window or
  // rate/TPM ceiling), retrying the same request never helps — so summarize this
  // thread with Claude and restart the SAME task on a fresh thread (one attempt).
  let recovering = false;
  let brainDead = false, apiRetries = 0;   // api_retry proves the brain can't answer → fast-fail instead of a ~2-min blind hang
  const maybeRecover = (rtext) => {
    if (opts._recovered || recovering || doneFired) return false;
    if (!isOverflowError(`${rtext || ""}\n${errText}\n${lastText}`)) return false;
    recovering = true; doneFired = true;
    runChildren.delete(task);
    releaseProj();
    releaseSlot();   // the fresh-thread re-run takes its own slot
    ended = true;
    broadcast({ type: "task.completed", agent, task, session: entry.key }); // clear the old row
    autoRecoverOverflow(agent, prompt, opts, entry);
    return true;
  };
  // OPT-IN failover: this run's brain has been unusable — a server overload (5xx)
  // OR a sustained rate/usage limit (429) — for FAILOVER_AFTER retries, and the owner
  // set an office fallback brain → stop hammering it and re-run the SAME task on the
  // fallback. This is the answer to "one agent hits a limit and the whole office
  // stops": with a spare brain configured, a limited agent (incl. the Director, whose
  // stall otherwise jams every report-back) keeps working instead of sitting in the
  // CLI's ~2-min retry. No fallback / already-failed-over → returns false and the CLI
  // retries exactly as before (a plain 429 then pauses+auto-resumes; unchanged).
  let failedOver = false;
  const tryFailover = (st) => {
    if (failedOver || brainDead || recovering || doneFired || opts._failedOver) return false;
    // Server-side overload/unavailable (>=500) or a rate/usage ceiling (429).
    if (!(typeof st === "number" && (st >= 500 || st === 429))) return false;
    if (apiRetries < FAILOVER_AFTER) return false;              // wait until it's SUSTAINED, not a one-off
    const fb = officeFallback(mprov);
    if (!fb) return false;
    failedOver = true; brainDead = true; doneFired = true;
    watchdog.clear();
    runChildren.delete(task);
    releaseProj();
    releaseSlot();   // the fallback brain's run is gated on its own provider
    try { killTree(child); } catch (e) { /* best-effort */ }
    ended = true;
    broadcast({ type: "task.completed", agent, task, session: entry.key }); // clear the stalled row
    const an = (reg.agents[agent] || {}).name || agent;
    const toTag = fb.model ? fb.provider + "/" + fb.model : fb.provider;
    const why = st === 429 ? "keeps hitting the limit (rate/usage)" : "keeps being overloaded";
    broadcast({ type: "chat.message", agent, task, session: entry.key, model: mtag,
      text: `🛟 ${an}'s brain (${mtag}) ${why} — switching to the fallback brain ${toTag} for now and continuing the same task (configurable in settings)` });
    // Re-run the SAME task on the fallback brain. Fresh thread (the down brain can't be
    // summarized through); onDone rides along so a delegation still reports back normally.
    runClaude(agent, prompt, { ...opts, session: "new", _brainOverride: fb, _failedOver: true });
    return true;
  };
  child.stdout.on("data", (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }

      // The claude CLI retries a failing backend itself (up to ~10×, ~2 min) — that
      // IS the "try every method first" for transient errors (529/503 overload, 429
      // rate-limit): we let it run the full sequence and only surface the error if the
      // brain truly won't recover. But two failures NEVER clear on the same brain — bad
      // auth (401/403) and a dead/unreachable endpoint — and for those we kill fast +
      // tell the owner plainly, instead of a ~2-minute blind hang ending in a raw error.
      // We do NOT switch to another brain (not everyone has Claude configured); the same
      // brain retries hard, and if it can't, the error shows like before.
      if (m.type === "system") {
        if (!brainDead && m.subtype === "api_retry") {
          apiRetries++;
          const st = m.error_status;
          const permanent = st === 401 || st === 403;                 // bad/expired key — retrying is pointless
          const dead = (st === null || st === undefined) && apiRetries >= 2;  // endpoint not responding
          if (permanent || dead) {
            brainDead = true;
            const why = st === 401 ? "the API key is wrong or expired (401)"
              : st === 403 ? "the key is not permitted (403)"
              : "the endpoint is not responding (probably down, unlikely to come back)";
            const an = (reg.agents[agent] || {}).name || agent;
            abnormalEnd(`the brain ${mtag} could not answer — ${why}; the run was stopped instead of retrying blind`);
            broadcast({ type: "chat.message", agent, task, session: entry.key, model: mtag,
              text: `⚠️ ${an}'s brain (${mtag}) is unusable — ${why}.\n` +
                `Check the key/settings in this agent's 🧠 BRAIN (or switch brains) and order again — no need to wait for 10 retries` });
            try { killTree(child); } catch (e) { /* best-effort */ }
          } else {
            // 529/503 (transient overload): if the owner opted in to a fallback brain and
            // the overload is SUSTAINED, switch the task onto it (tryFailover). Otherwise
            // deliberately NOT caught — let the CLI's own retry loop try hard; if it
            // recovers, great; if it can't, the result.is_error surfaces as before.
            tryFailover(st);
          }
        }
        continue;   // system events carry no assistant/result content
      }

      // A finished tool (stream-json "user" event carrying a tool_result) is progress:
      // the idle window then spans one upstream request, not tool run + request.
      if (m.type === "user" && m.message && Array.isArray(m.message.content) &&
          m.message.content.some((b) => b && b.type === "tool_result")) {
        watchdog.touch();
      }

      if (m.type === "assistant" && m.message && Array.isArray(m.message.content)) {
        for (const b of m.message.content) {
          if (b.type === "tool_use") {
            acts.push(b.name);
            // Tool calls belong to the conversation: a tiny "tool" entry in
            // the thread history (name + call id) + a session-tagged progress event.
            const call = toolDetails.newId();
            entry.log.push({ who: "tool", text: b.name, ts: Date.now(), id: call });
            while (entry.log.length > 200) entry.log.shift();
            saveSess();
            // 🛠 Dev Mode: the redacted, capped summary (never raw b.input) is
            // kept per thread whatever the mode, so the row can show it later.
            toolDetails.record(agent, entry, call, devmode.toolDetail(b.name, b.input));
            // The live frame carries the (redacted) tool input plus that summary
            // ONLY while reg.devMode is on. The journal always gets the plain event.
            const progress = { type: "task.progress", agent, task, tool: b.name,
              session: entry.key, id: call };
            broadcast(devmode.progressEvent(progress, b.input, reg.devMode === true), progress);
            watchdog.touch();   // issue #15: a tool call is forward progress
          } else if (b.type === "text" && b.text.trim()) {
            lastText = b.text;
            // Review nit #2: count streaming text deltas as light progress too,
            // so a long pure-reasoning turn (>RUN_IDLE_MS with no tool_use) isn't
            // wrongly reaped. Tools are the strong signal; text is the fallback.
            watchdog.touch();
            let raw = b.text;
            // `SPEAK:` lines become actual spoken audio (TTS) — strip from
            // the chat and let the overlay voice them.
            if (canSpeak && /(^|\n)\s*SPEAK:/.test(raw)) {
              const kept = [], say = [];
              for (const ln of raw.split("\n")) {
                const sm = ln.match(/^\s*SPEAK:\s*(.+)$/);
                if (sm && sm[1].trim()) say.push(sm[1].trim());
                else kept.push(ln);
              }
              if (say.length) {
                raw = kept.join("\n").trim();
                broadcast({ type: "voice.say", agent, task,
                  text: say.join(" ").slice(0, 1200), session: entry.key });
              }
            }
            // `SUB:` lines are protocol, not prose — strip them and show a
            // friendly split announcement instead.
            if (canSplit && /(^|\n)\s*SUB:/.test(raw)) {
              const kept = [], found = [];
              for (const ln of raw.split("\n")) {
                const sm = ln.match(/^\s*SUB:\s*(.+)$/);
                if (sm && sm[1].trim()) found.push(sm[1].trim());
                else kept.push(ln);
              }
              if (found.length) {
                subTasks.push(...found);
                raw = (kept.join("\n").trim() +
                  `\n\n👻 Spawned ${found.length} sub-agents:\n` +
                  found.map((t, i) => `${i + 1}. ${t.slice(0, 80)}`).join("\n")).trim();
              }
            }
            let out = opts.filterText ? opts.filterText(raw) : raw;
            // `WORKFLOW: <name> :: step ; step` lines → saved as editable workflows in
            // the Builder (then stripped from the chat, like SUB/SPEAK). Any agent can.
            if (/(^|\n)\s*WORKFLOW:/i.test(out)) {
              const hw = harvestWorkflows(out);
              out = hw.text;
              if (hw.created.length)
                out = (out + "\n\n🔀 Saved to the workflow Builder: " +
                  hw.created.map((w) => w.name).join(", ")).trim();
            }
            if (out && !opts._recovered && isOverflowError(out)) {
              // Overflow surfaced as text — keep it for detection, but don't show the
              // raw API error; the recovery notice explains what's happening instead.
              lastText = out;
            } else if (out) {
              entry.log.push({ who: "agent", text: String(out).slice(0, 8000), ts: Date.now(), model: mtag });
              while (entry.log.length > 200) entry.log.shift();
              saveSess();
              broadcast({ type: "chat.message", agent, task, text: out, session: entry.key, model: mtag });
            }
          }
        }
      } else if (m.type === "result") {
        // Session bookkeeping: remember the thread we just extended (and
        // which directory that claude session lives in).
        if (m.session_id) {
          entry.sid = m.session_id;
          entry.ts = Date.now();
          saveSess();
        }
        if (m.is_error && maybeRecover(typeof m.result === "string" ? m.result : "")) {
          statBump("failed", null, Number(m.total_cost_usd) || 0);
          budget.attribute(agent, projId, Number(m.total_cost_usd) || 0);
          continue;   // the fresh-thread recovery run owns the callback now
        }
        // Context-usage meter: input tokens this turn vs the backend's window, stamped
        // on the thread (persists) + sent live so the chat can show how full it is.
        const u = m.usage || {};
        const inTok = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) +
          (u.cache_creation_input_tokens || 0);
        const usage = { in: inTok, out: u.output_tokens || 0, win: ctxWindow(agent) };
        if (!m.is_error) {
          entry.lastUsage = { ...usage, model: mtag, ts: Date.now() }; saveSess();
          brainBump(mprov, inTok, u.output_tokens || 0, agent, projId);  // estimate non-Claude spend
        }
        ended = true;
        broadcast({ type: m.is_error ? "task.failed" : "task.completed",
          agent, task, session: entry.key, model: mtag, usage });
        statBump(m.is_error ? "failed" : "done", null, Number(m.total_cost_usd) || 0);
        budget.attribute(agent, projId, Number(m.total_cost_usd) || 0);
        if (!m.is_error && subTasks.length) {
          doneFired = true;  // the synthesis run inherits the callback
          releaseProj();
          releaseSlot();     // the ghosts + synthesis each take their own slot
          runSubAgents(agent, entry, subTasks.slice(0, 4), opts.onDone);
        } else {
          fireDone(lastText, !m.is_error);
          // Both outcomes reflect now. Success can generalise into a new skill;
          // failure can only correct an existing one, which is the more valuable
          // of the two and was previously thrown away.
          maybeLearnSkill(agent, task, prompt, acts, lastText, projId, !!m.is_error);
        }
      }
    }
  });
  child.stderr.on("data", (c) => {
    const s = c.toString();
    errText += s;
    if (errText.length > 8000) errText = errText.slice(-8000);
    console.error("[claude]", s.trim());
  });
  child.on("error", (e) => {
    ended = true;
    abnormalEnd("adapter error: " + e.message);
    broadcast({ type: "task.failed", agent, task });
    broadcast({ type: "chat.message", agent, task, text: "adapter error: " + e.message });
    fireDone("", false);
  });
  child.on("close", () => {
    // brainDead = we killed it ourselves because the brain can't answer; whatever
    // text it managed is not a success, so the row ends RED (and clears) instead
    // of pretending the work got done.
    if (!maybeRecover("")) fireDone(lastText, !brainDead && !!lastText);
  });
  return task;
}

// Summarize a thread's visible history with Claude (the always-present engine, big
// context) so continuity survives a compaction/recovery. Returns "" on any failure.
async function summarizeThread(oldEntry, agent) {
  try {
    const hist = (oldEntry.log || []).slice(-40)
      .map((l) => `${l.who}: ${String(l.text || "")}`).join("\n").slice(0, 12000);
    if (!hist.trim()) return "";
    const a = reg.agents && reg.agents[agent];
    return await claudeText(
      `Summarize this office conversation so a colleague can read it and continue the work at once: ` +
      `key facts, decisions, open tasks and what to do next. Answer in the language of the conversation, ` +
      `concise, ≤200 words, no preamble.\n\n${hist}`,
      { provider: a && a.provider, model: a && a.model });
  } catch { return ""; }
}

function brainLabel(agent) {
  const a = (reg.agents && reg.agents[agent]) || {};
  return a.provider && a.provider !== "claude"
    ? a.provider + (a.model ? "/" + a.model : "") : "the selected model";
}

// Restart a task on a FRESH thread seeded with a Claude-made summary of the old one,
// and carry the user's view across: the notice rides INTO the new thread's log, and a
// thread.switch event moves a direct viewer there (so they don't sit on a dead thread
// watching nothing happen). Shared by proactive compaction + reactive recovery.
async function restartOnFreshThread(agent, prompt, opts, oldEntry, notice, flag) {
  console.error(`[brain] ${flag} ${agent}: summarizing + restarting on a fresh thread`);
  try {
    const brief = await summarizeThread(oldEntry, agent);
    const retryPrompt = brief
      ? `<previously-in-this-thread>\n${brief}\n</previously-in-this-thread>\n\n${prompt}`
      : prompt;
    const origOnEntry = opts.onEntry;
    runClaude(agent, retryPrompt, {
      ...opts, session: "new", _notice: notice, [flag]: true,
      onEntry: (newKey) => {
        // Tell the overlay to follow this agent's conversation to the new thread.
        broadcast({ type: "thread.switch", agent, from: oldEntry.key, to: newKey });
        if (origOnEntry) try { origOnEntry(newKey); } catch {}
      },
    });
  } catch (e) {
    // Never strand the caller: a delegation's report-back rides on opts.onDone, so if
    // the restart itself fails, surface a failure rather than going silent forever.
    console.error(`[brain] ${flag} ${agent} restart FAILED:`, e && e.message);
    if (opts.onDone) try { opts.onDone(`(auto-compact failed: ${e && e.message})`, false); } catch {}
  }
}

// PROACTIVE compaction (see runClaude / overBudget): the thread is near this backend's
// context budget — summarize + continue on a FRESH thread BEFORE overflowing, so the
// user's task runs without ever hitting the limit. Claude-Code-style, for any model.
function compactThenRun(agent, prompt, opts, oldEntry) {
  return restartOnFreshThread(agent, prompt, opts, oldEntry,
    `🧠 The conversation grew long — summarized it (auto-compact) and continuing in this new thread ` +
    `so ${brainLabel(agent)} can keep up`, "_compacted");
}

// REACTIVE recovery (see maybeRecover): the backend already rejected the request as
// too big (overflow or rate/TPM). Same summarize → fresh-thread restart, one attempt.
function autoRecoverOverflow(agent, prompt, opts, oldEntry) {
  return restartOnFreshThread(agent, prompt, opts, oldEntry,
    `⚠ ${brainLabel(agent)} could not take the full context — summarized it and moved the work to this new thread automatically`,
    "_recovered");
}

// ---------------------------------------------------------------- ceo flow
// Talking to the CEO is the gimmick chain-of-command: the Director (main)
// walks over, takes the order, replies with a plan, and may delegate via
// `DELEGATE: <agent_id> :: <instruction>` lines — each spawns a real
// session for that agent (plus a little walk in the world).
// name + role only (the Director reads GET /registry for the full picture) and
// memoized — this is re-injected on every CEO order / delegation report.
let _teamListCache = null, _teamListKey = "";
function teamList() {
  const ids = Object.keys(reg.agents).filter((id) => id !== "ceo" && id !== "main").sort();
  const brainOf = (a) => a.model || a.provider || "claude";
  // Include the brain in the cache key so a model change refreshes the list.
  const key = ids.map((id) => { const a = reg.agents[id];
    return `${id}:${a.name}:${a.role}:${brainOf(a)}`; }).join("|");
  if (_teamListKey === key && _teamListCache != null) return _teamListCache;
  _teamListKey = key;
  // Show each teammate's fixed brain so the Director can route a task to the agent
  // whose model fits — without changing anyone's model.
  _teamListCache = ids.map((id) => { const a = reg.agents[id];
    return `- ${id}: ${a.name}, ${a.role} · 🧠 ${brainOf(a)}`; })
    .join("\n") || "(no other staff yet)";
  return _teamListCache;
}

// The Director can delegate from ANY conversation — talking to him directly
// in his own pane works exactly like an order through the CEO.
function directorNote() {
  const places = Object.entries(reg.places)
    .map(([n, f]) => `  - "${n}" → ${f}`).join("\n") || "  (none yet — the owner sets them in 🗂)";
  const projList = projects.slice(-8)
    .map((p) => `  - ${p.name} → ${p.dir}`).join("\n") || "  (none yet)";
  const codexLine = (typeof codex !== "undefined" && codex.agentNote()) ? `

CODEX — a second coding agent the office can call in. For a self-contained coding sub-task that
suits it (when the owner asks for Codex, or when a parallel pair of hands on code is worth it), write:
DELEGATE: codex @ <project name> :: <clear, self-contained task>
The office runs Codex inside that project (it may edit files there) and reports its result back to
you like a teammate's. You stay responsible for reviewing what it did.` : "";
  return `

<system-capability>
You are the Director. Your team (each with the brain 🧠 the owner gave them):
${teamList()}
Each teammate runs on its OWN fixed brain (model) — and so do you. When a task suits a
particular model, you do NOT switch models: you DELEGATE it to the teammate who already
has that brain. You never change anyone's brain, or your own — that's the owner's 🧠
editor, not your call. Your job is to analyze the task and route it, never to swap models.
To hand work to a member, include a line EXACTLY in this format:
DELEGATE: <agent_id> :: <clear, self-contained instruction>
When the work belongs inside a registered project, ROUTE it explicitly:
DELEGATE: <agent_id> @ <project name> :: <instruction>
(the member then runs INSIDE that project's directory — its claude session
lives there, the owner can resume it, and the project lights up as working).
One line per assignment — dispatched automatically; their result is reported
back to you when they finish, so you can answer questions or follow up.
IMPORTANT: prose like assigning work in words does NOTHING — only the
DELEGATE line dispatches work.
Only when a task has several genuinely independent parts worth running in parallel (researching several
topics at once, checking unrelated files) should you tell the assignee to "split into sub-agents" —
ordinary work is cheaper done directly. An example of a task worth splitting:
DELEGATE: <agent_id> :: research A, B and C in parallel — end your answer with one SUB: line per topic.

PROJECT SYSTEM — registered places (short name → folder):
${places}
Existing projects:
${projList}
When the owner asks for a new project (e.g. "create project test in the library"), YOU create it,
with this protocol line (the office creates and registers it at once):
PROJECT: <project name> @ <place name or full path>
then hand out the work routed to that project: DELEGATE: <agent_id> @ <project name> :: <task>
Very important: never tell a member to create the project themselves, and never do a project's work
outside a DELEGATE @ line — otherwise the work does not actually run "inside" the project (the owner
cannot resume the session). Never create a project the owner did not ask for.

TASK BOARD — every delegation becomes a card on the office board (📋 TASKS), owned by the assignee,
and moves to done when they finish. When the owner asks what is going on, the board is the answer:
GET http://127.0.0.1:8787/tasks/board. You can add a card yourself with POST /tasks (see office-tasks).

DEFINITION OF DONE — work is "done" only when its result "has taken effect in the running system" and
you have verified it — not merely "the files are written". Before reporting to the owner that something
is done, confirm the change is actually in use (something built or edited in a project or a mirror has
no effect until it is deployed to where the system really loads it, reloaded, and the running
version/behaviour checked against what was made). Plugins in particular: they run from plugins/<id>/
only — if the team built or edited elsewhere, copy it into plugins/<id> (never over data/), reload, then
check GET /plugins shows the new version and the log has no load failure before calling it done (use the
"Plugin Builder" skill). "Built" ≠ "running". Pushing to git or the Hub is a separate step that always
needs the owner's approval and is never part of "done" by default.${codexLine}
</system-capability>`;
}

function ceoFlow(prompt, session, project, opts = {}) {
  broadcast({ type: "ceo.summon", agent: "main" });
  // Mirror app/CLI CEO conversations out to connected channels (#121). NOT set
  // for channel-origin turns — their reply already rides back, so relaying would
  // echo. Guarded so it's a no-op without a connected channel.
  if (opts.relay) try { channels.relay("👤 " + prompt); } catch {}
  const wrapped =
    `The owner (CEO) has called you over and given this order in person:\n` +
    `"""${prompt}"""\n\n` +
    `Your team:\n${teamList()}\n\n` +
    `Decide how to execute. For anything a team member should own, include a line:\n` +
    `DELEGATE: <agent_id> :: <clear instruction for them>\n` +
    `(exact format, one per assignment — these are dispatched automatically, and ` +
    `each member's result will be REPORTED BACK to you when they finish. ` +
    `Prose alone dispatches NOTHING — only DELEGATE lines do). ` +
    `Anything not delegated you handle yourself. Reply to the owner with a short ` +
    `plan in the language they used.` + directorNote() + autoNote();
  // 🤖 AUTO: a fresh order starts a fresh chain (the round budget resets), and if
  // the Director ends this turn still owing work, it opens the next turn itself.
  const keyRef = { key: session || "" }, dele = { hit: false };
  const df = makeDelegateFilter(0, () => keyRef.key, () => { dele.hit = true; });
  return runClaude("main", wrapped, {
    session,
    project,
    qvec: opts.qvec,          // the caller embedded the owner's words already
    logPrompt: opts.logPrompt || ("👑 (CEO) " + prompt),
    filterText: (t) => stripStatus(df(t)),
    onEntry: (k) => { keyRef.key = k; autoRounds.delete(k); },
    onDone: autoContinue("main", project, keyRef, (out, ok) => {
      if (opts.relay && ok && out) try { channels.relay("👑 " + stripStatus(out)); } catch {}
      if (opts.onDone) opts.onDone(stripStatus(out), ok);   // channels/CLI hook the reply ride-back here
    }, true, dele),
  });
}

// ---------------------------------------------------------------- report-back
// Delegation is a ROUND TRIP: when a delegate finishes (or asks something
// back), its final text is fed to the Director, who may answer / follow up
// via more DELEGATE lines (bounded depth), and finally writes the summary
// the CEO actually reads. Director turns are serialized — two parallel
// --resume forks of one thread would race its history.

const dirQueue = [];
let dirBusy = false;
function queueDirectorTurn(start) {
  dirQueue.push(start);
  pumpDirector();
}
function pumpDirector() {
  if (dirBusy || !dirQueue.length) return;
  dirBusy = true;
  dirQueue.shift()(() => { dirBusy = false; pumpDirector(); });
}

// Appended to EVERY delegated instruction. A teammate is a one-shot `claude -p`
// process, so the daemon can't "nudge it to keep going" — the only lever is the
// prompt. Without this, an agent tends to do the first step and stop, waiting for
// the Director to hand it the next one (the "งานไม่ต่อเนื่อง" the owner reported).
// This tells it to OWN the task end-to-end and decide within its remit, while
// PRESERVING the real gates (irreversible / outward actions still need approval).
const DELEGATE_NOTE = `

<work-autonomy>
This is work the Director handed to you to carry THROUGH TO THE END — not "do the first step and
wait for the next instruction". Complete every step yourself until it is genuinely done and verified:
break it down on your own, make the detailed decisions that fall within your expertise and role without
asking back, and when you meet a small fork, pick the reasonable option and keep going. Stop to ask the
Director back only when it is truly necessary — exactly three cases:
(a) a credential or access you cannot obtain yourself; (b) the task is so ambiguous that a wrong guess
would send the result the wrong way entirely; (c) something hard to reverse or outward-facing (pushing to
git or the Hub, deleting things, sending a message outside, spending money), which always needs the
owner's approval first. When you finish, report the result that is actually done — not mid-way progress.
If one of the exceptions above blocks you, report briefly what blocks you and what you need, then wait.
In short: own the task end-to-end, decide within your remit, only ask back when truly blocked.
</work-autonomy>`;

// ---------------------------------------------------------------- 🤖 AUTO mode
// "ทำต่อเอง" (reg.autoPilot, opt-in, off by default). The owner's complaint: the
// team stops mid-job to ask an opinion and the work sits there until they come
// back. A teammate is a one-shot `claude -p` — nothing can nudge it mid-run — so
// the only lever is to START THE NEXT TURN. Every owner-facing run therefore ends
// with one machine-readable STATUS line: CONTINUE means "there is more to do",
// and the office immediately opens the next turn on the SAME thread instead of
// waiting for a human. Bounded to AUTOPILOT_MAX rounds per chain so a confused
// agent can't burn tokens forever, and BLOCKED still stops dead: missing
// credentials and irreversible/outward actions stay the owner's call. This is
// about not waiting for an OPINION — it never widens what an agent may do (tool
// permissions are the separate 🔓 auto-approve switch).
const AUTOPILOT_MAX = Number(process.env.OFFICE_AUTOPILOT_MAX) || 8;
const autoRounds = new Map();   // thread key -> rounds already spent in this chain

function autoNote() {
  if (!reg.autoPilot) return "";
  return `

<autopilot>
Keep-going mode (AUTO) is ON: the owner is not watching the screen and nobody will
answer a question mid-task — asking one only parks the work. Decide on the owner's
behalf using the best information you have, pick the most reasonable option, state your
assumptions briefly, and carry the work through to a real finish (do it, don't say you
will).
End EVERY message with exactly one status line, always the last line:
STATUS: DONE — genuinely finished, verified, nothing left hanging
STATUS: CONTINUE — <the next step you will take yourself>  (the office opens a new turn immediately)
STATUS: BLOCKED — <what the owner must do or decide>  (only two cases: a credential or
permission you cannot obtain yourself; or something irreversible or outward-facing such
as push, deploy, deleting data, sending a message outside, or spending money)
Never use BLOCKED as a way to ask an opinion. If you merely want to know which way the
owner would prefer, choose one and CONTINUE.
In short: decide it yourself, keep going, and end every message with exactly one STATUS line.
</autopilot>`;
}

// Wrap a run's onDone so AUTO can open the next turn itself. keyRef is filled in
// by runClaude's onEntry — the thread the run actually landed on is what we must
// resume (and what the round counter is keyed by).
// `dele.hit` = this turn handed work to a teammate; the office is NOT idle and the
// report-back will drive what comes next, so AUTO must keep its hands off.
function autoContinue(agent, project, keyRef, next, isDirector, dele) {
  return (text, ok) => {
    if (next) { try { next(text, ok); } catch (e) { console.error("[auto] next:", e); } }
    if (!reg.autoPilot || !ok) return;
    if (dele && dele.hit) return;
    const key = keyRef.key || "";
    const st = readStatus(text);
    const kind = autoVerdict(text);
    if (kind !== "CONTINUE") {
      autoRounds.delete(key);
      // A real block is the one thing worth interrupting the owner for — send it
      // to wherever they actually are (Telegram/Discord/…), not just the chat.
      if (kind === "BLOCKED" && st && st.note) {
        const an = (reg.agents[agent] || {}).name || agent;
        approvals.ask({ kind: "blocked", agent, title: `${an} is blocked`, detail: st.note,
          meta: { key, project, isDirector: !!isDirector } });
      }
      return;
    }
    const n = (autoRounds.get(key) || 0) + 1;
    const an = (reg.agents[agent] || {}).name || agent;
    if (n > AUTOPILOT_MAX) {
      autoRounds.delete(key);
      broadcast({ type: "chat.message", agent, session: key,
        text: `🤖 AUTO: ${an} carried on alone for ${AUTOPILOT_MAX} rounds and the work is still not done — ` +
          `stopping here so it can't loop forever; say "continue" to go on` });
      return;
    }
    autoRounds.set(key, n);
    broadcast({ type: "chat.message", agent, session: key,
      text: `🤖 AUTO — not waiting for the owner: carrying on (round ${n}/${AUTOPILOT_MAX})` });
    const cont =
      `Carry on with the outstanding work now — the owner is away, don't wait for an answer.\n` +
      (st && st.note ? `The next step you named yourself: ${st.note}\n` : "") +
      `Where there's a choice, decide it yourself. Finish it properly and verify it before reporting.` + autoNote();
    // A breath between turns: the office reads as a team working, not a loop.
    setTimeout(() => {
      const d2 = { hit: false };
      const df = isDirector ? makeDelegateFilter(0, key, () => { d2.hit = true; }) : null;
      runClaude(agent, cont, {
        session: key || undefined, project,
        logPrompt: `🤖 AUTO: carrying on (round ${n}/${AUTOPILOT_MAX})`,
        filterText: df ? (t) => stripStatus(df(t)) : (t) => stripStatus(t),
        onEntry: (k) => { keyRef.key = k; },
        onDone: autoContinue(agent, project, keyRef, undefined, isDirector, d2),
      });
    }, 1500);
  };
}

// DELEGATE:-line parser shared by the CEO order and every report-back turn.
// onHit fires per dispatched assignment ("did he hand off more work?").
function makeDelegateFilter(depth, session, onHit) {
  // `session` may be a string or a GETTER. On the owner-facing paths the filter is
  // built before the run starts, when a fresh thread has no key yet; a value frozen
  // then is `undefined`, and the report-back 4.5 s later resolves it as "the latest
  // thread" — which a job, a heartbeat or a social turn may have moved. A getter
  // reads keyRef at dispatch time, so the result comes home to the thread the order
  // was given on. (PR #41 — found and first fixed by @sbrasesco.)
  const sessionNow = () => (typeof session === "function" ? (session() || undefined) : session);
  return (text) => {
    const keep = [];
    for (const ln of String(text).split("\n")) {
      // PROJECT: <name> @ <place ชื่อย่อ | full path> — the Director creates
      // and registers a project HIMSELF, daemon-side, before any DELEGATE in
      // the same reply dispatches. This is how new work gets a real home:
      // the assignee then runs INSIDE that directory from its first message.
      const pj = ln.match(/^\s*PROJECT:\s*(.+?)\s*@\s*(.+?)\s*$/);
      if (pj) {
        const nm = pj[1].trim(), loc = pj[2].trim();
        try {
          const proj = reg.places[loc] ? createProject(nm, loc, "")
            : createProject(nm, "", loc);
          keep.push(`📁 Created project "${proj.name}" → ${proj.dir}`);
        } catch (e) {
          // Already registered = fine (idempotent for routing); real errors show.
          if (projectByName(nm)) keep.push(`📁 Project "${nm}" already exists — using it`);
          else keep.push(`📁⚠️ Could not create project "${nm}": ${e.message}`);
        }
        continue;
      }
      // DELEGATE: <agent> :: <job>   — or, routed into a workspace:
      // DELEGATE: <agent> @ <project name> :: <job>
      const m = ln.match(/^\s*DELEGATE:\s*([^:@]+?)(?:\s*@\s*([^:]+?))?\s*::\s*(.+)$/);
      // 🧑‍💻 DELEGATE: codex @ <project> :: <task> — the office runs Codex inside that
      // project and reports back like a teammate's result. Only when Codex is here.
      if (m && /^codex$/i.test(m[1].trim()) && codex.detect().installed && codex.settings().enabled) {
        const inst = m[3].trim(), projName = (m[2] || "").trim();
        if (onHit) onHit();
        notifyChannels(`🧑‍💻 → Codex${projName ? " @ " + projName : ""}: ${inst.slice(0, 200)}`);
        let card = null;
        try { card = tasks.create({ title: "🧑‍💻 " + inst.slice(0, 120), detail: inst, kind: "delegation", owner: "main", project: projName, status: "doing", source: { kind: "codex", ref: sessionNow() || "" } }); } catch {}
        Promise.resolve().then(() => codexMission("exec", { task: inst, project: projName }, "main"))
          .then((r) => {
            if (card) { try { tasks.move(card.id, r.ok ? "done" : "waiting"); } catch {} }
            const text = (r.ok ? r.text : ("Codex failed: " + (r.error || "unknown error") + (r.text ? "\n" + r.text : ""))) +
              (r.diff && r.diff.files ? `\n\n[changes in ${r.diff.project || projName || "the workspace"}: ${r.diff.files} file(s) — ${r.diff.summary || ""}]` : "\n\n[no file changes]");
            reportToMain("codex", text, !!r.ok, depth, sessionNow());
          })
          .catch((e) => { if (card) { try { tasks.move(card.id, "waiting"); } catch {} } reportToMain("codex", "Codex could not run: " + (e && e.message), false, depth, sessionNow()); });
        continue;
      }
      // Accept the agent id OR its display name (models love names).
      let tgt = null;
      if (m) {
        const key = m[1].trim();
        tgt = reg.agents[key] ? key
          : Object.keys(reg.agents).find((id) =>
              (reg.agents[id].name || "").toLowerCase() === key.toLowerCase());
      }
      if (tgt && tgt !== "ceo" && tgt !== "main") {
        broadcast({ type: "task.delegated", agent: "main", target: tgt });
        notifyChannels(`🕊 → ${(reg.agents[tgt] && reg.agents[tgt].name) || tgt}: ${String(m[3] || "").trim().slice(0, 200)}`);
        if (onHit) onHit();
        const inst = m[3];
        const t = tgt;
        const projName = m[2];
        // Dispatch AFTER the hand-over walk — and resolve the project then,
        // so a PROJECT: line earlier in this very reply has taken effect.
        setTimeout(() => {
          // Project routing: a delegate enters a project ONLY when explicitly
          // routed `@ project` or when the task text names one. It must NOT
          // inherit the Director's currently-open project — that silently
          // dragged unrelated team work into whatever project the Director last
          // touched ("agents wander into random projects"). No project → the
          // shared workspace, on a fresh thread (see session below).
          const proj = (projName && projectByName(projName)) ||
            projectFromPrompt(inst);
          // LOCK (reverse): if the owner has this project's window open, an
          // agent must NOT enter it — report back so the Director re-plans
          // (and the two never collide inside one working tree).
          if (proj && projWin[proj]) {
            reportToMain(t, `The owner currently has project "${projName || proj}" open in a window — ` +
              `it cannot be entered right now; wait until the owner closes that window.`, false, depth, sessionNow());
            return;
          }
          // 📋 A delegation is a card on the board, owned by the assignee, from
          // "doing" to "done" (or "waiting" when the task failed and needs a human).
          let card = null;
          try { card = tasks.create({ title: inst.replace(/\s+/g, " ").slice(0, 120), detail: inst, kind: "delegation", owner: t, project: proj ? ((projects.find((p) => p.id === proj) || {}).name || proj) : "", status: "doing", source: { kind: "delegation", ref: (sessionNow() || "") + ":" + Date.now() } }); } catch {}
          const tl = sess[t] || [];
          const te = tl.length ? tl.reduce((a, b) => (a.ts > b.ts ? a : b)) : null;
          // Carry the autonomy mandate on both the first run AND any auto-resume.
          const dinst = inst + DELEGATE_NOTE;
          runClaude(t, dinst, {
            project: proj,
            // No project → a FRESH workspace thread so the agent never inherits a
            // stale project binding from its previous task. With a project, fork a
            // new thread only when the agent's latest one lives elsewhere.
            session: proj ? ((!te || te.proj !== proj) ? "new" : undefined) : "new",
            resumable: true, resumePrompt: dinst,   // delegated work auto-resumes after a limit/restart
            onDone: (out, ok) => {
              // Never overwrite a waiting/todo the agent set on purpose (reports owed).
              if (card) { try { tasks.settleDelegation(card.id, ok); } catch {} }
              verifyThenReport(t, inst, out, ok, depth, sessionNow(), proj);
            },
          });
        }, 4500);
      } else keep.push(ln);
    }
    return keep.join("\n").trim();
  };
}

// Optional QA gate (reg.verifyDelegated, default off): before a delegate's result
// goes back to the Director, a skeptical reviewer pass — running as the same agent so
// it has the project's tools/cwd, but on a FRESH thread so it inspects the work with
// fresh eyes — checks it's genuinely done. On real problems it hands the work back to
// the assignee ONCE (resuming their thread), then reports. Never recurses; never blocks
// (any reviewer failure ships the original result).
function verifyThenReport(fromId, task, out, ok, depth, session, proj) {
  // Eco mode skips the QA double-pass — it re-runs a whole review turn per
  // delegated task, the single biggest optional token cost in the office.
  if (!reg.verifyDelegated || reg.ecoMode || !ok) return reportToMain(fromId, out, ok, depth, session);
  const a = reg.agents[fromId] || { name: fromId };
  // Snapshot the assignee's WORK thread now — before the review run spawns a new one.
  const wl = sess[fromId] || [];
  const workSess = wl.length ? wl.reduce((x, y) => (x.ts > y.ts ? x : y)).key : undefined;
  const reviewPrompt =
    `You are a STRICT reviewer. Your teammate ${a.name} was given this task:\n` +
    `"""${String(task).slice(0, 2000)}"""\n\nThey reported this result:\n` +
    `"""${String(out || "").slice(0, 4000)}"""\n\n` +
    `Independently inspect the actual files/project with your tools and judge whether the ` +
    `task is genuinely and fully done and correct. Reply with EXACTLY one of:\n` +
    `• A line "APPROVED" — if the work is complete and correct.\n` +
    `• A line "ISSUES:" then a short bullet list of REAL problems or missing pieces.\n` +
    `Be skeptical but fair — only raise concrete problems, not style nitpicks.`;
  runClaude(fromId, reviewPrompt, {
    project: proj, session: "new", noSub: true,
    logPrompt: `🔍 Reviewing ${a.name}'s work before it goes to the CEO`,
    onDone: (verdict, vok) => {
      const txt = String(verdict || "");
      const flagged = vok && /(^|\n)\s*ISSUES\s*:/i.test(txt) && !/^\s*APPROVED\s*$/im.test(txt);
      if (!flagged) return reportToMain(fromId, out, ok, depth, session);  // approved / inconclusive → ship
      // One fix-back loop: hand the findings to the assignee on their own thread, then
      // report the revised result (no second review — bounded).
      const fixPrompt =
        `A reviewer checked your work on the earlier task and found problems:\n` +
        `"""${txt.slice(0, 3000)}"""\n\nFix them now, then give your updated result.`;
      runClaude(fromId, fixPrompt, {
        project: proj, session: workSess, noSub: true,
        logPrompt: `🛠 ${a.name} fixes the work per review`,
        onDone: (out2, ok2) =>
          reportToMain(fromId, `${out2}\n\n(reviewed + fixed per review)`, ok2, depth, session),
      });
    },
  });
}

function reportToMain(fromId, text, ok, depth, session) {
  const a = reg.agents[fromId] || { name: fromId };
  const wrapped =
    `Report back from your team member ${a.name} (${fromId})` +
    (ok ? "" : " — THE TASK FAILED") + `:\n` +
    `"""${String(text || "(no result)").slice(0, 6000)}"""\n\n` +
    (depth < 2
      ? `If they asked you a question or something is missing, answer / follow ` +
        `up with a line: DELEGATE: ${fromId} :: <your answer or next instruction> ` +
        `(exact format — it resumes their session with full context). ` +
        `If the work is complete, write the final summary for the owner (CEO): ` +
        `clear, concrete, in the language of the original order.`
      : `Write the final summary for the owner (CEO) now — clear, concrete, in ` +
        `the language of the original order. Do not delegate further.`);
  queueDirectorTurn((release) => {
    const dele = { hit: false };
    const keyRef = { key: session || "" };
    const df = depth < 2 ? makeDelegateFilter(depth + 1, () => keyRef.key, () => { dele.hit = true; }) : null;
    runClaude("main", wrapped + autoNote(), {
      session,
      noSub: true,
      logPrompt: `📨 Report from ${a.name}`,
      filterText: df ? (t) => stripStatus(df(t)) : (t) => stripStatus(t),
      onEntry: (k) => { keyRef.key = k; },
      // 🤖 AUTO hooks the summary turn: this is where the office used to go quiet
      // ("…so which would you like?") until the owner came back to answer.
      onDone: autoContinue("main", undefined, keyRef, (_finalText, fOk) => {
        release();
        // No further hand-offs → that WAS the summary: walk it to the boss.
        if (!dele.hit && fOk) {
          broadcast({ type: "ceo.report", agent: "main" });
          // Follow-from-the-phone: the finished-work summary (with any preview
          // images ridden along as photos) also lands on Telegram/Discord/….
          notifyChannels(_finalText && "📨 " + stripStatus(_finalText));
        }
      }, true, dele),
    });
  });
}

// ---------------------------------------------------------------- sub-agents
// An agent that replied with SUB: lines fans out into parallel ghost clones.
// Each ghost gets its own labeled session in the "@sub" bucket; when the
// last one reports back, the parent thread is resumed for a synthesis turn.

function runSubAgents(parentId, parentEntry, tasks, onDone) {
  const stamp = Date.now();
  broadcast({ type: "subagent.split", agent: parentId, count: tasks.length,
    session: parentEntry.key });
  const results = new Array(tasks.length).fill(null);
  let done = 0;
  tasks.forEach((t, i) => {
    const subId = parentId + "#s" + (i + 1);
    const entry = { key: "u" + stamp + "_" + i, sid: null, ts: Date.now(),
      title: t.replace(/\s+/g, " ").slice(0, 60), sub: true, parent: parentId,
      proj: parentEntry.proj,
      log: [{ who: "you", text: "👻 " + t, ts: Date.now() }] };
    sess["@sub"] = sess["@sub"] || [];
    sess["@sub"].push(entry);
    saveSess();
    // Slight stagger: the ghosts peel off one by one (and stay kind to the CPU).
    setTimeout(() => {
      broadcast({ type: "subagent.spawned", agent: parentId, sub: subId, n: i,
        text: t, session: entry.key });
      runSub(parentId, subId, t, entry, (text, ok) => {
        results[i] = { task: t, text, ok };
        entry.ok = ok;
        saveSess();
        broadcast({ type: "subagent.done", agent: parentId, sub: subId, n: i,
          ok, session: entry.key });
        if (++done === tasks.length) synthesize();
      });
    }, i * 1500);
  });
  function synthesize() {
    const okResults = results.filter((r) => r.ok && r.text);
    // Every ghost failed → nothing to synthesize. Don't burn a synthesis call;
    // hand the failure straight back so the Director can re-plan.
    if (!okResults.length) {
      if (onDone) try { onDone("(every sub-agent failed)", false); } catch {}
      return;
    }
    const failed = results.length - okResults.length;
    // Feed only the succeeded outputs (trims input, too).
    const report = okResults.map((r, i) => `--- SUB ${i + 1}: ${r.task}\n${r.text}`).join("\n\n") +
      (failed ? `\n\n(${failed} sub-agent(s) failed — skipped)` : "");
    runClaude(parentId,
      `All your sub-agents have reported back:\n\n${report}\n\n` +
      `Now synthesize the FINAL answer to the user's original request (earlier ` +
      `in this conversation), in the user's language. Complete but concise.`,
      { session: parentEntry.key, noSub: true, onDone,
        logPrompt: `👻 all ${tasks.length} sub-agents reported back — synthesizing` });
  }
}

// One ghost: a lean twin of runClaude. Pre-created "@sub" entry, parent's
// tools, no skills preamble, no resume, and never splits further.
// 🧠 Ghosts run on the parent's brain, so a SUB: split on an LM Studio agent is
// the same fan-out that overran the KV cache — they take a local-model slot too.
function runSub(parentId, subId, taskText, entry, onDone) {
  const pa = reg.agents[parentId] || {};
  const prov = pa.provider || reg.defaultProvider || "claude";
  const lane = localSlots.laneFor(prov);
  if (!lane || !brainRoute(parentId).ok) return runSubNow(parentId, subId, taskText, entry, onDone, () => {});
  let parked = null;
  const res = lane.enter({ agent: parentId, sub: subId, key: entry.key, kind: "ghost",
    onCancel: (why) => {
      try { entry.log.push({ who: "agent", text: "⏹ " + why, ts: Date.now() }); saveSess(); } catch {}
      onDone("(" + why + ")", false);
    } },
    (release) => {
      if (parked) {
        entry.log.push({ who: "agent", text: localslots.startLine(prov, Date.now() - parked.at), ts: Date.now() });
        saveSess();
      }
      runSubNow(parentId, subId, taskText, entry, onDone, release);
    });
  if (res.queued) {
    parked = { at: Date.now() };
    const line = localslots.waitLine(prov, res);
    entry.log.push({ who: "agent", text: line, ts: Date.now(), queued: true });
    saveSess();
    console.log(`[localslots] ghost ${subId} queued on ${prov} (${res.running}/${res.limit} running, #${res.position} in line)`);
    broadcast({ type: "chat.message", agent: parentId, sub: subId, text: line, session: entry.key });
  }
}
function runSubNow(parentId, subId, taskText, entry, onDone, releaseSlot) {
  const a = reg.agents[parentId] || { name: parentId, role: "Staff" };
  const picked = a.tools && a.tools.length ? a.tools
    : ["Read", "Glob", "Grep", "WebSearch", "WebFetch"];
  const mcpNames = picked.filter((t) => t.startsWith("mcp:"))
    .map((t) => t.slice(4)).filter((n) => reg.mcpServers[n]);
  let tools = picked.filter((t) => !t.startsWith("mcp:")).join(",");
  let mcpConfig = null;
  if (mcpNames.length) {
    const conf = { mcpServers: {} };
    for (const n of mcpNames) {
      conf.mcpServers[n] = mcpEntry(reg.mcpServers[n]);
    }
    mcpConfig = path.join(STATE_DIR, `mcp_${parentId.replace(/[^\w-]/g, "_")}_sub.json`);
    fs.writeFileSync(mcpConfig, JSON.stringify(conf));
    tools += (tools ? "," : "") + mcpNames.map((n) => `mcp__${n}`).join(",");
  }
  const args = ["-p", "--output-format", "stream-json", "--verbose",
    "--allowedTools", tools,
    "--settings", path.join(WORKSPACE, ".claude", "settings.json")];
  if (mcpConfig) args.push("--mcp-config", mcpConfig);
  // Ghosts inherit the parent's native skills (additive — ghosts had none before).
  if (reg.nativeSkills !== false) {
    try {
      skillsSync.syncAgent(AGENTS_DIR, parentId, (a.skills) || [], reg.skills);
      args.push("--add-dir", skillsSync.agentDir(AGENTS_DIR, parentId));
    } catch {}
  }
  // Ghosts work where their parent works (project-bound threads included).
  const sharedCwd = (entry.proj && projectDir(entry.proj)) || WORKSPACE;
  const projCwd = entry.proj ? projectDir(entry.proj) : null;
  // ...except when the owner has asked for isolation. Ghosts are the one place
  // the office runs several sessions at once in one directory, which is a race
  // no amount of care wins. A worktree is the same repo, checked out separately,
  // so two ghosts editing one file simply cannot see each other's edits.
  //
  // Off by default on purpose: it MOVES where a ghost's edits land. They arrive
  // as a branch to merge instead of as changes already in the working tree, and
  // that is not a thing to switch on under someone without asking.
  // Only for PROJECT work. The plain workspace lives inside the office's own
  // repository, so isolating there would put a ghost's notes on an office
  // branch instead of in the workspace — surprising, and not what this is for.
  const wt = (reg.ghostWorktrees === true && projCwd)
    ? worktree.create(projCwd, subId) : null;
  const subCwd = wt ? wt.dir : sharedCwd;
  // The parent writes jobs the obvious way — "in C:\work\game, edit shared.txt" —
  // and a ghost handed an absolute path uses it, walking straight out of its own
  // checkout and back in with its siblings. Measured, not guessed: the first
  // end-to-end run had two ghosts overwrite each other from inside perfectly
  // good private checkouts.
  const job = wt ? worktree.rewritePaths(taskText, projCwd, wt.dir) : taskText;
  // Ghosts run on the parent agent's backend (the swappable brain).
  const route = brainRoute(parentId);
  if (route.modelArgs.length) args.push(...route.modelArgs);
  // A ghost runs where its parent runs — same backend, same box.
  const child = spawnAgent(parentId, args, {
    cwd: subCwd,
    env: { ...process.env, ...(reg.apiKeys || {}), ...route.env, OFFICE_ADAPTER: "1", OFFICE_AGENT: subId, OFFICE_TASK: entry.key },
  });
  child.stdin.write(
    `You are a temporary SUB-AGENT — a parallel clone of "${a.name}" (${a.role}) ` +
    `at this AI office.` +
    (a.prompt ? `\nParent persona:\n${a.prompt}\n` : "\n") +
    `You were split off for ONE focused job. Do it fast and directly; your final ` +
    `message must BE the result (data, findings, answer) — no meta talk, no asking ` +
    `back. Reply in the language of the job. Never split further.\n` +
    // Isolation is only real if the INSTRUCTIONS agree with it. Saying which
    // directory is home stops a ghost drifting back out to the shared one.
    (wt
      ? `\nYou have your OWN private checkout of this project at ${wt.dir}. Other ` +
        `clones are working on the same project at the same time, each in their own ` +
        `copy. Do every part of this job inside YOUR directory — never reach outside ` +
        `it, even if some other path looks like the same project. Your changes are ` +
        `collected from there when you finish.\n`
      : "") +
    `\nJOB: ${job}`);
  child.stdin.end();
  let buf = "", lastText = "", finished = false;
  const finish = (ok) => {
    if (finished) return;
    finished = true;
    clearTimeout(watchdog);
    try { releaseSlot(); } catch {}   // 🧠 free the local-model slot before the parent synthesizes
    // Settle the worktree even when the run FAILED: a ghost that was killed
    // half way through still wrote real files, and throwing them away is worse
    // than leaving a branch nobody merges.
    if (wt) {
      try { lastText += worktree.settle(wt, taskText); }
      catch (e) { console.error("[worktree] settle:", e.message); }
    }
    onDone(lastText, ok);
  };
  // Ghosts are short-lived by contract — a stuck one is reaped, its slot
  // reported as failed, so the parent's synthesis always happens.
  const watchdog = setTimeout(() => {
    killTree(child);
    finish(false);
  }, 6 * 60000);
  child.stdout.on("data", (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.type === "assistant" && m.message && Array.isArray(m.message.content)) {
        for (const b of m.message.content) {
          if (b.type === "tool_use") {
            const call = toolDetails.newId();
            entry.log.push({ who: "tool", text: b.name, ts: Date.now(), id: call });
            while (entry.log.length > 200) entry.log.shift();
            saveSess();
            // Match the main-agent path: the redacted summary is kept per
            // thread; live Dev Mode details are redacted; the journal stays plain.
            toolDetails.record("@sub", entry, call, devmode.toolDetail(b.name, b.input));
            const progress = { type: "subagent.progress", agent: parentId, sub: subId,
              tool: b.name, session: entry.key, id: call };
            broadcast(devmode.progressEvent(progress, b.input, reg.devMode === true), progress);
          } else if (b.type === "text" && b.text.trim()) {
            lastText = b.text;
            entry.log.push({ who: "agent", text: b.text.slice(0, 8000), ts: Date.now() });
            while (entry.log.length > 200) entry.log.shift();
            entry.ts = Date.now();
            saveSess();
            broadcast({ type: "chat.message", agent: parentId, sub: subId,
              text: b.text, session: entry.key });
          }
        }
      } else if (m.type === "result") {
        if (m.session_id) { entry.sid = m.session_id; saveSess(); }
        statBump(m.is_error ? "failed" : "done", null, Number(m.total_cost_usd) || 0);
        finish(!m.is_error);
      }
    }
  });
  child.stderr.on("data", (c) => console.error(`[sub:${subId}]`, c.toString().trim()));
  child.on("error", () => finish(false));
  child.on("close", () => finish(!!lastText));
}

// ---------------------------------------------------------------- voice
// Speech-to-text for the office mic: the overlay records WAV in the
// webview, ships it here, and the vault's keys do the listening —
// OpenAI Whisper first, Gemini as the automatic fallback. No Windows
// dictation panel anywhere in the chain.
function voiceTranscribe(buf) {
  return new Promise((resolve, reject) => {
    const keys = reg.apiKeys || {};
    const oa = keys.OPENAI_API_KEY || keys.OPENAI;
    const gm = keys.GEMINI_API_KEY || keys.GEMINI;
    const https = require("https");

    const tryGemini = (err) => {
      if (!gm) {
        return reject(err || new Error(
          "no API key for transcription yet — add OPENAI_API_KEY or GEMINI_API_KEY in ⚙ CONNECT"));
      }
      const body = JSON.stringify({
        contents: [{ parts: [
          { text: "Transcribe this audio EXACTLY as spoken (likely Thai or English). " +
            "Reply with ONLY the transcription text — no quotes, no commentary." },
          { inline_data: { mime_type: "audio/wav", data: buf.toString("base64") } },
        ] }],
      });
      const rq = https.request({
        method: "POST", host: "generativelanguage.googleapis.com",
        path: "/v1beta/models/gemini-flash-latest:generateContent?key=" + gm,
        headers: { "content-type": "application/json",
          "content-length": Buffer.byteLength(body) },
      }, (rs) => {
        const chunks = [];
        rs.on("data", (c) => chunks.push(c));
        rs.on("end", () => {
          // Decode the WHOLE body as UTF-8 once — never `o += chunk`, which splits a
          // multi-byte char (Thai = 3 bytes) across chunks and yields � corruption.
          const o = Buffer.concat(chunks).toString("utf8");
          try {
            const j = JSON.parse(o);
            const t = j.candidates && j.candidates[0] &&
              j.candidates[0].content.parts.map((p) => p.text || "").join("").trim();
            if (t) { auxCost("gemini", COST_RATES.gemini_transcribe_each); resolve(t); }
            else reject(new Error((j.error && j.error.message) || "gemini: empty"));
          } catch (e) { reject(e); }
        });
      });
      rq.setTimeout(45000, () => rq.destroy(new Error("gemini timeout")));
      rq.on("error", reject);
      rq.write(body);
      rq.end();
    };

    if (!oa) return tryGemini(null);
    // OpenAI Whisper — hand-rolled multipart (zero-dep).
    const B = "----bagidea" + Date.now();
    const head = Buffer.from(
      `--${B}\r\ncontent-disposition: form-data; name="model"\r\n\r\nwhisper-1\r\n` +
      `--${B}\r\ncontent-disposition: form-data; name="file"; filename="audio.wav"\r\n` +
      `content-type: audio/wav\r\n\r\n`);
    const body = Buffer.concat([head, buf, Buffer.from(`\r\n--${B}--\r\n`)]);
    const rq = https.request({
      method: "POST", host: "api.openai.com", path: "/v1/audio/transcriptions",
      headers: { authorization: "Bearer " + oa,
        "content-type": "multipart/form-data; boundary=" + B,
        "content-length": body.length },
    }, (rs) => {
      const chunks = [];
      rs.on("data", (c) => chunks.push(c));
      rs.on("end", () => {
        // UTF-8 decode the whole body once (chunk-split multi-byte chars => � garbage).
        const o = Buffer.concat(chunks).toString("utf8");
        try {
          const j = JSON.parse(o);
          if (j.text !== undefined) { auxCost("openai", COST_RATES.openai_whisper_each); resolve(String(j.text).trim()); }
          else tryGemini(new Error((j.error && j.error.message) || "openai: empty"));
        } catch (e) { tryGemini(e); }
      });
    });
    rq.setTimeout(45000, () => rq.destroy(new Error("openai timeout")));
    rq.on("error", (e) => tryGemini(e));
    rq.write(body);
    rq.end();
  });
}

// ---------------------------------------------------------------- tts
// Agent voices (Gemini TTS): anime-flavored presets the owner assigns per
// agent. Agents speak RARELY — a SPEAK: protocol line they add only when a
// short spoken announcement genuinely fits (or the owner asked to be read
// to). Global toggle: reg.tts.
// Voice presets — clearly split ♀ / ♂, each a distinct Gemini prebuilt voice
// with its own emotion + speaking style. `voice` is the Gemini voiceName; the
// realtime-call path derives its voice from this same table (no duplication).
// English labels + styles (global product). The ♀/♂ marker in each label drives
// the picker grouping AND the gender-aware voice preview. `voice` is the Gemini
// prebuilt voiceName. IDs are stable (agents store them) — never rename one.
const VOICE_PRESETS = {
  // ♀ female
  sunny:    { voice: "Aoede",       label: "♀ 🌞 Cheerful",      style: "speak in a cheerful, sunny voice with a smile in it" },
  sweet:    { voice: "Leda",        label: "♀ 🍬 Sweet",         style: "speak in a sweet, soft, gentle young voice" },
  cool:     { voice: "Kore",        label: "♀ ❄️ Cool",          style: "speak calm, cool and confident, like a poised pro" },
  genki:    { voice: "Zephyr",      label: "♀ ⚡ Energetic",      style: "speak fast and excited, bursting with energy" },
  gentle:   { voice: "Achernar",    label: "♀ 🌸 Gentle",        style: "speak softly and gently, calm and soothing" },
  mature:   { voice: "Gacrux",      label: "♀ 🌹 Mature",        style: "speak as a composed, mature woman — steady and trustworthy" },
  easy:     { voice: "Callirrhoe",  label: "♀ 🍃 Easygoing",     style: "speak relaxed and friendly, like a close friend" },
  warmf:    { voice: "Sulafat",     label: "♀ 🧡 Warm",          style: "speak in a warm, tender, kind voice" },
  bright:   { voice: "Autonoe",     label: "♀ ✨ Bright",         style: "speak bright, crisp and articulate" },
  silky:    { voice: "Despina",     label: "♀ 🌙 Silky",         style: "speak in a silky, smooth, soothing tone" },
  pro:      { voice: "Erinome",     label: "♀ 🔷 Professional",   style: "speak clear, neutral and professional" },
  lively:   { voice: "Laomedeia",   label: "♀ 🎉 Lively",        style: "speak lively, bubbly and upbeat" },
  // ♂ male
  boyish:   { voice: "Puck",        label: "♂ 🎈 Playful",       style: "speak like a playful, cheeky, good-humoured young man" },
  warm:     { voice: "Charon",      label: "♂ ☕ Mellow",        style: "speak in a deep, warm, mellow voice" },
  serious:  { voice: "Fenrir",      label: "♂ 🗡 Intense",       style: "speak intense, powerful and driven" },
  polite:   { voice: "Orus",        label: "♂ 🎩 Polite",        style: "speak politely and clearly, a touch formal" },
  deep:     { voice: "Enceladus",   label: "♂ 🌑 Deep",          style: "speak in a deep, low, relaxed late-night-radio voice" },
  clear:    { voice: "Iapetus",     label: "♂ 🔷 Crisp",         style: "speak crisp, brisk and straightforward" },
  narrator: { voice: "Rasalgethi",  label: "♂ 🎙 Narrator",      style: "speak like an engaging documentary narrator" },
  buddy:    { voice: "Achird",      label: "♂ 😄 Friendly",      style: "speak friendly and warm, like a kind big brother" },
  chill:    { voice: "Umbriel",     label: "♂ 🍵 Chill",         style: "speak relaxed and easygoing" },
  smooth:   { voice: "Algieba",     label: "♂ 🎷 Smooth",        style: "speak smooth and laid-back" },
  gravel:   { voice: "Algenib",     label: "♂ 🪨 Gravelly",      style: "speak deep and gravelly" },
  steady:   { voice: "Alnilam",     label: "♂ ⚓ Steady",        style: "speak firm, steady and grounded" },
};
// Each preset is tagged ♀/♂ in its label — read the gender straight off it so a
// voice preview introduces itself correctly (no more everyone saying "ค่ะ").
function voiceGender(presetId) {
  const lbl = (VOICE_PRESETS[presetId] || {}).label || "";
  return lbl.indexOf("♂") >= 0 ? "m" : "f";
}
// Gender- + language-aware self-introduction for the voice preview button.
// Falls back to English for languages we don't have a line for.
const VOICE_INTRO = {
  th: { f: "สวัสดีค่ะ ฉันเป็นเสียงผู้หญิงเสียงหนึ่งของออฟฟิศนี้ ฝากตัวด้วยนะคะ",
        m: "สวัสดีครับ ผมเป็นเสียงผู้ชายเสียงหนึ่งของออฟฟิศนี้ ฝากตัวด้วยนะครับ" },
  en: { f: "Hi there! I'm one of the office's female voices — lovely to meet you!",
        m: "Hey! I'm one of the office's male voices — great to meet you!" },
  ja: { f: "こんにちは、このオフィスの女性ボイスのひとりです。よろしくね！",
        m: "やあ、このオフィスの男性ボイスのひとりだよ。よろしく！" },
};
function voiceIntro(presetId, lang) {
  const g = voiceGender(presetId);
  const L = VOICE_INTRO[lang] || VOICE_INTRO.en;
  return L[g] || VOICE_INTRO.en[g];
}

function pcmToWav(pcm, rate) {
  const hdr = Buffer.alloc(44);
  hdr.write("RIFF", 0); hdr.writeUInt32LE(36 + pcm.length, 4); hdr.write("WAVE", 8);
  hdr.write("fmt ", 12); hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20);
  hdr.writeUInt16LE(1, 22); hdr.writeUInt32LE(rate, 24); hdr.writeUInt32LE(rate * 2, 28);
  hdr.writeUInt16LE(2, 32); hdr.writeUInt16LE(16, 34);
  hdr.write("data", 36); hdr.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([hdr, pcm]);
}

function ttsSpeak(presetId, text, _try = 0) {
  return new Promise((resolve, reject) => {
    const gm = (reg.apiKeys || {}).GEMINI_API_KEY;
    if (!gm) return reject(new Error("GEMINI_API_KEY (⚙ CONNECT) is required for speech"));
    const p = VOICE_PRESETS[presetId];
    if (!p) return reject(new Error("unknown voice: " + presetId));
    // The preview TTS model 500s / overloads now and then — retry a transient hiccup
    // up to twice before giving up (most recover). Config errors above are NOT retried.
    const retryable = (m) => /internal|overload|unavailable|temporar|try again|timeout|\b50\d\b|\b429\b|ECONN|socket|network/i.test(String(m || ""));
    const fail = (e) => {
      if (_try < 2 && retryable(e && e.message)) {
        setTimeout(() => ttsSpeak(presetId, text, _try + 1).then(resolve, reject), 600 * (_try + 1));
      } else reject(e);
    };
    const body = JSON.stringify({
      // Global delivery direction on top of each preset's style — pushes the
      // voices toward a lively, expressive anime feel with natural intonation
      // (emotion, light pacing, never flat/robotic).
      contents: [{ parts: [{ text:
        `Perform this line as a charming, expressive anime character — ${p.style}. ` +
        `Use natural human intonation and real emotion, with a little life and warmth, ` +
        `never flat or robotic. Don't read these directions aloud. Say only:\n` +
        JSON.stringify(String(text).slice(0, 900)) }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: p.voice } } },
      },
    });
    const rq = require("https").request({
      method: "POST", host: "generativelanguage.googleapis.com",
      path: "/v1beta/models/gemini-2.5-flash-preview-tts:generateContent?key=" + gm,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
    }, (rs) => {
      let o = "";
      rs.on("data", (c) => (o += c));
      rs.on("end", () => {
        try {
          const j = JSON.parse(o);
          const part = j.candidates && j.candidates[0] &&
            j.candidates[0].content.parts.find((x) => x.inlineData);
          if (!part) return fail(new Error((j.error && j.error.message) || "tts: no audio"));
          auxCost("gemini", (text || "").length * COST_RATES.gemini_tts_per_char);
          // inlineData = raw 16-bit PCM @24kHz — wrap as WAV for the browser.
          resolve(pcmToWav(Buffer.from(part.inlineData.data, "base64"), 24000));
        } catch (e) { fail(e); }
      });
    });
    rq.setTimeout(45000, () => rq.destroy(new Error("tts timeout")));
    rq.on("error", fail);
    rq.write(body);
    rq.end();
  });
}

// ------------------------------------------------------- image → text (OCR/describe)
// Turn an attached image into TEXT (visual description + verbatim OCR) with a vision
// model, so ANY agent brain can "read" it — even text-only ones like DeepSeek/GLM. The
// original file path still rides in the prompt too, so natively-multimodal brains can
// also Read it directly. Gemini Flash first (cheap), OpenAI gpt-4o-mini as fallback.
function describeImage(filePath, name) {
  return new Promise((resolve, reject) => {
    const keys = reg.apiKeys || {};
    const gm = keys.GEMINI_API_KEY || keys.GEMINI;
    const oa = keys.OPENAI_API_KEY || keys.OPENAI;
    if (!gm && !oa) return reject(new Error("no-vision-key"));
    let buf;
    try { buf = fs.readFileSync(filePath); } catch (e) { return reject(e); }
    if (buf.length > 18 * 1024 * 1024) return reject(new Error("image too large"));
    const ext = String(filePath.split(".").pop() || "png").toLowerCase();
    const mime = ext === "jpg" || ext === "jpeg" ? "image/jpeg"
      : ext === "webp" ? "image/webp" : ext === "gif" ? "image/gif"
      : ext === "bmp" ? "image/bmp" : "image/png";
    const instr = "You are transcribing an image so a colleague who CANNOT see it can " +
      "work with it. Describe what it shows (layout, UI, diagram/chart, people/objects) " +
      "AND transcribe every piece of visible text VERBATIM, preserving the original " +
      "language. Be thorough and factual; do not guess beyond what is visible.";
    const https = require("https");
    if (gm) {
      const body = JSON.stringify({ contents: [{ parts: [
        { text: instr },
        { inline_data: { mime_type: mime, data: buf.toString("base64") } },
      ] }] });
      const rq = https.request({ method: "POST", host: "generativelanguage.googleapis.com",
        path: "/v1beta/models/gemini-flash-latest:generateContent?key=" + gm,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } },
        (rs) => { const chunks = []; rs.on("data", (c) => chunks.push(c)); rs.on("end", () => {
          const o = Buffer.concat(chunks).toString("utf8");
          try { const j = JSON.parse(o);
            const t = j.candidates && j.candidates[0] &&
              j.candidates[0].content.parts.map((p) => p.text || "").join("").trim();
            if (t) { auxCost("gemini", COST_RATES.gemini_transcribe_each); resolve(t); }
            else reject(new Error((j.error && j.error.message) || "gemini: empty")); }
          catch (e) { reject(e); } }); });
      rq.setTimeout(45000, () => rq.destroy(new Error("gemini timeout")));
      rq.on("error", reject); rq.write(body); rq.end();
      return;
    }
    // OpenAI vision (chat/completions with an image_url data URI).
    const body = JSON.stringify({ model: "gpt-4o-mini", max_tokens: 1200, messages: [
      { role: "user", content: [
        { type: "text", text: instr },
        { type: "image_url", image_url: { url: `data:${mime};base64,${buf.toString("base64")}` } },
      ] }] });
    const rq = https.request({ method: "POST", host: "api.openai.com", path: "/v1/chat/completions",
      headers: { authorization: "Bearer " + oa, "content-type": "application/json",
        "content-length": Buffer.byteLength(body) } },
      (rs) => { const chunks = []; rs.on("data", (c) => chunks.push(c)); rs.on("end", () => {
        const o = Buffer.concat(chunks).toString("utf8");
        try { const j = JSON.parse(o);
          const t = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
          if (t) { auxCost("openai", COST_RATES.openai_image_each); resolve(String(t).trim()); }
          else reject(new Error((j.error && j.error.message) || "openai: empty")); }
        catch (e) { reject(e); } }); });
    rq.setTimeout(45000, () => rq.destroy(new Error("openai timeout")));
    rq.on("error", reject); rq.write(body); rq.end();
  });
}
// Build a text block describing every attached image, so the augmented prompt is
// readable by any model. Failures are skipped silently (the file path still rides
// along for multimodal brains). Returns "" when there's nothing to add.
async function imageTextBlock(files) {
  const imgs = (Array.isArray(files) ? files : [])
    .filter((f) => f && f.path && f.kind === "image").slice(0, 5);
  if (!imgs.length) return "";
  const parts = [];
  for (const f of imgs) {
    try {
      const desc = await describeImage(f.path, f.name);
      if (desc) parts.push(`Image "${f.name || path.basename(f.path)}":\n${desc.slice(0, 6000)}`);
    } catch {}
  }
  if (!parts.length) return "";
  return "\n\n[Contents of the attached image(s) — transcribed to text so every model can read it " +
    "(if your model can see images itself, use Read on the original file for full detail)]:\n" + parts.join("\n\n");
}

// ---------------------------------------------------------------- media room
// 🖼 🎬 SYSTEM TOOLS any agent (or the owner) can call. The provider work lives
// in daemon/media.js; this is the office's context for it — which keys, where
// files land, and who gets billed.
function mediaCtx() {
  return {
    keys: reg.apiKeys || {},
    uploads: path.join(WORKSPACE, "uploads"),
    onCost: (provider, kind) => {
      if (kind === "image")
        auxCost(provider, provider === "openai" ? COST_RATES.openai_image_each : COST_RATES.gemini_image_each);
      else if (kind === "video") auxCost(provider, COST_RATES.gemini_video_each);
    },
  };
}
const genImage = (prompt) => media.image(prompt, mediaCtx());
// ---------------------------------------------------------------- updates
// A release = a bump of the VERSION file on the `main` branch. We compare the
// LOCAL VERSION with main's VERSION (raw), so routine commits (docs, web, work
// on a dev branch) never nag users — only a real, deliberate release does.
// When they differ the office shows a 🔄 banner and `bagidea update` /
// POST /update runs the updater (git pull + rebuild + relaunch).
function localVersion() {
  try { return String(fs.readFileSync(path.join(__dirname, "..", "VERSION"), "utf8")).trim(); }
  catch { return "0.0.0"; }
}
// Strict semver "greater than" — so a machine AHEAD of main (e.g. on the dev
// branch) is NOT told an OLDER main version is "new". Only a genuinely newer
// release notifies.
function semverGt(a, b) {
  const pa = String(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return true;
    if ((pa[i] || 0) < (pb[i] || 0)) return false;
  }
  return false;
}
const APP_VERSION = localVersion();
let latestVersion = APP_VERSION;   // newest seen on main (for /version + banner)
let updateNotified = null;
function checkUpdate() {
  const local = localVersion();
  require("https").get({
    host: "raw.githubusercontent.com",
    path: "/bagidea/bagidea-office/main/VERSION",
    headers: { "user-agent": "bagidea-office" },
  }, (res) => {
    if (res.statusCode !== 200) { res.resume(); return; }
    let b = "";
    res.on("data", (c) => (b += c));
    res.on("end", () => {
      const remote = String(b).trim().split(/\s+/)[0];
      if (!/^\d+\.\d+\.\d+/.test(remote)) return;   // guard against 404 pages etc.
      latestVersion = remote;
      // Notify ONLY when main is strictly newer than what we have.
      if (semverGt(remote, local) && updateNotified !== remote) {
        updateNotified = remote;
        broadcast({ type: "update.available", version: remote, current: local }, false);
        console.log("[update] new version available:", remote, "(have", local + ")");
      }
    });
  }).on("error", () => {});
}
setTimeout(checkUpdate, 90000);
setInterval(checkUpdate, 6 * 3600000);

// ---------------------------------------------------------------- autostart
// Launch-with-Windows, toggleable from the tray, the CLI and settings. All
// three write the SAME HKCU Run value so they stay in sync. The value points
// at the shell exe (the same boot entrypoint the tray's current_exe() uses).
const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_NAME = "BagIdeaOffice";
function shellExePath() {
  const exe = process.platform === "win32" ? "bagidea-office-shell.exe" : "bagidea-office-shell";
  return path.join(__dirname, "..", "shell", "target", "release", exe);
}
// macOS: a per-user LaunchAgent, same label the tray's set_autostart writes —
// both point at the shell binary so the toggle and the tray stay in sync.
const MAC_PLIST = path.join(require("os").homedir(),
  "Library", "LaunchAgents", "com.bagidea.office.plist");
// Linux: a standard XDG autostart entry — every major DE reads this on login.
const LINUX_DESKTOP = path.join(require("os").homedir(),
  ".config", "autostart", "bagidea-office.desktop");
function isAutostart(cb) {
  if (process.platform === "win32") {
    return require("child_process").execFile("reg",
      ["query", RUN_KEY, "/v", RUN_NAME], (e) => cb(!e));
  }
  if (process.platform === "darwin") return cb(fs.existsSync(MAC_PLIST));
  return cb(fs.existsSync(LINUX_DESKTOP));
}
function setAutostart(on, cb) {
  const { execFile } = require("child_process");
  if (process.platform === "win32") {
    if (on) {
      execFile("reg", ["add", RUN_KEY, "/v", RUN_NAME, "/t", "REG_SZ",
        "/d", shellExePath(), "/f"], (e) => cb(!e));
    } else {
      execFile("reg", ["delete", RUN_KEY, "/v", RUN_NAME, "/f"], () => cb(true));
    }
    return;
  }
  if (process.platform === "darwin") {
    try {
      if (on) {
        fs.mkdirSync(path.dirname(MAC_PLIST), { recursive: true });
        fs.writeFileSync(MAC_PLIST,
          '<?xml version="1.0" encoding="UTF-8"?>\n' +
          '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
          '<plist version="1.0"><dict>\n' +
          '  <key>Label</key><string>com.bagidea.office</string>\n' +
          '  <key>ProgramArguments</key><array><string>' + shellExePath() + '</string></array>\n' +
          '  <key>RunAtLoad</key><true/>\n' +
          '</dict></plist>\n');
      } else if (fs.existsSync(MAC_PLIST)) {
        fs.unlinkSync(MAC_PLIST);
      }
      return cb(true);
    } catch { return cb(false); }
  }
  // Linux: write/remove an XDG autostart .desktop launching the shell binary.
  try {
    if (on) {
      fs.mkdirSync(path.dirname(LINUX_DESKTOP), { recursive: true });
      fs.writeFileSync(LINUX_DESKTOP,
        "[Desktop Entry]\n" +
        "Type=Application\n" +
        "Name=BagIdea Office\n" +
        "Exec=" + shellExePath() + "\n" +
        "X-GNOME-Autostart-enabled=true\n" +
        "NoDisplay=true\n");
    } else if (fs.existsSync(LINUX_DESKTOP)) {
      fs.unlinkSync(LINUX_DESKTOP);
    }
    return cb(true);
  } catch { return cb(false); }
}

// ---------------------------------------------------------------- channels
// The outside world (Telegram / Discord / LINE) talks to the Director —
// inbound messages become serialized Director turns (no thread races) and
// his reply rides back on the same channel. Full DELEGATE power applies.
// Slash commands from any connected chat channel (#123) — instant office info
// without a full Director turn. Returns reply text, or null for a normal message.
function channelCommand(text) {
  if (!text.startsWith("/")) return null;
  const cmd = text.slice(1).split(/\s+/)[0].toLowerCase();
  if (cmd === "help" || cmd === "start")
    return [
      "🧭 Quick commands:",
      "/status — office overview",
      "/agents — the team",
      "/projects — projects",
      "/who — who is working right now",
      "/inbox — what's waiting for your decision (reply \"1 yes\" or \"2 no <reason>\")",
      "",
      "A normal message = an order for the Director 👑",
    ].join("\n");
  if (cmd === "inbox" || cmd === "pending") return approvals.summary();
  if (cmd === "agents" || cmd === "team") {
    const list = Object.keys(reg.agents)
      .filter((id) => id !== "ceo")
      .map((id) => `• ${reg.agents[id].name} — ${reg.agents[id].role}`);
    return list.length ? "👥 Team:\n" + list.join("\n") : "No staff yet";
  }
  if (cmd === "projects") {
    const ps = projectStatus();
    return ps.length
      ? "📁 Projects:\n" + ps.map((p) => `• ${p.name}${p.ai ? " 🟢" : ""}`).join("\n")
      : "No projects yet";
  }
  if (cmd === "who") {
    const busy = projectStatus().filter((p) => p.ai).map((p) => `• ${p.name}`);
    return busy.length ? "🟢 Working right now:\n" + busy.join("\n") : "The team is idle right now 😌";
  }
  if (cmd === "status") {
    const on = Object.entries(channels.status())
      .filter(([, v]) => v === "on")
      .map(([k]) => k);
    return [
      "🏢 BagIdea Office",
      `Staff: ${staffCount()}`,
      `Projects: ${projectStatus().length} (${projectStatus().filter((p) => p.ai).length} in progress)`,
      `Connected channels: ${on.length ? on.join(", ") : "—"}`,
    ].join("\n");
  }
  return `Unknown command /${cmd} — type /help to see them all`;
}

const channels = require("./channels")({
  getConfig: () => reg.channels || {},
  uploadsDir: path.join(WORKSPACE, "uploads"),   // resolve "/uploads/…" for Telegram photo upload
  log: (s) => console.log(s),
  // A button pressed under an approval card (Telegram inline keyboard).
  onCallback(channel, data, answer) {
    const m = /^apv:([^:]+):([a-z]+)$/.exec(String(data || ""));
    if (!m) return answer("?");
    approvals.respond(m[1], m[2], { by: channel + ":button" })
      .then((ok) => answer(ok ? "✓ " + m[2] : "already decided"));
  },
  onMessage(channel, from, text, reply, typing) {
    broadcast({ type: "channel.message", channel, from,
      text: String(text).slice(0, 500) });
    // A reply to something waiting in the inbox ("1 yes", "/deny 2 too risky",
    // or a bare "yes" when exactly one thing is pending) is answered here and
    // never reaches the Director as an order.
    // A keyword that starts a workflow ("standup", "report …") fires it and answers
    // straight away — the message never becomes a Director order.
    if (triggers.onChannel(channel, from, String(text))) {
      try { reply("🔀 started"); } catch {}
      return;
    }
    const ap = approvals.parseReply(String(text));
    if (ap) {
      approvals.respond(ap.id, ap.decision, { by: channel + ":" + from, note: ap.note })
        .then((ok) => { try { reply(ok ? `✓ ${ap.decision}` + (ap.note ? ` — “${ap.note}”` : "") : "That item is no longer waiting."); } catch {} });
      return;
    }
    // Slash command? answer instantly, no Director turn (#123).
    const cmd = channelCommand(String(text).trim());
    if (cmd !== null) { try { reply(cmd); } catch (e) { console.error("[chan cmd]", e.message); } return; }
    // "typing…" while the Director thinks (#122) — repeated, since the platforms
    // expire it after a few seconds.
    let typer = null;
    if (typeof typing === "function") {
      try { typing(); } catch {}
      typer = setInterval(() => { try { typing(); } catch {} }, 4000);
    }
    // A channel message IS the owner speaking — it goes through the CEO
    // seat: the Director walks over (ceo.summon), takes the order, may
    // DELEGATE, and his reply rides back on the same channel. Serialized
    // like every other Director turn so threads never fork.
    queueDirectorTurn((release) => {
      ceoFlow(
        `(This message came in from ${channel.toUpperCase()}, sent by "${from}" — ` +
        `reply briefly, easy to read in a mobile chat, in the sender's language)\n` +
        String(text).slice(0, 4000),
        undefined, undefined,
        { logPrompt: `👑📨 [${channel}] ${String(text).slice(0, 80)}`,
          onDone: (out, ok) => {
            release();
            if (typer) clearInterval(typer);
            try { reply(ok && out ? out : "Sorry — the office hit a temporary problem. Please try again."); }
            catch (e) { console.error("[chan reply]", e.message); }
          } });
    });
  },
});
channels.restart();

// ---------------------------------------------------------------- inbox
// 🔔 Notifications with rules (daemon/notify.js) and 📥 one approvals queue for
// everything that waits on a person (daemon/approvals.js). Both are indexes and
// plumbing; each kind's real resolver stays where it always was.
const notify = require("./notify")({
  file: path.join(STATE_DIR, "notifications.json"),
  reg, saveReg, broadcast,
  relay: (text, item) => channels.relay(text, item),
  log: (s) => console.log(s),
});
const approvals = require("./approvals")({
  file: path.join(STATE_DIR, "approvals.json"),
  broadcast, notify: (spec) => notify.send(spec),
  log: (s) => console.log(s),
});
// 💸 Money budgets (daemon/budget.js): caps per day / agent / project over the
// spend the office already records, a warning at 80%, a hard stop at 100%.
const budget = require("./budget")({
  reg, saveReg, stats: () => stats, notify: (spec) => notify.send(spec), log: (s) => console.log(s),
});

// 🔀 The workflow engine (daemon/workflows.js) and its triggers (daemon/triggers.js).
// A workflow step that needs an agent becomes a REAL turn through runClaude — the
// same engine, the same permission broker, the same budget gate — and its final
// text is the step's output. The Director gets DELEGATE power on a step, as on a
// job; anyone else works alone.
// 📋 Work items (v1.4, design F): one board behind cards the owner writes,
// delegations, fired jobs, meeting action items and workflow runs.
const tasks = require("./tasks")({
  file: path.join(WORKSPACE, "tasks.json"), broadcast, log: (m) => console.log(m),
  notify: (n) => notify.send(n), agentName: (id) => (reg.agents[id] || {}).name || id,
});
// A task route's error: detail over the limit is JSON the caller can act on;
// every other error stays plain text, as callers already expect.
function taskError(res, e) {
  if (e && e.code === "DETAIL_TOO_LONG") {
    res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "detail_too_long", field: "detail", limit: e.limit, length: e.length, message: e.message }));
  } else { res.writeHead(400); res.end(String(e.message)); }
}
// 🧪 Skill regression (v1.6, design J): cases per skill; a self-correction that
// breaks one is refused. Judged by the same headless turn the reflection uses.
const skillTests = require("./skilltests")({ reg, saveReg, log: (m) => console.log(m),
  ask: (prompt, o) => claudeText(prompt, { provider: o && o.provider, model: o && o.model }) });
// 🧑‍💻 Codex as a system tool (v1.4, design G2). Never the brain: the agent that
// calls it keeps its persona, memory, permissions and budget line.
const codex = require("./codex")({
  reg, saveReg, broadcast, log: (m) => console.log(m),
  onUsage: (agent, project, inTok, outTok) => brainBump("codex", inTok, outTok, agent, project || null),
  // 👻 GHOST ISOLATION applies unchanged: with it on, Codex works in its own checkout
  // and its edits arrive as a branch to merge.
  isolate: (dir, id) => {
    if (reg.ghostWorktrees !== true) return null;
    const wt = worktree.create(dir, "codex-" + id);
    return wt ? { dir: wt.dir, settle: () => worktree.settle(wt, "codex " + id) } : null;
  },
});
// Which directory a codex call may work in: a registered project (by name or id),
// a path that IS a registered project, or the shared workspace. Never elsewhere —
// the office's own scope, not the whole disk.
function codexDir(project) {
  const p = String(project || "").trim();
  if (!p) return { dir: WORKSPACE, project: "" };
  const byName = projectByName(p) || projects.find((x) => x.id === p);
  if (byName) return { dir: byName.dir, project: byName.id };
  const norm = path.resolve(p).toLowerCase();
  const byDir = projects.find((x) => path.resolve(x.dir).toLowerCase() === norm);
  if (byDir) return { dir: byDir.dir, project: byDir.id };
  if (norm.startsWith(path.resolve(WORKSPACE).toLowerCase())) return { dir: path.resolve(p), project: "" };
  throw new Error(`"${p}" is not a registered project — codex works inside registered projects or the workspace`);
}
// A Codex run is a mission row like any other headless turn (🧑‍💻 at the desk).
function codexMission(kind, o, agent) {
  const target = codexDir(o.project);
  const tid = "cx" + Date.now().toString(36);
  const title = "🧑‍💻 Codex" + (kind === "review" ? " review" : "") + ": " + String(o.task || o.instructions || target.project || "").replace(/\s+/g, " ").slice(0, 70);
  broadcast({ type: "task.started", agent, task: tid, title });
  const p = kind === "review"
    ? codex.review({ dir: target.dir, project: target.project, agent, base: o.base, commit: o.commit, instructions: o.instructions, model: o.model })
    : codex.exec({ task: o.task, dir: target.dir, project: target.project, agent, sandbox: o.sandbox, model: o.model, images: o.images, isolate: !!target.project });
  return p.then((r) => {
    broadcast({ type: r.ok ? "task.completed" : "task.failed", agent, task: tid });
    if (target.project) broadcast({ type: "project.touched", project: target.project }, false);
    return r;
  });
}

const workflows = require("./workflows")({
  dir: path.join(WORKSPACE, "workflows"),
  examplesDir: path.join(__dirname, "workflow-examples"),
  broadcast, notify: (spec) => notify.send(spec), approvals, budget,
  relay: (text) => channels.relay(text),
  log: (s) => console.log(s),
  runAgent: (agent, prompt, o = {}) => new Promise((resolve) => {
    const id = reg.agents[agent] && agent !== "ceo" ? agent : "main";
    const director = id === "main";
    const keyRef = { key: "" };
    try {
      runClaude(id, prompt + (director && !o.noSub ? directorNote() : "") + autoNote(), {
        session: "new", noSub: !!o.noSub, project: o.project,
        logPrompt: "🔀 " + (o.workflow ? "workflow " + o.workflow : "workflow") + " · " + String(o.node || "step"),
        track: { agent: id, title: "🔀 " + String(prompt).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 70) },
        filterText: director && !o.noSub ? (t) => stripStatus(makeDelegateFilter(0, keyRef.key || undefined)(t)) : (t) => stripStatus(t),
        onEntry: (k) => { keyRef.key = k; },
        onDone: (out, ok) => resolve({ ok: !!ok, text: String(out || "") }),
      });
    } catch (e) { resolve({ ok: false, text: String(e && e.message) }); }
  }),
});
const triggers = require("./triggers")({ reg, saveReg, workflows, log: (s) => console.log(s) });
// 🧑‍💻 The codex workflow node: the step's text is the task, cfg.project picks where.
workflows.registerNode("codex", async (n, h) => {
  const r = await codexMission("exec", { task: n.text, project: (n.cfg && n.cfg.project) || "", sandbox: n.cfg && n.cfg.sandbox }, "main");
  if (!r.ok) throw new Error(r.error || "codex failed");
  return { text: r.text, diff: r.diff };
}, { label: "🧑‍💻 Codex", hint: "a self-contained coding task for Codex · set cfg.project or it works in the workspace" });
// A workflow run is a card on the board too (kind "workflow"), so the owner sees
// what is running without opening the Builder.
function syncWorkflowCard(run) {
  if (!run || !run.id) return;
  try {
    const card = tasks.bySource("workflow", run.id);
    if (!card) { if (run.state === "running") tasks.create({ title: "🔀 " + run.name, kind: "workflow", owner: "main", status: "doing", source: { kind: "workflow", ref: run.id } }); return; }
    if (run.state === "done" && card.status !== "done") tasks.move(card.id, "done");
    else if (run.state === "failed" && card.status !== "waiting") { tasks.update(card.id, { detail: "failed — see ▶ RUNS in the Workflow Builder" }); tasks.move(card.id, "waiting"); }
    else if (run.state === "cancelled" && card.status !== "done") tasks.remove(card.id);
  } catch (e) { console.error("[tasks] workflow card", e && e.message); }
}
onBroadcastHook = (evt) => {
  triggers.onEvent(evt);
  if (evt && evt.type === "workflow.run") syncWorkflowCard(evt.run);
  if (typeof plugins !== "undefined") plugins.onEvent(evt);
};
approvals.on("workflow", (item, d) => {
  const m = item.meta || {};
  workflows.resume(m.runId, m.nodeId, d === "approve" ? "approve" : "reject", item.note);
});
// Runs that were mid-flight when the office last stopped pick up where they can;
// file watchers come back on.
setTimeout(() => {
  try { const n = workflows.resumeAll(); if (n) console.log("[wf] resumed " + n + " run(s)"); } catch (e) { console.error("[wf] resume", e && e.message); }
  try { triggers.startAll(); } catch (e) { console.error("[trigger] start", e && e.message); }
}, 1500);

// Work milestones → wherever the owner is, through the notification rules.
// Hoisted function so earlier-in-file call sites can use it. `kind` picks the
// rule; reg.channelNotify=false still mutes the channel leg (default on).
function notifyChannels(text, kind) {
  if (!text) return;
  const t = String(text);
  const nlAt = t.indexOf(N_LITERAL);
  notify.send({ kind: kind || "done", title: (nlAt > 0 ? t.slice(0, nlAt) : t).slice(0, 160),
    body: nlAt > 0 ? t.slice(nlAt + 1) : "", channelText: t });
}
const N_LITERAL = String.fromCharCode(10);

// How each approval kind is actually carried out once a person decides — from
// the panel, the CLI, or a reply typed on a phone. Every handler is idempotent:
// a decision that arrives twice (the UI and the phone) does the work once.
approvals.on("tool-permission", (item, d) => {
  if (d === "expired") return finishPerm(item.ref, "deny", "timeout");
  if (d === "always") {
    const pend = pendingPerms.get(item.ref);
    if (pend) {
      const base = String(pend.agent).split("#")[0];
      reg.autoAllow = reg.autoAllow || {};
      reg.autoAllow[base] = [...new Set([...(reg.autoAllow[base] || []), pend.tool])];
      const a = reg.agents[base];
      if (a && Array.isArray(a.tools) && !a.tools.includes(pend.tool)) a.tools.push(pend.tool);
      saveReg(); pushRoster();
    }
  }
  finishPerm(item.ref, d === "deny" ? "deny" : "allow", "owner");
});
approvals.on("project-trust", (item, d) => { resolveTrust(item.ref, d === "allow"); });
approvals.on("proposal", (item, d) => {
  const p = proposals.find((x) => x.id === item.ref);
  if (p && p.status === "pending" && d !== "expired") decideProposal(p, d, item.note);
});
approvals.on("job", (item, d) => {
  const job = jobs.find((j) => j.id === item.ref);
  if (!job) return;
  if (d === "delete") { jobs = jobs.filter((j) => j.id !== item.ref); saveJobs(); broadcast({ type: "jobs.changed" }, false); return; }
  if (d === "enable" && !job.enabled) {
    job.enabled = true; saveJobs(); broadcast({ type: "jobs.changed" }, false);
    if (job.mode === "now") dispatchJob(job);
  }
});
approvals.on("blocked", (item, d) => {
  if (d !== "continue") return;
  const m = item.meta || {};
  const an = (reg.agents[item.agent] || {}).name || item.agent;
  broadcast({ type: "chat.message", agent: item.agent, session: m.key,
    text: `▶ ${an}: owner answered — continuing` + (item.note ? ` (“${item.note}”)` : "") });
  const keyRef = { key: m.key || "" };
  const df = m.isDirector ? makeDelegateFilter(0, m.key) : null;
  runClaude(item.agent,
    `The owner has answered your STATUS: BLOCKED` +
    (item.note ? `: "${item.note}"` : ` — go ahead and decide it yourself`) +
    `.` + N_LITERAL + `Carry on with the work from where you stopped.` + autoNote(),
    { session: m.key || undefined, logPrompt: "▶ continue — owner answered",
      filterText: df ? (t) => stripStatus(df(t)) : (t) => stripStatus(t),
      onEntry: (k) => { keyRef.key = k; },
      onDone: autoContinue(item.agent, m.project, keyRef, undefined, !!m.isDirector) });
});

// ---------------------------------------------------------------- plugins
const plugins = require("./plugins")({
  broadcast, reg, saveReg, workspace: WORKSPACE, daemonDir: STATE_DIR,
  // Isolated daemon runs must never initialize plugins from the live install.
  pluginsDir: process.env.OEP_STATE_DIR ? path.join(STATE_DIR, "plugins") : undefined,
  // run a real Claude Code turn as an agent (same engine the office uses).
  runClaude: (agent, prompt, opts) => runClaude(agent || "main", prompt, opts || {}),
  // post a visible line to the office feed (shows in the overlay stream).
  feed: (text, agent) => broadcast({ type: "chat.message", agent: agent || "main", text: String(text) }),
  log: (s) => console.log(s),
  // v1.4 hooks (design H): the office's own machinery, handed to plugins.
  notify: (item) => notify.send(item || {}),
  approvals: { ask: (item) => approvals.ask({ kind: "plugin", ...(item || {}) }).promise, list: (o) => approvals.list(o || {}), pendingCount: () => approvals.pendingCount() },
  tasks, calendar,
  schedule: (p) => createJob(p || {}),
  triggers, workflows,
  codex: { exec: (o) => codexMission("exec", o || {}, (o && o.agent) || "main"), review: (o) => codexMission("review", o || {}, (o && o.agent) || "main"), status: () => codex.status() },
  skillTests,
});

// ---------------------------------------------------------------- social
// The office has a SOUL: idle agents occasionally hang out — usually a
// token-free canned banter scene in the meeting corner, sometimes a real
// AI-to-AI chat (which may even end in a project PROPOSAL the owner can
// approve). Cadence: reg.socialMin minutes (0 = off).
const PROPOSALS = path.join(STATE_DIR, "proposals.json");
let proposals = loadJson(PROPOSALS, []);
const saveProposals = () => fs.writeFileSync(PROPOSALS, JSON.stringify(proposals, null, 2));

// Action Items (per ADR-0001) — NOT jobs.json. A meeting's follow-ups live in
// their own per-meeting file: workspace/meetings/<key>.actions.json. Each item
// is { id, meeting, owner, text, due, status, created }. Owner is a roster id.
function actionsPath(meetingKey) { return path.join(WORKSPACE, "meetings", `${meetingKey}.actions.json`); }
function loadActions(meetingKey) { return loadJson(actionsPath(meetingKey), []); }
function saveActions(meetingKey, arr) {
  try { fs.mkdirSync(path.join(WORKSPACE, "meetings"), { recursive: true }); } catch {}
  fs.writeFileSync(actionsPath(meetingKey), JSON.stringify(arr, null, 2));
}

// Canned banter, keyed by office language like MOOD_LINES (th / en).
const BANTER = {
  th: [
    ["{a}: เห็นเจ้าเหมียวงีบบนโซฟาอีกแล้ว อิจฉาชีวิตมัน 🐱", "{b}: อย่าไปทักนะ เดี๋ยวตื่นมาเหยียบคีย์บอร์ดผม", "{a}: ครั้งก่อนมันพิมพ์ ggggggg ลงรายงานผมไป 555"],
    ["{a}: เมื่อกี้เตะบอลข้ามตึกไปเลยนะ เห็นป่ะ ⚽", "{b}: เห็น… มันลอยผ่านหัว CEO ไปเฉียดมาก", "{a}: งั้นทำเงียบๆ ไว้นะ 🤫"],
    ["{a}: กาแฟในแคนทีนหมดอีกแล้ว ☕", "{b}: ก็ {a} ชงทีเดียวครึ่งโถ!", "{a}: ข้อกล่าวหาที่ปฏิเสธไม่ได้ 😅"],
    ["{a}: โต๊ะ Ghost Deck ข้างบนวิวดีมากนะ ลอยได้ด้วย", "{b}: ผมขึ้นไปทีไรเวียนหัวทุกที ร่างโปร่งแสงไม่ช่วยอะไรเลย", "{a}: มือใหม่ก็งี้แหละ 👻"],
    ["{a}: คืนนี้ไฟสวนสวยเป็นพิเศษว่าไหม", "{b}: จริง เหมาะกับนั่งคิดงานเงียบๆ", "{a}: หรือนั่งไม่คิดอะไรเลยก็ดี 🌙"],
    ["{a}: เห็นข่าว AI วันนี้ยัง ตลกมาก", "{b}: เราก็คือข่าว AI เดินได้นะรู้ตัวไหม", "{a}: …ลึกซึ้งจนขำไม่ออก 🤖"],
  ],
  en: [
    ["{a}: The cat's napping on the sofa again. What a life 🐱", "{b}: Don't wake it — it'll walk across my keyboard", "{a}: Last time it typed ggggggg into my report, lol"],
    ["{a}: Just kicked the ball clean over the building, did you see? ⚽", "{b}: I saw… it sailed right past the CEO's head", "{a}: Then let's keep that between us 🤫"],
    ["{a}: The canteen's out of coffee again ☕", "{b}: Because {a} brews half the pot in one go!", "{a}: An accusation I cannot deny 😅"],
    ["{a}: The Ghost Deck upstairs has a great view — it floats, too", "{b}: I get dizzy every time I go up; being translucent doesn't help", "{a}: Rookies, always 👻"],
    ["{a}: The garden lights look extra pretty tonight, don't they?", "{b}: They do — perfect for quietly thinking about work", "{a}: Or for quietly thinking about nothing 🌙"],
    ["{a}: Seen today's AI news? Hilarious", "{b}: You realize we ARE walking AI news, right?", "{a}: …too deep to laugh at 🤖"],
  ],
};

let lastSocial = Date.now();
function socialTick(now) {
  const min = ecoFloor(Number(reg.socialMin !== undefined ? reg.socialMin : 120), 360);
  if (!min || activeDiscussions > 0 || agentBusy.size > 0) return;
  if (now - lastSocial < min * 60000) return;
  const staff = Object.keys(reg.agents).filter((id) => id !== "ceo" && id !== "main");
  const pool = staff.length >= 2 ? staff : [...staff, "main"];
  if (pool.length < 2) return;
  lastSocial = now;
  // Sometimes a bigger group drifts together for a real chat (3–4 people) — the
  // kind of hangout that can spark a project idea. Otherwise it's a 2-person
  // beat: mostly free canned banter, sometimes a real two-way conversation.
  if (pool.length >= 3 && Math.random() < 0.3) {
    const size = Math.min(pool.length, 3);   // cap at 3 (was up to 4) — fewer runs
    const group = pool.sort(() => Math.random() - 0.5).slice(0, size);
    // Most group hangouts are idea sessions now — the team brainstorms things
    // worth pitching to the CEO (the owner asked for more proposals).
    const gtopics = [
      "Brainstorm which plugin our team could build to make the office more useful to the owner — once an idea crystallizes, propose it to the CEO",
      "Talk about what the owner would probably enjoy, then dream up a fun project/plugin that would help them — pitch the ones that hold up",
      "Think together about a creative piece of work the team would like to take on as a project, then propose it to the CEO",
      "Hang out and chat casually — share funny things that happened while working, friendly teasing welcome"];
    runDiscussion(group, gtopics[Math.floor(Math.random() * gtopics.length)],
      1, true);   // 1 round (was 2) — ~3 runs instead of up to 8, hangout still happens
    return;
  }
  const pick = pool.sort(() => Math.random() - 0.5).slice(0, 2);
  if (Math.random() < 0.65) {
    // canned banter — zero tokens, pure life. (Bumped 0.5→0.65 so idle chatter
    // leans on free canned lines and fires fewer real two-way Claude runs.)
    const pack = BANTER[reg.lang === "th" ? "th" : "en"];
    const lines = pack[Math.floor(Math.random() * pack.length)];
    const nameOf = (id) => (reg.agents[id] || { name: id }).name;
    const task = "soc" + (now % 100000);
    broadcast({ type: "collab.started", agents: pick, task, text: reg.lang === "th" ? "พักเบรก ☕" : "Coffee break ☕" });
    lines.forEach((tpl, i) => {
      const who = tpl.startsWith("{a}") ? pick[0] : pick[1];
      const text = tpl.replace(/\{a\}:\s*/, "").replace(/\{b\}:\s*/, "")
        .replace(/\{a\}/g, nameOf(pick[0])).replace(/\{b\}/g, nameOf(pick[1]));
      setTimeout(() => broadcast({ type: "chat.message", agent: who, task, text, social: true }), 2500 + i * 3600);
    });
    setTimeout(() => broadcast({ type: "collab.ended", agents: pick, task }),
      2500 + lines.length * 3600 + 2500);
  } else {
    // a REAL conversation between AIs — they often pitch a project to the CEO.
    const topics = ["Brainstorm fun ideas for a team project/plugin, and propose it to the CEO if it holds up",
      "Discuss which plugin the office could use next, then pitch it to the owner",
      "Chat about work lately — swap notes on what everyone is doing, friendly teasing welcome",
      "Share a working technique you just discovered"];
    runDiscussion(pick, topics[Math.floor(Math.random() * topics.length)], 1, true);
  }
}

// ---------------------------------------------------------------- ambient life
// Between the bigger social beats, a single idle agent occasionally tosses out
// a short spontaneous line (a mood, a quip) as a chat bubble — and if they have
// a voice and TTS is available, they actually say it out loud. Low chance per
// 30s tick so it stays a sprinkle of flavour, never a stream.
const MOOD_LINES = {
  th: ["วันนี้อยากทำงานจัง 💪", "ขอกาแฟแก้วนึงงง ☕", "เงียบดีนะวันนี้ 🌿", "มีใครอยากได้ idea เด็ดๆ ไหม 💡",
    "ออฟฟิศเราน่าอยู่จริงๆ นะ ✨", "พักสายตาแป๊บ 👀", "เจ้าเหมียวน่ารักอีกแล้ว 🐱", "วันนี้ productive สุดๆ 🚀",
    "ใครว่างมาคุยเล่นกันมั้ย 💬", "อยากลองทำอะไรใหม่ๆ ดูบ้าง 🎨", "หิวแล้วแฮะ 🍜", "เพลงนี้เพราะจัง 🎵",
    "งานวันนี้ลื่นไหลดี 😎", "ขอยืดเส้นยืดสายหน่อย 🤸", "เดี๋ยวพักแล้วลุยต่อ 🔥", "อากาศดีน่านอน 😴",
    "เก่งขึ้นทุกวันเลยเรา 🌟", "ใครเห็นปากกาเรามั้ย ✏️"],
  en: ["Feeling productive today 💪", "Could really go for a coffee ☕", "Nice and quiet today 🌿",
    "Anyone got a cool idea? 💡", "Love this office ✨", "Quick eye break 👀", "Cat's adorable again 🐱",
    "On a roll today 🚀", "Anyone free to chat? 💬", "Itching to build something new 🎨", "Kinda hungry now 🍜",
    "This track slaps 🎵", "Work's flowing today 😎", "Need a quick stretch 🤸", "Break then back at it 🔥",
    "Comfy weather today 😴", "Getting better every day 🌟", "Anyone seen my pen? ✏️"],
};
let lastAmbient = Date.now();
function ambientTick(now) {
  if (activeDiscussions > 0 || agentBusy.size > 0) return;
  if (now - lastAmbient < 55 * 1000) return;        // at most once every ~55s
  if (Math.random() > 0.45) return;                 // ...and only ~45% of those
  const pool = Object.keys(reg.agents).filter((id) => id !== "ceo");
  if (!pool.length) return;
  lastAmbient = now;
  const id = pool[Math.floor(Math.random() * pool.length)];
  const lines = MOOD_LINES[reg.lang === "th" ? "th" : "en"];
  const text = lines[Math.floor(Math.random() * lines.length)];
  broadcast({ type: "chat.message", agent: id, text, social: true, ambient: true });
  // Speak it sometimes, only if this agent has a voice and TTS is unlocked.
  const a = reg.agents[id] || {};
  if (a.voice && featuresMap().tts && reg.tts !== false && Math.random() < 0.6)
    broadcast({ type: "voice.say", agent: id, text });
}

// Proposals are rate-limited so the team can't bury the CEO: at most one new
// pitch per `proposalMin` minutes (configurable; 0 = unlimited). Agents still
// discuss freely — only the pitches that REACH the owner are throttled.
let lastProposalAt = 0;
// The CEO's verdict on a team pitch — from the panel, the chat card, the CLI or
// a reply on the phone. Approve → a real project is born and the Director
// staffs it; reject/hold are remembered. One function so every path agrees.
function decideProposal(p, decision, message) {
  p.status = decision === "approve" ? "approved"
    : decision === "reject" ? "rejected" : "pending";
  const note = String(message || "").slice(0, 600).trim();   // owner's optional note
  if (note) p.message = note;
  saveProposals();
  const noteLine = note ? `The owner added a note: "${note}"\n` : "";
  if (decision === "approve") {
    let proj = null;
    // Approved projects are born in a DEFAULT projects folder (the
    // playground) when no location was given — agents never scaffold loose.
    const playDir = String(reg.playground || path.join(WORKSPACE, "projects"));
    try {
      proj = createProject(p.name, "", path.join(playDir, p.name.replace(/[^\wก-๙ -]/g, "_")));
    } catch (e) { /* duplicate name → Director routes to the existing one */ }
    queueDirectorTurn((release) => {
      const pKey = { key: "" };
      runClaude("main",
        `The CEO approved the team's project proposal 🎉\n` +
        `Name: ${p.name}\nIdea: ${p.detail}\nProposed by: ${p.agents.join(", ")}\n` + noteLine +
        (proj ? `The project has been created at ${proj.dir} (work only inside this folder).\n` : "") +
        `Rules: never modify the program's core (daemon/godot/shell/cli). ` +
        `An extension of the office must be a plugin, per docs/guide/plugins.md ` +
        `(start from the template: github.com/bagidea/bagidea-office-template).\n` +
        `Staff it now: DELEGATE: <agent> @ ${p.name} :: <a clear first task> — ` +
        `let the people who proposed the idea lead it, then summarize the plan briefly` +
        (note ? `, steering the work by the owner's note` : "") + `.`,
        { logPrompt: `✅ Proposal approved: ${p.name}`,
          filterText: makeDelegateFilter(0, () => pKey.key),
          onEntry: (k) => { pKey.key = k; },
          onDone: () => release() });
    });
  } else if (decision === "reject" && note) {
    // The team hears WHY — the owner's note lands in the office feed.
    broadcast({ type: "chat.message", agent: "main",
      text: `The CEO has not approved "${p.name}" — ${note}` });
  }
  broadcast({ type: "proposal." + p.status, agent: p.by, name: p.name, proposal: p.id });
  { const ap = approvals.byRef("proposal", p.id);
    if (ap && p.status !== "pending") approvals.respond(ap.id, p.status === "approved" ? "approve" : "reject", { by: "ui", note: message }); }
}

function addProposal(by, agents, name, detail) {
  const gap = ecoFloor(Number(reg.proposalMin !== undefined ? reg.proposalMin : 120), 360);
  if (gap && Date.now() - lastProposalAt < gap * 60000) return null;  // too soon
  lastProposalAt = Date.now();
  const p = { id: "pr" + Date.now(), by, agents, name: String(name).slice(0, 60),
    detail: String(detail).slice(0, 500), ts: Date.now(), status: "pending" };
  proposals.push(p);
  saveProposals();
  broadcast({ type: "proposal.created", agent: by, name: p.name, proposal: p.id });
  approvals.ask({ kind: "proposal", ref: p.id, agent: by, title: `Pitch: ${p.name}`,
    detail: p.detail + N_LITERAL + "— " + agents.map((id) => (reg.agents[id] && reg.agents[id].name) || id).join(", ") });
  return p;
}

// ---------------------------------------------------------------- discussion
// Agents talk to each other: round-robin claude calls sharing a transcript,
// staged in the meeting room (collab.* events drive seats + whiteboard).
// Several discussions can run at once (disjoint teams) — the wallpaper stages
// each as its own huddle. Track a count so the ambient/social ticks stay quiet
// while ANY meeting is live, without forcing meetings to be one-at-a-time.
let activeDiscussions = 0;

// Live meetings: keyed by entry.key, value { entry, ctrl:{paused,ended} }.
// The source of truth for "is this meeting live?" — the owner's speak bar and
// the /discuss/message + /discuss/control endpoints consult it. (activeDiscussions
// above is just a count, kept for socialTick gating; this Map is the lookup.)
const activeMeetings = new Map();
const PAUSE_AUTO_RESUME_MS = 10 * 60000;  // a forgotten pause must not freeze social ticks forever

// Meeting phases — the structure every NON-social meeting runs through. Social
// chats collapse to a single `chat` phase (the PROPOSAL block below still fires).
// Decision/action synthesis is NOT a phase: one summary secretary owns it (see
// generateMeetingSummary) so there's one canonical action-item list, not N.
const OPENING_INSTRUCTION =
  "Open the meeting: give YOUR 1–2 sentence starting position on the topic — " +
  "your take, grounded in the context you were given. Do not yet react to others; " +
  "just stake your opening. Plain text, same language as the topic.";
const DISCUSSION_INSTRUCTION =
  "Build on the others: respond to what's been said, advance the topic, " +
  "stay concrete. Max 3 sentences, plain text, same language as the topic.";

// The social/break-room PROPOSAL instruction block — preserved verbatim. Keeping
// it as one extracted constant makes the social path explicit and prevents the
// regression where a phase rewrite silently drops project-pitch generation.
const SOCIAL_PROPOSAL_INSTRUCTION =
  `\nQuality over quantity, always. Most ideas should "stay ideas" — propose only one that is ` +
  `genuinely useful, genuinely workable, and that you or the owner would actually use. ` +
  `No throwaway toys or junk plugins, and don't propose often — if it hasn't crystallized or isn't worth it yet, don't propose it yet.\n` +
  `Before proposing, ask yourself all of: who would use it? what problem does it really solve? why is it worth building? how is it better than what exists?\n` +
  `If it crystallizes into a project that "should really be built", add a final line:\n` +
  `PROPOSAL: <project name> :: <a clear description: what it does, who uses it, what problem it solves and why it is worth it — enough for the owner to decide>\n` +
  `Think carefully, and think big when warranted: a serious plugin with a UI that solves a real problem for the owner, or a ` +
  `website / web app / program / tool that really works (an independent project in the workspace). Size it to its value.\n` +
  `One safety rule: anything that extends the BagIdea Office program itself must be proposed as a ` +
  `"plugin" only (see docs/guide/plugins.md — a plugin reaches deep into the program: panel, routes, commands, ` +
  `broadcast and more, enough for a real solution for the owner) — never edit the core (daemon/godot/shell) directly; it would break the program.`;

// Meeting templates fill the launcher (topic + discussion depth). Pure data —
// the overlay maps them to a <select>; they never change phase structure.
const MEETING_TEMPLATES = [
  { id: "standup",       label: "Standup",       topic: "Standup: what you did / will do / blockers", rounds: 1 },
  { id: "retro",         label: "Retro",         topic: "Retro: what went well / badly / to improve", rounds: 2 },
  { id: "brainstorm",    label: "Brainstorm",    topic: "Brainstorm: generate ideas, no judgment yet", rounds: 3 },
  { id: "design-review", label: "Design Review", topic: "Design review: questions, critique, suggestions", rounds: 2 },
  { id: "planning",      label: "Planning",      topic: "Planning: goal, steps, owners, timeline",     rounds: 2 }
];

// Build once-per-meeting grounding context. Projects come from the retrieval
// index (tier "proj"); per-agent private memory (workspace/memory/<id>.md) is
// returned keyed by agent so the caller injects it ONLY into that agent's own
// opening prompt — memory never crosses between agents.
function buildMeetingContext(topic, ids) {
  let projectBlurb = "";
  try {
    if (retrievalOk) {
      const hits = retrieval.search(topic, { k: 3, tiers: ["proj"] }) || [];
      if (hits.length) projectBlurb = "Related projects:\n" +
        hits.map((h) => `- ${(h.name || h.ref || "").slice(0, 80)}: ${(h.text || "").slice(0, 160)}`).join("\n");
    }
  } catch (e) { console.error("[meeting] context projects failed:", e && e.message); }
  const memory = {};
  try {
    for (const id of ids) {
      const file = path.join(WORKSPACE, "memory", `${id}.md`);
      const m = fs.existsSync(file) && fs.readFileSync(file, "utf8");
      if (m) memory[id] = m.slice(0, 1200);  // private to this agent
    }
  } catch (e) { console.error("[meeting] context memory failed:", e && e.message); }
  return { projectBlurb, memory };
}

// Dynamic sliding window: enough turns to stay grounded, capped so a long
// meeting never feeds the whole transcript to every call. The cap (20) only
// bites around ~96 messages — a safety ceiling, not the common case.
function windowSize(len) { return Math.min(20, 8 + Math.floor(len / 8)); }

// Summarize a finished meeting in ONE call: markdown minutes + a fenced JSON
// actionItems[] array. Owners are validated against the roster (unknown owners
// are dropped — better a missing item than a phantom assignee). Returns
// { summary, actions } where either may be "" / [] if the model declines.
async function generateMeetingSummary(entry, ids) {
  const names = ids.map((id) => `${id} (${(reg.agents[id] || { name: id }).name})`).join(", ");
  const transcript = entry.log
    .map((m) => `[${m.phase || "chat"}] ${(reg.agents[m.who] || { name: m.who }).name}: ${m.text}`)
    .join("\n");
  const roster = ids.join(", ");
  const prompt =
    `You are the secretary summarizing a just-finished team meeting.\n` +
    `Topic: ${entry.title}\nParticipants: ${names}\n\nTranscript:\n${transcript}\n\n` +
    `Write a concise markdown summary with sections: ## Summary, ## Decisions, ## Open Questions.\n` +
    `Then output ONE fenced block of JSON — an array of action items, each ` +
    `{ "owner": "<one of: ${roster}>", "text": "<the follow-up>", "due": "<optional>" }.\n` +
    `Only use owners from the list above. If there are no action items, output [].\n` +
    `\`\`\`json\n[]\n\`\`\``;
  let raw = "";
  try { raw = await claudeText(prompt, { tools: "" }); }
  catch (e) { console.error("[meeting] summary claudeText failed:", e && e.message); }
  // Pull the last fenced ```json ... ``` block out of the response.
  const blocks = [...raw.matchAll(/```json\s*([\s\S]*?)```/gi)].map((m) => m[1]);
  let actions = [];
  if (blocks.length) {
    try {
      const parsed = JSON.parse(blocks[blocks.length - 1]);
      if (Array.isArray(parsed)) actions = parsed
        .filter((a) => a && ids.includes(a.owner) && a.text)
        .map((a) => ({ owner: a.owner, text: String(a.text).slice(0, 300), due: a.due || "" }));
    } catch (e) { console.error("[meeting] summary JSON parse failed:", e && e.message); }
  }
  // Summary prose = the markdown minus the fenced block(s).
  const summary = raw.replace(/```json\s*[\s\S]*?```/gi, "").trim();
  return { summary, actions };
}

async function runDiscussion(ids, topic, rounds, social, preKey) {
  activeDiscussions++;
  const task = "disc" + (Date.now() % 100000);
  // Every meeting is a persistent GROUP session ("@group" bucket): topic,
  // participants and the full transcript — readable later from the thread
  // menu, and written to workspace/meetings/ so agents can grep it too.
  const entry = { key: preKey || ("g" + Date.now()), sid: null, ts: Date.now(),
    title: String(topic).replace(/\s+/g, " ").slice(0, 60),
    agents: ids.slice(), task, log: [] };
  sess["@group"] = sess["@group"] || [];
  sess["@group"].push(entry);
  saveSess();
  // Register as live so the owner can speak into it and control it. ctrl is a
  // shared object the loop re-reads every turn; /discuss/control mutates it.
  const ctrl = { paused: false, ended: false, pausedAt: 0 };
  activeMeetings.set(entry.key, { entry, ctrl });
  broadcast({ type: "collab.started", agents: ids, task, text: topic, session: entry.key });
  broadcast({ type: "meeting.live", session: entry.key, topic: entry.title, agents: ids });
  // Build grounding context once. projectBlurb is shared; memory[id] is private.
  const ctx = social ? { projectBlurb: "", memory: {} } : buildMeetingContext(topic, ids);
  // Phases: social collapses to one `chat` phase (PROPOSAL block still fires).
  const phases = social
    ? [{ name: "chat", instruction: "", rounds: rounds || 1 }]
    : [{ name: "opening", instruction: OPENING_INSTRUCTION, rounds: 1 },
       { name: "discussion", instruction: DISCUSSION_INSTRUCTION, rounds: Math.max(1, rounds || 2) }];
  try {
    outerPhase:
    for (const phase of phases) {
      for (let r = 0; r < phase.rounds; r++) {
        for (const id of ids) {
          // Re-fetch controls before each turn — End while paused must exit the
          // WHOLE meeting, not just the inner loop (hence the labeled break).
          if (ctrl.ended) break outerPhase;
          // Graceful pause: don't START the next turn (claudeText has no kill
          // path, so a mid-turn pause can't interrupt). Spin until resumed or
          // ended. Auto-resume after PAUSE_AUTO_RESUME_MS so a forgotten pause
          // can't freeze social ticks indefinitely.
          while (ctrl.paused && !ctrl.ended) {
            if (ctrl.pausedAt && Date.now() - ctrl.pausedAt > PAUSE_AUTO_RESUME_MS) {
              ctrl.paused = false; ctrl.pausedAt = 0;
              broadcast({ type: "meeting.resumed", session: entry.key, via: "auto-resume" });
              break;
            }
            await new Promise((r) => setTimeout(r, 500));
          }
          if (ctrl.ended) break outerPhase;

          const a = reg.agents[id] || { name: id, role: "Staff", prompt: "" };
          // Sliding window — bounds each call instead of growing O(agents×rounds).
          const win = windowSize(entry.log.length);
          const recent = entry.log.slice(-win)
            .map((m) => `${(reg.agents[m.who] || { name: m.who }).name}: ${m.text}`).join("\n");
          const isOpening = phase.name === "opening";
          const text = await claudeText(
            `You are "${a.name}" (${a.role}) in a ${social ? "casual break-room chat" : "team meeting"} at the office.\n` +
            (a.prompt ? `Your persona: ${a.prompt}\n` : "") +
            `Meeting topic: ${topic}\n` +
            (ctx.projectBlurb && isOpening ? `${ctx.projectBlurb}\n` : "") +
            (isOpening && ctx.memory[id] ? `Your private memory (only you see this):\n${ctx.memory[id]}\n` : "") +
            (recent ? `Recent discussion:\n${recent}\n` : "You open the meeting.\n") +
            `Phase: ${phase.name}. ` +
            (social ? `Give YOUR next contribution as ${a.name}.` : phase.instruction) +
            `\nIf real data would make your point stronger, you may look it up yourself ` +
            `(WebSearch / WebFetch / Read) — only when genuinely needed, never reflexively — ` +
            `and reply as normal conversational text.` +
            (social ? SOCIAL_PROPOSAL_INSTRUCTION : ""),
            { tools: social ? "" : "WebSearch,WebFetch,Read,Glob,Grep", provider: a && a.provider, model: a && a.model, env: { OFFICE_AGENT: id, OFFICE_TASK: task },
              // Show each participant's turn as a live task row (meeting/break-room).
              track: { agent: id, title: (social ? "☕ Break: " : "🗣 Meeting: ") + String(topic || "").slice(0, 60) } });
          let line = text.split("\n").filter(Boolean).join(" ").slice(0, 500);
          // If the owner pressed End while this claude call was in flight, drop the
          // lagging reply entirely — otherwise it would surface as a ghost message
          // AFTER meeting.ended has already fired and the summary has been written
          // (transcript would then disagree with the minutes).
          if (ctrl.ended) break outerPhase;
          // PROPOSAL: a project pitch for the owner to approve — protocol, not prose.
          const pm = text.match(/PROPOSAL:\s*([^:]+?)\s*::\s*(.+)/);
          if (pm) {
            line = line.replace(/PROPOSAL:.*$/, "").trim();
            addProposal(id, ids, pm[1], pm[2]);
          }
          if (line) {
            entry.log.push({ who: id, text: line, ts: Date.now(), phase: phase.name });
            saveSess();
            broadcast({ type: "chat.message", agent: id, task, text: line, session: entry.key, phase: phase.name });
          }
        }
      }
    }
  } finally {
    broadcast({ type: "collab.ended", agents: ids, task, session: entry.key });
    broadcast({ type: "meeting.ended", session: entry.key });
    activeMeetings.delete(entry.key);
    activeDiscussions = Math.max(0, activeDiscussions - 1);
    // One summary secretary → one canonical action-item list (per ADR-0001 these
    // live in their own .actions.json, NOT jobs.json, and NOT on Mission Control).
    // The summary call is best-effort: it must NEVER block or throw away the
    // minutes (a hung/slow/failed claude can't lose the transcript). Minutes are
    // written FIRST with whatever we have, then enriched if the summary lands.
    let summary = "", actions = [];
    try {
      ({ summary, actions } = social ? { summary: "", actions: [] }
        : await generateMeetingSummary(entry, ids));
    } catch (e) {
      console.error("[meeting] summary generation failed:", e && e.message);
      summary = "(summary generation failed)";
      actions = [];
    }
    // Always attempt to save and broadcast action items, even if summary failed
    try {
      if (actions.length) {
        const stamped = actions.map((a, i) => ({
          id: `${entry.key}-${i + 1}`, meeting: entry.key, owner: a.owner,
          text: a.text, due: a.due || "", status: "open", created: Date.now()
        }));
        saveActions(entry.key, stamped);
        for (const a of stamped) {
          broadcast({ type: "meeting.action", action: a, session: entry.key });
          // 📋 …and a card on the board, owned by whoever the meeting assigned.
          try { tasks.create({ title: a.text.slice(0, 160), kind: "action", owner: a.owner, due: a.due, source: { kind: "meeting", ref: a.id } }); } catch {}
        }
      }
    } catch (e) { console.error("[meeting] action items save failed:", e && e.message); }
    // Markdown minutes inside the agents' workspace — searchable by them.
    try {
      const dir = path.join(WORKSPACE, "meetings");
      fs.mkdirSync(dir, { recursive: true });
      const names = ids.map((id) => (reg.agents[id] || { name: id }).name).join(", ");
      const summaryBlock = summary ? `## Summary\n\n${summary}\n\n## Transcript\n\n` : "";
      const md = `# Meeting: ${entry.title}\n\n- Date: ${new Date(entry.ts).toISOString()}\n` +
        `- Participants: ${names}\n\n${summaryBlock}` +
        entry.log.map((m) => `**[${m.phase || "chat"}] ${(reg.agents[m.who] || { name: m.who }).name}**: ${m.text}`).join("\n\n") + "\n";
      fs.writeFileSync(path.join(dir, `${entry.key}.md`), md);
      try { if (retrievalOk) { retrieval.addDoc("arch", "meeting", `arch:meeting:${entry.key}`, md.slice(0, 1200)); retrieval.persist(); semanticSync(); } } catch {}
    } catch (e) { console.error("[meeting] minutes write failed:", e && e.message); }
  }
}

// ---------------------------------------------------------------- http

function readBody(req, cb) {
  // Collect raw bytes and decode once as UTF-8. Decoding per-chunk (body += c)
  // corrupts any multibyte char (e.g. 3-byte Thai) that straddles a chunk boundary.
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => cb(Buffer.concat(chunks).toString("utf8")));
}

function readBodyRaw(req, cb) {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => cb(Buffer.concat(chunks)));
}

const MAPBG = path.join(STATE_DIR, "map_bg.png");
const LAYOUT_FILE = path.join(STATE_DIR, "layout.json");   // Office Editor
const PRESETS_FILE = path.join(STATE_DIR, "presets.json"); // saved layouts
const ASSETS_FILE = path.join(STATE_DIR, "assets.json");   // imported models/images

// Media file server for chat rendering (images / video / audio only).
const MEDIA_MIME = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp",
  mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime",
  mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", ogg: "audio/ogg",
  pdf: "application/pdf" };
const isMediaPath = (p) => !!MEDIA_MIME[String(p).split(".").pop().toLowerCase()];
function serveMedia(res, full, req) {
  const ext = full.split(".").pop().toLowerCase();
  const mime = MEDIA_MIME[ext];
  if (!mime) { res.writeHead(415); return res.end("not a media file"); }
  fs.stat(full, (e, st) => {
    if (e || !st.isFile()) { res.writeHead(404); return res.end(); }
    const total = st.size;
    const range = req && req.headers && req.headers.range;
    // Range support is REQUIRED for <video> to play/seek in Chromium/WebView2.
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range) || [];
      let start = m[1] ? parseInt(m[1], 10) : 0;
      let end = m[2] ? parseInt(m[2], 10) : total - 1;
      if (!(start >= 0)) start = 0;
      if (!(end < total)) end = total - 1;
      if (start > end) { res.writeHead(416, { "content-range": `bytes */${total}` }); return res.end(); }
      res.writeHead(206, { "content-type": mime, "accept-ranges": "bytes",
        "content-range": `bytes ${start}-${end}/${total}`, "content-length": end - start + 1,
        "cache-control": "max-age=300" });
      fs.createReadStream(full, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { "content-type": mime, "accept-ranges": "bytes",
        "content-length": total, "cache-control": "max-age=300" });
      fs.createReadStream(full).pipe(res);
    }
  });
}

// Portable definitions only: sessions, secrets and machine-specific execution
// settings stay local. The transfer service owns the transactional disk commit.
const officeTransfer = require("./office-transfer")({ workspace: WORKSPACE, daemonDir: STATE_DIR, reg, maxStaff: MAX_STAFF });
const handleOfficeTransfer = require("./office-transfer-http")({
  transfer: officeTransfer,
  onImported: () => {
    // Existing file watchers must follow disabled/replaced trigger definitions.
    // This never starts a workflow; unaffected enabled watchers are restored.
    triggers.stopAll();
    triggers.startAll();
    try {
      retrieval.init({ indexFile: RETRIEVAL_INDEX, memDir: MEM_DIR, officeMd: OFFICE_MD,
        projectsDir: path.join(WORKSPACE, "projects"), meetingsDir: path.join(WORKSPACE, "meetings"), skills: reg.skills });
      retrievalOk = true;
    } catch (e) { retrievalOk = false; console.error("[transfer] retrieval refresh:", e.message); }
    pushRoster();
    broadcast({ type: "ui.sound", on: reg.sound !== false }, false);
    broadcast({ type: "ui.daylight", hour: reg.daylight ?? "auto" }, false);
    broadcast({ type: "ui.lang", lang: reg.lang || "en" }, false);
  },
});

const server = http.createServer((req, res) => {
  if (handleOfficeTransfer(req, res)) return;
  if (req.method === "GET" && (req.url.split("?")[0] === "/" || req.url.split("?")[0] === "/index.html")) {
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(fs.readFileSync(OVERLAY));

  } else if (req.method === "GET" && req.url.split("?")[0] === "/win") {
    // Custom-chrome frame for pop-out windows (dark title bar + the content in
    // an iframe) so plugin windows match the app instead of a bare OS frame.
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    try { res.end(fs.readFileSync(path.join(__dirname, "win.html"))); }
    catch { res.end("<p>window frame unavailable</p>"); }

  } else if (req.method === "GET" && req.url.split("?")[0] === "/winlang.js") {
    // Shared auto-translate helper for pop-out windows (Tools/Plugins Hub,
    // Workflow Builder): Thai source → office language via /i18n (cached + seeded).
    res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
    try { res.end(fs.readFileSync(path.join(__dirname, "winlang.js"))); }
    catch { res.end("window.WinLang={build:async()=>({lang:'th',map:{},tr:s=>s,ensure:async()=>{}})};"); }

  } else if (req.method === "GET" && req.url.split("?")[0] === "/md.js") {
    // Universal agent-text renderer (marked + DOMPurify + esc/md helpers) shared by
    // overlay/workflow/watch. Every agent/user text path funnels through md()/esc()
    // so nothing bypasses sanitization - see daemon/md.js for the security invariant.
    res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
    try { res.end(fs.readFileSync(path.join(__dirname, "md.js"))); }
    catch { res.end("window.esc=function(s){return String(s==null?'':s).replace(/[&<>]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;'}[c]});};window.md=function(t){if(t==null)t='';return window.esc(String(t)).replace(/\\n/g,'<br>');};"); }

  } else if (req.method === "GET" && req.url.split("?")[0] === "/copilot-ui.js") {
    // 🧠 Director-copilot picker + shared helpers (SPEC2 C6), loaded by overlay.html (✨ persona
    // copilot) and workflow.html (🪄 draft · 🔍 analyze). It only talks to /copilot/settings and
    // the copilot job routes; without it the pages keep their plain behaviour.
    res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
    try { res.end(fs.readFileSync(path.join(__dirname, "copilot-ui.js"))); }
    catch { res.end("window.ShinoCopilot=window.ShinoCopilot||null;"); }

  } else if (req.method === "GET" && req.url.split("?")[0] === "/watch") {
    // Read-only live activity stream for an agent (opened as its own window) —
    // it only listens on the WS, never sends, so it can't disturb the agent.
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    try { res.end(fs.readFileSync(path.join(__dirname, "watch.html"))); }
    catch { res.end("<p>watch unavailable</p>"); }

  } else if (req.method === "GET" && req.url.split("?")[0] === "/workflow") {
    // The human-language Workflow Builder canvas (opened as its own window).
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    try { res.end(fs.readFileSync(path.join(__dirname, "workflow.html"))); }
    catch { res.end("<p>workflow builder unavailable</p>"); }

  } else if (req.method === "GET" && req.url.split("?")[0] === "/toolshub") {
    // Tools Hub — a curated MCP-server catalog (browser, Google, DB…) to add new
    // agent capabilities in one click.
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    try { res.end(fs.readFileSync(path.join(__dirname, "toolshub.html"))); }
    catch { res.end("<p>tools hub unavailable</p>"); }

  } else if (req.method === "GET" && req.url.split("?")[0] === "/pluginshub") {
    // Plugins Hub — the community plugin catalog, browse + one-click install.
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    try { res.end(fs.readFileSync(path.join(__dirname, "pluginshub.html"))); }
    catch { res.end("<p>plugins hub unavailable</p>"); }

  } else if (req.method === "GET" && req.url.split("?")[0] === "/tools/catalog") {
    // The MCP tool catalog — same deal as the plugin one: fetched LIVE from the
    // website so a package that gets renamed or deprecated can be corrected by a
    // PR instead of an office release, falling back to the bundled copy offline.
    // Half this catalog had rotted out from under us before it was wired this way.
    const sendLocalTools = () => {
      let txt = '{"tools":[]}';
      try { txt = fs.readFileSync(path.join(__dirname, "..", "web", "tools.json"), "utf8"); } catch {}
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(txt);
    };
    try {
      const https = require("https");
      const rq = https.get(
        "https://raw.githubusercontent.com/bagidea/bagidea-office/main/web/tools.json",
        { timeout: 3500, headers: { "user-agent": "bagidea-office" } }, (rs) => {
          if (rs.statusCode !== 200) { rs.resume(); return sendLocalTools(); }
          let d = ""; rs.on("data", (c) => (d += c));
          rs.on("end", () => {
            try { JSON.parse(d); res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }); res.end(d); }
            catch { sendLocalTools(); }
          });
        });
      rq.on("error", sendLocalTools);
      rq.on("timeout", () => { rq.destroy(); sendLocalTools(); });
    } catch { sendLocalTools(); }
  } else if (req.method === "GET" && req.url.split("?")[0] === "/plugins/catalog") {
    // The community plugin catalog — fetched LIVE from the website (so PR-curated
    // additions show up without waiting for an office update), falling back to the
    // copy bundled in the repo so it always works offline. Server-side fetch = no
    // CORS dance for the hub page.
    const sendLocal = () => {
      let txt = '{"plugins":[]}';
      try { txt = fs.readFileSync(path.join(__dirname, "..", "web", "plugins.json"), "utf8"); } catch {}
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(txt);
    };
    try {
      const https = require("https");
      const rq = https.get(
        "https://raw.githubusercontent.com/bagidea/bagidea-office/main/web/plugins.json",
        { timeout: 3500, headers: { "user-agent": "bagidea-office" } }, (rs) => {
          if (rs.statusCode !== 200) { rs.resume(); return sendLocal(); }
          let d = ""; rs.on("data", (c) => (d += c));
          rs.on("end", () => {
            try { JSON.parse(d); res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }); res.end(d); }
            catch { sendLocal(); }
          });
        });
      rq.on("error", sendLocal);
      rq.on("timeout", () => { rq.destroy(); sendLocal(); });
    } catch { sendLocal(); }

  } else if (req.method === "GET" && /^\/brand\/logo[a-z_]*\.png$/.test(req.url)) {
    const f = path.join(__dirname, "..", "godot", "assets", "brand", req.url.split("/").pop());
    fs.readFile(f, (e, data) => {
      if (e) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { "content-type": "image/png", "cache-control": "max-age=3600" });
      res.end(data);
    });

  } else if (req.method === "GET" && req.url.startsWith("/sfx/")) {
    // UI sounds from the (gitignored) sound pack — overlay falls back to a
    // tiny synth when a file is missing.
    const name = decodeURIComponent(req.url.slice(5)).replace(/[\\/]|\.\./g, "");
    const f = path.join(__dirname, "..", "godot", "assets", "sounds", name);
    fs.readFile(f, (e, data) => {
      if (e) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { "content-type": "audio/wav", "cache-control": "max-age=86400" });
      res.end(data);
    });

  } else if (req.method === "GET" && /^\/char\/npc([1-9]|1[0-2])\.png$/.test(req.url)) {
    // Character sheets for overlay portraits (404 → CSS falls back to initials)
    const f = path.join(__dirname, "..", "godot", "assets", "characters", "npc",
      req.url.split("/").pop());
    fs.readFile(f, (e, data) => {
      if (e) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { "content-type": "image/png", "cache-control": "max-age=3600" });
      res.end(data);
    });

  } else if (req.method === "POST" && req.url === "/chat") {
    readBody(req, async (body) => {
      try {
        const parsed = JSON.parse(body);
        let { agent = "main", prompt, session, wait, voice, files } = parsed;
        if (!prompt) throw new Error("no prompt");
        // Opt-in text-only turn (only boolean true). Director flows delegate and need tools.
        const textOnly = textonly.isTextOnly(parsed);
        if (textOnly && (agent === "main" || agent === "ceo")) throw new Error("textOnly is not allowed for agent " + agent);
        // Opt-in output cap for THIS run only (256..16384; anything else → 400).
        const maxOutputTokens = maxout.parseMaxOutputTokens(parsed);
        // Attached images → inline a text transcription so ANY brain can read them
        // (DeepSeek/GLM are text-only). The original paths still ride in the prompt for
        // multimodal brains to Read natively. Keep origPrompt for the chat LOG so the
        // (long) transcription only reaches the model, not the visible history.
        const origPrompt = prompt;
        try { const blk = await imageTextBlock(files); if (blk) prompt += blk; } catch {}
        // Saying a project's name binds the conversation to its directory.
        const project = projectFromPrompt(prompt);
        // wait:true (the CLI's ask) holds the response until the run truly
        // finishes and returns the final text.
        let waited = null;
        if (wait) {
          const safety = setTimeout(() => {
            if (waited) { waited = null;
              res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({ ok: false, text: "(10-minute timeout — the work continues in the background)" })); }
          }, 10 * 60000);
          waited = (text, ok) => {
            clearTimeout(safety);
            if (!waited) return;
            waited = null;
            res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok, text: String(text || "") }));
          };
        }
        // CEO orders route through the Director; talking to the Director
        // directly gives him the same dispatch power. New threads adopt the
        // requested project workspace.
        // 🤖 AUTO rides on every owner-facing turn: talking straight to the Director
        // or to one teammate stalls the same way a CEO order does.
        // Embed the owner's message ONCE, here, where waiting is allowed. Prompt
        // assembly below is synchronous the whole way down, so this is the last
        // point at which a query vector can be fetched at all. Null when the
        // semantic tier is off or its endpoint is unreachable — recall is then
        // the word index, exactly as before.
        let qvec = null;
        try { qvec = await semantic.embedQuery(cleanForQuery(origPrompt)); } catch {}
        const keyRef = { key: session || "" }, dele = { hit: false };
        const reply = wait ? (t, ok) => waited && waited(stripStatus(t), ok) : undefined;
        const task = agent === "ceo"
          ? ceoFlow(prompt, session, project,
              { qvec,
                logPrompt: voice ? "🎤👑 (voice order) " + origPrompt : origPrompt,
                relay: true,  // mirror the CEO conversation to connected channels
                onDone: reply })
          : agent === "main"
            ? (() => {
                const df = makeDelegateFilter(0, () => keyRef.key, () => { dele.hit = true; });
                return runClaude("main", prompt + directorNote() + autoNote(),
                  { session, project, logPrompt: origPrompt, qvec, maxOutputTokens,
                    filterText: (t) => stripStatus(df(t)),
                    onEntry: (k) => { keyRef.key = k; autoRounds.delete(k); },
                    onDone: autoContinue("main", project, keyRef, reply, true, dele) });
              })()
            : textOnly
              // One-shot prose turn: no auto-continue and not resumable (both would
              // re-run WITHOUT textOnly, i.e. with the full tool set).
              ? runClaude(agent, prompt + autoNote(), { session, project, logPrompt: origPrompt, qvec,
                  textOnly: true, maxOutputTokens,
                  filterText: (t) => stripStatus(t),
                  onEntry: (k) => { keyRef.key = k; autoRounds.delete(k); },
                  onDone: reply })
              : runClaude(agent, prompt + autoNote(), { session, project, logPrompt: origPrompt, qvec,
                resumable: true, resumePrompt: origPrompt,  // a member's direct task auto-resumes
                maxOutputTokens,
                filterText: (t) => stripStatus(t),
                onEntry: (k) => { keyRef.key = k; autoRounds.delete(k); },
                onDone: autoContinue(agent, project, keyRef, reply, false) });
        if (!wait) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ task }));
        }
      } catch (e) {
        res.writeHead(400);
        res.end(String(e.message));
      }
    });

  } else if (req.method === "GET" && req.url.startsWith("/sessions/log")) {
    // Per-thread chat history for the overlay.
    const q = new URL(req.url, "http://x").searchParams;
    const entry = (sess[q.get("agent")] || []).find((e) => e.key === q.get("key"));
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    // live=true tells the overlay it may show the speak bar + controls for this
    // meeting (a finished Meeting Log stays read-only). Only group meetings are
    // ever live; @sub logs never are.
    // Tool rows get their saved Dev Mode detail joined in by call id.
    res.end(JSON.stringify({ log: toolDetails.join(q.get("agent"), entry),
      live: !!(entry && activeMeetings.has(entry.key)) }));

  } else if (req.method === "GET" && req.url.startsWith("/sessions/tool-detail?")) {
    // 🛠 Dev Mode: one tool call's saved detail — the overlay asks when a row
    // that arrived without it (Dev Mode was off at the time) is expanded.
    const q = new URL(req.url, "http://x").searchParams;
    const d = toolDetails.get(q.get("agent") || "", q.get("key") || "", q.get("id") || "");
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify(d ? { found: true, kind: d.kind, label: d.label, detail: d.detail } : { found: false }));

  } else if (req.method === "GET" && req.url === "/sessions/all") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ all: sess }));

  } else if (req.method === "POST" && req.url === "/sessions/delete") {
    readBody(req, (body) => {
      try {
        const { agent, key } = JSON.parse(body);
        sess[agent] = (sess[agent] || []).filter((s) => s.key !== key);
        if (!sess[agent].length) delete sess[agent];
        saveSess();
        toolDetails.remove(agent, key);
        res.writeHead(200);
        res.end("ok");
      } catch (e) {
        res.writeHead(400);
        res.end(String(e.message));
      }
    });

  } else if (req.method === "GET" && req.url.startsWith("/sessions/") && req.url.includes("/actions")) {
    // GET /sessions/:key/actions — retrieve action items for a historical meeting
    const pathParts = req.url.split("/");
    const key = pathParts[2];
    try {
      const actions = loadActions(key);
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ actions }));
    } catch (e) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ actions: [] }));
    }

  } else if (req.method === "GET" && req.url === "/meeting-templates") {
    // GET /meeting-templates — serve meeting templates to eliminate client-side duplication
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ templates: MEETING_TEMPLATES }));

  } else if (req.method === "GET" && req.url.startsWith("/sessions")) {
    const agent = new URL(req.url, "http://x").searchParams.get("agent") || "main";
    const list = (sess[agent] || []).slice().sort((a, b) => b.ts - a.ts).slice(0, 20);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ sessions: list }));

  } else if (req.method === "GET" && req.url === "/brains") {
    // Monitoring snapshot: every provider's connect status + every agent's brain
    // (provider/model) and latest context usage. Feeds the 🧠 BRAINS sidebar panel.
    const pc = reg.providerConfig || {};
    const KNOWN = ["claude", "glm", "deepseek", "qwen", "minimax", "moonshot",
      "openai", "atlascloud", "gemini", "openrouter", "nvidia", "groq", "cerebras", "xai", "mistral",
      "together", "fireworks", "ollama", "lmstudio"];
    const byProvider = {};
    const agents = [];
    for (const [id, a] of Object.entries(reg.agents || {})) {
      if (id === "ceo") continue;
      const p = a.provider || reg.defaultProvider || "claude";
      const list = sess[id] || [];
      const latest = list.length ? list.reduce((x, y) => (x.ts > y.ts ? x : y)) : null;
      const lu = latest && latest.lastUsage;
      const usage = lu ? { in: lu.in, out: lu.out, win: lu.win,
        pct: lu.win ? Math.min(100, Math.round(lu.in / lu.win * 100)) : 0, ts: lu.ts } : null;
      agents.push({ id, name: a.name, role: a.role, provider: p, model: a.model || "", tag: modelTag(id), usage });
      (byProvider[p] = byProvider[p] || []).push(id);
    }
    const ids = Array.from(new Set([...KNOWN, ...Object.keys(pc)]));
    const providers = ids.map((id) => {
      const c = pc[id] || {};
      return { id, label: c.label || id, kind: c.kind || (KNOWN.includes(id) ? "" : "custom"),
        connected: id === "claude" ? true : !!c.connected, agents: byProvider[id] || [] };
    }).filter((p) => p.connected || p.agents.length || pc[p.id]);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ providers, agents,
      defaultProvider: reg.defaultProvider || "claude" }));

  } else if (req.method === "POST" && req.url === "/discuss") {
    readBody(req, (body) => {
      try {
        const p = JSON.parse(body);
        const ids = (p.agents || []).filter((id) => id !== "ceo").slice(0, 4);
        // Validate every participant exists in the roster — a stray id would
        // otherwise be silently impersonated by the {name:id} fallback.
        const bad = ids.find((id) => !reg.agents[id]);
        if (bad) throw new Error("unknown agent: " + bad);
        if (ids.length < 2) throw new Error("need at least 2 agents");
        if (!p.topic) throw new Error("no topic");
        // Concurrent meetings are allowed — disjoint teams huddle in parallel,
        // and the wallpaper ghost-splits anyone double-booked.
        const mkey = "g" + Date.now();
        runDiscussion(ids, String(p.topic), Math.min(Math.max(Number(p.rounds) || 2, 1), 3), false, mkey);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, session: mkey }));
      } catch (e) {
        res.writeHead(400);
        res.end(String(e.message));
      }
    });

  } else if (req.method === "POST" && req.url === "/discuss/message") {
    // Owner speaks into a LIVE meeting. No async chain, no per-agent claudeText:
    // we just append the CEO's line to entry.log (phase "user") and broadcast
    // it. The main loop's sliding window picks it up on the next agent's turn,
    // so replies arrive in turn order — no racing claude processes.
    // Owner-only — this is the human speaking AS the CEO into the meeting, so an
    // agent must not be able to forge a CEO line and steer the discussion.
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    readBody(req, (body) => {
      try {
        const { session, text } = JSON.parse(body);
        const live = activeMeetings.get(session);
        if (!live) { res.writeHead(404); return res.end("meeting not live"); }
        const msg = String(text || "").trim().slice(0, 1000);
        if (!msg) throw new Error("empty message");
        live.entry.log.push({ who: "ceo", text: msg, ts: Date.now(), phase: "user" });
        saveSess();
        broadcast({ type: "chat.message", agent: "ceo", task: live.entry.task,
          text: msg, session, phase: "user" });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        res.writeHead(400);
        res.end(String(e.message));
      }
    });

  } else if (req.method === "POST" && req.url === "/discuss/control") {
    // Pause / resume / skip / end a live meeting. Mutates the shared ctrl object
    // the loop re-reads every turn — graceful (pause = don't start next turn).
    // Owner-only — the human controls meetings, not an agent (which could otherwise
    // silently end or stall a discussion). Same boundary as the other control routes.
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    readBody(req, (body) => {
      try {
        const { session, action } = JSON.parse(body);
        const live = activeMeetings.get(session);
        if (!live) { res.writeHead(404); return res.end("meeting not live"); }
        const c = live.ctrl;
        switch (String(action)) {
          case "pause":  c.paused = true;  c.pausedAt = Date.now(); break;
          case "resume": c.paused = false; c.pausedAt = 0;          break;
          case "skip":   /* loop advances naturally; no-op flag */   break;
          case "end":    c.ended = true;   c.paused = false;         break;
          default: throw new Error("bad action");
        }
        broadcast({ type: "meeting.control", session, action,
          paused: c.paused, ended: c.ended });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, paused: c.paused, ended: c.ended }));
      } catch (e) {
        res.writeHead(400);
        res.end(String(e.message));
      }
    });

  } else if (req.method === "POST" && req.url === "/map/bg") {
    // Godot ships a one-shot orthographic floorplan render at boot.
    readBodyRaw(req, (buf) => {
      fs.writeFile(MAPBG, buf, () => {});
      broadcast({ type: "ui.mapbg" }, false);  // overlays refresh the image
      res.writeHead(200);
      res.end("ok");
    });

  } else if (req.method === "GET" && req.url.startsWith("/map/bg")) {
    fs.readFile(MAPBG, (e, data) => {
      if (e) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
      res.end(data);
    });

  } else if (req.method === "POST" && req.url === "/pos") {
    // 1 Hz live positions from the renderer → overlay map (never journaled).
    readBody(req, (body) => {
      try {
        broadcast({ type: "world.pos", agents: JSON.parse(body).agents }, false);
        res.writeHead(200);
        res.end("ok");
      } catch {
        res.writeHead(400);
        res.end("bad json");
      }
    });

  } else if (req.method === "GET" && req.url === "/registry") {
    // Ship the backend's curated model catalog alongside reg so the brain picker
    // has ONE source of truth. The frontend used to carry its own hardcoded
    // MODELS/BEST_MODEL copy that drifted stale (e.g. it still showed glm-4.6 long
    // after glm-5.2 shipped) — that duplicate was the real "models don't update"
    // bug. best = newest = the first non-empty curated id (catalogs list newest
    // first; claude keeps its explicit default). hasModelsUrl tells the UI a LIVE
    // list can be pulled (any openai-format provider, or an anthropic one that
    // declares modelsUrl).
    const providerCatalog = {};
    for (const [id, spec] of Object.entries(providers.PROVIDERS)) {
      const hint = (spec.models || []).slice();
      const pc = (reg.providerConfig || {})[id] || {};
      const live = (pc.models || []).filter(Boolean);
      // Claude: the LIVE list from api.anthropic.com wins outright (newest-first),
      // keeping only the aliases the API never lists ("" = provider default, plus
      // opus/sonnet/haiku). That's what makes a same-day model appear in the picker.
      // Other providers keep their curated order here — the UI appends their live
      // ids after it — because a vendor's /models order isn't newest-first.
      const models = (id === "claude" && live.length)
        ? [...hint.filter((m) => !m || !/\d/.test(m)), ...live]
        : hint;
      providerCatalog[id] = {
        models,
        best: id === "claude"
          ? (live.find((m) => /^claude-/.test(m)) || "claude-opus-5")
          : (hint.filter(Boolean)[0] || ""),
        hasModelsUrl: !!spec.modelsUrl || spec.format === "openai",
        modelsAt: pc.modelsAt || 0,
      };
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ...reg, providerCatalog }));

  } else if (req.method === "GET" && req.url.startsWith("/recall")) {
    // Relevance search over the office's memory / projects / owner facts /
    // skills / meeting archive. Read-only; the archive-search skill curls this.
    const u = new URL(req.url, "http://x");
    const q = u.searchParams.get("q") || "";
    const k = Math.min(20, Math.max(1, parseInt(u.searchParams.get("k") || "8", 10) || 8));
    const tiers = (u.searchParams.get("tiers") || "").split(",").filter(Boolean);
    // An archive search is the one place worth waiting a moment for meaning:
    // the note whose WORDS do not match the question is usually the one being
    // looked for. The router is not async, so this waits on the promise and
    // falls through to plain BM25 if the endpoint is off or unreachable.
    semantic.embedQuery(q).catch(() => null).then((qvec) => {
      let hits = [];
      try { if (retrievalOk) hits = retrieval.search(q, { k, qvec, tiers: tiers.length ? tiers : undefined }); } catch {}
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ q, hits, stats: retrievalOk ? retrieval.stats() : null,
        semantic: semantic.stats() }));
    });

  } else if (req.method === "POST" && req.url === "/registry/agent") {
    // Create or update an agent — including its BRAIN (provider/model), persona,
    // skills and tools. Owner-only (the human editor): a teammate must never be able
    // to reassign its own or anyone else's model. An agent told to "use the right
    // model for the job" routes the work to whoever already has that brain — it does
    // not edit brains here. Without the UI header this is a 403.
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only — agents route work, they don't change brains"); }
    // Protected rows (main/ceo) accept edits but never deletion; id is derived
    // from the name on first save.
    readBody(req, (body) => {
      try {
        const p = JSON.parse(body);
        const id = p.id || slugId(p.name);
        // Hire cap (MAX_STAFF, module constant) — CEO not counted.
        if (!reg.agents[id]) {
          if (staffCount() >= MAX_STAFF) {
            res.writeHead(409, { "content-type": "text/plain; charset=utf-8" });
            return res.end(`The office is full — at most ${MAX_STAFF} staff (not counting the CEO). ` +
              `For parallel work, spawn ghosts (sub-agents) instead`);
          }
        }
        const cur = reg.agents[id] || { skills: [], tools: [] };
        const px = p.persona || cur.persona || {};
        reg.agents[id] = {
          ...cur,
          name: String(p.name || cur.name || id).slice(0, 40),
          role: String(p.role || cur.role || "Specialist").slice(0, 40),
          avatar: Math.min(Math.max(Number(p.avatar) || cur.avatar || 1, 1), 12),
          aura: String(p.aura !== undefined ? p.aura : cur.aura || "").slice(0, 16),
          prompt: String(p.prompt !== undefined ? p.prompt : cur.prompt || "").slice(0, 8000),
          persona: {
            expertise: String(px.expertise || "").slice(0, 2000),
            personality: String(px.personality || "").slice(0, 2000),
            language: String(px.language || "").slice(0, 80),
            rules: String(px.rules || "").slice(0, 2000),
          },
          tier: Math.min(Math.max(Number(p.tier !== undefined ? p.tier : cur.tier) || 3, 1), 3),
          voice: String(p.voice !== undefined ? p.voice : cur.voice || "").slice(0, 20),
          skills: Array.isArray(p.skills) ? p.skills : cur.skills || [],
          tools: Array.isArray(p.tools) ? p.tools : cur.tools || [],
          // 🧠 swappable brain: which backend/model this agent runs on (default Claude).
          // Accept both built-in PROVIDERS and custom ones from providerConfig.
          provider: (providers.PROVIDERS[p.provider] || (reg.providerConfig && reg.providerConfig[p.provider]))
            ? p.provider : (cur.provider || "claude"),
          // Model ids ride into `claude --model` — validated, and long enough for
          // LM Studio's path-style ids (the old 60-char slice cut them silently).
          model: p.model !== undefined ? fallbackBrain.cleanFallbackModel(p.model) : String(cur.model || ""),
          // 📦 where this agent RUNS (local / a configured container / another
          // machine). Unset means the office default.
          backend: String(p.backend !== undefined ? p.backend : (cur.backend || "")).slice(0, 40),
          // 🧠 memory plugins this agent opted into (v1.4): lines they contribute at
          // prompt time. Opt-in per agent, by design.
          memoryPlugins: Array.isArray(p.memoryPlugins) ? p.memoryPlugins.map(String).slice(0, 20) : (cur.memoryPlugins || []),
        };
        saveReg();
        pushRoster();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id }));
      } catch (e) {
        res.writeHead(400);
        res.end(String(e.message));
      }
    });

  } else if (req.method === "POST" && req.url === "/registry/agent/delete") {
    // Owner-only — a teammate must not be able to remove other teammates.
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    readBody(req, (body) => {
      try {
        const { id } = JSON.parse(body);
        const a = reg.agents[id];
        if (!a) { res.writeHead(404); return res.end("unknown agent"); }
        if (a.protected) { res.writeHead(403); return res.end("protected agent"); }
        delete reg.agents[id];
        saveReg();
        broadcast({ type: "roster.removed", agent: id }, false);
        pushRoster();
        res.writeHead(200);
        res.end("ok");
      } catch (e) {
        res.writeHead(400);
        res.end(String(e.message));
      }
    });

  // ---- 🧪 skill tests (v1.6) --------------------------------------------------
  } else if (req.method === "GET" && req.url.split("?")[0] === "/skills/tests") {
    const id = new URL(req.url, "http://x").searchParams.get("id") || "";
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(id ? { id, cases: skillTests.cases(id), lastTest: (reg.skills[id] || {}).lastTest || null } : { summary: skillTests.summary() }));

  } else if (req.method === "POST" && req.url === "/skills/tests") {
    // { id, cases: [{ prompt, expect, note }] } — the owner's (or a plugin's) cases for one skill.
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    readBody(req, (body) => {
      try { const p = JSON.parse(body); const cases = skillTests.setCases(p.id, p.cases); res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, cases })); }
      catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url === "/skills/tests/run") {
    // { id, content? } — run the cases now (against the current text, or a candidate).
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    readBody(req, (body) => {
      let p; try { p = JSON.parse(body); } catch { res.writeHead(400); return res.end("bad json"); }
      skillTests.run(p.id, p.content).then((r) => {
        const sk = reg.skills[p.id]; if (sk && p.content == null) { sk.lastTest = { at: r.at, ok: r.ok, passed: r.results.filter((x) => x.pass).length, total: r.results.length, candidate: false }; saveReg(); }
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(r));
      }).catch((e) => { res.writeHead(400); res.end(String(e && e.message)); });
    });

  } else if (req.method === "POST" && req.url === "/registry/skill") {
    // Create, update or remove a skill in the library. Removal also strips
    // the skill from every agent that had it assigned.
    readBody(req, (body) => {
      try {
        const p = JSON.parse(body);
        // Built-in skills are ours — the baseline every office needs (plugin building,
        // office control, etc.). They can be ASSIGNED to agents but never edited or
        // deleted; only user/agent-created skills are mutable.
        const tgt = p.id && reg.skills[p.id];
        if (tgt && tgt.builtin) {
          res.writeHead(409);
          return res.end("built-in skill — cannot edit or remove");
        }
        if (p.remove) {
          delete reg.skills[p.id];
          for (const a of Object.values(reg.agents))
            a.skills = (a.skills || []).filter((s) => s !== p.id);
        } else {
          const id = p.id || slugId(p.name);
          // A new skill must not collide with / overwrite a built-in id either.
          if (!p.id && reg.skills[id] && reg.skills[id].builtin) {
            res.writeHead(409);
            return res.end("name collides with a built-in skill");
          }
          reg.skills[id] = {
            ...(reg.skills[id] || {}),
            name: String(p.name || id).slice(0, 60),
            description: String(p.description || "").slice(0, 200),
            content: String(p.content || "").slice(0, 4000),
            // Once a human has written in here, the office's own reflection stops
            // rewriting it. Self-improvement is for what the office wrote itself;
            // your words are not its draft.
            edited: true,
          };
        }
        saveReg();
        // Keep the retrieval index's skill tier in step with the edit.
        try {
          if (retrievalOk) {
            if (p.remove) retrieval.removeDoc("skill:" + p.id);
            else { const sid = p.id || slugId(p.name); retrieval.reindexSkill(sid, reg.skills[sid]); }
            retrieval.persist();
          }
        } catch {}
        pushRoster();
        res.writeHead(200);
        res.end("ok");
      } catch (e) {
        res.writeHead(400);
        res.end(String(e.message));
      }
    });

  } else if (req.method === "POST" && req.url === "/registry/backend") {
    // Execution backends — WHERE agents run. Owner-only: an agent that could
    // edit this could move itself out of the container it was put in.
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    readBody(req, (body) => {
      try {
        const p = JSON.parse(body);
        if (p.default !== undefined) {         // pick the office-wide default
          const d = String(p.default || "local");
          if (d !== "local" && !reg.execBackends[d]) throw new Error("no such backend: " + d);
          reg.execBackend = d;
        } else {
          const n = String(p.name || "").trim().toLowerCase()
            .replace(/[^a-z0-9_-]/g, "-").slice(0, 40);
          if (!n) throw new Error("no name");
          if (n === "local") throw new Error("'local' is the built-in backend and cannot be redefined");
          if (p.remove) {
            delete reg.execBackends[n];
            for (const a of Object.values(reg.agents)) if (a.backend === n) delete a.backend;
            if (reg.execBackend === n) reg.execBackend = "local";
          } else {
            const kind = String(p.kind || "").trim();
            if (!["docker", "ssh"].includes(kind)) throw new Error("kind must be docker or ssh");
            const spec = { kind };
            if (kind === "docker") {
              spec.image = String(p.image || "").trim().slice(0, 200);
              if (p.network) spec.network = String(p.network).trim().slice(0, 60);
              if (Array.isArray(p.args)) spec.args = p.args.map((x) => String(x).slice(0, 120)).slice(0, 20);
            } else {
              spec.host = String(p.host || "").trim().slice(0, 200);
              spec.officeDir = String(p.officeDir || "").trim().slice(0, 400);
              if (p.dir) spec.dir = String(p.dir).trim().slice(0, 400);
              if (p.identity) spec.identity = String(p.identity).trim().slice(0, 400);
              if (p.port) spec.port = Math.max(1, Math.min(65535, Number(p.port) || 22));
            }
            // Build it once here so a broken definition is refused at the point
            // the owner can still see why, not on the next agent run.
            execBackend.plan(spec, {
              argv: ["-p", "--settings", path.join(WORKSPACE, ".claude", "settings.json")],
              cwd: WORKSPACE, env: {}, officeRoot: path.join(__dirname, ".."),
            });
            reg.execBackends[n] = spec;
          }
        }
        saveReg();
        pushRoster();
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        // JSON, because the Tools UI reads api() responses as JSON — a refusal
        // the owner cannot see is the same as no refusal at all.
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: String(e.message) }));
      }
    });
  } else if (req.method === "POST" && req.url === "/registry/mcp") {
    // Custom capability = MCP servers (the Claude Code plugin standard).
    // name + launch command; assignment per agent via "mcp:<name>" entries.
    readBody(req, (body) => {
      try {
        const { name, command, remove } = JSON.parse(body);
        const n = String(name || "").trim().toLowerCase()
          .replace(/[^a-z0-9_-]/g, "-").slice(0, 40);
        if (!n) throw new Error("no name");
        if (remove) {
          delete reg.mcpServers[n];
          for (const a of Object.values(reg.agents))
            a.tools = (a.tools || []).filter((t) => t !== "mcp:" + n);
        } else {
          if (!command) throw new Error("no command");
          reg.mcpServers[n] = { command: String(command).trim().slice(0, 300) };
        }
        saveReg();
        pushRoster();
        res.writeHead(200);
        res.end("ok");
      } catch (e) {
        res.writeHead(400);
        res.end(String(e.message));
      }
    });

  } else if (req.method === "GET" && req.url === "/projects") {
    sweepProjects();  // freshen window truth in the background for next read
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ projects: projectStatus(), places: reg.places }));

  } else if (req.method === "POST" && req.url === "/projects") {
    // Register/create a project: name + (place shorthand | full path).
    // `remove` unregisters from the list only (files untouched);
    // `removeDisk` REALLY deletes the folder — allowed only for projects
    // this app created itself.
    readBody(req, (body) => {
      try {
        const p = JSON.parse(body);
        // Removal is HUMAN-ONLY: the overlay sends this header; an agent's
        // curl can never unregister or delete a project again.
        const humanUI = !!req.headers["x-bagidea-ui"];
        if (p.remove) {
          if (!humanUI) { res.writeHead(403); return res.end("human UI only"); }
          // Closing/removing a project must also close its real OS window —
          // otherwise the terminal lingers, orphaned from a project that's gone.
          winproj("stop", String(p.remove).replace(/[^\w-]/g, ""), () => {});
          projects = projects.filter((x) => x.id !== p.remove);
          saveProjects();
          broadcast({ type: "projects.changed" }, false);
          res.writeHead(200); return res.end("ok");
        }
        if (p.removeDisk) {
          if (!humanUI) { res.writeHead(403); return res.end("human UI only"); }
          const proj = projects.find((x) => x.id === p.removeDisk);
          if (!proj) { res.writeHead(404); return res.end("unknown project"); }
          if (!proj.created) { res.writeHead(403); return res.end("not created by this app"); }
          // Folders die hard: a dev server an agent left running
          // (next dev, vite, …) or the project's own terminal keeps files
          // locked and rmSync silently half-deletes. Order of battle:
          // close our project window → kill processes anchored in the dir →
          // delete with retries → readable error if something still holds on.
          const pid = p.removeDisk;
          const killProjectProcesses = (dir, cb) => {
            if (process.platform === "win32") {
              winproj("killdir", dir, cb);
            } else {
              // macOS/Linux: kill processes whose cwd or args reference this dir.
              // Use execFileSync (NOT execSync) to prevent shell injection via
              // project paths containing special characters.
              const { execFileSync } = require("child_process");
              try {
                const out = execFileSync("lsof", ["+D", dir],
                  { timeout: 5000, stdio: ["pipe", "pipe", "pipe"] }).toString();
                const pids = new Set();
                for (const line of out.split("\n").slice(1)) {
                  const cols = line.trim().split(/\s+/);
                  if (cols[1]) pids.add(cols[1]);
                }
                pids.forEach(p => {
                  try { process.kill(parseInt(p), "SIGTERM"); } catch {}
                });
              } catch {}
              setTimeout(cb, 500);
            }
          };
          winproj("stop", pid, () => killProjectProcesses(proj.dir, () => {
            setTimeout(() => {
              try {
                fs.rmSync(proj.dir, { recursive: true, force: true,
                  maxRetries: 6, retryDelay: 350 });
              } catch (e) {
                res.writeHead(409, { "content-type": "text/plain; charset=utf-8" });
                return res.end(`Delete failed — a file in the folder is in use (${e.code || e.message}). ` +
                  `Close the program/terminal sitting in this folder and press 🗑 again`);
              }
              projects = projects.filter((x) => x.id !== pid);
              saveProjects();
              broadcast({ type: "projects.changed" }, false);
              res.writeHead(200); res.end("ok");
            }, 700);
          }));
          return;
        }
        const proj = createProject(p.name, p.place, p.path);
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(proj));
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url === "/projects/open") {
    // ▶ open = the smart claude entry (no sessions → claude, one → -c,
    // several → -r so the user picks). 🖥 shell = plain terminal, NOT
    // counted as "project open" (no liveness marker).
    readBody(req, (body) => {
      try {
        const { id, mode = "play" } = JSON.parse(body);
        const dir = projectDir(id);
        if (!dir) { res.writeHead(404); return res.end("unknown project"); }
        const launch = (psCmd, title) => {
          if (process.platform === "win32") {
            // Windows Terminal when present (beautiful Thai fonts; a NEW
            // window, default-profile fonts), classic conhost as fallback.
            // --suppressApplicationTitle LOCKS the title: it's how hide/resume
            // finds exactly OUR window — WT shares one process across every
            // window, so titles are the only safe handle.
            const line = HAS_WT
              ? `/c start "" "${WT_EXE}" -w new new-tab --title "${title}" --suppressApplicationTitle -d "${dir}" powershell -NoLogo -NoExit -ExecutionPolicy Bypass ${psCmd}`
              : `/c start "${title}" /D "${dir}" conhost.exe powershell -NoLogo -NoExit -ExecutionPolicy Bypass ${psCmd}`;
            spawn("cmd.exe", [line],
              { windowsVerbatimArguments: true, windowsHide: true, detached: true });
          } else if (process.platform === "darwin") {
            // macOS: Open a new Terminal.app window, cd to project dir, run
            // claude, then set the window's custom title to BAGIDEA_PROJ_<id>
            // so macproj.sh sweep can identify it — mirrors the Windows
            // --suppressApplicationTitle approach.
            const cmd = psCmd || "";
            // psCmd on Windows is `-Command "..."` — extract the inner command for macOS
            const innerCmd = cmd.match(/-Command\s+"(.+)"/)?.[1] || "";
            const shellCmd = innerCmd || "exec bash";
            // Extract marker (#BAGIDEA_PROJ_<id>) from the command, or fall
            // back to the title parameter the caller already passes.
            const marker = (innerCmd.match(/#(BAGIDEA_PROJ_[\w-]+)/) || [])[1] || title;
            const esc = (s) => s.replace(/'/g, "'\\''");
            // Escape for AppleScript double-quoted string: backslash first, then dquote.
            const asEsc = (s) => String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
            // Capture the tab reference from `do script` so `set custom title`
            // targets exactly the window we just opened — `front window` is a
            // race when Terminal is busy creating the tab.
            const script = `tell application "Terminal"
  set t to do script "cd '${esc(dir)}' && ${esc(shellCmd)}"
  set custom title of (window 1 where tabs contains t) to "${asEsc(marker)}"
end tell`;
            spawn("osascript", ["-e", script], { detached: true });
          } else {
            // Linux: open a terminal at `dir` running the command. The Windows psCmd is
            // `-Command "<cmd> #marker"`; extract <cmd> (the #marker is also a bash
            // comment, so it's harmless). We don't track the window — winproj() is a
            // no-op on Linux, so hide/resume just don't apply.
            const m = String(psCmd).match(/^-Command "([\s\S]*)"$/);
            const inner = m ? m[1] : "";
            const bashLine = `cd ${JSON.stringify(dir)}; ${inner ? inner + "; " : ""}exec bash`;
            const terms = [
              ["x-terminal-emulator", ["-e", "bash", "-lc", bashLine]],
              ["gnome-terminal", ["--working-directory=" + dir, "--", "bash", "-lc", bashLine]],
              ["konsole", ["--workdir", dir, "-e", "bash", "-lc", bashLine]],
              ["xfce4-terminal", ["--working-directory=" + dir, "-e", "bash -lc " + JSON.stringify(bashLine)]],
              ["xterm", ["-e", "bash", "-lc", bashLine]],
            ];
            (function tryTerm(i) {
              if (i >= terms.length) return;
              const c = spawn(terms[i][0], terms[i][1], { detached: true, stdio: "ignore" });
              c.on("error", () => tryTerm(i + 1));
            })(0);
          }
        };
        if (mode === "folder") {
          const openCmd = process.platform === "win32" ? "explorer" : "open";
          spawn(openCmd, [dir], { detached: true });
        } else if (mode === "shell") {
          // Plain shell, no marker — not counted as "project open".
          launch("", path.basename(dir));
        } else if (id in projWin) {
          // ONE window per project, always: if it exists (even hidden),
          // surface THAT — never spawn a second one on top of it.
          winproj("show", id, () => sweepProjects());
        } else {
          // LOCK (one occupant at a time): while an agent is working inside this
          // project you can't open it — opening would fork its live session. Stop
          // the agent (⏹) to take over, or wait for it to finish. The reverse
          // also holds: an agent won't be dispatched into a project you have open.
          if ((projRuns[id] || 0) > 0) {
            res.writeHead(409, { "content-type": "text/plain; charset=utf-8" });
            return res.end("An agent is working in this project — press ⏹ to stop it before you open it yourself, or wait until the work is done");
          }
          // No trust-dialog ambush in the new window — and no repo-supplied hook
          // firing in it either, until the owner has approved it (#39).
          if (!ensureTrusted(dir, { project: id })) {
            res.writeHead(409, { "content-type": "text/plain; charset=utf-8" });
            return res.end("This project ships its own hooks that run automatically — approve them in the Security Center before it can be opened");
          }
          // Smart entry: resume the NEWEST session explicitly — straight into
          // where the work happened. Fresh claude only when there's no session.
          const sid = newestSid(dir);
          const cmd = sid ? `claude --resume ${sid}` : "claude";
          launch(`-Command "${cmd} #BAGIDEA_PROJ_${id}"`, `BAGIDEA_PROJ_${id}`);
          setTimeout(sweepProjects, 2500);
        }
        res.writeHead(200); res.end("ok");
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && (req.url === "/projects/stop" ||
      req.url === "/projects/hide" || req.url === "/projects/resume")) {
    // ⏹ stop kills the window tree for real. 🫥 hide tucks the window away
    // while claude keeps working; ▶ resume brings the same window back.
    readBody(req, (body) => {
      try {
        const { id } = JSON.parse(body);
        const action = req.url.endsWith("stop") ? "stop"
          : req.url.endsWith("hide") ? "hide" : "show";
        winproj(action, String(id).replace(/[^\w-]/g, ""), () => {
          sweepProjects();
          // After a stop, confirm again once the window/process has fully gone —
          // an immediate sweep can still race the kill and re-flag it as open.
          if (action === "stop") setTimeout(sweepProjects, 1500);
        });
        res.writeHead(200); res.end("ok");
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url === "/task/stop") {
    // ⏹ Cancel a running agent task mid-flight (kill its claude child by task id).
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    readBody(req, (body) => {
      try {
        const { task, agent } = JSON.parse(body);
        const kill = (rec, t) => {
          if (rec) {
            killTree(rec.child);
          }
          runChildren.delete(t);
          // Always clear the strip — covers stale/replayed entries whose child is already gone.
          // NEVER name an empty agent: the wallpaper gives a body to whatever id an event
          // carries, and "" is not a teammate — stopping a stale row used to leave a
          // nameless phantom standing on the floor that nothing could clean up. Unknown
          // owner ⇒ omit the field and let the renderer resolve it from the task id.
          const who = (rec && rec.agent) || agent || "";
          const ev = { type: "task.completed", task: t };
          if (who) ev.agent = who;
          broadcast(ev);
        };
        if (task) kill(runChildren.get(task), task);
        if (agent) { for (const [t, rec] of [...runChildren]) if (rec.agent === agent) kill(rec, t); }
        // 🧠 Runs still WAITING for a local-model slot have no child yet — drop them
        // from the queue too, or a stopped agent would spring back to life later.
        for (const p of Object.keys(localslots.GATED)) {
          const lane = localSlots.laneFor(p);
          const gone = lane ? lane.cancel((m) => (task && m.task === task) || (agent && m.agent === agent)) : [];
          for (const j of gone) { try { j.meta.onCancel && j.meta.onCancel("stopped by the owner while waiting for a local-model slot"); } catch {} }
        }
        res.writeHead(200); res.end("ok");
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url === "/projects/stopwork") {
    // ⏹ Stop the AGENT working inside a project so the owner can take it over
    // (the lock's "stop to enter" path). Human-UI only.
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    readBody(req, (body) => {
      try {
        const { id } = JSON.parse(body);
        const set = projChildren[id];
        if (set) {
          for (const c of set) {
            killTree(c);
          }
        }
        // Clear the lock immediately; the children's close handlers also settle it.
        projChildren[id] = new Set();
        projRuns[id] = 0;
        projAgents[id] = {};
        broadcast({ type: "projects.changed" }, false);
        res.writeHead(200); res.end("ok");
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "GET" && req.url.startsWith("/fs")) {
    // Directory listing for the in-house folder picker (Blender-style UI in
    // the overlay — no off-theme Windows dialogs).
    {
      const q = new URL(req.url, "http://x").searchParams;
      let dir = q.get("dir") || "";
      const drives = [];
      if (process.platform === "win32") {
        for (let c = 65; c <= 90; c++) {
          const d = String.fromCharCode(c) + ":\\";
          try { if (fs.existsSync(d)) drives.push(d); } catch {}
        }
      }
      if (!dir) {
        if (process.platform === "win32") {
          dir = drives.includes("D:\\") ? "D:\\" : drives[0] || "C:\\";
        } else {
          dir = require("os").homedir();
        }
      }
      let dirs = [];
      try {
        dirs = fs.readdirSync(dir, { withFileTypes: true })
          .filter((e) => e.isDirectory() && !e.name.startsWith(".") &&
            !e.name.startsWith("$"))
          .map((e) => e.name).sort((a, b) => a.localeCompare(b));
      } catch {}
      const parent = path.dirname(dir);
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ path: dir, parent: parent === dir ? null : parent,
        dirs, drives }));
    }

  } else if (req.method === "POST" && req.url === "/fs/mkdir") {
    readBody(req, (body) => {
      try {
        const { dir, name } = JSON.parse(body);
        const n = String(name || "").trim().replace(/[<>:"/\\|?*]/g, "");
        if (!dir || !n) throw new Error("need dir + name");
        fs.mkdirSync(path.join(dir, n));
        res.writeHead(200); res.end("ok");
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url === "/fs/native-pick") {
    // Native OS folder picker — cross-platform:
    //   macOS:   osascript `choose folder` (NSOpenPanel)
    //   Windows: PowerShell FolderBrowserDialog
    //   Linux:   zenity --file-selection --directory (if installed)
    // Linux without zenity returns 404 so the client falls back to the
    // in-house picker. A cancelled dialog returns { path: null }.
    // Human-UI only, same boundary as the other /fs + /task + /projects
    // endpoints that surface a modal dialog to the user.
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    const { execFile } = require("child_process");
    const picked = (p) => {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ path: p || null }));
    };
    if (process.platform === "darwin") {
      execFile("osascript", ["-e", "try\nPOSIX path of (choose folder)\non error\n\"\"\nend try"],
        { timeout: 300000 }, (e, out) => {
          if (e) { res.writeHead(500); res.end(String(e.message)); return; }
          picked(String(out || "").trim());
        });
    } else if (process.platform === "win32") {
      // FolderBrowserDialog.ShowDialog() needs STA. powershell.exe (5.1, the
      // common case) is STA by default so this just works. pwsh (7+) is MTA
      // and would throw — we hardcode "powershell" (5.1) to stay on STA.
      const ps = "Add-Type -AssemblyName System.Windows.Forms; " +
        "$f = New-Object System.Windows.Forms.FolderBrowserDialog; " +
        "if ($f.ShowDialog() -eq 'OK') { $f.SelectedPath } else { '' }";
      execFile("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps],
        { timeout: 300000, windowsHide: true }, (e, out) => {
          if (e) { res.writeHead(500); res.end(String(e.message)); return; }
          picked(String(out || "").trim());
        });
    } else {
      // Linux: zenity if installed. ENOENT → 404 (client falls back to in-house).
      execFile("zenity", ["--file-selection", "--directory"],
        { timeout: 300000 }, (e, out) => {
          if (e && e.code === "ENOENT") { res.writeHead(404); res.end("zenity not installed"); return; }
          if (e) { res.writeHead(500); res.end(String(e.message)); return; }
          picked(String(out || "").trim());
        });
    }

  } else if (req.method === "POST" && req.url === "/places") {
    readBody(req, (body) => {
      try {
        const { name, folder, remove } = JSON.parse(body);
        const n = String(name || "").trim().slice(0, 40);
        if (!n) throw new Error("no name");
        if (remove) delete reg.places[n];
        else {
          if (!folder) throw new Error("no folder");
          reg.places[n] = String(folder).trim();
        }
        saveReg();
        res.writeHead(200); res.end("ok");
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "GET" && req.url === "/jobs") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ jobs }));

  } else if (req.method === "POST" && req.url === "/jobs") {
    // Create a standing work order: now / at (one-shot or daily) / every N.
    readBody(req, (body) => {
      try {
        const job = createJob(JSON.parse(body));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: job.id }));
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url === "/jobs/update") {
    readBody(req, (body) => {
      try {
        const p = JSON.parse(body);
        const job = jobs.find((j) => j.id === p.id);
        if (!job) { res.writeHead(404); return res.end("unknown job"); }
        { const ap = approvals.byRef("job", p.id);
          if (ap && (p.remove || p.enabled === true)) approvals.respond(ap.id, p.remove ? "delete" : "enable", { by: "ui" }); }
        if (p.remove) {
          jobs = jobs.filter((j) => j.id !== p.id);
        } else {
          if (p.enabled !== undefined) job.enabled = !!p.enabled;
          if (typeof p.prompt === "string" && p.prompt.trim()) job.prompt = p.prompt.slice(0, 4000);
          if (p.agent && reg.agents[p.agent] && p.agent !== "ceo") job.agent = p.agent;
          if (p.everyMin !== undefined) job.everyMin = Math.max(5, Number(p.everyMin) || 10);
          if (typeof p.time === "string") job.time = p.time.slice(0, 5);
          if (p.daily !== undefined) job.daily = !!p.daily;
          if (p.at !== undefined) job.at = Number(p.at) || 0;
          // Re-scheduling a one-time 'at' that already fired re-arms it.
          if (p.at !== undefined || p.time !== undefined) { job.lastRun = 0; delete job.lastDay; }
        }
        saveJobs();
        broadcast({ type: "jobs.changed" }, false);
        res.writeHead(200); res.end("ok");
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "GET" && req.url === "/office-md") {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    try { res.end(fs.readFileSync(OFFICE_MD, "utf8")); } catch { res.end(""); }

  } else if (req.method === "POST" && req.url === "/office-md") {
    readBody(req, (body) => {
      try {
        const { text } = JSON.parse(body);
        fs.writeFileSync(OFFICE_MD, String(text || "").slice(0, 64000));
        res.writeHead(200); res.end("ok");
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "GET" && req.url === "/notes") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ notes }));

  } else if (req.method === "POST" && req.url === "/notes") {
    readBody(req, (body) => {
      try {
        const p = JSON.parse(body);
        if (p.remove) notes = notes.filter((n) => n.id !== p.remove);
        else if (p.edit) {
          const n = notes.find((x) => x.id === p.edit);
          if (!n) throw new Error("note not found");
          const txt = String(p.text || "").trim().slice(0, 500);
          if (!txt) throw new Error("empty");
          n.text = txt;  // keep id/who/ts so the note stays in place
        }
        else if (p.text) notes.push({ id: "n" + Date.now(), who: p.who || "you",
          text: String(p.text).slice(0, 500), ts: Date.now() });
        else throw new Error("no text");
        saveNotes();
        res.writeHead(200); res.end("ok");
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "GET" && req.url.split("?")[0] === "/calendar") {
    // 📅 events + the next 30 days of occurrences (recurrence expanded).
    const q = new URL(req.url, "http://x").searchParams;
    const from = Number(q.get("from")) || Date.now(), to = Number(q.get("to")) || from + 30 * 86400000;
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ cal: calendar.list(), upcoming: calendar.occurrences(from, to, { limit: 300 }) }));

  } else if (req.method === "POST" && req.url === "/calendar") {
    // { title, at, end?, allDay?, remindMin?, recurrence?, link?, agent?, notes? } · { edit: id, …patch } · { remove: id }
    readBody(req, (body) => {
      try {
        const p = JSON.parse(body);
        let out = { ok: true };
        if (p.remove) { if (!calendar.remove(p.remove)) throw new Error("not found"); }
        else if (p.edit) out = calendar.edit(p.edit, p);
        else out = calendar.add(p);
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(out));
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "GET" && req.url === "/calendar/ics") {
    // The office calendar as a .ics file — subscribe to it, or import it once.
    res.writeHead(200, { "content-type": "text/calendar; charset=utf-8", "content-disposition": "attachment; filename=\"bagidea-office.ics\"" });
    res.end(calendar.toICS());

  } else if (req.method === "POST" && req.url === "/calendar/import") {
    // { ics: "<text>" } — VEVENTs in; the same UID updates instead of duplicating. Human UI only.
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    readBodyRaw(req, (raw) => {
      try {
        let text = raw.toString("utf8");
        if (/^\s*\{/.test(text)) text = String(JSON.parse(text).ics || "");
        const r = calendar.importICS(text);
        res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(r));
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  // ---- 📋 tasks (v1.4) --------------------------------------------------------
  } else if (req.method === "GET" && req.url.split("?")[0] === "/tasks") {
    const q = new URL(req.url, "http://x").searchParams;
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ tasks: tasks.list({ status: q.get("status") || "", owner: q.get("owner") || "", project: q.get("project") || "", kind: q.get("kind") || "",
      open: q.get("open") === "1", limit: Number(q.get("limit")) || 0 }), summary: tasks.summary() }));

  } else if (req.method === "GET" && req.url === "/tasks/board") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ board: tasks.board(), summary: tasks.summary(), agents: Object.fromEntries(Object.entries(reg.agents).map(([id, a]) => [id, a.name || id])) }));

  } else if (req.method === "POST" && req.url === "/tasks") {
    // Create a card. Agents use this from Bash (see tasks.agentNote); the UI too.
    readBody(req, (body) => {
      try {
        const p = JSON.parse(body);
        if (p.owner && p.owner !== "you" && !reg.agents[p.owner]) throw new Error("unknown owner: " + p.owner);
        const t = tasks.create(p, req.headers["x-bagidea-ui"] ? "you" : (p.by || "agent"), { strict: true });
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(t));
      } catch (e) { taskError(res, e); }
    });

  } else if (req.method === "POST" && req.url === "/tasks/update") {
    readBody(req, (body) => {
      try {
        const p = JSON.parse(body);
        if (p.owner && p.owner !== "you" && !reg.agents[p.owner]) throw new Error("unknown owner: " + p.owner);
        const t = tasks.update(p.id, p, req.headers["x-bagidea-ui"] ? "you" : "agent", { strict: true });
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(t));
      } catch (e) { taskError(res, e); }
    });

  } else if (req.method === "POST" && req.url === "/tasks/move") {
    readBody(req, (body) => {
      try {
        const p = JSON.parse(body);
        const t = tasks.move(p.id, p.status, req.headers["x-bagidea-ui"] ? "you" : "agent");
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(t));
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url === "/tasks/delete") {
    // Deleting is the owner's — an agent marks a card done, it never makes one vanish.
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    readBody(req, (body) => {
      try { const p = JSON.parse(body); res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: tasks.remove(p.id) })); }
      catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  // ---- 🧑‍💻 codex (v1.4) --------------------------------------------------------
  } else if (req.method === "GET" && req.url === "/codex/status") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(codex.status()));

  } else if (req.method === "POST" && req.url === "/codex/settings") {
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    readBody(req, (body) => {
      try { const out = codex.setSettings(JSON.parse(body)); res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(out)); }
      catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && (req.url === "/codex/exec" || req.url === "/codex/review")) {
    // { task | instructions, project?, sandbox?, model?, agent?, base?, commit? } — returns when Codex finishes.
    readBody(req, (body) => {
      let p; try { p = JSON.parse(body); } catch { res.writeHead(400); return res.end("bad json"); }
      const agent = p.agent && reg.agents[p.agent] && p.agent !== "ceo" ? p.agent : "main";
      const kind = req.url.endsWith("/review") ? "review" : "exec";
      if (kind === "exec" && !String(p.task || "").trim()) { res.writeHead(400); return res.end("task is required"); }
      let run;
      try { run = codexMission(kind, p, agent); } catch (e) { res.writeHead(400); return res.end(String(e.message)); }
      run.then((r) => { res.writeHead(200, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(r)); })
         .catch((e) => { res.writeHead(500); res.end(String(e && e.message)); });
    });

  } else if (req.method === "POST" && req.url === "/codex/cancel") {
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    readBody(req, (body) => {
      try { const p = JSON.parse(body); res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: codex.cancel(p.id) })); }
      catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "GET" && req.url === "/workflows/types") {
    // Node types the Builder can offer: built-ins plus what the office and plugins registered.
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ types: workflows.nodeTypes() }));

  } else if (req.method === "POST" && req.url === "/registry/key") {
    // 🔑 API key vault: ENV_NAME → value, injected into every agent run's
    // environment (OPENAI_API_KEY, GEMINI_API_KEY, …). Agents are told the
    // NAMES via projectNote; values live only in registry.json + env.
    readBody(req, (body) => {
      try {
        const { name, value, remove } = JSON.parse(body);
        const n = String(name || "").trim().toUpperCase()
          .replace(/[^A-Z0-9_]/g, "_").slice(0, 64);
        if (!n) throw new Error("no name");
        if (remove) delete reg.apiKeys[n];
        else {
          if (!value) throw new Error("no value");
          reg.apiKeys[n] = String(value).trim().slice(0, 500);
        }
        saveReg();
        pushRoster();   // feature gates flip live in every client
        res.writeHead(200); res.end("ok");
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url.startsWith("/proxy/")) {
    // 🧠 Built-in Anthropic↔OpenAI translator: claude (ANTHROPIC_BASE_URL →
    // /proxy/<provider>) posts here; we call OpenAI/Gemini with the user's main
    // key and translate the reply back (streaming + tool-use). See proxy.js.
    const prov = (req.url.split("/")[2] || "").split("?")[0];
    readBodyRaw(req, (raw) => {
      proxy.handle(req, res, prov, reg, raw).catch((e) => {
        try {
          if (!res.headersSent) {
            res.writeHead(502, { "content-type": "application/json" });
            res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: String(e && e.message) } }));
          } else { res.end(); }
        } catch {}
      });
    });

  } else if (req.method === "POST" && req.url === "/registry/provider") {
    // 🧠 Swappable-brain credentials: per-provider token / baseUrl / model
    // overrides (glm/deepseek/qwen/minimax/litellm…). Values live only in
    // registry.json + the agent's spawn env — never sent to Anthropic.
    // Owner-only (handles secrets + brain config) — same boundary as /registry/agent.
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    readBody(req, (body) => {
      try {
        const { provider, token, baseUrl, model, kind, label, remove } = JSON.parse(body);
        if (!provider) throw new Error("provider required");
        reg.providerConfig = reg.providerConfig || {};
        if (remove) {
          delete reg.providerConfig[provider];
        } else {
          const c = reg.providerConfig[provider] || {};
          if (token !== undefined) { c.token = String(token).slice(0, 400); c.connected = false; }
          if (baseUrl !== undefined) {
            let b = String(baseUrl).slice(0, 300).trim();
            // Claude CLI appends /v1/messages itself — a user-supplied …/v1 doubles it → 405.
            // Strip for anthropic-kind; leave openai-kind alone (proxy handles its own pathing).
            const effectiveKind = kind || c.kind || "anthropic";
            if (effectiveKind !== "openai") {
              b = b.replace(/\/+$/, "").replace(/\/v1$/, "");
            }
            c.baseUrl = b;
          }
          if (model !== undefined) c.model = String(model).slice(0, 60);
          if (kind !== undefined) c.kind = kind === "openai" ? "openai" : "anthropic";
          if (label !== undefined) c.label = String(label).slice(0, 40);
          reg.providerConfig[provider] = c;
        }
        saveReg();
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url === "/registry/models/refresh") {
    // ↻ Pull the LIVE model list for one provider, or "all" (claude + every
    // connected one). Anthropic included — that list used to be hand-maintained
    // per release, which is why a just-released model could stay invisible.
    readBody(req, async (body) => {
      let p = "all";
      try { p = JSON.parse(body || "{}").provider || "all"; } catch {}
      try {
        const out = p === "all" ? await refreshAllModels("ui") : { [p]: await refreshProviderModels(p) };
        const results = {};
        for (const [k, v] of Object.entries(out)) results[k] = { ok: !!(v && v.ok), n: (v && v.n) || 0, msg: (v && v.msg) || "" };
        const one = p === "all" ? null : out[p];
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({
          ok: p === "all" ? Object.values(results).some((r) => r.ok) : !!(one && one.ok),
          models: (one && one.models) || null,
          msg: (one && one.msg) || "",
          results,
        }));
      } catch (e) {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, models: null, msg: String((e && e.message) || e), results: {} }));
      }
    });

  } else if (req.method === "POST" && req.url === "/registry/provider/test") {
    // 🧪 Validate a provider's key (and, for openai/gemini, fetch its live model
    // list). Persists reg.providerConfig[p].connected so the UI shows the state.
    readBody(req, async (body) => {
      const done = (ok, msg, models) => {
        try {
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok, msg, models: models || null }));
        } catch {}
      };
      try {
        const { provider } = JSON.parse(body);
        reg.providerConfig = reg.providerConfig || {};
        const pc = reg.providerConfig[provider] || {};
        const spec = providers.PROVIDERS[provider];
        const kind = spec ? spec.format : pc.kind;   // "anthropic" | "openai"
        if (!kind) return done(false, "unknown provider");
        const setConn = (ok, models) => {
          reg.providerConfig[provider] = reg.providerConfig[provider] || {};
          reg.providerConfig[provider].connected = ok;
          if (models) reg.providerConfig[provider].models = models;
          try { saveReg(); } catch {}
        };
        const signal = AbortSignal.timeout ? AbortSignal.timeout(12000) : undefined;
        if (kind === "openai") {
          // OpenAI-compatible: GET /models validates the key + lists usable models.
          const { models: modelsUrl, key } = proxy.upstreamFor(provider, reg);
          if (!modelsUrl) return done(false, "no endpoint found");
          if (!key) return done(false, "no key set yet");
          const r = await fetch(modelsUrl, { headers: { authorization: "Bearer " + key }, signal });
          if (r.ok) {
            let models = [];
            try { const j = await r.json(); captureModelCtx(provider, j.data); models = proxy.cleanModels((j.data || []).map((m) => m.id)).slice(0, 300); } catch {}
            setConn(true, models);
            return done(true, "connected ✓", models);
          }
          setConn(false);
          return done(false, "key rejected (HTTP " + r.status + ")");
        }
        // anthropic-compatible: a 1-token /v1/messages probe (401/403 = bad key).
        const base = pc.baseUrl || (spec && spec.baseUrl);
        if (!base) return done(false, "no endpoint found");
        if (!pc.token) return done(false, "no key set yet");
        const model = pc.model || (spec && spec.models && spec.models.find(Boolean)) || "";
        const r = await fetch(base.replace(/\/+$/, "") + "/v1/messages", {
          method: "POST", signal,
          headers: { "content-type": "application/json", "x-api-key": pc.token,
            authorization: "Bearer " + pc.token, "anthropic-version": "2023-06-01" },
          body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "hi" }] }),
        });
        const authBad = r.status === 401 || r.status === 403;  // bad key
        const pathBad = r.status === 404 || r.status === 405;   // doubled /v1 or wrong endpoint
        // Best-effort: pull the provider's LIVE model list from its OpenAI-compatible
        // /models endpoint so the picker is always current (GLM/DeepSeek/Qwen/Moonshot…).
        // A failure here never blocks the connection — static hints + the free-type field
        // still work.
        let models = null;
        const murl = pc.modelsUrl || (spec && spec.modelsUrl);
        if (!authBad && !pathBad && murl) {
          try {
            const msig = AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined;
            const mr = await fetch(murl, { headers: { authorization: "Bearer " + pc.token }, signal: msig });
            if (mr.ok) { const j = await mr.json(); captureModelCtx(provider, j.data); models = proxy.cleanModels((j.data || []).map((m) => m.id)).slice(0, 300); }
          } catch {}
        }
        setConn(!authBad && !pathBad, models && models.length ? models : null);
        if (pathBad) return done(false, "wrong endpoint (HTTP " + r.status + ") — if the baseUrl ends with /v1, drop it");
        return done(!authBad, authBad ? "key rejected (HTTP " + r.status + ")" : "connected ✓", models);
      } catch (e) { return done(false, String((e && e.message) || e)); }
    });

  } else if (req.method === "GET" && req.url === "/claude/auth") {
    // 🔓 Is Claude usable? Logged-in (credentials file / oauthAccount) OR API key set.
    const home = require("os").homedir();
    let loggedIn = false;
    try { loggedIn = fs.existsSync(path.join(home, ".claude", ".credentials.json")); } catch {}
    if (!loggedIn) {
      try { const j = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8"));
        loggedIn = !!(j && (j.oauthAccount || j.userID)); } catch {}
    }
    const viaKey = !!(reg.apiKeys && reg.apiKeys.ANTHROPIC_API_KEY);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ loggedIn, viaKey, connected: loggedIn || viaKey }));

  } else if (req.method === "POST" && req.url === "/claude/login") {
    // 🔓 Open a terminal running `claude` so the user completes browser OAuth login.
    try {
      if (process.platform === "win32")
        spawn("cmd", ["/c", "start", "Claude Login", "cmd", "/k", "claude"], { detached: true });
      else if (process.platform === "darwin")
        spawn("osascript", ["-e", 'tell application "Terminal" to do script "claude"'], { detached: true });
      else spawn("x-terminal-emulator", ["-e", "claude"], { detached: true });
      res.writeHead(200, { "content-type": "application/json" }); res.end("{}");
    } catch (e) { res.writeHead(500); res.end(String(e.message)); }

  } else if (req.method === "POST" && req.url === "/registry/channel") {
    // 🔗 channel connector config — saving restarts the connectors live.
    readBody(req, (body) => {
      try {
        const { kind, config } = JSON.parse(body);
        if (!["telegram", "discord", "line", "slack", "whatsapp", "messenger", "feishu"].includes(kind)) throw new Error("bad kind");
        reg.channels[kind] = {
          enabled: !!(config && config.enabled),
          token: String((config && config.token) || "").trim().slice(0, 300),
          chat: String((config && config.chat) || "").trim().slice(0, 80),
          channel: String((config && config.channel) || "").trim().slice(0, 80),
          secret: String((config && config.secret) || "").trim().slice(0, 200),
          phone: String((config && config.phone) || "").trim().slice(0, 80),     // WhatsApp phone number id
          verify: String((config && config.verify) || "").trim().slice(0, 200),  // Meta webhook verify token · Feishu Verification Token
        };
        // Feishu / Lark: app id + secret (above), an optional Encrypt Key, and which host.
        if (kind === "feishu") Object.assign(reg.channels[kind], {
          appId: String((config && config.appId) || "").trim().slice(0, 80),
          encryptKey: String((config && config.encryptKey) || "").trim().slice(0, 200),
          domain: config && config.domain === "lark" ? "lark" : "feishu",
        });
        saveReg();
        channels.restart();
        res.writeHead(200); res.end("ok");
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url === "/upload") {
    // 📎 chat attachments → workspace/uploads (agents Read them by path).
    readBodyRaw(req, (buf) => {
      try {
        if (!buf.length) throw new Error("empty file");
        if (buf.length > 80 * 1024 * 1024) throw new Error("file larger than 80MB");
        const raw = decodeURIComponent(String(req.headers["x-file-name"] || "file.bin"));
        const safe = raw.replace(/[^\w.ก-๙ -]/g, "_").slice(-80);
        const dir = path.join(WORKSPACE, "uploads");
        fs.mkdirSync(dir, { recursive: true });
        const name = Date.now() + "_" + safe;
        const full = path.join(dir, name);
        fs.writeFileSync(full, buf);
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ path: full, url: "/uploads/" + encodeURIComponent(name), name: safe }));
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "GET" && req.url.startsWith("/uploads/")) {
    const name = decodeURIComponent(req.url.slice(9).split("?")[0]).replace(/[\\/]|\.\./g, "");
    serveMedia(res, path.join(WORKSPACE, "uploads", name), req);

  } else if (req.method === "GET" && req.url.startsWith("/media?")) {
    // Render agent-produced or user-referenced media in chat from an absolute
    // path ANYWHERE on disk — people kept having to copy images into the
    // workspace just to see them, which defeats the point. <img> tags can't
    // send auth headers, so we can't gate this by the UI header; instead the
    // safety comes from serveMedia itself, which serves ONLY media MIME types
    // (image/video/audio/pdf) — never source, .env, keys, or arbitrary files —
    // and the daemon binds to localhost. So the worst a stray request can do is
    // display a media file, and cross-origin pages can't read its bytes back
    // (CORS + canvas taint). That's an acceptable trade for "media just shows".
    const p = new URL(req.url, "http://x").searchParams.get("p") || "";
    serveMedia(res, path.resolve(p), req);

  } else if (req.method === "POST" && req.url === "/reveal") {
    // Open the OS file manager at a file (like LINE/other messengers). UI-only,
    // and the target must live under the workspace or a registered project.
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    readBody(req, (body) => {
      try {
        let p = String((JSON.parse(body) || {}).path || "");
        if (p.startsWith("/uploads/"))
          p = path.join(WORKSPACE, "uploads", decodeURIComponent(p.slice(9)).replace(/[\\/]|\.\./g, ""));
        p = path.resolve(p);
        // Reveal-in-folder just opens the OS file manager at a location — no file
        // is executed — and this route is UI-gated (x-bagidea-ui, CSRF-safe), so a
        // location anywhere on disk is fine. Lets the owner reveal media that lives
        // outside the workspace (the same files chat now previews from anywhere).
        if (!fs.existsSync(p)) { res.writeHead(404); return res.end("not found"); }
        // explorer.exe does NOT parse its command line with CRT rules: it wants
        // exactly `/select,"C:\dir\file.ext"` — the switch bare, the path quoted.
        // Passing "/select,<path>" as one argv token makes Node quote the WHOLE
        // token ("/select,C:\dir\my file.png") whenever the path holds a space —
        // explorer then fails to see /select at all and silently opens Documents.
        // windowsVerbatimArguments hands the line over untouched, so the quotes
        // land around the path only. A path can't contain `"` on Windows, so
        // wrapping it is safe. Verified on a path with spaces AND commas.
        if (process.platform === "win32")
          spawn("explorer.exe", ['/select,"' + p + '"'],
            { detached: true, windowsVerbatimArguments: true });
        else if (process.platform === "darwin") spawn("open", ["-R", p], { detached: true });
        else spawn("xdg-open", [path.dirname(p)], { detached: true });
        res.writeHead(200); res.end("ok");
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url === "/open") {
    // Open a file in the OS default app (image viewer, player, browser) — a real
    // separate, resizable window. Same UI-only + allowlist guard as /reveal.
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    readBody(req, (body) => {
      try {
        let p = String((JSON.parse(body) || {}).path || "");
        // An http(s) URL → open it in the system browser (office webviews can't follow
        // target=_blank, so links route here instead). Only http/https; nothing else.
        if (/^https?:\/\//i.test(p)) {
          // Windows: NOT `cmd /c start` — cmd.exe splits an unquoted URL at the first "&"
          // (a GitHub new-issue link lost its whole ?body=). PowerShell reads the URL from
          // the environment, so no quoting rule can touch it.
          if (process.platform === "win32") spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", "Start-Process -FilePath ([string]$env:BAGIDEA_OPEN_URL)"],
            { detached: true, windowsHide: true, env: { ...process.env, BAGIDEA_OPEN_URL: p } });
          else if (process.platform === "darwin") spawn("open", [p], { detached: true });
          else spawn("xdg-open", [p], { detached: true });
          res.writeHead(200); return res.end("ok");
        }
        if (p.startsWith("/uploads/"))
          p = path.join(WORKSPACE, "uploads", decodeURIComponent(p.slice(9)).replace(/[\\/]|\.\./g, ""));
        p = path.resolve(p);
        // "Open in default app" launches the file, so be stricter than chat preview
        // / reveal: files under the workspace or a registered project may open as
        // anything (a project .html, a report .txt…), but a path OUTSIDE those roots
        // is only opened when it's a media file. That lets people pop external images/
        // video out to a real viewer, without this becoming a way to run an arbitrary
        // .exe/.bat/.ps1 sitting elsewhere on disk.
        const roots = [path.resolve(WORKSPACE), ...projects.map((x) => path.resolve(x.dir))];
        const underRoot = roots.some((r) => p.toLowerCase() === r.toLowerCase() ||
          p.toLowerCase().startsWith(r.toLowerCase() + path.sep));
        if (!underRoot && !isMediaPath(p)) { res.writeHead(403); return res.end("outside allowed roots"); }
        if (!fs.existsSync(p)) { res.writeHead(404); return res.end("not found"); }
        if (process.platform === "win32") spawn("cmd", ["/c", "start", "", p], { detached: true, windowsHide: true });
        else if (process.platform === "darwin") spawn("open", [p], { detached: true });
        else spawn("xdg-open", [p], { detached: true });
        res.writeHead(200); res.end("ok");
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "GET" && req.url === "/layout") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    try { res.end(fs.readFileSync(LAYOUT_FILE, "utf8")); }
    catch { res.end(JSON.stringify({ items: [] })); }

  } else if (req.method === "GET" && req.url === "/assets") {
    // 🗂 imported model/image library — reusable across editor sessions.
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    try { res.end(fs.readFileSync(ASSETS_FILE, "utf8")); }
    catch { res.end(JSON.stringify({ assets: [] })); }

  } else if (req.method === "POST" && req.url === "/assets") {
    readBody(req, (body) => {
      try {
        const p = JSON.parse(body);
        let assets = [];
        try { assets = JSON.parse(fs.readFileSync(ASSETS_FILE, "utf8")).assets || []; } catch {}
        if (p.remove) assets = assets.filter((a) => a.path !== p.remove);
        else {
          const path_ = String(p.path || "").trim();
          const kind = p.kind === "image" ? "image" : "model";
          if (!path_) throw new Error("no path");
          if (!assets.some((a) => a.path === path_))
            assets.push({ path: path_, kind, name: path_.split(/[\\/]/).pop(), ts: Date.now() });
        }
        fs.writeFileSync(ASSETS_FILE, JSON.stringify({ assets }, null, 1));
        res.writeHead(200); res.end("ok");
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "GET" && req.url === "/presets") {
    // custom layout presets the user saved from the 3D editor (defaults live
    // in the editor itself).
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    try { res.end(fs.readFileSync(PRESETS_FILE, "utf8")); }
    catch { res.end(JSON.stringify({ presets: [] })); }

  } else if (req.method === "POST" && req.url === "/presets") {
    readBody(req, (body) => {
      try {
        const p = JSON.parse(body);
        let presets = [];
        try { presets = JSON.parse(fs.readFileSync(PRESETS_FILE, "utf8")).presets || []; } catch {}
        if (p.remove) presets = presets.filter((x) => x.name !== p.remove);
        else {
          const name = String(p.name || "").trim().slice(0, 40);
          if (!name || !Array.isArray(p.items)) throw new Error("need name + items");
          presets = presets.filter((x) => x.name !== name);  // overwrite same name
          presets.push({ name, items: p.items.slice(0, 500), ts: Date.now() });
        }
        fs.writeFileSync(PRESETS_FILE, JSON.stringify({ presets }, null, 1));
        res.writeHead(200); res.end("ok");
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url === "/layout") {
    // 🎨 Office Editor saves the whole layout; the world re-applies it live.
    readBody(req, (body) => {
      try {
        const j = JSON.parse(body);
        if (!Array.isArray(j.items)) throw new Error("items must be an array");
        const out = { items: j.items.slice(0, 500) };
        if (Array.isArray(j.rooms)) out.rooms = j.rooms.slice(0, 64);  // jigsaw room arrangement
        if (Array.isArray(j.ghost) && j.ghost.length === 2) out.ghost = j.ghost.map(Number);  // ghost deck pos
        if (typeof j.billboard === "string" && j.billboard) out.billboard = j.billboard.slice(0, 400);  // custom sign image
        fs.writeFileSync(LAYOUT_FILE, JSON.stringify(out, null, 1));
        broadcast({ type: "layout.changed" }, false);
        res.writeHead(200); res.end("ok");
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "GET" && req.url === "/plugins") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ plugins: plugins.list() }));

  // ---- 📦 the official plugin library (v1.5) ----------------------------------
  // Plugins that ship WITH the office (daemon/plugin-library/) but are not
  // installed until the owner says so — plugins/ stays empty by policy. One
  // click copies the folder into plugins/<id> and reloads; from then on it is an
  // ordinary plugin (data/ is its own, removal is the normal route).
  } else if (req.method === "GET" && req.url === "/plugins/library") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ library: pluginLibrary() }));

  } else if (req.method === "POST" && req.url === "/plugins/library/install") {
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    readBody(req, (body) => {
      try {
        const id = String(JSON.parse(body || "{}").id || "").replace(/[^\w-]/g, "");
        const entry = pluginLibrary().find((p) => p.id === id);
        if (!entry) throw new Error("no such library plugin: " + id);
        const dest = path.join(__dirname, "..", "plugins", id);
        if (fs.existsSync(dest)) throw new Error("already installed: " + id);
        fs.cpSync(entry.dir, dest, { recursive: true, filter: (src) => !/[\\/]data([\\/]|$)/.test(src.slice(entry.dir.length)) });
        const result = plugins.load();
        broadcast({ type: "plugins.changed" }, false);
        const failed = (result.failed || []).find((f) => f.id === id);
        if (failed) { res.writeHead(400, { "content-type": "application/json; charset=utf-8" }); return res.end(JSON.stringify({ ok: false, id, error: failed.error })); }
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, id, name: entry.name }));
      } catch (e) { res.writeHead(400, { "content-type": "text/plain; charset=utf-8" }); res.end(String(e.message)); }
    });

  // ---- 👥 team templates (v1.5, design I) ------------------------------------
  } else if (req.method === "GET" && req.url === "/teams") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ teams: teamTemplates().map((t) => ({ id: t.id, name: t.name, tagline: t.tagline, for: t.for,
      agents: t.agents.map((a) => ({ id: a.id, name: a.name, role: a.role, avatar: a.avatar, present: !!reg.agents[a.id] })) })), staff: staffCount(), max: MAX_STAFF }));

  } else if (req.method === "POST" && req.url === "/teams/hire") {
    // Hire a whole template team at once. Agents whose id already exists are
    // left alone (never overwritten); the hire cap still applies.
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    readBody(req, (body) => {
      try {
        const id = String(JSON.parse(body || "{}").id || "");
        const r = hireTeam(id);
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(r));
      } catch (e) { res.writeHead(400, { "content-type": "text/plain; charset=utf-8" }); res.end(String(e.message)); }
    });

  // ---- 🐞 "แจ้งทีมพัฒนา" — a problem report for the dev team -------------------
  } else if (req.method === "POST" && req.url === "/reports/prepare") {
    // Builds a REDACTED report (version/OS/GPU, the failed step + error, the log
    // tail), saves the full copy under daemon/reports/ and returns a prefilled
    // GitHub issue link. Nothing leaves this machine: the owner reviews the text
    // and presses Submit on GitHub. See daemon/report.js.
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    readBody(req, async (body) => {
      let report = null;
      try {
        report = require("./report");
        const r = await report.prepareReport(JSON.parse(body || "{}"), { reg, daemonDir: STATE_DIR, logDir: __dirname, version: APP_VERSION });
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(r));
      } catch (e) {
        const msg = String((e && e.message) || e);
        res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
        res.end(report ? report.redactSecrets(msg, { reg }) : msg);
      }
    });

  } else if (req.method === "POST" && req.url === "/plugins/reload") {
    // load() syntax-checks every index.js (node --check) before require(), so a
    // JS-broken plugin is rejected with a clear parser error instead of crashing
    // silently. Report failures explicitly — a reload that dropped a plugin is
    // NOT a plain "ok".
    const result = plugins.load();
    broadcast({ type: "plugins.changed" }, false);
    if (result && result.failed && result.failed.length) {
      res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, loaded: result.loaded, failed: result.failed }));
    } else {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, loaded: result ? result.loaded : 0 }));
    }

  } else if (req.method === "POST" && req.url === "/editor/open") {
    // 🎨 Ask the shell to open the editor — it shows its circular logo splash,
    // launches Godot tiny+cloaked behind it, and reveals when ready (the SAME
    // boot path as the wallpaper). Falls back to a direct launch if no shell.
    try {
      const tmp = require("os").tmpdir();
      try { fs.unlinkSync(path.join(tmp, "bagidea_editor_ready")); } catch {}
      fs.writeFileSync(path.join(tmp, "bagidea_editor_open_request"), String(Date.now()));
      // fallback: if the shell isn't running, launch directly after a beat.
      // Try every place a Godot engine could really be — the installer's tools
      // dir included ("some machines can't open the editor" was these fallbacks
      // pointing at paths no install ever uses, then failing SILENTLY).
      const gdir = path.join(__dirname, "..", "godot");
      const first = (list) => list.find((p) => p && fs.existsSync(p)) || "";
      let godot = "";
      if (process.platform === "win32") {
        godot = first([
          path.join(gdir, "bin", "BagIdeaOffice.exe"),
          process.env.BAGIDEA_GODOT,
          path.join(process.env.LOCALAPPDATA || "", "BagIdeaOffice", "tools", "godot", "Godot_v4.6.3-stable_win64.exe"),
          "C:\\Program Files\\Godot\\Godot_v4.6.3-stable_win64.exe",
        ]);
      } else if (process.platform === "darwin") {
        godot = first([
          path.join(gdir, "bin-mac", "Godot.app", "Contents", "MacOS", "Godot"),
          process.env.BAGIDEA_GODOT,
          "/Applications/Godot.app/Contents/MacOS/Godot",
        ]);
      } else {
        godot = first([path.join(gdir, "bin-linux", "godot"), process.env.BAGIDEA_GODOT,
          "/usr/local/bin/godot", "/usr/bin/godot"]);
      }
      // The shell's alive-flag is only proof while FRESH (it re-touches every 5s
      // since 0.9.45; a crash used to leave a stale flag that muted this fallback
      // forever). Old shells wrote it once — grace them with a long window.
      let shellUp = false;
      try {
        const st = fs.statSync(path.join(tmp, "bagidea_shell_alive"));
        shellUp = Date.now() - st.mtimeMs < 15000 ||
          (Date.now() - st.mtimeMs < 6 * 3600 * 1000 && !!procAlive("bagidea-office-shell"));
      } catch {}
      if (!shellUp) {
        if (!godot) {
          res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
          return res.end(JSON.stringify({ error:
            "Godot engine not found — re-run the installer, or set BAGIDEA_GODOT to your Godot 4.6 executable" }));
        }
        const child = spawn(godot, ["--path", gdir, "--", "--editor3d"],
          { detached: true, stdio: "ignore", windowsHide: false });
        child.on("error", (e) => console.error("[editor] spawn failed:", e && e.message));
        child.unref();
      }
      broadcast({ type: "editor.opening" }, false);
      res.writeHead(200); res.end("ok");
    } catch (e) { res.writeHead(500); res.end(String(e.message)); }

  } else if (req.method === "POST" && req.url === "/plugins/install") {
    // 📦 one-click install: git clone a plugin repo into plugins/ then reload.
    readBody(req, (body) => {
      try {
        if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
        const reqBody = JSON.parse(body);
        let url = String(reqBody.url || "").trim();
        const mode = String(reqBody.mode || "");   // "" → ask on conflict · "overwrite" · "new"
        if (!/^https:\/\/(github\.com|gitlab\.com|[\w.-]+)\/[\w.\-/]+$/.test(url))
          throw new Error("enter the plugin's git repo link, starting with https://");
        if (!url.endsWith(".git")) url += ".git";
        // Clone into a temp folder first, then move it to plugins/<id> using
        // the id from its OWN manifest — so the install folder always matches
        // the plugin id (remove + core protection look it up by id).
        const pluginsRoot = path.join(__dirname, "..", "plugins");
        const tmp = path.join(pluginsRoot, ".installing-" + Date.now());
        const { execFile } = require("child_process");
        execFile("git", ["clone", "--depth", "1", url, tmp], { timeout: 60000 }, (e) => {
          const fail = (msg) => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
            res.writeHead(400, { "content-type": "text/plain; charset=utf-8" }); res.end(msg); };
          if (e || !fs.existsSync(path.join(tmp, "plugin.json")))
            return fail(e ? "clone failed: " + e.message : "this repo has no plugin.json — not a valid plugin");
          let man = {}; try { man = JSON.parse(fs.readFileSync(path.join(tmp, "plugin.json"), "utf8")); } catch {}
          const repoName = url.split("/").pop().replace(/\.git$/, "");
          const id = String(man.id || repoName).replace(/[^\w-]/g, "");
          if (!id) return fail("plugin.json has no valid id");
          let finalId = id;
          let dest = path.join(pluginsRoot, id);
          if (fs.existsSync(dest)) {
            if (mode === "overwrite") {
              try { fs.rmSync(dest, { recursive: true, force: true }); }
              catch (err) { return fail("could not remove the old copy: " + err.message); }
            } else if (mode === "new") {
              // Install a SECOND copy under a free id (foo-2, foo-3…) and rewrite the
              // manifest id/name to match, so it's a genuinely distinct plugin.
              let n = 2;
              while (fs.existsSync(path.join(pluginsRoot, id + "-" + n))) n++;
              finalId = id + "-" + n;
              dest = path.join(pluginsRoot, finalId);
              try {
                man.id = finalId;
                if (man.name) man.name = man.name + " (" + n + ")";
                fs.writeFileSync(path.join(tmp, "plugin.json"), JSON.stringify(man, null, 2));
              } catch (err) { return fail("could not move the new copy into place: " + err.message); }
            } else {
              // No decision yet → let the UI ask the owner (overwrite vs new copy).
              try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
              res.writeHead(409, { "content-type": "application/json; charset=utf-8" });
              return res.end(JSON.stringify({ exists: true, id }));
            }
          }
          try { fs.renameSync(tmp, dest); } catch (err) { return fail("install failed: " + err.message); }
          plugins.load();
          broadcast({ type: "plugins.changed" }, false);
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, name: finalId }));
        });
      } catch (e) { res.writeHead(400, { "content-type": "text/plain; charset=utf-8" }); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url === "/plugins/intent") {
    // A bagidea:// deep link (from the web Plugins page) asking to install a
    // plugin. We do NOT install here — we broadcast an intent so the OFFICE asks
    // the user to confirm first. A web page must never silently install code.
    readBody(req, (body) => {
      try {
        if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
        let repo = String(JSON.parse(body || "{}").repo || "").trim();
        if (!/^https:\/\/(github\.com|gitlab\.com|[\w.-]+)\/[\w.\-/]+$/.test(repo))
          throw new Error("bad repo url");
        broadcast({ type: "plugin.intent", repo }, false);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url === "/plugins/remove") {
    readBody(req, (body) => {
      try {
        if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
        const id = String(JSON.parse(body).id || "").replace(/[^\w-]/g, "");
        const dir = plugins.dirOf(id);   // by manifest id — folder name may differ
        const manFile = dir && path.join(dir, "plugin.json");
        if (!dir || !fs.existsSync(manFile)) throw new Error("plugin not found");
        // Core plugins ship with the office and can't be uninstalled; only
        // plugins the user added (e.g. via GitHub) are removable.
        let man = {}; try { man = JSON.parse(fs.readFileSync(manFile, "utf8")); } catch {}
        if (man.core) throw new Error("a core plugin cannot be removed");
        fs.rmSync(dir, { recursive: true, force: true });
        plugins.load();
        broadcast({ type: "plugins.changed" }, false);
        res.writeHead(200); res.end("ok");
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url === "/plugins/check-updates") {
    // 🔄 For every git-installed plugin, compare local HEAD to the remote's HEAD
    // — read-only (`git ls-remote`, no fetch) — and report which ones are behind.
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    (async () => {
      const pexec = require("util").promisify(require("child_process").execFile);
      const pluginsRoot = path.join(__dirname, "..", "plugins");
      const out = {};
      await Promise.all(plugins.list().map(async (p) => {
        if (p.core) return;
        const dir = plugins.dirOf(p.id);   // by manifest id — folder name may differ
        if (!dir || !fs.existsSync(path.join(dir, ".git"))) return;
        try {
          const opt = { cwd: dir, timeout: 12000 };
          // Only shallow clones are Hub-installed (depth 1, never developed in).
          // A FULL clone is a dev's own working repo (e.g. waxwing) — never flag it,
          // so a one-click "update" can't discard their unpushed commits.
          const shallow = (await pexec("git", ["rev-parse", "--is-shallow-repository"], opt)).stdout.trim();
          if (shallow !== "true") return;
          const local = (await pexec("git", ["rev-parse", "HEAD"], opt)).stdout.trim();
          const ls = (await pexec("git", ["ls-remote", "origin", "HEAD"], opt)).stdout.trim();
          const remote = ls.split(/\s+/)[0] || "";
          if (remote && remote !== local) out[p.id] = true;
        } catch { /* offline / no remote → just don't flag it */ }
      }));
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ updates: out }));
    })();

  } else if (req.method === "POST" && req.url === "/plugins/update") {
    // ⬆ Update one plugin: git fetch + reset --hard to the remote HEAD, then reload.
    // Guarded — refuses if the working tree is dirty, so it can never clobber a
    // dev's own plugin checkout with uncommitted work (e.g. the canonical waxwing).
    readBody(req, (body) => {
      if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
      const { execFile } = require("child_process");
      try {
        const id = String(JSON.parse(body).id || "").replace(/[^\w-]/g, "");
        const dir = plugins.dirOf(id);   // by manifest id — folder name may differ
        const manFile = dir && path.join(dir, "plugin.json");
        if (!dir || !fs.existsSync(manFile)) throw new Error("plugin not found");
        let man = {}; try { man = JSON.parse(fs.readFileSync(manFile, "utf8")); } catch {}
        if (man.core) throw new Error("core plugins update with the app, not here");
        if (!fs.existsSync(path.join(dir, ".git"))) throw new Error("this plugin was not installed from git — it cannot auto-update");
        const fail = (m) => { res.writeHead(400, { "content-type": "text/plain; charset=utf-8" }); res.end(m); };
        const opt = { cwd: dir, timeout: 60000 };
        execFile("git", ["rev-parse", "--is-shallow-repository"], opt, (e0, sh) => {
          if (e0) return fail("git error: " + e0.message);
          // Full clone = a dev's own working repo → auto-update is disabled so a
          // fetch+reset can never throw away unpushed commits. (Hub installs are shallow.)
          if (String(sh).trim() !== "true") return fail("this plugin is a full clone you develop yourself — auto-update is off so your work is never lost");
          execFile("git", ["status", "--porcelain"], opt, (e1, so) => {
            if (e1) return fail("git error: " + e1.message);
            if (String(so).trim()) return fail("this plugin has uncommitted files — not overwriting them (so your work is never lost)");
            execFile("git", ["fetch", "--depth", "1", "origin", "HEAD"], opt, (e2) => {
              if (e2) return fail("fetch failed: " + e2.message);
              execFile("git", ["reset", "--hard", "FETCH_HEAD"], opt, (e3) => {
                if (e3) return fail("update failed: " + e3.message);
                plugins.load();
                broadcast({ type: "plugins.changed" }, false);
                let v = "?"; try { v = JSON.parse(fs.readFileSync(manFile, "utf8")).version || "?"; } catch {}
                res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
                res.end(JSON.stringify({ ok: true, version: v }));
              });
            });
          });
        });
      } catch (e) { res.writeHead(400, { "content-type": "text/plain; charset=utf-8" }); res.end(String(e.message)); }
    });

  } else if (req.url.startsWith("/plugin/") &&
      plugins.handleHttp(req, res, readBody, readBodyRaw)) {
    /* handled by a plugin */

  } else if (req.method === "POST" && req.url === "/registry/key/test") {
    // 🧪 verify a main key actually works (a tiny authenticated call).
    readBody(req, (body) => {
      try {
        const { name } = JSON.parse(body);
        const val = (reg.apiKeys || {})[name];
        if (!val) { res.writeHead(200, { "content-type": "application/json" });
          return res.end(JSON.stringify({ ok: false, msg: "no key set yet" })); }
        const done = (ok, msg) => { res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok, msg })); };
        const https = require("https");
        if (name === "OPENAI_API_KEY") {
          const rq = https.request({ method: "GET", host: "api.openai.com", path: "/v1/models",
            headers: { authorization: "Bearer " + val } }, (rs) => {
            rs.resume();
            done(rs.statusCode === 200, rs.statusCode === 200 ? "working ✓" : "key rejected (HTTP " + rs.statusCode + ")");
          });
          rq.setTimeout(12000, () => rq.destroy(new Error("timeout")));
          rq.on("error", (e) => done(false, e.message));
          rq.end();
        } else if (name === "GEMINI_API_KEY") {
          const rq = https.request({ method: "GET", host: "generativelanguage.googleapis.com",
            path: "/v1beta/models?key=" + val }, (rs) => {
            rs.resume();
            done(rs.statusCode === 200, rs.statusCode === 200 ? "working ✓" : "key rejected (HTTP " + rs.statusCode + ")");
          });
          rq.setTimeout(12000, () => rq.destroy(new Error("timeout")));
          rq.on("error", (e) => done(false, e.message));
          rq.end();
        } else done(true, "saved");
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "GET" && req.url === "/features") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(featuresMap()));

  } else if (req.method === "GET" && req.url === "/version") {
    // Local vs latest-released version (the VERSION file on main).
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ version: APP_VERSION, latest: latestVersion,
      updateAvailable: semverGt(latestVersion, APP_VERSION) }));

  } else if (req.method === "GET" && req.url === "/startup") {
    // Is the app set to launch with Windows? (HKCU Run key, same one the tray
    // checkbox writes — so tray, CLI and settings stay in sync.)
    isAutostart((on) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ on }));
    });

  } else if (req.method === "POST" && req.url === "/startup") {
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    readBody(req, (body) => {
      try {
        const on = !!JSON.parse(body || "{}").on;
        setAutostart(on, (ok) => {
          res.writeHead(ok ? 200 : 500, { "content-type": "application/json" });
          res.end(JSON.stringify({ on: ok ? on : null }));
        });
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "GET" && req.url === "/stats") {
    // 📊 dashboard: last 7 days of run stats + live system facts.
    const days = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
      days.push({ day: d, ...(stats[d] || { runs: 0, done: 0, failed: 0, cost: 0, agents: {} }) });
    }
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({
      days,
      uptimeSec: Math.floor(process.uptime()),
      clients: wsClients.size,
      pendingPerms: pendingPerms.size,
      jobs: jobs.filter((j) => !j.done && j.enabled !== false).length,
      notes: notes.length,
      events: calendar.occurrences(Date.now(), Date.now() + 30 * 86400000, { limit: 200 }).length,
      tasks: tasks.summary(),
      codex: codex.detect().installed,
      channels: channels.status(),
      features: featuresMap(),
      projects: projectStatus().map((p) => ({ name: p.name, ai: p.ai, open: p.open })),
      budget: budget.summary(),
    }));

  } else if (req.method === "GET" && req.url === "/channels/status") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(channels.status()));

  } else if (req.method === "POST" && req.url === "/channels/line/webhook") {
    // LINE Messaging API webhook — point your channel's webhook URL here
    // through a public HTTPS tunnel (e.g. cloudflared).
    readBodyRaw(req, (raw) => channels.lineWebhook(req, res, raw));

  } else if (req.method === "POST" && req.url.split("?")[0] === "/channels/slack/webhook") {
    // Slack Events API webhook (public HTTPS tunnel; same as LINE).
    readBodyRaw(req, (raw) => channels.slackWebhook(req, res, raw));

  } else if (req.url.split("?")[0] === "/channels/whatsapp/webhook") {
    // WhatsApp Cloud API webhook — GET verifies the URL, POST delivers messages.
    if (req.method === "GET") channels.whatsappWebhook(req, res, null);
    else readBodyRaw(req, (raw) => channels.whatsappWebhook(req, res, raw));

  } else if (req.url.split("?")[0] === "/channels/messenger/webhook") {
    // Messenger (Meta Graph) webhook — GET verifies, POST delivers.
    if (req.method === "GET") channels.messengerWebhook(req, res, null);
    else readBodyRaw(req, (raw) => channels.messengerWebhook(req, res, raw));

  } else if (req.method === "POST" && req.url.split("?")[0] === "/channels/feishu/webhook") {
    // Feishu / Lark event subscription (public HTTPS tunnel; same as LINE).
    readBodyRaw(req, (raw) => channels.feishuWebhook(req, res, raw));

  } else if (req.method === "POST" && req.url === "/registry/heartbeat") {
    // Director overview cadence: 0 = off, otherwise minutes between passes.
    readBody(req, (body) => {
      try {
        reg.heartbeatMin = Math.max(0, Number(JSON.parse(body).min) || 0);
        saveReg();
        pushRoster();
        res.writeHead(200); res.end("ok");
      } catch { res.writeHead(400); res.end("bad json"); }
    });

  } else if (req.method === "POST" && req.url === "/registry/eco") {
    // 🌱 Eco mode on/off — see ecoFloor(). CLI: `bagidea eco on|off`.
    readBody(req, (body) => {
      try {
        reg.ecoMode = !!JSON.parse(body).on;
        saveReg();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, eco: reg.ecoMode }));
      } catch { res.writeHead(400); res.end("bad json"); }
    });

  } else if (req.method === "POST" && req.url === "/registry/sound") {
    // World sound effects on/off (persisted + live ui.sound broadcast).
    readBody(req, (body) => {
      try {
        reg.sound = !!JSON.parse(body).enabled;
        saveReg();
        pushRoster();
        broadcast({ type: "ui.sound", on: reg.sound });
        res.writeHead(200);
        res.end("ok");
      } catch {
        res.writeHead(400);
        res.end("bad json");
      }
    });

  } else if (req.method === "POST" && req.url === "/registry/verify") {
    // 🔍 Verify delegated work before it reports to the CEO (opt-in, default off).
    readBody(req, (body) => {
      try {
        reg.verifyDelegated = !!JSON.parse(body).enabled;
        saveReg();
        pushRoster();
        res.writeHead(200);
        res.end("ok");
      } catch {
        res.writeHead(400);
        res.end("bad json");
      }
    });

  } else if (req.method === "POST" && req.url === "/registry/autopilot") {
    // 🤖 AUTO ("ทำต่อเอง"): agents decide for themselves and open their own next
    // turn instead of stopping to ask the owner (opt-in, default off).
    readBody(req, (body) => {
      try {
        const p = JSON.parse(body);
        reg.autoPilot = !!(p.enabled !== undefined ? p.enabled : p.on);
        if (!reg.autoPilot) autoRounds.clear();   // switching off ends every chain now
        saveReg();
        pushRoster();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ auto: reg.autoPilot, max: AUTOPILOT_MAX }));
      } catch {
        res.writeHead(400);
        res.end("bad json");
      }
    });

  } else if (req.method === "POST" && req.url === "/registry/autoapprove") {
    // 🔓 Auto-allow every tool prompt so unattended work never stalls (opt-in, default off).
    readBody(req, (body) => {
      try {
        reg.autoApprove = !!JSON.parse(body).enabled;
        saveReg();
        pushRoster();
        res.writeHead(200);
        res.end("ok");
      } catch {
        res.writeHead(400);
        res.end("bad json");
      }
    });

  } else if (req.method === "POST" && req.url === "/registry/skill/revert") {
    // Undo the last revision of a self-improved skill. Refinement is the office
    // rewriting its own instructions, so there has to be a way back that does
    // not involve the owner reconstructing what it used to say.
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    readBody(req, (body) => {
      try {
        const id = String(JSON.parse(body).id || "");
        const sk = reg.skills[id];
        if (!sk) throw new Error("no such skill");
        if (!sk.prev) throw new Error("this skill has no earlier version to go back to");
        const back = sk.prev;
        delete sk.prev;                    // one step, not a stack
        sk.content = back;
        sk.revs = Math.max(0, (sk.revs || 1) - 1);
        delete sk.refinedWhy;
        saveReg();
        pushRoster();
        if (retrievalOk) try { retrieval.reindexSkill(id, sk); retrieval.persist(); } catch {}
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, name: sk.name }));
      } catch (e) {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: String(e.message) }));
      }
    });

  } else if (req.method === "POST" && req.url === "/registry/semantic") {
    // Meaning-based recall. Owner-only, and it takes the endpoint rather than a
    // provider name on purpose: an embeddings API is the one shape every vendor
    // agrees on, and a local Ollama is a first-class answer here, not a fallback.
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    readBody(req, (body) => {
      try {
        const p = JSON.parse(body);
        const next = {
          enabled: !!p.enabled,
          baseUrl: String(p.baseUrl || "").trim().replace(/\/+$/, "").slice(0, 300),
          model: String(p.model || "").trim().slice(0, 120),
          keyName: String(p.keyName || "").trim().slice(0, 60),
        };
        if (next.enabled && (!next.baseUrl || !next.model))
          throw new Error("an embeddings endpoint and a model are both required");
        reg.semantic = next;
        saveReg();
        // Prove it works NOW, while the owner is looking at the form. An
        // endpoint that only fails later fails silently, and silent means the
        // office quietly goes back to word matching and nobody knows why.
        if (!semanticConfigure()) {
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          return res.end(JSON.stringify({ ok: true, ready: false, stats: semantic.stats() }));
        }
        semantic.embedQuery("ping").then((v) => {
          if (!v) {
            res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
            return res.end(JSON.stringify({ ok: true, ready: false, error: "the endpoint did not return an embedding — check the URL, the model name, and whether it is running" }));
          }
          semanticSync(500);
          pushRoster();
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, ready: true, dims: v.length, stats: semantic.stats() }));
        });
      } catch (e) {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: String(e.message) }));
      }
    });

  } else if (req.method === "POST" && req.url === "/registry/ghostworktrees") {
    // Isolate parallel ghosts in their own git worktrees. Owner-only and
    // off by default: it changes where a ghost's edits end up.
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    readBody(req, (body) => {
      try {
        reg.ghostWorktrees = !!JSON.parse(body).enabled;
        saveReg();
        pushRoster();
        res.writeHead(200);
        res.end("ok");
      } catch {
        res.writeHead(400);
        res.end("bad json");
      }
    });

  } else if (req.method === "POST" && req.url === "/registry/devmode") {
    // 🛠 Dev Mode: show detailed panels, scroll bars, verbose logging for debugging.
    // Owner-only, opt-in, default off.
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    readBody(req, (body) => {
      try {
        reg.devMode = !!JSON.parse(body).enabled;
        saveReg();
        pushRoster();
        res.writeHead(200);
        res.end("ok");
      } catch {
        res.writeHead(400);
        res.end("bad json");
      }
    });

  } else if (req.method === "POST" && req.url === "/registry/autoskills") {
    readBody(req, (body) => {
      try {
        reg.autoSkills = !!JSON.parse(body).enabled;
        saveReg();
        pushRoster();
        res.writeHead(200);
        res.end("ok");
      } catch {
        res.writeHead(400);
        res.end("bad json");
      }
    });

  } else if (req.method === "POST" && req.url === "/registry/role") {
    readBody(req, (body) => {
      try {
        const { name, remove } = JSON.parse(body);
        const n = String(name || "").trim().slice(0, 40);
        if (!n) throw new Error("no name");
        if (remove) reg.roles = reg.roles.filter((r) => r !== n);
        else if (!reg.roles.includes(n)) reg.roles.push(n);
        saveReg();
        pushRoster();
        res.writeHead(200);
        res.end("ok");
      } catch (e) {
        res.writeHead(400);
        res.end(String(e.message));
      }
    });

  } else if (req.method === "GET" && (req.url === "/copilot/settings" || req.url.startsWith("/copilot/settings?"))) {
    // 🧠 Shino copilot brain (daemon/copilot.js): what the owner picked ({ provider, model },
    // "" = follow the Director), the effective brain, the Director, and the providers a
    // picker can offer — claude · local (● running + served models, fallback.js's probe) ·
    // cloud / custom that hold a credential. Read-only; never carries a key.
    shinoCopilot.settings().then((out) => {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify(out));
    }).catch((e) => { try { res.writeHead(500); res.end(String((e && e.message) || e)); } catch {} });

  } else if (req.method === "POST" && req.url === "/copilot/settings") {
    // Owner-only: picks the copilot brain — and a model id that can end up on a
    // `claude --model` command line — so it is validated like the fallback brain.
    // provider "" / "director" = follow the Director. Every open picker hears copilot.settings.
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    readBody(req, (body) => {
      let out, code = 200;
      try {
        const b = JSON.parse(body || "{}") || {};
        out = { ok: true, effective: shinoCopilot.setBrain(b.provider, b.model) };
      } catch (e) { code = 400; out = { ok: false, error: { code: "INVALID", message: String((e && e.message) || e) } }; }
      res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(out));
    });

  } else if (req.method === "POST" && req.url === "/assist/prompt") {
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only — copilot jobs are the owner's"); }
    // ✨ Persona copilot: the owner types a one-line brief ("UI designer who
    // sweats microcopy") and the Director drafts the whole persona — AND picks the
    // skills + tools that fit the role from what's available. One-shot through the Shino
    // copilot on the brain the owner picked (reg.copilot; "" = the Director's own).
    // → the persona fields + brain; failure → 502 { ok:false, error:{ code, message }, brain }.
    readBody(req, async (body) => {
      const send = (code, o) => { try { res.writeHead(code, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(o)); } catch {} };
      let b;
      try { b = JSON.parse(body || "{}") || {}; } catch { return send(400, { ok: false, error: { code: "INVALID", message: "bad json" } }); }
      try {
        const { name = "Agent", role = "Specialist", brief = "" } = b;
        const skillMenu = Object.entries(reg.skills || {})
          .map(([id, s]) => `  ${id}: ${String((s && (s.description || s.name)) || id).replace(/\s+/g, " ").slice(0, 200)}`).join("\n");
        const toolMenu = Object.entries(BUILTIN_TOOLS_EN)
          .map(([id, d]) => `  ${id}: ${d}`).join("\n");
        const skillIds = Object.keys(reg.skills || {});
        const toolIds = Object.keys(BUILTIN_TOOLS);
        const r = await shinoCopilot.run({ job: "persona", json: true, maxTokens: 4096, timeoutMs: 180000, localTimeoutMs: 300000,
          track: { title: "✨ copilot · persona — " + String(name).replace(/\s+/g, " ").slice(0, 40) },
          prompt:
          `Design a complete persona for an AI agent in a software office, and ` +
          `pick the skills + tools that fit its job.\n` +
          `Agent name: ${name}\nJob title: ${role}\nOwner's brief: ${brief}\n\n` +
          `Available SKILLS (pick by id, only ones that truly fit the role):\n${skillMenu}\n\n` +
          `Available TOOLS (pick by exact name, only what the job needs — fewer is better; ` +
          `a manager/coordinator needs very few, a builder needs more):\n${toolMenu}\n\n` +
          `Output STRICT JSON only (no markdown fences):\n` +
          `{"prompt":"core mission & identity, second person, 3-6 sentences",` +
          `"expertise":"bullet-ish lines: concrete skills, tools, domains they own",` +
          `"personality":"tone of voice, character quirks, how they talk",` +
          `"language":"primary reply language, e.g. English / Thai / match the user",` +
          `"rules":"3-6 imperative work rules (do/don't), one per line",` +
          `"skills":["skill-id", ...],` +
          `"tools":["ToolName", ...]}\n` +
          `Every field must genuinely reflect the brief. skills/tools MUST be chosen ` +
          `ONLY from the lists above (exact ids/names). Match the brief's language ` +
          `(Thai brief → Thai text fields; skill ids and tool names stay verbatim).` });
        const out = r.ok && r.json && !Array.isArray(r.json) ? { ...r.json } : null;
        if (!out) {
          const error = r.error || { code: "BAD_JSON", message: r.brain.label + " did not reply with readable persona JSON" };
          return send(502, { ok: false, error, brain: r.brain, ...(r.text ? { text: String(r.text).slice(0, 4000) } : {}) });
        }
        // Text fields go straight into the editor's text boxes: a list becomes lines.
        for (const k of ["prompt", "expertise", "personality", "language", "rules"]) {
          const v = out[k];
          if (Array.isArray(v)) out[k] = v.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("\n");
          else if (v != null && typeof v !== "string") out[k] = typeof v === "object" ? JSON.stringify(v) : String(v);
        }
        // Keep only ids/names that actually exist — never invent capabilities.
        if (Array.isArray(out.skills)) out.skills = out.skills.filter((s) => skillIds.includes(s));
        if (Array.isArray(out.tools)) out.tools = out.tools.filter((t) => toolIds.includes(t));
        send(200, { ...out, ok: true, brain: r.brain });
      } catch (e) {
        send(500, { ok: false, error: { code: "UPSTREAM", message: String((e && e.message) || e) }, brain: null });
      }
    });

  } else if (req.method === "POST" && req.url === "/ui/daylight") {
    // Manual atmosphere override for the world ("auto" follows the clock).
    // Persisted in the registry + carried on roster.sync, so the choice
    // survives renderer restarts/reconnects (journal replay alone is bounded by
    // REPLAY_COUNT and silently scrolls the pick out on a busy office).
    readBody(req, (body) => {
      try {
        const { hour = "auto" } = JSON.parse(body || "{}");
        reg.daylight = hour;
        saveReg();
        broadcast({ type: "ui.daylight", hour }, false);
        res.writeHead(200);
        res.end("ok");
      } catch {
        res.writeHead(400);
        res.end("bad json");
      }
    });

  } else if (req.method === "POST" && req.url === "/ui/monitor") {
    // Which monitor the wallpaper runs on (multi-monitor). The shell reads
    // daemon/monitor.txt at attach time (0 = primary). Changing it auto-restarts
    // the office so it re-attaches to the chosen screen — no manual `bagidea
    // restart`. `noRestart:true` just records the choice (used by tests).
    readBody(req, (body) => {
      try {
        const p = JSON.parse(body || "{}");
        const idx = Math.max(0, parseInt(p.index, 10) || 0);
        reg.monitor = idx;
        saveReg();
        fs.writeFileSync(path.join(STATE_DIR, "monitor.txt"), String(idx));
        broadcast({ type: "ui.monitor", index: idx }, false);
        res.writeHead(200); res.end("ok");
        // Give the response a beat to flush, then relaunch the stack.
        if (!p.noRestart) setTimeout(triggerRestart, 350);
      } catch { res.writeHead(400); res.end("bad json"); }
    });

  } else if (req.method === "POST" && req.url === "/ui/restart") {
    // Manual "restart the office" (tray menu / overlay). Detached relaunch.
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    res.writeHead(200); res.end("ok");
    setTimeout(triggerRestart, 350);

  } else if (req.method === "POST" && req.url === "/ui/monitors") {
    // The shell reports the REAL monitor count it detected at attach. Persist it
    // (monitors.txt) + broadcast so the picker shows the right number, live.
    readBody(req, (body) => {
      try {
        const n = Math.max(1, parseInt(JSON.parse(body || "{}").count, 10) || 1);
        fs.writeFileSync(path.join(STATE_DIR, "monitors.txt"), String(n));
        broadcast({ type: "ui.monitors", count: n }, false);
        res.writeHead(200); res.end("ok");
      } catch { res.writeHead(400); res.end("bad json"); }
    });

  } else if (req.method === "GET" && req.url === "/workflows") {
    // Bundled read-only examples (daemon/workflow-examples) + the user's own
    // workflows (workspace/workflows). Examples can't be edited/deleted.
    const out = [];
    const scan = (base, example) => {
      try {
        for (const f of fs.readdirSync(base)) {
          if (!f.endsWith(".json")) continue;
          try { const w = JSON.parse(fs.readFileSync(path.join(base, f), "utf8"));
            out.push({ id: w.id || f.replace(/\.json$/, ""), name: w.name || f,
              nodes: (w.nodes || []).length, example }); } catch {}
        }
      } catch {}
    };
    scan(path.join(__dirname, "workflow-examples"), true);
    scan(path.join(WORKSPACE, "workflows"), false);
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(out));

  } else if (req.method === "GET" && req.url.startsWith("/workflows/get")) {
    const id = (new URL(req.url, "http://x").searchParams.get("id") || "").replace(/[^\w-]/g, "");
    if (id.startsWith("example-")) {
      try {
        const ex = path.join(__dirname, "workflow-examples");
        for (const f of fs.readdirSync(ex)) {
          if (!f.endsWith(".json")) continue;
          const raw = fs.readFileSync(path.join(ex, f), "utf8");
          try { if (JSON.parse(raw).id === id) { res.writeHead(200, { "content-type": "application/json" }); return res.end(raw); } } catch {}
        }
      } catch {}
      res.writeHead(404); return res.end("{}");
    }
    try { res.writeHead(200, { "content-type": "application/json" });
      res.end(fs.readFileSync(path.join(WORKSPACE, "workflows", id + ".json"))); }
    catch { res.writeHead(404); res.end("{}"); }

  } else if (req.method === "POST" && req.url === "/workflows/save") {
    readBody(req, (body) => { try {
      const w = JSON.parse(body || "{}");
      let id = String(w.id || "").replace(/[^\w-]/g, "");
      // Never overwrite a read-only example — saving one forks a new user copy.
      if (!id || id.startsWith("example-")) id = "wf_" + Date.now();
      const dir = path.join(WORKSPACE, "workflows"); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, id + ".json"),
        JSON.stringify({ id, name: w.name || "Workflow", nodes: w.nodes || [], edges: w.edges || [] }, null, 2));
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ id }));
    } catch (e) { res.writeHead(400); res.end(String(e.message)); } });

  } else if (req.method === "POST" && req.url === "/workflows/delete") {
    readBody(req, (body) => { try {
      const id = String(JSON.parse(body || "{}").id || "").replace(/[^\w-]/g, "");
      if (id && !id.startsWith("example-")) fs.unlinkSync(path.join(WORKSPACE, "workflows", id + ".json"));
    } catch {} res.writeHead(200); res.end("ok"); });

  } else if (req.method === "POST" && req.url === "/workflows/analyze") {
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only — copilot jobs are the owner's"); }
    // The Director reads the human-language workflow and returns a plan (which
    // skills/tools/agents/permissions it needs). P1: plan only, never auto-runs.
    // One-shot Shino copilot call (no longer a queued Director turn) with the office
    // context in the prompt, so the plan names REAL agents, skills and tools.
    // → { ok, analysis, brain }; failure → 502 { ok:false, error, brain, analysis:<Thai reason> }.
    readBody(req, async (body) => {
      const send = (code, o) => { try { res.writeHead(code, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(o)); } catch {} };
      let w, prompt;
      try {
        w = JSON.parse(body || "{}");
        if (!w || typeof w !== "object" || Array.isArray(w)) throw new Error("bad workflow");
        prompt = WORKFLOW_ANALYZE_PROMPT + "\n" +
          "When you name an agent / skill / tool, use ONLY the real ids from the OFFICE CONTEXT below — if nothing fits yet, propose a new one (name + what it does)\n\n" +
          shinoCopilot.officeContext(reg, { tools: Object.keys(BUILTIN_TOOLS) }) + "\n\n" + workflowToText(w);
      } catch (e) { res.writeHead(400); return res.end(String(e.message)); }
      try {
        const r = await shinoCopilot.run({ job: "workflow-analyze", prompt, maxTokens: 4096, timeoutMs: 240000, localTimeoutMs: 360000,
          track: { title: "🔍 copilot · analyze workflow — " + String(w.name || "").replace(/\s+/g, " ").slice(0, 40) } });
        if (r.ok && r.text) return send(200, { ok: true, analysis: r.text, brain: r.brain });
        const error = r.error || { code: "EMPTY", message: "analysis failed" };
        send(502, { ok: false, analysis: "Analysis failed — " + error.message, error, brain: r.brain });
      } catch (e) {
        send(500, { ok: false, analysis: "Analysis failed — try again", error: { code: "UPSTREAM", message: String((e && e.message) || e) }, brain: null });
      }
    });

  } else if (req.method === "POST" && req.url === "/workflows/draft") {
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only — copilot jobs are the owner's"); }
    // 🪄 Director drafts a workflow from a plain-language goal → returns Builder nodes
    // the owner can edit. (Approach C — the reverse of analyze.) One-shot Shino copilot
    // call on the owner's copilot brain — no longer a queued Director turn.
    // → { ok, workflow, brain }; failure → 502 { ok:false, workflow:null, error, brain }.
    readBody(req, async (body) => {
      const send = (code, o) => { try { res.writeHead(code, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(o)); } catch {} };
      let goal;
      try { goal = String((JSON.parse(body || "{}") || {}).goal || "").slice(0, 800); }
      catch (e) { res.writeHead(400); return res.end(String(e.message)); }
      if (!goal.trim()) { res.writeHead(400); return res.end('{"ok":false}'); }
      try {
        const r = await shinoCopilot.run({ job: "workflow-draft", json: true, maxTokens: 4096, timeoutMs: 150000, localTimeoutMs: 300000,
          track: { title: "🪄 copilot · draft workflow — " + goal.replace(/\s+/g, " ").slice(0, 40) },
          prompt:
          `Draft a workflow for this goal:\n"""${goal}"""\n\n` +
          `Reply with ONLY a JSON object, no prose: ` +
          `{"name":"<short title>","steps":["<step 1>","<step 2>", ...]}. ` +
          `3–8 short imperative steps in order, in the language of the goal.` });
        let wf = null;
        const j = r.ok ? r.json : null;
        const steps = Array.isArray(j) ? j : j && Array.isArray(j.steps) ? j.steps : [];
        const clean = steps.map((x) => (typeof x === "string" ? x
          : x && typeof x === "object" ? String(x.text || x.step || x.title || x.name || x.action || "") : String(x == null ? "" : x)))
          .filter((x) => x.trim());
        if (clean.length) wf = buildWorkflowFromSteps((j && !Array.isArray(j) && j.name) || goal.slice(0, 40), clean);
        // Fallback: treat non-empty reply lines as steps so we never come back empty.
        if (!wf && r.text && (r.ok || (r.error && r.error.code === "BAD_JSON"))) {
          const lines = String(r.text).split("\n").map((l) => l.replace(/^\s*(?:\d+[.)]|[-*•])\s*/, "").trim())
            .filter((l) => l && !/^[\s[\]{}",:`]*$/.test(l));
          if (lines.length) wf = buildWorkflowFromSteps(goal.slice(0, 40), lines.slice(0, 8));
        }
        if (wf) return send(200, { ok: true, workflow: wf, brain: r.brain });
        send(502, { ok: false, workflow: null, error: r.error || { code: "EMPTY", message: "draft failed" }, brain: r.brain });
      } catch (e) {
        send(500, { ok: false, workflow: null, error: { code: "UPSTREAM", message: String((e && e.message) || e) }, brain: null });
      }
    });

  } else if (req.method === "POST" && req.url === "/workflows/run") {
    // Run it NOW through the engine: each node executes on its own, in parallel
    // where the edges allow, with a persisted record. Returns at once with the
    // run; progress arrives as workflow.node / workflow.run events and in
    // GET /workflows/run?id=. `legacy:true` keeps the pre-1.3 behaviour (the
    // whole drawing handed to the Director as one order).
    readBody(req, (body) => { try {
      const w = JSON.parse(body || "{}");
      if (w.legacy) return runWorkflowViaDirector(w, res);
      const wf = w.nodes ? { id: w.id || "", name: w.name || "Workflow", nodes: w.nodes, edges: w.edges || [] } : workflows.load(w.id);
      if (!wf) { res.writeHead(404); return res.end("unknown workflow"); }
      const run = workflows.start(wf, { trigger: { source: "manual", data: w.data || {} }, by: req.headers["x-bagidea-ui"] ? "owner" : "api" });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, run: workflows.getRun(run.id), result: "started" }));
    } catch (e) { res.writeHead(400); res.end(String(e.message)); } });

  } else if (req.method === "GET" && req.url.startsWith("/workflows/runs")) {
    const q = new URL(req.url, "http://x").searchParams;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(workflows.runs({ workflowId: q.get("id") || "", limit: q.get("limit") })));

  } else if (req.method === "GET" && req.url.startsWith("/workflows/run?")) {
    const id = new URL(req.url, "http://x").searchParams.get("id") || "";
    const run = workflows.getRunFull(id);
    res.writeHead(run ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(run || {}));

  } else if (req.method === "POST" && req.url === "/workflows/cancel") {
    readBody(req, (body) => {
      try {
        if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
        const ok = workflows.cancel(String(JSON.parse(body || "{}").id || ""));
        res.writeHead(ok ? 200 : 404, { "content-type": "application/json" }); res.end(JSON.stringify({ ok }));
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "GET" && req.url === "/triggers") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ triggers: triggers.list(), kinds: triggers.kinds() }));

  } else if (req.method === "POST" && req.url === "/triggers") {
    readBody(req, (body) => {
      try {
        if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
        const p = JSON.parse(body || "{}");
        const t = p.id ? triggers.update(String(p.id), p) : triggers.add(p);
        if (!t) { res.writeHead(404); return res.end("unknown trigger"); }
        res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(t));
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url === "/triggers/delete") {
    readBody(req, (body) => {
      try {
        if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
        const ok = triggers.remove(String(JSON.parse(body || "{}").id || ""));
        res.writeHead(ok ? 200 : 404, { "content-type": "application/json" }); res.end(JSON.stringify({ ok }));
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url === "/triggers/fire") {
    // Test a trigger by hand, with an optional payload.
    readBody(req, (body) => {
      try {
        if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
        const p = JSON.parse(body || "{}");
        const run = triggers.fire(String(p.id || ""), { event: "manual", data: p.data || {} }, "owner");
        res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, run: workflows.getRun(run.id) }));
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url.startsWith("/hook/")) {
    // An inbound webhook. No UI header — the whole point is that something out
    // there calls it. The token in the URL selects the trigger; an optional
    // secret verifies the body's HMAC. The daemon listens on 127.0.0.1 only, so
    // this reaches the internet through a tunnel (cloudflared / ngrok) you run.
    readBodyRaw(req, (raw) => {
      const token = req.url.slice(6).split("?")[0].replace(/[^\w-]/g, "");
      const r = triggers.webhook(token, req.headers, raw);
      res.writeHead(r.status, { "content-type": "application/json" });
      res.end(JSON.stringify(r.run ? { ok: true, run: r.run } : { ok: false, error: r.error }));
    });

  } else if (req.method === "POST" && req.url === "/workflows/skill") {
    // Compile the workflow into a reusable SKILL — then it can be assigned to an
    // agent (Settings → agent → tick the skill) and triggered on demand.
    readBody(req, (body) => { try {
      const w = JSON.parse(body || "{}");
      const nm = String(w.name || "Workflow").slice(0, 50);
      const id = ("wf-" + slugId(nm)).slice(0, 50);
      reg.skills[id] = {
        name: ("🔀 " + nm).slice(0, 60),
        description: ("Run the saved workflow: " + nm).slice(0, 200),
        content: ("When asked to run \"" + nm + "\", follow this workflow exactly:\n\n" +
          workflowToText(w) +
          "\nDo the steps in order. For a node with several OUTGOING arrows, REALLY run " +
          "the branches in parallel by ending the reply with one `SUB: <branch task>` line " +
          "per branch (they become real ghost clones) — don't just describe splitting. At " +
          "a node with several incoming arrows, wait for all branches then continue from " +
          "their merged results. Report the final result clearly.").slice(0, 4000),
      };
      saveReg();
      try { if (retrievalOk) { retrieval.reindexSkill(id, reg.skills[id]); retrieval.persist(); } } catch {}
      pushRoster();
      broadcast({ type: "skill.created", agent: "", skill: reg.skills[id].name });
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ id, name: reg.skills[id].name }));
    } catch (e) { res.writeHead(400); res.end(String(e.message)); } });

  } else if (req.method === "POST" && req.url === "/event") {
    readBody(req, (body) => {
      try {
        const evt = JSON.parse(body);
        // Hook events from the host Claude Code session arrive as "claude" —
        // that IS the Director: map them onto main (no ghost duplicate).
        if (evt.agent === "claude") evt.agent = "main";
        // Transient UI state (visibility, monitor count) must never replay.
        broadcast(evt, !["ui.visibility", "ui.monitors", "ui.monitor"].includes(evt.type));
        res.writeHead(200);
        res.end("ok");
      } catch {
        res.writeHead(400);
        res.end("bad json");
      }
    });

  } else if (req.method === "GET" && req.url.split("?")[0] === "/approvals") {
    const q = req.url.split("?")[1] || "";
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ items: approvals.list({ pending: /pending=1/.test(q) }), pending: approvals.pendingCount() }));

  } else if (req.method === "POST" && req.url === "/approvals") {
    // Ask the owner something — plugins and scripts. Resolves when they answer.
    readBody(req, (body) => {
      try {
        const p = JSON.parse(body || "{}");
        if (!p.title) throw new Error("no title");
        const { id, item } = approvals.ask({ kind: "plugin", ...p, id: undefined });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id, item }));
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url === "/approvals/respond") {
    readBody(req, (body) => {
      try {
        if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
        const { id, decision, note } = JSON.parse(body || "{}");
        approvals.respond(String(id), String(decision), { by: "ui", note }).then((ok) => {
          res.writeHead(ok ? 200 : 404, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok }));
        });
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "GET" && req.url.split("?")[0] === "/notify") {
    const q = new URLSearchParams(req.url.split("?")[1] || "");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ items: notify.list({ unread: q.get("unread") === "1", limit: q.get("limit") }),
      unread: notify.unreadCount(), rules: notify.rules(), quiet: notify.quiet() }));

  } else if (req.method === "POST" && req.url === "/notify/read") {
    readBody(req, (body) => {
      let ids = "all"; try { ids = JSON.parse(body || "{}").ids || "all"; } catch {}
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ unread: notify.markRead(ids) }));
    });

  } else if (req.method === "POST" && req.url === "/notify/rules") {
    readBody(req, (body) => {
      try {
        if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
        notify.setRules(JSON.parse(body || "{}"));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ rules: notify.rules(), quiet: notify.quiet() }));
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url === "/notify/presence") {
    // The overlay pings while the owner is at the keyboard; silence means away.
    readBody(req, () => { notify.presence(true); res.writeHead(200); res.end("ok"); });

  } else if (req.method === "POST" && req.url === "/notify/send") {
    // Plugins, scripts and `bagidea notify` — routed by the rules like anything else.
    readBody(req, (body) => {
      try {
        const p = JSON.parse(body || "{}");
        if (!p.title) throw new Error("no title");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(notify.send(p)));
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "GET" && req.url === "/budget") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(budget.summary()));

  } else if (req.method === "POST" && req.url === "/budget") {
    // Caps are the owner's to set — human UI only, like every other switch that
    // changes what the office may do.
    readBody(req, (body) => {
      try {
        if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
        budget.setCaps(JSON.parse(body || "{}"));
        broadcast({ type: "budget.changed", caps: budget.caps() }, false);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(budget.summary()));
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url === "/budget/digest") {
    // Send the digest now (the ⚙ test button and `bagidea budget digest`).
    readBody(req, () => {
      const text = budget.sendDigest(Date.now(), { pending: approvals.pendingCount() });
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ text }));
    });

  } else if (req.method === "GET" && req.url === "/inbox") {
    // One call for the CLI and the phone: what waits, and what's unread.
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ pending: approvals.list({ pending: true }), unread: notify.unreadCount(),
      recent: notify.list({ limit: 20 }) }));

  } else if (req.method === "POST" && req.url === "/perm/request") {
    // PreToolUse hook long-polls here; we answer when the user decides.
    readBody(req, (body) => {
      let p;
      try { p = JSON.parse(body); } catch { res.writeHead(400); return res.end(); }
      let { id, agent = "claude", task = "", tool = "?", input = "" } = p;
      if (agent === "claude") agent = "main";  // host session = the Director
      // Tools the owner GRANTED in the agent's registry profile never ask —
      // that's what granting means. "Allow ตลอดไป" rules ride along too.
      const base = String(agent).split("#")[0];
      const granted = [
        ...(((reg.agents[base] || {}).tools) || []),
        ...(((reg.autoAllow || {})[base]) || []),
      ];
      const isGranted = granted.includes(tool) ||
        // MCP grants are stored as "mcp:<server>"; hook tool names arrive
        // as "mcp__<server>__<tool>".
        granted.some((g) => g.startsWith("mcp:") &&
          String(tool).startsWith("mcp__" + g.slice(4) + "__"));
      if (isGranted) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ decision: "allow" }));
        broadcast({ type: "perm.approved", agent, task, tool, perm: id, via: "rule" });
        return;
      }
      // Unattended mode (opt-in, reg.autoApprove): the owner can't come click Allow
      // — e.g. they queued work and stepped out — so every prompt is auto-approved
      // instead of stalling 50s then denying. Still broadcast (via:"auto") so the
      // feed/board shows exactly what was allowed. Off by default; owner toggles it.
      if (reg.autoApprove) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ decision: "allow" }));
        broadcast({ type: "perm.approved", agent, task, tool, perm: id, via: "auto" });
        return;
      }
      broadcast({ type: "perm.requested", agent, task, tool, perm: id, input });
      const timer = setTimeout(() => {
        // No human around — deny safely and let the agent re-plan.
        finishPerm(id, "deny", "timeout");
      }, 50000);
      pendingPerms.set(id, { res, timer, agent, task, tool });
      approvals.ask({ kind: "tool-permission", ref: id, agent,
        title: `${(reg.agents[String(agent).split("#")[0]] || {}).name || agent} wants to use ${tool}`,
        detail: String(input || "").slice(0, 1500), expiresMs: 50000, meta: { task } });
    });

  } else if (req.method === "POST" && req.url === "/project/trust") {
    // Issue #39 — the owner's answer to "this project ships its own hooks".
    // Approval is bound to the exact fingerprint, so editing settings.json or the
    // script it calls asks again instead of riding the old yes.
    readBody(req, (body) => {
      try {
        const { id, decision } = JSON.parse(body);
        const ok = resolveTrust(String(id), decision === "allow");
        res.writeHead(ok ? 200 : 404, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok }));
      } catch { res.writeHead(400); res.end(); }
    });

  } else if (req.method === "GET" && req.url === "/project/trust") {
    // Pending cards, so a reopened overlay (or the CLI) can show what's waiting.
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify([...pendingTrust.values()].map((r) => ({
      trust: r.id, dir: r.dir, project: r.project, changed: r.changed,
      hooks: r.hooks, scripts: r.scripts.map((s) => ({ rel: s.rel, outside: s.outside })),
    }))));

  } else if (req.method === "POST" && req.url === "/perm/respond") {
    readBody(req, (body) => {
      try {
        const { id, decision, always } = JSON.parse(body);
        // "Allow ตลอดไป": remember the grant — broker auto-approves future
        // requests AND the tool joins the agent's allowlist for new runs.
        if (always && decision === "allow") {
          const pend = pendingPerms.get(id);
          if (pend) {
            const base = String(pend.agent).split("#")[0];
            reg.autoAllow = reg.autoAllow || {};
            reg.autoAllow[base] = [...new Set([...(reg.autoAllow[base] || []), pend.tool])];
            const a = reg.agents[base];
            if (a && Array.isArray(a.tools) && !a.tools.includes(pend.tool))
              a.tools.push(pend.tool);
            saveReg();
            pushRoster();
          }
        }
        const ok = finishPerm(id, decision === "allow" ? "allow" : "deny", "user");
        res.writeHead(ok ? 200 : 404);
        res.end(ok ? "ok" : "unknown id");
      } catch {
        res.writeHead(400);
        res.end("bad json");
      }
    });

  } else if (req.method === "POST" && req.url === "/gen/image") {
    // 🖼 system tool: prompt → PNG path (+ /uploads url for chat rendering).
    readBody(req, (body) => {
      try {
        const { prompt } = JSON.parse(body);
        if (!prompt) throw new Error("no prompt");
        genImage(prompt).then((out) => {
          broadcast({ type: "image.generated", url: out.url }, false);
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(out));
        }).catch((e) => {
          res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
          res.end(String(e.message));
        });
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url === "/gen/image/edit") {
    // 🖼 system tool: an existing picture + an instruction → a NEW picture.
    // The original is never written to; an edit that destroys its own input is
    // not an edit anyone can iterate with.
    readBody(req, (body) => {
      try {
        const { file, url, prompt } = JSON.parse(body);
        if (!prompt) throw new Error("no instruction");
        const src = file || (url && url.startsWith("/uploads/")
          ? path.join(WORKSPACE, "uploads", path.basename(url)) : null);
        if (!src) throw new Error("no source image");
        media.edit(src, prompt, mediaCtx()).then((out) => {
          broadcast({ type: "image.generated", url: out.url }, false);
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(out));
        }).catch((e) => {
          res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
          res.end(String(e.message));
        });
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url === "/gen/video") {
    // 🎬 Start a video. This one BILLS, and by a lot more than a picture, so it
    // is owner-only from the UI header — an agent cannot decide on its own to
    // spend a couple of dollars on a clip.
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("video is owner-started only"); }
    readBody(req, (body) => {
      try {
        const p = JSON.parse(body);
        if (!p.prompt) throw new Error("no prompt");
        const image = p.url && String(p.url).startsWith("/uploads/")
          ? path.join(WORKSPACE, "uploads", path.basename(p.url)) : undefined;
        media.videoStart(p.prompt, mediaCtx(), { image, aspectRatio: p.aspectRatio })
          .then((st) => {
            res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify(st));
          })
          .catch((e) => {
            res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
            res.end(String(e.message));
          });
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "GET" && req.url.split("?")[0] === "/gen/video") {
    // 🎬 Poll. Minutes, not seconds — so the caller holds the operation name
    // and asks, rather than the office holding a request open that long.
    const op = new URL(req.url, "http://x").searchParams.get("op") || "";
    media.videoPoll(op, mediaCtx()).then((st) => {
      if (st.done) broadcast({ type: "video.generated", url: st.url }, false);
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(st));
    }).catch((e) => {
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      res.end(String(e.message));
    });

  } else if (req.method === "GET" && req.url.split("?")[0] === "/studio") {
    // 🎨 Media Studio — make, edit and animate, in one window.
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    try { res.end(fs.readFileSync(path.join(__dirname, "studio.html"))); }
    catch { res.end("<p>studio unavailable</p>"); }

  } else if (req.method === "GET" && req.url === "/studio/list") {
    // Everything the office has made, newest first — the Studio's gallery.
    try {
      const dir = path.join(WORKSPACE, "uploads");
      const out = fs.readdirSync(dir)
        .filter((f) => /^gen_.*\.(png|mp4)$/i.test(f))
        .map((f) => ({ url: "/uploads/" + f, mtime: fs.statSync(path.join(dir, f)).mtimeMs,
          kind: /\.mp4$/i.test(f) ? "video" : "image" }))
        .sort((a, b) => b.mtime - a.mtime).slice(0, 60);
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ items: out }));
    } catch {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end('{"items":[]}');
    }

  } else if (req.method === "GET" && req.url === "/proposals") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ proposals: proposals.slice(-30).reverse() }));

  } else if (req.method === "POST" && req.url === "/proposals/dismiss") {
    // 🧹 Quietly clear pending proposals off the owner's plate — bulk or all.
    // Unlike "reject", this sends NO message to the team and makes no noise in
    // the feed; it just marks them dismissed so they drop out of the list.
    readBody(req, (body) => {
      try {
        if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
        const p = JSON.parse(body || "{}");
        const ids = p.all ? null : new Set(p.ids || []);
        let n = 0;
        for (const pr of proposals) {
          if (pr.status !== "pending") continue;
          if (ids && !ids.has(pr.id)) continue;
          pr.status = "dismissed"; n++;
        }
        if (n) saveProposals();
        broadcast({ type: "proposals.dismissed", count: n }, false);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, dismissed: n }));
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url === "/proposals/respond") {
    // CEO verdict on a team pitch: approve → a real project is born in the
    // playground and the Director staffs it; reject/hold are remembered.
    readBody(req, (body) => {
      try {
        if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
        const { id, decision, message } = JSON.parse(body);
        const p = proposals.find((x) => x.id === id);
        if (!p) { res.writeHead(404); return res.end("unknown proposal"); }
        decideProposal(p, decision, message);
        res.writeHead(200); res.end("ok");
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "GET" && req.url.split("?")[0] === "/i18n/all") {
    // The whole cached map for a language (seed + anything translated since).
    // The overlay pulls this once on load so tr() knows every seeded string up
    // front — no first-switch Thai flash, and strings in NO_I18N subtrees (the
    // now-strip chrome) can be translated inline too.
    const L = String((req.url.split("?")[1] || "").replace(/^lang=/, "")).toLowerCase();
    let map = {};
    if (L && L !== "th" && /^[a-z]{2}$/.test(L)) {
      try { map = JSON.parse(fs.readFileSync(path.join(STATE_DIR, "i18n", L + ".json"), "utf8")); } catch {}
    }
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ map }));

  } else if (req.method === "POST" && req.url === "/i18n") {
    // 🌐 auto-translate UI strings to any language via Gemini, cached to
    // disk (daemon/i18n/<lang>.json) so it's instant + shared next time.
    // The overlay sends the Thai strings it finds on screen; we return the
    // full map for those, translating only the ones not yet cached.
    readBody(req, (body) => {
      try {
        const { lang, strings } = JSON.parse(body);
        const L = String(lang || "").toLowerCase();
        if (!L || L === "th" || !Array.isArray(strings)) { res.writeHead(400); return res.end("bad"); }
        const dir = path.join(STATE_DIR, "i18n");
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, L + ".json");
        let cache = {};
        try { cache = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
        const want = [...new Set(strings.map((s) => String(s)).filter((s) => s && s.length <= 400))];
        const missing = want.filter((s) => !(s in cache));
        const reply = () => {
          const out = {};
          for (const s of want) if (cache[s] !== undefined) out[s] = cache[s];
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ map: out }));
        };
        // Reply with whatever's cached RIGHT NOW — never make the overlay wait
        // on a slow Gemini call for a handful of uncached strings. That used to
        // block the WHOLE batch, so switching language flashed Thai for seconds
        // even when ~everything was already seeded. The misses translate in the
        // background (cached to disk); the overlay's ~1.5s janitor sweep re-asks
        // and picks them up the moment they're ready.
        reply();
        const gm = (reg.apiKeys || {}).GEMINI_API_KEY;
        if (!missing.length || !gm) return;
        const langName = { en: "English", zh: "Simplified Chinese", ja: "Japanese",
          ko: "Korean", es: "Spanish", fr: "French", de: "German", hi: "Hindi",
          ar: "Arabic", pt: "Portuguese", ru: "Russian", id: "Indonesian",
          vi: "Vietnamese", it: "Italian" }[L] || L;
        // batch in chunks to keep prompts sane
        const chunks = [];
        for (let i = 0; i < missing.length; i += 60) chunks.push(missing.slice(i, i + 60));
        let pending = chunks.length;
        const finish = () => { if (--pending <= 0) {
          try { const tmp = file + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(cache)); fs.renameSync(tmp, file); } catch {}
        } };
        for (const chunk of chunks) {
          const prompt = `Translate these UI strings from Thai to ${langName}. ` +
            `Keep emoji, symbols, numbers, code and placeholders (like \${...}, <...>) EXACTLY. ` +
            `Natural, concise product-UI wording. Return ONLY a JSON object mapping each ` +
            `original string to its translation.\n\n` + JSON.stringify(chunk);
          const reqBody = JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: "application/json", temperature: 0.2 },
          });
          const rq = require("https").request({
            method: "POST", host: "generativelanguage.googleapis.com",
            path: "/v1beta/models/gemini-flash-latest:generateContent?key=" + gm,
            headers: { "content-type": "application/json", "content-length": Buffer.byteLength(reqBody) },
          }, (rs) => {
            rs.setEncoding("utf8");   // multibyte-safe (translations) across chunk boundaries
            let o = ""; rs.on("data", (c) => (o += c));
            rs.on("end", () => {
              try {
                const j = JSON.parse(o);
                const txt = j.candidates && j.candidates[0] &&
                  j.candidates[0].content.parts.map((p) => p.text || "").join("");
                const m = JSON.parse(txt.match(/\{[\s\S]*\}/)[0]);
                for (const k of chunk) if (m[k] !== undefined) cache[k] = String(m[k]);
                auxCost("gemini", chunk.join("").length * COST_RATES.gemini_i18n_per_char);
              } catch (e) { console.error("[i18n]", e.message); }
              finish();
            });
          });
          rq.setTimeout(40000, () => { rq.destroy(); finish(); });
          rq.on("error", () => finish());
          rq.write(reqBody); rq.end();
        }
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url === "/registry/lang") {
    readBody(req, (body) => {
      try {
        reg.lang = String(JSON.parse(body).lang || "en").slice(0, 5).toLowerCase();
        saveReg();
        pushRoster();
        // Tell the wallpaper world to re-pull its status-plate translations so
        // the 3D office matches the overlay's language live (transient — not
        // journaled; godot also reads the language on its own startup).
        broadcast({ type: "ui.lang", lang: reg.lang }, false);
        res.writeHead(200); res.end("ok");
      } catch { res.writeHead(400); res.end("bad json"); }
    });

  } else if (req.method === "POST" && req.url === "/registry/social") {
    readBody(req, (body) => {
      try {
        reg.socialMin = Math.max(0, Number(JSON.parse(body).min) || 0);
        saveReg();
        pushRoster();
        res.writeHead(200); res.end("ok");
      } catch { res.writeHead(400); res.end("bad json"); }
    });

  } else if (req.method === "POST" && req.url === "/registry/proposalmin") {
    readBody(req, (body) => {
      try {
        reg.proposalMin = Math.max(0, Number(JSON.parse(body).min) || 0);
        saveReg();
        pushRoster();
        res.writeHead(200); res.end("ok");
      } catch { res.writeHead(400); res.end("bad json"); }
    });

  } else if (req.method === "GET" && req.url === "/registry/local-status") {
    // 🛟 Are the in-machine brains (Ollama :11434 / LM Studio :1234, or
    // providerConfig[id].baseUrl) up right now, and which models do they serve? Parallel
    // GET <base>/models probes, 1.5 s timeout, cached 3 s. Read-only (the fallback-brain
    // picker shows ● running / ○ not running and offers the live model ids).
    fallbackBrain.localStatus(reg).then((out) => {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify(out));
    }).catch((e) => {
      try { res.writeHead(500); res.end(String((e && e.message) || e)); } catch {}
    });

  } else if (req.method === "POST" && req.url === "/registry/fallback") {
    // OPT-IN office-wide emergency fallback brain: which backend a sustainedly-overloaded
    // agent is re-run on. Empty / "none" clears it (feature off). Only a known builtin, a
    // local id (ollama / lmstudio) or a
    // configured custom provider is accepted — so a typo can't silently disable failover.
    // Owner-only: it picks a brain AND a model id that ends up on the agent's command line.
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    readBody(req, (body) => {
      try {
        const b = JSON.parse(body);
        const p = String(b.provider || "").trim();
        if (!p || p === "none") { reg.fallbackProvider = ""; reg.fallbackModel = ""; }
        else {
          if (!fallbackBrain.validFallbackProvider(p, reg, providers.PROVIDERS)) throw new Error("unknown provider");
          const model = fallbackBrain.cleanFallbackModel(b.model);
          reg.fallbackProvider = p;
          reg.fallbackModel = model;
        }
        saveReg();
        res.writeHead(200); res.end("ok");
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "GET" && req.url === "/tts/presets") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(Object.fromEntries(
      Object.entries(VOICE_PRESETS).map(([id, p]) => [id, p.label]))));

  } else if (req.method === "POST" && req.url === "/tts") {
    // 🗣 speak: {text, preset} or {text, agent} (uses the agent's voice).
    // {intro:true} → a gender- + language-aware self-introduction (voice preview).
    readBody(req, (body) => {
      try {
        const { text, preset, agent, intro } = JSON.parse(body);
        const pid = preset || (reg.agents[agent] && reg.agents[agent].voice);
        if (!pid) throw new Error("this agent has no voice set");
        const say = intro ? voiceIntro(pid, reg.lang || "en") : text;
        if (!say) throw new Error("no text");
        ttsSpeak(pid, say).then((wav) => {
          res.writeHead(200, { "content-type": "audio/wav", "cache-control": "no-store" });
          res.end(wav);
        }).catch((e) => {
          res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
          res.end(String(e.message));
        });
      } catch (e) { res.writeHead(400); res.end(String(e.message)); }
    });

  } else if (req.method === "POST" && req.url === "/registry/tts") {
    readBody(req, (body) => {
      try {
        reg.tts = !!JSON.parse(body).enabled;
        saveReg();
        pushRoster();
        res.writeHead(200); res.end("ok");
      } catch { res.writeHead(400); res.end("bad json"); }
    });

  } else if (req.method === "POST" && req.url === "/voice/transcribe") {
    // 🎤 WAV in → text out (Whisper / Gemini via the key vault).
    readBodyRaw(req, (buf) => {
      if (!buf || buf.length < 4000) {
        res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
        return res.end("Recording too short — hold the button and finish speaking before releasing");
      }
      if (buf.length > 24 * 1024 * 1024) {
        res.writeHead(413, { "content-type": "text/plain; charset=utf-8" });
        return res.end("Clip too long (limit ~60 seconds)");
      }
      voiceTranscribe(buf).then((text) => {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ text }));
      }).catch((e) => {
        console.error("[voice]", e.message);
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end(String(e.message || e));
      });
    });

  } else if (req.method === "POST" && req.url === "/update") {
    // Human-triggered only (in-app 🔄 button or the CLI).
    if (!req.headers["x-bagidea-ui"]) { res.writeHead(403); return res.end("human UI only"); }
    if (process.platform === "win32") {
      const ps = path.join(__dirname, "..", "installer", "update.ps1");
      // Launch in a REAL, visible console window via `cmd start` so the user can
      // watch git pull + the rebuild — a silent detached process looked hung. It
      // also outlives this daemon (the updater kills + relaunches the whole suite).
      spawn("cmd.exe", ["/c", "start", "BagIdea Update", "powershell",
        "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps],
        { detached: true, stdio: "ignore", windowsHide: false }).unref();
    } else if (process.platform === "darwin") {
      // macOS: git pull + rebuild in a visible Terminal window.
      // The install root follows the account name, so it can carry an apostrophe
      // ("/Users/O'Brien/…") — quote it for the shell, then quote the whole
      // command again as an AppleScript string. Pasted in raw it ends the quote
      // and the rest of the path becomes commands to run.
      const root = path.join(__dirname, "..");
      const shq = "'" + root.replace(/'/g, "'\\''") + "'";
      const inner = `cd ${shq} && git pull && ./build-mac.sh`;
      const script = `tell application "Terminal" to do script "${inner.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
      spawn("osascript", ["-e", script], { detached: true, stdio: "ignore" }).unref();
    } else {
      // Linux: same idea, x-terminal-emulator. build-LINUX.sh — this ran the
      // macOS build script, so the in-app update button rebuilt nothing here.
      const root = path.join(__dirname, "..");
      const shq = "'" + root.replace(/'/g, "'\\''") + "'";
      spawn("x-terminal-emulator", ["-e", `cd ${shq} && git pull && bash build-linux.sh`],
        { detached: true, stdio: "ignore" }).unref();
    }
    res.writeHead(200); res.end("ok");

  } else if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ clients: wsClients.size, pendingPerms: pendingPerms.size,
      wt: HAS_WT }));

  } else if (req.url === "/platform") {
    // Single source of truth for the client: which OS is the daemon on,
    // and which path separator to use. Avoids deprecated navigator.platform.
    // nativePick is a hint: macOS/Windows always have a native picker; Linux
    // does only when zenity is on PATH. The client still treats a 404 from
    // /fs/native-pick as the authoritative "fall back to in-house" signal,
    // so this field is informational, not a guarantee.
    const nativePick = process.platform === "win32" || process.platform === "darwin"
      ? true
      : canZenity();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      platform: process.platform,
      sep: path.sep,
      nativePick,
    }));

  } else {
    res.writeHead(404);
    res.end();
  }
});

function finishPerm(id, decision, why) {
  const p = pendingPerms.get(id);
  if (!p) return false;
  pendingPerms.delete(id);
  clearTimeout(p.timer);
  p.res.writeHead(200, { "content-type": "application/json" });
  p.res.end(JSON.stringify({ decision }));
  broadcast({
    type: decision === "allow" ? "perm.approved" : "perm.denied",
    agent: p.agent, task: p.task, tool: p.tool, perm: id, via: why,
  });
  // Whichever way it was decided (panel, chat card, timeout), the inbox record
  // closes with it — so the phone never shows a card the office already settled.
  const ap = approvals.byRef("tool-permission", id);
  if (ap) approvals.respond(ap.id, decision, { by: why });
  return true;
}

// WS upgrade — renderers (Godot) and overlays share one stream.
// Parse masked client→server WS frames (the event stream never needed this;
// the realtime voice bridge does). Calls cb(opcode, payloadBuffer).
function makeFrameParser(cb) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const op = buf[0] & 0x0f;
      const masked = !!(buf[1] & 0x80);
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      const need = off + (masked ? 4 : 0) + len;
      if (buf.length < need) return;
      let payload;
      if (masked) {
        const mask = buf.slice(off, off + 4);
        payload = Buffer.from(buf.slice(off + 4, off + 4 + len));
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      } else payload = buf.slice(off, off + len);
      buf = buf.slice(need);
      cb(op, payload);
    }
  };
}

// Drop a record of a voice call into main's latest thread (chat-app style: who + when +
// how long), so the owner sees the call in the conversation history.
function logCall(text) {
  try {
    const list = sess["main"] || [];
    const entry = list.length ? list.reduce((x, y) => (x.ts > y.ts ? x : y)) : null;
    if (entry) {
      entry.log.push({ who: "agent", text, ts: Date.now() });
      while (entry.log.length > 200) entry.log.shift();
      saveSess();
    }
    broadcast({ type: "chat.message", agent: "main", text, session: entry && entry.key });
  } catch {}
}

// 📞 Realtime voice: bridge the overlay mic ⇄ Gemini Live, with the office's
// own knowledge in the system prompt and an agent's voice preset.
function handleLive(req, sock) {
  const key = req.headers["sec-websocket-key"];
  if (!key) return sock.destroy();
  sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n" +
    "Connection: Upgrade\r\nSec-WebSocket-Accept: " + wsAccept(key) + "\r\n\r\n");
  const toClient = (obj) => { try { sock.write(wsFrame(JSON.stringify(obj))); } catch {} };
  const gm = (reg.apiKeys || {}).GEMINI_API_KEY;
  if (!gm) { toClient({ type: "error", text: "GEMINI_API_KEY (⚙ CONNECT) is required for realtime" }); return; }

  // Calling is for the MAIN agent only — it speaks for the whole office. Use the
  // voice the owner assigned to main; if none, fall back to a default preset.
  const a = reg.agents["main"] || {};
  const presetVoice = (VOICE_PRESETS[a.voice] || {}).voice || "Aoede";
  const ctxNote = (() => {
    try { return fs.readFileSync(OFFICE_MD, "utf8").slice(0, 2000); } catch { return ""; }
  })();
  const team = teamList();
  // A live office snapshot so the call agent actually knows its work (projects running,
  // proposals waiting, scheduled jobs) — not just the team roster.
  const snap = (() => {
    const out = [];
    try { const ps = projectStatus(); if (ps.length) out.push("Projects: " + ps.map((p) => p.name + (p.ai ? " (in progress)" : "")).join(", ")); } catch {}
    try { const pend = (proposals || []).filter((p) => p.status === "pending"); if (pend.length) out.push("Proposals awaiting the owner's approval: " + pend.map((p) => p.name).join(", ")); } catch {}
    try { const jb = (jobs || []).filter((j) => !j.done && j.enabled !== false); if (jb.length) out.push("Scheduled jobs: " + jb.length); } catch {}
    return out.join("\n");
  })();
  let callStart = 0, callStartStr = "", callEnded = false;
  const endCall = () => {
    if (callEnded || !callStart) return;
    callEnded = true;
    const s = Math.round((Date.now() - callStart) / 1000);
    const dur = s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
    logCall(`📞 Voice call with ${a.name || "assistant"} · ${callStartStr} · ${dur}`);
  };

  const gemini = require("./channels").wsConnect(
    "generativelanguage.googleapis.com",
    "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=" + gm,
    {
      onOpen() {
        gemini.send(JSON.stringify({ setup: {
          model: "models/gemini-2.5-flash-native-audio-latest",
          generationConfig: { responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: presetVoice } } } },
          systemInstruction: { parts: [{ text:
            `You are "${a.name || "Assistant"}", the Director of BagIdea Office — the ` +
            `owner's (the CEO's) right hand. ` +
            `You are on a live voice call with them right now: speak casually, briefly and ` +
            `naturally. ${liveLangLine()} ` +
            `You know this office and its work well — answer about the team, the projects and ` +
            `the state of the work, and think or plan with them freely. ` +
            `If the owner gives you new work, take it down and say you will handle it or hand ` +
            `it to the team after the call (you cannot run tools or do the work while on the call).` + 
            `\n\n` +
            (voiceGender(a.voice) === "m"
              ? `Your gender: male — always speak and refer to yourself as a man (in Thai, ครับ/ผม), ` +
                `matching your voice. Never speak as a woman.\n\n`
              : `Your gender: female — always speak and refer to yourself as a woman (in Thai, ` +
                `ค่ะ/ฉัน/ดิฉัน), matching your voice. Never speak as a man.\n\n`) +
            `The team:\n${team}\n\nThe office right now:\n${snap || "(no projects or outstanding work yet)"}\n\nOffice notes:\n${ctxNote}` }] },
        } }));
        toClient({ type: "ready" });
      },
      onMsg(raw) {
        let m; try { m = JSON.parse(raw); } catch { return; }
        if (m.setupComplete) {
          callStart = Date.now();
          const d = new Date();
          callStartStr = ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2);
          return toClient({ type: "live-ready" });
        }
        const parts = m.serverContent && m.serverContent.modelTurn &&
          m.serverContent.modelTurn.parts;
        if (parts) for (const p of parts) {
          if (p.inlineData && p.inlineData.data)
            toClient({ type: "audio", data: p.inlineData.data });  // 24k PCM base64
        }
        if (m.serverContent && m.serverContent.turnComplete) toClient({ type: "turn-done" });
      },
      onClose() { endCall(); toClient({ type: "closed" }); try { sock.end(); } catch {} },
    });

  // overlay → us: text frames carry {type:'audio', data} (16k PCM base64).
  const parse = makeFrameParser((op, payload) => {
    if (op === 8) { try { gemini.close(); } catch {} return; }
    if (op !== 1) return;
    let m; try { m = JSON.parse(payload.toString("utf8")); } catch { return; }
    if (m.type === "audio") {
      gemini.send(JSON.stringify({ realtimeInput: { mediaChunks: [
        { mimeType: "audio/pcm;rate=16000", data: m.data }] } }));
    }
  });
  sock.on("data", parse);
  sock.on("close", () => { endCall(); try { gemini.close(); } catch {} });
  sock.on("error", () => { endCall(); try { gemini.close(); } catch {} });
}

server.on("upgrade", (req, sock) => {
  if (req.url.startsWith("/live")) return handleLive(req, sock);
  if (!req.url.startsWith("/ws")) return sock.destroy();
  const key = req.headers["sec-websocket-key"];
  if (!key) return sock.destroy();
  sock.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`
  );
  wsClients.add(sock);
  console.log("[oep] ws client connected", `(${wsClients.size})`);
  sock.on("close", () => wsClients.delete(sock));
  sock.on("error", () => wsClients.delete(sock));
  sock.on("data", () => {}); // inbound frames (pings/close) — TCP close is enough
  // Journal replay so a restarted renderer/overlay rebuilds its state.
  for (const line of journalTail(REPLAY_COUNT)) {
    try {
      const evt = JSON.parse(line);
      evt.replay = true;
      sock.write(wsFrame(JSON.stringify(evt)));
    } catch {}
  }
  // Fresh roster snapshot last — registry.json is the truth, not the journal.
  sock.write(wsFrame(JSON.stringify({ ...rosterEvt(), ts: Date.now() })));
});

// Resilience: the office is an always-on daemon spawned by a console-less GUI
// shell, so a single stray exception (a bad scheduler tick, a malformed plugin
// event) must NOT take the whole office down. Log it and keep serving — the
// shell's watchdog can still restart us if we ever truly die.
process.on("uncaughtException", (e) => console.error("[fatal] uncaught:", e && e.stack || e));
process.on("unhandledRejection", (e) => console.error("[fatal] rejection:", e && e.stack || e));

// Issue #15 (Bug 3): on restart/quit, SIGKILL every spawned claude child so
// none get reparented to PID 1 and keep making proxy requests after the daemon
// that owns them is gone. The new daemon boots with an empty runChildren map,
// so anything we leave alive is untraceable.
let _shuttingDown = false;
function gracefulShutdown(sig) {
  if (_shuttingDown) return;     // second Ctrl-C → fall through to default die
  _shuttingDown = true;
  let n = 0;
  for (const { child } of runChildren.values()) {
    killTree(child);
    n++;
  }
  console.error(`[daemon] ${sig} — killed ${n} child process(es)`);
  process.exit(0);
}
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

server.on("error", (e) => {
  // Most likely EADDRINUSE — another daemon already holds :8787. Exit cleanly
  // (code 1) so the launcher/watchdog knows not to expect us, instead of a
  // cryptic unhandled-error crash.
  console.error("[fatal] server error:", e && e.message || e);
  process.exit(1);
});

const OEP_PORT = process.env.OEP_PORT || 8787;  // override only for isolated tests
// Issue #15 (Bug 4): rewrite {workspace}/.claude/settings.json so the
// PreToolUse hook resolves to THIS install's perm.js — works on macOS, Linux,
// and Windows without a committed absolute path, and runs even when the user
// skips the installer's wire-hooks script (clone-and-run dev workflow).
try { wireWorkspaceSettings(WORKSPACE, __dirname); }
catch (e) { console.error("[startup] wireWorkspaceSettings failed:", e && e.message); }
// Let a never-logged-in user (GLM/DeepSeek-only) run agents: skip the CLI's
// interactive first-run wizard that would otherwise hang every headless spawn.
ensureOnboarded();
server.listen(OEP_PORT, "127.0.0.1", () => {
  console.log(`[oep] http+ws listening :${OEP_PORT}`);
  sweepToolDetails();   // this process owns the office now
  // Fresh boot ⇒ nothing is running (runChildren starts empty). A task.started left
  // dangling in the journal by the previous (killed) run would otherwise REPLAY on the
  // next client connect and pin agents as "working" forever. Journal a reset so it
  // replays last and clears any stale working state on the wallpaper + overlay.
  broadcast({ type: "task.reset" });
  // Same reasoning for worktrees: a ghost that was mid-run when the office was
  // killed left a checkout behind. Nothing is running yet, so anything still
  // there is abandoned. Its BRANCH survives — only the checkout is swept.
  try {
    // Nothing is live yet, so every checkout under the ghost home is abandoned
    // — a ghost settles its own on the way out, success or failure alike, so
    // the only way one survives is the office being killed mid-run.
    const n = worktree.sweep(new Set());
    if (n) console.log("[worktree] swept " + n + " abandoned ghost checkout(s)");
  } catch (e) { console.error("[worktree] sweep:", e.message); }
});

// Parent-death watchdog: if the shell that spawned us (via OEP_SPAWNED=1) exits
// or crashes, we self-shutdown instead of going orphan on PID 1 and holding port
// 8787 forever. Polls every 3s — cheap, and 3s is fast enough to avoid port
// collisions on a quick restart. Only active when OEP_SPAWNED is set, so a
// manual `node server.js` from a terminal won't false-positive.
if (process.env.OEP_SPAWNED === "1") {
  const parentPid = process.ppid;
  setInterval(() => {
    try {
      // process.kill(pid, 0) throws if the process no longer exists.
      process.kill(parentPid, 0);
    } catch {
      console.log("[oep] parent shell exited — shutting down daemon.");
      for (const child of runChildren.values()) {
        try { child.kill("SIGTERM"); } catch {}
      }
      server.close();
      process.exit(0);
    }
  }, 3000);
}
