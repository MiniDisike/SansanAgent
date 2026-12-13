import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { absorbCommittedComments } from "../notes/comment-gate.mjs";
import { stripProjectionText } from "../notes/comment-core.mjs";

const DEFAULT_MAP = path.join(
  process.env.OPENCLAW_STATE_DIR || `${process.env.HOME}/.openclaw`,
  "occupancy",
  "map.json",
);
const DEFAULT_LEASE_MS = 15 * 60 * 1000;

export function mapPath() {
  return process.env.SAND_OCCUPANCY_MAP || DEFAULT_MAP;
}

function now() {
  return Date.now();
}

function readMapUnlocked() {
  const file = mapPath();
  if (!fs.existsSync(file)) {
    return { version: 1, units: {}, events: [] };
  }
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function writeMapUnlocked(map) {
  const file = mapPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(map, null, 2));
  fs.renameSync(tmp, file);
}

function withLock(fn) {
  const lock = `${mapPath()}.lock`;
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const start = Date.now();
  while (true) {
    try {
      const fd = fs.openSync(lock, "wx");
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      if (Date.now() - start > 5000) throw new Error("occupancy map lock timeout");
      const waitUntil = Date.now() + 20;
      while (Date.now() < waitUntil) {
        /* spin */
      }
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lock);
    } catch {
      // ignore
    }
  }
}

function pushEvent(map, event) {
  map.events = map.events || [];
  map.events.push({ ts: now(), ...event });
  if (map.events.length > 200) map.events = map.events.slice(-200);
}

export function currentProjectRoot() {
  try {
    const f = path.join(
      process.env.OPENCLAW_STATE_DIR || `${process.env.HOME}/.openclaw`,
      "sansan-roles",
      "projects.json",
    );
    if (!fs.existsSync(f)) return null;
    const st = JSON.parse(fs.readFileSync(f, "utf8"));
    const p = (st.projects || []).find((x) => x.id === st.currentId);
    return p?.path || null;
  } catch {
    return null;
  }
}

export function resolveFile(file, workspaceDir) {
  if (!file) throw new Error("file is required");
  const projectRoot = currentProjectRoot();
  const base = projectRoot || workspaceDir || process.cwd();
  const resolved = path.isAbsolute(file)
    ? path.normalize(file)
    : path.normalize(path.join(base, file));
  if (projectRoot) {
    const root = path.resolve(projectRoot);
    const n = path.resolve(resolved);
    if (n !== root && !n.startsWith(root + path.sep)) {
      throw new Error(`file outside current project (${path.basename(root)}): ${file}`);
    }
  }
  return resolved;
}

export function findSpan(content, anchor) {
  if (!anchor || !anchor.trim()) throw new Error("start_anchor is required");
  const idx = content.indexOf(anchor);
  if (idx < 0) throw new Error(`anchor not found: ${JSON.stringify(anchor)}`);
  if (content.indexOf(anchor, idx + 1) >= 0) {
    throw new Error(`anchor is not unique in file: ${JSON.stringify(anchor)}`);
  }
  const lineStart = content.lastIndexOf("\n", idx - 1) + 1;
  let brace = content.indexOf("{", idx);
  let end;
  if (brace < 0) {
    const nextBlank = content.indexOf("\n\n", idx);
    end = nextBlank < 0 ? content.length : nextBlank;
  } else {
    let depth = 0;
    let i = brace;
    for (; i < content.length; i++) {
      const ch = content[i];
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          const nl = content.indexOf("\n", i);
          end = nl < 0 ? content.length : nl;
          break;
        }
      }
    }
    if (end === undefined) throw new Error("could not find end of occupied span");
  }
  const startLine = content.slice(0, lineStart).split("\n").length;
  const span = content.slice(lineStart, end);
  const unitLines = span.split("\n");
  return {
    start: lineStart,
    end,
    globalStartLine: startLine,
    span,
    unitLineCount: unitLines.length,
  };
}

function rangesOverlap(a, b) {
  return a.start < b.end && b.start < a.end;
}

function liveUnits(map) {
  const t = now();
  return Object.values(map.units || {}).filter(
    (u) => u.status === "occupied" && (!u.lease?.expires_at || u.lease.expires_at > t),
  );
}

function expireUnits(map) {
  const t = now();
  for (const unit of Object.values(map.units || {})) {
    if (unit.status === "occupied" && unit.lease?.expires_at && unit.lease.expires_at <= t) {
      unit.status = "expired";
      pushEvent(map, { kind: "expire", unit_id: unit.unit_id, agent: unit.agent });
    }
  }
}

function occupancyIndex(map) {
  const index = {};
  for (const unit of liveUnits(map)) {
    const key = `${unit.file}::${unit.anchor}`;
    index[key] = {
      file: unit.file,
      start_anchor: unit.anchor,
      agent: unit.agent,
      unit_id: unit.unit_id,
      lease: unit.lease,
    };
  }
  return index;
}

export function snapshot() {
  return withLock(() => {
    const map = readMapUnlocked();
    expireUnits(map);
    writeMapUnlocked(map);
    return { ...map, index: occupancyIndex(map) };
  });
}

export function occupy({ agent, file, startAnchor, leaseMs, workspaceDir }) {
  if (!agent) throw new Error("agent is required");
  const abs = resolveFile(file, workspaceDir);
  const content = fs.readFileSync(abs, "utf8");
  const span = findSpan(content, startAnchor);
  const ttl = leaseMs || DEFAULT_LEASE_MS;
  return withLock(() => {
    const map = readMapUnlocked();
    expireUnits(map);
    for (const other of liveUnits(map)) {
      if (other.file !== abs) continue;
      const otherContent = fs.readFileSync(abs, "utf8");
      let otherSpan;
      try {
        otherSpan = findSpan(otherContent, other.anchor);
      } catch {
        continue;
      }
      if (rangesOverlap(span, otherSpan)) {
        throw new Error(
          `occupancy conflict: ${other.agent} holds ${other.unit_id} on ${path.basename(abs)} ` +
            `anchor ${JSON.stringify(other.anchor)} (unit-local line 1)`,
        );
      }
    }
    const unit_id = `unit-${crypto.randomBytes(4).toString("hex")}`;
    const unit = {
      unit_id,
      agent,
      file: abs,
      anchor: startAnchor,
      status: "occupied",
      lease: { holder: agent, granted_at: now(), expires_at: now() + ttl, ttl_ms: ttl },
      original_span: span.span,
      draft: span.span,
      global_start_line_at_occupy: span.globalStartLine,
      occupied_at: now(),
    };
    map.units[unit_id] = unit;
    pushEvent(map, {
      kind: "occupy",
      unit_id,
      agent,
      file: abs,
      anchor: startAnchor,
      unit_line_1: span.span.split("\n")[0],
    });
    writeMapUnlocked(map);
    return {
      unit_id,
      agent,
      file: abs,
      anchor: startAnchor,
      lease: unit.lease,
      unit_line_1: span.span.split("\n")[0],
      unit_line_count: span.unitLineCount,
      note: "This span is unit-local line 1 until commit. Global line numbers are not identity.",
    };
  });
}

export function writeUnit({ agent, unitId, content }) {
  if (!agent) throw new Error("agent is required");
  if (typeof content !== "string") throw new Error("content is required");
  return withLock(() => {
    const map = readMapUnlocked();
    expireUnits(map);
    const unit = map.units[unitId];
    if (!unit) throw new Error(`unknown unit_id: ${unitId}`);
    if (unit.status !== "occupied") throw new Error(`unit ${unitId} is ${unit.status}`);
    if (unit.agent !== agent) {
      throw new Error(`unit ${unitId} is held by ${unit.agent}, not ${agent}`);
    }
    unit.draft = content;
    unit.lease.expires_at = now() + (unit.lease.ttl_ms || DEFAULT_LEASE_MS);
    unit.updated_at = now();
    const lines = content.split("\n");
    pushEvent(map, {
      kind: "write_unit",
      unit_id: unitId,
      agent,
      unit_line_count: lines.length,
      unit_line_1: lines[0] || "",
    });
    writeMapUnlocked(map);
    return {
      unit_id: unitId,
      agent,
      file: unit.file,
      unit_line_count: lines.length,
      unit_line_1: lines[0] || "",
      preview: lines.slice(0, 8).map((text, i) => ({ unit_line: i + 1, text })),
      file_on_disk_unchanged: true,
    };
  });
}

export function commitUnit({ agent, unitId }) {
  if (!agent) throw new Error("agent is required");
  return withLock(() => {
    const map = readMapUnlocked();
    expireUnits(map);
    const unit = map.units[unitId];
    if (!unit) throw new Error(`unknown unit_id: ${unitId}`);
    if (unit.status !== "occupied") throw new Error(`unit ${unitId} is ${unit.status}`);
    if (unit.agent !== agent) {
      throw new Error(`unit ${unitId} is held by ${unit.agent}, not ${agent}`);
    }
    const disk = fs.readFileSync(unit.file, "utf8");
    const span = findSpan(disk, unit.anchor);
    const body = stripProjectionText(unit.draft);
    const next = disk.slice(0, span.start) + body + disk.slice(span.end);
    const tmp = `${unit.file}.${unit.unit_id}.tmp`;
    fs.writeFileSync(tmp, next);
    fs.renameSync(tmp, unit.file);
    absorbCommittedComments({ file: unit.file, before: disk, after: next, agent });
    unit.status = "committed";
    unit.committed_at = now();
    unit.committed_span = unit.draft;
    unit.lease.expires_at = now();
    pushEvent(map, { kind: "commit_unit", unit_id: unitId, agent, file: unit.file });
    writeMapUnlocked(map);
    return {
      unit_id: unitId,
      agent,
      file: unit.file,
      status: "committed",
      unit_line_count: unit.draft.split("\n").length,
    };
  });
}

export function blockMutatingFs({ toolName, params, derivedPaths, workspaceDir }) {
  const names = new Set(["write", "edit", "apply_patch"]);
  if (!names.has(toolName)) return null;
  const map = snapshot();
  const live = liveUnits(map);
  const hinted = [];
  const p = params || {};
  for (const key of ["path", "file", "file_path", "target"]) {
    if (typeof p[key] === "string") hinted.push(resolveFile(p[key], workspaceDir));
  }
  if (Array.isArray(derivedPaths)) {
    for (const d of derivedPaths) {
      if (typeof d === "string") hinted.push(resolveFile(d, workspaceDir));
    }
  }
  const occupiedFiles = new Set(live.map((u) => u.file));
  const hits = hinted.filter((f) => occupiedFiles.has(f));
  const reason =
    hits.length > 0 || live.length > 0
      ? `${toolName} is last-write-wins and is blocked while occupancy is active. ` +
        `Use occupy / write_unit / commit_unit. Live units: ` +
        live.map((u) => `${u.agent}:${u.unit_id}`).join(", ")
      : `${toolName} is denied for occupancy sessions. Use occupy / write_unit / commit_unit.`;
  return reason;
}
