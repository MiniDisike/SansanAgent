import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "sansan-occ-stale-"));
process.env.OPENCLAW_STATE_DIR = path.join(base, "state");
process.env.SAND_OCCUPANCY_MAP = path.join(base, "occupancy", "map.json");
process.env.SANSAN_TELEMETRY_DIR = path.join(base, "telemetry");
const occ = await import("../occupancy-service.js");
const { PAD_MARK } = await import("../lines.js");

const SRC = [
  "// head",
  "function a() {",
  "  const x = 1;",
  "  return x;",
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
  return { root, file, read: () => fs.readFileSync(file, "utf8") };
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

const occupy = (p, anchor, agent = "A") => occ.occupy({ agent, file: p.file, startAnchor: anchor, workspaceDir: p.root });

test("unit.stale：commit/seal 前盘外改动单元内部 → 409，不覆盖磁盘、草稿/状态保留，附差异摘要与 nextActions", () => {
  reset();
  const p = proj();
  const u = occupy(p, "function a() {");
  occ.writeUnit({ agent: "A", unitId: u.unit_id, content: "function a() {\n  const x = 2;\n  return x;\n}" });
  const beforeDraft = occ.snapshot().units[u.unit_id].draft;
  const diskBefore = fs.readFileSync(p.file, "utf8");
  const edited = diskBefore.replace("  const x = 1;", "  const x = 1; // out-of-band");
  fs.writeFileSync(p.file, edited);
  const err = caught(() => occ.commitUnit({ agent: "A", unitId: u.unit_id }));
  assert.equal(err.code, "unit.stale");
  assert.equal(err.status, 409);
  assert.equal(err.retryable, false);
  assert.ok(err.nextActions.some((x) => x.includes("overwrite:true")));
  assert.equal(err.details.reason, "disk_span_changed");
  assert.equal(err.details.baseline_source, "original_span");
  assert.equal(err.details.first_diff.unit_line, 2);
  assert.match(err.details.first_diff.actual, /out-of-band/);
  assert.equal(err.details.diff_summary.removed, 1);
  assert.equal(err.details.diff_summary.added, 1);
  assert.equal(err.details.expected_sha256.length, 16);
  assert.equal(err.details.actual_sha256.length, 16);
  assert.equal(fs.readFileSync(p.file, "utf8"), edited, "未覆盖磁盘");
  assert.equal(occ.snapshot().units[u.unit_id].status, "occupied");
  assert.equal(occ.snapshot().units[u.unit_id].draft, beforeDraft);
  assert.ok(!occ.snapshot().events.some((e) => e.kind === "commit_unit"));

  const sealed = caught(() => occ.sealUnit({ agent: "A", unitId: u.unit_id }));
  assert.equal(sealed.code, "unit.stale");
  assert.equal(sealed.status, 409);
  assert.equal(fs.readFileSync(p.file, "utf8"), edited);
  assert.equal(occ.snapshot().units[u.unit_id].status, "occupied");

  const ok = occ.commitUnit({ agent: "A", unitId: u.unit_id, overwrite: true });
  assert.equal(ok.status, "committed");
  assert.equal(ok.overwrite, true);
  assert.match(p.read(), /const x = 2;/);
  assert.ok(occ.snapshot().events.some((e) => e.kind === "commit_unit" && e.overwrite === true));
});

test("unit.stale 不误报：并行上方提交/补行/GC、cleanup_pads、自身多次 write/write_patch、单元外 drop_comments、seal→takeover", () => {
  reset();
  const p = proj(SRC + "\n// tail\n");
  const ua = occupy(p, "function a() {", "A");
  const ub = occupy(p, "function b() {", "B");
  occ.writeUnit({ agent: "A", unitId: ua.unit_id, content: "function a() {\n  return 3;\n}" });
  occ.commitUnit({ agent: "A", unitId: ua.unit_id });
  assert.ok(p.read().includes(PAD_MARK), "上方变短应补 pad");

  occ.writeUnit({ agent: "B", unitId: ub.unit_id, content: "function b() {\n  return 20;\n}" });
  const wp = occ.writePatch({ agent: "B", unitId: ub.unit_id, patch: [{ start: 2, lines: ["-  return 20;", "+  return 21;"] }] });
  assert.equal(wp.rejected, 0);
  occ.writeUnit({ agent: "B", unitId: ub.unit_id, content: "function b() {\n  return 22;\n}" });

  const cleanErr = caught(() => occ.cleanupPads({ file: p.file, workspaceDir: p.root }));
  assert.equal(cleanErr.code, "UNITS_ACTIVE");

  const full = occ.readComments({ file: p.file, workspaceDir: p.root, mode: "full" });
  const head = full.comments.find((c) => c.text.includes("head"));
  assert.ok(head, "应有顶部注释");
  const dropped = occ.dropComments({ agent: "A", file: p.file, workspaceDir: p.root, commentIds: [head.id] });
  assert.equal(dropped.dropped[0].id, head.id);
  assert.ok(dropped.padded >= 1, "上方注释删除后补行顶住下方活跃单元");

  const cB = occ.commitUnit({ agent: "B", unitId: ub.unit_id });
  assert.equal(cB.status, "committed");
  assert.match(p.read(), /return 22;/);
  assert.ok(!p.read().includes("// head"));

  const uc = occupy(p, "function a() {", "C");
  occ.writeUnit({ agent: "C", unitId: uc.unit_id, content: "function a() {\n  return 30;\n}" });
  occ.sealUnit({ agent: "C", unitId: uc.unit_id });
  const td = occ.takeoverUnit({ agent: "D", unitId: uc.unit_id });
  fs.writeFileSync(p.file, "// shifted above\n" + p.read());
  occ.writeUnit({ agent: "D", unitId: td.unit_id, content: "function a() {\n  return 31;\n}" });
  const cd = occ.commitUnit({ agent: "D", unitId: td.unit_id });
  assert.equal(cd.status, "committed");
  assert.match(p.read(), /return 31;/);
});

test("锚点行被盘外改动仍 anchor.not_found（不静默覆盖）；release 后重新 occupy 可恢复", () => {  reset();
  const p = proj();
  const u = occupy(p, "function a() {");
  occ.writeUnit({ agent: "A", unitId: u.unit_id, content: "function a() {\n  const x = 2;\n  return x;\n}" });
  const edited = p.read().replace("function a() {", "function a(flag) {");
  fs.writeFileSync(p.file, edited);
  const err = caught(() => occ.commitUnit({ agent: "A", unitId: u.unit_id }));
  assert.equal(err.code, "anchor.not_found");
  assert.equal(fs.readFileSync(p.file, "utf8"), edited, "锚点失效不覆盖磁盘");
  occ.releaseUnit({ agent: "A", unitId: u.unit_id });
  const u2 = occupy(p, "function a(flag) {");
  occ.writeUnit({ agent: "A", unitId: u2.unit_id, content: "function a(flag) {\n  const x = 3;\n  return x;\n}" });
  const c = occ.commitUnit({ agent: "A", unitId: u2.unit_id });
  assert.equal(c.status, "committed");
  assert.match(p.read(), /const x = 3;/);
  assert.match(p.read(), /function a\(flag\) \{/);
});

test("drop_comments 不得修改自己活跃写单元内部；单元外删除仍可用", () => {
  reset();
  const src = ["// head", "function a() {", "  // 密语甲", "  const x = 1;", "  return x;", "}", ""].join("\n");
  const p = proj(src);
  const u = occupy(p, "function a() {", "A");
  const full = occ.readComments({ file: p.file, workspaceDir: p.root, mode: "full" });
  const inner = full.comments.find((c) => String(c.text).includes("密语甲"));
  assert.ok(inner);
  const before = p.read();
  const err = caught(() => occ.dropComments({ agent: "A", file: p.file, workspaceDir: p.root, commentIds: [inner.id] }));
  assert.equal(err.code, "occupancy.conflict");
  assert.equal(err.status, 409);
  assert.equal(err.details.own_unit, true);
  assert.equal(err.details.unit_id, u.unit_id);
  assert.ok(err.nextActions.some((x) => x.includes("write/write_patch")));
  assert.equal(p.read(), before, "自己的活跃单元内部不被 drop_comments 改动");

  const head = full.comments.find((c) => String(c.text).includes("head"));
  const ok = occ.dropComments({ agent: "A", file: p.file, workspaceDir: p.root, commentIds: [head.id] });
  assert.equal(ok.dropped[0].id, head.id);
  assert.ok(ok.padded >= 1);
  occ.writeUnit({ agent: "A", unitId: u.unit_id, content: "function a() {\n  // 密语甲\n  const x = 1;\n  return x;\n}" });
  const c = occ.commitUnit({ agent: "A", unitId: u.unit_id });
  assert.equal(c.status, "committed");
  assert.ok(!p.read().includes("// head"));
  assert.match(p.read(), /密语甲/);
});

test("seal 遇 unit.stale 同样拒绝；overwrite:true 才覆盖并记事件", () => {
  reset();
  const p = proj();
  const u = occupy(p, "function a() {");
  occ.writeUnit({ agent: "A", unitId: u.unit_id, content: "function a() {\n  const x = 6;\n  return x;\n}" });
  fs.writeFileSync(p.file, p.read().replace("  const x = 1;", "  const x = 1; // ext"));
  const err = caught(() => occ.sealUnit({ agent: "A", unitId: u.unit_id }));
  assert.equal(err.code, "unit.stale");
  assert.equal(err.status, 409);
  assert.ok(p.read().includes("// ext"));
  assert.equal(occ.snapshot().units[u.unit_id].status, "occupied");
  const s = occ.sealUnit({ agent: "A", unitId: u.unit_id, overwrite: true });
  assert.equal(s.status, "sealed");
  assert.equal(s.overwrite, true);
  assert.equal(occ.snapshot().units[u.unit_id].status, "sealed");
  assert.match(p.read(), /const x = 6;/);
  assert.ok(occ.snapshot().events.some((e) => e.kind === "seal_unit" && e.overwrite === true));
});
