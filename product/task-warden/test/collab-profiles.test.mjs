import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "sansan-collab-"));
const stateDir = path.join(base, "state");
process.env.OPENCLAW_STATE_DIR = stateDir;
const occ = await import("../../occupancy/occupancy-service.js");
const { createCollab, Profiles, interlock, Kernel } = await import("../kernel/index.js");

const HUMAN = { kind: "human", sessionKey: "human" };
const SRC = "function a() {\n  return 1;\n}\n\nfunction b() {\n  return 2;\n}\n";
let n = 0;
function setup() {
  const root = path.join(base, "p" + ++n);
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.writeFileSync(path.join(root, "m.js"), SRC);
  const collab = createCollab({ stateDir, resolveRoot: () => root, occupancy: occ });
  return { root, collab, file: path.join(root, "m.js"), read: () => fs.readFileSync(path.join(root, "m.js"), "utf8") };
}
const call = (c, agentId, action, body = {}) => c.handle({ agentId, action, body });

async function editCycle(s, agentId, anchor, content, extra = {}) {
  const o = await call(s.collab, agentId, "occupy", { file: "m.js", start_anchor: anchor, ...extra });
  if (o.status !== 200) return o;
  await call(s.collab, agentId, "write", { unit_id: o.body.unit_id, content, ...extra });
  return call(s.collab, agentId, "commit", { unit_id: o.body.unit_id, ...extra });
}

test("外部 AI 默认只守并行规则：有未认领的原话也能 occupy/write/commit（不过 Sansan 闸门）", async () => {
  const s = setup();
  s.collab.captureExternalVoice({ agentId: "hermes", text: "把 a 改成返回 10，顺便加日志", root: s.root });
  assert.equal(s.collab.isEnforced("hermes"), false, "默认不强制");
  const r = await editCycle(s, "hermes", "function a() {", "function a() {\n  return 10;\n}");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(s.read().includes("return 10;"));
});

test("勾选「遵守 Sansan 约定」⇒ 接口层真拦（claims.unsettled 403）；取消勾选 ⇒ 立即放行（热切换，持久化）", async () => {
  const s = setup();
  s.collab.captureExternalVoice({ agentId: "opencode", text: "把 b 改成返回 20，别动 a", root: s.root });
  assert.throws(() => s.collab.setEnforce({ agentId: "opencode", enforce: false }, { kind: "model", sessionKey: "ext:opencode" }), /只能由用户/);
  s.collab.setEnforce({ agentId: "opencode", enforce: true }, HUMAN);
  const blocked = await editCycle(s, "opencode", "function b() {", "function b() {\n  return 20;\n}");
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.code, "claims.unsettled");
  assert.ok(!s.read().includes("return 20;"), "被拦时文件不能变");
  // 换一个新进程视角：重新 createCollab 读到持久化开关
  const again = createCollab({ stateDir, resolveRoot: () => s.root, occupancy: occ });
  assert.equal(again.isEnforced("opencode"), true);
  s.collab.setEnforce({ agentId: "opencode", enforce: false }, HUMAN);
  const unit = Object.values(occ.snapshot().units).find((u) => u.agent === "ext:opencode" && u.status === "occupied");
  const ok = await call(s.collab, "opencode", "commit", { unit_id: unit.unit_id });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.ok(s.read().includes("return 20;"));
});

test("全局默认 + 单个覆写：全局开 ⇒ 未覆写的 AI 被拦，覆写为关的 AI 放行；清除覆写回到全局", async () => {
  const s = setup();
  s.collab.setEnforce({ defaultEnforce: true }, HUMAN);
  s.collab.setEnforce({ agentId: "grokbot", enforce: false }, HUMAN);
  for (const id of ["hermes2", "grokbot"]) s.collab.captureExternalVoice({ agentId: id, text: "改一下函数 a 的返回值", root: s.root });
  const h = await editCycle(s, "hermes2", "function a() {", "function a() {\n  return 7;\n}");
  assert.equal(h.status, 403);
  const g = await editCycle(s, "grokbot", "function b() {", "function b() {\n  return 8;\n}");
  assert.equal(g.status, 200, JSON.stringify(g.body));
  s.collab.setEnforce({ agentId: "grokbot", enforce: null }, HUMAN);
  assert.equal(s.collab.isEnforced("grokbot"), true);
  s.collab.setEnforce({ defaultEnforce: false }, HUMAN);
});

test("关闭约束时并行底线仍在：写闸文件 403；并行时封板行数守恒", async () => {
  const s = setup();
  fs.mkdirSync(path.join(s.root, ".warden"), { recursive: true });
  fs.writeFileSync(path.join(s.root, ".warden", "x.js"), "function z() {\n}\n");
  const g = await call(s.collab, "hermes", "occupy", { file: ".warden/x.js", start_anchor: "function z() {" });
  assert.equal(g.status, 403);
  const before = s.read().split("\n").length;
  const oa = await call(s.collab, "hermes", "occupy", { file: "m.js", start_anchor: "function a() {" });
  const ob = await call(s.collab, "opencode", "occupy", { file: "m.js", start_anchor: "function b() {" });
  await call(s.collab, "hermes", "write", { unit_id: oa.body.unit_id, content: "function a() { return 5; }" });
  const sealed = await call(s.collab, "hermes", "seal", { unit_id: oa.body.unit_id, handover_to: "ext:opencode" });
  assert.equal(sealed.status, 200, JSON.stringify(sealed.body));
  assert.equal(s.read().split("\n").length, before);
  const tk = await call(s.collab, "opencode", "takeover", { unit_id: oa.body.unit_id });
  assert.equal(tk.status, 200, JSON.stringify(tk.body));
  await call(s.collab, "opencode", "commit", { unit_id: ob.body.unit_id });
});

test("长期身份/注意事项/需求：外部 AI 拉 context 拿到最新版；用户一改，下一次写动作 409 并带回新内容；带新 rev 重试放行", async () => {
  const s = setup();
  const p = s.collab.profiles(s.root);
  assert.throws(() => p.setProfile({ target: "ext:hermes", role: "x" }, { kind: "model" }), /只能由用户/);
  p.setProfile({ target: "ext:hermes", name: "Hermes", role: "后端审查员", duty: "只改 server/ 下的文件" }, HUMAN);
  p.upsertStanding({ text: "全部界面文字必须中文", why: "用户三个月前定的" }, HUMAN);
  const c1 = await call(s.collab, "hermes", "context");
  assert.equal(c1.status, 200);
  assert.match(c1.body.briefing.text, /后端审查员/);
  assert.match(c1.body.briefing.text, /全部界面文字必须中文/);
  const rev1 = c1.body.briefing.rev;
  const ok = await call(s.collab, "hermes", "occupy", { file: "m.js", start_anchor: "function a() {", briefingRev: rev1 });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  p.upsertNote({ target: "ext:*", text: "不要动 m.js 里的 b()" }, HUMAN);
  const stale = await call(s.collab, "hermes", "write", { unit_id: ok.body.unit_id, content: "function a() {\n  return 9;\n}", briefingRev: rev1 });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "briefing.stale");
  assert.match(stale.body.briefing.text, /不要动 m\.js 里的 b\(\)/);
  assert.ok(stale.body.briefing.changes.some((c) => c.what.includes("不要动")), "带最新变更摘要");
  const rev2 = stale.body.briefing.rev;
  assert.notEqual(rev2, rev1);
  const w = await call(s.collab, "hermes", "write", { unit_id: ok.body.unit_id, content: "function a() {\n  return 9;\n}", briefingRev: rev2 });
  assert.equal(w.status, 200, JSON.stringify(w.body));
  const other = await call(s.collab, "opencode", "context");
  assert.match(other.body.briefing.text, /不要动 m\.js 里的 b\(\)/, "ext:* 注意事项送达所有外部 AI");
  assert.doesNotMatch(other.body.briefing.text, /后端审查员/, "身份只给指定的 AI");
});

test("内部窗口：新窗口首个写动作被拦并送达简报；压缩后再拦一次；用户改需求立即失配；需求账本变更也触发重发", () => {
  const s = setup();
  const k = new Kernel({ root: s.root, stateDir });
  const p = new Profiles({ stateDir, root: s.root });
  p.setProfile({ target: "agent:main:*", role: "主窗口总调度" }, HUMAN);
  p.upsertStanding({ text: "长任务：SandVoid 内核不许引入外部 3D 引擎" }, HUMAN);
  const W = "agent:main:W7";
  const go = () => interlock(k, { toolName: "write_unit", params: {}, paths: [s.file], sessionKey: W, profiles: p });
  const r1 = go();
  assert.equal(r1?.code, "briefing.stale", "新窗口：没送达过就不能动手");
  assert.match(r1.blockReason, /不许引入外部 3D 引擎/);
  assert.match(r1.blockReason, /主窗口总调度/);
  assert.equal(go(), null, "拦截消息即送达，重试放行");
  p.reset(W, "after_compaction");
  const r2 = go();
  assert.equal(r2?.code, "briefing.stale", "压缩后必须重发");
  assert.equal(go(), null);
  const ed = p.upsertStanding({ id: "L1", text: "长任务：SandVoid 内核不许引入外部 3D 引擎，渲染层可以用 WebGPU" }, HUMAN);
  assert.ok(ed);
  const r3 = go();
  assert.match(r3.blockReason, /渲染层可以用 WebGPU/, "修改立即生效");
  assert.match(r3.blockReason, /长期需求 L1 改为/);
  assert.equal(go(), null);
  k.captureVoice({ sessionKey: W, text: "做一个保存按钮" }, { kind: "host" });
  k.propose({ rid: "R1", title: "保存按钮", quotes: [{ vid: "V1", quote: "做一个保存按钮" }], must: ["有保存按钮"], acceptance: ["human"] }, { kind: "model", sessionKey: W });
  assert.equal(go(), null, "自己刚立的需求不让自己失配（不二极管）");
  const W8 = "agent:main:W8";
  k.captureVoice({ sessionKey: W8, text: "再加一个导出按钮" }, { kind: "host" });
  k.propose({ rid: "R2", title: "导出按钮", quotes: [{ vid: "V2", quote: "再加一个导出按钮" }], must: ["有导出按钮"], acceptance: ["human"] }, { kind: "model", sessionKey: W8 });
  const r4 = go();
  assert.equal(r4?.code, "briefing.stale", "别的窗口改了需求账本 ⇒ rev 变化 ⇒ 重新送达");
  assert.match(r4.blockReason, /R2 v1/);
  const other = interlock(k, { toolName: "read", params: {}, paths: [], sessionKey: W, profiles: p });
  assert.equal(other, null, "只读不拦");
});
