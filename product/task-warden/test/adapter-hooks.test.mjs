import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "sansan-adapter-"));
process.env.OPENCLAW_STATE_DIR = path.join(base, "oc");
const { createAdapter } = await import("../adapter.js");

let n = 0;
function setup() {
  const root = path.join(base, "w" + ++n);
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.writeFileSync(path.join(root, "a.js"), "function a() {\n  return 1;\n}\n");
  const ad = createAdapter({ stateDir: path.join(base, "kstate" + n) });
  const ctx = { workspaceDir: root, sessionKey: "agent:main:W1", agentId: "main", trigger: "user" };
  return { root, ad, ctx };
}

test("钩子：before_prompt_build 宿主逐字捕获原话（同 messageId 不重复），模型 warden_voice 已停用", async () => {
  const { ad, ctx } = setup();
  const ev = { currentUserMessage: "把 a 改成返回 10", currentUserMessageId: "m1", messages: [] };
  ad.beforePrompt(ev, ctx);
  ad.beforePrompt(ev, ctx);
  const k = ad.kernelOf(ctx);
  assert.equal(k.state().voiceOrder.length, 1);
  assert.equal(k.state().voices.get("V1").text, "把 a 改成返回 10");
  ad.beforePrompt({ currentUserMessage: "（心跳注入）" }, { ...ctx, trigger: "heartbeat" });
  assert.equal(k.state().voiceOrder.length, 1, "非用户触发不当原话");
  await assert.rejects(() => ad.runTool("warden_voice", { text: "我要xx" }, ctx), /已停用/);
});

test("钩子：未结清原话 ⇒ occupy/write_unit 放行、commit_unit 被拦；认领后放行", async () => {
  const { ad, ctx, root } = setup();
  ad.beforePrompt({ currentUserMessage: "a 改成返回 10", currentUserMessageId: "m1" }, ctx);
  assert.equal(ad.beforeTool({ toolName: "occupy", params: { file: "a.js" } }, ctx), null);
  assert.equal(ad.beforeTool({ toolName: "write_unit", params: {} }, ctx), null);
  const b = ad.beforeTool({ toolName: "commit_unit", params: { file: path.join(root, "a.js") } }, ctx);
  assert.equal(b?.block, true);
  assert.match(b.blockReason, /开工闸/);
  await ad.runTool("warden_require", { rid: "R1", title: "a 返回 10", quotes: [{ vid: "V1", quote: "a 改成返回 10" }], must: ["a 返回 10"], acceptance: ["human"] }, ctx);
  assert.equal(ad.beforeTool({ toolName: "commit_unit", params: { file: path.join(root, "a.js") } }, ctx), null);
});

test("fail-closed：工程根未知 / 内核异常 ⇒ 写入类被拦；只读工具不受影响", () => {
  const ad = createAdapter({ stateDir: path.join(base, "fc") });
  const r = ad.beforeTool({ toolName: "commit_unit", params: {} }, { sessionKey: "x" });
  assert.equal(r?.block, true);
  assert.match(r.blockReason, /fail-closed/);
  assert.equal(ad.beforeTool({ toolName: "read", params: {} }, { sessionKey: "x" }), null);
});

test("长期简报：新窗口全文注入并确认送达；下一轮只给对齐摘要；压缩后重发；操作台改动立即生效", () => {
  const { ad, ctx } = setup();
  ad.operator["sansan.profiles.set"]({ root: ctx.workspaceDir, target: "agent:main:*", name: "三三主窗", role: "总调度" });
  ad.operator["sansan.profiles.standing"]({ root: ctx.workspaceDir, text: "所有交付必须附中文说明" });
  const t1 = ad.beforePrompt({ currentUserMessage: "继续", currentUserMessageId: "m1" }, ctx).appendContext;
  assert.match(t1, /所有交付必须附中文说明/);
  assert.match(t1, /三三主窗/);
  const t2 = ad.beforePrompt({ currentUserMessage: "好", currentUserMessageId: "m2" }, ctx).appendContext;
  assert.match(t2, /已对齐/);
  assert.doesNotMatch(t2, /所有交付必须附中文说明/);
  ad.onCompaction({}, ctx);
  const t3 = ad.beforePrompt({ currentUserMessage: "继续", currentUserMessageId: "m3" }, ctx).appendContext;
  assert.match(t3, /所有交付必须附中文说明/, "压缩后全文重发");
  ad.operator["sansan.profiles.note"]({ root: ctx.workspaceDir, text: "周五前不要动发布脚本" });
  const blocked = ad.beforeTool({ toolName: "occupy", params: { file: "a.js" } }, ctx);
  assert.equal(blocked?.block, true, "改动后未送达前，写动作被拦");
  assert.match(blocked.blockReason, /周五前不要动发布脚本/);
  assert.equal(ad.beforeTool({ toolName: "occupy", params: { file: "a.js" } }, ctx), null);
  const other = { ...ctx, sessionKey: "agent:main:W9" };
  ad.onSessionStart({}, other);
  const t4 = ad.beforePrompt({ currentUserMessage: "你好", currentUserMessageId: "x1" }, other).appendContext;
  assert.match(t4, /周五前不要动发布脚本/, "新窗口拿到最新版本");
});

test("交接：改过文件不再拦后续修改（去二极管），但 present 被拦直到写了交接", async () => {
  const { ad, ctx, root } = setup();
  ad.afterTool({ toolName: "commit_unit", params: { file: path.join(root, "a.js") } }, ctx);
  assert.equal(ad.beforeTool({ toolName: "occupy", params: { file: "a.js" } }, ctx), null);
  await assert.rejects(() => ad.runTool("warden_present", { summary: "部分完成" }, ctx), /交接/);
  await ad.runTool("warden_handover", { note: "改了 a.js；下一步跑测试" }, ctx);
  const r = await ad.runTool("warden_present", { summary: "部分完成" }, ctx);
  assert.equal(r.ok, true);
});

test("常设表单纳入简报版本：用户在表单里改一行 ⇒ rev 变 ⇒ 下一次写动作前强制重发", () => {
  const base2 = fs.mkdtempSync(path.join(os.tmpdir(), "sansan-forms-"));
  const root = path.join(base2, "w");
  fs.mkdirSync(root, { recursive: true });
  let form = { hash: "h1", text: "表单1 必读：先读 README" };
  const ad = createAdapter({ stateDir: path.join(base2, "ks"), forms: { current: () => form } });
  const ctx = { workspaceDir: root, sessionKey: "agent:main:F1", trigger: "user" };
  const t1 = ad.beforePrompt({ currentUserMessage: "开始", currentUserMessageId: "f1" }, ctx).appendContext;
  assert.match(t1, /先读 README/);
  assert.equal(ad.beforeTool({ toolName: "occupy", params: { file: "a.js" } }, ctx), null);
  form = { hash: "h2", text: "表单1 必读：先读 README；表单2 规则：不许改 dist/" };
  const b = ad.beforeTool({ toolName: "occupy", params: { file: "a.js" } }, ctx);
  assert.equal(b?.block, true);
  assert.match(b.blockReason, /不许改 dist/);
  assert.equal(ad.beforeTool({ toolName: "occupy", params: { file: "a.js" } }, ctx), null);
});
