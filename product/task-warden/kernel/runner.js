// 白名单验证执行器（FR-01 / FR-23）：模型只能选命令 id，不能给命令行。
// 无 shell、cwd 监禁在工程根、超时、输出上限、环境变量白名单；输出全文哈希 + 截断尾部。
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { readText, sha256, canonical, isInside } from "./util.js";

const ENV_KEEP = ["PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "ComSpec", "COMSPEC", "TEMP", "TMP", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)", "NUMBER_OF_PROCESSORS", "OS", "LANG", "TERM"];
const DERIVABLE = ["test", "lint", "typecheck", "build"];

export function verifyConfigPath(root) {
  return path.join(root, ".warden", "verify.json");
}



export function loadChecks(root) {
  const cfg = verifyConfigPath(root);
  if (fs.existsSync(cfg)) {
    const j = JSON.parse(readText(cfg));
    const checks = (j.checks || []).filter((c) => c && c.id && Array.isArray(c.argv) && c.argv.length);
    return { source: "verify.json", checks, sha: sha256(canonical(checks)), derived: false };
  }
  const pkg = path.join(root, "package.json");
  if (fs.existsSync(pkg)) {
    try {
      const scripts = JSON.parse(readText(pkg)).scripts || {};
      const checks = DERIVABLE.filter((id) => typeof scripts[id] === "string").map((id) => ({ id, argv: ["npm", "run", "--silent", id], script: scripts[id] }));
      return { source: "package.json", checks, sha: sha256(canonical(checks)), derived: true };
    } catch {
      /* 坏 package.json：不派生 */
    }
  }
  return { source: "none", checks: [], sha: sha256("[]"), derived: true };
}

function quoteWin(a) {
  if (/^[\w\-.:\\/=@]+$/.test(a)) return a;
  return '"' + String(a).replace(/"/g, '""') + '"';
}

function resolveCommand(argv) {
  const [cmd, ...rest] = argv;
  if (process.platform === "win32") {
    const lower = cmd.toLowerCase();
    if (lower === "node" || lower === "node.exe") return { file: process.execPath, args: rest, verbatim: false };
    // npm / npx / *.cmd / *.bat 需经 cmd.exe；argv 来自闸文件或派生清单，不来自模型。
    const line = [cmd, ...rest].map(quoteWin).join(" ");
    return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", '"' + line + '"'], verbatim: true };
  }
  if (cmd === "node") return { file: process.execPath, args: rest, verbatim: false };
  return { file: cmd, args: rest, verbatim: false };
}

/** 执行一个检具；返回 run 记录（不写账，由内核写）。 */
export function runArgv({ root, id, argv, cwd, timeoutMs = 10 * 60 * 1000, maxTail = 4000, maxBytes = 20 * 1024 * 1024 }) {
  return new Promise((resolve) => {
    const dir = cwd ? path.resolve(root, cwd) : root;
    if (!isInside(dir, root)) {
      resolve({ id, argv, exit: 126, error: "cwd 越出工程根：" + dir, durationMs: 0, outSha: sha256(""), tail: "" });
      return;
    }
    const env = { CI: "1", SANSAN_VERIFY: "1" };
    for (const k of ENV_KEEP) if (process.env[k] != null) env[k] = process.env[k];
    const { file, args, verbatim } = resolveCommand(argv);
    const t0 = Date.now();
    const hash = crypto.createHash("sha256");
    let tail = "";
    let bytes = 0;
    let truncated = false;
    let child;
    try {
      child = spawn(file, args, { cwd: dir, env, shell: false, windowsHide: true, windowsVerbatimArguments: verbatim });
    } catch (err) {
      resolve({ id, argv, exit: 127, error: String(err.message || err), durationMs: 0, outSha: sha256(""), tail: "" });
      return;
    }
    const onData = (buf) => {
      bytes += buf.length;
      if (bytes > maxBytes) {
        truncated = true;
        return;
      }
      hash.update(buf);
      tail = (tail + buf.toString("utf8")).slice(-maxTail);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    const done = (code, error) => {
      clearTimeout(timer);
      resolve({
        id, argv, cwd: dir, exit: timedOut ? 124 : code ?? 1, timedOut, truncated, error: error || undefined,
        durationMs: Date.now() - t0, outSha: hash.digest("hex"), outBytes: bytes, tail,
      });
    };
    child.on("error", (err) => done(127, String(err.message || err)));
    child.on("close", (code) => done(code));
  });
}

/** 内置 syntax 检具：不依赖项目配置，任何工程都至少有一道机器检验。 */
export async function runSyntax({ root, files }) {
  const t0 = Date.now();
  const problems = [];
  for (const f of files) {
    const abs = path.resolve(root, f);
    if (!fs.existsSync(abs)) continue;
    if (/\.json$/i.test(f)) {
      try {
        JSON.parse(readText(abs));
      } catch (err) {
        problems.push(f + ": " + err.message);
      }
    } else if (/\.(m|c)?js$/i.test(f)) {
      const r = await runArgv({ root, id: "syntax", argv: ["node", "--check", abs], timeoutMs: 60000 });
      if (r.exit !== 0) problems.push(f + ": " + r.tail.trim().split(/\r?\n/).slice(-3).join(" | "));
    }
  }
  const out = problems.join("\n");
  return { id: "syntax", argv: ["(builtin) node --check / JSON.parse"], exit: problems.length ? 1 : 0, durationMs: Date.now() - t0, outSha: sha256(out), tail: out.slice(-4000) };
}
