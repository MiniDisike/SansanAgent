// Sansan 工序内核 · 基础工具（零依赖）
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const KERNEL_VERSION = "0.7.0";

export function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function hmac(key, data) {
  return crypto.createHmac("sha256", key).update(data).digest("hex");
}

/** 规范 JSON：键排序，保证哈希稳定。 */
export function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}";
}

export function deBom(s) {
  return String(s ?? "").replace(/^\uFEFF/, "");
}

export function readText(file) {
  return deBom(fs.readFileSync(file, "utf8"));
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 原子写：先写临时文件再 rename；要么完整要么不存在。 */
export function atomicWrite(file, data) {
  ensureDir(path.dirname(file));
  const tmp = file + "." + process.pid + "." + crypto.randomBytes(4).toString("hex") + ".tmp";
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

export function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of readText(file).split(/\r?\n/)) {
    const s = line.trim();
    if (!s.startsWith("{")) continue;
    try {
      out.push(JSON.parse(s));
    } catch {
      /* 坏行跳过（由 journal.verify 负责报告断链） */
    }
  }
  return out;
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      /* spin */
    }
  }
}



export function withFileLock(lockFile, fn, { timeoutMs = 8000, staleMs = 30000 } = {}) {
  ensureDir(path.dirname(lockFile));
  const start = Date.now();
  for (;;) {
    try {
      const fd = fs.openSync(lockFile, "wx");
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      fs.closeSync(fd);
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      let stale = false;
      try {
        const st = fs.statSync(lockFile);
        stale = Date.now() - st.mtimeMs > staleMs;
      } catch {
        continue;
      }
      if (stale) {
        try {
          fs.unlinkSync(lockFile);
        } catch {
          /* 别人先回收了 */
        }
        continue;
      }
      if (Date.now() - start > timeoutMs) throw new Error("kernel lock timeout: " + lockFile);
      sleepSync(15);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lockFile);
    } catch {
      /* ignore */
    }
  }
}

export function fileSha(file) {
  if (!fs.existsSync(file)) return null;
  return sha256(fs.readFileSync(file));
}

/** 统一路径比较（Windows 大小写不敏感）。 */
export function normPath(p) {
  const n = path.resolve(String(p));
  return process.platform === "win32" ? n.toLowerCase() : n;
}

export function isInside(child, parent) {
  const c = normPath(child);
  const p = normPath(parent);
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}

/** 有效字符：去掉空白与标点后的字符（用于原话覆盖率）。 */
const INSIGNIFICANT = /[\s\p{P}\p{S}]/u;
export function isSignificant(ch) {
  return !INSIGNIFICANT.test(ch);
}

export function squash(s) {
  return String(s ?? "").replace(/\s+/g, "");
}

export function clip(s, n = 60) {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
}

export function newId(prefix) {
  return prefix + "-" + Date.now().toString(36) + crypto.randomBytes(3).toString("hex");
}

/** 内核拒绝：带机器可读 code、原因列表与"下一步可照抄的合法动作"。 */
export class Denied extends Error {
  constructor(code, reasons, nextActions = []) {
    const list = Array.isArray(reasons) ? reasons : [reasons];
    super("[" + code + "] " + list.join("；"));
    this.name = "Denied";
    this.code = code;
    this.reasons = list;
    this.nextActions = nextActions;
  }
  toJSON() {
    return { ok: false, denied: true, code: this.code, reasons: this.reasons, nextActions: this.nextActions };
  }
}
