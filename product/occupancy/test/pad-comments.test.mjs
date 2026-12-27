import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "sansan-pad-comments-"));
process.env.OPENCLAW_STATE_DIR = path.join(base, "state");
process.env.SAND_OCCUPANCY_MAP = path.join(base, "occupancy", "map.json");
process.env.SANSAN_TELEMETRY_DIR = path.join(base, "telemetry");

const occ = await import("../occupancy-service.js");
const gate = await import("../../notes/comment-gate.mjs");
const { PAD_MARK, isSystemPadLine } = await import("../lines.js");

const SRC = [
  "// head",
  "function a() {",
  "  const x = 1;",
  "  const y = 2;",
  "  return x + y;",
  "}",
  "",
  "function b() {",
  "  return 2;",
  "}",
  "",
].join("\n");

let n = 0;
function proj(src = SRC, name = "m.js") {
  const root = path.join(base, "p" + ++n);
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, name);
  fs.writeFileSync(file, src);
  return { root, file, read: () => fs.readFileSync(file, "utf8"), lines: () => fs.readFileSync(file, "utf8").split("\n").length };
}

function reset() {
  fs.rmSync(process.env.SAND_OCCUPANCY_MAP, { force: true });
  fs.rmSync(process.env.SAND_OCCUPANCY_MAP + ".lock", { force: true });
  fs.rmSync(process.env.SANSAN_TELEMETRY_DIR, { recursive: true, force: true });
}

function caught(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail("expected an error");
}

const lineOf = (text, needle) => text.split("\n").findIndex((l) => l.includes(needle)) + 1;
const padCount = (text) => text.split("\n").filter((l) => l.includes(PAD_MARK)).length;
const occupy = (p, anchor, agent = "A") => occ.occupy({ agent, file: p.file, startAnchor: anchor, workspaceDir: p.root });

function telemetryRecords() {
  const file = path.join(process.env.SANSAN_TELEMETRY_DIR, "usage-telemetry.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

test("验收1：文件末尾单元缩短后 commit(conserve=true) 不补行；seal 同样", () => {
  reset();
  const p = proj();
  const u = occupy(p, "function a() {");
  occ.writeUnit({ agent: "A", unitId: u.unit_id, content: "function a() {\n  return 1;\n}" });
  const r = occ.commitUnit({ agent: "A", unitId: u.unit_id, conserve: true });
  assert.equal(r.padded, 0);
  assert.equal(r.padSkipped, "no_active_below");
  assert.ok(r.total_lines_after < r.total_lines_before, "文件确实变短");
  assert.equal(padCount(p.read()), 0, "末尾单元变短不制造孤立补行");

  reset();
  const q = proj();
  const v = occupy(q, "function a() {");
  occ.writeUnit({ agent: "A", unitId: v.unit_id, content: "function a() {\n  return 1;\n}" });
  const s = occ.sealUnit({ agent: "A", unitId: v.unit_id });
  assert.equal(s.padded, 0);
  assert.equal(s.padSkipped, "no_active_below");
  assert.equal(padCount(q.read()), 0);
  assert.equal(s.line_count, 3);
});

test("验收2：下方仍有活跃单元时缩短提交照旧补行，下方单元起始行不动", () => {
  reset();
  const p = proj();
  const ua = occupy(p, "function a() {");
  const ub = occupy(p, "function b() {", "B");
  const bLine = lineOf(p.read(), "function b()");
  occ.writeUnit({ agent: "A", unitId: ua.unit_id, content: "function a() {\n  return 1;\n}" });
  const r = occ.commitUnit({ agent: "A", unitId: ua.unit_id, conserve: true });
  assert.ok(r.padded >= 1, "下方有活跃单元时必须补行");
  assert.ok(p.read().includes("// " + PAD_MARK));
  assert.equal(lineOf(p.read(), "function b()"), bLine, "下方单元起始行不漂移");
  occ.releaseUnit({ agent: "B", unitId: ub.unit_id });
});

test("验收3：最后活跃单元结束（commit / release / 租约过期）后自动 GC，span 记录同步修正，埋点落 gc_pads", () => {
  reset();
  const p = proj();
  const ua = occupy(p, "function a() {");
  const ub = occupy(p, "function b() {", "B");
  occ.writeUnit({ agent: "A", unitId: ua.unit_id, content: "function a() {\n  return 1;\n}" });
  const s = occ.sealUnit({ agent: "A", unitId: ua.unit_id });
  assert.ok(s.padded >= 1);
  assert.ok(padCount(p.read()) >= 1);
  occ.commitUnit({ agent: "B", unitId: ub.unit_id });
  assert.equal(padCount(p.read()), 0, "活跃单元归零后补行被自动清除");
  const map = occ.snapshot();
  const rec = map.units[ua.unit_id];
  assert.ok(!String(rec.committed_span).includes(PAD_MARK), "committed_span 中的补行已修正");
  assert.equal(p.read().slice(rec.span_start, rec.span_end), rec.committed_span, "修正后的 span 仍能在磁盘上定位");
  assert.ok(map.events.some((e) => e.kind === "gc_pads" && e.removed >= 1));
  const tele = telemetryRecords().filter((x) => x.kind === "gc_pads");
  assert.ok(tele.length >= 1, "临时埋点目录里要有 gc_pads");
  assert.ok(tele.some((x) => x.cleaned >= 1 && x.source === "occupancy"));

  reset();
  const q = proj();
  const qa = occupy(q, "function a() {");
  const qb = occupy(q, "function b() {", "B");
  occ.writeUnit({ agent: "A", unitId: qa.unit_id, content: "function a() {\n  return 1;\n}" });
  occ.sealUnit({ agent: "A", unitId: qa.unit_id });
  assert.ok(padCount(q.read()) >= 1);
  occ.releaseUnit({ agent: "B", unitId: qb.unit_id });
  assert.equal(padCount(q.read()), 0, "release 触发 GC");

  reset();
  const z = proj();
  const za = occupy(z, "function a() {");
  const zb = occupy(z, "function b() {", "B");
  occ.writeUnit({ agent: "A", unitId: za.unit_id, content: "function a() {\n  return 1;\n}" });
  occ.sealUnit({ agent: "A", unitId: za.unit_id });
  assert.ok(padCount(z.read()) >= 1);
  const raw = JSON.parse(fs.readFileSync(process.env.SAND_OCCUPANCY_MAP, "utf8"));
  raw.units[zb.unit_id].lease.expires_at = Date.now() - 1000;
  fs.writeFileSync(process.env.SAND_OCCUPANCY_MAP, JSON.stringify(raw, null, 2));
  occ.snapshot({ gcRoot: z.root });
  assert.equal(padCount(z.read()), 0, "租约过期后 snapshot 触发 GC");
});

test("验收4：cleanup_pads 清 19 行完全相同的补行，不误删行内补行/普通注释；上方有 live 单元时 409 UNITS_ACTIVE", () => {
  reset();
  const pads = Array.from({ length: 19 }, () => "// " + PAD_MARK);
  const src = ["// 普通注释保留", "let x = 1; // " + PAD_MARK, ...pads, "function b() {", "  return 2;", "}", ""].join("\n");
  const p = proj(src);
  const r = occ.cleanupPads({ file: p.file, workspaceDir: p.root });
  assert.equal(r.ok, true);
  assert.equal(r.cleaned, 19);
  assert.equal(r.remaining_pads, 0);
  assert.equal(r.total_lines_before - r.total_lines_after, 19);
  const after = p.read();
  assert.ok(after.includes("// 普通注释保留"));
  assert.ok(after.includes("let x = 1; // " + PAD_MARK), "行内补行不是系统补行，不能删");
  assert.equal(padCount(after), 1);

  reset();
  const q = proj(["// " + PAD_MARK, "// " + PAD_MARK, "function b() {", "  return 2;", "}", ""].join("\n"));
  occupy(q, "function b() {");
  const err = caught(() => occ.cleanupPads({ file: q.file, workspaceDir: q.root }));
  assert.equal(err.code, "UNITS_ACTIVE");
  assert.equal(err.status, 409);
  assert.equal(err.details.remaining_pads, 2);
  assert.equal(err.details.blocking_units.length, 1);
  assert.ok(err.nextActions.some((x) => x.includes("unit-")));
  assert.equal(padCount(q.read()), 2, "409 时不删任何补行");
});

test("验收5：一般读取只给提醒，不含注释正文；带注释文件路径", () => {
  reset();
  const p = proj(["// 密语甲", "function a() {", "  const x = 1; // 密语乙", "}", ""].join("\n"));
  const view = gate.readForAgent(p.file, { agent: "A" });
  assert.ok(!view.includes("密语甲"), "整行注释正文不能出现");
  assert.ok(!view.includes("密语乙"), "行尾注释正文不能出现");
  assert.match(view, /\[hidden-comment #c\d+/);
  assert.ok(view.includes(p.file + ".sansan-notes.json"));
  const r = occ.readComments({ file: p.file, workspaceDir: p.root, mode: "reminder" });
  assert.equal(r.mode, "reminder");
  assert.ok(!r.text.includes("密语甲"));
  assert.ok(r.comments.every((c) => c.text === undefined), "提醒清单不含正文");
  assert.ok(r.comments.every((c) => c.id && c.startLine && c.kind));
});

test("验收6：occupy 返回单元内完整注释与注释文件；read_comments full/ledger 可直读", () => {
  reset();
  const p = proj(["// 单元外注释丙", "function a() {", "  // 单元内注释甲", "  const x = 1;", "}", ""].join("\n"));
  const u = occupy(p, "function a() {");
  assert.ok(Array.isArray(u.comments));
  assert.ok(u.comments.some((c) => c.text === "单元内注释甲"));
  assert.ok(u.file_comments_count >= 2);
  assert.equal(u.comment_file, p.file + ".sansan-notes.json");
  assert.equal(u.comment_access.direct_file, u.comment_file);
  assert.match(u.comment_access.read, /read_comments/);
  const w = occ.writeUnit({ agent: "A", unitId: u.unit_id, content: "function a() {\n  const x = 2;\n}" });
  assert.equal(w.comment_file, p.file + ".sansan-notes.json");
  const full = occ.readComments({ file: p.file, workspaceDir: p.root, mode: "full" });
  assert.ok(full.text.includes("单元内注释甲"));
  assert.ok(full.comments.some((c) => c.text === "单元内注释甲"));
  assert.ok(full.ledger && full.ledger.policy);
  const ledger = occ.readComments({ file: p.file, workspaceDir: p.root, mode: "ledger" });
  assert.ok(ledger.text.includes("policy"));
  assert.ok(ledger.text.includes("own"));
  assert.ok(ledger.comments.some((c) => c.text === "单元外注释丙"));
});

test("验收7：drop_comments 按编号删除单元外注释；stale；下方 live 单元补行顶住；单元内重写删注释可提交；账本 pads 清理", () => {
  reset();
  const p = proj(["// 顶部注释乙", "function a() {", "  const x = 1;", "}", "", "function b() {", "  return 2;", "}", ""].join("\n"));
  const ub = occupy(p, "function b() {", "B");
  const bLine = lineOf(p.read(), "function b()");
  const rev = occ.readComments({ file: p.file, workspaceDir: p.root }).rev;
  const r = occ.dropComments({ agent: "A", file: p.file, workspaceDir: p.root, commentIds: ["c1"], commentsRev: rev });
  assert.equal(r.ok, true);
  assert.equal(r.dropped[0].id, "c1");
  assert.equal(r.dropped_lines, 1);
  assert.equal(r.padded, 1, "下方有 live 单元时补行顶住");
  assert.equal(lineOf(p.read(), "function b()"), bLine, "下方单元起始行不变");
  assert.ok(!p.read().includes("顶部注释乙"));
  assert.ok(p.read().includes("// " + PAD_MARK));

  const stale = caught(() => occ.dropComments({ agent: "A", file: p.file, workspaceDir: p.root, commentIds: ["c2"], commentsRev: "000000000000" }));
  assert.equal(stale.code, "comments.stale");
  assert.equal(stale.status, 409);
  const missing = caught(() => occ.dropComments({ agent: "A", file: p.file, workspaceDir: p.root, commentIds: ["c99"] }));
  assert.equal(missing.code, "comment.not_found");
  occ.releaseUnit({ agent: "B", unitId: ub.unit_id });

  const ua = occupy(p, "function a() {");
  occ.writeUnit({ agent: "A", unitId: ua.unit_id, content: "function a() {\n  const x = 2;\n}" });
  const c = occ.commitUnit({ agent: "A", unitId: ua.unit_id });
  assert.equal(c.status, "committed", "单元内重写删注释后 commit 不因注释减少而拒绝");

  const ledger = gate.loadRecord(p.file);
  ledger.own = [{ agent: "A", text: PAD_MARK }, { agent: "A", text: "保留句" }];
  gate.saveRecord(p.file, ledger);
  const lr = occ.dropComments({ agent: "A", file: p.file, workspaceDir: p.root, ledger: { remove_own: "pads" } });
  assert.equal(lr.ledger_removed, 1);
  const after = gate.loadRecord(p.file);
  assert.ok(!after.own.some((x) => x.text === PAD_MARK));
  assert.ok(after.own.some((x) => x.text === "保留句"));
});

test("验收8：isSystemPadLine 各注释形式、CRLF、行内补行；两份 lines.js 逐字一致", () => {
  assert.equal(isSystemPadLine("// " + PAD_MARK, "a.js"), true);
  assert.equal(isSystemPadLine("# " + PAD_MARK, "a.py"), true);
  assert.equal(isSystemPadLine("<!-- " + PAD_MARK + " -->", "a.html"), true);
  assert.equal(isSystemPadLine("/* " + PAD_MARK + " */", "a.css"), true);
  assert.equal(isSystemPadLine("-- " + PAD_MARK, "a.sql"), true);
  assert.equal(isSystemPadLine("REM " + PAD_MARK, "a.bat"), true);
  assert.equal(isSystemPadLine("% " + PAD_MARK, "a.tex"), true);
  assert.equal(isSystemPadLine("  // " + PAD_MARK + "\r", "a.js"), true, "CRLF 与缩进");
  assert.equal(isSystemPadLine("// " + PAD_MARK, "a.py"), false, "文件类型对应的形式不匹配");
  assert.equal(isSystemPadLine("let x = 1; // " + PAD_MARK, "a.js"), false);
  assert.equal(isSystemPadLine("// " + PAD_MARK, "unknown.ext"), true, "未知类型匹配任一形式");
  const here = path.dirname(fileURLToPath(import.meta.url));
  const one = fs.readFileSync(path.join(here, "..", "lines.js"), "utf8");
  const two = fs.readFileSync(path.join(here, "..", "..", "task-warden", "kernel", "lines.js"), "utf8");
  assert.equal(one, two);
});
