# SanSan Project Team

[中文说明](#中文说明) · [English](#english)

<a id="中文说明"></a>
## 中文说明

SanSan 是一个在本地协调多个编程 Agent 共同工作的工作台：由 Electron 总调度台、内嵌 OpenClaw Gateway 与四个产品插件（roles / occupancy / task-warden / notes）组成，全部在本机运行。

- **多个 Agent，多个窗口**：支持窗口从属树（拖拽改挂 / 新建成附属窗口 / 脱离上级）、角色与模型绑定、工作区继承与旧工作区权限保留；关闭窗口后窗口条立即消失，历史对话仍可在「其它 AI」抽屉只读回看。
- **同一文件并行写**：用写单元占位替代“最后写入者获胜”；保持文件总行数守恒，双列行号区分文件行与内部行，按作者着色；支持确认门、封板与接管，冲突时明确返回持有者与下一步，不静默覆盖。
- **实时可见的并行改动**：右侧「文档」抽屉显示并行改动文件与作者；「工程文件」面板底部实时列出正在改写的文件；外部或 MCP 写入时自动展开并载入正在改动的文件。
- **兼容其它 Agent 生态**：MCP 接入、开工即用的多 Agent 协作总线；支持从插件市场清单（含 Claude 格式 `marketplace.json`）、GitHub 仓库、`npm:` 包、zip 地址安装技能/插件；并提供 `sansan_extensions`、`sansan_skill` 让其它 Agent 把 SanSan 当作超级外部工具与技能库。
- **右侧点阵小屏**：已连接的本地 Agent 以随主题变化的点阵 LED 图标实时显示在「设置」下方，点击激活对应软件窗口（找不到本地窗口时退回「其它 AI」抽屉），右键可关闭连接并立即阻断旧会话。

### 多个子代并行编辑同一个文件（动态演示）

下图中 Orbit 与 Nova 同时在 `src/editor.rs` 的不同写单元中输入，右侧文档面板实时显示并行改动文件与作者：

![多个子 Agent 并行编辑同一文件](readme-parallel-work.gif)

### 工作台界面

![工作台界面：文件并行改动](readme-parallel-work.jpg)

<a id="english"></a>
## English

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
- **Electron**, **Node.js** and the components listed in `desktop/THIRD_PARTY_NOTICES.md`
  and `runtime/THIRD_PARTY_NOTICES.md`.

Interface icons are drawn for this project; no graphical asset is copied from any product.

---

## License

[MIT](LICENSE). `runtime/` is an MIT-licensed snapshot of OpenClaw; its original license
is at `runtime/LICENSE`.

## Issues

Report problems and suggestions at [GitHub Issues](https://github.com/MiniDisike/SansanAgent/issues).
