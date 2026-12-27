import { Type } from "typebox";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { createCollabClient } from "./client.js";

function toolResult(details) {
  return {
    content: [{ type: "text", text: JSON.stringify(details, null, 2) }],
    details,
  };
}

function fail(err) {
  const message = (err && err.message) || String(err);
  const details = {
    ok: false,
    code: (err && err.code) || "collab.error",
    error: message,
    ...(err && err.status ? { status: err.status } : {}),
  };
  return {
    content: [{ type: "text", text: `${details.code}: ${message}` }],
    details,
    isError: true,
  };
}

export default definePluginEntry({
  id: "sansan-collab-bus",
  name: "Sansan collab bus",
  description: "AI-to-AI peer bus for OpenClaw agents and subagents: DM, rooms, inbox, coordinator fallback.",
  register(api) {
    const client = createCollabClient();
    let hbTimer = null;
    const ensureTimer = () => {
      if (hbTimer) return;
      hbTimer = setInterval(() => {
        client.heartbeatAll().catch(() => {});
      }, 15000);
      if (typeof hbTimer.unref === "function") hbTimer.unref();
    };

    api.registerTool(
      {
        contextVersion: 2,
        create(ctx) {
          ensureTimer();
          return [
            {
              name: "collab_peers",
              label: "Collaboration peers",
              description:
                "查看同一 Sansan 协作总线上的所有 AI（OpenCode/Hermes/DeepSeek Harness/Claude/Codex、MCP 会话、内部总调度/研究员/写作者/审查与子代理）的在线状态、群聊和未读数。要找人协作或问下一步任务先调用。",
              parameters: Type.Object({}),
              async execute() {
                try {
                  return toolResult(await client.peers(ctx));
                } catch (err) {
                  return fail(err);
                }
              },
            },
            {
              name: "collab_send",
              label: "Send to peer or room",
              description:
                "给另一个 AI 单聊（to：peer id/名称，或 \"coordinator\" 找总调度）或群聊（room：id/名称），二选一。回复别人时把对方 message id 或 request id 放进 reply_to。提问设 expects_reply:true 并带 wait_ms（≤30000）可直接等；目标离线或超时（timeout_ms 默认 60000）且 fallback 未关闭时，总线自动发协作兜底给总调度。",
              parameters: Type.Object({
                to: Type.Optional(Type.String({ description: "peer id / name / agentKey, or coordinator" })),
                room: Type.Optional(Type.String({ description: "room id or name; mutually exclusive with to" })),
                text: Type.String({ description: "message text" }),
                expects_reply: Type.Optional(Type.Boolean({ description: "ask and wait for reply" })),
                wait_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 30000 })),
                timeout_ms: Type.Optional(Type.Integer({ minimum: 100, maximum: 600000 })),
                reply_to: Type.Optional(Type.String({ description: "message id or request id (req-xxx)" })),
                fallback: Type.Optional(Type.Boolean({ description: "notify coordinator on offline/timeout; default true" })),
              }),
              async execute(_id, params) {
                try {
                  return toolResult(await client.send(ctx, params || {}));
                } catch (err) {
                  return fail(err);
                }
              },
            },
            {
              name: "collab_inbox",
              label: "Collaboration inbox",
              description: "读取协作总线发给你的消息（单聊、群聊、总调度兜底/回复）并推进游标；peek:true 只预览不推进。",
              parameters: Type.Object({
                after: Type.Optional(Type.Integer({ minimum: 0 })),
                peek: Type.Optional(Type.Boolean()),
                limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
              }),
              async execute(_id, params) {
                try {
                  return toolResult(await client.inbox(ctx, params || {}));
                } catch (err) {
                  return fail(err);
                }
              },
            },
            {
              name: "collab_rooms",
              label: "Collaboration rooms",
              description: "群聊管理：list | create | join | invite | leave | members。create 自动加入创建者并拉入 members；join 加入开放群聊；invite 需已在群内。",
              parameters: Type.Object({
                action: Type.String({ description: "list | create | join | invite | leave | members" }),
                room_id: Type.Optional(Type.String()),
                room: Type.Optional(Type.String()),
                name: Type.Optional(Type.String()),
                purpose: Type.Optional(Type.String()),
                members: Type.Optional(Type.Array(Type.String())),
                member: Type.Optional(Type.String()),
                open: Type.Optional(Type.Boolean()),
              }),
              async execute(_id, params) {
                try {
                  return toolResult(await client.rooms(ctx, params || {}));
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

    api.on("session_start", (event, ctx) => {
      try {
        const c = Object.assign({}, ctx || {}, {
          sessionKey: (ctx && ctx.sessionKey) || (event && event.sessionKey),
          agentId: (ctx && ctx.agentId) || (event && event.agentId),
        });
        ensureTimer();
        client.ensure(c).catch(() => {});
      } catch {
        /* never break session start */
      }
    });

    api.on("subagent_spawned", (event, ctx) => {
      try {
        const childKey = event && event.childSessionKey;
        if (!childKey) return;
        ensureTimer();
        const c = {
          sessionKey: childKey,
          agentId: (event && event.agentId) || "",
          label: (event && event.label) || "",
          parentSessionKey: (ctx && (ctx.requesterSessionKey || ctx.sessionKey)) || "",
        };
        client.ensure(c).catch(() => {});
      } catch {
        /* fail-open */
      }
    });

    api.on("before_prompt_build", (_event, ctx) => {
      try {
        return { appendContext: client.beforePrompt(ctx) };
      } catch {
        return {};
      }
    });
  },
});
