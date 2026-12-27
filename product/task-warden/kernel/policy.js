// 三档权限（FR-22）：readonly / workspace（默认）/ full。策略文件在状态目录（工作区外）。
import fs from "node:fs";
import path from "node:path";
import { readText, isInside, atomicWrite } from "./util.js";

export const MUTATING_TOOLS = new Set(["write", "edit", "apply_patch", "exec", "occupy", "write_unit", "commit_unit", "seal_unit", "takeover_unit"]);

export const MODES = ["pipeline", "chat"];

export const DANGEROUS = [
  /\brm\s+(-\w*r\w*f|-\w*f\w*r)\w*\s+(\/|~|[a-z]:\\?)(\s|$)/i,
  /\brm\s+-\w*r\w*\s+\/(\s|$)/i,
  /Remove-Item\b[^|;]*-Recurse[^|;]*\s([a-z]:\\?|\\|\/|~)(\s|"|'|$)/i,
  /\b(rd|rmdir)\s+\/s\b[^|;]*\s[a-z]:\\?(\s|$)/i,
  /\bformat(\.com)?\s+[a-z]:/i,
  /\bdiskpart\b/i,
  /\breg(\.exe)?\s+delete\b/i,
  /\bSet-ExecutionPolicy\b/i,
  /\b(shutdown|Stop-Computer|Restart-Computer)\b/i,
  /\bmkfs(\.\w+)?\b/i,
  /\bdd\s+if=.*\bof=\/dev\//i,
  /(curl|wget)\b[^|]*\|\s*(ba|z)?sh\b/i,
  /\b(iwr|Invoke-WebRequest|irm|Invoke-RestMethod)\b[^|]*\|\s*(iex|Invoke-Expression)\b/i,
  /\bgit\s+push\b[^;|]*--force\b/i,
  /\bcipher\s+\/w\b/i,
];

export const NETWORK = [
  /\b(curl|wget|Invoke-WebRequest|iwr|Invoke-RestMethod|irm|Start-BitsTransfer|ssh|scp|sftp|ftp|telnet|nc|ncat)\b/i,
  /\b(npm|pnpm|yarn)\s+(i|install|add|publish|update|up)\b/i,
  /\bpip3?\s+install\b/i,
  /\bgit\s+(clone|fetch|pull|push)\b/i,
  /https?:\/\//i,
];

/** 只读命令启发式：这些 exec 不算"开工"，不受原话认领闸约束（仍受权限与闸文件约束）。 */
export const READONLY_EXEC = /^\s*(ls|dir|pwd|cat|type|head|tail|wc|echo|where|which|whoami|rg|grep|findstr|find|tree|stat|file|git\s+(status|log|diff|show|branch|rev-parse|blame|ls-files)|node\s+(-v|--version)|npm\s+(-v|--version|ls)|Get-ChildItem|gci|Get-Content|gc|Select-String|Get-Item|Test-Path|Resolve-Path|Get-Location)\b/i;

export function defaultPolicy() {
  return { tier: "workspace", mode: "pipeline", allowNetwork: false, commandAllow: [], pathAllow: [], requireReview: false, maxRedAttempts: 3 };
}

export function policyPath(stateDir) {
  return path.join(stateDir, "policy.json");
}

export function loadPolicy(stateDir) {
  const p = policyPath(stateDir);
  const base = defaultPolicy();
  if (!fs.existsSync(p)) return base;
  try {
    const j = JSON.parse(readText(p));
    const tier = ["readonly", "workspace", "full"].includes(j.tier) ? j.tier : base.tier;
    const mode = MODES.includes(j.mode) ? j.mode : base.mode;
    return { ...base, ...j, tier, mode };
  } catch {
    return { ...base, corrupt: true };
  }
}

export function setPolicyMode(stateDir, mode) {
  if (!MODES.includes(mode)) throw new Error("mode 只能是 " + MODES.join(" / "));
  const p = policyPath(stateDir);
  const j = fs.existsSync(p) ? JSON.parse(readText(p)) : {};
  atomicWrite(p, JSON.stringify({ ...j, mode }, null, 2) + "\n");
  return loadPolicy(stateDir);
}

export function commandOf(params) {
  const p = params || {};
  for (const k of ["command", "cmd", "script", "commandLine"]) if (typeof p[k] === "string") return p[k];
  if (Array.isArray(p.argv)) return p.argv.join(" ");
  return "";
}



export function evaluatePolicy({ policy, toolName, params, paths, root }) {
  if (!MUTATING_TOOLS.has(toolName)) return null;
  if (policy.tier === "readonly") {
    if (toolName === "exec" && READONLY_EXEC.test(commandOf(params))) return null;
    return { code: "policy.readonly", reason: "当前权限档位为「只读」：" + toolName + " 被拒。由人类在设置→权限中调整档位。" };
  }
  if (policy.tier === "full") return null;
  for (const p of paths) {
    if (isInside(p, root)) continue;
    if ((policy.pathAllow || []).some((a) => isInside(p, a))) continue;
    return { code: "policy.outside", reason: "「工作区写」档位：" + p + " 在工作区（" + root + "）之外，写入被拒。" };
  }
  if (toolName === "exec") {
    const cmd = commandOf(params);
    for (const re of DANGEROUS) if (re.test(cmd)) return { code: "policy.dangerous", reason: "危险命令被拒（匹配 " + re.source.slice(0, 40) + "）。" };
    if (!policy.allowNetwork) for (const re of NETWORK) if (re.test(cmd)) return { code: "policy.network", reason: "网络访问默认关闭：命令「" + cmd.slice(0, 80) + "」被拒。由人类在设置→权限中打开网络开关。" };
    const allow = (policy.commandAllow || []).map((s) => new RegExp(s, "i"));
    if (allow.length && !allow.some((re) => re.test(cmd)) && !READONLY_EXEC.test(cmd)) {
      return { code: "policy.command", reason: "命令不在允许清单内：「" + cmd.slice(0, 80) + "」。" };
    }
  }
  return null;
}
