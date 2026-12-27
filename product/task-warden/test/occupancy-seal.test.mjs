import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "sansan-seal-"));
process.env.OPENCLAW_STATE_DIR = path.join(base, "state");
const occ = await import("../../occupancy/occupancy-service.js");
const { PAD_MARK } = await import("../kernel/lines.js");

const SRC = ["// head", "function a() {", "  const x = 1;", "  const y = 2;", "  return x + y;", "}", "", "function b() {", "  return 2;", "}", "", "function c() {", "  return 3;", "}", ""].join("\n");
let n = 0;
function proj(src = SRC, name = "m.js") {
  const root = path.join(base, "p" + ++n);
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  const f = path.join(root, name);
  fs.writeFileSync(f, src);
  return { root, f, read: () => fs.readFileSync(f, "utf8"), lines: () => fs.readFileSync(f, "utf8").split("\n").length };
}
const lineOf = (text, needle) => text.split("\n").findIndex((l) => l.includes(needle)) + 1;

test("并行局部确定：A 封板 a()（变短）⇒ 自动补占位注释行，整文件总行数不变，B 的全局行号不漂移", () => {
  const p = proj();
  const before = p.lines();
  const ua = occ.occupy({ agent: "A", file: p.f, startAnchor: "function a() {", workspaceDir: p.root });
  const ub = occ.occupy({ agent: "B", file: p.f, startAnchor: "function b() {", workspaceDir: p.root });
  const bLine = lineOf(p.read(), "function b()");
  occ.writeUnit({ agent: "A", unitId: ua.unit_id, content: "function a() {\n  return 3;\n}" });
  const r = occ.sealUnit({ agent: "A", unitId: ua.unit_id, handoverTo: "C", note: "a() 完成" });
  assert.equal(r.status, "sealed");
  assert.equal(r.total_lines_before, r.total_lines_after);
  assert.equal(p.lines(), before, "总行数必须不变");
  assert.equal(r.padded, 2);
  assert.ok(p.read().includes("  // " + PAD_MARK), "占位行缩进跟随块内");
  assert.equal(lineOf(p.read(), "function b()"), bLine, "B 的全局行号不漂移");
  occ.writeUnit({ agent: "B", unitId: ub.unit_id, content: "function b() {\n  return 22;\n}" });
  occ.commitUnit({ agent: "B", unitId: ub.unit_id });
  assert.ok(p.read().includes("return 22;"));
  assert.ok(p.read().includes("return 3;"));
});

test("超出行预算：下方还有并行单元 ⇒ 显式 LINE_BUDGET_EXCEEDED + 协商信息；下方单元提交后允许扩行", () => {
  const p = proj();
  const ua = occ.occupy({ agent: "A", file: p.f, startAnchor: "function a() {", workspaceDir: p.root });
  const ub = occ.occupy({ agent: "B", file: p.f, startAnchor: "function c() {", workspaceDir: p.root });
  const long = "function a() {\n" + Array.from({ length: 8 }, (_, i) => "  const v" + i + " = " + i + ";").join("\n") + "\n  return 0;\n}";
  occ.writeUnit({ agent: "A", unitId: ua.unit_id, content: long });
  let err;
  try {
    occ.sealUnit({ agent: "A", unitId: ua.unit_id });
  } catch (e) {
    err = e;
  }
  assert.equal(err?.code, "LINE_BUDGET_EXCEEDED");
  assert.match(err.message, /B:unit-/);
  assert.deepEqual(err.detail.blocking.map((x) => x.agent), ["B"]);
  assert.equal(occ.snapshot().units[ua.unit_id].status, "occupied", "报错不丢草稿、不改状态");
  occ.commitUnit({ agent: "B", unitId: ub.unit_id });
  const r = occ.sealUnit({ agent: "A", unitId: ua.unit_id });
  assert.equal(r.status, "sealed");
  assert.equal(r.total_lines_after - r.total_lines_before, 6, "无人在下方写时允许扩行（显式记账）");
});

test("单人开发不受影响：同文件没有别的窗口在写 ⇒ commit_unit 自由改行数（不二极管）", () => {
  const p = proj();
  const ua = occ.occupy({ agent: "A", file: p.f, startAnchor: "function b() {", workspaceDir: p.root });
  occ.writeUnit({ agent: "A", unitId: ua.unit_id, content: "function b() {\n  const z = 1;\n  return z + 1;\n}" });
  const r = occ.commitUnit({ agent: "A", unitId: ua.unit_id });
  assert.equal(r.conserved, false);
  assert.equal(r.total_lines_after - r.total_lines_before, 1);
});

test("封板后：别人 occupy 覆盖 ⇒ 拒；非指定接手人 takeover ⇒ 拒；指定接手人 takeover ⇒ 行预算不变，继续守恒", () => {
  const p = proj();
  const ua = occ.occupy({ agent: "A", file: p.f, startAnchor: "function a() {", workspaceDir: p.root });
  occ.writeUnit({ agent: "A", unitId: ua.unit_id, content: "function a() {\n  return 3;\n}" });
  const s = occ.sealUnit({ agent: "A", unitId: ua.unit_id, handoverTo: "C" });
  assert.throws(() => occ.occupy({ agent: "D", file: p.f, startAnchor: "function a() {", workspaceDir: p.root }), /sealed/);
  assert.throws(() => occ.takeoverUnit({ agent: "D", unitId: ua.unit_id }), /移交给 C/);
  const t = occ.takeoverUnit({ agent: "C", unitId: ua.unit_id });
  assert.equal(t.line_budget, s.line_count);
  const before = p.lines();
  const other = occ.occupy({ agent: "E", file: p.f, startAnchor: "function c() {", workspaceDir: p.root });
  occ.writeUnit({ agent: "C", unitId: t.unit_id, content: "function a() {\n  const k = 4;\n}" });
  occ.commitUnit({ agent: "C", unitId: t.unit_id });
  assert.equal(p.lines(), before, "接手后提交仍守恒（回收占位行）");
  assert.ok(p.read().includes("const k = 4;"));
  assert.equal(occ.snapshot().units[ua.unit_id].status, "handed_over");
  occ.commitUnit({ agent: "E", unitId: other.unit_id });
});

test("不能插注释的格式（JSON）：并行时行数不符 ⇒ LINE_PAD_UNSUPPORTED 显式报错", () => {
  const p = proj('{\n  "a": {\n    "x": 1,\n    "y": 2\n  },\n  "b": {\n    "z": 3\n  }\n}\n', "c.json");
  const ua = occ.occupy({ agent: "A", file: p.f, startAnchor: '"a": {', workspaceDir: p.root });
  occ.occupy({ agent: "B", file: p.f, startAnchor: '"b": {', workspaceDir: p.root });
  occ.writeUnit({ agent: "A", unitId: ua.unit_id, content: '  "a": { "x": 1 },' });
  assert.throws(() => occ.commitUnit({ agent: "A", unitId: ua.unit_id }), /LINE_PAD_UNSUPPORTED/);
});
