import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import {
  occupy,
  writeUnit,
  commitUnit,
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

function fail(message) {
  return {
    content: [{ type: "text", text: message }],
    details: { ok: false, error: message },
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
                lease_ms: Type.Optional(Type.Integer({ minimum: 1000 })),
              }),
              async execute(_id, params) {
                try {
                  return toolResult(
                    occupy({
                      agent: agentOf(ctx, params),
                      file: params.file,
                      startAnchor: params.start_anchor,
                      leaseMs: params.lease_ms,
                      workspaceDir,
                    }),
                  );
                } catch (err) {
                  return fail(err.message);
                }
              },
            },
            {
              name: "write_unit",
              label: "Write occupied unit",
              description:
                "Replace the occupied unit's draft. Line 1 is always the first line of this occupancy, not the file's global line number. Does not commit to disk.",
              parameters: Type.Object({
                unit_id: Type.String(),
                content: Type.String({ description: "Full unit text. First line is unit-local line 1." }),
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
                  return fail(err.message);
                }
              },
            },
            {
              name: "commit_unit",
              label: "Commit occupied unit",
              description:
                "Splice the unit draft back into the shared file by re-finding the content-stable anchor, then release the lease.",
              parameters: Type.Object({
                unit_id: Type.String(),
              }),
              async execute(_id, params) {
                try {
                  return toolResult(
                    commitUnit({
                      agent: agentOf(ctx, params),
                      unitId: params.unit_id,
                    }),
                  );
                } catch (err) {
                  return fail(err.message);
                }
              },
            },
            {
              name: "read_for_agent",
              label: "Read file for agent",
              description:
                "读一份文件的投影。屏幕上的文档仍是源文件；这里不返回被禁止的那一种注释行。基础注释、施工注释、强提醒各有一个开关，开关覆盖该文件里这一种的全部。基础注释是人类命令，只认账本里的 @sansan-base。你写的 // 和 /* */ 归施工注释。本轮你自己写的施工注释，在本轮结束前仍会返回。强提醒是账本里的 @sansan-alert。投影开头会写明这三种和当前的允许或禁止。",
              parameters: Type.Object({
                file: Type.String({ description: "Workspace-relative or absolute file path." }),
              }),
              async execute(_id, params) {
                try {
                  const file = resolveFile(params.file, workspaceDir);
                  return toolResult({
                    ok: true,
                    file,
                    text: readForAgent(file, { agent: agentOf(ctx, params) }),
                  });
                } catch (err) {
                  return fail(err.message);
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
