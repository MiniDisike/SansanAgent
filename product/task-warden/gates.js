import fs from "node:fs";
import path from "node:path";
import { isDoneClaim, judgePresent, specPath, findRoot } from "./ledger.js";
import { mutateDebtReason, isHandoverFile, markDirty, markHandoverRead } from "./handover.js";
import { protocolPath } from "./protocol.js";
import { status as pipelineStatus } from "./pipeline.js";

const PLUGIN_ROOTS = [
  path.resolve("/agent/sand/task-warden-plugin"),
  path.resolve("/agent/sand/occupancy-plugin"),
];

const GATE_NAMES = new Set([
  "SPEC.md",
  "PROTOCOL.md",
  "VOICE.jsonl",
  "autonomy.json",
  "steer.json",
]);

export function resolveMaybe(file, workspaceDir) {
  if (!file || typeof file !== "string") return null;
  return path.isAbsolute(file) ? path.normalize(file) : path.normalize(path.join(workspaceDir || process.cwd(), file));
}

function realOrNorm(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.normalize(p);
  }
}

export function isGateFile(abs) {
  if (!abs) return false;
  const n = realOrNorm(abs);
  for (const root of PLUGIN_ROOTS) {
    if (n === root || n.startsWith(root + path.sep)) return true;
  }
  const base = path.basename(n);
  if (GATE_NAMES.has(base)) {
    const parent = path.basename(path.dirname(n));
    if (parent === ".warden" || n.includes(`${path.sep}.warden${path.sep}`)) return true;
  }
  return false;
}

function hintedPaths(params, derivedPaths, workspaceDir) {
  const out = [];
  const p = params || {};
  for (const key of ["path", "file", "file_path", "target"]) {
    if (typeof p[key] === "string") out.push(resolveMaybe(p[key], workspaceDir));
  }
  if (Array.isArray(p.files)) {
    for (const f of p.files) {
      if (typeof f === "string") out.push(resolveMaybe(f, workspaceDir));
      else if (f && typeof f.path === "string") out.push(resolveMaybe(f.path, workspaceDir));
    }
  }
  if (Array.isArray(derivedPaths)) {
    for (const d of derivedPaths) if (typeof d === "string") out.push(resolveMaybe(d, workspaceDir));
  }
  return out.filter(Boolean);
}

const DISK_MUTATORS = new Set(["write", "edit", "apply_patch", "exec", "commit_unit"]);
const PATH_TOOLS = new Set(["write", "edit", "apply_patch", "exec", "occupy", "write_unit", "commit_unit"]);

export function beforeToolDecision({ toolName, params, derivedPaths, workspaceDir, agentId }) {
  const root = findRoot(workspaceDir);
  const paths = hintedPaths(params, derivedPaths, root);

  if (isDoneClaim(toolName, params)) {
    return { block: true, blockReason: "done-claim must go through warden_record after warden_check exit 0." };
  }

  if (toolName === "warden_present") {
    const g = judgePresent(root);
    if (g) return { block: true, blockReason: g.reason };
    try {
      const pipe = pipelineStatus({ root });
      if (pipe.stuck && pipe.stuck.length) {
        return {
          block: true,
          blockReason: `【交付被拦】patch_pipeline status 红（卡住：${pipe.stuck.join(", ")}）。复制了没检查 / 检查了没替换 ⇒ 不许说做完了。`,
        };
      }
    } catch {
      /* fail-open on pipeline read */
    }
  }

  if (PATH_TOOLS.has(toolName)) {
    for (const p of paths) {
      if (isGateFile(p)) {
        return {
          block: true,
          blockReason: `[gate-file] ${path.basename(p)} 是闸文件，模型不许改。原话锁在 SPEC.md / PROTOCOL.md / 本插件源码。`,
        };
      }
    }
    if (toolName === "occupy" || toolName === "commit_unit") {
      const unitFile = params?.file || params?.path;
      const resolved = resolveMaybe(unitFile, workspaceDir);
      if (resolved && isGateFile(resolved)) {
        return {
          block: true,
          blockReason: `[gate-file] ${path.basename(resolved)} 是闸文件，模型不许改。`,
        };
      }
    }
  }

  if (DISK_MUTATORS.has(toolName)) {
    const debt = mutateDebtReason(root);
    if (debt) return { block: true, blockReason: debt };
  }

  void agentId;
  return null;
}

export function afterToolObserve({ toolName, params, derivedPaths, workspaceDir, isError }) {
  const root = workspaceDir || process.cwd();
  const paths = hintedPaths(params, derivedPaths, root);
  if (isError) return;
  if (toolName === "read" || toolName === "read_file") {
    for (const p of paths) {
      if (isHandoverFile(p, root)) markHandoverRead(root);
    }
  }
  if (toolName === "commit_unit") {
    for (const p of paths) {
      if (p && !isGateFile(p)) markDirty(root, p);
    }
    if (!paths.length && params?.unit_id) {
      markDirty(root, `(unit ${params.unit_id})`);
    }
  }
}

export { specPath, protocolPath };
