import { setRoles, snapshot as rosterSnapshot } from "./roster.js";

/** Never auto-spawn these. Operator may add a custom role later; start-task will not. */
export const BANNED_FIXED_ROLES = [
  { id: "archivist", labelZh: "资料员", label: "Archivist" },
  { id: "director", labelZh: "方向员", label: "Director" },
];

const BANNED_IDS = new Set(["archivist", "director", "资料员", "方向员"]);

const INFER_RULES = [
  { id: "researcher", re: /研究|调研|检索|research|investigat|lookup/i },
  { id: "writer", re: /写|文案|起草|trim|write|draft|说明/i },
  { id: "reviewer", re: /审查|评审|review|audit/i },
  { id: "coordinator", re: /调度|协调|安排角色|coord/i },
];

export function isBannedRole(id) {
  const s = String(id || "");
  if (BANNED_IDS.has(s)) return true;
  if (/资料员|方向员/.test(s)) return true;
  return false;
}

export function inferRoles(taskText, catalog) {
  const text = String(taskText || "");
  const known = new Set((catalog || []).map((r) => r.id).filter((id) => !isBannedRole(id)));
  const hits = [];
  for (const rule of INFER_RULES) {
    if (!known.has(rule.id)) continue;
    if (rule.re.test(text)) hits.push(rule.id);
  }
  // Mentioning the banned pair in the task text must not spawn them.
  return hits.filter((id) => !isBannedRole(id));
}

export function collectedCheckboxes(windows) {
  const assignments = [];
  for (const w of windows || []) {
    for (const role of w.roles || []) {
      if (isBannedRole(role)) continue;
      assignments.push({ serial: w.serial, role });
    }
  }
  return assignments;
}

/**
 * Checkbox honor OR smart infer. Never creates 资料员+方向员 windows.
 * Assigns onto existing serials only.
 */
export function planRoleStart({ task, windows, catalog }) {
  const wins = windows || [];
  const checked = collectedCheckboxes(wins);
  if (checked.length) {
    return {
      mode: "checkbox",
      assignments: checked,
      inferred: [],
      spawnedFixed: [],
      createdWindows: [],
      note: "honored operator checkboxes; did not spawn 资料员+方向员",
    };
  }
  const inferred = inferRoles(task, catalog);
  const assignments = [];
  for (const id of inferred) {
    const byAgent = wins.find((w) => String(w.agentId || "").toLowerCase() === id);
    const byRole = wins.find((w) => (w.roles || []).includes(id));
    const target = byAgent || byRole || wins[0];
    if (target) assignments.push({ serial: target.serial, role: id });
  }
  return {
    mode: "smart",
    assignments,
    inferred,
    spawnedFixed: [],
    createdWindows: [],
    note: "inferred onto existing windows; did not spawn 资料员+方向员",
  };
}

export function applyRolePlan(plan) {
  const bySerial = {};
  for (const a of plan.assignments || []) {
    if (isBannedRole(a.role)) continue;
    if (!bySerial[a.serial]) bySerial[a.serial] = [];
    if (!bySerial[a.serial].includes(a.role)) bySerial[a.serial].push(a.role);
  }
  const applied = [];
  for (const [serial, roles] of Object.entries(bySerial)) {
    applied.push({ serial, window: setRoles(serial, roles) });
  }
  return { plan, applied, roster: rosterSnapshot() };
}

export function startTaskRoles({ task }) {
  const snap = rosterSnapshot();
  const plan = planRoleStart({ task, windows: snap.windows, catalog: snap.roles });
  if (plan.spawnedFixed.length || plan.createdWindows.some((w) => /资料员|方向员/.test(w))) {
    throw new Error("refusing hardcoded 资料员+方向员 spawn");
  }
  return applyRolePlan(plan);
}
