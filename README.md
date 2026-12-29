# SanSan Project Team

**English** · [中文](README.zh-CN.md)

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
