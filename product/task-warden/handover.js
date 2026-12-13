import fs from "node:fs";
import path from "node:path";

const STATE = path.join(
  process.env.OPENCLAW_STATE_DIR || `${process.env.HOME}/.openclaw`,
  "task-warden",
  "handover-state.json",
);

const HANDOVER_BASE = "交接.md";

function load() {
  if (!fs.existsSync(STATE)) {
    return { dirty: {}, steersTurn: 0, steersSession: 0, session: "", turn: 0, failures: [] };
  }
  try {
    return JSON.parse(fs.readFileSync(STATE, "utf8"));
  } catch {
    return { dirty: {}, steersTurn: 0, steersSession: 0, session: "", turn: 0, failures: [] };
  }
}

function save(st) {
  fs.mkdirSync(path.dirname(STATE), { recursive: true });
  const tmp = `${STATE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(st, null, 2));
  fs.renameSync(tmp, STATE);
}

function envOn(name, fallback = "") {
  const v = process.env[name];
  if (v == null || v === "") return fallback;
  return v;
}

export function handoverPath(root) {
  return path.join(root, HANDOVER_BASE);
}

export function isHandoverFile(abs, root) {
  const base = path.basename(abs);
  if (base === HANDOVER_BASE) return true;
  return /^交接-\d{4}-\d{2}-\d{2}\.md$/.test(base);
}

function nonemptyHandover(root) {
  const p = handoverPath(root);
  if (!fs.existsSync(p)) return false;
  try {
    return fs.statSync(p).size > 0;
  } catch {
    return false;
  }
}

function handoverMtime(root) {
  const p = handoverPath(root);
  if (!fs.existsSync(p)) return 0;
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

export function markDirty(root, fileAbs) {
  const st = load();
  const slot = st.dirty[root] || { paths: [], at: 0 };
  if (!slot.paths.includes(fileAbs)) slot.paths.push(fileAbs);
  slot.at = Date.now();
  st.dirty[root] = slot;
  save(st);
  return slot;
}

export function markHandoverRead(root) {
  const st = load();
  st.readAt = st.readAt || {};
  st.readAt[root] = Date.now();
  save(st);
}

export function markHandoverWritten(root) {
  const st = load();
  delete st.dirty[root];
  st.writtenAt = st.writtenAt || {};
  st.writtenAt[root] = Date.now();
  save(st);
}

export function dirtySlot(root) {
  return load().dirty[root] || null;
}

/** Handover-gate B: next mutate denied until 交接.md is a real write after dirty. */
export function mutateDebtReason(root) {
  const slot = dirtySlot(root);
  if (!slot || !slot.paths.length) return null;
  const mt = handoverMtime(root);
  if (nonemptyHandover(root) && mt >= slot.at) return null;
  const p = handoverPath(root);
  return writeGateReason({ root, paths: slot.paths, handover: p });
}

export function writeGateReason({ root, paths, handover }) {
  return [
    "【交接写闸】这一根工程改过文件，却还没有成功写下交接。",
    `  工程根：${root}`,
    `  改过：${(paths || []).slice(0, 8).join(", ")}`,
    `  交接：${handover}`,
    "  补法（照抄）：warden_handover --note \"本轮改了什么 / 下一步是什么\"",
    "  （0 字节写入不算。模型自称写过了不算。）",
  ].join("\n");
}

export function steerText({ paths, handover }) {
  return [
    "【交接未写 · 回合不许空结束】",
    `这一轮改了：${(paths || []).slice(0, 8).join(", ")}`,
    `还没有更新：${handover}`,
    "照抄：warden_handover --note \"改了…；下一步…\"",
    "我把这条塞进下一轮，所以 break 不成立。不是建议。",
  ].join("\n");
}

/**
 * Handover-gate A. Caps from 10.1: 1/turn, 2/session. Kill switch re-read every time.
 * Do NOT steer on check-red (I60).
 */
export function maybeSteer({ root, sessionKey, inject }) {
  const whyOff = envOn("WARDEN_HANDOVER_STEER", "on");
  if (String(whyOff).toLowerCase() === "off") return { steered: false, why: "steer-off" };
  const slot = dirtySlot(root);
  if (!slot) return { steered: false, why: "clean" };
  const mt = handoverMtime(root);
  if (nonemptyHandover(root) && mt >= slot.at) return { steered: false, why: "handover-fresh" };
  const st = load();
  const maxTurn = Number(envOn("WARDEN_HANDOVER_STEER_MAX_TURN", "1"));
  const maxSession = Number(envOn("WARDEN_HANDOVER_STEER_MAX_SESSION", "2"));
  if (st.session !== sessionKey) {
    st.session = sessionKey;
    st.steersSession = 0;
    st.steersTurn = 0;
  }
  if (st.steersTurn >= maxTurn) return { steered: false, why: "turn-cap" };
  if (st.steersSession >= maxSession) return { steered: false, why: "session-cap" };
  const text = steerText({ paths: slot.paths, handover: handoverPath(root) });
  let steered = false;
  let why = "";
  try {
    if (typeof inject === "function") inject(text);
    steered = true;
    st.steersTurn += 1;
    st.steersSession += 1;
    save(st);
  } catch (err) {
    why = `steer-threw:${String(err.message || err).slice(0, 120)}`;
  }
  return { steered, why, text };
}

export function snapshotHandover(root) {
  const slot = dirtySlot(root);
  return {
    dirty: slot,
    handover: handoverPath(root),
    handoverBytes: nonemptyHandover(root) ? fs.statSync(handoverPath(root)).size : 0,
    debt: mutateDebtReason(root),
  };
}

export function writeHandover(root, note) {
  const body = String(note || "").trim();
  if (!body) return { ok: false, error: "0 字节写入不算。交接必须有内容。" };
  const p = handoverPath(root);
  const slot = dirtySlot(root);
  const text = [
    `# 交接`,
    ``,
    `更新：${new Date().toISOString()}`,
    ``,
    body,
    ``,
    slot?.paths?.length ? `本轮脏文件：\n${slot.paths.map((x) => `- ${x}`).join("\n")}` : "",
    ``,
  ].join("\n");
  fs.writeFileSync(p, text);
  markHandoverWritten(root);
  return { ok: true, path: p, bytes: Buffer.byteLength(text) };
}

export function failOpenLog(detail) {
  try {
    const st = load();
    st.failures = st.failures || [];
    st.failures.push({ at: Date.now(), detail: String(detail).slice(0, 400) });
    if (st.failures.length > 50) st.failures = st.failures.slice(-50);
    save(st);
  } catch {
    /* never throw */
  }
}
