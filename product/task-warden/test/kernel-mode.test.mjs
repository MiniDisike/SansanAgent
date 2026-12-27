import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sandbox, said, HUMAN, A, throwsCode, rejectsCode } from "./helpers.mjs";
import { interlock, Profiles } from "../kernel/index.js";
import { loadPolicy, policyPath } from "../kernel/policy.js";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "sansan-mode-adapter-"));
process.env.OPENCLAW_STATE_DIR = path.join(base, "oc");
const { createAdapter } = await import("../adapter.js");

test("默认 pipeline：没有 policy.json 时 loadPolicy / kernel.mode() 都是 pipeline，原话闸照常", () => {
  const s = sandbox("mode-default");
  assert.equal(loadPolicy(s.stateDir).mode, "pipeline");
  assert.equal(s.k.mode(), "pipeline");
  said(s.k, "加一个导出按钮");
  const r = interlock(s.k, { toolName: "write", params: {}, paths: [s.file("a.js")], sessionKey: A.sessionKey });
  assert.equal(r?.code, "claims.unsettled");
});

test("人类切换 chat：写 stateDir/policy.json（保留 tier），记 mode.set，热读生效", () => {
  const s = sandbox("mode-human");
  fs.mkdirSync(s.stateDir, { recursive: true });
  fs.writeFileSync(policyPath(s.stateDir), JSON.stringify({ tier: "readonly" }));
  assert.equal(loadPolicy(s.stateDir).mode, "pipeline", "旧 policy.json 没有 mode 字段时按 pipeline");
  assert.deepEqual(s.k.setMode("chat", HUMAN), { ok: true, mode: "chat" });
  assert.equal(s.k.mode(), "chat");
  const saved = JSON.parse(fs.readFileSync(policyPath(s.stateDir), "utf8"));
  assert.equal(saved.mode, "chat");
  assert.equal(saved.tier, "readonly");
  assert.equal(fs.existsSync(path.join(s.root, ".warden", "policy.json")), false);
  assert.ok(s.k.journal.records().some((x) => x.type === "mode.set" && x.data.mode === "chat" && x.actor.kind === "human"));
  fs.writeFileSync(policyPath(s.stateDir), JSON.stringify({ tier: "workspace", mode: "pipeline" }));
  assert.equal(s.k.mode(), "pipeline", "每次调用重新读取，不吃缓存");
});

test("模型不能切换：actor.kind=model 被拒，模式与 policy.json 不变", () => {
  const s = sandbox("mode-model");
  throwsCode(() => s.k.setMode("chat", A), "mode.human");
  assert.equal(s.k.mode(), "pipeline");
  assert.equal(fs.existsSync(policyPath(s.stateDir)), false);
  throwsCode(() => s.k.setMode("bogus", HUMAN), "mode.invalid");
});

test("chat 联锁：跳过原话认领、简报对齐与合流锁", () => {
  const s = sandbox("mode-chat-skip", { files: { "a.js": "x\n" } });
  said(s.k, "把按钮改成蓝色");
  const L = (extra = {}) => interlock(s.k, { toolName: "write", params: {}, paths: [s.file("a.js")], sessionKey: A.sessionKey, ...extra });
  assert.equal(L()?.code, "claims.unsettled");
  s.k.setMode("chat", HUMAN);
  assert.equal(L(), null, "chat 不再要求原话结清");

  const p = new Profiles({ stateDir: s.stateDir, root: s.root });
  p.setProfile({ target: "agent:main:*", role: "主窗" }, HUMAN);
  s.k.setMode("pipeline", HUMAN);
  assert.equal(L({ profiles: p })?.code, "briefing.stale");
  s.k.setMode("chat", HUMAN);
  assert.equal(L({ profiles: p }), null, "chat 不再要求简报对齐");

  fs.writeFileSync(path.join(s.root, ".warden", "kernel", "MERGE.json"), JSON.stringify({ wid: "W9", phase: "verify", until: Date.now() + 60000, files: [s.file("a.js")] }));
  s.k.setMode("pipeline", HUMAN);
  assert.equal(L()?.code, "merge.locked");
  s.k.setMode("chat", HUMAN);
  assert.equal(L(), null, "chat 不再受合流锁限制");
});

test("chat 联锁仍拦：闸文件、策略档位、账本断链", () => {
  const s = sandbox("mode-chat-keep", { files: { "a.js": "x\n" } });
  s.k.setMode("chat", HUMAN);
  const L = (toolName, params, paths = []) => interlock(s.k, { toolName, params, paths, sessionKey: A.sessionKey });
  assert.equal(L("write", {}, [path.join(s.root, ".warden", "SPEC.md")])?.code, "gate.file");
  assert.equal(L("exec", { command: "node -e \"require('fs').writeFileSync('.warden/kernel/JOURNAL.jsonl','')\"" })?.code, "gate.exec");
  fs.writeFileSync(policyPath(s.stateDir), JSON.stringify({ tier: "full", mode: "chat" }));
  assert.equal(L("write", {}, [path.join(s.stateDir, "policy.json")])?.code, "gate.file");
  fs.writeFileSync(policyPath(s.stateDir), JSON.stringify({ tier: "readonly", mode: "chat" }));
  assert.equal(L("write", {}, [s.file("a.js")])?.code, "policy.readonly");

  fs.writeFileSync(policyPath(s.stateDir), JSON.stringify({ tier: "workspace", mode: "chat" }));
  said(s.k, "随手记一句");
  const jf = path.join(s.root, ".warden", "kernel", "JOURNAL.jsonl");
  const lines = fs.readFileSync(jf, "utf8").trim().split("\n");
  const rec = JSON.parse(lines[lines.length - 1]);
  rec.data.text = "被改写";
  lines[lines.length - 1] = JSON.stringify(rec);
  fs.writeFileSync(jf, lines.join("\n") + "\n");
  assert.equal(L("write", {}, [s.file("a.js")])?.code, "journal.broken");
});

test("切回 pipeline：原话闸恢复，拒绝文案与原来一致", () => {
  const s = sandbox("mode-back", { files: { "a.js": "x\n" } });
  said(s.k, "把按钮改成蓝色");
  s.k.setMode("chat", HUMAN);
  assert.equal(interlock(s.k, { toolName: "write", params: {}, paths: [s.file("a.js")], sessionKey: A.sessionKey }), null);
  s.k.setMode("pipeline", HUMAN);
  const r = interlock(s.k, { toolName: "write", params: {}, paths: [s.file("a.js")], sessionKey: A.sessionKey });
  assert.equal(r?.code, "claims.unsettled");
  assert.match(r.blockReason, /^【开工闸】/);
});

test("适配层：operator get/set；chat 跳过原话捕获与状态卡；任务工具要求切回流水线；只读工具可用", async () => {
  const root = path.join(base, "w");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "a.js"), "x\n");
  const ad = createAdapter({ stateDir: path.join(base, "kstate") });
  const ctx = { workspaceDir: root, sessionKey: "agent:main:M1", agentId: "main", trigger: "user" };
  assert.ok(!Object.keys(ad.tools).some((n) => n.includes("mode")), "模型面没有切换模式的工具");
  assert.deepEqual(ad.operator["warden.mode.get"]({ root }), { mode: "pipeline" });
  assert.deepEqual(ad.operator["warden.mode.set"]({ root, mode: "chat" }), { ok: true, mode: "chat" });
  assert.deepEqual(ad.operator["warden.mode.get"]({ root }), { mode: "chat" });

  const t = ad.beforePrompt({ currentUserMessage: "把 a 改成 2", currentUserMessageId: "m1" }, ctx).appendContext;
  assert.doesNotMatch(t, /Sansan 工序内核 · 本窗口状态/);
  assert.equal(ad.kernelOf(ctx).state().voiceOrder.length, 0);

  await rejectsCode(ad.runTool("patch_pipeline", { cmd: "status" }, ctx), "mode.chat");
  await rejectsCode(ad.runTool("warden_require", { title: "x", quotes: [] }, ctx), "mode.chat");
  assert.equal((await ad.runTool("warden_check", {}, ctx)).ok, true);
  assert.equal((await ad.runTool("warden_brief", {}, ctx)).ok, true);

  ad.operator["warden.mode.set"]({ root, mode: "pipeline" });
  const t2 = ad.beforePrompt({ currentUserMessage: "把 a 改成 2", currentUserMessageId: "m2" }, ctx).appendContext;
  assert.match(t2, /Sansan 工序内核 · 本窗口状态/);
  assert.equal(ad.kernelOf(ctx).state().voiceOrder.length, 1);
  assert.equal((await ad.runTool("patch_pipeline", { cmd: "status" }, ctx)).ok, true);
});
