import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "sansan-collab-defects-"));
const stateRoot = path.join(base, "state");
process.env.OPENCLAW_STATE_DIR = stateRoot;
process.env.SAND_OCCUPANCY_MAP = path.join(base, "occupancy", "map.json");
process.env.SANSAN_TELEMETRY_DIR = path.join(base, "telemetry");
delete process.env.SANSAN_WORKSPACE_DIR;
const stateDir = path.join(stateRoot, "task-warden");

const occ = await import("../../occupancy/occupancy-service.js");
const { createCollab } = await import("../kernel/index.js");

const SRC = "// head\nfunction a() {\n  const x = 1;\n  return x;\n}\n\nfunction b() {\n  return 2;\n}\n";
let n = 0;

function resetMap() {
  fs.rmSync(process.env.SAND_OCCUPANCY_MAP, { force: true });
  fs.rmSync(process.env.SAND_OCCUPANCY_MAP + ".lock", { force: true });
  fs.rmSync(process.env.SANSAN_TELEMETRY_DIR, { recursive: true, force: true });
}

function setup(src = SRC) {
  const root = path.join(base, "p" + ++n);
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.writeFileSync(path.join(root, "m.js"), src);
  const collab = createCollab({ stateDir, resolveRoot: () => root, occupancy: occ });
  return { root, collab, file: path.join(root, "m.js"), read: () => fs.readFileSync(path.join(root, "m.js"), "utf8") };
}

const call = (c, agentId, action, body = {}) => c.handle({ agentId, action, body });

test("显式 root 下相对 file 按请求 root 解析；缺文件 file.not_found；绝对越界 root.mismatch；非目录/缺 file 400", async () => {
  resetMap();
  const rolesRoot = path.join(base, "roles-proj");
  const reqRoot = path.join(base, "req-proj");
  fs.mkdirSync(rolesRoot, { recursive: true });
  fs.mkdirSync(reqRoot, { recursive: true });
  fs.writeFileSync(path.join(rolesRoot, "m.js"), SRC);
  fs.writeFileSync(path.join(reqRoot, "m.js"), SRC);
  const rolesFile = path.join(stateRoot, "sansan-roles", "projects.json");
  fs.mkdirSync(path.dirname(rolesFile), { recursive: true });
  fs.writeFileSync(rolesFile, JSON.stringify({ currentId: "rp", projects: [{ id: "rp", path: rolesRoot }] }));
  try {
    const s = setup();
    const ctx = await call(s.collab, "hermes", "context", { root: reqRoot });
    assert.equal(ctx.status, 200, JSON.stringify(ctx.body));
    assert.equal(ctx.body.rootMismatch.code, "root.mismatch");
    const rev = ctx.body.briefingRev;
    const o = await call(s.collab, "hermes", "occupy", { root: reqRoot, file: "m.js", start_anchor: "function a() {", briefingRev: rev });
    assert.equal(o.status, 200, JSON.stringify(o.body));
    assert.equal(o.body.file, path.join(reqRoot, "m.js"));
    const w = await call(s.collab, "hermes", "write", { root: reqRoot, unit_id: o.body.unit_id, content: "function a() {\n  return 9;\n}", briefingRev: rev });
    assert.equal(w.status, 200, JSON.stringify(w.body));
    const c = await call(s.collab, "hermes", "commit", { root: reqRoot, unit_id: o.body.unit_id, briefingRev: rev });
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.match(fs.readFileSync(path.join(reqRoot, "m.js"), "utf8"), /return 9;/);
    assert.doesNotMatch(fs.readFileSync(path.join(rolesRoot, "m.js"), "utf8"), /return 9;/);

    fs.rmSync(path.join(reqRoot, "m.js"));
    const miss = await call(s.collab, "hermes", "occupy", { root: reqRoot, file: "m.js", start_anchor: "function a() {", briefingRev: rev });
    assert.equal(miss.status, 404, JSON.stringify(miss.body));
    assert.equal(miss.body.code, "file.not_found");
    assert.equal(miss.body.resolved, path.join(reqRoot, "m.js"));
    assert.ok(fs.readFileSync(path.join(rolesRoot, "m.js"), "utf8").includes("function a() {"));

    const outside = await call(s.collab, "hermes", "occupy", { root: reqRoot, file: path.join(rolesRoot, "m.js"), start_anchor: "function a() {", briefingRev: rev });
    assert.equal(outside.status, 400, JSON.stringify(outside.body));
    assert.equal(outside.body.code, "root.mismatch");

    const badFile = await call(s.collab, "hermes", "occupy", { root: reqRoot, start_anchor: "x", briefingRev: rev });
    assert.equal(badFile.status, 400, JSON.stringify(badFile.body));
    assert.equal(badFile.body.code, "invalid_param");

    const notDir = path.join(base, "not-a-dir.txt");
    fs.writeFileSync(notDir, "x");
    const badRoot = await call(s.collab, "hermes", "context", { root: notDir });
    assert.equal(badRoot.status, 400, JSON.stringify(badRoot.body));
    assert.equal(badRoot.body.code, "root.not_found");
  } finally {
    fs.rmSync(rolesFile, { force: true });
  }
});

test("write_patch 被拒默认 409 patch.rejected 且草稿不变；partial:true 才部分应用", async () => {
  resetMap();
  const s = setup();
  const ctx = await call(s.collab, "hermes", "context");
  const rev = ctx.body.briefingRev;
  const o = await call(s.collab, "hermes", "occupy", { file: "m.js", start_anchor: "function a() {", briefingRev: rev });
  assert.equal(o.status, 200, JSON.stringify(o.body));
  const initialDraft = "function a() {\n  const x = 1;\n  return x;\n}";
  const bad = await call(s.collab, "hermes", "write_patch", {
    unit_id: o.body.unit_id,
    patch: [{ start: 99, lines: ["+x"] }, { start: 3, lines: ["+  const z = 9;"] }],
    briefingRev: rev,
  });
  assert.equal(bad.status, 409, JSON.stringify(bad.body));
  assert.equal(bad.body.ok, false);
  assert.equal(bad.body.code, "patch.rejected");
  assert.equal(bad.body.applied, 0);
  assert.equal(bad.body.rejected, 1);
  assert.equal(bad.body.draft_unchanged, true);
  assert.equal(bad.body.rejected_hunks[0].reason, "out_of_range");
  assert.ok(bad.body.nextActions.some((x) => x.includes("partial:true")));
  assert.equal(occ.snapshot().units[o.body.unit_id].draft, initialDraft);

  const partial = await call(s.collab, "hermes", "write_patch", {
    unit_id: o.body.unit_id,
    partial: true,
    patch: [{ start: 99, lines: ["+x"] }, { start: 3, lines: ["+  const z = 9;"] }],
    briefingRev: rev,
  });
  assert.equal(partial.status, 200, JSON.stringify(partial.body));
  assert.equal(partial.body.partial, true);
  assert.equal(partial.body.applied, 1);
  assert.equal(partial.body.rejected, 1);
  assert.match(occ.snapshot().units[o.body.unit_id].draft, /const z = 9;/);
});

test("release/commit 稳定机器码：committed 409 unit.committed 且 release 不改状态；未知单元 404 unit.not_found", async () => {
  resetMap();
  const s = setup();
  const ctx = await call(s.collab, "hermes", "context");
  const rev = ctx.body.briefingRev;
  const o = await call(s.collab, "hermes", "occupy", { file: "m.js", start_anchor: "function a() {", briefingRev: rev });
  await call(s.collab, "hermes", "write", { unit_id: o.body.unit_id, content: "function a() {\n  return 5;\n}", briefingRev: rev });
  const c1 = await call(s.collab, "hermes", "commit", { unit_id: o.body.unit_id, briefingRev: rev });
  assert.equal(c1.status, 200, JSON.stringify(c1.body));
  const c2 = await call(s.collab, "hermes", "commit", { unit_id: o.body.unit_id, briefingRev: rev });
  assert.equal(c2.status, 409, JSON.stringify(c2.body));
  assert.equal(c2.body.ok, false);
  assert.equal(c2.body.code, "unit.committed");
  assert.ok(Array.isArray(c2.body.nextActions) && c2.body.nextActions.length > 0);
  const rel = await call(s.collab, "hermes", "release", { unit_id: o.body.unit_id, briefingRev: rev });
  assert.equal(rel.status, 409, JSON.stringify(rel.body));
  assert.equal(rel.body.code, "unit.committed");
  assert.equal(occ.snapshot().units[o.body.unit_id].status, "committed");
  const unk = await call(s.collab, "hermes", "commit", { unit_id: "unit-unknown", briefingRev: rev });
  assert.equal(unk.status, 404, JSON.stringify(unk.body));
  assert.equal(unk.body.code, "unit.not_found");
});

test("commit 遇盘外改动 → 409 unit.stale；release 后重新 occupy 恢复；overwrite:true 明示覆盖", async () => {
  resetMap();
  const s = setup();
  const ctx = await call(s.collab, "hermes", "context");
  const rev = ctx.body.briefingRev;
  const o = await call(s.collab, "hermes", "occupy", { file: "m.js", start_anchor: "function a() {", briefingRev: rev });
  await call(s.collab, "hermes", "write", { unit_id: o.body.unit_id, content: "function a() {\n  return 7;\n}", briefingRev: rev });
  fs.writeFileSync(s.file, s.read().replace("  return x;", "  return x; // external"));
  const stale = await call(s.collab, "hermes", "commit", { unit_id: o.body.unit_id, briefingRev: rev });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(stale.body.ok, false);
  assert.equal(stale.body.code, "unit.stale");
  assert.equal(stale.body.reason, "disk_span_changed");
  assert.ok(stale.body.first_diff);
  assert.ok(stale.body.nextActions.some((x) => x.includes("overwrite:true")));
  assert.match(s.read(), /external/);
  assert.equal(occ.snapshot().units[o.body.unit_id].status, "occupied");

  const rel = await call(s.collab, "hermes", "release", { unit_id: o.body.unit_id, briefingRev: rev });
  assert.equal(rel.status, 200, JSON.stringify(rel.body));
  const o2 = await call(s.collab, "hermes", "occupy", { file: "m.js", start_anchor: "function a() {", briefingRev: rev });
  assert.equal(o2.status, 200, JSON.stringify(o2.body));
  await call(s.collab, "hermes", "write", { unit_id: o2.body.unit_id, content: "function a() {\n  const x = 1;\n  return x; // external\n}", briefingRev: rev });
  const c2 = await call(s.collab, "hermes", "commit", { unit_id: o2.body.unit_id, briefingRev: rev });
  assert.equal(c2.status, 200, JSON.stringify(c2.body));

  const s2 = setup();
  const ctx2 = await call(s2.collab, "opencode", "context");
  const rev2 = ctx2.body.briefingRev;
  const o3 = await call(s2.collab, "opencode", "occupy", { file: "m.js", start_anchor: "function b() {", briefingRev: rev2 });
  await call(s2.collab, "opencode", "write", { unit_id: o3.body.unit_id, content: "function b() {\n  return 8;\n}", briefingRev: rev2 });
  fs.writeFileSync(s2.file, s2.read().replace("  return 2;", "  return 2; // ext"));
  const stale2 = await call(s2.collab, "opencode", "commit", { unit_id: o3.body.unit_id, briefingRev: rev2 });
  assert.equal(stale2.status, 409, JSON.stringify(stale2.body));
  assert.equal(stale2.body.code, "unit.stale");
  const over = await call(s2.collab, "opencode", "commit", { unit_id: o3.body.unit_id, overwrite: true, briefingRev: rev2 });
  assert.equal(over.status, 200, JSON.stringify(over.body));
  assert.equal(over.body.overwrite, true);
  assert.match(s2.read(), /return 8;/);
});
