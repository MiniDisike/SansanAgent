import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "sansan-occ-anchors-"));
process.env.OPENCLAW_STATE_DIR = path.join(base, "state");
process.env.SAND_OCCUPANCY_MAP = path.join(base, "occupancy", "map.json");
const occ = await import("../occupancy-service.js");

const SRC = ["// head", "function a() {", "  const x = 1;", "  return x;", "}", "", "function b() {", "  return 2;", "}", ""].join("\n");

let n = 0;
function proj(src = SRC, name = "m.js") {
  const root = path.join(base, "p" + ++n);
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, name);
  fs.writeFileSync(file, src);
  return { root, file, read: () => fs.readFileSync(file, "utf8") };
}

function reset() {
  fs.rmSync(process.env.SAND_OCCUPANCY_MAP, { force: true });
  fs.rmSync(process.env.SAND_OCCUPANCY_MAP + ".lock", { force: true });
}

function caught(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail("expected an error");
}

function occupy(p, anchor, extra = {}) {
  return occ.occupy({ agent: "A", file: p.file, startAnchor: anchor, workspaceDir: p.root, ...extra });
}

function draftOf(unitId) {
  return occ.snapshot().units[unitId].draft;
}

test("锚点范围：字符串、注释、模板字面量与正则里的大括号不参与配对", () => {
  reset();
  const src = [
    "function a() {",
    "  const s = \"} not the end {\";",
    "  // } line comment {",
    "  /* } block { */",
    "  const t = `x ${ { a: 1 } } y`;",
    "  const u = `nested ${`inner ${2}`}`;",
    "  const re = /[{}]/g;",
    "  const d = 10 / 2;",
    "  return s.replace(re, \"}\");",
    "}",
    "",
    "function b() {",
    "  return 2;",
    "}",
  ].join("\n");
  const p = proj(src);
  const u = occupy(p, "function a() {");
  assert.equal(u.unit_line_count, 10);
  assert.equal(u.unit_line_1, "function a() {");
  assert.equal(draftOf(u.unit_id).split("\n").at(-1), "}");
});

test("锚点范围：嵌套函数与对象字面量按最外层配对", () => {
  reset();
  const src = [
    "function outer() {",
    "  function inner() {",
    "    return { a: 1 };",
    "  }",
    "  const cb = () => { return inner(); };",
    "  return cb();",
    "}",
    "",
  ].join("\n");
  const p = proj(src);
  const u = occupy(p, "function outer() {");
  assert.equal(u.unit_line_count, 7);
});

test("锚点范围：JSON 对象里的字符串大括号不提前结束", () => {
  reset();
  const src = ["{", '  "a": {', '    "text": "} not end {",', '    "x": 1', "  },", '  "b": 2', "}"].join("\n");
  const p = proj(src, "c.json");
  const u = occupy(p, '"a": {');
  assert.equal(u.unit_line_count, 4);
});

test("锚点范围：Markdown 标题到下一个同级或更高级标题，段落同理", () => {
  reset();
  const src = [
    "# Top",
    "intro",
    "",
    "## A",
    "a text",
    "more",
    "",
    "### A1",
    "nested",
    "",
    "## B",
    "b text",
  ].join("\n");
  const p = proj(src, "doc.md");
  const h = occupy(p, "## A\na text");
  assert.equal(h.unit_line_count, 6);
  assert.ok(!draftOf(h.unit_id).includes("## B"));
  const para = occupy(proj(src, "doc.md"), "a text");
  assert.equal(para.unit_line_count, 2);
  assert.equal(draftOf(para.unit_id), "a text\nmore");
});

test("锚点范围：end_anchor 结束在包含该唯一字符串的行", () => {
  reset();
  const src = ["function a() {", "  const x = 1;", "  if (x) {", "    return x;", "  }", "}", "", "function b() {", "  return 2;", "}"].join("\n");
  const p = proj(src);
  const u = occupy(p, "function a() {", { endAnchor: "    return x;" });
  assert.equal(u.unit_line_count, 4);
  assert.equal(draftOf(u.unit_id), ["function a() {", "  const x = 1;", "  if (x) {", "    return x;"].join("\n"));
  assert.equal(u.end_anchor, "    return x;");
});

test("锚点范围：Markdown 可用 end_anchor 覆盖标题规则", () => {
  reset();
  const src = ["## A", "one", "two", "", "## B"].join("\n");
  const p = proj(src, "doc.md");
  const u = occupy(p, "## A", { endAnchor: "two" });
  assert.equal(u.unit_line_count, 3);
  assert.equal(draftOf(u.unit_id), "## A\none\ntwo");
});

test("锚点范围：end_anchor 找不到 / 不唯一都有结构化错误", () => {
  reset();
  const p = proj(["E", "F", "dup", "G", "dup"].join("\n"), "demo.md");
  const missing = caught(() => occupy(p, "E", { endAnchor: "nope" }));
  assert.equal(missing.code, "anchor.not_found");
  assert.equal(missing.details.which, "end_anchor");
  assert.equal(missing.details.anchor, "nope");
  const ambiguous = caught(() => occupy(p, "E", { endAnchor: "dup" }));
  assert.equal(ambiguous.code, "anchor.ambiguous");
  assert.equal(ambiguous.details.which, "end_anchor");
  assert.deepEqual(ambiguous.details.candidates, [3, 5]);
});

test("锚点范围：起点不唯一返回候选行号与行内容", () => {
  reset();
  const p = proj(["function a() {", "  const dup = 1;", "}", "function b() {", "  const dup = 1;", "}"].join("\n"));
  const err = caught(() => occupy(p, "const dup = 1;"));
  assert.equal(err.code, "anchor.ambiguous");
  assert.deepEqual(err.details.candidates, [2, 5]);
  assert.deepEqual(
    err.details.candidate_lines.map((x) => x.line),
    [2, 5],
  );
  assert.equal(err.details.candidate_lines[0].text, "  const dup = 1;");
});

test("锚点范围：括号不配对时 anchor.not_found 带原因", () => {
  reset();
  const p = proj(["function a() {", "  if (x) {", "    return 1;", "  }"].join("\n"));
  const err = caught(() => occupy(p, "function a() {"));
  assert.equal(err.code, "anchor.not_found");
  assert.equal(err.details.reason, "unbalanced_braces");
});

test("write_patch：unified diff 字符串按单元内行号应用", () => {
  reset();
  const p = proj();
  const u = occupy(p, "function a() {");
  const patch = ["@@ -2,2 +2,3 @@", "-  const x = 1;", "-  return x;", "+  const x = 2;", "+  const y = 3;", "+  return x + y;"].join("\n");
  const r = occ.writePatch({ agent: "A", unitId: u.unit_id, patch });
  assert.equal(r.applied, 1);
  assert.equal(r.rejected, 0);
  assert.equal(r.unit_line_count, 5);
  assert.equal(r.file_on_disk_unchanged, true);
  assert.equal(draftOf(u.unit_id), ["function a() {", "  const x = 2;", "  const y = 3;", "  return x + y;", "}"].join("\n"));
  const event = occ.snapshot().events.filter((e) => e.kind === "write_unit").at(-1);
  assert.deepEqual(event.patch, { format: "unified", applied: 1, rejected: 0 });
});

test("write_patch：hunk 数组支持 diff 前缀与 delete/insert", () => {
  reset();
  const p = proj();
  const u = occupy(p, "function a() {");
  const r1 = occ.writePatch({ agent: "A", unitId: u.unit_id, patch: [{ start: 2, lines: ["-  const x = 1;", "+  const x = 42;"] }] });
  assert.equal(r1.applied, 1);
  assert.equal(r1.rejected, 0);
  assert.match(draftOf(u.unit_id), /const x = 42;/);
  const r2 = occ.writePatch({ agent: "A", unitId: u.unit_id, patch: [{ start: 2, delete: 0, lines: ["// inserted"] }] });
  assert.equal(r2.applied, 1);
  assert.equal(draftOf(u.unit_id).split("\n")[1], "// inserted");
  const r3 = occ.writePatch({ agent: "A", unitId: u.unit_id, patch: [{ start: 2, lines: ["// replaced"] }] });
  assert.equal(r3.applied, 1);
  assert.equal(draftOf(u.unit_id).split("\n")[1], "// replaced");
});

test("write_patch：默认全有或全无——任一 hunk 被拒给 patch.rejected(409)，草稿不变", () => {
  reset();
  const p = proj();
  const u = occupy(p, "function a() {");
  const before = draftOf(u.unit_id);
  const eventsBefore = occ.snapshot().events.filter((e) => e.kind === "write_unit").length;
  const err = caught(() =>
    occ.writePatch({
      agent: "A",
      unitId: u.unit_id,
      patch: [
        { start: 99, lines: ["+gone"] },
        { start: 2, lines: ["-not what is there", "+nope"] },
        { start: 3, lines: ["+  const z = 9;"] },
      ],
    }),
  );
  assert.equal(err.code, "patch.rejected");
  assert.equal(err.status, 409);
  assert.equal(err.retryable, true);
  assert.ok(Array.isArray(err.nextActions) && err.nextActions.some((x) => x.includes("partial:true")));
  assert.equal(err.details.unit_id, u.unit_id);
  assert.equal(err.details.applied, 0);
  assert.equal(err.details.rejected, 2);
  assert.equal(err.details.total_hunks, 3);
  assert.equal(err.details.draft_unchanged, true);
  assert.deepEqual(err.details.rejected_hunks.map((h) => h.reason), ["out_of_range", "context_mismatch"]);
  assert.equal(draftOf(u.unit_id), before);
  assert.equal(occ.snapshot().events.filter((e) => e.kind === "write_unit").length, eventsBefore);
});

test("write_patch：显式 partial:true 才部分应用有效 hunk，并保留 rejected_hunks", () => {
  reset();
  const p = proj();
  const u = occupy(p, "function a() {");
  const r = occ.writePatch({
    agent: "A",
    unitId: u.unit_id,
    partial: true,
    patch: [
      { start: 99, lines: ["+gone"] },
      { start: 2, lines: ["-not what is there", "+nope"] },
      { start: 3, lines: ["+  const z = 9;"] },
    ],
  });
  assert.equal(r.applied, 1);
  assert.equal(r.rejected, 2);
  assert.equal(r.partial, true);
  assert.deepEqual(r.rejected_hunks.map((h) => h.reason), ["out_of_range", "context_mismatch"]);
  assert.equal(draftOf(u.unit_id).split("\n")[2], "  const z = 9;");
});

test("write_patch：结果超出行预算时报 line.budget 且草稿不变", () => {
  reset();
  const p = proj();
  const ua = occupy(p, "function a() {");
  occ.occupy({ agent: "B", file: p.file, startAnchor: "function b() {", workspaceDir: p.root });
  const before = draftOf(ua.unit_id);
  const err = caught(() => occ.writePatch({ agent: "A", unitId: ua.unit_id, patch: [{ start: 4, delete: 0, lines: ["  const extra = 1;"] }] }));
  assert.equal(err.code, "LINE_BUDGET_EXCEEDED");
  assert.equal(err.details.code, "line.budget");
  assert.equal(err.details.budget, 4);
  assert.equal(err.details.lines, 5);
  assert.equal(err.details.over, 1);
  assert.ok(err.details.blocking_unit_ids.length === 1);
  assert.equal(err.retryable, true);
  assert.equal(draftOf(ua.unit_id), before);
});

test("write_patch：takeover 单元的显式行预算同样生效", () => {
  reset();
  const p = proj();
  const ua = occupy(p, "function a() {");
  occ.writeUnit({ agent: "A", unitId: ua.unit_id, content: "function a() {\n  return 1;\n}" });
  const sealed = occ.sealUnit({ agent: "A", unitId: ua.unit_id });
  const t = occ.takeoverUnit({ agent: "B", unitId: ua.unit_id });
  assert.equal(t.line_budget, sealed.line_count);
  const err = caught(() => occ.writePatch({ agent: "B", unitId: t.unit_id, patch: [{ start: 2, delete: 0, lines: ["+  const q = 2;"] }] }));
  assert.equal(err.details.code, "line.budget");
  assert.equal(err.details.budget, t.line_budget);
});

test("write_patch：格式非法给 patch.invalid", () => {
  reset();
  const p = proj();
  const u = occupy(p, "function a() {");
  const err = caught(() => occ.writePatch({ agent: "A", unitId: u.unit_id, patch: "not a diff" }));
  assert.equal(err.code, "patch.invalid");
  const err2 = caught(() => occ.writePatch({ agent: "A", unitId: u.unit_id, patch: [{ lines: ["+x"] }] }));
  assert.equal(err2.code, "patch.invalid");
});

test("write 整段写入仍工作并与 write_patch 共用 write_unit 事件", () => {
  reset();
  const p = proj();
  const u = occupy(p, "function a() {");
  const w = occ.writeUnit({ agent: "A", unitId: u.unit_id, content: "function a() {\n  return 7;\n}" });
  assert.equal(w.unit_line_count, 3);
  const r = occ.writePatch({ agent: "A", unitId: u.unit_id, patch: [{ start: 2, lines: ["-  return 7;", "+  return 8;"] }] });
  assert.equal(r.applied, 1);
  occ.commitUnit({ agent: "A", unitId: u.unit_id });
  assert.match(p.read(), /function a\(\) \{\n  return 8;\n\}/);
  assert.match(p.read(), /function b\(\) \{/);
});

test("write：content 非字符串给 invalid_param(400) 而非 500", () => {
  reset();
  const p = proj();
  const u = occupy(p, "function a() {");
  const err = caught(() => occ.writeUnit({ agent: "A", unitId: u.unit_id, content: 123 }));
  assert.equal(err.code, "invalid_param");
  assert.equal(err.status, 400);
  assert.equal(err.details.param, "content");
  assert.equal(err.retryable, false);
  assert.ok(Array.isArray(err.nextActions) && err.nextActions.length > 0);
});
