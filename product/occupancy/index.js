import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import {
  occupy,
  writeUnit,
  writePatch,
  commitUnit,
  sealUnit,
  takeoverUnit,
  snapshot,
  blockMutatingFs,
  resolveFile,
} from "./occupancy-service.js";
import { readForAgent, RAW_READ_DENIED } from "../notes/comment-gate.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const viewerHtml = fs.readFileSync(path.join(here, "viewer.html"), "utf8");
const BLOCKED_FS = new Set(["write", "edit", "apply_patch"]);
const RAW_READ = new Set(["read", "read_file"]);

function toolResult(details) {
  return {
    content: [{ type: "text", text: JSON.stringify(details, null, 2) }],
    details,
  };
}

function fail(err) {
  const message = err?.message || String(err);
  const details = {
    ok: false,
    error: message,
    ...(err?.code ? { code: err.code } : {}),
    ...(err?.details || {}),
    retryable: !!err?.retryable,
    nextActions: Array.isArray(err?.nextActions) ? err.nextActions : [],
  };
  return {
    content: [{ type: "text", text: message }],
    details,
    isError: true,
  };
}

function agentOf(ctx, params) {
  return ctx.agentId || params.agent || null;
}

export default definePluginEntry({
  id: "occupancy",
  name: "Occupancy writes",
  description: "Exclusive occupancy writes for a shared workspace.",
  register(api) {
    api.registerTool(
      {
        contextVersion: 2,
        create(ctx) {
          const workspaceDir = ctx.workspaceDir;
          return [
            {
              name: "occupy",
              label: "Occupy unit",
              description:
                "Claim exclusive occupancy of a span in a shared file. Identity is file + content-stable start_anchor, not a line number. The occupied span becomes unit-local line 1 until commit_unit.",
              parameters: Type.Object({
                file: Type.String({ description: "Workspace-relative or absolute file path." }),
                start_anchor: Type.String({
                  description: "Unique substring at the start of the unit (e.g. export function greet().",
                }),
                end_anchor: Type.Optional(Type.String({
                  description: "Optional unique substring on the last line of the unit; overrides automatic range detection. 默认包含 end_anchor 所在整行到行尾。",
                })),
                end_inclusive: Type.Optional(Type.Boolean({
                  description: "默认 true：包含 end_anchor 所在行到行尾；false 表示不包含 end_anchor 所在行（范围在上一行行尾结束）。",
                })),
                end_exclusive: Type.Optional(Type.Boolean({
                  description: "默认 false；true 等价于 end_inclusive:false：不包含 end_anchor 所在行。与 end_inclusive 冲突或未传 end_anchor 时返回 400。",
                })),
                lease_ms: Type.Optional(Type.Integer({ minimum: 1000 })),
              }),
              async execute(_id, params) {
                try {
                  return toolResult(
                    occupy({
                      agent: agentOf(ctx, params),
                      file: params.file,
                      startAnchor: params.start_anchor,
                      endAnchor: params.end_anchor,
                      endInclusive: params.end_inclusive,
                      endExclusive: params.end_exclusive,
                      leaseMs: params.lease_ms,
                      workspaceDir,
                    }),
                  );
                } catch (err) {
                  return fail(err);
                }
              },
            },
            {
              name: "write_unit",
              label: "Write occupied unit",
              description:
                "Replace the occupied unit's draft. Line 1 is always the first line of this occupancy, not the file's global line number. Does not commit to disk. content 必须是字符串且归一化后不能为空（空内容/仅换行返回 400）。",
              parameters: Type.Object({
                unit_id: Type.String(),
                content: Type.String({ description: "Full unit text (non-empty). First line is unit-local line 1." }),
              }),
              async execute(_id, params) {
                try {
                  return toolResult(
                    writeUnit({
                      agent: agentOf(ctx, params),
                      unitId: params.unit_id,
                      content: params.content,
                    }),
                  );
                } catch (err) {
                  return fail(err);
                }
              },
            },
            {
              name: "write_patch",
              label: "Patch occupied unit",
              description:
                "Apply a unified diff or [{start, lines}] hunks to the occupied unit's draft using unit-local line numbers. Validates the result against the unit line budget. Does not commit to disk. 默认全有或全无：任一 hunk 被拒返回 patch.rejected 且草稿不变；只有显式 partial:true 才部分应用。大单元优先用 write_patch 小补丁（单次请求 JSON ≤64KB）。",
              parameters: Type.Object({
                unit_id: Type.String(),
                patch: Type.Union([
                  Type.String({ description: "Unified diff text with @@ -a,b +c,d @@ hunks." }),
                  Type.Array(
                    Type.Object({
                      start: Type.Integer({ minimum: 0 }),
                      lines: Type.Array(Type.String()),
                      delete: Type.Optional(Type.Integer({ minimum: 0 })),
                    }),
                  ),
                ]),
                partial: Type.Optional(Type.Boolean({ description: "显式 true 时才允许只应用有效 hunk、其余被拒；默认 false（全有或全无）。" })),
              }),
              async execute(_id, params) {
                try {
                  return toolResult(
                    writePatch({
                      agent: agentOf(ctx, params),
                      unitId: params.unit_id,
                      patch: params.patch,
                      partial: params.partial === true,
                    }),
                  );
                } catch (err) {
                  return fail(err);
                }
              },
            },
            {
              name: "commit_unit",
              label: "Commit occupied unit",
              description:
                "Splice the unit draft back into the shared file by re-finding the content-stable anchor, then release the lease. 若单元片段在占位期间被协议外改动，返回 unit.stale 且不覆盖；带 overwrite:true 才明示覆盖。",
              parameters: Type.Object({
                unit_id: Type.String(),
                conserve: Type.Optional(Type.Boolean()),
                overwrite: Type.Optional(Type.Boolean({ description: "显式 true 才允许覆盖盘外改动（unit.stale）；默认 false。" })),
              }),
              async execute(_id, params) {
                try {
                  return toolResult(
                    commitUnit({
                      agent: agentOf(ctx, params),
                      unitId: params.unit_id,
                      conserve: params.conserve,
                      overwrite: params.overwrite === true,
                    }),
                  );
                } catch (err) {
                  return fail(err);
                }
              },
            },
            {
              name: "seal_unit",
              label: "Seal (locally confirm) unit",
              description:
                "局部确定/封板：把写单元提交并确定下来，整文件总行数不变（变短自动补占位注释行，变长且下方有并行单元时报 LINE_BUDGET_EXCEEDED 并给出协商办法）。可用 handover_to 指定接手的窗口/AI。盘外改动同样返回 unit.stale，overwrite:true 才明示覆盖。",
              parameters: Type.Object({
                unit_id: Type.String(),
                handover_to: Type.Optional(Type.String()),
                note: Type.Optional(Type.String()),
                overwrite: Type.Optional(Type.Boolean({ description: "显式 true 才允许覆盖盘外改动（unit.stale）；默认 false。" })),
              }),
              async execute(_id, params) {
                try {
                  return toolResult(sealUnit({ agent: agentOf(ctx, params), unitId: params.unit_id, handoverTo: params.handover_to, note: params.note, overwrite: params.overwrite === true }));
                } catch (err) {
                  return fail(err);
                }
              },
            },
            {
              name: "takeover_unit",
              label: "Take over a sealed unit",
              description: "接手已封板的模块：新开同锚点写单元，行预算 = 封板时的行数（继续守恒，别的窗口锚点不漂移）。",
              parameters: Type.Object({
                unit_id: Type.String(),
                lease_ms: Type.Optional(Type.Integer({ minimum: 1000 })),
              }),
              async execute(_id, params) {
                try {
                  return toolResult(takeoverUnit({ agent: agentOf(ctx, params), unitId: params.unit_id, leaseMs: params.lease_ms }));
                } catch (err) {
                  return fail(err);
                }
              },
            },
            {
              name: "read_for_agent",
              label: "Read file for agent",
              description:
                "读一份文件的提醒视图（默认）：代码照常返回，注释正文不展开，只给编号/行范围/类别提醒和注释文件路径。改码时 occupy 响应会带单元内完整注释，也可传 comments:\"full\" 显式读全部注释，或直接读 <文件>.sansan-notes.json 账本。",
              parameters: Type.Object({
                file: Type.String({ description: "Workspace-relative or absolute file path." }),
                comments: Type.Optional(Type.Union([Type.Literal("reminder"), Type.Literal("full")], { description: "reminder（默认）只提醒；full 显式请求完整注释正文。" })),
              }),
              async execute(_id, params) {
                try {
                  const file = resolveFile(params.file, workspaceDir);
                  return toolResult({
                    ok: true,
                    file,
                    text: readForAgent(file, { agent: agentOf(ctx, params), comments: params.comments }),
                  });
                } catch (err) {
                  return fail(err);
                }
              },
            },
          ];
        },
      },
      { optional: false },
    );

    api.on(
      "before_tool_call",
      (event, ctx) => {
        if (RAW_READ.has(event.toolName)) {
          return { block: true, blockReason: RAW_READ_DENIED };
        }
        if (!BLOCKED_FS.has(event.toolName)) return;
        const reason = blockMutatingFs({
          toolName: event.toolName,
          params: event.params,
          derivedPaths: event.derivedPaths,
          workspaceDir: ctx.workspaceDir,
        });
        return {
          block: true,
          blockReason: reason || `${event.toolName} is denied; use occupy / write_unit / commit_unit.`,
        };
      },
      { matcher: ["write", "edit", "apply_patch", "read", "read_file"], priority: 1000 },
    );

    api.registerHttpRoute({
      path: "/occupancy",
      auth: "plugin",
      match: "prefix",
      handler: async (req, res) => {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        if (url.pathname === "/occupancy" || url.pathname === "/occupancy/") {
          res.statusCode = 200;
          res.setHeader("content-type", "text/html; charset=utf-8");
          res.end(viewerHtml);
          return true;
        }
        if (url.pathname === "/occupancy/map") {
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(snapshot()));
          return true;
        }
        if (url.pathname === "/occupancy/file") {
          const map = snapshot();
          const file =
            Object.values(map.units || {})[0]?.file ||
            "/agent/sand/shared-workspace/src/hello.ts";
          res.statusCode = 200;
          res.setHeader("content-type", "text/plain; charset=utf-8");
          res.end(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
          return true;
        }
        return false;
      },
    });

    api.registerGatewayMethod("occupancy.list", async () => snapshot(), {
      scope: "operator.read",
    });
  },
});

