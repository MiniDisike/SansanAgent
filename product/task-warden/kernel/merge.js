// 行级 Myers diff + 逐 hunk 三方应用（FR-05 / FR-06）。冲突显式报告，不静默。
import { sha256 } from "./util.js";

export function splitLines(text) {
  if (!text) return [];
  return String(text).split(/(?<=\n)/);
}

/** Myers O(ND) 最短编辑脚本。返回 [{op:'eq'|'del'|'ins', a, b}]（a/b 为行下标）。 */
export function diffLines(a, b) {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const off = max + 1;
  let v = new Int32Array(2 * max + 3);
  const trace = [];
  let found = false;
  for (let d = 0; d <= max && !found; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) x = v[off + k + 1];
      else x = v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        found = true;
        break;
      }
    }
  }
  trace.push(v.slice());
  // 回溯
  const ops = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 2; d >= 0 && (x > 0 || y > 0); d--) {
    const vv = trace[d];
    const k = x - y;
    let prevK;
    if (k === -d || (k !== d && vv[off + k - 1] < vv[off + k + 1])) prevK = k + 1;
    else prevK = k - 1;
    const prevX = d === 0 ? 0 : vv[off + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ op: "eq", a: x - 1, b: y - 1 });
      x--;
      y--;
    }
    if (d === 0) break;
    if (x === prevX) ops.push({ op: "ins", a: x, b: y - 1 });
    else ops.push({ op: "del", a: x - 1, b: y });
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    ops.push({ op: "eq", a: x - 1, b: y - 1 });
    x--;
    y--;
  }
  return ops.reverse();
}



export function makeHunks(origText, workText, context = 3) {
  const a = splitLines(origText);
  const b = splitLines(workText);
  const ops = diffLines(a, b);
  const hunks = [];
  let i = 0;
  let ai = 0;
  while (i < ops.length) {
    if (ops[i].op === "eq") {
      ai = ops[i].a + 1;
      i++;
      continue;
    }
    const oldStart = ai;
    const oldLines = [];
    const newLines = [];
    while (i < ops.length && ops[i].op !== "eq") {
      if (ops[i].op === "del") {
        oldLines.push(a[ops[i].a]);
        ai = ops[i].a + 1;
      } else newLines.push(b[ops[i].b]);
      i++;
    }
    const before = a.slice(Math.max(0, oldStart - context), oldStart);
    const after = a.slice(oldStart + oldLines.length, oldStart + oldLines.length + context);
    const id = sha256(JSON.stringify([oldStart, oldLines, newLines])).slice(0, 10);
    hunks.push({ id, oldStart, oldLines, newLines, before, after });
  }
  return hunks;
}

function matchAt(cur, pos, seq) {
  if (pos < 0 || pos + seq.length > cur.length) return false;
  for (let i = 0; i < seq.length; i++) if (cur[pos + i] !== seq[i]) return false;
  return true;
}

function ctxMatch(cur, p, h, c) {
  const before = h.before.slice(Math.max(0, h.before.length - c));
  const after = h.after.slice(0, c);
  const bStart = p - before.length;
  // 文件头：前文不足时允许从 0 开始匹配其尾部
  const bOk = before.length === 0 || (bStart >= 0 ? matchAt(cur, bStart, before) : matchAt(cur, 0, before.slice(before.length - p)));
  const aPos = p + h.oldLines.length;
  const aOk = after.length === 0 || (aPos + after.length <= cur.length ? matchAt(cur, aPos, after) : matchAt(cur, aPos, after.slice(0, cur.length - aPos)));
  return bOk && aOk;
}

function locate(cur, h, expected) {
  // 模糊度：先要求完整上下文；找不到再降到紧邻 1 行上下文（插入型 hunk 至少 1 行）。
  const levels = [Math.max(h.before.length, h.after.length), 1];
  for (const c of levels) {
    const cands = [];
    for (let p = 0; p <= cur.length; p++) {
      if (!matchAt(cur, p, h.oldLines)) continue;
      if (ctxMatch(cur, p, h, c)) cands.push(p);
    }
    if (!cands.length) continue;
    cands.sort((x, y) => Math.abs(x - expected) - Math.abs(y - expected));
    if (cands.length > 1 && Math.abs(cands[0] - expected) === Math.abs(cands[1] - expected)) return { pos: -1, ambiguous: true };
    return { pos: cands[0], fuzz: c };
  }
  return { pos: -1 };
}



export function applyHunks(currentText, hunks, { skip = new Set(), file = "" } = {}) {
  const cur = splitLines(currentText);
  const placed = [];
  const conflicts = [];
  const skipped = [];
  let drift = 0;
  for (const h of hunks) {
    if (skip.has(h.id)) {
      skipped.push(h.id);
      continue;
    }
    const exp = h.oldStart + drift;
    const r = locate(cur, h, exp);
    if (r.pos < 0) {
      const lo = Math.max(0, exp - 2);
      conflicts.push({
        file,
        hunk: h.id,
        line: exp + 1,
        why: r.ambiguous ? "上下文在当前文件中出现多处，无法唯一定位" : "当前文件在该处已被改动（与验证时的基线不同）",
        ours: h.newLines.join(""),
        expected: h.oldLines.join(""),
        theirs: cur.slice(lo, lo + Math.max(h.oldLines.length + 4, 4)).join(""),
      });
      continue;
    }
    placed.push({ h, pos: r.pos });
    drift = r.pos - h.oldStart;
  }
  placed.sort((x, y) => x.pos - y.pos);
  for (let i = 1; i < placed.length; i++) {
    const prev = placed[i - 1];
    if (prev.pos + prev.h.oldLines.length > placed[i].pos) {
      conflicts.push({ file, hunk: placed[i].h.id, line: placed[i].pos + 1, why: "两个 hunk 在当前文件中重叠", ours: placed[i].h.newLines.join(""), expected: placed[i].h.oldLines.join(""), theirs: "" });
    }
  }
  if (conflicts.length) return { ok: false, text: null, applied: [], skipped, conflicts };
  const out = cur.slice();
  for (let i = placed.length - 1; i >= 0; i--) {
    const { h, pos } = placed[i];
    out.splice(pos, h.oldLines.length, ...h.newLines);
  }
  return { ok: true, text: out.join(""), applied: placed.map((p) => p.h.id), skipped, conflicts: [] };
}

/** 人类可读 unified diff（供确认门 / 对账单展示）。 */
export function renderHunk(h, file = "") {
  const head = "@@ " + file + " -" + (h.oldStart + 1) + "," + h.oldLines.length + " +" + h.newLines.length + " @@ [" + h.id + "]\n";
  const body = h.before.map((l) => " " + l).join("") + h.oldLines.map((l) => "-" + l).join("") + h.newLines.map((l) => "+" + l).join("") + h.after.map((l) => " " + l).join("");
  return head + body;
}
