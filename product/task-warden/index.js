// task-warden 插件入口（薄注册层）。所有裁决在 ./kernel（工序内核），钩子/工具适配在 ./adapter.js。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { createAdapter } from "./adapter.js";
import { Denied, KERNEL_VERSION } from "./kernel/util.js";
import { failOpenLog, snapshotHandover } from "./handover.js";
import { MUTATING_TOOLS } from "./kernel/policy.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const REQUIRED = ["index.js", "adapter.js", "handover.js", "openclaw.plugin.json", "kernel/kernel.js", "kernel/interlock.js", "kernel/reconcile.js", "kernel/profiles.js", "kernel/collab.js", "kernel/lines.js"];
for (const f of REQUIRED) {
  if (!fs.existsSync(path.join(here, f))) throw new Error("task-warden boot fail: missing required module " + f);
}
const viewerHtml = fs.existsSync(path.join(here, "viewer.html")) ? fs.readFileSync(path.join(here, "viewer.html"), "utf8") : "<h1>task-warden</h1>";

// 不用顶层 await（OpenClaw 用 require() 装载插件，ESM 顶层 await 会让整个插件装载失败）
let rosterMod = null;
import("../roles/roster.js")
  .then((m) => {
    rosterMod = m;
  })
  .catch(() => {
    rosterMod = null;
  });
let formsMod = null;
import("../roles/forms.js")
  .then((m) => {
    formsMod = m;
  })
  .catch(() => {
    formsMod = null;
  });
const forms = {
  current() {
    if (!formsMod) return null;
    const f = formsMod.loadForms();
    const text = formsMod.formPromptText(f, { reason: "briefing", includeExtras: false });
    return { hash: formsMod.contentHash(f), text };
  },
};
const roster = { bySession: (key) => (rosterMod && typeof rosterMod.bySession === "function" ? rosterMod.bySession(key) : null) };

const productDir = path.resolve(here, "..");
const adapter = createAdapter({
  pluginRoots: [productDir],
  roster,
  forms,
  log: (m) => failOpenLog(m),
});

function ok(details) {
  return { content: [{ type: "text", text: typeof details?.text === "string" ? details.text : JSON.stringify(details, null, 2) }], details };
}
function fail(err) {
  const msg = err instanceof Denied ? err.reasons.join("\n") + (err.nextActions?.length ? "\n可照抄：" + err.nextActions.join(" ｜ ") : "") : String(err?.message || err);
  return { content: [{ type: "text", text: msg }], details: { ok: false, code: err?.code, error: msg }, isError: true };
}

const S = Type.String;
const O = (x) => Type.Optional(x);
const ANY = Type.Any;
const TOOL_DEFS = [
  ["warden_check", "工序内核对账：原话认领 / 需求 BOM / 工单 / 检具 / 交接，一张对账单（只读）", Type.Object({})],
  ["warden_claim", "认领用户原话：逐字摘句 → 需求 / 非要求 / 已答过 / 撤回 / 采纳AI提案 / 待定（待定不拦开发，交付前要定）", Type.Object({ claims: Type.Array(Type.Object({ vid: S(), quote: O(S()), kind: S(), ref: O(S()), why: O(S()), occurrence: O(Type.Integer()) })) })],
  ["warden_require", "需求立项（cmd=propose）或变更单（cmd=amend，需要更新的用户原话为依据）", Type.Object({ cmd: O(S()), rid: O(S()), title: O(S()), quotes: O(Type.Array(Type.Object({ vid: S(), quote: O(S()) }))), must: O(ANY()), mustNot: O(ANY()), items: O(ANY()), acceptance: O(ANY()), changes: O(ANY()), basis: O(S()), basisQuote: O(S()) })],
  ["warden_record", "推进需求状态：done（需检具绿灯+证据）/ partial（写缺哪半）/ blocked（写原因）/ in_progress", Type.Object({ rid: O(S()), req: O(S()), status: S(), evidence: O(S()), covered: O(S()), avoided: O(S()), artifacts: O(S()), missing_half: O(S()), why: O(S()), delivered: O(S()) })],
  ["verify_run", "运行登记过的检具（宿主执行，结果入账；手填证据无效）", Type.Object({ check: S(), files: O(S()) })],
  ["warden_review", "独立审查工单（作者不能审自己的；accept 必须逐个引用 hunk id）", Type.Object({ wid: S(), verdict: S(), findings: O(S()), hunks: O(S()), role: O(S()) })],
  ["patch_pipeline", "工单流水线：begin / submit / diff / verify / apply / rollback / abandon / status", Type.Object({ cmd: S(), wid: O(S()), id: O(S()), files: O(S()), rids: O(S()), req: O(S()), why: O(S()) })],
  ["warden_present", "交付给用户：对账单有阻断项 / 话术与对账不符 / 交接未写 ⇒ 拒；诚实部分交付放行", Type.Object({ summary: S(), extras: O(Type.Array(S())) })],
  ["warden_handover", "写交接（0 字节不算）", Type.Object({ note: S() })],
  ["warden_brief", "读取本窗口长期身份 / 注意事项 / 长期需求简报全文（并记为已送达）", Type.Object({})],
  ["warden_voice", "（已停用）原话由宿主自动捕获", Type.Object({ text: O(S()) })],
];

export default definePluginEntry({
  id: "task-warden",
  name: "Task warden",
  description: "Sansan 工序内核 " + KERNEL_VERSION + "：原话认领、需求 BOM、工单首件检验、联锁、对账、长期身份简报。",
  register(api) {
    api.registerTool(
      {
        contextVersion: 2,
        create(ctx) {
          return TOOL_DEFS.map(([name, description, parameters]) => ({
            name,
            label: name,
            description,
            parameters,
            async execute(_id, params) {
              try {
                return ok(await adapter.runTool(name, params, ctx));
              } catch (err) {
                return fail(err);
              }
            },
          }));
        },
      },
      { optional: false },
    );

    api.on(
      "before_tool_call",
      (event, ctx) => {
        const d = adapter.beforeTool(event, ctx);
        if (d?.block) return { block: true, blockReason: d.blockReason };
        return undefined;
      },
      { matcher: [...MUTATING_TOOLS], priority: 900 },
    );

    api.on("after_tool_call", (event, ctx) => adapter.afterTool(event, ctx), { matcher: [...MUTATING_TOOLS], priority: 900 });

    api.on("before_prompt_build", (event, ctx) => {
      try {
        return adapter.beforePrompt(event, ctx);
      } catch (err) {
        failOpenLog("before_prompt_build: " + (err?.message || err));
        return { appendContext: "【Sansan 工序内核异常】" + (err?.message || err) + "——写入类工具将被拦截（fail-closed），请告知用户。" };
      }
    });
    api.on("session_start", (event, ctx) => adapter.onSessionStart(event, ctx));
    api.on("after_compaction", (event, ctx) => adapter.onCompaction(event, ctx));

    api.registerHttpRoute({
      path: "/warden",
      auth: "plugin",
      match: "prefix",
      handler: async (req, res) => {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        if (url.pathname === "/warden" || url.pathname === "/warden/") {
          res.statusCode = 200;
          res.setHeader("content-type", "text/html; charset=utf-8");
          res.end(viewerHtml);
          return true;
        }
        if (url.pathname === "/warden/status") {
          let body;
          try {
            const root = url.searchParams.get("root") || undefined;
            body = adapter.operator["warden.status"]({ root });
          } catch (err) {
            body = { ok: false, error: err.message };
          }
          res.statusCode = 200;
          res.setHeader("content-type", "application/json; charset=utf-8");
          res.end(JSON.stringify(body));
          return true;
        }
        return false;
      },
    });

    for (const [name, fn] of Object.entries(adapter.operator)) {
      const readOnly = name === "warden.status" || name.endsWith(".get") || name.endsWith(".preview");
      api.registerGatewayMethod(name, async ({ params } = {}) => fn(params || {}), { scope: readOnly ? "operator.read" : "operator.write" });
    }
    void snapshotHandover;
  },
});
