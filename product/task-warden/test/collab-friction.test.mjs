import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "sansan-collab-friction-"));
const stateRoot = path.join(base, "state");
process.env.OPENCLAW_STATE_DIR = stateRoot;
const stateDir = path.join(stateRoot, "task-warden");
delete process.env.SANSAN_WORKSPACE_DIR;

const occ = await import("../../occupancy/occupancy-service.js");
const { createCollab } = await import("../kernel/index.js");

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

test("root 单一真相：请求 root > roles 当前项目 > SANSAN_WORKSPACE_DIR；context 报告 root/rootSource，冲突只提示", async () => {
  const s = setup();
  const rolesFile = path.join(stateRoot, "sansan-roles", "projects.json");
  const rolesRoot = path.join(base, "roles-project");
  const envRoot = path.join(base, "env-project");
  const reqRoot = path.join(base, "req-project");
  for (const d of [rolesRoot, envRoot, reqRoot]) fs.mkdirSync(d, { recursive: true });
  const oldEnv = process.env.SANSAN_WORKSPACE_DIR;
  process.env.SANSAN_WORKSPACE_DIR = envRoot;
  try {
    const c = createCollab({ stateDir, resolveRoot: () => s.root, occupancy: occ });
    fs.mkdirSync(path.dirname(rolesFile), { recursive: true });
    fs.writeFileSync(rolesFile, JSON.stringify({ currentId: "rp", projects: [{ id: "rp", name: "rp", path: rolesRoot }] }));
    let r = await call(c, "hermes", "context");
    assert.equal(r.body.root, rolesRoot);
    assert.equal(r.body.rootSource, "roles");
    assert.equal(r.body.rootMismatch, null);

    fs.writeFileSync(rolesFile, JSON.stringify({ currentId: "gone", projects: [] }));
    r = await call(c, "hermes", "context");
    assert.equal(r.body.root, envRoot);
    assert.equal(r.body.rootSource, "env");

    fs.writeFileSync(rolesFile, JSON.stringify({ currentId: "rp", projects: [{ id: "rp", path: rolesRoot }] }));
    r = await call(c, "hermes", "context", { root: reqRoot });
    assert.equal(r.body.root, reqRoot);
    assert.equal(r.body.rootSource, "request");
    assert.equal(r.body.rootMismatch.code, "root.mismatch");
    assert.equal(r.body.rootMismatch.rolesProject, rolesRoot);

    const bad = await call(c, "hermes", "context", { root: path.join(base, "does-not-exist") });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, "root.not_found");
    assert.equal(bad.body.message, bad.body.error);
  } finally {
    if (oldEnv === undefined) delete process.env.SANSAN_WORKSPACE_DIR;
    else process.env.SANSAN_WORKSPACE_DIR = oldEnv;
    fs.rmSync(rolesFile, { force: true });
  }
});

test("check 结构化对账：voices/requirements/counts 与 report/text 并存", async () => {
  const s = setup();
  const v1 = s.collab.captureExternalVoice({ agentId: "hermes", text: "把 a 改成返回 10", root: s.root });
  const v2 = s.collab.captureExternalVoice({ agentId: "hermes", text: "再给 b 加一行日志", root: s.root });
  const cl = await call(s.collab, "hermes", "claim", { claims: [{ vid: v1.vid, quote: "把 a 改成返回 10", kind: "非要求", why: "只是测试用的改法说明" }] });
  assert.equal(cl.status, 200, JSON.stringify(cl.body));
  const c = await call(s.collab, "hermes", "check");
  assert.equal(c.status, 200);
  assert.ok(c.body.report && typeof c.body.report.hash === "string");
  assert.equal(typeof c.body.text, "string");
  assert.match(c.body.text, /Sansan 对账单/);
  assert.equal(c.body.voices.length, 2);
  const r1 = c.body.voices.find((v) => v.vid === v1.vid);
  const r2 = c.body.voices.find((v) => v.vid === v2.vid);
  assert.equal(r1.text, "把 a 改成返回 10");
  assert.equal(r1.settled, true);
  assert.deepEqual(r1.gaps, []);
  assert.equal(r1.claims.length, 1);
  assert.equal(r2.settled, false);
  assert.ok(r2.gaps.length > 0);
  assert.equal(c.body.counts.voices, 2);
  assert.equal(c.body.counts.settled, 1);
  assert.equal(c.body.counts.unsettled, 1);

  const rq = await call(s.collab, "hermes", "require", { title: "保存按钮", quotes: [{ vid: v2.vid, quote: "再给 b 加一行日志" }], must: ["有日志"], acceptance: ["human"] });
  assert.equal(rq.status, 200, JSON.stringify(rq.body));
  const c2 = await call(s.collab, "hermes", "check");
  assert.equal(c2.body.requirements.length, 1);
  assert.deepEqual(Object.keys(c2.body.requirements[0]).sort(), ["rid", "state", "title", "version"]);
  assert.equal(c2.body.requirements[0].rid, "R1");
  assert.equal(c2.body.counts.requirements, 1);
});

test("claim 按引文定位：唯一成功、歧义给候选、找不到报 anchor.not_found；显式 {vid,start,end} 仍可用", async () => {
  const s = setup();
  const v = s.collab.captureExternalVoice({ agentId: "hermes", text: "把 a 改成 10，再把 a 改成 20", root: s.root });
  const kind = { kind: "非要求", why: "只是测试用的引文定位" };

  const missing = await call(s.collab, "hermes", "claim", { vid: v.vid, quote: "改成 30", ...kind });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.code, "anchor.not_found");
  assert.equal(missing.body.vid, v.vid);

  const ambiguous = await call(s.collab, "hermes", "claim", { vid: v.vid, quote: "把 a 改成", ...kind });
  assert.equal(ambiguous.body.code, "anchor.ambiguous");
  assert.equal(ambiguous.body.candidates.length, 2);
  for (const cand of ambiguous.body.candidates) {
    assert.equal(typeof cand.start, "number");
    assert.equal(typeof cand.end, "number");
    assert.equal(v.text.slice(cand.start, cand.end), "把 a 改成");
  }

  const unique = await call(s.collab, "hermes", "claim", { vid: v.vid, quote: "改成 10", ...kind });
  assert.equal(unique.status, 200, JSON.stringify(unique.body));
  assert.deepEqual(unique.body.resolved, [{ vid: v.vid, start: v.text.indexOf("改成 10"), end: v.text.indexOf("改成 10") + "改成 10".length }]);

  const explicit = await call(s.collab, "hermes", "claim", { vid: v.vid, start: 0, end: 2, ...kind });
  assert.equal(explicit.status, 200, JSON.stringify(explicit.body));
  assert.equal(explicit.body.claims[0].start, 0);
  assert.equal(explicit.body.claims[0].end, 2);

  const outOfRange = await call(s.collab, "hermes", "claim", { vid: v.vid, start: 0, end: 9999, ...kind });
  assert.equal(outOfRange.body.code, "anchor.not_found");
  assert.equal(outOfRange.body.textLength, v.text.length);
});

test("简报可重试：409 带 retryable/retryWith/nextActions/全文；ack 幂等；status 不确认但报 delivered", async () => {
  const s = setup();
  const p = s.collab.profiles(s.root);
  const acks = () => p.journal.records().filter((r) => r.type === "delivery.ack").length;
  p.setProfile({ target: "ext:hermes", role: "后端审查员" }, HUMAN);
  const c1 = await call(s.collab, "hermes", "context");
  assert.equal(c1.status, 200);
  p.upsertNote({ target: "ext:*", text: "不要动 m.js 里的 b()" }, HUMAN);

  const stale = await call(s.collab, "hermes", "occupy", { file: "m.js", start_anchor: "function a() {" });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "briefing.stale");
  assert.equal(stale.body.retryable, true);
  assert.deepEqual(stale.body.retryWith, { briefingRev: stale.body.briefing.rev });
  assert.equal(stale.body.briefingRev, stale.body.briefing.rev);
  assert.match(stale.body.briefing.text, /不要动 m\.js 里的 b\(\)/);
  assert.deepEqual(stale.body.nextActions, ["阅读简报后带 briefingRev 重试"]);

  const retried = await call(s.collab, "hermes", "occupy", { file: "m.js", start_anchor: "function a() {", briefingRev: stale.body.retryWith.briefingRev });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));

  const before = acks();
  const a1 = await call(s.collab, "hermes", "ack", { rev: stale.body.briefingRev });
  const a2 = await call(s.collab, "hermes", "ack", { rev: stale.body.briefingRev });
  assert.equal(a1.status, 200);
  assert.equal(a2.status, 200);
  assert.equal(a1.body.rev, a2.body.rev);
  assert.equal(a1.body.digest, a2.body.digest);
  assert.equal(acks(), before, "ack 幂等：不重复记账");

  p.upsertStanding({ text: "所有界面文字必须中文" }, HUMAN);
  const st1 = await call(s.collab, "hermes", "status");
  assert.equal(st1.status, 200);
  assert.equal(st1.body.briefingAligned, false);
  assert.ok(st1.body.delivered && st1.body.delivered.rev);
  assert.notEqual(st1.body.briefingRev, st1.body.delivered.rev);
  const mid = acks();
  await call(s.collab, "hermes", "status");
  assert.equal(acks(), mid, "status 不自动确认");
  await call(s.collab, "hermes", "context");
  const st2 = await call(s.collab, "hermes", "status");
  assert.equal(st2.body.briefingAligned, true);
});

test("nextActions：pipeline 给出 claim/require/occupy，chat 模式带 mode 并标注不拦，简报更新后给 ack", async () => {
  const s = setup();
  s.collab.captureExternalVoice({ agentId: "hermes", text: "把 a 改成 10，再做一个导出按钮", root: s.root });
  let ctx = await call(s.collab, "hermes", "context");
  assert.equal(ctx.body.mode, "pipeline");
  assert.equal(ctx.body.enforced, false);
  let acts = ctx.body.nextActions.map((a) => a.action);
  assert.ok(acts.includes("claim"));
  assert.ok(acts.includes("require"));
  assert.ok(acts.includes("occupy"));
  assert.match(ctx.body.nextActions.find((a) => a.action === "claim").reason, /1 条未结清原话/);

  s.collab.kernel(s.root).setMode("chat", HUMAN);
  ctx = await call(s.collab, "hermes", "context");
  assert.equal(ctx.body.mode, "chat");
  assert.match(ctx.body.nextActions.find((a) => a.action === "claim").reason, /对话模式不拦/);

  s.collab.profiles(s.root).setProfile({ target: "ext:hermes", role: "审查员" }, HUMAN);
  ctx = await call(s.collab, "hermes", "context");
  assert.ok(ctx.body.nextActions.some((a) => a.action === "ack"), JSON.stringify(ctx.body.nextActions));
});

test("nextActions present：需求满足且对账无阻断时出现", async () => {
  const s = setup();
  const v = s.collab.captureExternalVoice({ agentId: "hermes", text: "做一个导出按钮", root: s.root });
  const c0 = await call(s.collab, "hermes", "context");
  assert.equal(c0.status, 200);
  const rq = await call(s.collab, "hermes", "require", { title: "导出按钮", quotes: [{ vid: v.vid, quote: "做一个导出按钮" }], must: ["有导出按钮"], acceptance: ["human"] });
  assert.equal(rq.status, 200, JSON.stringify(rq.body));
  s.collab.kernel(s.root).signoff({ rid: "R1", note: "人工验收通过" }, HUMAN);
  const c1 = await call(s.collab, "hermes", "context");
  const rec = await call(s.collab, "hermes", "record", { rid: "R1", status: "done", evidence: "unit test evidence", briefingRev: c1.body.briefingRev });
  assert.equal(rec.status, 200, JSON.stringify(rec.body));
  const ctx = await call(s.collab, "hermes", "context");
  assert.ok(ctx.body.nextActions.some((a) => a.action === "present"), JSON.stringify(ctx.body.nextActions));
});

test("占位冲突错误：透传 occupancy 的 code/retryable/nextActions/details，并保留 message/error", async () => {
  const s = setup();
  const a = await call(s.collab, "hermes", "occupy", { file: "m.js", start_anchor: "function a() {" });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  const b = await call(s.collab, "opencode", "occupy", { file: "m.js", start_anchor: "function a() {" });
  // D16：并发/冲突错误统一 409（不再按参数错误 400 处理）
  assert.equal(b.status, 409);
  assert.equal(b.body.code, "occupancy.conflict");
  assert.equal(b.body.retryable, true);
  assert.ok(Array.isArray(b.body.nextActions) && b.body.nextActions.length > 0);
  assert.equal(b.body.details.unit_id, a.body.unit_id);
  assert.equal(b.body.message, b.body.error);
  assert.ok("briefingRev" in b.body);
});

test("D14：占位图 snapshot 失败时 context/status 不吞成 occupancy:null+200，返回 occupancy_error + 机器码/状态/重试建议", async () => {
  const root = path.join(base, "p-d14");
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  const lockErr = Object.assign(new Error("occupancy map lock timeout"), { retryable: true });
  const lockCollab = createCollab({
    stateDir,
    resolveRoot: () => root,
    occupancy: { snapshot() { throw lockErr; } },
  });
  const c1 = await call(lockCollab, "hermes", "context", { root });
  assert.equal(c1.status, 409, JSON.stringify(c1.body));
  assert.equal(c1.body.ok, false);
  assert.equal(c1.body.code, "occupancy.lock_timeout");
  assert.equal(c1.body.retryable, true);
  assert.equal(c1.body.occupancy_error.code, "occupancy.lock_timeout");
  assert.equal(c1.body.occupancy_error.status, 409);
  assert.ok(Array.isArray(c1.body.nextActions) && c1.body.nextActions.length > 0);
  const s1 = await call(lockCollab, "hermes", "status", { root });
  assert.equal(s1.status, 409, JSON.stringify(s1.body));
  assert.equal(s1.body.code, "occupancy.lock_timeout");

  const corruptErr = new SyntaxError("Expected property name or '}' in JSON at position 1");
  const corruptCollab = createCollab({
    stateDir,
    resolveRoot: () => root,
    occupancy: { snapshot() { throw corruptErr; } },
  });
  const c2 = await call(corruptCollab, "hermes", "context", { root });
  assert.equal(c2.status, 500, JSON.stringify(c2.body));
  assert.equal(c2.body.ok, false);
  assert.equal(c2.body.code, "occupancy.map_corrupt");
  assert.equal(c2.body.retryable, false);
  assert.equal(c2.body.occupancy_error.code, "occupancy.map_corrupt");
  assert.ok(Array.isArray(c2.body.nextActions) && c2.body.nextActions.length > 0);
  assert.equal("occupancy" in c2.body, false, "错误响应不应伪装成 occupancy:null 的正常上下文");
});

test("D16：unit/patch/LINE/merge 等并发冲突错误在 collab.handle 统一 409", async () => {
  const s = setup();
  const ctx = await call(s.collab, "hermes", "context");
  const rev = ctx.body.briefingRev;
  const o = await call(s.collab, "hermes", "occupy", { file: "m.js", start_anchor: "function a() {", briefingRev: rev });
  assert.equal(o.status, 200, JSON.stringify(o.body));
  const notOwner = await call(s.collab, "opencode", "write", { unit_id: o.body.unit_id, content: "x", briefingRev: rev });
  assert.equal(notOwner.status, 409, JSON.stringify(notOwner.body));
  assert.equal(notOwner.body.code, "unit.not_owner");
  const unknown = await call(s.collab, "hermes", "commit", { unit_id: "unit-missing", briefingRev: rev });
  assert.equal(unknown.status, 404, JSON.stringify(unknown.body));
  assert.equal(unknown.body.code, "unit.not_found");
});
