import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  absorbCommittedComments,
  briefComments,
  fullTextView,
  ledgerDetailForAgent,
  ledgerPath,
  listComments,
  loadRecord,
  reminderText,
  removeOwnFromLedger,
  revOf,
} from "../notes/comment-gate.mjs";
import { stripProjectionText } from "../notes/comment-core.mjs";
import { conserveLines, countLines, isSystemPadLine, padStyle } from "./lines.js";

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

function defaultErrorStatus(code) {
  const c = typeof code === "string" ? code : "";
  if (
    c.startsWith("occupancy.") ||
    c.startsWith("unit.") ||
    c.startsWith("line.") ||
    c.startsWith("LINE_") ||
    c.startsWith("patch.") ||
    c.startsWith("merge.") ||
    c === "UNITS_ACTIVE"
  ) {
    return 409;
  }
  return undefined;
}

function collabError(code, message, details, { retryable = false, nextActions = [] } = {}) {
  const err = Object.assign(new Error(message), { code, details, retryable, nextActions });
  const status = defaultErrorStatus(code);
  if (status) err.status = status;
  return err;
}

// 统一文件键：Windows 下解析符号链接/目录联接/8.3 短路径并小写化，保证同一物理文件只有一个键。
function canonicalPath(p) {
  const abs = path.resolve(String(p));
  let cur = abs;
  const tail = [];
  while (true) {
    try {
      const real = fs.realpathSync.native ? fs.realpathSync.native(cur) : fs.realpathSync(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const dir = path.dirname(cur);
      if (dir === cur) return abs;
      tail.push(path.basename(cur));
      cur = dir;
    }
  }
}

export function fileKey(p) {
  if (!p) return "";
  let key = canonicalPath(p);
  if (process.platform === "win32") key = key.toLowerCase();
  return key;
}

export function sameFile(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  return fileKey(a) === fileKey(b);
}

const MAX_EVENTS = 100;
const MAX_COMMITTED_UNITS = 20;
const MAX_INACTIVE_UNITS = 40;

function pruneMap(map) {
  if (!map || typeof map !== "object") return;
  if (!map.units || typeof map.units !== "object") map.units = {};
  if (!Array.isArray(map.events)) map.events = [];
  if (map.events.length > MAX_EVENTS) map.events = map.events.slice(-MAX_EVENTS);
  const committed = [];
  for (const [id, unit] of Object.entries(map.units)) {
    if (!unit || typeof unit !== "object") continue;
    if (unit.status === "committed") {
      // 已提交历史单元不再保留整段 draft / original_span 全文，只保留定位与校验所需字段。
      delete unit.draft;
      delete unit.draft_origins;
      delete unit.original_span;
      committed.push([id, unit]);
    }
  }
  if (committed.length > MAX_COMMITTED_UNITS) {
    committed.sort((a, b) => (a[1].committed_at || 0) - (b[1].committed_at || 0));
    for (let i = 0; i < committed.length - MAX_COMMITTED_UNITS; i += 1) delete map.units[committed[i][0]];
  }
  const inactive = Object.entries(map.units).filter(([, u]) => u && ["released", "expired", "handed_over"].includes(u.status));
  if (inactive.length > MAX_INACTIVE_UNITS) {
    const stamp = (u) => u.updated_at || u.released_at || u.handed_at || u.occupied_at || 0;
    inactive.sort((a, b) => stamp(a[1]) - stamp(b[1]));
    for (let i = 0; i < inactive.length - MAX_INACTIVE_UNITS; i += 1) delete map.units[inactive[i][0]];
  }
}

function emptyMap() {
  return { version: 1, units: {}, events: [] };
}

function validMapShape(m) {
  return Boolean(m) && typeof m === "object" && !Array.isArray(m) && m.units && typeof m.units === "object" && !Array.isArray(m.units);
}

function readMapUnlocked() {
  const file = mapPath();
  if (!fs.existsSync(file)) {
    return emptyMap();
  }
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return emptyMap();
    throw err;
  }
  try {
    const parsed = JSON.parse(text);
    if (!validMapShape(parsed)) throw new Error("invalid occupancy map structure (missing units object)");
    if (!Array.isArray(parsed.events)) parsed.events = [];
    return parsed;
  } catch (parseErr) {
    let corruptBackup = null;
    try {
      corruptBackup = `${file}.corrupt-${Date.now()}-${process.pid}`;
      fs.copyFileSync(file, corruptBackup);
    } catch {
      corruptBackup = null;
    }
    const bak = `${file}.bak`;
    if (fs.existsSync(bak)) {
      try {
        const fromBak = JSON.parse(fs.readFileSync(bak, "utf8"));
        if (validMapShape(fromBak)) {
          if (!Array.isArray(fromBak.events)) fromBak.events = [];
          fromBak.recovered = { from: bak, corrupt_backup: corruptBackup, at: now() };
          pushEvent(fromBak, { kind: "map_recovered_from_backup", backup: bak, corrupt_backup: corruptBackup });
          try {
            writeMapUnlocked(fromBak);
          } catch {
            /* 恢复写入失败时仍返回已解析的备份内容 */
          }
          return fromBak;
        }
      } catch {
        /* 备份也不可用 → 明确报错 */
      }
    }
    const err = collabError(
      "occupancy.map_corrupt",
      "占位图 map.json 损坏，无法解析：" + (parseErr && parseErr.message ? parseErr.message : String(parseErr)),
      {
        file,
        corrupt_backup: corruptBackup,
        backup_file: bak,
        backup_available: fs.existsSync(bak),
        parse_error: parseErr && parseErr.message ? parseErr.message : String(parseErr),
      },
      {
        retryable: false,
        nextActions: [
          `原文件已备份为 ${corruptBackup || "(.corrupt-*)"}；检查占位目录下是否有可用的 .bak 备份`,
          "人工修复/替换 map.json 后再重试；修复前不要继续写入，以免并发冲突保护失效",
          "检查占位目录 map.json 与可用的 .bak 备份",
        ],
      },
    );
    err.status = 500;
    throw err;
  }
}

function writeMapUnlocked(map) {
  const file = mapPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  pruneMap(map);
  const json = JSON.stringify(map, null, 2);
  writeBufferAtomic(file, Buffer.from(json, "utf8"), ".tmp");
  try {
    writeBufferAtomic(`${file}.bak`, Buffer.from(json, "utf8"), ".tmp");
  } catch {
    /* 备份失败不影响主写盘 */
  }
}

const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 15000;

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  if (n === process.pid) return true;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function readLockInfo(lock) {
  let stat;
  try {
    stat = fs.statSync(lock);
  } catch {
    return null;
  }
  let text = "";
  try {
    text = fs.readFileSync(lock, "utf8").trim();
  } catch {
    return null;
  }
  const out = { raw: text, mtimeMs: stat.mtimeMs };
  if (!text) return out;
  try {
    const j = JSON.parse(text);
    if (j && typeof j === "object") {
      out.pid = Number(j.pid);
      out.ts = Number(j.ts) || stat.mtimeMs;
      out.host = typeof j.host === "string" ? j.host : null;
      out.token = typeof j.token === "string" ? j.token : null;
      return out;
    }
  } catch {
    /* 兼容旧的纯 pid 锁文件 */
  }
  if (/^\d+$/.test(text)) {
    out.pid = Number(text);
    out.ts = stat.mtimeMs;
    out.host = os.hostname();
  }
  return out;
}

function lockIsStale(info) {
  if (!info) return false;
  const age = Date.now() - (info.ts || info.mtimeMs || 0);
  if (info.host && info.host !== os.hostname()) return age > LOCK_STALE_MS;
  if (Number.isInteger(info.pid) && info.pid > 0) {
    if (!pidAlive(info.pid)) return true;
    return age > LOCK_STALE_MS;
  }
  // 无法解析的锁文件给一个短观察窗口，避免抢走刚创建还没写完的锁
  return age > 2000;
}

function withLock(fn) {
  const lock = `${mapPath()}.lock`;
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const start = Date.now();
  const token = crypto.randomBytes(8).toString("hex");
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  let acquired = false;
  while (true) {
    try {
      const fd = fs.openSync(lock, "wx");
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now(), host: os.hostname(), token }));
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      const info = readLockInfo(lock);
      if (info && lockIsStale(info)) {
        const staleName = `${lock}.stale.${process.pid}.${Date.now()}`;
        try {
          fs.renameSync(lock, staleName);
          try {
            fs.unlinkSync(staleName);
          } catch {
            /* ignore */
          }
        } catch {
          /* 另一个进程已处理，重试即可 */
        }
        continue;
      }
      if (Date.now() - start > LOCK_TIMEOUT_MS) {
        const err = collabError(
          "occupancy.lock_timeout",
          "occupancy map lock timeout",
          {
            lock,
            waited_ms: Date.now() - start,
            holder: info ? { pid: info.pid ?? null, host: info.host ?? null, ts: info.ts ?? info.mtimeMs ?? null } : null,
          },
          {
            retryable: true,
            nextActions: [
              "稍后重试该操作",
              "检查占位目录下是否有残留的 .lock 文件（锁文件内记录了 pid/host/时间戳）",
              "确认持锁进程已退出后清理锁文件再重试",
            ],
          },
        );
        err.status = 409;
        throw err;
      }
      Atomics.wait(sleeper, 0, 0, 20);
    }
  }
  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        const cur = JSON.parse(fs.readFileSync(lock, "utf8"));
        if (cur && cur.token === token) fs.unlinkSync(lock);
        else if (!cur || cur.token == null) {
          /* 不是我们的锁格式时不误删 */
        }
      } catch {
        try {
          if (Number(fs.readFileSync(lock, "utf8").trim()) === process.pid) fs.unlinkSync(lock);
        } catch {
          /* ignore */
        }
      }
    }
  }
}

function pushEvent(map, event) {
  map.events = map.events || [];
  map.events.push({ ts: now(), ...event });
  if (map.events.length > MAX_EVENTS) map.events = map.events.slice(-MAX_EVENTS);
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

function insideRoot(n, root) {
  const a = fileKey(n);
  const b = fileKey(root);
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}

export function resolveFile(file, workspaceDir, opts) {
  if (typeof file !== "string" || !file.trim()) {
    const err = collabError(
      "invalid_param",
      "file is required",
      { param: "file", got: Array.isArray(file) ? "array" : file == null ? String(file) : typeof file },
      { retryable: false, nextActions: ["传 file（相对生效 root 的路径或绝对路径）", "先 context 查看当前 root 与占位图"] },
    );
    err.status = 400;
    throw err;
  }
  const allowExplicit = Boolean(opts && opts.explicitRoot);
  const projectRoot = currentProjectRoot();
  const wsRaw = workspaceDir && String(workspaceDir).trim() ? path.resolve(String(workspaceDir).trim()) : null;
  let explicitRoot = null;
  if (allowExplicit && wsRaw) {
    let isDir = false;
    try {
      isDir = fs.statSync(wsRaw).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      const err = collabError(
        "root.not_found",
        "工程根不存在或不是目录：" + wsRaw,
        { root: wsRaw, workspace_dir: String(workspaceDir), root_source: "request" },
        { retryable: false, nextActions: ["确认 root 路径存在且是目录", "或先让人类在 Sansan 界面选择项目"] },
      );
      err.status = 400;
      throw err;
    }
    explicitRoot = wsRaw;
  }
  if (explicitRoot) {
    const n = path.isAbsolute(file) ? path.normalize(file) : path.normalize(path.resolve(explicitRoot, file));
    const abs = path.resolve(n);
    if (!insideRoot(abs, explicitRoot)) {
      throw collabError(
        "root.mismatch",
        `file outside requested root (${path.basename(explicitRoot)}): ${file}`,
        {
          file: String(file),
          resolved: abs,
          root: explicitRoot,
          root_source: "request",
          roles_root: projectRoot ? path.resolve(projectRoot) : null,
          workspace_dir: explicitRoot,
        },
        {
          retryable: true,
          nextActions: [
            "改用请求 root 内的文件路径（相对路径按请求 root 解析）",
            "或传请求 root 内的绝对路径",
            "或去掉 root 参数改用 Sansan 当前项目",
          ],
        },
      );
    }
    return canonicalPath(n);
  }
  const base = projectRoot || workspaceDir || process.cwd();
  let resolved = path.isAbsolute(file)
    ? path.normalize(file)
    : path.normalize(path.join(base, file));
  if (projectRoot) {
    const root = path.resolve(projectRoot);
    const n = path.resolve(resolved);
    if (!insideRoot(n, root)) {
      throw collabError(
        "root.mismatch",
        `file outside current project (${path.basename(root)}): ${file}`,
        { file: String(file), resolved: n, root, root_source: "roles.current_project", workspace_dir: workspaceDir || null },
        {
          retryable: true,
          nextActions: [
            "改用当前项目内的文件路径",
            `或让人类在界面把当前项目切换为 ${path.dirname(n)}`,
            "或在请求里显式传 root 指定工程根",
          ],
        },
      );
    }
  }
  return canonicalPath(resolved);
}

function rootMeta(workspaceDir, explicitRoot) {
  if (explicitRoot && workspaceDir) return { root: path.resolve(String(workspaceDir)), rootSource: "request" };
  const pr = currentProjectRoot();
  if (pr) return { root: path.resolve(pr), rootSource: "roles.current_project" };
  if (workspaceDir) return { root: path.resolve(String(workspaceDir)), rootSource: "workspace" };
  return { root: null, rootSource: null };
}

const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });

function normalizeNewlines(text) {
  return String(text).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function encodingUnsupportedError(file, detail) {
  const err = collabError(
    "file.encoding_unsupported",
    "文件不是有效的 UTF-8 编码，拒绝读写以免损坏：" + file,
    {
      file,
      encoding: "unsupported",
      expected: "utf-8",
      reason: detail && detail.message ? detail.message : String(detail || "invalid utf-8"),
      size: detail && detail.size != null ? detail.size : null,
      hint: "非 UTF-8（如 GBK/二进制）文件不会被改写；请先转码为 UTF-8 后重试",
    },
    {
      retryable: false,
      nextActions: [
        "把该文件转码为 UTF-8（可保留原备份）后再重试",
        "不要用本工具改写二进制或 GBK/UTF-16 等非 UTF-8 文件",
        "先 read 核对文件编码",
      ],
    },
  );
  err.status = 409;
  return err;
}

function readRawTextInfo(file) {
  const raw = fs.readFileSync(file);
  const bom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
  const body = bom ? raw.subarray(3) : raw;
  let decoded;
  try {
    decoded = UTF8_FATAL.decode(body);
  } catch (err) {
    throw encodingUnsupportedError(file, { message: err && err.message ? err.message : String(err), size: raw.length });
  }
  if (decoded.includes("\uFFFD") && !Buffer.from(decoded, "utf8").equals(Buffer.from(body))) {
    throw encodingUnsupportedError(file, "invalid utf-8 replacement", raw.length);
  }
  const eol = decoded.includes("\r\n") ? "\r\n" : "\n";
  return { text: normalizeNewlines(decoded), bom, eol, raw };
}

function readFileStrict(file, meta = {}) {
  try {
    return readRawTextInfo(file).text;
  } catch (err) {
    if (err && err.code === "ENOENT" || err && err.code === "ENOTDIR") {
      const e = collabError(
        "file.not_found",
        "文件不存在：" + file,
        { file, resolved: file, root: meta.root || null, root_source: meta.rootSource || null },
        {
          retryable: false,
          nextActions: ["核对 file 与 root 是否指向同一工程", "相对路径按生效 root 解析；可先 context 查看当前 root", "或改传绝对路径"],
        },
      );
      e.status = 404;
      throw e;
    }
    throw err;
  }
}

const TRANSIENT_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES", "ETXTBSY"]);
const WRITE_RETRY_DELAYS_MS = [100, 200, 400];

function sleepSync(ms) {
  if (!(ms > 0)) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* Atomics.wait 不可用时只执行一次额外重试 */
  }
}

function writeRetryDelays() {
  const raw = process.env.SANSAN_WRITE_RETRY_MS;
  if (raw != null && String(raw).trim()) {
    const parts = String(raw)
      .split(",")
      .map((v) => Number(v))
      .filter((v) => Number.isFinite(v) && v >= 0);
    if (parts.length) return parts;
  }
  return WRITE_RETRY_DELAYS_MS;
}

function diskWriteError(file, failed, attempts) {
  const code = failed && failed.code ? String(failed.code) : null;
  const transient = Boolean(code && TRANSIENT_FS_CODES.has(code));
  const base = path.basename(file);
  const err = collabError(
    "disk.write_failed",
    "写入磁盘失败（" + (code || "unknown") + "，" + attempts + " 次尝试）：" + base + (transient ? " 正被其它进程占用，可稍后重试" : ""),
    {
      file,
      error_code: code,
      syscall: failed && failed.syscall ? String(failed.syscall) : null,
      attempts,
      retryable: transient,
      reason: failed && failed.message ? String(failed.message).slice(0, 300) : String(failed || ""),
    },
    {
      retryable: transient,
      nextActions: transient
        ? [
            "文件可能正被编译器/编辑器/索引进程短暂占用：稍后重试同一操作",
            "若持续失败：确认没有外部程序长期锁定该文件，或先 release 后重试",
            "先 context/snapshot 核对文件内容与写单元状态，不要绕过写单元直接覆盖",
          ]
        : [
            "检查目标路径是否存在且可写、磁盘空间是否充足",
            "先 context/snapshot 核对文件内容与写单元状态，不要直接改盘覆盖",
            "查看占用目录日志/写单元错误详情中的 error_code 与 reason",
          ],
    },
  );
  err.status = transient ? 503 : 500;
  if (failed) {
    try {
      err.cause = failed;
    } catch {
      /* ignore */
    }
  }
  return err;
}

/** tmp+rename 原子写；Windows 下 rename 可能因编译器/编辑器/索引进程短暂共享读句柄报
 * EPERM/EBUSY/EACCES/ETXTBSY。对这类错误做有限退避重试，每次失败都清理临时文件；
 * 最终失败抛结构化 disk.write_failed（瞬时占用 retryable=true，503）。 */
function writeBufferAtomic(file, buf, suffix = ".tmp") {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}${suffix}`;
  const delays = writeRetryDelays();
  let failed = null;
  let attempts = 0;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    attempts = attempt + 1;
    try {
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      failed = err;
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* 清理失败不覆盖原始写入错误 */
      }
      const transient = Boolean(err && TRANSIENT_FS_CODES.has(err.code));
      if (!transient || attempt >= delays.length) break;
      sleepSync(delays[attempt]);
    }
  }
  throw diskWriteError(file, failed, attempts);
}

/** 按磁盘原有 EOL 与 UTF-8 BOM 写回（输入是 LF 归一化文本），不产生混合行尾。 */
function writeDiskText(file, normalizedText, suffix = ".tmp") {
  let bom = false;
  let eol = "\n";
  try {
    const info = readRawTextInfo(file);
    bom = info.bom;
    eol = info.eol;
  } catch {
    /* 文件还不存在或不可读时按 UTF-8 LF 写 */
  }
  let text = normalizeNewlines(normalizedText);
  if (eol === "\r\n") text = text.replace(/\n/g, "\r\n");
  const buf = Buffer.from((bom ? "\uFEFF" : "") + text, "utf8");
  writeBufferAtomic(file, buf, suffix);
}

const MARKDOWN_FILE = /\.(md|markdown|mdx)$/i;
const C_LIKE_FILE =
  /\.(m|c)?[jt]sx?$|\.(json|jsonc|json5)$|\.(c|h|cc|cpp|cxx|hpp|hh|hxx|cs|java|kt|kts|go|rs|swift|scala|dart|php|css|scss|less)$/i;
const REGEX_PRECEDERS = new Set(["(", "[", "{", ",", ";", ":", "=", "!", "&", "|", "?", "+", "-", "*", "%", "<", ">", "~", "^"]);
const REGEX_KEYWORDS = new Set(["return", "typeof", "case", "in", "of", "new", "delete", "void", "throw", "else", "do", "yield", "await"]);

function lineOfIndex(content, idx) {
  return content.slice(0, idx).split("\n").length;
}

function anchorCandidateLines(content, anchor) {
  const lines = content.split("\n");
  const candidates = [];
  let at = content.indexOf(anchor);
  while (at >= 0) {
    candidates.push(lineOfIndex(content, at));
    at = content.indexOf(anchor, at + anchor.length);
  }
  return { lines, candidates };
}

function ambiguousAnchorError(anchor, file, candidates, lines, which) {
  return collabError(
    "anchor.ambiguous",
    `anchor is not unique in file: ${JSON.stringify(anchor)}`,
    {
      anchor,
      ...(file ? { file } : {}),
      ...(which ? { which } : {}),
      occurrences: candidates.length,
      candidates,
      candidate_lines: candidates.map((line) => ({ line, text: lines[line - 1] || "" })),
    },
    {
      retryable: true,
      nextActions: ["换一个更长的唯一锚点（带上更多上下文）", "或从候选行中选定目标，用更精确的锚点重试"],
    },
  );
}

function isRustSource(file, content) {
  const f = String(file || "");
  if (/\.rs$/i.test(f)) return true;
  // 已知扩展名的非 .rs 文件（.js/.ts 等）绝不按 Rust 识别；只有无扩展名时才用内容特征保守判断。
  const base = f.replace(/\\/g, "/").split("/").pop();
  if (base && /\.[A-Za-z0-9]+$/.test(base)) return false;
  return typeof content === "string" && /(?:^|\n)\s*(?:pub\s+)?(?:fn|impl|use\s+[A-Za-z_:]+|mod|struct|enum|trait)\b/.test(content);
}

/** 从 content[i] 的 ' 开始：若是 Rust 字符字面量（含转义/Unicode）返回其结束位置；若是生命周期/标签返回 i+1（只跳过引号本身）。 */
function rustCharLiteralEnd(content, i) {
  const n = content.length;
  let j = i + 1;
  if (j >= n || content[j] === "\n" || content[j] === "\r") return i + 1;
  if (content[j] === "\\") {
    j += 1;
    if (j >= n) return i + 1;
    if (content[j] === "u" && content[j + 1] === "{") {
      const close = content.indexOf("}", j + 2);
      if (close > 0 && content[close + 1] === "'") return close + 2;
      return i + 1;
    }
    if (content[j] === "x") {
      const end = j + 3;
      if (end < n && /^[0-9a-fA-F]{2}$/.test(content.slice(j + 1, j + 3)) && content[end] === "'") return end + 1;
      return i + 1;
    }
    if (content[j + 1] === "'") return j + 2;
    return i + 1;
  }
  if (content[j + 1] === "'") return j + 2;
  return i + 1;
}

/** Rust 原始字符串 r"..." / r#"..."# / br#"..."# / cr"..."#：返回结束位置；不是原始字符串则返回 -1。 */
function rustRawStringEnd(content, i) {
  const head = /^(?:br|cr|r)(#*)"/.exec(content.slice(i, i + 24));
  if (!head) return -1;
  const close = '"' + head[1];
  const at = content.indexOf(close, i + head[0].length);
  return at < 0 ? content.length : at + close.length;
}

function scanCode(content, visit, opts = {}) {
  const rust = opts && opts.rust === true;
  const n = content.length;
  let i = 0;
  let mode = "code";
  let escaped = false;
  let regexClass = false;
  let braceDepth = 0;
  let blockDepth = 0;
  let lastChar = "";
  let lastWord = "";
  const interp = [];
  const regexAllowed = () => !lastChar || REGEX_PRECEDERS.has(lastChar) || REGEX_KEYWORDS.has(lastWord);
  while (i < n) {
    const ch = content[i];
    if (mode === "line") {
      if (ch === "\n") mode = "code";
      i += 1;
      continue;
    }
    if (mode === "block") {
      if (rust && ch === "/" && content[i + 1] === "*") {
        blockDepth += 1;
        i += 2;
        continue;
      }
      if (ch === "*" && content[i + 1] === "/") {
        if (rust && blockDepth > 1) {
          blockDepth -= 1;
          i += 2;
          continue;
        }
        mode = "code";
        i += 2;
      } else i += 1;
      continue;
    }
    if (mode === "single" || mode === "double") {
      const quote = mode === "single" ? "'" : '"';
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) {
        mode = "code";
        lastChar = quote;
        lastWord = "";
      } else if (ch === "\n") {
        mode = "code";
        continue;
      }
      i += 1;
      continue;
    }
    if (mode === "template") {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "`") {
        mode = "code";
        lastChar = "`";
        lastWord = "";
      } else if (ch === "$" && content[i + 1] === "{") {
        interp.push(braceDepth);
        mode = "code";
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (mode === "regex") {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "[") regexClass = true;
      else if (ch === "]" && regexClass) regexClass = false;
      else if (ch === "/" && !regexClass) {
        i += 1;
        while (i < n && /[a-z]/i.test(content[i])) i += 1;
        mode = "code";
        lastChar = "/";
        lastWord = "";
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === "/" && content[i + 1] === "/") {
      if (opts && typeof opts.onComment === "function") opts.onComment(i);
      mode = "line";
      i += 2;
      continue;
    }
    if (ch === "/" && content[i + 1] === "*") {
      if (opts && typeof opts.onComment === "function") opts.onComment(i);
      mode = "block";
      blockDepth = 1;
      i += 2;
      continue;
    }
    if (ch === '"') {
      mode = "double";
      escaped = false;
      i += 1;
      continue;
    }
    if (ch === "'") {
      if (rust) {
        // Rust 没有单引号字符串：只跳过字符字面量（如 '{' / '\n' / '\u{7D}'），生命周期 'a / 'static 交给后续标识符扫描。
        i = rustCharLiteralEnd(content, i);
        lastChar = "'";
        lastWord = "";
        continue;
      }
      mode = "single";
      escaped = false;
      i += 1;
      continue;
    }
    if (!rust && ch === "`") {
      mode = "template";
      escaped = false;
      i += 1;
      continue;
    }
    if (!rust && ch === "/" && content[i - 1] !== "<" && regexAllowed()) {
      mode = "regex";
      regexClass = false;
      escaped = false;
      i += 1;
      continue;
    }
    if (rust && (ch === "r" || ch === "b" || ch === "c")) {
      const rawEnd = rustRawStringEnd(content, i);
      if (rawEnd >= 0) {
        lastChar = '"';
        lastWord = "";
        i = rawEnd;
        continue;
      }
    }
    if (ch === "}") {
      if (interp.length && interp[interp.length - 1] === braceDepth) {
        interp.pop();
        mode = "template";
        i += 1;
        continue;
      }
      braceDepth -= 1;
    } else if (ch === "{") {
      braceDepth += 1;
    }
    if (visit(i, ch) === false) return;
    if (!/\s/.test(ch)) {
      if (/[A-Za-z_$]/.test(ch)) {
        let j = i + 1;
        while (j < n && /[A-Za-z0-9_$]/.test(content[j])) j += 1;
        for (let k = i + 1; k < j; k += 1) if (visit(k, content[k]) === false) return;
        lastWord = content.slice(i, j);
        lastChar = content[j - 1];
        i = j;
        continue;
      }
      if (/[0-9]/.test(ch)) {
        let j = i + 1;
        while (j < n && /[A-Za-z0-9_.$]/.test(content[j])) j += 1;
        for (let k = i + 1; k < j; k += 1) if (visit(k, content[k]) === false) return;
        lastWord = "";
        lastChar = content[j - 1];
        i = j;
        continue;
      }
      lastChar = ch;
      lastWord = "";
    }
    i += 1;
  }
}

function unbalancedError(anchor, file) {
  return collabError("anchor.not_found", "could not find end of occupied span", {
    anchor,
    ...(file ? { file } : {}),
    reason: "unbalanced_braces",
  }, {
    retryable: true,
    nextActions: ["换一个在完整代码块内的锚点", "或改用更小的唯一锚点范围", "或显式传 end_anchor 指定单元结束行"],
  });
}

function lineIndexAt(starts, pos) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function lineEndAt(starts, lines, lineIndex) {
  if (lineIndex < 0) return 0;
  if (lineIndex >= lines.length) return starts.length ? starts[starts.length - 1] + lines[lines.length - 1].length : 0;
  return starts[lineIndex] + lines[lineIndex].length;
}

function indentWidth(text) {
  let w = 0;
  for (const ch of String(text || "")) {
    if (ch === " ") w += 1;
    else if (ch === "\t") w += 4;
    else break;
  }
  return w;
}

function codePartOfLine(line, rust = false) {
  const text = String(line == null ? "" : line);
  if (rust) {
    let cut = text.length;
    scanCode(text, () => {}, {
      rust: true,
      onComment: (pos) => {
        if (pos < cut) cut = pos;
      },
    });
    return text.slice(0, cut);
  }
  let q = null;
  let esc = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (q) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      q = ch;
      continue;
    }
    if (ch === "#" || (ch === "/" && text[i + 1] === "/")) return text.slice(0, i);
  }
  return text;
}

function bracketDelta(line, rust = false) {
  const text = String(line == null ? "" : line);
  if (rust) {
    let d = 0;
    scanCode(text, (i, ch) => {
      if (ch === "(" || ch === "[" || ch === "{") d += 1;
      else if (ch === ")" || ch === "]" || ch === "}") d -= 1;
    }, { rust: true });
    return d;
  }
  const code = codePartOfLine(text, false);
  let d = 0;
  let q = null;
  let esc = false;
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    if (q) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      q = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") d += 1;
    else if (ch === ")" || ch === "]" || ch === "}") d -= 1;
  }
  return d;
}

const NEXT_DECL_RE =
  /^\s*(?:(?:export|default|declare|abstract|async|public|private|protected|static|final|override|unsafe)\s+|pub(?:\([^)]*\))?\s+|extern(?:\s+"[^"]*")?\s+)*(?:function\b|class\b|interface\b|type\b|enum\b|const\b|let\b|var\b|import\b|namespace\b|module\b|mod\b|struct\b|impl\b|trait\b|fn\b|func\b|def\b|sub\b|proc\b|@interface\b|@implementation\b)/;

const CHAIN_KEYWORDS = new Set(["else", "catch", "finally"]);

/** 从 fromLine 起识别连续的装饰行（注释 / Rust 属性 / JS 装饰器 / 空行），锚点落在这些行上时
 * 不能被下一行的声明边界提前中止，而应继续扫描其后的声明/代码块。 */
function decorationLineFlags(lines, fromLine) {
  const flags = {};
  let attrSquare = 0;
  let inBlockComment = false;
  for (let i = fromLine; i < lines.length; i += 1) {
    const t = String(lines[i] == null ? "" : lines[i]).trim();
    if (inBlockComment) {
      flags[i] = true;
      if (t.includes("*/")) inBlockComment = false;
      continue;
    }
    if (attrSquare > 0) {
      flags[i] = true;
      attrSquare += (t.match(/\[/g) || []).length - (t.match(/\]/g) || []).length;
      if (attrSquare < 0) attrSquare = 0;
      continue;
    }
    if (!t) {
      flags[i] = true;
      continue;
    }
    if (t.startsWith("//")) {
      flags[i] = true;
      continue;
    }
    if (t.startsWith("/*")) {
      flags[i] = true;
      if (!t.includes("*/")) inBlockComment = true;
      continue;
    }
    if (t.startsWith("*") || t.startsWith("*/")) {
      flags[i] = true;
      continue;
    }
    if (/^#!?\s*\[/.test(t)) {
      flags[i] = true;
      const opens = (t.match(/\[/g) || []).length;
      const closes = (t.match(/\]/g) || []).length;
      if (opens > closes) attrSquare = opens - closes;
      continue;
    }
    if (/^@[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\b/.test(t)) {
      flags[i] = true;
      continue;
    }
    break;
  }
  return flags;
}

function lexBlockOrStatementEnd(content, anchor, idx, file) {
  const rust = isRustSource(file, content);
  const { lines, starts } = lineStartsOf(content);
  const anchorLine = lineIndexAt(starts, idx);
  const anchorIndent = indentWidth(lines[anchorLine] || "");
  const decor = decorationLineFlags(lines, anchorLine);
  const anchorDecor = Boolean(decor[anchorLine]);
  let firstCodeLine = anchorDecor ? -1 : anchorLine;
  let started = false;
  let depth = 0;
  let end;
  let paren = 0;
  let bracket = 0;
  let lastCodeLine = anchorLine;
  let sawCode = false;
  let semicolonEnd;
  let aborted = false;
  // 链式块：`} else {` / `} else if (...) {` / `} catch (e) {` / `} finally {` / do { } while (...);
  let chainState = ""; // "" | after_close | word | await_brace
  let chainKeyword = "";
  let chainWord = "";
  let closedLine = -1;
  let chainEndLine = -1;
  let isDoBlock = false;
  let wordAcc = "";
  let lastWordSeen = "";
  const finishChain = (lineNo) => {
    end = lineEndAt(starts, lines, lineNo);
    return false;
  };
  scanCode(
    content,
    (i, ch) => {
      if (i < idx || aborted) return;
      const ln = lineIndexAt(starts, i);
      const isWordCh = /[A-Za-z0-9_$]/.test(ch);
      if (started) {
        if (chainState === "after_close") {
          if (/\s/.test(ch)) return;
          if (isWordCh) {
            chainWord = ch;
            chainState = "word";
            return;
          }
          return finishChain(closedLine);
        }
        if (chainState === "word") {
          if (isWordCh) {
            chainWord += ch;
            return;
          }
          const k = chainWord;
          chainWord = "";
          if (CHAIN_KEYWORDS.has(k) || (k === "while" && isDoBlock)) {
            chainKeyword = k;
            chainState = "await_brace";
            chainEndLine = ln;
          } else {
            return finishChain(closedLine);
          }
        }
        if (chainState === "await_brace") {
          if (/\s/.test(ch)) return;
          if (chainKeyword === "while") {
            // do-while：等待结尾分号
            chainEndLine = ln;
            if (ch === ";") return finishChain(ln);
            return;
          }
          if (ch === "{") {
            chainState = "";
            chainKeyword = "";
            depth = 1;
            isDoBlock = false;
            return;
          }
          if (ch === ";") return finishChain(ln);
          return;
        }
        if (ch === "{") {
          if (depth === 0) isDoBlock = (wordAcc || lastWordSeen) === "do";
          depth += 1;
          wordAcc = "";
          lastWordSeen = "";
          return;
        }
        if (ch === "}") {
          if (wordAcc) {
            lastWordSeen = wordAcc;
            wordAcc = "";
          }
          depth -= 1;
          if (depth === 0) {
            closedLine = ln;
            chainState = "after_close";
            chainKeyword = "";
            chainWord = "";
          }
          return;
        }
        if (isWordCh) wordAcc += ch;
        else if (!/\s/.test(ch)) {
          if (wordAcc) {
            lastWordSeen = wordAcc;
            wordAcc = "";
          }
        }
        return;
      }
      if (decor[ln]) {
        wordAcc = "";
        lastWordSeen = "";
        return;
      }
      if (firstCodeLine < 0) firstCodeLine = ln;
      if (ch === "{") {
        started = true;
        depth = 1;
        lastCodeLine = ln;
        sawCode = true;
        isDoBlock = (wordAcc || lastWordSeen) === "do";
        wordAcc = "";
        lastWordSeen = "";
        return;
      }
      if (ln > anchorLine && ln > firstCodeLine && sawCode) {
        if (ln > lastCodeLine + 1) {
          aborted = true;
          return false;
        }
        const textLine = lines[ln] || "";
        if (indentWidth(textLine) <= anchorIndent && NEXT_DECL_RE.test(textLine)) {
          aborted = true;
          return false;
        }
      }
      if (ch === "(") paren += 1;
      else if (ch === ")") paren = Math.max(0, paren - 1);
      else if (ch === "[") bracket += 1;
      else if (ch === "]") bracket = Math.max(0, bracket - 1);
      else if (ch === ";" && paren <= 0 && bracket <= 0) {
        semicolonEnd = lineEndAt(starts, lines, ln);
        aborted = true;
        return false;
      }
      if (isWordCh) wordAcc += ch;
      else if (!/\s/.test(ch)) {
        if (wordAcc) {
          lastWordSeen = wordAcc;
          wordAcc = "";
        }
      }
      if (!/\s/.test(ch)) {
        sawCode = true;
        lastCodeLine = ln;
      }
    },
    { rust },
  );
  if (started) {
    if (end === undefined && closedLine >= 0) end = lineEndAt(starts, lines, closedLine);
    if (end === undefined && chainState === "await_brace" && chainEndLine >= 0) end = lineEndAt(starts, lines, chainEndLine);
    if (end === undefined) throw unbalancedError(anchor, file);
    return end;
  }
  if (semicolonEnd !== undefined) return semicolonEnd;
  return lineEndAt(starts, lines, Math.max(anchorLine, lastCodeLine));
}

/** Python / YAML 等缩进语言：按缩进块切范围；dict/括号字面量里的花括号不参与判界。 */
function indentBlockEnd(content, idx, { yaml = false } = {}) {
  const { lines, starts } = lineStartsOf(content);
  const startLine = lineIndexAt(starts, idx);
  const baseIndent = indentWidth(lines[startLine] || "");
  const firstCode = codePartOfLine(lines[startLine] || "");
  let depth = bracketDelta(lines[startLine] || "");
  const opensBlock = yaml || /:\s*$/.test(firstCode.trimEnd()) || depth > 0;
  let endLine = startLine;
  if (!opensBlock) return lineEndAt(starts, lines, startLine);
  for (let i = startLine + 1; i < lines.length; i += 1) {
    const raw = lines[i];
    const text = codePartOfLine(raw);
    if (!text.trim()) continue;
    const ind = indentWidth(raw);
    if (depth <= 0 && ind <= baseIndent) break;
    endLine = i;
    depth += bracketDelta(raw);
    if (depth < 0) depth = 0;
  }
  return lineEndAt(starts, lines, endLine);
}

/** 非 C 系/未知格式通用兜底：按空行、下一顶层声明与括号续行切范围，绝不做朴素花括号计数。 */
function boundedStatementEnd(content, idx) {
  const { lines, starts } = lineStartsOf(content);
  const rust = isRustSource("", content);
  const startLine = lineIndexAt(starts, idx);
  const baseIndent = indentWidth(lines[startLine] || "");
  let depth = 0;
  let endLine = startLine;
  for (let i = startLine; i < lines.length; i += 1) {
    const raw = lines[i];
    const text = codePartOfLine(raw, rust);
    if (i > startLine) {
      if (!text.trim()) break;
      const ind = indentWidth(raw);
      if (depth <= 0 && ind <= baseIndent && NEXT_DECL_RE.test(raw)) break;
      if (depth <= 0 && ind <= baseIndent && /^\s*(?:create|select|insert|update|delete|drop|alter)\b/i.test(raw)) break;
    }
    endLine = i;
    depth += bracketDelta(raw, rust);
    if (depth < 0) depth = 0;
    if (depth === 0 && /;\s*$/.test(text)) break;
    if (i === startLine && depth === 0 && !/[,\\([{]\s*$/.test(text.trimEnd())) {
      // 单行语句：不向后吞并
      break;
    }
  }
  return lineEndAt(starts, lines, endLine);
}

const PYTHON_FILE = /\.(py|pyw|pyi)$/i;
const YAML_FILE = /\.(ya?ml)$/i;
const VUE_SVELTE_FILE = /\.(vue|svelte)$/i;
const EXTRA_BRACE_FILE = /\.(proto|hcl|tf|php|m)$/i;

function isObjCSource(content, anchor) {
  if (/(?:^|\n)\s*(?:[-+]\s*\(|@interface\b|@implementation\b|@end\b|#import\b|#include\b)/.test(content)) return true;
  if (typeof anchor === "string" && /^\s*[-+]\s*\(/.test(anchor)) return true;
  if (/@interface|@implementation/.test(content)) return true;
  return false;
}

function markdownHeadings(lines) {
  const out = [];
  let fence = null;
  for (let i = 0; i < lines.length; i += 1) {
    const text = lines[i];
    const f = /^\s*(`{3,}|~{3,})/.exec(text);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
      continue;
    }
    if (f) {
      fence = f[1];
      continue;
    }
    const h = /^(#{1,6})\s+/.exec(text);
    if (h) out.push({ line: i, level: h[1].length });
  }
  return out;
}

function resolveEndMode(opts, file) {
  const o = opts && typeof opts === "object" ? opts : {};
  const where = file ? { file } : {};
  const hasInc = o.endInclusive !== undefined && o.endInclusive !== null;
  const hasExc = o.endExclusive !== undefined && o.endExclusive !== null;
  if (hasInc && typeof o.endInclusive !== "boolean") {
    const err = collabError("invalid_param", "end_inclusive must be a boolean", { param: "end_inclusive", got: typeof o.endInclusive, ...where }, {
      retryable: false,
      nextActions: ["end_inclusive 传 true（包含 end_anchor 整行，默认）或 false（不包含 end_anchor 所在行）"],
    });
    err.status = 400;
    throw err;
  }
  if (hasExc && typeof o.endExclusive !== "boolean") {
    const err = collabError("invalid_param", "end_exclusive must be a boolean", { param: "end_exclusive", got: typeof o.endExclusive, ...where }, {
      retryable: false,
      nextActions: ["end_exclusive 传 true（不包含 end_anchor 所在行）或 false（包含整行，默认）"],
    });
    err.status = 400;
    throw err;
  }
  if (hasInc && hasExc && o.endInclusive === o.endExclusive) {
    const err = collabError(
      "invalid_param",
      "end_inclusive 与 end_exclusive 冲突：两者语义相反（end_inclusive:true 等价于 end_exclusive:false）",
      { param: "end_inclusive/end_exclusive", end_inclusive: o.endInclusive, end_exclusive: o.endExclusive, ...where },
      { retryable: false, nextActions: ["只传一个：end_inclusive:false 或 end_exclusive:true 表示不包含 end_anchor 所在行", "或把两者改成一致语义：end_inclusive:true + end_exclusive:false"] },
    );
    err.status = 400;
    throw err;
  }
  const exclusive = hasExc ? o.endExclusive === true : hasInc ? o.endInclusive === false : false;
  return { exclusive, inclusive: !exclusive };
}

function emptyRangeError(file, anchor, endAnchor, startLine, endLine) {
  const err = collabError(
    "anchor.empty_range",
    "end_anchor 与 start_anchor 位于同一行（或 end_anchor 行内没有可包含的前置内容），exclusive 范围为空",
    {
      anchor,
      end_anchor: endAnchor,
      which: "end_anchor",
      ...(file ? { file } : {}),
      start_line: startLine,
      end_line: endLine,
      end_exclusive: true,
      reason: "empty_range",
    },
    {
      retryable: true,
      nextActions: [
        "换一个位于 start_anchor 之后（下一行或更后）的 end_anchor",
        "或去掉 end_inclusive:false / end_exclusive:true，改用默认包含结束行的语义",
        "或把 start_anchor 换到更早的行首",
      ],
    },
  );
  err.status = 400;
  return err;
}

/** 返回 end_anchor 命中行在 exclusive 模式下的结束偏移（去掉 end_anchor 行及上一行行尾换行）。 */
function endAnchorEnd(content, startIdx, endAnchor, file, endExclusive = false) {
  const label = "end_anchor";
  if (!endAnchor || !String(endAnchor).trim()) {
    throw collabError("anchor.not_found", "end_anchor is empty", { anchor: endAnchor ?? null, which: label, ...(file ? { file } : {}) }, {
      retryable: true,
      nextActions: ["去掉 end_anchor 或传一个非空唯一子串"],
    });
  }
  const first = content.indexOf(endAnchor);
  if (first < 0) {
    throw collabError("anchor.not_found", `end_anchor not found: ${JSON.stringify(endAnchor)}`, { anchor: endAnchor, which: label, ...(file ? { file } : {}) }, {
      retryable: true,
      nextActions: ["检查 end_anchor 是否与文件内容完全一致（含缩进与空格）", "或去掉 end_anchor 让范围按代码结构自动判定"],
    });
  }
  const { lines, candidates } = anchorCandidateLines(content, endAnchor);
  if (candidates.length > 1) throw ambiguousAnchorError(endAnchor, file, candidates, lines, label);
  if (first < startIdx) {
    throw collabError("anchor.not_found", "end_anchor appears before start_anchor", {
      anchor: endAnchor,
      which: label,
      ...(file ? { file } : {}),
      start_line: lineOfIndex(content, startIdx),
      end_line: lineOfIndex(content, first),
    }, {
      retryable: true,
      nextActions: ["换一个位于 start_anchor 之后的 end_anchor", "或去掉 end_anchor"],
    });
  }
  if (endExclusive) {
    const endLineStart = content.lastIndexOf("\n", first - 1) + 1;
    return endLineStart > 0 ? endLineStart - 1 : 0;
  }
  const nl = content.indexOf("\n", first);
  return nl < 0 ? content.length : nl;
}

function markdownEnd(content, lineStart) {
  const lines = content.split("\n");
  const starts = [];
  let at = 0;
  for (const line of lines) {
    starts.push(at);
    at += line.length + 1;
  }
  const startLine = lineOfIndex(content, lineStart) - 1;
  const headings = markdownHeadings(lines);
  const own = headings.find((h) => h.line === startLine);
  const level = own ? own.level : 7;
  const next = headings.find((h) => h.line > startLine && h.level <= level);
  if (!next) return content.length;
  let end = starts[next.line];
  while (end > lineStart && content[end - 1] === "\n") end -= 1;
  return end;
}

export function findSpan(content, anchor, file, endAnchor = null, opts = {}) {
  if (anchor !== undefined && anchor !== null && typeof anchor !== "string") {
    throw collabError("invalid_param", "start_anchor must be a string", { param: "start_anchor", got: Array.isArray(anchor) ? "array" : typeof anchor, ...(file ? { file } : {}) }, {
      retryable: false,
      nextActions: ["把 start_anchor 作为单个字符串传入（不要传数组或对象）"],
    });
  }
  if (endAnchor !== undefined && endAnchor !== null && typeof endAnchor !== "string") {
    throw collabError("invalid_param", "end_anchor must be a string", { param: "end_anchor", got: Array.isArray(endAnchor) ? "array" : typeof endAnchor, ...(file ? { file } : {}) }, {
      retryable: false,
      nextActions: ["把 end_anchor 作为单个字符串传入，或去掉 end_anchor"],
    });
  }
  const mode = resolveEndMode(opts, file);
  const where = file ? { file } : {};
  if (!anchor || !anchor.trim()) {
    throw collabError("anchor.not_found", "start_anchor is required", { anchor: anchor ?? null, ...where }, {
      retryable: true,
      nextActions: ["传一个文件里唯一的 start_anchor（如函数首行）", "先 read_for_agent 查看文件内容"],
    });
  }
  if (mode.exclusive && !endAnchor) {
    const err = collabError(
      "invalid_param",
      "exclusive 结束位置需要同时提供 end_anchor（end_inclusive:false / end_exclusive:true 只对 end_anchor 生效）",
      { param: "end_exclusive", reason: "end_anchor_required", ...where },
      { retryable: false, nextActions: ["同时传 end_anchor", "或去掉 end_inclusive:false / end_exclusive:true，按默认范围规则结束"] },
    );
    err.status = 400;
    throw err;
  }
  const idx = content.indexOf(anchor);
  if (idx < 0) {
    throw collabError("anchor.not_found", `anchor not found: ${JSON.stringify(anchor)}`, { anchor, ...where }, {
      retryable: true,
      nextActions: ["检查 start_anchor 是否与文件内容完全一致（含缩进与空格）", "先 read_for_agent 查看文件，再换一个锚点"],
    });
  }
  if (content.indexOf(anchor, idx + 1) >= 0) {
    const { lines, candidates } = anchorCandidateLines(content, anchor);
    throw ambiguousAnchorError(anchor, file, candidates, lines);
  }
  const lineStart = content.lastIndexOf("\n", idx - 1) + 1;
  const fileStr = String(file || "");
  let end;
  if (endAnchor) {
    end = endAnchorEnd(content, idx, endAnchor, file, mode.exclusive);
  } else if (MARKDOWN_FILE.test(fileStr)) {
    end = markdownEnd(content, lineStart);
  } else if (PYTHON_FILE.test(fileStr)) {
    end = indentBlockEnd(content, idx);
  } else if (YAML_FILE.test(fileStr)) {
    end = indentBlockEnd(content, idx, { yaml: true });
  } else if (/\.m$/i.test(fileStr)) {
    end = isObjCSource(content, anchor)
      ? lexBlockOrStatementEnd(content, anchor, idx, file)
      : boundedStatementEnd(content, idx);
  } else if (C_LIKE_FILE.test(fileStr) || VUE_SVELTE_FILE.test(fileStr) || /\.(proto|hcl|tf|php)$/i.test(fileStr)) {
    end = lexBlockOrStatementEnd(content, anchor, idx, file);
  } else {
    end = boundedStatementEnd(content, idx);
  }
  if (end <= lineStart) {
    const startLine = lineOfIndex(content, lineStart);
    const endLine = endAnchor ? lineOfIndex(content, Math.max(0, content.indexOf(endAnchor))) : startLine;
    throw emptyRangeError(file, anchor, endAnchor, startLine, endLine);
  }
  const span = content.slice(lineStart, end);
  if (!span) {
    const startLine = lineOfIndex(content, lineStart);
    const endLine = endAnchor ? lineOfIndex(content, Math.max(0, content.indexOf(endAnchor))) : startLine;
    throw emptyRangeError(file, anchor, endAnchor, startLine, endLine);
  }
  const unitLines = span.split("\n");
  const globalStartLine = lineOfIndex(content, lineStart);
  const unitLineCount = unitLines.length;
  return {
    start: lineStart,
    end,
    globalStartLine,
    globalEndLine: globalStartLine + unitLineCount - 1,
    span,
    unitLineCount,
    endInclusive: !mode.exclusive,
    endExclusive: mode.exclusive,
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
    const key = `${fileKey(unit.file)}::${unit.anchor}`;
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

// ---- 系统补行回收（gc_pads / cleanup_pads）与埋点 ----

function telemetryDir() {
  if (process.env.SANSAN_TELEMETRY_DIR) return path.resolve(process.env.SANSAN_TELEMETRY_DIR);
  const appData = process.env.APPDATA || path.join(process.env.USERPROFILE || "", "AppData", "Roaming");
  return path.join(appData, "Sansan", "logs");
}

function appendTelemetry(record) {
  try {
    const dir = telemetryDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, "usage-telemetry.jsonl"), JSON.stringify({ ts: new Date().toISOString(), ...record }) + "\n", "utf8");
  } catch {
    /* 埋点失败不影响主流程 */
  }
}

function lineStartsOf(text) {
  const lines = String(text).split("\n");
  const starts = [];
  let at = 0;
  for (const line of lines) {
    starts.push(at);
    at += line.length + 1;
  }
  return { lines, starts };
}

function systemPadIndices(lines, file) {
  const out = [];
  for (let i = 0; i < lines.length; i += 1) if (isSystemPadLine(lines[i], file)) out.push(i);
  return out;
}



function removePadLines(map, file, indices, trigger) {
  const disk = readFileStrict(file);
  const { lines, starts } = lineStartsOf(disk);
  const sorted = [...new Set(indices)].filter((i) => Number.isInteger(i) && i >= 0 && i < lines.length).sort((a, b) => a - b);
  if (!sorted.length) return { cleaned: 0, text: disk };
  const chunkLen = (i) => lines[i].length + (i < lines.length - 1 ? 1 : 0);
  const padSet = new Set(sorted);
  const text = lines.filter((_, i) => !padSet.has(i)).join("\n");
  const removedBefore = (pos) => {
    let n = 0;
    for (const i of sorted) {
      const s = starts[i];
      const e = s + chunkLen(i);
      if (e <= pos) n += chunkLen(i);
      else if (s < pos) n += pos - s;
      else break;
    }
    return n;
  };
  for (const unit of Object.values(map.units || {})) {
    if (!unit || !sameFile(unit.file, file)) continue;
    let uspan = null;
    try {
      if (typeof unit.committed_span === "string" && Number.isInteger(unit.span_start) && disk.slice(unit.span_start, unit.span_start + unit.committed_span.length) === unit.committed_span) {
        uspan = { start: unit.span_start, end: unit.span_start + unit.committed_span.length };
      } else {
        const s = spanOnDisk(unit, disk);
        uspan = { start: s.start, end: s.end };
      }
    } catch {
      uspan = null;
    }
    if (!uspan) continue;
    const inside = sorted.filter((i) => starts[i] >= uspan.start && starts[i] < uspan.end);
    const shift = removedBefore(uspan.start);
    if (typeof unit.committed_span === "string") {
      const oldSpanLines = unit.committed_span.split("\n");
      const nextSpan = inside.length
        ? oldSpanLines.filter((line) => !isSystemPadLine(line, file)).join("\n")
        : unit.committed_span;
      const baseLine = lineIndexAt(starts, uspan.start);
      const removedRel = new Set(inside.map((i) => i - baseLine));
      if (Array.isArray(unit.system_pad_lines)) {
        const nextRel = [];
        for (const rel of unit.system_pad_lines) {
          if (!Number.isInteger(rel) || removedRel.has(rel)) continue;
          let dec = 0;
          for (const r of removedRel) if (r < rel) dec += 1;
          nextRel.push(rel - dec);
        }
        unit.system_pad_lines = nextRel;
      }
      unit.span_start = uspan.start - shift;
      unit.committed_span = nextSpan;
      unit.span_end = unit.span_start + nextSpan.length;
      unit.line_count = countLines(nextSpan);
      if (unit.line_budget != null && inside.length) unit.line_budget = Math.max(0, unit.line_budget - inside.length);
    }
    if (inside.length) {
      if (typeof unit.original_span === "string") unit.original_span = unit.original_span.split("\n").filter((line) => !isSystemPadLine(line, file)).join("\n");
      if (typeof unit.draft === "string") unit.draft = unit.draft.split("\n").filter((line) => !isSystemPadLine(line, file)).join("\n");
    }
  }
  if (Array.isArray(map.known_pads)) {
    const next = [];
    for (const rec of map.known_pads) {
      if (!rec || !sameFile(rec.file, file)) {
        next.push(rec);
        continue;
      }
      const insideCount = sorted.filter((i) => starts[i] >= rec.start && starts[i] < rec.end).length;
      if (insideCount >= rec.count) continue;
      rec.start -= removedBefore(rec.start);
      rec.end -= removedBefore(rec.end);
      rec.count -= insideCount;
      if (rec.end > rec.start) next.push(rec);
    }
    map.known_pads = next;
  }
  writeDiskText(file, text, ".pads.tmp");
  pushEvent(map, { kind: "gc_pads", file, removed: sorted.length, trigger });
  appendTelemetry({ source: "occupancy", kind: "gc_pads", action: "gc_pads", file, cleaned: sorted.length, trigger });
  return { cleaned: sorted.length, text };
}

/** 只找出「本系统记录的」补行：位于已提交/封板单元的 committed_span 且记录在 system_pad_lines，或 known_pads 范围内。 */
function recordedPadIndices(map, file, disk) {
  const { lines, starts } = lineStartsOf(disk);
  const out = new Set();
  for (const unit of Object.values(map.units || {})) {
    if (!unit || !sameFile(unit.file, file)) continue;
    if (typeof unit.committed_span !== "string") continue;
    let start = Number.isInteger(unit.span_start) ? unit.span_start : null;
    if (start == null || disk.slice(start, start + unit.committed_span.length) !== unit.committed_span) {
      const at = nearestOccurrence(disk, unit.committed_span, start == null ? 0 : start);
      if (at < 0) continue;
      start = at;
    }
    const spanLines = unit.committed_span.split("\n");
    const baseLine = lineIndexAt(starts, start);
    if (Array.isArray(unit.system_pad_lines)) {
      for (const rel of unit.system_pad_lines) {
        if (!Number.isInteger(rel) || rel < 0 || rel >= spanLines.length) continue;
        const idx = baseLine + rel;
        if (idx < 0 || idx >= lines.length) continue;
        if (lines[idx] === spanLines[rel] && isSystemPadLine(lines[idx], file)) out.add(idx);
      }
    }
  }
  if (Array.isArray(map.known_pads)) {
    for (const rec of map.known_pads) {
      if (!rec || !sameFile(rec.file, file)) continue;
      for (let i = 0; i < lines.length; i += 1) {
        const s = starts[i];
        const e = s + lines[i].length;
        if (s >= rec.start && e <= rec.end && isSystemPadLine(lines[i], file)) out.add(i);
      }
    }
  }
  return [...out].sort((a, b) => a - b);
}

function gcPads(map, file, trigger) {
  if (!file || !fs.existsSync(file)) return 0;
  const disk = readFileStrict(file);
  const indices = recordedPadIndices(map, file, disk);
  if (!indices.length) return 0;
  return removePadLines(map, file, indices, trigger).cleaned;
}

/** 文件活跃单元归零时回收本系统记录的系统补行（不碰文件里本来就有的字面量 pad 行）。 */
function maybeGcFile(map, file, trigger) {
  if (!file) return 0;
  if (liveUnits(map).some((u) => sameFile(u.file, file))) return 0;
  return gcPads(map, file, trigger);
}

/** 只回收指定根目录下的文件，避免读视图顺带改动无关工程。 */
function gcFilesUnder(map, root, trigger) {
  const resolved = path.resolve(String(root));
  const files = new Set(Object.values(map.units || {}).filter((u) => u.file && insideRoot(u.file, resolved)).map((u) => u.file));
  let cleaned = 0;
  for (const file of files) cleaned += maybeGcFile(map, file, trigger);
  return cleaned;
}

export function snapshot(options = {}) {
  return withLock(() => {
    const map = readMapUnlocked();
    expireUnits(map);
    if (options && options.gcRoot) gcFilesUnder(map, options.gcRoot, "snapshot");
    writeMapUnlocked(map);
    return { ...map, index: occupancyIndex(map) };
  });
}

export function releaseUnit({ agent, unitId }) {
  return withLock(() => {
    const map = readMapUnlocked();
    expireUnits(map);
    const unit = map.units?.[unitId];
    if (!unit) {
      writeMapUnlocked(map);
      throw unknownUnitError(unitId);
    }
    if (unit.agent !== agent) {
      writeMapUnlocked(map);
      throw notOwnerError(unit, agent, "only the holder can release this unit");
    }
    if (unit.status === "sealed") {
      writeMapUnlocked(map);
      throw unitStateError(unit, agent, "sealed unit cannot be released; use takeover or keep it sealed");
    }
    if (unit.status === "committed") {
      writeMapUnlocked(map);
      throw unitStateError(unit, agent, `unit ${unitId} is committed and cannot be released`);
    }
    if (unit.status !== "occupied" && unit.status !== "expired") {
      writeMapUnlocked(map);
      throw unitStateError(unit, agent, `unit ${unitId} is ${unit.status} and cannot be released`);
    }
    const prev = unit.status;
    unit.status = "released";
    unit.released_at = now();
    if (unit.lease) unit.lease.expires_at = now();
    pushEvent(map, { kind: "release", unit_id: unitId, agent, previous_status: prev });
    const cleaned = maybeGcFile(map, unit.file, "release");
    writeMapUnlocked(map);
    return { unit_id: unitId, agent, file: unit.file, anchor: unit.anchor, previous_status: prev, status: "released", cleaned };
  });
}

export function occupy({ agent, file, startAnchor, endAnchor, endInclusive, endExclusive, leaseMs, workspaceDir, explicitRoot }) {
  if (!agent) throw new Error("agent is required");
  const abs = resolveFile(file, workspaceDir, { explicitRoot: Boolean(explicitRoot) });
  const meta = rootMeta(workspaceDir, explicitRoot);
  const content = readFileStrict(abs, meta);
  const span = findSpan(content, startAnchor, abs, endAnchor || null, { endInclusive, endExclusive });
  const ttl = leaseMs || DEFAULT_LEASE_MS;
  return withLock(() => {
    const map = readMapUnlocked();
    expireUnits(map);
    for (const other of liveUnits(map)) {
      if (!sameFile(other.file, abs)) continue;
      const otherContent = readFileStrict(abs, meta);
      let otherSpan;
      try {
        otherSpan = spanOnDisk(other, otherContent);
      } catch {
        continue;
      }
      if (rangesOverlap(span, otherSpan)) {
        throw collabError(
          "occupancy.conflict",
          `occupancy conflict: ${other.agent} holds ${other.unit_id} on ${path.basename(abs)} ` +
            `anchor ${JSON.stringify(other.anchor)} (unit-local line 1)`,
          {
            unit_id: other.unit_id,
            agent: other.agent,
            file: abs,
            anchor: other.anchor,
            holder: {
              id: String(other.agent || "").replace(/^ext:/, ""),
              raw: other.agent,
              unit_id: other.unit_id,
              start_anchor: other.anchor,
              anchor: other.anchor,
            },
            blocking: [other.unit_id],
            blocking_units: [{ unit_id: other.unit_id, agent: other.agent, anchor: other.anchor, lease_expires_at: other.lease?.expires_at ?? null }],
          },
          {
            retryable: true,
            nextActions: [
              "换一个未占用的锚点",
              `等 ${other.unit_id} 提交或租约到期`,
              "先 snapshot 查看占位图",
            ],
          },
        );
      }
    }
    for (const sealed of Object.values(map.units)) {
      if (sealed.status !== "sealed" || !sameFile(sealed.file, abs)) continue;
      let ss;
      try {
        ss = spanOnDisk(sealed, content);
      } catch {
        continue;
      }
      if (rangesOverlap(span, ss)) {
        throw collabError(
          "unit.sealed",
          "occupancy sealed: " + sealed.unit_id + "（" + sealed.sealed_by + " 已确定封板）覆盖该段——用 takeover_unit 接手（行预算 " + sealed.line_count + " 行）",
          {
            unit_id: sealed.unit_id,
            agent: sealed.sealed_by,
            sealed_by: sealed.sealed_by,
            file: abs,
            anchor: sealed.anchor,
            line_budget: sealed.line_count ?? null,
            blocking: [sealed.unit_id],
          },
          {
            retryable: true,
            nextActions: [`用 takeover 接手 ${sealed.unit_id}`, "换一个未占用的锚点"],
          },
        );
      }
    }
    const unit_id = `unit-${crypto.randomBytes(4).toString("hex")}`;
    const unit = {
      unit_id,
      agent,
      file: abs,
      file_key: fileKey(abs),
      anchor: startAnchor,
      end_anchor: endAnchor || null,
      end_inclusive: span.endInclusive,
      end_exclusive: span.endExclusive,
      status: "occupied",
      lease: { holder: agent, granted_at: now(), expires_at: now() + ttl, ttl_ms: ttl },
      original_span: span.span,
      draft: span.span,
      draft_origins: span.span.split("\n").map(() => true),
      span_start: span.start,
      span_end: span.end,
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
    const record = loadRecord(abs);
    const allComments = listComments(content, record, path.basename(abs));
    const unitStartLine = span.globalStartLine;
    const unitEndLine = span.globalEndLine;
    const unitComments = allComments
      .filter((c) => c.endLine >= unitStartLine - 1 && c.startLine <= unitEndLine + 1)
      .map((c) => ({ id: c.id, startLine: c.startLine, endLine: c.endLine, kind: c.kind, kinds: c.kinds, text: c.text }));
    const commentFile = ledgerPath(abs);
    return {
      unit_id,
      agent,
      file: abs,
      anchor: startAnchor,
      end_anchor: unit.end_anchor,
      end_inclusive: span.endInclusive,
      end_exclusive: span.endExclusive,
      lease: unit.lease,
      unit_line_1: span.span.split("\n")[0],
      unit_line_count: span.unitLineCount,
      global_start_line: span.globalStartLine,
      global_end_line: span.globalEndLine,
      note: "This span is unit-local line 1 until commit. Global line numbers are not identity.",
      comments: unitComments,
      file_comments_count: allComments.length,
      comment_file: commentFile,
      comment_file_exists: fs.existsSync(commentFile),
      comment_access: {
        read: 'POST /other-ai/collab/read_comments {file, root, mode:"full"}',
        direct_file: commentFile,
        drop: "POST /other-ai/collab/drop_comments",
      },
    };
  });
}

function unitRangeFields(unit) {
  const endExclusive = unit.end_exclusive === true || unit.end_inclusive === false;
  const start = Number.isInteger(unit.global_start_line_at_occupy) ? unit.global_start_line_at_occupy : null;
  const spanText = typeof unit.committed_span === "string"
    ? unit.committed_span
    : typeof unit.original_span === "string"
      ? unit.original_span
      : typeof unit.draft === "string"
        ? unit.draft
        : "";
  const lines = spanText.length > 0 ? countLines(spanText) : unit.line_count != null ? Number(unit.line_count) : null;
  return {
    global_start_line: start,
    global_end_line: start != null && lines != null && Number.isFinite(lines) ? start + Math.max(1, lines) - 1 : null,
    end_inclusive: !endExclusive,
    end_exclusive: endExclusive,
  };
}

function unitStateError(unit, agent, message) {
  const base = { unit_id: unit.unit_id, agent, holder: unit.agent, file: unit.file, anchor: unit.anchor, ...unitRangeFields(unit) };
  if (unit.status === "expired") {
    return collabError("unit.lease_expired", message, { ...base, lease_expires_at: unit.lease?.expires_at ?? null }, {
      retryable: true,
      nextActions: ["重新 occupy 该锚点", "或让原持有者续租后重试"],
    });
  }
  if (unit.status === "sealed") {
    return collabError("unit.sealed", message, { ...base, sealed_by: unit.sealed_by || unit.agent, line_budget: unit.line_count ?? null }, {
      retryable: true,
      nextActions: [`用 takeover 接手 ${unit.unit_id}`, "换一个未占用的锚点"],
    });
  }
  if (unit.status === "committed") {
    const err = collabError(
      "unit.committed",
      message,
      { ...base, status: "committed", committed_at: unit.committed_at ?? null, content_rev: unit.content_rev ?? null },
      {
        retryable: false,
        nextActions: [
          "该单元已 commit 落盘，不能重复提交/写入/释放",
          "继续修改请重新 occupy 该锚点；已封板模块用 takeover 接手",
          "用 context 或 snapshot 查看占位图",
        ],
      },
    );
    err.status = 409;
    return err;
  }
  const err = collabError(
    "unit.not_occupied",
    message,
    { ...base, status: unit.status, released_at: unit.released_at ?? null, handed_to: unit.handed_to ?? null },
    {
      retryable: false,
      nextActions: [
        "该单元已不在活跃状态：用 context 或 snapshot 查看占位图",
        "继续修改请重新 occupy 该锚点；已封板模块用 takeover 接手",
      ],
    },
  );
  err.status = 409;
  return err;
}

function unknownUnitError(unitId) {
  const err = collabError(
    "unit.not_found",
    `unknown unit_id: ${unitId}`,
    { unit_id: unitId },
    {
      retryable: false,
      nextActions: ["先用 context 或 snapshot 查看当前单元列表", "检查 unit_id 是否抄错或已被接手"],
    },
  );
  err.status = 404;
  return err;
}

function notOwnerError(unit, agent, message) {
  return collabError("unit.not_owner", message, {
    unit_id: unit.unit_id,
    agent,
    holder: unit.agent,
    file: unit.file,
    anchor: unit.anchor,
    status: unit.status,
    ...unitRangeFields(unit),
  }, {
    retryable: false,
    nextActions: [`用 ${unit.agent} 的身份重试`, `或让 ${unit.agent} 封板后用 takeover 接手`, `若令牌已丢失：用 replace:true 重新 join 原席位（${unit.agent}）后重试`],
  });
}

function normalizeUnitContent(content) {
  let text = normalizeNewlines(content);
  if (text.endsWith("\n")) text = text.slice(0, -1);
  return text;
}

export function writeUnit({ agent, unitId, content }) {
  if (!agent) throw new Error("agent is required");
  if (typeof content !== "string") {
    const err = collabError(
      "invalid_param",
      "content must be a string",
      { param: "content", got: Array.isArray(content) ? "array" : content == null ? String(content) : typeof content, unit_id: unitId ?? null },
      { retryable: false, nextActions: ["传 content 作为完整单元文本字符串", "大单元改动优先用 write_patch 只发改动 hunk"] },
    );
    err.status = 400;
    throw err;
  }
  return withLock(() => {
    const map = readMapUnlocked();
    expireUnits(map);
    const unit = map.units[unitId];
    if (!unit) throw unknownUnitError(unitId);
    if (unit.status !== "occupied") throw unitStateError(unit, agent, `unit ${unitId} is ${unit.status}`);
    if (unit.agent !== agent) {
      throw notOwnerError(unit, agent, `unit ${unitId} is held by ${unit.agent}, not ${agent}`);
    }
    const textContent = normalizeUnitContent(content);
    if (!textContent.trim()) {
      const err = collabError(
        "invalid_param",
        "content must not be empty",
        { param: "content", reason: "empty_content", unit_id: unitId, normalized_length: textContent.length, file: unit.file, ...unitRangeFields(unit) },
        {
          retryable: false,
          nextActions: [
            "传完整的非空单元内容（至少保留一行有效文本）",
            "只想删除单元时请写入要保留的最小内容，或 release 当前单元后由协议重新 occupy",
          ],
        },
      );
      err.status = 400;
      throw err;
    }
    unit.draft = textContent;
    unit.draft_origins = textContent.split("\n").map(() => false);
    unit.lease.expires_at = now() + (unit.lease.ttl_ms || DEFAULT_LEASE_MS);
    unit.updated_at = now();
    const lines = textContent.split("\n");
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
      ...unitRangeFields(unit),
      comment_file: ledgerPath(unit.file),
      comment_file_exists: fs.existsSync(ledgerPath(unit.file)),
    };
  });
}

function patchInvalid(message, details) {
  return collabError("patch.invalid", message, details, {
    retryable: true,
    nextActions: [
      "传 unified diff 字符串（含 @@ -a,b +c,d @@ hunk）",
      "或传 [{start, lines:[...]}, ...]（start 为单元内 1 基行号）",
    ],
  });
}

function parseUnifiedPatch(text) {
  const raw = String(text).replace(/\r\n?/g, "\n").split("\n");
  const hunks = [];
  let cur = null;
  for (let i = 0; i < raw.length; i += 1) {
    const line = raw[i];
    const head = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(line);
    if (head) {
      cur = {
        start: Number(head[1]),
        oldCount: head[2] === undefined ? 1 : Number(head[2]),
        newCount: head[4] === undefined ? 1 : Number(head[4]),
        lines: [],
        unified: true,
      };
      hunks.push(cur);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("\\")) continue;
    if (line === "") {
      if (i === raw.length - 1) continue;
      cur.lines.push(" ");
      continue;
    }
    const prefix = line[0];
    if (prefix === " " || prefix === "+" || prefix === "-") {
      cur.lines.push(line);
      continue;
    }
    cur = null;
  }
  return hunks;
}

function normalizeExpectLines(value) {
  if (value == null) return null;
  if (Array.isArray(value)) return value.map((line) => String(line).replace(/\r$/, ""));
  if (typeof value === "string") return value.replace(/\r\n?/g, "\n").split("\n");
  throw patchInvalid("hunk 的 expect/old 必须是字符串或字符串数组", { expect: value });
}

function normalizeHunk(hunk, index) {
  if (!hunk || typeof hunk !== "object" || Array.isArray(hunk)) {
    throw patchInvalid(`hunk ${index + 1} 必须是对象`, { hunk: index, value: hunk ?? null });
  }
  const start = Number(hunk.start);
  if (!Number.isInteger(start) || start < 0) {
    throw patchInvalid(`hunk ${index + 1} 的 start 必须是 >= 0 的整数`, { hunk: index, start: hunk.start ?? null });
  }
  if (!Array.isArray(hunk.lines)) {
    throw patchInvalid(`hunk ${index + 1} 的 lines 必须是字符串数组`, { hunk: index });
  }
  const del = hunk.delete == null ? null : Number(hunk.delete);
  if (del != null && (!Number.isInteger(del) || del < 0)) {
    throw patchInvalid(`hunk ${index + 1} 的 delete 必须是 >= 0 的整数`, { hunk: index, delete: hunk.delete });
  }
  const expectLines = normalizeExpectLines(hunk.expect != null ? hunk.expect : hunk.old);
  return {
    start,
    lines: hunk.lines.map((line) => String(line).replace(/\r$/, "")),
    deleteCount: del,
    expectLines,
    confirmReplace: hunk.confirm_replace === true || hunk.confirmReplace === true || hunk.confirm === true,
    oldCount: null,
    newCount: null,
    unified: false,
  };
}

function parsePatchInput(patch) {
  if (typeof patch === "string") {
    const hunks = parseUnifiedPatch(patch);
    if (!hunks.length) throw patchInvalid("patch 字符串里没有 @@ hunk", { format: "unified" });
    return { format: "unified", hunks };
  }
  if (Array.isArray(patch)) {
    if (!patch.length) throw patchInvalid("patch 数组为空", { format: "hunks" });
    return { format: "hunks", hunks: patch.map(normalizeHunk) };
  }
  throw patchInvalid("patch 必须是 unified diff 字符串或 hunk 数组", { patch_type: typeof patch });
}

function applyOneHunk(lines, origins, hunk, offset) {
  const unified = hunk.unified || hunk.lines.some((line) => line.startsWith("+") || line.startsWith("-"));
  let oldLines = null;
  let newLines;
  if (unified) {
    for (const line of hunk.lines) {
      if (!/^[ +\-]/.test(line)) return { ok: false, reason: "bad_prefix", line };
    }
    oldLines = hunk.lines.filter((line) => line.startsWith(" ") || line.startsWith("-")).map((line) => line.slice(1));
    newLines = hunk.lines.filter((line) => line.startsWith(" ") || line.startsWith("+")).map((line) => line.slice(1));
    if (hunk.oldCount != null && hunk.oldCount !== oldLines.length) {
      return { ok: false, reason: "count_mismatch", side: "old", declared: hunk.oldCount, actual: oldLines.length };
    }
    if (hunk.newCount != null && hunk.newCount !== newLines.length) {
      return { ok: false, reason: "count_mismatch", side: "new", declared: hunk.newCount, actual: newLines.length };
    }
  } else {
    newLines = hunk.lines;
  }
  const expectLines = hunk.expectLines || null;
  const removeCount = oldLines
    ? oldLines.length
    : hunk.deleteCount != null
      ? hunk.deleteCount
      : expectLines
        ? expectLines.length
        : newLines.length;
  const base = hunk.start <= 0 ? 0 : hunk.start - 1;
  const at = base + offset;
  if (at < 0 || at > lines.length || at + removeCount > lines.length) {
    return { ok: false, reason: "out_of_range", start: hunk.start, effective_start: at + 1, remove: removeCount, available: lines.length };
  }
  if (oldLines) {
    for (let i = 0; i < oldLines.length; i += 1) {
      if (lines[at + i] !== oldLines[i]) {
        return { ok: false, reason: "context_mismatch", line: at + i + 1, expected: oldLines[i], actual: lines[at + i] };
      }
    }
  }
  if (expectLines) {
    if (at + expectLines.length > lines.length) {
      return { ok: false, reason: "out_of_range", start: hunk.start, effective_start: at + 1, remove: expectLines.length, available: lines.length };
    }
    for (let i = 0; i < expectLines.length; i += 1) {
      if (lines[at + i] !== expectLines[i]) {
        return {
          ok: false,
          reason: "context_mismatch",
          line: at + i + 1,
          expected: expectLines[i],
          actual: lines[at + i],
          source: "expect",
        };
      }
    }
  }
  const rawNoContext = !unified && !expectLines;
  if (rawNoContext && !hunk.confirmReplace && removeCount > 0) {
    const identical = removeCount === newLines.length && newLines.every((line, i) => lines[at + i] === line);
    if (!identical) {
      for (let i = 0; i < removeCount; i += 1) {
        const current = lines[at + i];
        const originalLine = origins[at + i] !== false;
        if (String(current).trim() !== "" && originalLine) {
          return {
            ok: false,
            reason: "context_required",
            line: at + i + 1,
            actual: current,
            hint:
              "无上下文的 {start, lines} 不能直接覆盖原始代码行；请用带 +/- 前缀的 hunk、或提供 expect/old 校验、或传 confirm_replace:true，start 必须是单元内 1 基行号",
          };
        }
      }
    }
  }
  let nextOrigins;
  if (unified) {
    let oldPos = at;
    const addedLines = [];
    const addedOrigins = [];
    for (const line of hunk.lines) {
      const prefix = line[0];
      if (prefix === " ") {
        addedLines.push(line.slice(1));
        addedOrigins.push(origins[oldPos] !== false);
        oldPos += 1;
      } else if (prefix === "-") {
        oldPos += 1;
      } else if (prefix === "+") {
        addedLines.push(line.slice(1));
        addedOrigins.push(false);
      }
    }
    nextOrigins = origins.slice(0, at).concat(addedOrigins, origins.slice(at + removeCount));
  } else {
    nextOrigins = origins.slice(0, at).concat(new Array(newLines.length).fill(false), origins.slice(at + removeCount));
  }
  return {
    ok: true,
    lines: lines.slice(0, at).concat(newLines, lines.slice(at + removeCount)),
    origins: nextOrigins,
    delta: newLines.length - removeCount,
    removeCount,
  };
}

function hunkOriginalRemoveCount(hunk) {
  const unified = hunk.unified || hunk.lines.some((line) => line.startsWith("+") || line.startsWith("-"));
  if (unified) return hunk.lines.filter((line) => line.startsWith(" ") || line.startsWith("-")).length;
  if (hunk.deleteCount != null) return hunk.deleteCount;
  if (hunk.expectLines) return hunk.expectLines.length;
  return hunk.lines.length;
}

function applyPatchHunks(draft, hunks, draftOrigins) {
  let lines = String(draft).split("\n");
  let origins = Array.isArray(draftOrigins) && draftOrigins.length === lines.length ? draftOrigins.slice() : lines.map(() => true);
  let offset = 0;
  let lastAppliedEnd = null;
  const applied = [];
  const rejected = [];
  hunks.forEach((hunk, index) => {
    const originalStart = hunk.start <= 0 ? 1 : hunk.start;
    if (lastAppliedEnd != null && originalStart <= lastAppliedEnd) {
      rejected.push({ index, start: hunk.start, reason: "out_of_order", previous_end: lastAppliedEnd });
      return;
    }
    const r = applyOneHunk(lines, origins, hunk, offset);
    // 乱序/重叠检查以“原始行号顺序”为准：范围合法的 hunk 即使上下文校验失败也占住自己的原始区间，
    // 后面的乱序 hunk 必须报 out_of_order（不能因前一个被拒就按累计偏移静默应用）；越界 hunk 不推进边界。
    if (r.reason !== "out_of_range") {
      const originalRemove = r.ok ? r.removeCount : hunkOriginalRemoveCount(hunk);
      const originalEnd = originalRemove > 0 ? originalStart + originalRemove - 1 : originalStart;
      if (lastAppliedEnd == null || originalEnd > lastAppliedEnd) lastAppliedEnd = originalEnd;
    }
    if (r.ok) {
      lines = r.lines;
      origins = r.origins;
      offset += r.delta;
      applied.push({ index, start: hunk.start, delta: r.delta });
    } else {
      rejected.push({ index, start: hunk.start, ...r });
    }
  });
  return { text: lines.join("\n"), origins, applied, rejected };
}

function reclaimDraftPads(text, origins, excess) {
  if (!excess || excess <= 0) return { text, origins, removed: 0 };
  const ls = String(text).split("\n");
  const keepLines = [];
  const keepOrigins = [];
  let need = excess;
  for (let i = ls.length - 1; i >= 0; i -= 1) {
    if (need > 0 && isPadLineForDraft(ls[i])) {
      need -= 1;
      continue;
    }
    keepLines.unshift(ls[i]);
    keepOrigins.unshift(origins[i] !== false);
  }
  const removed = excess - need;
  if (!removed) return { text, origins, removed: 0 };
  return { text: keepLines.join("\n"), origins: keepOrigins, removed };
}

function isPadLineForDraft(line) {
  return String(line).includes("⟪sansan:pad⟫");
}

export function writePatch({ agent, unitId, patch, partial }) {
  if (!agent) throw new Error("agent is required");
  const parsed = parsePatchInput(patch);
  const allowPartial = partial === true;
  return withLock(() => {
    const map = readMapUnlocked();
    expireUnits(map);
    const unit = ownedUnit(map, unitId, agent);
    const result = applyPatchHunks(unit.draft, parsed.hunks, unit.draft_origins);
    if (result.rejected.length > 0 && !allowPartial) {
      const first = result.rejected[0];
      const err = collabError(
        "patch.rejected",
        "patch rejected: " + result.rejected.length + "/" + parsed.hunks.length + " hunk(s) 未应用（首个原因：" + first.reason + "）；草稿未改动",
        {
          unit_id: unitId,
          agent,
          file: unit.file,
          format: parsed.format,
          total_hunks: parsed.hunks.length,
          applied: 0,
          would_apply: result.applied.length,
          rejected: result.rejected.length,
          rejected_hunks: result.rejected,
          draft_unchanged: true,
          partial_supported: true,
          ...unitRangeFields(unit),
        },
        {
          retryable: true,
          nextActions: [
            "草稿未改动；先核对单元草稿的 unit-local 行号与上下文（snapshot 或 write 回执）",
            "按 rejected_hunks 修正 hunk 后重试；默认全部 hunk 成功才写入草稿",
            "确需只应用有效 hunk 时显式传 partial:true",
          ],
        },
      );
      err.status = 409;
      throw err;
    }
    const partialApplied = allowPartial && result.rejected.length > 0;
    let draftText = result.text;
    let draftOrigins = result.origins;
    let lines = draftText.split("\n");
    const others = liveUnits(map).filter((u) => u.unit_id !== unitId && sameFile(u.file, unit.file));
    const budget = unit.line_budget != null ? unit.line_budget : countLines(unit.original_span || "");
    const needsBudget = unit.line_budget != null || others.length > 0;
    if (needsBudget && lines.length > budget) {
      const reclaimed = reclaimDraftPads(draftText, draftOrigins, lines.length - budget);
      if (reclaimed.removed > 0) {
        draftText = reclaimed.text;
        draftOrigins = reclaimed.origins;
        lines = draftText.split("\n");
      }
    }
    if (needsBudget && lines.length > budget) {
      const over = lines.length - budget;
      const err = collabError(
        "LINE_BUDGET_EXCEEDED",
        "LINE_BUDGET_EXCEEDED: 单元 " + unitId + " 应用补丁后 " + lines.length + " 行，超出行预算 " + budget + " 行 " + over + " 行。",
        {
          code: "line.budget",
          budget,
          lines: lines.length,
          over,
          unit_id: unitId,
          agent,
          file: unit.file,
          applied: 0,
          would_apply: result.applied.length,
          rejected: result.rejected.length,
          draft_unchanged: true,
          blocking_unit_ids: others.map((u) => u.unit_id),
          blocking: others.map((u) => ({ unit_id: u.unit_id, agent: u.agent })),
          ...unitRangeFields(unit),
        },
        { retryable: true, nextActions: [`精简补丁到 ${budget} 行以内`, "等同文件其他单元提交/封板后重试", "或改用 write 整段写入"] },
      );
      err.legacy_code = "LINE_BUDGET_EXCEEDED";
      throw err;
    }
    unit.draft = draftText;
    unit.draft_origins = draftOrigins;
    unit.lease.expires_at = now() + (unit.lease.ttl_ms || DEFAULT_LEASE_MS);
    unit.updated_at = now();
    pushEvent(map, {
      kind: "write_unit",
      unit_id: unitId,
      agent,
      unit_line_count: lines.length,
      unit_line_1: lines[0] || "",
      patch: {
        format: parsed.format,
        applied: result.applied.length,
        rejected: result.rejected.length,
        ...(partialApplied ? { partial: true } : {}),
      },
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
      applied: result.applied.length,
      rejected: result.rejected.length,
      rejected_hunks: result.rejected,
      ...unitRangeFields(unit),
      ...(partialApplied ? { partial: true, warning: "部分 hunk 被拒，仅应用了有效 hunk（partial:true）" } : {}),
      comment_file: ledgerPath(unit.file),
      comment_file_exists: fs.existsSync(ledgerPath(unit.file)),
    };
  });
}

function spanFromRange(disk, start, end, endExclusive = false) {
  const span = disk.slice(start, end);
  const globalStartLine = disk.slice(0, start).split("\n").length;
  const unitLineCount = span.split("\n").length;
  return {
    start,
    end,
    globalStartLine,
    globalEndLine: globalStartLine + unitLineCount - 1,
    span,
    unitLineCount,
    endInclusive: !endExclusive,
    endExclusive: Boolean(endExclusive),
  };
}

function unitEndExclusive(unit) {
  return Boolean(unit && (unit.end_exclusive === true || unit.end_inclusive === false));
}

function nearestOccurrence(text, needle, near) {
  let best = -1;
  let at = text.indexOf(needle);
  while (at >= 0) {
    if (best < 0 || Math.abs(at - near) < Math.abs(best - near)) best = at;
    at = text.indexOf(needle, at + 1);
  }
  return best;
}

function spanOnDisk(unit, disk) {
  const endExclusive = unitEndExclusive(unit);
  const expected = typeof unit.committed_span === "string" ? unit.committed_span : null;
  if (expected) {
    if (Number.isInteger(unit.span_start) && disk.slice(unit.span_start, unit.span_start + expected.length) === expected) {
      return spanFromRange(disk, unit.span_start, unit.span_start + expected.length, endExclusive);
    }
    const near = Number.isInteger(unit.span_start) ? unit.span_start : 0;
    const at = nearestOccurrence(disk, expected, near);
    if (at >= 0) {
      unit.span_start = at;
      unit.span_end = at + expected.length;
      return spanFromRange(disk, at, at + expected.length, endExclusive);
    }
    throw collabError(
      "anchor.not_found",
      "已记录的内容在文件中无法定位：" + unit.unit_id,
      { unit_id: unit.unit_id, file: unit.file, anchor: unit.anchor, expected_lines: countLines(expected), ...unitRangeFields(unit) },
      { retryable: true, nextActions: ["先 context 查看占位图", "或重新 occupy 该段后再写"] },
    );
  }
  // 记下占位时的原 span 与原字符起点：邻居标题/注释变化（Markdown 边界扩张、锚点文本在邻居注释里重复出现）时，
  // 优先在附近按原 span 恢复，不被重算的边界或邻居新写入的重复锚点误伤。
  if (typeof unit.original_span === "string" && Number.isInteger(unit.span_start)) {
    const len = unit.original_span.length;
    if (disk.slice(unit.span_start, unit.span_start + len) === unit.original_span) {
      return spanFromRange(disk, unit.span_start, unit.span_start + len, endExclusive);
    }
    const at = nearestOccurrence(disk, unit.original_span, unit.span_start);
    if (at >= 0) {
      unit.span_start = at;
      unit.span_end = at + len;
      return spanFromRange(disk, at, at + len, endExclusive);
    }
  }
  return findSpan(disk, unit.anchor, unit.file, unit.end_anchor || null, { endExclusive });
}

function spanOf(unit) {
  const disk = readFileStrict(unit.file);
  return { disk, span: spanOnDisk(unit, disk) };
}

function staleSpanError(unit, agent, baseline, actual, source) {
  const a = String(baseline).split("\n");
  const b = String(actual).split("\n");
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p += 1;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s += 1;
  const removed = a.length - p - s;
  const added = b.length - p - s;
  const sha = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
  const clipLine = (v) => {
    const t = v == null ? "" : String(v);
    return t.length > 200 ? t.slice(0, 200) + "…" : t;
  };
  const err = collabError(
    "unit.stale",
    "单元 " + unit.unit_id + " 占位期间在磁盘上被协议外改动（+" + added + "/-" + removed + " 行，首个差异在第 " + (p + 1) + " 行）；未覆盖磁盘",
    {
      unit_id: unit.unit_id,
      agent,
      file: unit.file,
      anchor: unit.anchor,
      reason: "disk_span_changed",
      baseline_source: source,
      expected_lines: a.length,
      actual_lines: b.length,
      expected_sha256: sha(baseline),
      actual_sha256: sha(actual),
      diff_summary: { removed, added, first_diff_line: p + 1 },
      first_diff: { unit_line: p + 1, expected: clipLine(a[p]), actual: clipLine(b[p]) },
      overwrite_supported: true,
      ...unitRangeFields(unit),
    },
    {
      retryable: false,
      nextActions: [
        "文件在单元占位期间被 Sansan 协议之外的写入改动；不要直接 commit 覆盖，先核对差异",
        "要保留磁盘改动：release 当前单元（丢弃草稿）→ 重新 occupy 同一锚点 → 重做修改",
        "确认要放弃磁盘改动并用自己的草稿覆盖：带 overwrite:true 重新 commit/seal",
      ],
    },
  );
  err.status = 409;
  return err;
}



function conservePlan(map, unit, body, disk, span, { force = false } = {}) {
  const others = liveUnits(map).filter((u) => u.unit_id !== unit.unit_id && sameFile(u.file, unit.file));
  const budget = unit.line_budget != null ? unit.line_budget : countLines(disk.slice(span.start, span.end));
  const must = force || unit.line_budget != null || others.length > 0;
  if (!must) return { body, conserved: false, budget, delta: countLines(body) - budget, insertedIndices: [] };
  const below = [];
  for (const o of others) {
    try {
      const os = spanOnDisk(o, disk);
      if (os.start >= span.end) below.push(o);
    } catch {
      /* 锚点已失效的单元不算 */
    }
  }
  const bodyLines = countLines(body);
  // 需要守恒但草稿变短：只有下方还有活跃单元才补行；下方没人就不补（不制造孤立补行）。
  if (bodyLines < budget && !below.length) {
    return { body, conserved: false, padded: 0, budget, delta: bodyLines - budget, padSkipped: "no_active_below", insertedIndices: [] };
  }
  const padContext = { source: disk, offset: span.start, draft: body };
  const r = conserveLines(body, budget, unit.file, padContext);
  if (r.ok) return { body: r.text, conserved: true, budget, padded: r.padded, delta: 0, insertedIndices: r.insertedIndices || [] };
  if (r.code === "LINE_BUDGET_EXCEEDED" && !below.length) {
    return { body, conserved: false, expanded: r.over, budget, delta: r.over, insertedIndices: [] };
  }
  const who = below.map((o) => o.agent + ":" + o.unit_id).join(", ");
  const padUnsupported = r.code === "LINE_PAD_UNSUPPORTED";
  const message = padUnsupported
    ? "LINE_PAD_UNSUPPORTED: " + path.basename(unit.file) + " 不能插占位注释，单元必须恰好 " + budget + " 行（当前 " + r.lines + " 行）"
    : "LINE_BUDGET_EXCEEDED: 单元 " + unit.unit_id + " 草稿 " + r.lines + " 行，超出行预算 " + budget + " 行 " + r.over + " 行。" +
      "下方还有并行单元在写（" + who + "），扩行会让它们的全局行号漂移。可选：①精简到 " + budget + " 行以内（不足部分自动补占位注释行）；" +
      "②等下方单元提交/封板后重试（届时允许扩行）；③请下方单元持有者协商。";
  const legacyDetail = { budget, lines: r.lines, over: r.over, blocking: below.map((o) => ({ unit_id: o.unit_id, agent: o.agent })) };
  const err = collabError(
    padUnsupported ? "line.pad_unsupported" : "LINE_BUDGET_EXCEEDED",
    message,
    {
      ...legacyDetail,
      code: padUnsupported ? "line.pad_unsupported" : "line.budget",
      file: unit.file,
      unit_id: unit.unit_id,
      agent: unit.agent,
      blocking_unit_ids: below.map((o) => o.unit_id),
      ...(padUnsupported ? { short: r.short } : {}),
      ...unitRangeFields(unit),
    },
    {
      retryable: true,
      nextActions: padUnsupported
        ? [`把草稿改成恰好 ${budget} 行`, "该格式不支持自动插占位注释（如 JSON），只能改写为等行数内容", "或换一个能插注释占位行的文件类型"]
        : [`精简到 ${budget} 行以内`, "等下方单元提交/封板后重试", "与下方单元持有者协商"],
    },
  );
  err.status = 409;
  err.legacy_code = padUnsupported ? "LINE_PAD_UNSUPPORTED" : "LINE_BUDGET_EXCEEDED";
  err.detail = legacyDetail;
  throw err;
}

function commitLocked(map, unit, agent, opts = {}) {
  const { disk, span } = spanOf(unit);
  if (opts.overwrite !== true) {
    const source = typeof unit.committed_span === "string" ? "committed_span" : typeof unit.original_span === "string" ? "original_span" : null;
    if (source) {
      const baseline = unit[source];
      const actual = disk.slice(span.start, span.end);
      if (actual !== baseline) throw staleSpanError(unit, agent, baseline, actual, source);
    }
  }
  const plan = conservePlan(map, unit, stripProjectionText(unit.draft), disk, span, opts);
  const next = disk.slice(0, span.start) + plan.body + disk.slice(span.end);
  writeDiskText(unit.file, next, `.${unit.unit_id}.tmp`);
  absorbCommittedComments({ file: unit.file, before: disk, after: next, agent });
  const oldSpanText = disk.slice(span.start, span.end);
  if (Array.isArray(map.known_pads) && map.known_pads.length) {
    const shiftBy = plan.body.length - oldSpanText.length;
    map.known_pads = map.known_pads.filter((rec) => {
      if (!rec || !sameFile(rec.file, unit.file)) return true;
      if (rec.end <= span.start) return true;
      if (rec.start >= span.end) {
        rec.start += shiftBy;
        rec.end += shiftBy;
        return true;
      }
      return false;
    });
  }
  unit.status = "committed";
  unit.committed_at = now();
  unit.committed_span = plan.body;
  unit.span_start = span.start;
  unit.span_end = span.start + plan.body.length;
  unit.line_count = countLines(plan.body);
  unit.system_pad_lines = Array.isArray(plan.insertedIndices) ? plan.insertedIndices.slice() : [];
  unit.content_rev = crypto.createHash("sha256").update(plan.body, "utf8").digest("hex").slice(0, 16);
  unit.file_rev = crypto.createHash("sha256").update(next, "utf8").digest("hex").slice(0, 16);
  // 锚点跟着首行走：首行被改（如函数改名）后，接手者仍能定位这个模块
  const first = plan.body.split("\n")[0];
  if (first && first.trim() && next.indexOf(first) >= 0 && next.indexOf(first, next.indexOf(first) + 1) < 0) unit.anchor = first;
  unit.lease.expires_at = now();
  pushEvent(map, { kind: "commit_unit", unit_id: unit.unit_id, agent, file: unit.file, conserved: plan.conserved, delta: plan.delta, content_rev: unit.content_rev, file_rev: unit.file_rev, ...(opts.overwrite === true ? { overwrite: true } : {}) });
  const endExclusive = unit.end_exclusive === true || unit.end_inclusive === false;
  const rangeFields = {
    global_start_line: span.globalStartLine,
    global_end_line: span.globalStartLine + countLines(plan.body) - 1,
    end_inclusive: !endExclusive,
    end_exclusive: endExclusive,
  };
  return { plan, totalLinesBefore: countLines(disk), totalLinesAfter: countLines(next), rangeFields };
}

function ownedUnit(map, unitId, agent) {
  const unit = map.units[unitId];
  if (!unit) throw unknownUnitError(unitId);
  if (unit.status !== "occupied") throw unitStateError(unit, agent, "unit " + unitId + " is " + unit.status);
  if (unit.agent !== agent) throw notOwnerError(unit, agent, "unit " + unitId + " is held by " + unit.agent + ", not " + agent);
  return unit;
}

export function commitUnit({ agent, unitId, conserve, overwrite }) {
  if (!agent) throw new Error("agent is required");
  const overwriteOk = overwrite === true;
  return withLock(() => {
    const map = readMapUnlocked();
    expireUnits(map);
    const unit = ownedUnit(map, unitId, agent);
    const r = commitLocked(map, unit, agent, { force: conserve === true, overwrite: overwriteOk });
    const cleaned = maybeGcFile(map, unit.file, "commit");
    writeMapUnlocked(map);
    return {
      unit_id: unitId, agent, file: unit.file, status: "committed",
      ...r.rangeFields,
      unit_line_count: unit.line_count, line_budget: r.plan.budget, conserved: r.plan.conserved, padded: r.plan.padded || 0,
      content_rev: unit.content_rev || null, file_rev: unit.file_rev || null,
      padSkipped: r.plan.padSkipped || null, cleaned,
      lineDelta: r.totalLinesAfter - cleaned - r.totalLinesBefore,
      total_before: r.totalLinesBefore, total_after: r.totalLinesAfter - cleaned,
      total_lines_before: r.totalLinesBefore, total_lines_after: r.totalLinesAfter - cleaned,
      ...(overwriteOk ? { overwrite: true } : {}),
    };
  });
}



export function sealUnit({ agent, unitId, handoverTo, note, overwrite }) {
  if (!agent) throw new Error("agent is required");
  const overwriteOk = overwrite === true;
  return withLock(() => {
    const map = readMapUnlocked();
    expireUnits(map);
    const unit = ownedUnit(map, unitId, agent);
    const r = commitLocked(map, unit, agent, { force: true, overwrite: overwriteOk });
    unit.status = "sealed";
    unit.sealed_by = agent;
    unit.sealed_at = now();
    unit.handover_to = handoverTo || null;
    unit.seal_note = String(note || "");
    pushEvent(map, { kind: "seal_unit", unit_id: unitId, agent, file: unit.file, line_count: unit.line_count, handover_to: unit.handover_to, ...(overwriteOk ? { overwrite: true } : {}) });
    const cleaned = maybeGcFile(map, unit.file, "seal");
    writeMapUnlocked(map);
    const delta = r.totalLinesAfter - cleaned - r.totalLinesBefore;
    const totalAfter = r.totalLinesAfter - cleaned;
    const sealNote =
      delta === 0 && (r.plan.conserved || r.totalLinesAfter === r.totalLinesBefore)
        ? "已确定（封板）：整文件总行数不变（" + r.totalLinesBefore + " 行）；下一位用 takeover_unit 接手，行预算 " + unit.line_count + " 行。"
        : "已确定（封板）：总行数 " + r.totalLinesBefore + " → " + totalAfter + "（" + (delta >= 0 ? "+" : "") + delta + "）；下一位用 takeover_unit 接手，行预算 " + unit.line_count + " 行。";
    return {
      unit_id: unitId, agent, file: unit.file, status: "sealed",
      ...r.rangeFields,
      line_count: unit.line_count, padded: r.plan.padded || 0,
      padSkipped: r.plan.padSkipped || null, cleaned, conserved: r.plan.conserved, lineDelta: delta,
      content_rev: unit.content_rev || null, file_rev: unit.file_rev || null,
      total_before: r.totalLinesBefore, total_after: totalAfter,
      total_lines_before: r.totalLinesBefore, total_lines_after: totalAfter, handover_to: unit.handover_to,
      note: sealNote,
      ...(overwriteOk ? { overwrite: true } : {}),
    };
  });
}

/** 接手已封板的模块：新开一个同锚点写单元，行预算 = 封板行数（继续守恒）。 */
export function takeoverUnit({ agent, unitId, leaseMs }) {
  if (!agent) throw new Error("agent is required");
  return withLock(() => {
    const map = readMapUnlocked();
    expireUnits(map);
    const old = map.units[unitId];
    if (!old) throw unknownUnitError(unitId);
    if (old.status !== "sealed") {
      const message = "unit " + unitId + " is " + old.status + "（只有已封板的模块能 takeover）";
      if (old.status === "expired") throw unitStateError(old, agent, message);
      const err = collabError("unit.not_sealed", message, {
        unit_id: old.unit_id, agent, holder: old.agent, file: old.file, anchor: old.anchor, status: old.status,
        line_budget: old.line_count ?? null, legacy_code: "unit.sealed", ...unitRangeFields(old),
      }, {
        retryable: false,
        nextActions: ["等该单元封板后再 takeover", "或直接 occupy 一个新的锚点", `若令牌丢失：用 replace:true 重新 join 原席位（${old.agent}）后继续该单元`],
      });
      err.status = 409;
      throw err;
    }
    if (old.handover_to && old.handover_to !== agent && old.sealed_by !== agent) {
      throw collabError(
        "unit.not_owner",
        "unit " + unitId + " 已指定移交给 " + old.handover_to + "，" + agent + " 不能接手",
        { unit_id: unitId, agent, holder: old.handover_to, sealed_by: old.sealed_by, file: old.file, anchor: old.anchor, ...unitRangeFields(old) },
        { retryable: false, nextActions: [`让 ${old.handover_to} 接手`, "或请封板者重新封板并指定你"] },
      );
    }
    const cleaned = maybeGcFile(map, old.file, "takeover");
    const { span } = spanOf(old);
    const ttl = leaseMs || DEFAULT_LEASE_MS;
    const unit_id = "unit-" + crypto.randomBytes(4).toString("hex");
    map.units[unit_id] = {
      unit_id, agent, file: old.file, file_key: fileKey(old.file), anchor: old.anchor, end_anchor: old.end_anchor || null,
      end_inclusive: span.endInclusive, end_exclusive: span.endExclusive, status: "occupied",
      lease: { holder: agent, granted_at: now(), expires_at: now() + ttl, ttl_ms: ttl },
      original_span: span.span, draft: span.span, draft_origins: span.span.split("\n").map(() => true),
      global_start_line_at_occupy: span.globalStartLine, occupied_at: now(),
      span_start: span.start, span_end: span.end, committed_span: span.span,
      system_pad_lines: Array.isArray(old.system_pad_lines) ? old.system_pad_lines.slice() : [],
      line_budget: old.line_count, taken_over_from: unitId,
    };
    old.status = "handed_over";
    old.handed_to = agent;
    old.handed_at = now();
    pushEvent(map, { kind: "takeover_unit", unit_id, from: unitId, agent, file: old.file });
    writeMapUnlocked(map);
    return {
      unit_id, agent, file: old.file, from: unitId, line_budget: old.line_count,
      global_start_line: span.globalStartLine, global_end_line: span.globalEndLine,
      end_inclusive: span.endInclusive, end_exclusive: span.endExclusive,
      unit_line_count: span.unitLineCount, cleaned,
    };
  });
}

// ---- 第 2 层：cleanup_pads；第 3 层：read_comments / drop_comments ----

function unitLineRange(unit, disk) {
  const us = spanOnDisk(unit, disk);
  return { start: lineOfIndex(disk, us.start), end: lineOfIndex(disk, Math.max(us.start, us.end - 1)) };
}

function resyncTouchedUnit(unit, nextText) {
  if (typeof unit.committed_span !== "string") return;
  try {
    const s = findSpan(nextText, unit.anchor, unit.file, unit.end_anchor || null, { endExclusive: unitEndExclusive(unit) });
    unit.committed_span = nextText.slice(s.start, s.end);
    unit.span_start = s.start;
    unit.span_end = s.end;
    unit.line_count = countLines(unit.committed_span);
  } catch {
    /* 重新定位失败时保留旧记录，提交时会再报错 */
  }
}



export function cleanupPads({ file, workspaceDir, explicitRoot } = {}) {
  const abs = resolveFile(file, workspaceDir, { explicitRoot: Boolean(explicitRoot) });
  const meta = rootMeta(workspaceDir, explicitRoot);
  return withLock(() => {
    const map = readMapUnlocked();
    expireUnits(map);
    const disk = readFileStrict(abs, meta);
    const { lines, starts } = lineStartsOf(disk);
    const padIdx = systemPadIndices(lines, abs);
    const live = liveUnits(map).filter((u) => sameFile(u.file, abs));
    const spans = [];
    for (const u of live) {
      try {
        const s = spanOnDisk(u, disk);
        spans.push({ unit: u, start: s.start, end: s.end });
      } catch {
        /* 锚点失效的活跃单元按最保守处理：不删它附近的补行 */
      }
    }
    const removable = [];
    const unresolved = spans.length < live.length;
    for (const i of padIdx) {
      const pStart = starts[i];
      const pEnd = pStart + lines[i].length + (i < lines.length - 1 ? 1 : 0);
      const below = spans.filter((s) => s.start >= pEnd);
      const inside = spans.filter((s) => s.start <= pStart && s.end >= pEnd);
      if (!below.length && !inside.length && !unresolved) removable.push(i);
    }
    if (live.length && padIdx.length && !removable.length) {
      const blocking = spans.map((s) => ({ unit_id: s.unit.unit_id, agent: s.unit.agent, anchor: s.unit.anchor, lease_expires_at: s.unit.lease?.expires_at ?? null }));
      const err = collabError(
        "UNITS_ACTIVE",
        "还有活跃写单元压着补行，暂时不能安全清理（删掉会移动它们的起始行）",
        { file: abs, blocking_units: blocking, remaining_pads: padIdx.length, active_units: live.length },
        {
          retryable: true,
          nextActions: [...blocking.map((b) => `等 ${b.unit_id} 提交/释放或租约到期后重试`), "先 context 查看占位图"],
        },
      );
      err.status = 409;
      throw err;
    }
    const cleaned = removable.length ? removePadLines(map, abs, removable, "cleanup_pads").cleaned : 0;
    writeMapUnlocked(map);
    const out = {
      ok: true,
      file: abs,
      cleaned,
      remaining_pads: padIdx.length - cleaned,
      total_lines_before: lines.length,
      total_lines_after: lines.length - cleaned,
      active_units: live.length,
      padded: cleaned,
    };
    if (cleaned && out.remaining_pads) out.skipped_reason = "pads_below_active_units";
    return out;
  });
}

export function readComments({ file, mode, workspaceDir, explicitRoot } = {}) {
  const abs = resolveFile(file, workspaceDir, { explicitRoot: Boolean(explicitRoot) });
  const meta = rootMeta(workspaceDir, explicitRoot);
  const text = readFileStrict(abs, meta);
  const record = loadRecord(abs);
  const fileName = path.basename(abs);
  const comments = listComments(text, record, fileName);
  const commentFile = ledgerPath(abs);
  const m = mode == null || mode === "" ? "reminder" : String(mode);
  if (!["reminder", "full", "ledger"].includes(m)) {
    throw collabError("invalid_param", "mode 必须是 reminder / full / ledger（当前 " + m + "）", { param: "mode", value: m }, {
      retryable: false,
      nextActions: ["传 reminder（默认）、full 或 ledger"],
    });
  }
  const full = comments.map((c) => ({ id: c.id, startLine: c.startLine, endLine: c.endLine, kind: c.kind, kinds: c.kinds, text: c.text }));
  const base = {
    ok: true,
    file: abs,
    mode: m,
    rev: revOf(text),
    comment_file: commentFile,
    comment_file_exists: fs.existsSync(commentFile),
    file_comments_count: comments.length,
  };
  if (m === "reminder") {
    return { ...base, comments: briefComments(comments), text: reminderText(text, record, fileName, { ledgerPath: commentFile }) };
  }
  if (m === "full") {
    return { ...base, comments: full, ledger: record, text: fullTextView(text, record, fileName, { ledgerPath: commentFile }) };
  }
  return {
    ...base,
    comments: full,
    ledger: record,
    text: ledgerDetailForAgent(record, { sourceFile: abs, sourceText: text, fileName, ledgerFile: commentFile }),
  };
}

export function dropComments({
  agent,
  file,
  commentIds,
  ranges,
  kinds,
  commentsRev,
  ledger,
  workspaceDir,
  explicitRoot,
} = {}) {
  const abs = resolveFile(file, workspaceDir, { explicitRoot: Boolean(explicitRoot) });
  const meta = rootMeta(workspaceDir, explicitRoot);
  return withLock(() => {
    const map = readMapUnlocked();
    expireUnits(map);
    const disk = readFileStrict(abs, meta);
    const record = loadRecord(abs);
    const fileName = path.basename(abs);
    const comments = listComments(disk, record, fileName);
    const commentFile = ledgerPath(abs);
    const rev = revOf(disk);
    if (commentsRev != null && String(commentsRev) !== rev) {
      const err = collabError(
        "comments.stale",
        "注释编号已过期：文件内容已变化，请按最新清单重试",
        { file: abs, expected: String(commentsRev), actual: rev, comments: briefComments(comments) },
        { retryable: true, nextActions: ["重新 read_comments 拿最新编号", "或去掉 commentsRev 后按范围/类别重试"] },
      );
      err.status = 409;
      throw err;
    }
    const ids = Array.isArray(commentIds) ? commentIds.map(String) : commentIds != null ? [String(commentIds)] : [];
    const missing = ids.filter((id) => !comments.some((c) => c.id === id));
    if (missing.length) {
      throw collabError("comment.not_found", "注释编号不存在：" + missing.join(", "), { file: abs, missing, comments: briefComments(comments) }, {
        retryable: true,
        nextActions: ["用 read_comments 查看当前注释清单", "按最新编号重试"],
      });
    }
    const wanted = new Map();
    for (const id of ids) wanted.set(id, comments.find((c) => c.id === id));
    if (Array.isArray(ranges)) {
      for (const r of ranges) {
        const start = Number(r && (r.startLine ?? r.start));
        const end = Number(r && (r.endLine ?? r.end));
        if (!Number.isFinite(start) || !Number.isFinite(end)) {
          throw collabError("invalid_param", "ranges 需要 {startLine,endLine}", { ranges }, {
            retryable: false,
            nextActions: ["传 [{startLine:1,endLine:3}]"],
          });
        }
        for (const c of comments) if (c.endLine >= start && c.startLine <= end) wanted.set(c.id, c);
      }
    }
    if (Array.isArray(kinds)) {
      const set = new Set(kinds.map(String));
      for (const c of comments) if (c.kinds.some((k) => set.has(k)) || set.has(c.kind)) wanted.set(c.id, c);
    }
    const targets = [...wanted.values()].filter(Boolean);
    const ledgerSpec = ledger && typeof ledger === "object" && ledger.remove_own != null ? ledger.remove_own : null;
    if (!targets.length) {
      if (ledgerSpec != null) {
        const rr = removeOwnFromLedger(abs, ledgerSpec);
        return {
          ok: true,
          file: abs,
          dropped: [],
          dropped_lines: 0,
          padded: 0,
          total_lines_before: countLines(disk),
          total_lines_after: countLines(disk),
          ledger_removed: rr.removed,
          ledger_remaining: rr.remaining,
          comment_file: commentFile,
          rev,
        };
      }
      throw collabError("comment.not_found", "没有匹配到要删除的注释", { file: abs, comments: briefComments(comments) }, {
        retryable: true,
        nextActions: ["用 read_comments 查看当前注释清单"],
      });
    }

    const live = liveUnits(map).filter((u) => sameFile(u.file, abs));
    const sealed = Object.values(map.units || {}).filter((u) => sameFile(u.file, abs) && u.status === "sealed");
    const conflicts = [];
    for (const c of targets) {
      for (const [kind, list] of [["live", live], ["sealed", sealed]]) {
        for (const u of list) {
          let ur;
          try {
            ur = unitLineRange(u, disk);
          } catch {
            continue;
          }
          if (c.endLine >= ur.start && c.startLine <= ur.end) conflicts.push({ kind, unit: u, own: kind === "live" && u.agent === agent, commentId: c.id });
        }
      }
    }
    if (conflicts.length) {
      const sealedHit = conflicts.find((x) => x.kind === "sealed");
      if (sealedHit) {
        const u = sealedHit.unit;
        const err = collabError(
          "unit.sealed",
          "目标注释在已封板单元 " + u.unit_id + " 内（" + (u.sealed_by || u.agent) + " 已确定封板）",
          {
            unit_id: u.unit_id,
            sealed_by: u.sealed_by || u.agent,
            file: abs,
            anchor: u.anchor,
            blocking: [u.unit_id],
            blocking_units: conflicts.map((x) => ({ unit_id: x.unit.unit_id, agent: x.unit.agent, anchor: x.unit.anchor, lease_expires_at: x.unit.lease?.expires_at ?? null })),
          },
          { retryable: true, nextActions: ["用 takeover 接手后再改", "或换一个不在封板单元内的注释"] },
        );
        err.status = 409;
        throw err;
      }
      const ownHit = conflicts.find((x) => x.own);
      const hit = ownHit || conflicts[0];
      const u = hit.unit;
      const err = collabError(
        "occupancy.conflict",
        ownHit
          ? "目标注释在你的活跃写单元 " + u.unit_id + " 内"
          : "目标注释在 " + u.agent + " 的写单元 " + u.unit_id + " 内",
        {
          unit_id: u.unit_id,
          agent: u.agent,
          file: abs,
          anchor: u.anchor,
          own_unit: Boolean(ownHit),
          holder: {
            id: String(u.agent || "").replace(/^ext:/, ""),
            raw: u.agent,
            unit_id: u.unit_id,
            start_anchor: u.anchor,
            anchor: u.anchor,
          },
          blocking: [u.unit_id],
          blocking_units: conflicts.map((x) => ({ unit_id: x.unit.unit_id, agent: x.unit.agent, anchor: x.unit.anchor, lease_expires_at: x.unit.lease?.expires_at ?? null })),
        },
        {
          retryable: true,
          nextActions: ownHit
            ? ["该注释在你的活跃写单元内：请在 write/write_patch 草稿里删掉注释（commit 后落盘）", "或先 release 当前单元再 drop_comments"]
            : ["等 " + u.unit_id + " 提交/释放或租约到期后重试", "或联系 " + u.agent],
        },
      );
      err.status = 409;
      throw err;
    }

    const lines = disk.split("\n");
    const fullDelete = new Set();
    const cuts = new Map();
    for (const c of targets) {
      for (const part of c.parts) {
        if (part.fullLine) {
          for (let n = part.startLine; n <= part.endLine; n += 1) fullDelete.add(n - 1);
        } else {
          for (let n = part.startLine; n <= part.endLine; n += 1) {
            const idx = n - 1;
            const line = lines[idx] ?? "";
            const from = n === part.startLine ? part.startCol : 0;
            const to = n === part.endLine ? part.endCol : line.length;
            if (to > from) {
              if (!cuts.has(idx)) cuts.set(idx, []);
              cuts.get(idx).push({ from, to });
            }
          }
        }
      }
    }
    const nextLines = lines.slice();
    for (const [idx, list] of cuts) {
      if (fullDelete.has(idx)) continue;
      let line = nextLines[idx];
      const originalLen = line.length;
      let reachedEnd = false;
      for (const cut of [...list].sort((a, b) => b.from - a.from)) {
        if (cut.to >= originalLen) reachedEnd = true;
        line = line.slice(0, cut.from) + line.slice(cut.to);
      }
      nextLines[idx] = reachedEnd ? line.trimEnd() : line;
    }
    const touched = [...fullDelete, ...cuts.keys()];
    const firstTouched = touched.length ? Math.min(...touched) : -1;
    let kept = nextLines.filter((_, i) => !fullDelete.has(i));
    const droppedLines = fullDelete.size;
    let padded = 0;
    if (droppedLines > 0 && firstTouched >= 0) {
      const below = [];
      for (const u of [...live, ...sealed]) {
        try {
          const ur = unitLineRange(u, disk);
          if (ur.start - 1 > firstTouched) below.push(u);
        } catch {
          /* ignore */
        }
      }
      if (below.length) {
        const padOffset = lines.slice(0, firstTouched).reduce((n, l) => n + l.length + 1, 0);
        const style = padStyle(abs, { source: disk, offset: padOffset });
        if (!style) {
          const perr = collabError(
            "line.pad_unsupported",
            "文件格式不能插占位注释，无法在不移动下方单元的情况下删除注释",
            { file: abs, below: below.map((u) => u.unit_id), dropped_lines: droppedLines },
            {
              retryable: true,
              nextActions: ["等下方单元提交/释放后再删", "或改用 write/write_patch 在单元内重写", "该文件格式不支持自动补行占位注释"],
            },
          );
          perr.status = 409;
          throw perr;
        }
        const insertAt = firstTouched - [...fullDelete].filter((i) => i < firstTouched).length;
        const padLines = Array.from({ length: droppedLines }, () => style(""));
        const padStart = kept.slice(0, insertAt).reduce((n, l) => n + l.length + 1, 0);
        kept = kept.slice(0, insertAt).concat(padLines, kept.slice(insertAt));
        padded = padLines.length;
        map.known_pads = Array.isArray(map.known_pads) ? map.known_pads : [];
        map.known_pads.push({
          file: abs,
          start: padStart,
          end: padStart + padLines.join("\n").length,
          count: padLines.length,
        });
      }
    }
    const nextText = kept.join("\n");
    if (nextText !== disk) {
      const delta = nextText.length - disk.length;
      const minTouchedOffset = firstTouched >= 0 ? startsOfDisk(firstTouched) : disk.length;
      const maxTouchedLine = touched.length ? Math.max(...touched) : -1;
      const maxTouchedEnd = maxTouchedLine >= 0 ? startsOfDisk(maxTouchedLine) + lines[maxTouchedLine].length + 1 : minTouchedOffset;
      if (Array.isArray(map.known_pads) && delta !== 0) {
        map.known_pads = map.known_pads.filter((rec) => {
          if (!rec || !sameFile(rec.file, abs)) return true;
          if (rec.end <= minTouchedOffset) return true;
          if (rec.start >= maxTouchedEnd) {
            rec.start += delta;
            rec.end += delta;
            return true;
          }
          return false;
        });
      }
      writeDiskText(abs, nextText, ".drop.tmp");
    }
    function startsOfDisk(lineIdx) {
      let n = 0;
      for (let i = 0; i < lineIdx && i < lines.length; i += 1) n += lines[i].length + 1;
      return n;
    }
    const resynced = new Set();
    for (const c of targets) {
      for (const u of [...live, ...sealed]) {
        if (!u.committed_span || resynced.has(u.unit_id)) continue;
        let ur;
        try {
          ur = unitLineRange(u, disk);
        } catch {
          continue;
        }
        if (c.endLine >= ur.start && c.startLine <= ur.end) {
          resyncTouchedUnit(u, nextText);
          resynced.add(u.unit_id);
        }
      }
    }

    const bodies = [];
    for (const c of targets) for (const part of c.parts) if (part.body) bodies.push(part.body);
    let ownRemoved = 0;
    if (bodies.length) ownRemoved += removeOwnFromLedger(abs, bodies).removed;
    if (ledgerSpec != null) ownRemoved += removeOwnFromLedger(abs, ledgerSpec).removed;

    pushEvent(map, { kind: "drop_comments", file: abs, agent, dropped: targets.map((c) => c.id), dropped_lines: droppedLines, padded });
    writeMapUnlocked(map);
    appendTelemetry({ source: "occupancy", kind: "drop_comments", action: "drop_comments", file: abs, cleaned: droppedLines, padded });
    return {
      ok: true,
      file: abs,
      dropped: targets.map((c) => ({ id: c.id, startLine: c.startLine, endLine: c.endLine, kind: c.kind })),
      dropped_lines: droppedLines,
      padded,
      total_lines_before: countLines(disk),
      total_lines_after: countLines(nextText),
      ledger_removed: ownRemoved,
      comment_file: commentFile,
      rev: revOf(nextText),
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
  const occupiedFiles = new Set(live.map((u) => fileKey(u.file)));
  const hits = hinted.filter((f) => occupiedFiles.has(fileKey(f)));
  const reason =
    hits.length > 0 || live.length > 0
      ? `${toolName} is last-write-wins and is blocked while occupancy is active. ` +
        `Use occupy / write_unit / commit_unit. Live units: ` +
        live.map((u) => `${u.agent}:${u.unit_id}`).join(", ")
      : `${toolName} is denied for occupancy sessions. Use occupy / write_unit / commit_unit.`;
  return reason;
}

