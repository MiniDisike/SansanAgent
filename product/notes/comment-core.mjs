const BASE_MARK = "@sansan-base";
const ALERT_MARK = "@sansan-alert";

export function emptyRecord() {
  return {
    policy: { base: "allow", work: "allow", alert: "allow" },
    roundOpen: false,
    human: { base: [], alert: [] },
    own: [],
  };
}

export function normalizeRecord(raw) {
  const base = emptyRecord();
  const src = raw && typeof raw === "object" ? raw : {};
  const policy = src.policy && typeof src.policy === "object" ? src.policy : {};
  for (const kind of ["base", "work", "alert"]) {
    base.policy[kind] = policy[kind] === "allow" ? "allow" : policy[kind] === "forbid" ? "forbid" : base.policy[kind];
  }
  base.roundOpen = src.roundOpen === true;
  const human = src.human && typeof src.human === "object" ? src.human : {};
  base.human.base = Array.isArray(human.base) ? human.base.map(String) : [];
  base.human.alert = Array.isArray(human.alert) ? human.alert.map(String) : [];
  base.own = Array.isArray(src.own)
    ? src.own
        .filter((item) => item && typeof item.text === "string" && typeof item.agent === "string")
        .map((item) => ({ agent: item.agent, text: item.text }))
    : [];
  return base;
}

export function closeRound(record) {
  const next = normalizeRecord(record);
  return {
    policy: next.policy,
    roundOpen: false,
    human: next.human,
    own: [],
  };
}

function advance(state, ch) {
  if (ch === "\n") {
    state.line += 1;
    state.col = 0;
    return;
  }
  state.col += 1;
}

function spanOf(raw, startLine, endLine, startCol, endCol, form) {
  let body;
  if (form === "line") body = raw.slice(2).trim();
  else if (form === "hash") body = raw.slice(1).trim();
  else if (form === "html") body = raw.slice(4, raw.endsWith("-->") ? -3 : undefined).trim();
  else body = raw.slice(2, raw.endsWith("*/") ? -2 : undefined).trim();
  return { raw, body, startLine, endLine, startCol, endCol, form };
}

function languageOf(fileName) {
  const name = fileName == null || fileName === "" ? ".ts" : String(fileName);
  const base = name.replace(/\\/g, "/").split("/").pop().toLowerCase();
  if (base.endsWith(".py") || base.endsWith(".pyw")) return "python";
  if (base.endsWith(".html") || base.endsWith(".xml") || base.endsWith(".svg")) return "markup";
  return "code";
}

function scanCode(src) {
  const spans = [];
  const state = { line: 1, col: 0 };
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      i += 1;
      advance(state, ch);
      while (i < src.length) {
        const cur = src[i];
        i += 1;
        advance(state, cur);
        if (cur === "\\") {
          if (i < src.length) {
            advance(state, src[i]);
            i += 1;
          }
          continue;
        }
        if (cur === quote) break;
      }
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      const startLine = state.line;
      const startCol = state.col;
      const from = i;
      i += 2;
      advance(state, "/");
      advance(state, "/");
      while (i < src.length && src[i] !== "\n") {
        advance(state, src[i]);
        i += 1;
      }
      spans.push(spanOf(src.slice(from, i), startLine, state.line, startCol, state.col, "line"));
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const startLine = state.line;
      const startCol = state.col;
      const from = i;
      i += 2;
      advance(state, "/");
      advance(state, "*");
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        advance(state, src[i]);
        i += 1;
      }
      if (i < src.length) {
        advance(state, src[i]);
        advance(state, src[i + 1]);
        i += 2;
      }
      spans.push(spanOf(src.slice(from, i), startLine, state.line, startCol, state.col, "block"));
      continue;
    }
    advance(state, ch);
    i += 1;
  }
  return spans;
}

function pythonStringEnd(src, i) {
  const two = src.slice(i, i + 2).toLowerCase();
  const one = src.slice(i, i + 1).toLowerCase();
  let prefix = 0;
  if ((two === "fr" || two === "rf" || two === "br" || two === "rb") && (src[i + 2] === '"' || src[i + 2] === "'")) {
    if (i > 0 && /[A-Za-z0-9_]/.test(src[i - 1])) return -1;
    prefix = 2;
  } else if ((one === "r" || one === "u" || one === "f" || one === "b") && (src[i + 1] === '"' || src[i + 1] === "'")) {
    if (i > 0 && /[A-Za-z0-9_]/.test(src[i - 1])) return -1;
    prefix = 1;
  }
  const quoteAt = i + prefix;
  const quote = src[quoteAt];
  if (quote !== '"' && quote !== "'") return -1;
  const triple = src[quoteAt + 1] === quote && src[quoteAt + 2] === quote;
  let j = triple ? quoteAt + 3 : quoteAt + 1;
  while (j < src.length) {
    if (src[j] === "\\") {
      j += j + 1 < src.length ? 2 : 1;
      continue;
    }
    if (!triple && src[j] === "\n") return j;
    if (triple && src[j] === quote && src[j + 1] === quote && src[j + 2] === quote) return j + 3;
    if (!triple && src[j] === quote) return j + 1;
    j += 1;
  }
  return src.length;
}

function scanPython(src) {
  const spans = [];
  const state = { line: 1, col: 0 };
  let i = 0;
  while (i < src.length) {
    const end = pythonStringEnd(src, i);
    if (end > i) {
      while (i < end) {
        advance(state, src[i]);
        i += 1;
      }
      continue;
    }
    if (src[i] === "#") {
      const startLine = state.line;
      const startCol = state.col;
      const from = i;
      while (i < src.length && src[i] !== "\n") {
        advance(state, src[i]);
        i += 1;
      }
      spans.push(spanOf(src.slice(from, i), startLine, state.line, startCol, state.col, "hash"));
      continue;
    }
    advance(state, src[i]);
    i += 1;
  }
  return spans;
}

function scanMarkup(src) {
  const spans = [];
  const state = { line: 1, col: 0 };
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      advance(state, ch);
      while (i < src.length) {
        const cur = src[i];
        i += 1;
        advance(state, cur);
        if (cur === quote) break;
      }
      continue;
    }
    if (ch === "<" && src.startsWith("<!--", i)) {
      const startLine = state.line;
      const startCol = state.col;
      const from = i;
      i += 4;
      advance(state, "<");
      advance(state, "!");
      advance(state, "-");
      advance(state, "-");
      while (i < src.length && !src.startsWith("-->", i)) {
        advance(state, src[i]);
        i += 1;
      }
      if (i < src.length) {
        advance(state, "-");
        advance(state, "-");
        advance(state, ">");
        i += 3;
      }
      spans.push(spanOf(src.slice(from, i), startLine, state.line, startCol, state.col, "html"));
      continue;
    }
    advance(state, ch);
    i += 1;
  }
  return spans;
}

function scanComments(text, fileName) {
  const src = String(text).replace(/\r\n/g, "\n");
  const language = languageOf(fileName);
  if (language === "python") return scanPython(src);
  if (language === "markup") return scanMarkup(src);
  return scanCode(src);
}

function classify(span, record) {
  if (span.raw.includes(BASE_MARK) && record.human.base.some((sentence) => sentence && span.body.includes(sentence))) {
    return "base";
  }
  if (span.raw.includes(ALERT_MARK) && record.human.alert.some((sentence) => sentence && span.body.includes(sentence))) {
    return "alert";
  }
  return "work";
}

function policyOf(record, kind) {
  return record.policy[kind] === "allow" ? "allow" : "forbid";
}

function stateWord(record, kind) {
  return policyOf(record, kind) === "allow" ? "允许" : "禁止";
}

function visibleSpan(span, record, agent) {
  const own = span.kind === "work" && record.roundOpen && record.own.some((item) => item.agent === agent && item.text === span.body);
  const visible = policyOf(record, span.kind) === "allow" || own;
  return { ...span, own, visible };
}

function preamble(record, spans) {
  const ownLines = spans.filter((span) => span.own && span.visible).map((span) => span.startLine);
  const ownText = ownLines.length ? ownLines.join("、") : "无";
  const tail = (kind) => (stateWord(record, kind) === "禁止" ? "禁止时该种的全部行都不在下面的投影里。" : "允许时该种的全部行都在下面的投影里。");
  return [
    "SANSAN-NOTES",
    "下面是人类文档的读投影。每一行以 L行号| 开头，行号是人类文档里的行号。禁止阅读的注释行没有放进这段文字。",
    "三种注释各有一个开关。开关管这一份文件里该种的全部。",
    `基础注释：人类命令。软件只把账本里登记过的 @sansan-base 认作基础注释。你写下的 // 或 /* */ 会归到施工注释，写上 @sansan-base 也不会变成人类命令。当前：${stateWord(record, "base")}。${tail("base")}`,
    `施工注释：注释符号 // 和 /* */ 一律归入这一类，包括不遵守约定仍然写下的注释。当前：${stateWord(record, "work")}。${tail("work")}你本轮自己写下的施工注释，在本轮结束前仍会返回；本轮结束后服从这个开关。本轮仍返回的行：${ownText}。`,
    `强提醒：账本里登记过的 @sansan-alert。当前：${stateWord(record, "alert")}。${tail("alert")}`,
  ].join("\n");
}

export function classifyText(text, record, fileName) {
  const safe = normalizeRecord(record);
  return scanComments(text, fileName).map((span) => ({ ...span, kind: classify(span, safe) }));
}

export function projectText(text, record, agent, fileName) {
  const safe = normalizeRecord(record);
  const src = String(text).replace(/\r\n/g, "\n");
  const spans = scanComments(src, fileName).map((span) => visibleSpan({ ...span, kind: classify(span, safe) }, safe, agent || ""));
  const hidden = spans.filter((span) => !span.visible);
  const lines = src.split("\n");
  const out = [];
  for (let index = 0; index < lines.length; index += 1) {
    const lineNo = index + 1;
    let line = lines[index];
    const cuts = [];
    for (const span of hidden) {
      if (span.endLine < lineNo || span.startLine > lineNo) continue;
      const from = span.startLine === lineNo ? span.startCol : 0;
      const to = span.endLine === lineNo ? span.endCol : line.length;
      cuts.push({ from, to });
    }
    cuts.sort((a, b) => b.from - a.from);
    for (const cut of cuts) line = line.slice(0, cut.from) + line.slice(cut.to);
    if (cuts.length && line.trim() === "") continue;
    out.push(`L${lineNo}|${line}`);
  }
  return `${preamble(safe, spans)}\n${out.join("\n")}\n`;
}

export function ledgerForAgent(record) {
  const safe = normalizeRecord(record);
  return [
    "SANSAN-NOTES",
    "这是注释账本。账本里的句子不会通过读工具返回。",
    `基础注释：${stateWord(safe, "base")}。登记 ${safe.human.base.length} 条。人类命令，记号 @sansan-base。`,
    `施工注释：${stateWord(safe, "work")}。本轮未结束：${safe.roundOpen ? "是" : "否"}。本轮自己写的条数：${safe.own.length}。普通 // 和 /* */ 都归这一类。`,
    `强提醒：${stateWord(safe, "alert")}。登记 ${safe.human.alert.length} 条。记号 @sansan-alert。`,
  ].join("\n");
}

export function ownFromDiff(before, after, record, agent, fileName) {
  const safe = normalizeRecord(record);
  if (!safe.roundOpen) return [];
  const prev = new Set(scanComments(before, fileName).map((span) => span.body));
  const added = [];
  for (const span of scanComments(after, fileName)) {
    if (prev.has(span.body)) continue;
    if (classify(span, safe) !== "work") continue;
    if (safe.own.some((item) => item.agent === agent && item.text === span.body)) continue;
    added.push({ agent, text: span.body });
  }
  return added;
}

export function stripProjectionText(text) {
  const src = String(text);
  const normalized = src.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  if (!lines.some((line) => /^L\d+\|/.test(line))) return src;
  const kept = [];
  for (const line of lines) {
    if (line === "SANSAN-NOTES") continue;
    if (line.startsWith("下面是人类文档的读投影")) continue;
    if (line.startsWith("三种注释各有一个开关")) continue;
    if (line.startsWith("基础注释：")) continue;
    if (line.startsWith("施工注释：")) continue;
    if (line.startsWith("强提醒：")) continue;
    const marked = /^L\d+\|(.*)$/.exec(line);
    kept.push(marked ? marked[1] : line);
  }
  return kept.join("\n");
}

function sentencesOf(body, mark) {
  const lines = String(body).split("\n").map((line) => line.trim()).filter((line) => line !== "");
  const found = [];
  const marked = lines.some((line) => line === mark || line.startsWith(mark + " "));
  if (!marked) return found;
  for (const line of lines) {
    if (line === mark) continue;
    if (line.startsWith(mark + " ")) {
      const sentence = line.slice(mark.length).trim();
      if (sentence && !found.includes(sentence)) found.push(sentence);
      continue;
    }
    if (!line.startsWith("@sansan-") && !found.includes(line)) found.push(line);
  }
  return found;
}

export function seedLedgerFromSource(text, record, fileName) {
  const next = normalizeRecord(record);
  const spans = scanComments(text, fileName);
  if (next.human.base.length === 0) {
    const found = [];
    for (const span of spans) {
      if (!span.raw.includes(BASE_MARK)) continue;
      for (const sentence of sentencesOf(span.body, BASE_MARK)) {
        if (!found.includes(sentence)) found.push(sentence);
      }
    }
    next.human.base = found;
  }
  if (next.human.alert.length === 0) {
    const found = [];
    for (const span of spans) {
      if (!span.raw.includes(ALERT_MARK)) continue;
      for (const sentence of sentencesOf(span.body, ALERT_MARK)) {
        if (!found.includes(sentence)) found.push(sentence);
      }
    }
    next.human.alert = found;
  }
  return next;
}
