import fs from "node:fs";
import path from "node:path";

const STATE_DIR = path.join(
  process.env.OPENCLAW_STATE_DIR || `${process.env.HOME}/.openclaw`,
  "sansan-roles",
);
const STATE_FILE = path.join(STATE_DIR, "roster.json");

export const DEFAULT_ROLES = [
  { id: "coordinator", label: "Coordinator", labelZh: "总调度" },
  { id: "researcher", label: "Researcher", labelZh: "研究员" },
  { id: "writer", label: "Writer", labelZh: "写作者" },
  { id: "reviewer", label: "Reviewer", labelZh: "审查" },
];

function emptyState() {
  return {
    nextSerial: 1,
    roles: DEFAULT_ROLES.map((r) => ({ ...r })),
    windows: {},
    reports: [],
    assignments: [],
  };
}

export function load() {
  if (!fs.existsSync(STATE_FILE)) return emptyState();
  try {
    const st = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (!st.windows) st.windows = {};
    if (!st.roles) st.roles = DEFAULT_ROLES.map((r) => ({ ...r }));
    if (!st.reports) st.reports = [];
    if (!st.assignments) st.assignments = [];
    if (!st.nextSerial) st.nextSerial = 1;
    for (const d of DEFAULT_ROLES) {
      const cur = st.roles.find((r) => r.id === d.id);
      if (!cur) st.roles.push({ ...d });
      else {
        cur.label = d.label;
        cur.labelZh = d.labelZh;
      }
    }
    return st;
  } catch {
    return emptyState();
  }
}

function save(st) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(st, null, 2));
  fs.renameSync(tmp, STATE_FILE);
}

function defaultRolesForAgent(agentId) {
  const id = String(agentId || "").toLowerCase();
  if (DEFAULT_ROLES.some((r) => r.id === id)) return [id];
  return [];
}

export function ensureWindow(sessionKey, meta = {}) {
  if (!sessionKey) throw new Error("sessionKey required");
  const st = load();
  let win = st.windows[sessionKey];
  if (!win) {
    const serial = `W${st.nextSerial++}`;
    win = {
      serial,
      sessionKey,
      agentId: meta.agentId || null,
      label: meta.label || serial,
      roles: defaultRolesForAgent(meta.agentId),
      reportTo: [],
      assignedBy: null,
      pickerOpen: false,
      createdAt: Date.now(),
    };
    st.windows[sessionKey] = win;
  } else {
    if (meta.agentId) win.agentId = meta.agentId;
    if (meta.label) win.label = meta.label;
  }
  save(st);
  return win;
}

export function ingestSessions(sessions) {
  const list = Array.isArray(sessions) ? sessions : [];
  const sorted = [...list].sort((a, b) => {
    const rank = (s) => (s.agentId === "coordinator" ? 0 : 1);
    const d = rank(a) - rank(b);
    if (d) return d;
    return String(a.key || a.sessionKey).localeCompare(String(b.key || b.sessionKey));
  });
  for (const s of sorted) {
    const key = s.key || s.sessionKey;
    if (!key) continue;
    ensureWindow(key, { agentId: s.agentId, label: s.label || s.title || s.agentId });
  }
  return snapshot();
}

export function bySerial(serial) {
  const st = load();
  return Object.values(st.windows).find((w) => w.serial === serial) || null;
}

export function bySession(sessionKey) {
  const st = load();
  return st.windows[sessionKey] || null;
}

export function setRoles(serial, roleIds) {
  const st = load();
  const win = Object.values(st.windows).find((w) => w.serial === serial);
  if (!win) throw new Error(`unknown window ${serial}`);
  const known = new Set(st.roles.map((r) => r.id));
  win.roles = [...new Set((roleIds || []).filter((id) => known.has(id)))];
  win.pickerOpen = false;
  save(st);
  return win;
}

export function setReportTo(serial, targets) {
  const st = load();
  const win = Object.values(st.windows).find((w) => w.serial === serial);
  if (!win) throw new Error(`unknown window ${serial}`);
  const cleaned = [];
  for (const t of targets || []) {
    if (!t || typeof t !== "object") continue;
    if (t.kind === "assigner") {
      if (!cleaned.some((c) => c.kind === "assigner")) cleaned.push({ kind: "assigner" });
    } else if (t.kind === "window" && t.serial && t.serial !== serial) {
      if (bySerial(t.serial) && !cleaned.some((c) => c.kind === "window" && c.serial === t.serial)) {
        cleaned.push({ kind: "window", serial: t.serial });
      }
    }
  }
  win.reportTo = cleaned;
  save(st);
  return win;
}

export function addCustomRole({ id, label }) {
  const st = load();
  const rid = String(id || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!rid) throw new Error("role id required");
  if (st.roles.some((r) => r.id === rid)) throw new Error(`role ${rid} already exists`);
  st.roles.push({ id: rid, label: String(label || rid).trim() || rid, custom: true });
  save(st);
  return st.roles;
}

export function openPicker(serial) {
  const st = load();
  const win = Object.values(st.windows).find((w) => w.serial === serial);
  if (!win) throw new Error(`unknown window ${serial}`);
  win.pickerOpen = true;
  save(st);
  return win;
}

export function closePicker(serial) {
  const st = load();
  const win = Object.values(st.windows).find((w) => w.serial === serial);
  if (!win) throw new Error(`unknown window ${serial}`);
  win.pickerOpen = false;
  save(st);
  return win;
}

export function assignTask({ fromSerial, toSerial, note }) {
  const from = bySerial(fromSerial);
  const to = bySerial(toSerial);
  if (!from) throw new Error(`unknown assigner ${fromSerial}`);
  if (!to) throw new Error(`unknown target ${toSerial}`);
  const st = load();
  st.windows[to.sessionKey].assignedBy = from.serial;
  const rec = {
    at: Date.now(),
    from: from.serial,
    to: to.serial,
    note: String(note || "").trim(),
  };
  st.assignments.push(rec);
  save(st);
  return { assignment: rec, window: st.windows[to.sessionKey] };
}

export function resolveTargets(win) {
  if (!win) return [];
  const out = [];
  const seen = new Set();
  for (const t of win.reportTo || []) {
    let dest = null;
    if (t.kind === "assigner") {
      if (win.assignedBy) dest = bySerial(win.assignedBy);
    } else if (t.kind === "window") {
      dest = bySerial(t.serial);
    }
    if (dest && dest.sessionKey && !seen.has(dest.sessionKey)) {
      seen.add(dest.sessionKey);
      out.push({ ...dest, via: t.kind });
    }
  }
  return out;
}

export function hardReportConfigured(win) {
  return Boolean(win && Array.isArray(win.reportTo) && win.reportTo.length);
}

export function recordReport(row) {
  const st = load();
  st.reports.push(row);
  if (st.reports.length > 80) st.reports = st.reports.slice(-80);
  const win = st.windows[row.fromSessionKey];
  if (win) win.lastReportAt = row.at;
  save(st);
  return row;
}

export function snapshot() {
  const st = load();
  const windows = Object.values(st.windows).sort((a, b) => {
    const na = Number(String(a.serial).slice(1)) || 0;
    const nb = Number(String(b.serial).slice(1)) || 0;
    return na - nb;
  });
  return {
    product: "SansanCodeAgent",
    roles: st.roles,
    windows,
    reports: st.reports.slice(-20).reverse(),
    assignments: st.assignments.slice(-20).reverse(),
  };
}

export function promptBlock({ sessionKey, agentId }) {
  let win = sessionKey ? bySession(sessionKey) : null;
  if (!win && sessionKey) {
    win = ensureWindow(sessionKey, { agentId });
  }
  const snap = snapshot();
  const lines = [
    `SansanCodeAgent window roster (mechanical, not a suggestion):`,
    ...snap.windows.map((w) => {
      const roles = (w.roles || []).join(",") || "(no roles)";
      const rt =
        (w.reportTo || []).length === 0
          ? "report-to unset (model may choose)"
          : `HARD report-to: ${w.reportTo.map((t) => (t.kind === "assigner" ? "assigner" : t.serial)).join(", ")}`;
      const me = win && w.serial === win.serial ? " ← YOU" : "";
      return `- ${w.serial} ${w.label || ""} (${w.agentId || "?"}) roles=[${roles}] ${rt}${me}`;
    }),
  ];
  if (win) {
    lines.push(
      `You are ${win.serial}. The main window can be a role; this window's roles are the checkboxes, not a persona rewrite.`,
    );
    if (hardReportConfigured(win)) {
      lines.push(
        `HARD report-to is set. After this turn the Gateway injects a report to the target window(s). You cannot skip it.`,
      );
    }
  }
  lines.push(
    `Standing forms (表单1 必读 / 表单2 规则 / extras) are NOT in this every-turn block. Read them with standing_forms. Extra forms are not stuffed here.`,
  );
  return lines.join("\n");
}
