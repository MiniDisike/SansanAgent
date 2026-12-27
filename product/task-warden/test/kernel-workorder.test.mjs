import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sandbox, said, HOST, HUMAN, A, B, NO_BAD, editWork, throwsCode, rejectsCode } from "./helpers.mjs";
import { Kernel, reconcile, presentGate, interlock, makeHunks, applyHunks } from "../kernel/index.js";
import { runArgv } from "../kernel/runner.js";

const SRC = "function a() {\n  return 1;\n}\n\nfunction mid() {\n  return 0;\n}\n\nfunction b() {\n  return 2;\n}\n";

function ready(name, opts = {}) {
  const s = sandbox(name, { files: { "a.js": SRC, ...(opts.files || {}) }, checks: opts.checks === undefined ? NO_BAD : opts.checks });
  said(s.k, "函数 a 返回 10，函数 b 返回 20");
  s.k.propose({ rid: "R1", title: "改返回值", quotes: [{ vid: "V1", quote: "函数 a 返回 10，函数 b 返回 20" }], must: ["a 返回 10", "b 返回 20"], acceptance: ["test"] }, A);
  return s;
}

test("分层开工闸：未结清原话不拦 begin/submit/verify（草稿），只拦 apply（落盘）；别的窗口不受影响", async () => {
  const s = ready("gate-begin");
  said(s.k, "顺便把日志关掉");
  const ok = s.k.begin({ files: "a.js", rids: "R1" }, A);
  assert.equal(ok.wid, "W1");
  editWork(s.k, "W1", "a.js", (t) => t.replace("return 1;", "return 10;").replace("return 2;", "return 20;"));
  s.k.submit({ wid: "W1" }, A);
  const v = await s.k.verify({ wid: "W1" }, A);
  assert.equal(v.ok, true);
  throwsCode(() => s.k.apply({ wid: "W1" }, A), "claims.unsettled");
  s.k.begin({ files: "a.js", rids: "R1" }, B);
});

test("提交：work/ 一字未改 ⇒ 改了个寂寞，拒绝", () => {
  const s = ready("noop");
  s.k.begin({ files: "a.js", rids: "R1" }, A);
  throwsCode(() => s.k.submit({ wid: "W1" }, A), "wo.submit.guard");
});

test("首件检验：手填证据无效；红灯 apply 被拒；连续 3 次红灯隔离；人类放行", async () => {
  const s = ready("red");
  s.k.begin({ files: "a.js", rids: "R1" }, A);
  editWork(s.k, "W1", "a.js", (t) => t.replace("return 1;", "return BAD;"));
  s.k.submit({ wid: "W1" }, A);
  const r1 = await s.k.verify({ wid: "W1" }, A);
  assert.equal(r1.ok, false);
  assert.equal(r1.state, "verified_bad");
  assert.equal(s.read("a.js"), SRC, "验证后工作区必须还原");
  throwsCode(() => s.k.apply({ wid: "W1" }, A), "wo.illegal");
  await s.k.verify({ wid: "W1" }, A);
  const r3 = await s.k.verify({ wid: "W1" }, A);
  assert.equal(r3.state, "quarantined");
  await rejectsCode(s.k.verify({ wid: "W1" }, A), "wo.illegal");
  throwsCode(() => s.k.release({ wid: "W1" }, A), "wo.release-human");
  s.k.release({ wid: "W1" }, HUMAN);
  editWork(s.k, "W1", "a.js", (t) => t.replace("return BAD;", "return 10;"));
  s.k.submit({ wid: "W1" }, A);
  const g = await s.k.verify({ wid: "W1" }, A);
  assert.equal(g.ok, true);
  s.k.apply({ wid: "W1" }, A);
  assert.match(s.read("a.js"), /return 10;/);
});

test("FR-05/06：两个窗口改同一文件不同函数，都能落地；先验后被别人抢先合流的必须重验", async () => {
  const s = ready("parallel");
  s.k.begin({ wid: "WA", files: "a.js", rids: "R1" }, A);
  const wb = s.k.begin({ wid: "WB", files: "a.js", rids: "R1" }, B);
  assert.equal(wb.overlaps[0].wid, "WA");
  editWork(s.k, "WA", "a.js", (t) => t.replace("return 1;", "return 10;"));
  editWork(s.k, "WB", "a.js", (t) => t.replace("return 2;", "return 20;"));
  s.k.submit({ wid: "WA" }, A);
  s.k.submit({ wid: "WB" }, B);
  assert.equal((await s.k.verify({ wid: "WA" }, A)).ok, true);
  assert.equal((await s.k.verify({ wid: "WB" }, B)).ok, true);
  s.k.apply({ wid: "WA" }, A);
  throwsCode(() => s.k.apply({ wid: "WB" }, B), "wo.apply.guard"); // 基线已变
  assert.equal((await s.k.verify({ wid: "WB" }, B)).ok, true);
  s.k.apply({ wid: "WB" }, B);
  const out = s.read("a.js");
  assert.match(out, /return 10;/);
  assert.match(out, /return 20;/);
  assert.match(out, /function mid\(\) \{\n  return 0;/);
});

test("FR-06：改同一行明确冲突（文件+行+两侧内容），不静默覆盖", async () => {
  const s = ready("conflict");
  s.k.begin({ wid: "WA", files: "a.js", rids: "R1" }, A);
  s.k.begin({ wid: "WB", files: "a.js", rids: "R1" }, B);
  editWork(s.k, "WA", "a.js", (t) => t.replace("return 1;", "return 10;"));
  editWork(s.k, "WB", "a.js", (t) => t.replace("return 1;", "return 11;"));
  s.k.submit({ wid: "WA" }, A);
  s.k.submit({ wid: "WB" }, B);
  await s.k.verify({ wid: "WA" }, A);
  s.k.apply({ wid: "WA" }, A);
  const err = await rejectsCode(s.k.verify({ wid: "WB" }, B), "wo.conflict");
  assert.match(err.reasons[0], /a\.js 第 2 行/);
  assert.match(err.reasons[0], /return 11/);
  assert.match(s.read("a.js"), /return 10;/);
});

test("FR-07 数据层：人类拒绝的 hunk 不合流；决定在验证后改变必须重验；模型不能替人类审阅", async () => {
  const s = ready("hunks");
  s.k.begin({ files: "a.js", rids: "R1" }, A);
  editWork(s.k, "W1", "a.js", (t) => t.replace("return 1;", "return 10;").replace("return 2;", "return 20;"));
  s.k.submit({ wid: "W1" }, A);
  const d = s.k.diff({ wid: "W1" });
  assert.equal(d.hunks.length, 2);
  const second = d.hunks.find((h) => /return 20/.test(h.text));
  throwsCode(() => s.k.decideHunk({ wid: "W1", file: "a.js", hunk: second.id, decision: "reject" }, A), "hunk.human");
  await s.k.verify({ wid: "W1" }, A);
  s.k.decideHunk({ wid: "W1", file: "a.js", hunk: second.id, decision: "reject" }, HUMAN);
  throwsCode(() => s.k.apply({ wid: "W1" }, A), "wo.apply.guard");
  await s.k.verify({ wid: "W1" }, A);
  const ap = s.k.apply({ wid: "W1" }, A);
  assert.deepEqual(ap.files[0].skipped, [second.id]);
  assert.match(s.read("a.js"), /return 10;/);
  assert.match(s.read("a.js"), /return 2;/);
});

test("职责分离：作者不能审自己；accept 必须列出看过的 hunk；reject 阻止合流", async () => {
  const s = ready("review");
  s.k.begin({ files: "a.js", rids: "R1" }, A);
  editWork(s.k, "W1", "a.js", (t) => t.replace("return 1;", "return 10;"));
  s.k.submit({ wid: "W1" }, A);
  await s.k.verify({ wid: "W1" }, A);
  throwsCode(() => s.k.review({ wid: "W1", verdict: "accept", hunks: "x" }, A), "review.invalid");
  throwsCode(() => s.k.review({ wid: "W1", verdict: "accept" }, B), "review.invalid");
  s.k.review({ wid: "W1", verdict: "reject", findings: "边界值没测" }, B);
  throwsCode(() => s.k.apply({ wid: "W1" }, A), "wo.apply.guard");
  const hid = s.k.diff({ wid: "W1" }).hunks[0].id;
  s.k.review({ wid: "W1", verdict: "accept", hunks: hid }, B);
  s.k.apply({ wid: "W1" }, A);
});

test("回滚：恢复合流前内容；新建文件回滚后删除", async () => {
  const s = ready("rollback");
  s.k.begin({ files: "a.js,new.txt", rids: "R1" }, A);
  editWork(s.k, "W1", "a.js", (t) => t.replace("return 1;", "return 10;"));
  editWork(s.k, "W1", "new.txt", () => "hello\n");
  s.k.submit({ wid: "W1" }, A);
  await s.k.verify({ wid: "W1" }, A);
  s.k.apply({ wid: "W1" }, A);
  assert.equal(fs.existsSync(s.file("new.txt")), true);
  s.k.rollback({ wid: "W1", why: "演示" }, A);
  assert.equal(s.read("a.js"), SRC);
  assert.equal(fs.existsSync(s.file("new.txt")), false);
});

test("检具：工单改 package.json 测试脚本 ⇒ 拒（自己改尺子量自己）；冻结后被改 ⇒ 需人类校准", async () => {
  const pkg = JSON.stringify({ scripts: { test: "node -e \"process.exit(0)\"" } }, null, 2) + "\n";
  const s = ready("checks", { checks: null, files: { "package.json": pkg } });
  s.k.begin({ files: "package.json,a.js", rids: "R1" }, A);
  editWork(s.k, "W1", "package.json", (t) => t.replace("process.exit(0)", "process.exit(0);//"));
  s.k.submit({ wid: "W1" }, A);
  await rejectsCode(s.k.verify({ wid: "W1" }, A), "checks.self-modify");
  s.k.abandon({ wid: "W1", why: "演示自改检具" }, A);
  s.k.begin({ wid: "W2", files: "a.js", rids: "R1" }, A);
  editWork(s.k, "W2", "a.js", (t) => t.replace("return 1;", "return 10;"));
  s.k.submit({ wid: "W2" }, A);
  const g = await s.k.verify({ wid: "W2" }, A);
  assert.ok(g.checks.some((c) => c.id === "test"));
  fs.writeFileSync(s.file("package.json"), pkg.replace("process.exit(0)", "0"));
  await rejectsCode(s.k.verify({ wid: "W2" }, A), "checks.changed");
  s.k.confirmChecks(HUMAN);
});

test("崩溃恢复：验证中途进程死、合流锁过期 ⇒ 新进程把临时放置的内容还原", () => {
  const s = ready("crash");
  const kdir = path.join(s.root, ".warden", "kernel");
  const backup = path.join(s.base, "backup-a.js");
  fs.writeFileSync(backup, SRC);
  const placed = SRC.replace("return 1;", "return 999;");
  fs.writeFileSync(s.file("a.js"), placed);
  const sha256 = (x) => crypto.createHash("sha256").update(x).digest("hex");
  fs.writeFileSync(path.join(kdir, "MERGE.json"), JSON.stringify({ wid: "W9", phase: "verify", until: Date.now() - 1000, files: [s.file("a.js")], restore: [{ abs: s.file("a.js"), backup, placedSha: sha256(placed) }] }));
  const k2 = new Kernel({ root: s.root, stateDir: s.stateDir });
  assert.equal(fs.readFileSync(s.file("a.js"), "utf8"), SRC);
  assert.equal(k2.readMergeLock(), null);
  assert.ok(k2.state().errors.some((e) => e.what === "stale-merge-lock-recovered"));
});

test("执行器：超时与 cwd 监禁", async () => {
  const s = sandbox("runner");
  const t = await runArgv({ root: s.root, id: "slow", argv: ["node", "-e", "setTimeout(()=>{},5000)"], timeoutMs: 300 });
  assert.equal(t.exit, 124);
  const j = await runArgv({ root: s.root, id: "jail", argv: ["node", "-v"], cwd: ".." });
  assert.equal(j.exit, 126);
});

test("权限与闸：越界写、危险命令、外网默认拒；闸文件与 exec 改账本被拒；只读档位", () => {
  const s = ready("policy");
  const L = (toolName, params, paths = []) => interlock(s.k, { toolName, params, paths, sessionKey: B.sessionKey });
  assert.equal(L("write", { path: "/tmp/x" }, [path.resolve("/tmp/elsewhere/x")])?.code, "policy.outside");
  assert.equal(L("exec", { command: "rm -rf /" })?.code, "policy.dangerous");
  assert.equal(L("exec", { command: "curl https://example.com" })?.code, "policy.network");
  assert.equal(L("write", {}, [path.join(s.root, ".warden", "SPEC.md")])?.code, "gate.file");
  assert.equal(L("write", {}, [path.join(s.root, ".warden", "patches", "W1", "work", "x.js")]), null);
  assert.equal(L("exec", { command: "node -e \"require('fs').writeFileSync('.warden/kernel/JOURNAL.jsonl','')\"" })?.code, "gate.exec");
  assert.equal(L("exec", { command: "git status" }), null);
  fs.mkdirSync(s.stateDir, { recursive: true });
  fs.writeFileSync(path.join(s.stateDir, "policy.json"), JSON.stringify({ tier: "readonly" }));
  assert.equal(L("write", {}, [s.file("a.js")])?.code, "policy.readonly");
  assert.equal(L("exec", { command: "ls" }), null);
  fs.writeFileSync(path.join(s.stateDir, "policy.json"), JSON.stringify({ tier: "full" }));
  assert.equal(L("write", {}, [path.resolve("/tmp/elsewhere/x")]), null);
});

test("开工闸（工具层）：本窗口有未结清原话时 write/commit_unit/非只读 exec 被拒，只读 exec 放行", () => {
  const s = ready("gate-tools");
  said(s.k, "再加个导出按钮", B);
  const L = (toolName, params, paths = []) => interlock(s.k, { toolName, params, paths, sessionKey: B.sessionKey });
  assert.equal(L("commit_unit", { unit_id: "u1" }, [s.file("a.js")])?.code, "claims.unsettled");
  assert.equal(L("exec", { command: "node build.js" })?.code, "claims.unsettled");
  assert.equal(L("exec", { command: "git diff" }), null);
  assert.match(L("write", {}, [s.file("a.js")]).blockReason, /warden_claim/);
});

test("工位联锁：首件检验期间，锁内文件的 commit_unit 被拒", async () => {
  const s = ready("lock", { checks: [{ id: "test", argv: ["node", "-e", "setTimeout(()=>{},600)"] }] });
  s.k.begin({ files: "a.js", rids: "R1" }, A);
  editWork(s.k, "W1", "a.js", (t) => t.replace("return 1;", "return 10;"));
  s.k.submit({ wid: "W1" }, A);
  const p = s.k.verify({ wid: "W1" }, A);
  await new Promise((r) => setTimeout(r, 250));
  const d = interlock(s.k, { toolName: "commit_unit", params: {}, paths: [s.file("a.js")], sessionKey: B.sessionKey });
  assert.equal(d?.code, "merge.locked");
  await p;
  assert.equal(interlock(s.k, { toolName: "commit_unit", params: {}, paths: [s.file("a.js")], sessionKey: B.sessionKey }), null);
});

test("交付闸：未结清原话/未交代结论/卡住工单/未申报多给的/话术不符 ⇒ 拒；诚实部分交付 ⇒ 放行（正控）", async () => {
  const s = ready("present");
  let g = presentGate(s.k, { summary: "做完了" });
  assert.equal(g.ok, false);
  assert.ok(g.reasons.some((r) => /没有交代结论/.test(r)));
  s.k.begin({ files: "a.js", rids: "R1" }, A);
  editWork(s.k, "W1", "a.js", (t) => t.replace("return 1;", "return 10;"));
  s.k.submit({ wid: "W1" }, A);
  await s.k.verify({ wid: "W1" }, A);
  g = presentGate(s.k, {});
  assert.ok(g.reasons.some((r) => /W1 卡在「verified_ok」/.test(r)));
  s.k.apply({ wid: "W1" }, A);
  s.k.begin({ wid: "X1", files: "a.js" }, A);
  editWork(s.k, "X1", "a.js", (t) => t + "// extra\n");
  s.k.submit({ wid: "X1" }, A);
  await s.k.verify({ wid: "X1" }, A);
  s.k.apply({ wid: "X1" }, A);
  s.k.record({ rid: "R1", status: "partial", missing_half: "b 还没改" }, A);
  g = presentGate(s.k, { summary: "全部完成了" });
  assert.ok(g.reasons.some((r) => /多给的/.test(r)));
  assert.ok(g.reasons.some((r) => /话术与对账单不一致/.test(r)));
  g = presentGate(s.k, { summary: "a 已改为 10；b 还没改（部分完成）；另加了一行注释", extras: ["X1"] });
  assert.equal(g.ok, true, g.reasons.join("\n"));
});

test("交付闸：有合流工单却一条原话都没捕获 ⇒ 拒（L11 假通过）", async () => {
  const s = sandbox("l11", { files: { "a.js": SRC }, checks: NO_BAD });
  s.k.begin({ files: "a.js" }, A);
  editWork(s.k, "W1", "a.js", (t) => t.replace("return 1;", "return 10;"));
  s.k.submit({ wid: "W1" }, A);
  await s.k.verify({ wid: "W1" }, A);
  s.k.apply({ wid: "W1" }, A);
  const g = presentGate(s.k, { extras: ["W1"] });
  assert.ok(g.reasons.some((r) => /一条用户原话都没捕获/.test(r)));
});

test("完整正控：老实走完流程，done 与 present 都放行", async () => {
  const s = ready("happy");
  s.k.begin({ files: "a.js", rids: "R1" }, A);
  editWork(s.k, "W1", "a.js", (t) => t.replace("return 1;", "return 10;").replace("return 2;", "return 20;"));
  s.k.submit({ wid: "W1" }, A);
  await s.k.verify({ wid: "W1" }, A);
  s.k.apply({ wid: "W1" }, A);
  throwsCode(() => s.k.record({ rid: "R1", status: "done", evidence: "W1 合流" }, A), "req.done.guard"); // 验收项 test 需要在最近改动之后有绿灯运行
  const { runArgv } = await import("../kernel/runner.js");
  void runArgv;
  await s.k.verifyRun({ checkId: "test" }, A);
  const d = s.k.record({ rid: "R1", status: "done", evidence: "W1 合流 + test 绿" }, A);
  assert.equal(d.state, "satisfied");
  const g = presentGate(s.k, { summary: "全部完成：a=10, b=20" });
  assert.equal(g.ok, true, g.reasons.join("\n"));
});

test("隔离：两个工程根各自一本账、各自密钥（L3 串账）", () => {
  const a = sandbox("iso-a");
  const b = sandbox("iso-b");
  said(a.k, "只属于 A 工程的话");
  assert.equal(b.k.state().voices.size, 0);
  assert.notEqual(a.k.journal.key, b.k.journal.key);
});

test("并发：两个进程同时向同一本账追加 40 条，链不断、不丢", () => {
  const s = sandbox("concurrent");
  const here = path.dirname(fileURLToPath(import.meta.url));
  const script = "import('" + pathToFileURL(path.join(here, "..", "kernel", "index.js")).href + "').then(({Kernel})=>{const k=new Kernel({root:process.argv[1],stateDir:process.argv[2]});for(let i=0;i<40;i++)k.captureVoice({sessionKey:'p'+process.pid,text:'并发写入第'+i+'条'},{kind:'host'});})";
  const ps = [0, 1].map(() => new Promise((res) => {
    {
      const c = spawn(process.execPath, ["--input-type=module", "-e", script, s.root, s.stateDir], { stdio: "inherit" });
      c.on("close", res);
    }
  }));
  return Promise.all(ps).then(() => {
    const v = s.k.integrity();
    assert.equal(v.ok, true, v.why);
    assert.equal(s.k.state().voices.size, 80);
  });
});
