# SanSan Project Team

A local workbench for coordinating several coding agents on one project.

Sansan runs on your own machine: an Electron console in front of an embedded OpenClaw
Gateway, plus four product plugins that own scheduling, occupancy, notes and roles.
Clone the repository, install the dependencies, and the stack runs from a single
directory — no separate server to deploy.

---

## The problems it solves

Most agent tools assume one conversation working on one file. Sansan is built for the
three situations that break that assumption.

### 1. Dispatching information across many windows of one project

A project is worked on by several agents at once, each in its own window. The console
keeps those windows in one place: they are grouped into project teams, each window keeps
a fixed name, a stable sequence code, its role, its model and its bound project folder,
and the status line under the name shows what that window is currently doing.

- Windows are created in one click. The first window ships with the product; further
  windows take the smallest free number (`SanSan雇员2`, `3`, …). Renaming a window or
  assigning it a role releases its number for reuse.
- The display name can change; the sequence code (`W-0001`, …) never does. Agents refer
  to each other by that code, humans read the name.
- Each window records the project folder it works in, and exposes it through the
  collaboration API so an agent can resolve its own root.

### 2. One window directing the work of the others

The coordinator window dispatches to other windows. A dispatch only reaches windows in
the same project team; other teams neither see the conversation nor the files. The
standing form, the role roster and the briefing are injected on events rather than
repeated every turn, so each window knows its duty without re-reading it.

### 3. Several agents writing the same file at the same time

This is the part that needs a protocol rather than good intentions.

| Mechanism | Behaviour |
| --- | --- |
| **Occupancy** | A write must claim a unit first. Claimed units are visible to everyone else; overlapping claims are refused, not queued silently. |
| **Line-count conservation** | The file's total line count is preserved. Shortening a section pads it back with placeholder lines; growing a section while someone writes below it is rejected. |
| **Dual line numbering** | The file-wide line numbers stay on the left at all times. A section being written shows its own inner numbering beside them, coloured by author. Two sections can be written concurrently without either numbering replacing the other. |
| **Confirmation gate** | While any section is still being written, confirm and export are gated. Only when every section is marked does confirmation unlock, the file numbers renumber, and the previous round's body and inner numbering remain on record. |
| **Sealing** | A sealed section can only be taken over, never overwritten in place. |
| **Feature numbers** | Each completed feature gets an independent number. Renumbering on confirmation does not reassign existing ones. |

Comments are three separated classes — basic, construction and strong reminder — each
switchable between readable by humans and unreadable by agents.

---

## Surface

| Surface | Purpose |
| --- | --- |
| HTTP API on `127.0.0.1:18790` | Agent registration, inbox, replies, collaboration rules, the one-shot edit endpoint, peer bus |
| MCP endpoint | Attach a local tool and grant it per-window permissions |
| Gateway on `127.0.0.1:18789` | The embedded OpenClaw runtime the agents run in |
| Settings → Models & API | 23 providers, 242 candidate models, including OpenCode Go, OpenRouter, OpenAI, Anthropic, Google, DeepSeek, Xiaomi MiMo, Kimi, Qwen, Zhipu, MiniMax, SiliconFlow, Volcano Ark, StepFun, Groq and Mistral; local runtimes through Ollama, LM Studio, vLLM and llama.cpp; any OpenAI-compatible endpoint |

Agent-side instructions are collected in [`AI-MANUAL.md`](AI-MANUAL.md).

---

## Layout

```
SansanAgent/
├── runtime/        OpenClaw Gateway snapshot (MIT), patched where noted
├── product/        roles · occupancy · task-warden · notes · collab-bus
├── scripts/        setup, configuration bootstrap, start
├── desktop/        Electron console (same stack as the distributed build)
├── setup.cmd       Windows dependency install
└── sansan.cmd      Windows entry point
```

State, tokens and logs live outside the repository, under the platform's application
data directory. `state/` inside the repository is ignored by git.

---

## Quick start

Requires Node.js 24.16 or newer (24.x), or 26.1 or newer.

```bash
git clone https://github.com/MiniDisike/SansanAgent.git
cd SansanAgent
```

**Desktop (Windows 10/11 x64)**

```powershell
cd desktop
npm install
npm start
```

The console opens and the embedded Gateway starts behind it. On first run, open
*Settings → Models & API*, choose a provider, and enter its key; then talk to an agent
in the conversation view.

To build a distributable directory (self-contained Electron, Node runtime and agent —
copy it to another Windows machine and run it without installing anything):

```powershell
npm run pack
```

Packing is most reliable under Node.js 22; running the desktop application itself needs
Node.js 24.16+ or 26.1+.

**Browser entry**

| Platform | Install | Start |
| --- | --- | --- |
| Windows | `setup.cmd` | `sansan.cmd` |
| Linux / macOS | `./setup.sh` | `./sh` |

Then open <http://127.0.0.1:18789/sansan>. The first dependency install downloads about 273 MB.

---

## Development

```bash
npm test
```

The suite covers the console page, the collaboration hub, the daemon, the gateway state
follower, window state, the simulated-user and other-AI end-to-end paths, path and runtime
resolution, the CLI, and the web endpoints. (Test files are not included in this
repository; they are available in the development source.)

Interface language defaults to English and can be switched to Chinese under
*Settings → Appearance*; both strings are kept in `desktop/src/console/js/i18n-en.js`.

---

## Known limitations

- Channel connectors (Telegram, Discord, WhatsApp) are documented and listed, but must be
  configured in the configuration file; guided setup in the console is on the roadmap.
- Approval cards (terminal execution, plugin approval, questions to the user) are not yet
  rendered inside the conversation.
- Builds are distributed as a portable directory and zip; signed installers and automatic
  updates are not yet available.
- The permission switch for full access is off by default and requires an explicit risk
  confirmation; standard mode keeps file writes behind occupancy and the confirmation gate.
- Agent-authored skills receive structural validation only — name rules, description
  length, front matter — not a judgement of the skill's quality.

---

## Open source projects used

- **[OpenClaw](https://github.com/openclaw)** — the Gateway runtime shipped in `runtime/`
  as an MIT snapshot, together with its lobster mascot Clawd, whose identity and soul
  templates are referenced by the workspace templates in `docs/reference/templates`.
  Version and commit are recorded in `VERSION.txt`.
- **[Hermes Agent](https://github.com/NousResearch/hermes-agent)** (Nous Research, MIT) —
  the split between a headless agent process and a thin Electron shell, streaming replies,
  tool activity and cancellation, first-run model onboarding, gateway observability and
  retry behaviour.
- **[OpenCode](https://github.com/anomalyco/opencode)** (MIT) — the provider and model
  selection model derived from models.dev, and the organisation of session, agent, skill,
  plugin and channel entry points.
- **Electron**, **Node.js** and the components listed in `desktop/THIRD_PARTY_NOTICES.md`
  and `runtime/THIRD_PARTY_NOTICES.md`.

Interface icons are drawn for this project; no graphical asset is copied from any product.

---

## License

[MIT](LICENSE). `runtime/` is an MIT-licensed snapshot of OpenClaw; its original license
is at `runtime/LICENSE`.

## Issues

Report problems and suggestions at [GitHub Issues](https://github.com/MiniDisike/SansanAgent/issues).
