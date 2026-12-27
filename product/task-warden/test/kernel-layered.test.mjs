import test from "node:test";
import assert from "node:assert/strict";
import { sandbox, said, HOST, HUMAN, A, B, NO_BAD, editWork, throwsCode } from "./helpers.mjs";
import { interlock, presentGate, reconcile } from "../kernel/index.js";

const SRC = "function a() {\n  return 1;\n}\n";

function ready(name) {
  const s = sandbox(name, { files: { "a.js": SRC }, checks: NO_BAD });
  said(s.k, "函数 a 改成返回 10");
  s.k.propose({ rid: "R1", title: "a 返回 10", quotes: [{ vid: "V1", quote: "函数 a 改成返回 10" }], must: ["a 返回 10"], acceptance: ["test"] }, A);
  return s;
}

async function landed(s, actor = A) {
  const b = s.k.begin({ files: "a.js", rids: "R1" }, actor);
  editWork(s.k, b.wid, "a.js", (t) => t.replace("return 1;", "return 10;"));
  s.k.submit({ wid: b.wid }, actor);
  await s.k.verify({ wid: b.wid }, actor);
  return b.wid;
}

test("待定：写明原因的待定认领不拦开发（apply 放行），但交付闸拦到定下来为止", async () => {
  const s = ready("pending");
  said(s.k, "界面颜色以后再说，可能要换成深色");
  throwsCode(() => s.k.claim([{ vid: "V2", kind: "待定", why: "" }], A), "claim.invalid");
  s.k.claim([{ vid: "V2", kind: "待定", why: "用户说以后再定配色" }], A);
  const wid = await landed(s);
  s.k.apply({ wid }, A);
  await s.k.verifyRun({ checkId: "test" }, A);
  s.k.record({ rid: "R1", status: "done", evidence: "test 绿灯", covered: "a 返回 10", artifacts: "a.js" }, A);
  const g1 = presentGate(s.k, { summary: "R1 完成" });
  assert.equal(g1.ok, false);
  assert.ok(g1.reasons.some((x) => x.includes("待定未定")), g1.reasons.join("\n"));
  s.k.claim([{ vid: "V2", kind: "非要求", why: "用户明确说以后再说，本轮不做" }], A);
  const g2 = presentGate(s.k, { summary: "R1 完成" });
  assert.ok(!g2.reasons.some((x) => x.includes("V2")), g2.reasons.join("\n"));
});

test("轻微缺口：只漏 ≤2 个有效字 ⇒ 告警不拦；漏实质内容 ⇒ 落盘被拦（正反对照）", async () => {
  const s = ready("minor");
  said(s.k, "把按钮改成蓝色吧好");
  s.k.claim([{ vid: "V2", quote: "把按钮改成蓝色吧", kind: "非要求", why: "本轮不涉及按钮，记录在案" }], A);
  const un = s.k.unsettled({ sessionKey: A.sessionKey, all: true });
  assert.equal(un[0].level, "minor");
  assert.equal(s.k.unsettled({ sessionKey: A.sessionKey }).length, 0);
  const rep = reconcile(s.k);
  assert.ok(rep.warnings.some((w) => w.includes("轻微缺口")));
  assert.ok(!rep.blocking.some((w) => w.includes("V2")));
  const s2 = ready("minor-neg");
  said(s2.k, "把按钮改成蓝色，并且删掉旧的登录页");
  s2.k.claim([{ vid: "V2", quote: "把按钮改成蓝色", kind: "非要求", why: "本轮不涉及按钮，记录在案" }], A);
  assert.equal(s2.k.unsettled({ sessionKey: A.sessionKey })[0].level, "gap");
  const r = interlock(s2.k, { toolName: "write", params: { path: "a.js" }, paths: [s2.file("a.js")], sessionKey: A.sessionKey });
  assert.equal(r.code, "claims.unsettled");
  const ro = interlock(s2.k, { toolName: "write_unit", params: {}, paths: [s2.file("a.js")], sessionKey: A.sessionKey });
  assert.equal(ro, null, "写草稿（write_unit）不拦");
});
