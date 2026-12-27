import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { sandbox, said, HOST, HUMAN, A, B, throwsCode } from "./helpers.mjs";
import { Kernel, reconcile } from "../kernel/index.js";
import { RequirementMachine } from "../kernel/fsm.js";

test("账本：追加后哈希链完整；改写任意一条即被检出，且内核拒绝继续写", () => {
  const s = sandbox("journal");
  said(s.k, "我要一个能拖拽排序的列表");
  assert.equal(s.k.integrity().ok, true);
  const f = path.join(s.root, ".warden", "kernel", "JOURNAL.jsonl");
  const lines = fs.readFileSync(f, "utf8").trim().split("\n");
  const rec = JSON.parse(lines[1]);
  rec.data.text = "我要一个列表"; // 偷换原话
  lines[1] = JSON.stringify(rec);
  fs.writeFileSync(f, lines.join("\n") + "\n");
  const v = s.k.integrity();
  assert.equal(v.ok, false);
  assert.equal(v.brokenAt, 2);
  throwsCode(() => said(s.k, "再说一句话"), "journal.broken");
});

test("账本：没有密钥的伪造记录（重算 hash 但 HMAC 不对）被检出", async () => {
  const s = sandbox("forge");
  const { sha256, canonical } = await import("../kernel/util.js");
  const f = path.join(s.root, ".warden", "kernel", "JOURNAL.jsonl");
  const last = JSON.parse(fs.readFileSync(f, "utf8").trim().split("\n").pop());
  const body = { seq: last.seq + 1, at: new Date().toISOString(), type: "voice.captured", actor: { kind: "host" }, data: { vid: "V1", sessionKey: A.sessionKey, text: "伪造的用户原话", at: new Date().toISOString() }, prev: last.hash };
  const hash = sha256(canonical(body));
  fs.appendFileSync(f, JSON.stringify({ ...body, hash, mac: "0".repeat(64) }) + "\n");
  const v = s.k.integrity();
  assert.equal(v.ok, false);
  assert.match(v.why, /HMAC/);
});

test("状态机：非法转移被拒并给出合法动作", () => {
  const err = throwsCode(() => RequirementMachine.next("draft", "done", {}), "req.illegal");
  assert.ok(err.nextActions.includes("req.freeze"));
});

test("原话：模型不能写入原话（只有宿主/人类）", () => {
  const s = sandbox("voice-host");
  throwsCode(() => s.k.captureVoice({ sessionKey: A.sessionKey, text: "我自己编一句用户原话" }, A), "voice.host-only");
  assert.equal(s.k.state().voices.size, 0);
});

test("原话：同一 messageId 不重复登记；纯标点自动结清", () => {
  const s = sandbox("voice-dedup");
  said(s.k, "把按钮改成蓝色", A, { messageId: "m1" });
  said(s.k, "把按钮改成蓝色", A, { messageId: "m1" });
  said(s.k, "？？？", A, { messageId: "m2" });
  assert.equal(s.k.state().voices.size, 2);
  assert.equal(s.k.unsettled({ sessionKey: A.sessionKey }).length, 1);
});

test("认领：引文必须逐字（允许空白差异），改写被拒", () => {
  const s = sandbox("claim-verbatim");
  said(s.k, "导出的时候要保留图层，  不要合并");
  throwsCode(() => s.k.claim([{ vid: "V1", quote: "导出时保留图层", kind: "非要求", why: "测试改写引文" }], A), "claim.invalid");
  const r = s.k.claim([{ vid: "V1", quote: "导出的时候要保留图层，不要合并", kind: "非要求", why: "空白差异仍是逐字" }], A);
  assert.equal(r.claims[0].start, 0);
});

test("认领：只认领一半，另一半必须被列为缺口（I26：说过的事被丢掉）", () => {
  const s = sandbox("claim-half");
  said(s.k, "标题加粗。另外侧栏要能折叠。");
  s.k.claim([{ vid: "V1", quote: "标题加粗", kind: "非要求", why: "演示：只认领前半句" }], A);
  const un = s.k.unsettled({ sessionKey: A.sessionKey });
  assert.equal(un.length, 1);
  assert.match(un[0].gaps.map((g) => g.text).join(""), /侧栏要能折叠/);
  throwsCode(() => s.k.claim([{ vid: "V1", quote: "另外侧栏要能折叠", kind: "非要求" }], A), "claim.invalid"); // 非要求必须写 why
  s.k.claim([{ vid: "V1", quote: "另外侧栏要能折叠", kind: "非要求", why: "演示：用户后来说不用了" }], A);
  assert.equal(s.k.unsettled({ sessionKey: A.sessionKey }).length, 0);
});

test("认领：用户逐字复述 AI 的话，不能当成用户自己的需求（L5 归属洗白 / R43）", () => {
  const s = sandbox("claim-ai");
  const ai = "建议正常运行时一个字都不显示，这样界面最干净。";
  said(s.k, "正常运行时一个字都不显示，这样界面最干净。好吧先这样", A, { assistantText: ai });
  s.k.propose({ rid: "R1", title: "占位", quotes: [{ vid: "V1", quote: "好吧先这样" }], must: ["占位"] }, A);
  throwsCode(() => s.k.claim([{ vid: "V1", quote: "正常运行时一个字都不显示，这样界面最干净。", kind: "需求", ref: "R1" }], A), "claim.invalid");
  s.k.claim([{ vid: "V1", quote: "正常运行时一个字都不显示，这样界面最干净。", kind: "采纳AI提案", ref: "R1" }], A);
  assert.equal(s.k.unsettled().length, 0);
  assert.equal(reconcile(s.k).voices.aiAdopted, 1);
});

test("水位线：旧账 VOICE.jsonl 只计数不设闸；接管之后的新话才设闸", () => {
  const base = sandbox("wm-pre");
  const root = path.join(base.base, "legacy");
  fs.mkdirSync(path.join(root, ".warden"), { recursive: true });
  fs.writeFileSync(path.join(root, ".warden", "VOICE.jsonl"), JSON.stringify({ session: "s1", seq: 1, kind: "user", text: "很久以前说过的一句需求话" }) + "\n");
  const k = new Kernel({ root, stateDir: base.stateDir });
  assert.equal(k.unsettled().length, 0);
  assert.equal(reconcile(k).voices.legacy, 1);
  k.captureVoice({ sessionKey: A.sessionKey, text: "新的一句要求" }, HOST);
  assert.equal(k.unsettled().length, 1);
});

test("立项：必须带逐字原话；立项即认领；可验收则自动冻结", () => {
  const s = sandbox("req");
  said(s.k, "侧栏要能折叠，不要动画");
  throwsCode(() => s.k.propose({ title: "侧栏折叠", must: ["可折叠"] }, A), "req.no-quote");
  const r = s.k.propose({ title: "侧栏折叠", quotes: [{ vid: "V1", quote: "侧栏要能折叠，不要动画" }], must: ["可折叠"], mustNot: ["动画"] }, A);
  assert.equal(r.rid, "R1");
  assert.equal(r.state, "frozen");
  assert.equal(s.k.unsettled().length, 0);
});

test("立项：不可验收的需求停在草稿；草稿不能推进；补齐后冻结", () => {
  const s = sandbox("req-draft");
  said(s.k, "做个好看的首页");
  const r = s.k.propose({ title: "首页", quotes: [{ vid: "V1", quote: "做个好看的首页" }] }, A);
  assert.equal(r.state, "draft");
  throwsCode(() => s.k.record({ rid: "R1", status: "in_progress" }, A), "req.draft");
  const a = s.k.amend({ rid: "R1", changes: { must: ["首页有主视觉"] } }, A);
  assert.equal(a.state, "frozen");
});

test("变更单 ECN：冻结后的需求，模型不能自己改；必须基于冻结之后用户的新话", () => {
  const s = sandbox("ecn");
  said(s.k, "导出 PNG 格式");
  s.k.propose({ title: "导出", quotes: [{ vid: "V1", quote: "导出 PNG 格式" }], must: ["PNG"] }, A);
  throwsCode(() => s.k.amend({ rid: "R1", changes: { must: ["JPG"] } }, A), "req.amend.guard");
  throwsCode(() => s.k.amend({ rid: "R1", changes: { must: ["JPG"] }, basis: "V1" }, A), "req.amend.guard");
  throwsCode(() => s.k.amend({ rid: "R1", changes: { quotes: [] } }, A), "req.amend-field");
  said(s.k, "导出也要支持 JPG");
  const r = s.k.amend({ rid: "R1", changes: { must: ["PNG", "JPG"] }, basis: "V2", basisQuote: "导出也要支持 JPG" }, A);
  assert.equal(r.version, 2);
  assert.equal(s.k.unsettled().length, 0);
  const h = s.k.amend({ rid: "R1", changes: { title: "导出（人类改）" } }, HUMAN);
  assert.equal(h.version, 3);
});

test("否定词漂移告警（L9）：原话有「不要」，需求没有不要项", () => {
  const s = sandbox("drift");
  said(s.k, "不要自动保存");
  const r = s.k.propose({ title: "保存", quotes: [{ vid: "V1", quote: "不要自动保存" }], must: ["自动保存"] }, A);
  assert.ok(r.drift.length >= 1);
  assert.ok(reconcile(s.k).warnings.some((w) => /否定词/.test(w)));
});

test("done 守卫：证据、不要项交代、子项覆盖缺一不可；partial 必须写缺哪半", () => {
  const s = sandbox("done", { files: { "notes.md": "x" } });
  said(s.k, "写一份说明，分安装和使用两节，不要英文");
  s.k.propose({ title: "说明", quotes: [{ vid: "V1", quote: "写一份说明，分安装和使用两节，不要英文" }], must: ["说明文档"], mustNot: ["英文"], items: ["安装", "使用"] }, A);
  throwsCode(() => s.k.record({ rid: "R1", status: "done" }, A), "req.done.guard");
  throwsCode(() => s.k.record({ rid: "R1", status: "partial" }, A), "req.partial.guard");
  const p = s.k.record({ rid: "R1", status: "partial", missing_half: "使用一节没写" }, A);
  assert.equal(p.state, "partial");
  fs.writeFileSync(s.file("notes.md"), "安装…使用…");
  throwsCode(() => s.k.record({ rid: "R1", status: "done", evidence: "notes.md", covered: "安装,使用", artifacts: "notes.md" }, A), "req.done.guard");
  const d = s.k.record({ rid: "R1", status: "done", evidence: "notes.md 两节", covered: "安装,使用", avoided: "英文=全中文", artifacts: "notes.md" }, A);
  assert.equal(d.state, "satisfied");
});

test("撤回：用户说撤回，认领为撤回即关闭需求", () => {
  const s = sandbox("withdraw");
  said(s.k, "加一个夜间模式");
  s.k.propose({ title: "夜间模式", quotes: [{ vid: "V1", quote: "加一个夜间模式" }], must: ["夜间模式"] }, A);
  said(s.k, "夜间模式先不要了");
  s.k.claim([{ vid: "V2", kind: "撤回", ref: "R1" }], A);
  assert.equal(s.k.state().reqs.get("R1").state, "withdrawn");
});
