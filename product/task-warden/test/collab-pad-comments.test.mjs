import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "sansan-collab-pad-comments-"));
const stateRoot = path.join(base, "state");
process.env.OPENCLAW_STATE_DIR = stateRoot;
process.env.SAND_OCCUPANCY_MAP = path.join(base, "occupancy", "map.json");
process.env.SANSAN_TELEMETRY_DIR = path.join(base, "telemetry");
const stateDir = path.join(stateRoot, "task-warden");
delete process.env.SANSAN_WORKSPACE_DIR;

const occ = await import("../../occupancy/occupancy-service.js");
const { createCollab } = await import("../kernel/index.js");
const { PAD_MARK } = await import("../kernel/lines.js");

let n = 0;
function setup(src) {
  const root = path.join(base, "p" + ++n);
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.writeFileSync(path.join(root, "m.js"), src);
  const collab = createCollab({ stateDir, resolveRoot: () => root, occupancy: occ });
  return { root, collab, file: path.join(root, "m.js"), read: () => fs.readFileSync(path.join(root, "m.js"), "utf8") };
}

const call = (c, agentId, action, body = {}) => c.handle({ agentId, action, body });
const padCount = (text) => text.split("\n").filter((l) => l.includes(PAD_MARK)).length;

test("collab：cleanup_pads / read_comments / drop_comments 全链路与错误码映射", async () => {
  const s = setup(["// " + PAD_MARK, "// " + PAD_MARK, "const z = 1;", "// 密语甲", "function b() {", "  return 2;", "}", ""].join("\n"));
  const ctx = await call(s.collab, "hermes", "context", { root: s.root });
  assert.equal(ctx.status, 200);
  const briefingRev = ctx.body.briefingRev;

  const occu = await call(s.collab, "hermes", "occupy", { root: s.root, file: "m.js", start_anchor: "function b() {", briefingRev });
  assert.equal(occu.status, 200, JSON.stringify(occu.body));
  assert.ok(Array.isArray(occu.body.comments));
  assert.equal(occu.body.comment_file, s.file + ".sansan-notes.json");

  const read = await call(s.collab, "hermes", "read_comments", { root: s.root, file: "m.js", mode: "reminder", briefingRev });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.ok(!read.body.text.includes("密语甲"));
  assert.ok(read.body.comments.every((c) => c.text === undefined));

  const full = await call(s.collab, "hermes", "read_comments", { root: s.root, file: "m.js", mode: "full", briefingRev });
  assert.equal(full.status, 200);
  assert.ok(full.body.text.includes("密语甲"));

  const blocked = await call(s.collab, "hermes", "cleanup_pads", { root: s.root, file: "m.js", briefingRev });
  assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
  assert.equal(blocked.body.code, "UNITS_ACTIVE");
  assert.equal(blocked.body.remaining_pads, 2);
  assert.equal(blocked.body.blocking_units.length, 1);
  assert.ok(blocked.body.nextActions.length > 0);

  const padId = read.body.comments.find((c) => c.kind === "pad").id;
  const dropped = await call(s.collab, "hermes", "drop_comments", { root: s.root, file: "m.js", comment_ids: [padId], briefingRev });
  assert.equal(dropped.status, 200, JSON.stringify(dropped.body));
  assert.equal(dropped.body.dropped[0].id, padId);
  assert.equal(dropped.body.padded, 2);

  const stale = await call(s.collab, "hermes", "drop_comments", { root: s.root, file: "m.js", comment_ids: ["c1"], commentsRev: "000000000000", briefingRev });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "comments.stale");

  const missing = await call(s.collab, "hermes", "drop_comments", { root: s.root, file: "m.js", comment_ids: ["c99"], briefingRev });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.code, "comment.not_found");

  const unitId = occu.body.unit_id;
  const released = await call(s.collab, "hermes", "release", { unit_id: unitId, briefingRev });
  assert.equal(released.status, 200, JSON.stringify(released.body));
  assert.ok(released.body.cleaned >= 1, "release 后自动回收补行");
  assert.equal(padCount(s.read()), 0);

  const clean = await call(s.collab, "hermes", "cleanup_pads", { root: s.root, file: "m.js", briefingRev });
  assert.equal(clean.status, 200);
  assert.equal(clean.body.cleaned, 0);
  assert.equal(clean.body.remaining_pads, 0);
});
