import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const shaFile = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex").slice(0, 16);
const copyName = (rel) =>
  crypto.createHash("sha256").update(rel).digest("hex").slice(0, 8) + "__" + path.basename(rel);

function patchesDir(root) {
  return path.join(root, ".warden", "patches");
}
function ledgerPath(root) {
  return path.join(root, ".warden", "PATCHES.jsonl");
}

function readLedger(root) {
  const p = ledgerPath(root);
  if (!fs.existsSync(p)) return [];
  const out = [];
  for (const line of fs.readFileSync(p, "utf8").split(/\r?\n/)) {
    const s = line.trim();
    if (!s.startsWith("{")) continue;
    try {
      out.push(JSON.parse(s));
    } catch {
      /* skip */
    }
  }
  return out;
}

function append(root, rec) {
  fs.mkdirSync(path.dirname(ledgerPath(root)), { recursive: true });
  fs.appendFileSync(ledgerPath(root), JSON.stringify({ at: new Date().toISOString(), ...rec }) + "\n");
}

export function stateOf(root, id) {
  const mine = readLedger(root).filter((r) => r.id === id);
  if (!mine.length) return null;
  const st = { id, step: "none", files: [], verify: null, applied: null };
  for (const r of mine) {
    if (r.step === "copied") {
      st.step = "copied";
      st.files = r.files;
    }
    if (r.step === "verified") {
      st.verify = r;
      if (st.step !== "applied" && st.step !== "rolledback") st.step = "verified";
    }
    if (r.step === "applied") {
      st.step = "applied";
      st.applied = r;
    }
    if (r.step === "rolledback") {
      st.step = "rolledback";
      st.rolledback = r;
    }
  }
  return st;
}

export function begin({ root, id, files }) {
  if (!id) return { ok: false, exit: 2, error: "begin 需要 --id" };
  const list = (Array.isArray(files) ? files : String(files || "").split(","))
    .map((s) => s.trim())
    .filter(Boolean);
  if (!list.length) return { ok: false, exit: 2, error: "begin 需要 --files" };
  const names = new Map();
  const mapped = [];
  for (const rel of list) {
    const abs = path.isAbsolute(rel) ? rel : path.join(root, rel);
    if (!fs.existsSync(abs)) return { ok: false, exit: 1, error: `文件不存在：${rel}` };
    const name = copyName(rel);
    if (names.has(name)) return { ok: false, exit: 1, error: `副本名碰撞：${rel}` };
    names.set(name, rel);
    mapped.push({ path: rel, abs, name, shaBefore: shaFile(abs) });
  }
  const base = path.join(patchesDir(root), id);
  const orig = path.join(base, "orig");
  const work = path.join(base, "work");
  fs.mkdirSync(orig, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  for (const f of mapped) {
    fs.copyFileSync(f.abs, path.join(orig, f.name));
    fs.copyFileSync(f.abs, path.join(work, f.name));
    f.orig = path.join(orig, f.name);
    f.work = path.join(work, f.name);
  }
  append(root, { id, step: "copied", files: mapped.map(({ path: p, name, shaBefore }) => ({ path: p, name, shaBefore })) });
  return { ok: true, exit: 0, id, files: mapped.map((f) => ({ path: f.path, orig: f.orig, work: f.work })) };
}

export function dispatch({ root, id }) {
  const st = stateOf(root, id);
  if (!st) return { ok: false, exit: 1, error: `未知 patch ${id}` };
  const map = (st.files || []).map((f) => ({
    orig: f.path,
    work: path.join(patchesDir(root), id, "work", f.name),
  }));
  return { ok: true, exit: 0, id, map, note: "子代理必须改 work/，不许猜路径，不许改 orig/。" };
}

const ROLES = ["监督员", "审查", "记录", "支线守门员", "提问闸门", "资料员", "方向员", "AI测试用户", "reviewer"];

export function verify({ root, id, by, verdict, evidence }) {
  const st = stateOf(root, id);
  if (!st) return { ok: false, exit: 1, error: `未知 patch ${id}` };
  if (!ROLES.includes(String(by || ""))) {
    return { ok: false, exit: 2, error: `verify --by 必须是具名角色（${ROLES.join(" / ")}）。` };
  }
  if (verdict !== "ok" && verdict !== "bad") {
    return { ok: false, exit: 2, error: "verify --verdict 必须是 ok 或 bad。" };
  }
  if (!String(evidence || "").trim()) {
    return { ok: false, exit: 2, error: "verify 需要 --evidence。" };
  }
  append(root, { id, step: "verified", by, verdict, evidence });
  return { ok: true, exit: 0, id, by, verdict };
}

export function apply({ root, id }) {
  const st = stateOf(root, id);
  if (!st) return { ok: false, exit: 1, error: `未知 patch ${id}` };
  if (!st.verify || st.verify.verdict !== "ok") {
    return { ok: false, exit: 1, error: "apply 拒绝：没有 verify ok。检查了不替换现有的等于没做 —— 但没检查更不许替换。" };
  }
  const replaced = [];
  for (const f of st.files || []) {
    const work = path.join(patchesDir(root), id, "work", f.name);
    const dest = path.isAbsolute(f.path) ? f.path : path.join(root, f.path);
    const before = shaFile(dest);
    const workSha = shaFile(work);
    fs.copyFileSync(work, dest);
    const after = shaFile(dest);
    replaced.push({ path: f.path, changed: before !== after, shaAfter: after, workSha });
  }
  if (replaced.length && replaced.every((r) => !r.changed)) {
    append(root, { id, step: "applied", replaced, noop: true });
    return { ok: false, exit: 1, error: "替换了但一个字都没改（改了个寂寞）= 等于没做。", replaced };
  }
  append(root, { id, step: "applied", replaced });
  return { ok: true, exit: 0, id, replaced };
}

export function rollback({ root, id }) {
  const st = stateOf(root, id);
  if (!st) return { ok: false, exit: 1, error: `未知 patch ${id}` };
  const restored = [];
  for (const f of st.files || []) {
    const orig = path.join(patchesDir(root), id, "orig", f.name);
    const dest = path.isAbsolute(f.path) ? f.path : path.join(root, f.path);
    fs.copyFileSync(orig, dest);
    restored.push({ path: f.path, now: shaFile(dest) });
  }
  append(root, { id, step: "rolledback", restored });
  return { ok: true, exit: 0, id, restored };
}

export function status({ root }) {
  const rows = readLedger(root);
  const ids = [...new Set(rows.filter((r) => r.id).map((r) => r.id))];
  if (!ids.length) {
    return { ok: false, exit: 2, error: "这个账本里一条 patch 都没有 —— 不许当成功（空输入 ≠ 没问题）。", stuck: [] };
  }
  const stuck = [];
  const lines = [];
  for (const id of ids) {
    const st = stateOf(root, id);
    let why = "";
    if (st.step === "copied") {
      why = "★ 复制了没检查（用户点名的第一个漏）";
      stuck.push(id);
    } else if (st.step === "verified" && st.verify?.verdict === "ok" && !st.applied) {
      why = "★ 检查通过了没替换 = 等于没做（用户点名的第二个漏）";
      stuck.push(id);
    } else if (st.step === "verified" && st.verify?.verdict === "bad") {
      why = "★ 检查未通过、也没人回来重验";
      stuck.push(id);
    } else if (st.step === "applied") {
      why = "已替换";
    } else if (st.step === "rolledback") {
      why = "★ 已回滚 —— 这轮没交付";
      stuck.push(id);
    }
    lines.push({ id, step: st.step, verify: st.verify, why });
  }
  return { ok: stuck.length === 0, exit: stuck.length ? 1 : 0, stuck, lines };
}

export function run(params) {
  const cmd = String(params.cmd || params.action || "").trim();
  const root = params.root;
  const id = params.id;
  switch (cmd) {
    case "begin":
      return begin({ root, id, files: params.files });
    case "dispatch":
      return dispatch({ root, id });
    case "verify":
      return verify({
        root,
        id,
        by: params.by,
        verdict: params.verdict,
        evidence: params.evidence,
      });
    case "apply":
      return apply({ root, id });
    case "rollback":
      return rollback({ root, id });
    case "status":
      return status({ root });
    default:
      return { ok: false, exit: 2, error: `未知 patch_pipeline cmd: ${cmd}` };
  }
}
