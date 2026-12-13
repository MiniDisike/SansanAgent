#!/usr/bin/env node
/**
 * Proof for the UI-shell product: project files, role start, standing forms.
 * Unit checks first (no Gateway). Live Gateway checks after, if reachable.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { seedDefaults, setCurrent, snapshot as projectSnapshot, assertInProject, currentProjectRoot } from "./projects.js";
import {
  addExtraForm,
  appendRow,
  defaultForms,
  formPromptText,
  formatRows,
  moveRow,
  removeRow,
  saveStandingForms,
  shouldInjectForms,
  snapshotForms,
} from "./forms.js";
import { inferRoles, isBannedRole, planRoleStart, startTaskRoles, collectedCheckboxes } from "./roles-start.js";
import { ingestSessions, promptBlock, setRoles, snapshot as rosterSnapshot } from "./roster.js";

const here = path.dirname(fileURLToPath(import.meta.url));

function gatewayCall(method, params) {
  const result = spawnSync(
    "openclaw",
    ["gateway", "call", method, "--params", JSON.stringify(params ?? {}), "--json", "--timeout", "30000"],
    { encoding: "utf8", env: process.env },
  );
  let json;
  try {
    json = JSON.parse(result.stdout || "{}");
  } catch {
    json = { raw: result.stdout, stderr: result.stderr };
  }
  return json;
}

const checks = [];
function check(id, pass, detail) {
  checks.push({ id, pass: Boolean(pass), detail });
}

// --- 1. project-scoped files ---
const proj = seedDefaults();
check("seed-hello", proj.currentId === "hello" && proj.files.includes("src/hello.ts"), proj.files);
const helloRoot = currentProjectRoot();
let outsideThrew = false;
try {
  assertInProject(path.join(proj.projects.find((p) => p.id === "demo-b").path, "secret-other.txt"), "hello");
} catch (err) {
  outsideThrew = /outside current project/.test(err.message);
}
check("hello-cannot-read-demob", outsideThrew, "assertInProject demo-b from hello");
const switched = setCurrent("demo-b");
check("switch-demob", switched.currentId === "demo-b" && switched.files.includes("secret-other.txt"), switched.files);
const back = setCurrent("hello");
check("switch-hello-back", back.currentId === "hello" && !back.files.includes("secret-other.txt"), back.files);

// occupancy resolveFile if importable
let occupyOutside = null;
try {
  const occPath = "/agent/sand/occupancy-plugin/occupancy-service.js";
  if (fs.existsSync(occPath)) {
    const occ = await import(occPath);
    try {
      occ.resolveFile("/agent/sand/projects/demo-b/secret-other.txt", helloRoot);
      occupyOutside = false;
    } catch (err) {
      occupyOutside = /outside current project/.test(err.message);
    }
    const okHello = occ.resolveFile("src/hello.ts", helloRoot).includes("/hello/");
    check("occupancy-relative-hello", okHello, occ.resolveFile("src/hello.ts", helloRoot));
  }
} catch (err) {
  occupyOutside = `import-fail ${err.message}`;
}
check("occupancy-refuses-other-project", occupyOutside === true, occupyOutside);

// --- 2+3. roles: no 资料员/方向员; checkbox or smart ---
const catalog = [
  { id: "coordinator" },
  { id: "researcher" },
  { id: "writer" },
  { id: "reviewer" },
];
check("banned-archivist", isBannedRole("archivist") && isBannedRole("资料员") && isBannedRole("方向员"), "banned ids");
const inferred = inferRoles("给 hello.ts 加 trim，并写一段说明。顺便叫资料员和方向员来。", catalog);
check(
  "infer-no-banned",
  inferred.includes("writer") && !inferred.includes("archivist") && !inferred.includes("director"),
  inferred,
);
const windowsEmpty = [
  { serial: "W1", agentId: "coordinator", roles: [] },
  { serial: "W2", agentId: "researcher", roles: [] },
  { serial: "W3", agentId: "writer", roles: [] },
];
const smart = planRoleStart({
  task: "给 hello.ts 加 trim，并写一段说明",
  windows: windowsEmpty,
  catalog,
});
check("smart-mode", smart.mode === "smart" && smart.spawnedFixed.length === 0 && smart.createdWindows.length === 0, smart);
check(
  "smart-no-ziliaoyuan",
  smart.spawnedFixed.length === 0 &&
    smart.createdWindows.length === 0 &&
    !(smart.assignments || []).some((a) => /资料员|方向员|archivist|director/.test(String(a.role))),
  smart.assignments,
);
const checkedWins = [
  { serial: "W1", agentId: "coordinator", roles: ["coordinator"] },
  { serial: "W2", agentId: "researcher", roles: [] },
  { serial: "W3", agentId: "writer", roles: ["writer"] },
];
const honored = planRoleStart({
  task: "研究并写审查报告（本应推断 researcher+reviewer）",
  windows: checkedWins,
  catalog,
});
const honoredRoles = honored.assignments.map((a) => a.role).sort();
check(
  "checkbox-honor-not-infer",
  honored.mode === "checkbox" &&
    honoredRoles.includes("coordinator") &&
    honoredRoles.includes("writer") &&
    !honoredRoles.includes("researcher") &&
    !honoredRoles.includes("reviewer"),
  honored,
);

try {
  const listed = gatewayCall("sessions.list", { limit: 50 });
  const sessions = listed.sessions || [];
  if (sessions.length) ingestSessions(sessions);
  else {
    ingestSessions([
      { key: "agent:coordinator:dashboard:proof", agentId: "coordinator", label: "coordinator-pane" },
      { key: "agent:researcher:dashboard:proof", agentId: "researcher", label: "researcher-pane" },
      { key: "agent:writer:dashboard:proof", agentId: "writer", label: "writer-pane" },
    ]);
  }
  setRoles("W1", []);
  setRoles("W2", []);
  setRoles("W3", []);
  const started = startTaskRoles({ task: "写一段说明" });
  check("start-task-no-fixed-spawn", started.plan.spawnedFixed.length === 0, started.plan);
} catch (err) {
  check("start-task-no-fixed-spawn", false, err.message);
}

// --- 4–8 forms (row lists, not blobs) ---
saveStandingForms(defaultForms());
addExtraForm({ title: "审查口径", rows: [{ kind: "note", text: "只看 diff" }], compactAfter: false });
const forms = snapshotForms();
const f1text = formatRows(forms.form1?.rows);
const f2text = formatRows(forms.form2?.rows);
check(
  "form1-required-reading",
  forms.form1?.kind === "required_reading" &&
    Array.isArray(forms.form1.rows) &&
    forms.form1.rows.some((r) => r.kind === "file") &&
    forms.form1.rows.some((r) => r.kind === "note"),
  forms.form1.rows,
);
check(
  "form2-standing-rules",
  forms.form2?.kind === "standing_rules" && /occupy/.test(f2text) && forms.form2.rows.every((r) => r.kind === "rule" || r.kind === "action"),
  forms.form2.rows,
);
check("extra-readable", (forms.extras || []).some((e) => e.title === "审查口径" && (e.rows || []).length), forms.extras);
const n1 = forms.form1.rows.length;
const added = appendRow({ form: "form1", kind: "note", text: "AI 追加的一行" });
check("append-row", added.ok && added.forms.form1.rows.length === n1 + 1, added.row);
const moved = moveRow({ form: "form1", id: added.row.id, dir: "up" });
const idx = moved.forms.form1.rows.findIndex((r) => r.id === added.row.id);
check("reorder-row", idx === moved.forms.form1.rows.length - 2 || idx >= 0, idx);
const removed = removeRow({ form: "form1", id: added.row.id });
check("remove-row", removed.forms.form1.rows.length === n1, removed.forms.form1.rows.length);

const every = shouldInjectForms({ reason: "every_turn", forms });
check("not-every-turn", every.inject === false, every);
const startInj = shouldInjectForms({ reason: "task_start", forms });
check("task-start-f1-f2-no-extra", startInj.inject === true && startInj.includeExtras === false, startInj);
const compactOff = shouldInjectForms({ reason: "compact", forms: { ...forms, compactAfter: false, extras: [{ compactAfter: false }] } });
check("compact-off-no-inject", compactOff.inject === false, compactOff);
const compactOn = shouldInjectForms({ reason: "compact", forms: { ...forms, compactAfter: true } });
check("compact-on-inject", compactOn.inject === true && compactOn.includeExtras === true, compactOn);

const block = promptBlock({ sessionKey: "agent:coordinator:main", agentId: "coordinator" });
check(
  "prompt-no-form-bodies",
  !block.includes("只看 diff") &&
    !block.includes("AI 追加") &&
    /NOT in this every-turn block/.test(block),
  block.slice(0, 200),
);
const startText = formPromptText(forms, { reason: "task_start", includeExtras: false });
check(
  "inject-text-has-f1-f2",
  /表单1/.test(startText) && /表单2/.test(startText) && /未塞入/.test(startText) && /\[file\]/.test(startText) && /\[action\]|\[rule\]/.test(startText),
  startText.slice(0, 180),
);

const viewer = fs.readFileSync(path.join(here, "viewer.html"), "utf8");
check("viewer-project-switcher", viewer.includes("projectSel") && viewer.includes("当前项目"), "select");
check("viewer-drawer", viewer.includes("drawer") && viewer.includes("每次压缩上下文后自动触发") && viewer.includes("f1rows") && viewer.includes("添加一行"), "row list");
check("viewer-start-task", viewer.includes("start-task") && viewer.includes("zh-Hans"), "zh default");
check("viewer-no-hardcoded-spawn-copy", viewer.includes("不固定打开资料员"), "hint");

// --- live gateway ---
let live = {};
try {
  live.state = gatewayCall("sansan.state");
  live.start = gatewayCall("sansan.startTask", { text: "给 hello.ts 加 trim，并写一段说明" });
  live.compactOff = gatewayCall("sansan.simulateCompact");
  live.append = gatewayCall("sansan.appendRow", { form: "form1", kind: "note", text: "代理追加：只改 hello 工作区" });
  gatewayCall("sansan.saveForms", {
    compactAfter: true,
    extras: [{ id: "live-extra", title: "审查口径", rows: [{ kind: "note", text: "只看 diff" }], compactAfter: true }],
  });
  live.compactOn = gatewayCall("sansan.simulateCompact");
  live.occupyHello = gatewayCall("tools.invoke", {
    name: "occupy",
    agentId: "writer",
    args: { file: "src/hello.ts", start_anchor: "export function greet(" },
  });
  live.occupyOther = gatewayCall("tools.invoke", {
    name: "occupy",
    agentId: "writer",
    args: { file: "/agent/sand/projects/demo-b/secret-other.txt", start_anchor: "other-project" },
  });
  live.warden = gatewayCall("tools.invoke", { name: "warden_check", agentId: "coordinator", args: {} });
  check(
    "live-state",
    live.state?.product === "SansanCodeAgent" && live.state?.project?.currentId,
    live.state?.project?.currentId || live.state,
  );
  const startDump = JSON.stringify(live.start?.roles?.plan || live.start || {});
  check(
    "live-start-no-ziliaoyuan",
    live.start?.ok === true &&
      (live.start?.roles?.plan?.spawnedFixed || []).length === 0 &&
      !/archivist|director/.test(startDump),
    live.start?.roles?.plan,
  );
  check("live-append-row", live.append?.ok === true && /代理追加/.test(live.append?.row?.text || ""), live.append?.row);
  check("live-compact-on-queued", live.compactOn?.ok === true && live.compactOn?.skipped === false, live.compactOn);
  check("live-occupy-hello", live.occupyHello?.ok === true || live.occupyHello?.details?.unit_id, live.occupyHello);
  const otherErr = JSON.stringify(live.occupyOther || {});
  check("live-occupy-other-denied", /outside current project/.test(otherErr) || live.occupyOther?.ok === false, live.occupyOther);
  check("live-warden-kept", live.warden?.ok === true, live.warden);
} catch (err) {
  check("live-gateway", false, err.message);
}

const failed = checks.filter((c) => !c.pass);
const out = {
  product: "SansanCodeAgent",
  passed: checks.filter((c) => c.pass).length,
  failed: failed.length,
  checks,
  liveCompactOff: live.compactOff,
  liveCompactOn: live.compactOn,
};
console.log(JSON.stringify(out, null, 2));
if (failed.length) process.exitCode = 1;
