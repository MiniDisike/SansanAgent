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

test("Rust 锚点扫描：生命周期、字符字面量、原始字符串、嵌套块注释、属性/文档注释与链式块", () => {
  reset();
  const src = [
    "fn alpha<'a>(s: &'a str) -> char {",
    "    let open = '{';",
    "    let close = '}';",
    '    let raw = r#"}"#;',
    "    /* outer /* nested } */ still comment */",
    "    let c = s.chars().next().unwrap_or(open);",
    "    if c == close { c } else { open }",
    "}",
    "",
    "#[inline]",
    "pub fn beta() -> i32 {",
    "    if true {",
    "        1",
    "    } else {",
    "        2",
    "    }",
    "}",
    "",
    "/// doc comment",
    "pub struct S {",
    "    v: i32,",
    "}",
    "",
    "pub fn gamma() -> i32 {",
    "    let x = 1;",
    "    x",
    "}",
  ].join("\n");
  const p = proj(src, "lib.rs");
  const a = occupy(p, "fn alpha<'a>");
  assert.equal(a.global_start_line, 1);
  assert.equal(a.global_end_line, 8);
  assert.ok(draftOf(a.unit_id).endsWith("}"));
  const b = occupy(p, "#[inline]");
  assert.equal(b.global_start_line, 10);
  assert.equal(b.global_end_line, 17);
  assert.ok(draftOf(b.unit_id).startsWith("#[inline]\npub fn beta()"));
  const s = occupy(p, "/// doc comment");
  assert.equal(s.global_start_line, 19);
  assert.equal(s.global_end_line, 22);
  const g = occupy(proj(src, "lib.rs"), "pub fn gamma() -> i32 {");
  assert.equal(g.global_start_line, 24);
  assert.equal(g.global_end_line, 27);
});

test("Rust 锚点扫描：非 .rs 文件不被误判为 Rust（# 仍按非 Rust 注释处理，JS 正则正常）", () => {
  reset();
  const src = ["function a() {", "  const re = /[{}]/g;", "  // }", "  return re.test('}');", "}", "", "function b() {", "  return 2;", "}"].join("\n");
  const p = proj(src, "m.js");
  const u = occupy(p, "function a() {");
  assert.equal(u.unit_line_count, 5);
  // 非 .rs 但无扩展名且具有 Rust 特征时按 Rust 扫描
  const rp = proj(["fn a<'a>(x: &'a str) -> char {", "    '{'", "}", ""].join("\n"), "script");
  const ru = occupy(rp, "fn a<'a>");
  assert.equal(ru.unit_line_count, 3);
});

test("end_anchor exclusive：end_inclusive:false / end_exclusive:true 不包含 end_anchor 所在行并回执范围", () => {
  reset();
  const src = ["function a() {", "  const x = 1;", "}", "function b() {", "  return 2;", "}"].join("\n");
  const p = proj(src);
  const u = occ.occupy({ agent: "A", file: p.file, startAnchor: "function a() {", endAnchor: "function b() {", endExclusive: true, workspaceDir: p.root });
  assert.equal(u.unit_line_count, 3);
  assert.equal(draftOf(u.unit_id), ["function a() {", "  const x = 1;", "}"].join("\n"));
  assert.equal(u.global_start_line, 1);
  assert.equal(u.global_end_line, 3);
  assert.equal(u.end_inclusive, false);
  assert.equal(u.end_exclusive, true);
  occ.writeUnit({ agent: "A", unitId: u.unit_id, content: "function a() {\n  const x = 2;\n}" });
  const sealed = occ.sealUnit({ agent: "A", unitId: u.unit_id });
  assert.equal(sealed.line_count, 3);
  const t = occ.takeoverUnit({ agent: "B", unitId: u.unit_id });
  assert.equal(t.end_exclusive, true);
  assert.equal(t.end_inclusive, false);
  assert.equal(t.global_start_line, 1);
  assert.equal(t.global_end_line, 3);
  occ.releaseUnit({ agent: "B", unitId: t.unit_id });
  assert.match(p.read(), /const x = 2;/);
  assert.match(p.read(), /function b\(\) \{\n  return 2;\n\}/);

  // end_inclusive:false 等价于 end_exclusive:true
  const p2 = proj(src);
  const u2 = occ.occupy({ agent: "A", file: p2.file, startAnchor: "function a() {", endAnchor: "function b() {", endInclusive: false, workspaceDir: p2.root });
  assert.equal(u2.unit_line_count, 3);
  assert.equal(u2.end_exclusive, true);
  assert.equal(u2.global_end_line, 3);

  // 默认 inclusive：包含 end_anchor 整行，回执字段互补
  const p3 = proj(src);
  const u3 = occupy(p3, "function a() {", { endAnchor: "function b() {" });
  assert.equal(u3.unit_line_count, 4);
  assert.equal(u3.global_start_line, 1);
  assert.equal(u3.global_end_line, 4);
  assert.equal(u3.end_inclusive, true);
  assert.equal(u3.end_exclusive, false);

  // 同文件不同 exclusive 单元互不重叠：b 从 b 行开始不包含 a
  const p4 = proj(src);
  const ua = occ.occupy({ agent: "A", file: p4.file, startAnchor: "function a() {", endAnchor: "function b() {", endExclusive: true, workspaceDir: p4.root });
  const ub = occ.occupy({ agent: "B", file: p4.file, startAnchor: "function b() {", workspaceDir: p4.root });
  assert.ok(ua.unit_id && ub.unit_id);
  occ.releaseUnit({ agent: "A", unitId: ua.unit_id });
  occ.releaseUnit({ agent: "B", unitId: ub.unit_id });
});

test("end_anchor exclusive：同一行空范围 / 参数冲突 / 缺 end_anchor 返回 400", () => {
  reset();
  const src = ["function a() {", "  const x = 1;", "}"].join("\n");
  const p = proj(src);
  const same = caught(() => occ.occupy({ agent: "A", file: p.file, startAnchor: "  const x = 1;", endAnchor: "  const x = 1;", endExclusive: true, workspaceDir: p.root }));
  assert.equal(same.code, "anchor.empty_range");
  assert.equal(same.status, 400);
  assert.equal(same.details.reason, "empty_range");
  assert.equal(same.details.end_exclusive, true);

  const conflict = caught(() => occ.occupy({ agent: "A", file: p.file, startAnchor: "function a() {", endAnchor: "  const x = 1;", endInclusive: true, endExclusive: true, workspaceDir: p.root }));
  assert.equal(conflict.code, "invalid_param");
  assert.equal(conflict.status, 400);

  const conflict2 = caught(() => occ.occupy({ agent: "A", file: p.file, startAnchor: "function a() {", endAnchor: "  const x = 1;", endInclusive: false, endExclusive: false, workspaceDir: p.root }));
  assert.equal(conflict2.code, "invalid_param");
  assert.equal(conflict2.status, 400);

  const missingEnd = caught(() => occ.occupy({ agent: "A", file: p.file, startAnchor: "function a() {", endExclusive: true, workspaceDir: p.root }));
  assert.equal(missingEnd.code, "invalid_param");
  assert.equal(missingEnd.status, 400);
  assert.equal(missingEnd.details.reason, "end_anchor_required");

  const badType = caught(() => occ.occupy({ agent: "A", file: p.file, startAnchor: "function a() {", endAnchor: "  const x = 1;", endExclusive: "yes", workspaceDir: p.root }));
  assert.equal(badType.code, "invalid_param");
  assert.equal(badType.status, 400);
});

test("write：content 为空字符串/仅换行/纯空白返回 400 且草稿不变", () => {
  reset();
  const p = proj();
  const u = occupy(p, "function a() {");
  const before = draftOf(u.unit_id);
  for (const content of ["", "\n", "\r\n", "   \n\t\n"]) {
    const err = caught(() => occ.writeUnit({ agent: "A", unitId: u.unit_id, content }));
    assert.equal(err.code, "invalid_param");
    assert.equal(err.status, 400);
    assert.equal(err.details.param, "content");
    assert.equal(err.details.reason, "empty_content");
    assert.equal(err.retryable, false);
    assert.ok(Array.isArray(err.nextActions) && err.nextActions.length > 0);
  }
  assert.equal(draftOf(u.unit_id), before);
});

test("写盘重试：rename 瞬时 EPERM 自动重试成功，失败时清理 .tmp 并返回结构化 503", () => {
  reset();
  const p = proj();
  const delaysBefore = process.env.SANSAN_WRITE_RETRY_MS;
  process.env.SANSAN_WRITE_RETRY_MS = "0,0,0";
  const origRename = fs.renameSync;
  try {
    // 1) map 写盘遇到一次 EPERM 后重试成功
    let mapFailures = 1;
    fs.renameSync = function (from, to) {
      if (String(to).endsWith("map.json") && mapFailures > 0) {
        mapFailures -= 1;
        const err = new Error("EPERM: operation not permitted, rename");
        err.code = "EPERM";
        err.syscall = "rename";
        throw err;
      }
      return origRename.call(fs, from, to);
    };
    const u = occupy(p, "function a() {");
    assert.ok(u.unit_id);
    assert.equal(mapFailures, 0);
    fs.renameSync = origRename;

    // 2) 目标文件 rename 遇到一次 EPERM 后重试成功
    let fileFailures = 1;
    fs.renameSync = function (from, to) {
      if (String(to) === p.file && fileFailures > 0) {
        fileFailures -= 1;
        const err = new Error("EPERM: operation not permitted, rename");
        err.code = "EPERM";
        err.syscall = "rename";
        throw err;
      }
      return origRename.call(fs, from, to);
    };
    occ.writeUnit({ agent: "A", unitId: u.unit_id, content: "function a() {\n  const x = 2;\n  return x;\n}" });
    const committed = occ.commitUnit({ agent: "A", unitId: u.unit_id });
    assert.equal(committed.status, "committed");
    assert.equal(fileFailures, 0);
    assert.match(p.read(), /const x = 2/);
    assert.deepEqual(fs.readdirSync(p.root).filter((f) => f.includes(".tmp")), []);

    // 3) 持续 EPERM：重试耗尽后抛 disk.write_failed(503, retryable)，不留 .tmp，不乱改文件
    const p2 = proj();
    const u2 = occupy(p2, "function a() {");
    const before = p2.read();
    occ.writeUnit({ agent: "A", unitId: u2.unit_id, content: "function a() {\n  const x = 9;\n}" });
    let calls = 0;
    fs.renameSync = function () {
      calls += 1;
      const err = new Error("EPERM: operation not permitted, rename");
      err.code = "EPERM";
      err.syscall = "rename";
      throw err;
    };
    const err = caught(() => occ.commitUnit({ agent: "A", unitId: u2.unit_id }));
    fs.renameSync = origRename;
    assert.equal(err.code, "disk.write_failed");
    assert.equal(err.status, 503);
    assert.equal(err.retryable, true);
    assert.equal(err.details.error_code, "EPERM");
    assert.equal(err.details.syscall, "rename");
    assert.equal(err.details.retryable, true);
    assert.equal(err.details.attempts, 4);
    assert.ok(calls >= 4);
    assert.ok(Array.isArray(err.nextActions) && err.nextActions.some((x) => x.includes("重试")));
    assert.equal(p2.read(), before);
    assert.deepEqual(fs.readdirSync(p2.root).filter((f) => f.includes(".tmp")), []);
    // 单元仍是 occupied，之后可再次 commit 成功
    const retry = occ.commitUnit({ agent: "A", unitId: u2.unit_id });
    assert.equal(retry.status, "committed");
    assert.match(p2.read(), /const x = 9/);

    // 4) 非瞬时错误不重试，返回 500 且 retryable:false
    const p3 = proj();
    const u3 = occupy(p3, "function a() {");
    occ.writeUnit({ agent: "A", unitId: u3.unit_id, content: "function a() {\n  const z = 3;\n}" });
    let calls3 = 0;
    fs.renameSync = function () {
      calls3 += 1;
      const err = new Error("ENOSPC: no space left on device");
      err.code = "ENOSPC";
      err.syscall = "rename";
      throw err;
    };
    const err3 = caught(() => occ.commitUnit({ agent: "A", unitId: u3.unit_id }));
    fs.renameSync = origRename;
    assert.equal(err3.code, "disk.write_failed");
    assert.equal(err3.status, 500);
    assert.equal(err3.retryable, false);
    assert.equal(err3.details.attempts, 1);
    assert.equal(calls3, 1);
    assert.deepEqual(fs.readdirSync(p3.root).filter((f) => f.includes(".tmp")), []);
  } finally {
    fs.renameSync = origRename;
    if (delaysBefore === undefined) delete process.env.SANSAN_WRITE_RETRY_MS;
    else process.env.SANSAN_WRITE_RETRY_MS = delaysBefore;
  }
});
