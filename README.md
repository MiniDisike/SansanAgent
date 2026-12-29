# SanSan Project Team

<details open>
<summary><strong>English</strong></summary>

**SanSan is a local multi-agent programming workbench** built on OpenClaw for long-running task execution, parallel multi-agent construction, and quality supervision.

### Why it exists

Most agent tools assume one conversation working on one file. Once multiple agents run in parallel, reality goes one of two ways: either you only dispatch side tasks that don’t touch shared files, or you eventually fall back to a single window working in serial. SanSan moves this coordination into the runtime. Agents focus on the task itself and no longer have to decide who is writing, whether they may write, or whether their changes will be overwritten.

### How it works

SanSan uses four product layers — `roles`, `occupancy`, `task-warden`, and `notes` — to bring task-role binding, workspace occupancy and concurrent-write coordination, long-running task keep-alive and supervision, and project context recording into one runtime.

**Concurrent writes to the same file.** Write-unit reservations replace last-writer-wins. Total line count is conserved. Each write unit carries authorship; on conflict the runtime explicitly returns the holder and the recommended next step rather than silently overwriting. The right-side document panel shows files being modified concurrently and their authors in real time, and external or MCP writes expand the relevant context automatically.

**Window and multi-subagent long-running work.** User requirement quotes are locked verbatim and remain readable across windows, so agents do not need the user to repeat them. Windows are identified by a stable sequence code (`W-0001`, …) rather than a display name, so cross-window references stay reliable. A coordinator window can dispatch tasks to other windows in the same project team; dispatch does not leak across teams.

In this model, agents only focus on the task itself. They no longer need to reason about who is writing, whether they may write, or whether their changes will be overwritten. File-conflict detection, ordering, and takeover are handled by the workbench, so windows can continue long tasks with greater stability.

### Screenshots

**Multiple subagents editing the same file concurrently** — Orbit and Nova are writing into different write units of `src/editor.rs`; the right-hand document panel shows the concurrent files and authors in real time:

![Multiple subagents editing the same file concurrently](readme-parallel-work.gif)

**Workbench interface:**

![Workbench interface: concurrent file edits](readme-parallel-work.jpg)

</details>

<details>
<summary><strong>中文</strong></summary>

**SanSan 是一个本地多 Agent 编程工作台**，基于 OpenClaw 扩展，面向长任务执行、多 Agent 并行施工与质量监督。

### 为什么需要它

大多数 Agent 工具默认“一个对话、一个文件”。一旦多个 Agent 并行，现实只有两种走向：要么只敢派发互不冲突的旁支任务，要么最终退回单窗口串行。SanSan 把这层协调做进了运行时，Agent 只需要专注任务本身，不需要自己判断“现在谁在写、我能不能写、写完会不会被别人盖掉”。

### 怎么做到的

它利用 `roles`、`occupancy`、`task-warden`、`notes` 四个产品层，将任务角色绑定、工作区占用与并发写协调、长任务保活与监督、项目上下文记录纳入同一运行时。

**同一文件并行写。** 用写单元占位替代“最后写入者获胜”，保持文件总行数守恒；每个写单元带作者归属，冲突时明确返回持有者与下一步，不静默覆盖。右侧文档面板实时显示正在并行修改的文件与作者，外部或 MCP 写入时自动展开相关上下文。

**窗口与多子 Agent 持续执行长任务。** 用户的需求原话锁定保证跨窗口可读取，无需重复交代，并让原话得到认领。窗口以固定序列码（如 `W-0001`）标识，跨窗口引用不依赖显示名。主窗口可向同项目团队的其他窗口派发任务，派发范围不跨项目团队。

在该模型下，Agent 只需关注任务本身，无需自行判断“谁正在写、我是否可以写、写入后是否会被覆盖”。文件冲突的发现、排序和接管已交给工作台处理，窗口任务的稳定性因此得到更充足的保障。

### 界面截图

**多个子 Agent 并行编辑同一个文件** — Orbit 与 Nova 同时在 `src/editor.rs` 的不同写单元中输入，右侧文档面板实时显示并行改动文件与作者：

![多个子 Agent 并行编辑同一个文件](readme-parallel-work.gif)

**工作台界面：**

![工作台界面：文件并行改动](readme-parallel-work.jpg)

</details>
