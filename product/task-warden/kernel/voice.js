// 原话登记（只有宿主能写）+ 有效字符覆盖率 + AI 归属检测（治 L5 归属洗白 / R43）。
import { isSignificant, squash, sha256, clip } from "./util.js";

const SENT_SPLIT = /(?<=[。！？!?；;\n])/u;

/** 从对话历史里取助手说过的文本（用于判断用户原话里哪些段是逐字引自 AI）。 */
export function assistantTextFrom(messages, { maxMessages = 30, maxChars = 200000 } = {}) {
  if (!Array.isArray(messages)) return "";
  const out = [];
  let total = 0;
  for (let i = messages.length - 1; i >= 0 && out.length < maxMessages; i--) {
    const m = messages[i];
    if (!m || m.role !== "assistant") continue;
    const t = contentText(m.content);
    if (!t) continue;
    out.push(t);
    total += t.length;
    if (total > maxChars) break;
  }
  return out.join("\n");
}

export function contentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c) => (typeof c === "string" ? c : c?.text ?? "")).join(" ");
  if (content && typeof content.text === "string") return content.text;
  return "";
}

/** 当前用户消息文本：优先 currentUserMessage，其次 prompt。 */
export function userTextFromEvent(event) {
  const cum = event?.currentUserMessage;
  let t = "";
  if (typeof cum === "string") t = cum;
  else if (cum && typeof cum === "object") t = contentText(cum.content ?? cum.text ?? cum);
  if (!t && typeof event?.prompt === "string") t = event.prompt;
  return String(t || "").trim();
}

/** 用户原话中与 AI 先前输出逐字相同（去空白）的句段 → [[start,end]]。 */
export function aiSpans(text, assistantText) {
  if (!assistantText) return [];
  const hay = squash(assistantText);
  const spans = [];
  let pos = 0;
  for (const seg of String(text).split(SENT_SPLIT)) {
    const start = pos;
    pos += seg.length;
    const sig = [...seg].filter(isSignificant).length;
    if (sig < 8) continue;
    if (hay.includes(squash(seg).replace(/[。！？!?；;]+$/u, ""))) spans.push([start, pos]);
  }
  return spans;
}

export function significantIndexes(text) {
  const idx = [];
  const s = String(text);
  for (let i = 0; i < s.length; i++) if (isSignificant(s[i])) idx.push(i);
  return idx;
}

/** 覆盖情况：claims 的跨度并集是否覆盖全部有效字符；返回未覆盖的连续段。 */
export const MINOR_GAP_CHARS = 2;

export function coverage(voice, claims) {
  const text = voice.text;
  const covered = new Uint8Array(text.length);
  for (const c of claims) for (let i = Math.max(0, c.start); i < Math.min(text.length, c.end); i++) covered[i] = 1;
  const gaps = [];
  let cur = null;
  let sig = 0;
  let sigCovered = 0;
  for (let i = 0; i < text.length; i++) {
    const s = isSignificant(text[i]);
    if (s) sig++;
    if (s && covered[i]) sigCovered++;
    if (s && !covered[i]) {
      if (!cur) cur = { start: i, end: i + 1 };
      else cur.end = i + 1;
    } else if (s && covered[i] && cur) {
      gaps.push(cur);
      cur = null;
    }
  }
  if (cur) gaps.push(cur);
  const uncovered = sig - sigCovered;
  return {
    settled: sig === sigCovered,
    // 分层而非二极管：已认领了大部分、只漏 ≤2 个有效字（语气词/标点旁的残字）= 轻微缺口，只告警不拦截
    minor: sig !== sigCovered && sigCovered > 0 && uncovered <= MINOR_GAP_CHARS,
    uncovered,
    significant: sig,
    covered: sigCovered,
    gaps: gaps.map((g) => ({ ...g, text: clip(text.slice(g.start, g.end), 50) })),
  };
}



export function findQuote(text, quote) {
  const q = String(quote ?? "");
  if (!q.trim()) return [];
  const hits = [];
  let i = text.indexOf(q);
  while (i >= 0) {
    hits.push({ start: i, end: i + q.length, exact: true });
    i = text.indexOf(q, i + 1);
  }
  if (hits.length) return hits;
  // 空白不敏感匹配
  const map = [];
  let sq = "";
  for (let k = 0; k < text.length; k++) {
    if (/\s/.test(text[k])) continue;
    map.push(k);
    sq += text[k];
  }
  const qq = squash(q);
  if (!qq) return [];
  let j = sq.indexOf(qq);
  while (j >= 0) {
    hits.push({ start: map[j], end: map[j + qq.length - 1] + 1, exact: false });
    j = sq.indexOf(qq, j + 1);
  }
  return hits;
}

export function voiceSha(text) {
  return sha256(String(text));
}
