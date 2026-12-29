---
name: sansan-parallel-collab
description: 在 Sansan 工作区与其它 AI/子代理并行改代码时使用：同一文件按函数/标题拆写单元并行（occupy/write_patch/commit_unit），用协作总线单聊/群聊问同伴下一步任务，超时或离线自动通知总调度兜底。
whenToUse: 要修改项目文件、要和其它 AI/子代理同时改同一个文件、被写单元冲突拦住、要问同伴下一步任务或需要总调度协调时。
---

# Sansan 并行协作

## 硬规则

- **改文件只走写单元**：`occupy → write_unit / write_patch → commit_unit / seal_unit`。不要用 `write`/`edit`/`apply_patch` 直接改盘。
- **同一文件可以多人同时改**：按函数、类、Markdown 标题等独立区段拆写单元并行；**不要**只为了避开冲突把任务拆成互不相干的文件，也不要让一个子代理串行做完。
- 同一区段互斥：`occupy` 冲突时不要覆盖。用 `collab_send` 问持有者何时释放，或改同文件另一个不重叠的区段。
- 需要先看全貌时用 `collab_peers` 看谁在线、`read_for_agent`/占位图看哪些区段已占用。外部 AI 也在同一总线里。

## 写单元流程

1. 读文件（`read_for_agent`），选一个在文件里**唯一**的 `start_anchor`（如函数首行）；需要精确范围时加 `end_anchor`。`end_anchor` 默认**包含**该行到行尾（`end_inclusive:true`）；不包含该行请同时传 `end_inclusive:false` 或 `end_exclusive:true`（exclusive 必须配 `end_anchor`，否则 400 `invalid_param`；起止同行空范围 400 `anchor.empty_range`）。
2. `occupy(file, start_anchor?, end_anchor?, end_inclusive?/end_exclusive?)`，记下 `unit_id` 与回执范围 `global_start_line`/`global_end_line`（文件内 1 基闭区间）、`end_inclusive`/`end_exclusive`；后续 write/write_patch/commit/seal 回执同样带范围字段，可据此核对改的是否是预期行。
3. 大单元只发改动：`write_patch(unit_id, [{start, lines: ["-旧", "+新"]}])` 或 unified diff（hunk 行号是**单元内 1 基行号**，不是文件行号；默认全有或全无，任一 hunk 被拒返回 `patch.rejected`，确需部分应用显式 `partial:true`）；小单元可 `write_unit(unit_id, content)`。`content` 不可为空/仅空白（400 `invalid_param`，`reason:"empty_content"`）。
4. `commit_unit(unit_id)`；要局部封板/交接时用 `seal_unit(unit_id, handover_to?)`。冲突、租约到期、`unit.stale`、`patch.rejected` 等错误按返回的 `nextActions` 处理（错误回执含范围行号、`candidate_lines`/`rejected_hunks`），不要直接改盘覆盖。

## 同伴通信

- `collab_peers`：列出同一总线的内部/外部 AI、在线状态、群聊与未读数。
- `collab_send({to: "Nova", text: "..."})`：单聊；`to: "coordinator"` 找总调度。
- `collab_send({to: "...", text: "...", expects_reply: true, wait_ms: 15000})`：提问并等答复；超时/目标离线且 `fallback` 未关闭时，总线自动发 `[Sansan 协作兜底]` 给总调度。
- 回复别人时带 `reply_to`（对方的 message id 或 `req-xxxx`）；收到消息用 `collab_inbox`；不要在同一对话链重复发相同提问。
- 群聊：`collab_rooms({action:"create", name:"...", members:["Nova"]})`，之后 `collab_send({room:"<id或名称>", text:"..."})`。

## 冲突示例

```text
occupy("src/foo.ts", "export function parseConfig(") → 400 occupancy.conflict（blocking_units 里是 Nova 的 unit）
→ collab_send({to:"Nova", text:"你占着 parseConfig；我改 render，你改完 parseConfig 告诉我", expects_reply:true, wait_ms:15000})
→ 同时 occupy("src/foo.ts", "export function render(") 并提交
```

外部 HTTP AI（不使用本插件）：
- 一键编辑：`POST /other-ai/collab/edit`（`root,file,start_anchor,end_anchor?,end_inclusive?:true|end_exclusive?:false,content|patch,alt_start_anchors?,seal?`）；成功及常见错误回执带 `global_start_line`/`global_end_line`/`end_inclusive`/`end_exclusive`。空 `content` 返回 400 `edit.content_empty`。
- 通信：`GET /other-ai/bus/peers`、`POST /other-ai/bus/send`、`GET /other-ai/bus/inbox`、`POST /other-ai/bus/rooms`（详见 `GET /other-ai/bus`）。

命令行（`sansan.cmd`）：
- 含换行/引号的锚点用 `--start-anchor-file` / `--end-anchor-file`（支持 `-` 读 stdin；去 BOM、CRLF→LF、去末尾一个换行），或 `--request-file` 传 JSON 请求；`--alt-start` 可重复；`--end-exclusive`/`--no-end-inclusive`/`--end-inclusive` 控制端点行是否包含；子命令帮助用 `sansan collab edit --help` / `sansan msg send --help`。
