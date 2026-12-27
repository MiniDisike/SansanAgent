import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "sansan-occ-errors-"));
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

const countFileLines = (file) => fs.readFileSync(file, "utf8").split("\n").length;

function caught(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail("expected an error");
}

function assertStructured(err, code) {
  assert.equal(err.code, code);
  assert.ok(err.details && typeof err.details === "object", "details must be an object");
  assert.equal(typeof err.retryable, "boolean");
  assert.ok(Array.isArray(err.nextActions) && err.nextActions.length > 0, "nextActions must be a non-empty array");
  for (const action of err.nextActions) assert.equal(typeof action, "string");
}

function serialize(err) {
  return {
    ok: false,
    code: err.code || "collab.error",
    message: err.message,
    retryable: !!err.retryable,
    nextActions: err.nextActions || [],
    ...(err.details || {}),
  };
}

test("occupancy.conflict：重叠占位带 unit_id / agent / blocking / file / anchor", () => {
  reset();
  const p = proj();
  const ua = occ.occupy({ agent: "A", file: p.file, startAnchor: "function a() {", workspaceDir: p.root });
  const err = caught(() => occ.occupy({ agent: "B", file: p.file, startAnchor: "function a() {", workspaceDir: p.root }));
  assertStructured(err, "occupancy.conflict");
  assert.match(err.message, /occupancy conflict/);
  assert.equal(err.details.unit_id, ua.unit_id);
  assert.equal(err.details.agent, "A");
  assert.ok(err.details.blocking.includes(ua.unit_id));
  assert.equal(err.details.file, p.file);
  assert.equal(err.details.anchor, "function a() {");
  assert.equal(err.retryable, true);
  const body = serialize(err);
  assert.equal(body.code, "occupancy.conflict");
  assert.equal(body.unit_id, ua.unit_id);
  assert.ok(Array.isArray(body.nextActions));
});

test("unit.not_owner：写别人的单元带 holder", () => {
  reset();
  const p = proj();
  const ua = occ.occupy({ agent: "A", file: p.file, startAnchor: "function a() {", workspaceDir: p.root });
  const err = caught(() => occ.writeUnit({ agent: "B", unitId: ua.unit_id, content: "function a() {\n  return 9;\n}" }));
  assertStructured(err, "unit.not_owner");
  assert.match(err.message, /held by A, not B/);
  assert.equal(err.details.unit_id, ua.unit_id);
  assert.equal(err.details.agent, "B");
  assert.equal(err.details.holder, "A");
  assert.equal(err.retryable, false);
});

test("unit.sealed：写已封板单元与占位覆盖封板段都带 unit_id / sealed_by / 行预算", () => {
  reset();
  const p = proj();
  const ua = occ.occupy({ agent: "A", file: p.file, startAnchor: "function a() {", workspaceDir: p.root });
  occ.writeUnit({ agent: "A", unitId: ua.unit_id, content: "function a() {\n  return 3;\n}" });
  const sealed = occ.sealUnit({ agent: "A", unitId: ua.unit_id });
  const err = caught(() => occ.writeUnit({ agent: "A", unitId: ua.unit_id, content: "function a() {\n  return 4;\n}" }));
  assertStructured(err, "unit.sealed");
  assert.equal(err.details.unit_id, ua.unit_id);
  assert.equal(err.details.sealed_by, "A");
  assert.equal(err.details.line_budget, sealed.line_count);
  const overlap = caught(() => occ.occupy({ agent: "B", file: p.file, startAnchor: "function a() {", workspaceDir: p.root }));
  assertStructured(overlap, "unit.sealed");
  assert.match(overlap.message, /occupancy sealed/);
  assert.ok(overlap.nextActions.some((x) => x.includes("takeover")));
});

test("unit.lease_expired：租约过期后写单元", () => {
  reset();
  const p = proj();
  const ua = occ.occupy({ agent: "A", file: p.file, startAnchor: "function a() {", workspaceDir: p.root });
  const map = JSON.parse(fs.readFileSync(process.env.SAND_OCCUPANCY_MAP, "utf8"));
  map.units[ua.unit_id].lease.expires_at = Date.now() - 1000;
  fs.writeFileSync(process.env.SAND_OCCUPANCY_MAP, JSON.stringify(map, null, 2));
  const err = caught(() => occ.writeUnit({ agent: "A", unitId: ua.unit_id, content: "function a() {\n  return 5;\n}" }));
  assertStructured(err, "unit.lease_expired");
  assert.equal(err.details.unit_id, ua.unit_id);
  assert.equal(err.details.holder, "A");
  assert.equal(err.retryable, true);
  assert.equal(occ.snapshot().units[ua.unit_id].status, "expired");
});

test("anchor.not_found：锚点不存在", () => {
  reset();
  const p = proj();
  const err = caught(() => occ.occupy({ agent: "A", file: p.file, startAnchor: "function nope() {", workspaceDir: p.root }));
  assertStructured(err, "anchor.not_found");
  assert.match(err.message, /anchor not found/);
  assert.equal(err.details.anchor, "function nope() {");
  assert.equal(err.details.file, p.file);
  assert.equal(err.retryable, true);
});

test("anchor.ambiguous：锚点不唯一，候选是行号列表", () => {
  reset();
  const p = proj(["function a() {", "  const dup = 1;", "}", "function b() {", "  const dup = 1;", "}", ""].join("\n"));
  const err = caught(() => occ.occupy({ agent: "A", file: p.file, startAnchor: "const dup = 1;", workspaceDir: p.root }));
  assertStructured(err, "anchor.ambiguous");
  assert.match(err.message, /anchor is not unique/);
  assert.deepEqual(err.details.candidates, [2, 5]);
  assert.deepEqual(err.details.candidate_lines.map((x) => x.line), [2, 5]);
  assert.equal(err.details.occurrences, 2);
  assert.equal(err.retryable, true);
});

test("root.mismatch：文件在当前项目之外", () => {
  reset();
  const inside = proj();
  const outside = proj();
  const rolesDir = path.join(process.env.OPENCLAW_STATE_DIR, "sansan-roles");
  fs.mkdirSync(rolesDir, { recursive: true });
  const projectsFile = path.join(rolesDir, "projects.json");
  fs.writeFileSync(projectsFile, JSON.stringify({ currentId: "p1", projects: [{ id: "p1", path: inside.root }] }));
  try {
    const err = caught(() => occ.occupy({ agent: "A", file: outside.file, startAnchor: "function a() {", workspaceDir: outside.root }));
    assertStructured(err, "root.mismatch");
    assert.match(err.message, /file outside current project/);
    assert.equal(err.details.root, path.resolve(inside.root));
    assert.equal(err.details.file, outside.file);
    assert.equal(err.retryable, true);
  } finally {
    fs.rmSync(projectsFile, { force: true });
  }
});

test("line.budget：预算/行数/超出/阻塞单元；兼容旧 err.code，details.code 为新码", () => {
  reset();
  const p = proj();
  const ua = occ.occupy({ agent: "A", file: p.file, startAnchor: "function a() {", workspaceDir: p.root });
  const ub = occ.occupy({ agent: "B", file: p.file, startAnchor: "function b() {", workspaceDir: p.root });
  const long = "function a() {\n" + Array.from({ length: 8 }, (_, i) => "  const v" + i + " = " + i + ";").join("\n") + "\n  return 0;\n}";
  occ.writeUnit({ agent: "A", unitId: ua.unit_id, content: long });
  const err = caught(() => occ.sealUnit({ agent: "A", unitId: ua.unit_id }));
  assert.equal(err.code, "LINE_BUDGET_EXCEEDED");
  assert.equal(err.details.code, "line.budget");
  assert.match(err.message, /LINE_BUDGET_EXCEEDED/);
  assert.match(err.message, /B:unit-/);
  assert.equal(err.details.budget, 4);
  assert.equal(err.details.lines, 11);
  assert.equal(err.details.over, 7);
  assert.ok(err.details.blocking.some((x) => x.unit_id === ub.unit_id && x.agent === "B"));
  assert.ok(err.details.blocking_unit_ids.includes(ub.unit_id));
  assert.equal(err.retryable, true);
  assert.equal(serialize(err).code, "line.budget");
  assert.equal(occ.snapshot().units[ua.unit_id].status, "occupied");
});

test("line.pad_unsupported：不可插注释的格式带 budget / lines / short", () => {
  reset();
  const json = '{\n  "a": {\n    "x": 1\n  },\n  "b": {\n    "y": 2\n  }\n}\n';
  const p = proj(json, "c.json");
  const ua = occ.occupy({ agent: "A", file: p.file, startAnchor: '"a": {', workspaceDir: p.root });
  occ.occupy({ agent: "B", file: p.file, startAnchor: '"b": {', workspaceDir: p.root });
  occ.writeUnit({ agent: "A", unitId: ua.unit_id, content: '  "a": { "x": 1 },' });
  const err = caught(() => occ.commitUnit({ agent: "A", unitId: ua.unit_id }));
  assertStructured(err, "line.pad_unsupported");
  assert.match(err.message, /LINE_PAD_UNSUPPORTED/);
  assert.equal(err.details.budget, 3);
  assert.equal(err.details.lines, 1);
  assert.equal(err.details.short, 2);
  assert.equal(err.retryable, true);
});

test("takeover 几何与行预算一致：扩行封板 → 接手 → 再封板不重复内容", () => {
  reset();
  const p = proj(["# t", "", "E", "F", "G", "H"].join("\n") + "\n", "demo.md");
  const body = ["E", "F", "G", "H", "", "new1", "new2", "new3", "new4"].join("\n");
  const o1 = occ.occupy({ agent: "A", file: p.file, startAnchor: "E", workspaceDir: p.root });
  occ.writeUnit({ agent: "A", unitId: o1.unit_id, content: body });
  const s1 = occ.sealUnit({ agent: "A", unitId: o1.unit_id });
  assert.equal(s1.padded, 0);
  assert.equal(s1.conserved, false);
  assert.equal(s1.lineDelta, 4);
  assert.equal(s1.total_before, 7);
  assert.equal(s1.total_after, 11);
  assert.equal(s1.total_lines_before, 7);
  assert.equal(s1.total_lines_after, 11);
  assert.equal(s1.line_count, 9);
  assert.match(s1.note, /总行数 7 → 11/);
  assert.doesNotMatch(s1.note, /总行数不变/);
  const t = occ.takeoverUnit({ agent: "B", unitId: o1.unit_id });
  assert.equal(t.line_budget, 9);
  assert.equal(t.unit_line_count, 9);
  assert.equal(t.global_start_line, 3);
  occ.writeUnit({ agent: "B", unitId: t.unit_id, content: body });
  const s2 = occ.sealUnit({ agent: "B", unitId: t.unit_id });
  assert.equal(s2.total_lines_before, 11);
  assert.equal(s2.total_lines_after, 11);
  assert.equal(s2.lineDelta, 0);
  assert.equal(s2.conserved, true);
  assert.match(s2.note, /整文件总行数不变（11 行）/);
  assert.equal(p.read().split("new1").length - 1, 1);
  assert.equal(countFileLines(p.file), 11);
});

test("takeover 在文件上方被改动后按已封板内容重新定位，几何仍与行预算一致", () => {
  reset();
  const p = proj(["# t", "", "E", "F", "G", "H"].join("\n") + "\n", "demo.md");
  const body = ["E", "F", "G", "H", "", "new1", "new2", "new3", "new4"].join("\n");
  const o1 = occ.occupy({ agent: "A", file: p.file, startAnchor: "E", workspaceDir: p.root });
  occ.writeUnit({ agent: "A", unitId: o1.unit_id, content: body });
  occ.sealUnit({ agent: "A", unitId: o1.unit_id });
  fs.writeFileSync(p.file, "# inserted above\n\n" + fs.readFileSync(p.file, "utf8"));
  const t = occ.takeoverUnit({ agent: "B", unitId: o1.unit_id });
  assert.equal(t.line_budget, 9);
  assert.equal(t.unit_line_count, 9);
  assert.equal(t.global_start_line, 5);
  occ.writeUnit({ agent: "B", unitId: t.unit_id, content: body });
  const s2 = occ.sealUnit({ agent: "B", unitId: t.unit_id });
  assert.equal(s2.lineDelta, 0);
  assert.equal(p.read().split("new1").length - 1, 1);
});

test("seal 守恒时 note 说总行数不变；commit 也带 lineDelta/total_before/total_after", () => {
  reset();
  const p = proj();
  const ua = occ.occupy({ agent: "A", file: p.file, startAnchor: "function a() {", workspaceDir: p.root });
  const ub = occ.occupy({ agent: "B", file: p.file, startAnchor: "function b() {", workspaceDir: p.root });
  occ.writeUnit({ agent: "A", unitId: ua.unit_id, content: "function a() {\n  return 3;\n}" });
  const before = countFileLines(p.file);
  const s = occ.sealUnit({ agent: "A", unitId: ua.unit_id });
  assert.equal(s.conserved, true);
  assert.equal(s.padded, 1);
  assert.equal(s.lineDelta, 0);
  assert.equal(s.total_before, before);
  assert.equal(s.total_after, before);
  assert.match(s.note, /整文件总行数不变/);
  const c = occ.commitUnit({ agent: "B", unitId: ub.unit_id });
  assert.equal(c.conserved, false);
  assert.equal(c.lineDelta, c.total_after - c.total_before);
  assert.equal(typeof c.total_before, "number");
  assert.equal(typeof c.total_after, "number");
});

test("resolveFile：显式 root 下相对路径优先按请求 root 解析，不回退 roles 当前项目", () => {
  reset();
  const roles = proj();
  const req = proj(SRC.replace("return x;", "return 111;"));
  const rolesFile = path.join(roles.root, "same.js");
  fs.writeFileSync(rolesFile, SRC.replace("return x;", "return 1;"));
  const reqFile = path.join(req.root, "same.js");
  fs.writeFileSync(reqFile, SRC.replace("return x;", "return 222;"));
  const rolesDir = path.join(process.env.OPENCLAW_STATE_DIR, "sansan-roles");
  fs.mkdirSync(rolesDir, { recursive: true });
  const projectsFile = path.join(rolesDir, "projects.json");
  fs.writeFileSync(projectsFile, JSON.stringify({ currentId: "p1", projects: [{ id: "p1", path: roles.root }] }));
  try {
    assert.equal(occ.resolveFile("same.js", req.root, { explicitRoot: true }), reqFile);
    const u = occ.occupy({ agent: "A", file: "same.js", startAnchor: "function a() {", workspaceDir: req.root, explicitRoot: true });
    assert.equal(u.file, reqFile);
    occ.writeUnit({ agent: "A", unitId: u.unit_id, content: "function a() {\n  const x = 2;\n  return x;\n}" });
    occ.commitUnit({ agent: "A", unitId: u.unit_id });
    assert.match(fs.readFileSync(reqFile, "utf8"), /const x = 2;/);
    assert.doesNotMatch(fs.readFileSync(rolesFile, "utf8"), /const x = 2;/);
    assert.match(fs.readFileSync(rolesFile, "utf8"), /const x = 1;/);
    assert.equal(occ.resolveFile("same.js", roles.root), rolesFile, "未传 explicitRoot 仍按 roles 当前项目解析");
  } finally {
    fs.rmSync(projectsFile, { force: true });
  }
});

test("显式 root：缺文件给 file.not_found(404) 且不落 roles 同名文件；越界 root.mismatch；无效 root/file 结构化", () => {
  reset();
  const roles = proj();
  const reqDir = path.join(base, "empty-req");
  fs.mkdirSync(reqDir, { recursive: true });
  const rolesDir = path.join(process.env.OPENCLAW_STATE_DIR, "sansan-roles");
  fs.mkdirSync(rolesDir, { recursive: true });
  const projectsFile = path.join(rolesDir, "projects.json");
  fs.writeFileSync(projectsFile, JSON.stringify({ currentId: "p1", projects: [{ id: "p1", path: roles.root }] }));
  try {
    const missing = caught(() => occ.occupy({ agent: "A", file: "m.js", startAnchor: "function a() {", workspaceDir: reqDir, explicitRoot: true }));
    assert.equal(missing.code, "file.not_found");
    assert.equal(missing.status, 404);
    assert.equal(missing.details.resolved, path.join(reqDir, "m.js"));
    assert.equal(missing.details.root, path.resolve(reqDir));
    assert.equal(missing.details.root_source, "request");
    assert.ok(Array.isArray(missing.nextActions) && missing.nextActions.length > 0);
    assert.match(fs.readFileSync(path.join(roles.root, "m.js"), "utf8"), /return x;/);

    const outsideAbs = caught(() => occ.resolveFile(path.join(roles.root, "m.js"), reqDir, { explicitRoot: true }));
    assert.equal(outsideAbs.code, "root.mismatch");
    assert.equal(outsideAbs.details.root, path.resolve(reqDir));
    assert.equal(outsideAbs.details.root_source, "request");
    const traversal = caught(() => occ.resolveFile("../outside.js", reqDir, { explicitRoot: true }));
    assert.equal(traversal.code, "root.mismatch");

    const noRoot = caught(() => occ.resolveFile("m.js", path.join(base, "nope"), { explicitRoot: true }));
    assert.equal(noRoot.code, "root.not_found");
    assert.equal(noRoot.status, 400);
    const fileParam = caught(() => occ.resolveFile("", reqDir, { explicitRoot: true }));
    assert.equal(fileParam.code, "invalid_param");
    assert.equal(fileParam.status, 400);
    assert.equal(fileParam.details.param, "file");

    const readMissing = caught(() => occ.readComments({ file: "m.js", workspaceDir: reqDir, explicitRoot: true }));
    assert.equal(readMissing.code, "file.not_found");
    assert.equal(readMissing.status, 404);
  } finally {
    fs.rmSync(projectsFile, { force: true });
  }
});

test("release 状态矩阵：occupied/expired 可释放；committed 给 unit.committed 且不改状态；released 给 unit.not_occupied；sealed 保持 unit.sealed", () => {
  reset();
  const p = proj();
  const ua = occ.occupy({ agent: "A", file: p.file, startAnchor: "function a() {", workspaceDir: p.root });
  occ.writeUnit({ agent: "A", unitId: ua.unit_id, content: "function a() {\n  return 3;\n}" });
  occ.commitUnit({ agent: "A", unitId: ua.unit_id });
  const eventsBefore = occ.snapshot().events.filter((e) => e.kind === "release").length;
  const rel = caught(() => occ.releaseUnit({ agent: "A", unitId: ua.unit_id }));
  assert.equal(rel.code, "unit.committed");
  assert.equal(rel.status, 409);
  assert.equal(rel.retryable, false);
  assert.equal(rel.details.status, "committed");
  assert.ok(rel.nextActions.length > 0);
  assert.equal(occ.snapshot().units[ua.unit_id].status, "committed");
  assert.equal(occ.snapshot().events.filter((e) => e.kind === "release").length, eventsBefore);
  const again = caught(() => occ.commitUnit({ agent: "A", unitId: ua.unit_id }));
  assert.equal(again.status, 409);
  assert.equal(again.code, "unit.committed");
  for (const fn of [
    () => occ.writeUnit({ agent: "A", unitId: ua.unit_id, content: "x" }),
    () => occ.writePatch({ agent: "A", unitId: ua.unit_id, patch: [{ start: 1, lines: ["x"] }] }),
    () => occ.sealUnit({ agent: "A", unitId: ua.unit_id }),
  ]) {
    const e = caught(fn);
    assert.equal(e.code, "unit.committed");
    assert.equal(e.status, 409);
  }

  const ub = occ.occupy({ agent: "B", file: p.file, startAnchor: "function b() {", workspaceDir: p.root });
  const raw = JSON.parse(fs.readFileSync(process.env.SAND_OCCUPANCY_MAP, "utf8"));
  raw.units[ub.unit_id].lease.expires_at = Date.now() - 1000;
  fs.writeFileSync(process.env.SAND_OCCUPANCY_MAP, JSON.stringify(raw, null, 2));
  const expRel = occ.releaseUnit({ agent: "B", unitId: ub.unit_id });
  assert.equal(expRel.status, "released");
  assert.equal(expRel.previous_status, "expired");
  assert.equal(occ.snapshot().units[ub.unit_id].status, "released");
  const againRel = caught(() => occ.releaseUnit({ agent: "B", unitId: ub.unit_id }));
  assert.equal(againRel.code, "unit.not_occupied");
  assert.equal(againRel.status, 409);
  assert.equal(againRel.details.status, "released");

  const uc = occ.occupy({ agent: "C", file: p.file, startAnchor: "function a() {", workspaceDir: p.root });
  occ.writeUnit({ agent: "C", unitId: uc.unit_id, content: "function a() {\n  return 4;\n}" });
  occ.sealUnit({ agent: "C", unitId: uc.unit_id });
  const sealedRel = caught(() => occ.releaseUnit({ agent: "C", unitId: uc.unit_id }));
  assert.equal(sealedRel.code, "unit.sealed");
  assert.equal(occ.snapshot().units[uc.unit_id].status, "sealed");
});

test("unit.not_found 与 takeover 非封板单元给稳定机器码", () => {
  reset();
  const p = proj();
  const unk = caught(() => occ.commitUnit({ agent: "A", unitId: "unit-nope" }));
  assert.equal(unk.code, "unit.not_found");
  assert.equal(unk.status, 404);
  assert.equal(unk.retryable, false);
  const ua = occ.occupy({ agent: "A", file: p.file, startAnchor: "function a() {", workspaceDir: p.root });
  const tk = caught(() => occ.takeoverUnit({ agent: "B", unitId: ua.unit_id }));
  assert.equal(tk.code, "unit.not_sealed");
  assert.equal(tk.status, 409);
  assert.equal(tk.details.status, "occupied");
  assert.equal(tk.details.legacy_code, "unit.sealed");
});

test("unit.not_occupied：已释放/已交接单元 release/write 给稳定 409", () => {
  reset();
  const p = proj();
  const ua = occ.occupy({ agent: "A", file: p.file, startAnchor: "function a() {", workspaceDir: p.root });
  occ.releaseUnit({ agent: "A", unitId: ua.unit_id });
  const rel = caught(() => occ.releaseUnit({ agent: "A", unitId: ua.unit_id }));
  assert.equal(rel.code, "unit.not_occupied");
  assert.equal(rel.status, 409);
  assert.equal(rel.details.status, "released");
  assert.equal(rel.retryable, false);
  const wr = caught(() => occ.writeUnit({ agent: "A", unitId: ua.unit_id, content: "x" }));
  assert.equal(wr.code, "unit.not_occupied");
  assert.equal(wr.status, 409);
  assert.equal(wr.details.status, "released");

  const ub = occ.occupy({ agent: "A", file: p.file, startAnchor: "function b() {", workspaceDir: p.root });
  occ.writeUnit({ agent: "A", unitId: ub.unit_id, content: "function b() {\n  return 2;\n}" });
  occ.sealUnit({ agent: "A", unitId: ub.unit_id });
  occ.takeoverUnit({ agent: "B", unitId: ub.unit_id });
  const wOld = caught(() => occ.writeUnit({ agent: "A", unitId: ub.unit_id, content: "x" }));
  assert.equal(wOld.code, "unit.not_occupied");
  assert.equal(wOld.status, 409);
  assert.equal(wOld.details.status, "handed_over");
});
