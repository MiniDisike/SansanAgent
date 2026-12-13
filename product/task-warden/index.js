import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import {
  check,
  record,
  addVoice,
  addResults,
  addBrain,
  judgePresent,
  writeLastCheck,
  loadSpec,
  isDoneClaim,
} from "./ledger.js";
import { run as runPipeline, status as pipelineStatus } from "./pipeline.js";
import {
  writeHandover,
  snapshotHandover,
  maybeSteer,
  markDirty,
  failOpenLog,
} from "./handover.js";
import { ensureProtocol, protocolIntact, PROTOCOL_TEXT, protocolHash } from "./protocol.js";
import { beforeToolDecision, afterToolObserve, isGateFile, resolveMaybe } from "./gates.js";

const here = path.dirname(fileURLToPath(import.meta.url));

const REQUIRED = [
  "index.js",
  "ledger.js",
  "pipeline.js",
  "handover.js",
  "protocol.js",
  "gates.js",
  "openclaw.plugin.json",
];
for (const f of REQUIRED) {
  if (!fs.existsSync(path.join(here, f))) {
    throw new Error(`task-warden boot fail: missing required module ${f}`);
  }
}

const viewerHtml = fs.readFileSync(path.join(here, "viewer.html"), "utf8");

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

function occupancyFileForUnit(unitId) {
  try {
    const mapFile = path.join(
      process.env.OPENCLAW_STATE_DIR || `${process.env.HOME}/.openclaw`,
      "occupancy",
      "map.json",
    );
    if (!fs.existsSync(mapFile) || !unitId) return null;
    const map = JSON.parse(fs.readFileSync(mapFile, "utf8"));
    return map.units?.[unitId]?.file || null;
  } catch {
    return null;
  }
}

export default definePluginEntry({
  id: "task-warden",
  name: "Task warden",
  description: "Verbatim lock, delivery gates, patch pipeline, handover keep-going.",
  register(api) {
    api.registerTool(
      {
        contextVersion: 2,
        create(ctx) {
          const workspaceDir = ctx.workspaceDir;
          const root = workspaceDir;
          ensureProtocol(root);
          return [
            {
              name: "warden_check",
              label: "Warden check",
              description:
                "Involuntary delivery check: verbatim 原话 lock against true-user VOICE.jsonl. Empty corpus fails. Does not rewrite quotes.",
              parameters: Type.Object({}),
              async execute() {
                try {
                  const result = check(root);
                  writeLastCheck(root, {
                    exit: result.exit,
                    at: Date.now(),
                    agent: ctx.agentId,
                    fails: result.fails.length,
                  });
                  return toolResult(result);
                } catch (err) {
                  failOpenLog(err.message);
                  return fail(err.message);
                }
              },
            },
            {
              name: "warden_record",
              label: "Warden record",
              description:
                "Record a round against a SPEC R#. done is denied until warden_check exit 0 in this project, with evidence.",
              parameters: Type.Object({
                req: Type.String(),
                status: Type.String(),
                evidence: Type.Optional(Type.String()),
                delivered: Type.Optional(Type.String()),
                why: Type.Optional(Type.String()),
                avoided: Type.Optional(Type.String()),
                covered: Type.Optional(Type.String()),
                missing_half: Type.Optional(Type.String()),
              }),
              async execute(_id, params) {
                try {
                  if (String(params.status) === "done") {
                    const pipe = pipelineStatus({ root });
                    if (pipe.stuck && pipe.stuck.length) {
                      return fail(
                        `done 拒绝：patch_pipeline status 红（${pipe.stuck.join(", ")}）。复制了没检查 / 检查了没替换 ⇒ 不许说做完了。`,
                      );
                    }
                  }
                  const result = record(root, params);
                  if (!result.ok) return fail(result.error);
                  return toolResult(result);
                } catch (err) {
                  failOpenLog(err.message);
                  return fail(err.message);
                }
              },
            },
            {
              name: "warden_present",
              label: "Warden present",
              description: "Hand work to the user. Denied without ledger evidence.",
              parameters: Type.Object({
                summary: Type.String(),
              }),
              async execute(_id, params) {
                try {
                  const g = judgePresent(root);
                  if (g) return fail(g.reason);
                  const pipe = pipelineStatus({ root });
                  if (pipe.stuck && pipe.stuck.length) {
                    return fail(`present 拒绝：pipeline 卡住 ${pipe.stuck.join(", ")}`);
                  }
                  return toolResult({ ok: true, presented: params.summary });
                } catch (err) {
                  failOpenLog(err.message);
                  return fail(err.message);
                }
              },
            },
            {
              name: "warden_results",
              label: "Warden results recon",
              description: "Write a results snapshot into RECON.jsonl (required after done rounds).",
              parameters: Type.Object({
                lastRound: Type.Integer(),
                summary: Type.Optional(Type.String()),
              }),
              async execute(_id, params) {
                try {
                  return toolResult(addResults(root, params));
                } catch (err) {
                  return fail(err.message);
                }
              },
            },
            {
              name: "warden_voice",
              label: "Ingest true-user voice",
              description:
                "Append a true user utterance to VOICE.jsonl (kind=user). Steer/inject text must not use this.",
              parameters: Type.Object({
                text: Type.String(),
                source: Type.Optional(Type.String()),
              }),
              async execute(_id, params) {
                try {
                  return toolResult(addVoice(root, params));
                } catch (err) {
                  return fail(err.message);
                }
              },
            },
            {
              name: "warden_handover",
              label: "Write 交接.md",
              description: "Clear handover debt with a nonempty 交接.md. Zero-byte writes are rejected.",
              parameters: Type.Object({
                note: Type.String(),
              }),
              async execute(_id, params) {
                try {
                  return toolResult(writeHandover(root, params.note));
                } catch (err) {
                  return fail(err.message);
                }
              },
            },
            {
              name: "patch_pipeline",
              label: "Patch pipeline",
              description:
                "R32: begin / dispatch / verify / apply / rollback / status. Exit 1 means stuck, not advice.",
              parameters: Type.Object({
                cmd: Type.String(),
                id: Type.Optional(Type.String()),
                files: Type.Optional(Type.String()),
                by: Type.Optional(Type.String()),
                verdict: Type.Optional(Type.String()),
                evidence: Type.Optional(Type.String()),
              }),
              async execute(_id, params) {
                try {
                  const result = runPipeline({ ...params, root });
                  if (!result.ok) {
                    return {
                      content: [{ type: "text", text: result.error || JSON.stringify(result) }],
                      details: result,
                      isError: true,
                    };
                  }
                  return toolResult(result);
                } catch (err) {
                  failOpenLog(err.message);
                  return fail(err.message);
                }
              },
            },
            {
              name: "warden_brain",
              label: "Brain record",
              description: "Independent review row required before present.",
              parameters: Type.Object({
                artifact: Type.String(),
                verdict: Type.String(),
                issues: Type.Optional(Type.String()),
              }),
              async execute(_id, params) {
                try {
                  return toolResult(addBrain(root, params));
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
        try {
          const decision = beforeToolDecision({
            toolName: event.toolName,
            params: event.params,
            derivedPaths: event.derivedPaths,
            workspaceDir: ctx.workspaceDir,
            agentId: ctx.agentId,
          });
          if (decision?.block) {
            return { block: true, blockReason: decision.blockReason };
          }
        } catch (err) {
          failOpenLog(err.message);
        }
      },
      {
        matcher: [
          "write",
          "edit",
          "apply_patch",
          "exec",
          "occupy",
          "write_unit",
          "commit_unit",
          "warden_record",
          "warden_present",
          "patch_pipeline",
        ],
        priority: 900,
      },
    );

    api.on(
      "after_tool_call",
      (event, ctx) => {
        try {
          const params = { ...(event.params || {}) };
          if (event.toolName === "commit_unit" && params.unit_id && !params.file && !params.path) {
            const f = occupancyFileForUnit(params.unit_id);
            if (f) params.file = f;
          }
          afterToolObserve({
            toolName: event.toolName,
            params,
            derivedPaths: event.derivedPaths,
            workspaceDir: ctx.workspaceDir,
            isError: Boolean(event.isError),
          });
          if (event.toolName === "commit_unit" && !event.isError) {
            maybeSteer({
              root: ctx.workspaceDir,
              sessionKey: ctx.sessionKey || ctx.agentId || "main",
              inject: (text) => {
                try {
                  api.runtime?.channel?.();
                } catch {
                  /* inject is done by proof via chat.inject */
                }
                fs.mkdirSync(path.join(ctx.workspaceDir, ".warden"), { recursive: true });
                fs.writeFileSync(path.join(ctx.workspaceDir, ".warden", "KEEP-GOING.txt"), text);
              },
            });
          }
        } catch (err) {
          failOpenLog(err.message);
        }
      },
      { matcher: ["commit_unit", "read", "occupy", "write_unit"], priority: 900 },
    );

    api.registerHttpRoute({
      path: "/warden",
      auth: "plugin",
      match: "prefix",
      handler: async (req, res) => {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        const root = "/agent/sand/shared-workspace";
        if (url.pathname === "/warden" || url.pathname === "/warden/") {
          res.statusCode = 200;
          res.setHeader("content-type", "text/html; charset=utf-8");
          res.end(viewerHtml);
          return true;
        }
        if (url.pathname === "/warden/status") {
          let checkResult = null;
          let pipe = null;
          try {
            checkResult = check(root);
          } catch (err) {
            checkResult = { ok: false, error: err.message };
          }
          try {
            pipe = pipelineStatus({ root });
          } catch (err) {
            pipe = { ok: false, error: err.message };
          }
          const specFile = path.join(root, ".warden", "SPEC.md");
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              specText: fs.existsSync(specFile) ? fs.readFileSync(specFile, "utf8") : "",
              spec: loadSpec(root),
              check: checkResult,
              pipeline: pipe,
              handover: snapshotHandover(root),
              protocol: protocolIntact(root),
              protocolHash: protocolHash(PROTOCOL_TEXT),
            }),
          );
          return true;
        }
        return false;
      },
    });

    api.registerGatewayMethod(
      "warden.status",
      async () => {
        const root = "/agent/sand/shared-workspace";
        return {
          check: check(root),
          pipeline: pipelineStatus({ root }),
          handover: snapshotHandover(root),
          protocol: protocolIntact(root),
        };
      },
      { scope: "operator.read" },
    );

    void isDoneClaim;
    void isGateFile;
    void resolveMaybe;
    void markDirty;
  },
});
