// 行数守恒（并行局部封板）：确定/提交一个写单元时不改变整文件总行数，
// 保证全局行号（.numall）与其他并行窗口的行标锚点不漂移。
import path from "node:path";

export const PAD_MARK = "⟪sansan:pad⟫";

const FORM_JS = "// " + PAD_MARK;
const FORM_HASH = "# " + PAD_MARK;
const FORM_HTML = "<!-- " + PAD_MARK + " -->";
const FORM_CSS = "/* " + PAD_MARK + " */";
const FORM_SQL = "-- " + PAD_MARK;
const FORM_BAT = "REM " + PAD_MARK;
const FORM_PCT = "% " + PAD_MARK;

// [文件类型, 可用补行注释形式]：生成（conserveLines）与严格整行识别（isSystemPadLine）共用同一份表。
// 同一文件类型可能因为所在区块（.vue/.svelte 的 script/template/style、.php 的 <?php ?> 内外）
// 或语言（.m 的 Objective-C / MATLAB）而有多种合法形式；生成时按上下文选择，识别时全部接受。
const STYLES = [
  [/\.(m|c)?[jt]sx?$|\.(c|h|cc|cpp|cxx|hpp|hh|hxx|cs|java|kt|kts|go|rs|swift|scala|dart|shader|glsl|hlsl|wgsl|proto|jsonc)$/i, [FORM_JS]],
  [/\.(py|pyw|pyi|sh|bash|zsh|ps1|psm1|rb|pl|pm|r|yaml|yml|toml|ini|cfg|conf|mk|cmake|dockerfile|gitignore|hcl|tf|tfvars|properties|env)$|(^|\/)(makefile|dockerfile|\.env(\..*)?)$/i, [FORM_HASH]],
  [/\.(html?|xml|svg|xaml|md|markdown|mdx)$/i, [FORM_HTML]],
  [/\.(css|scss|less)$/i, [FORM_CSS]],
  [/\.(sql|lua|hs|elm|ada)$/i, [FORM_SQL]],
  [/\.(bat|cmd)$/i, [FORM_BAT]],
  [/\.(tex)$/i, [FORM_PCT]],
];

const DYNAMIC_FORMS = {
  ".vue": [FORM_JS, FORM_HTML, FORM_CSS],
  ".svelte": [FORM_JS, FORM_HTML, FORM_CSS],
  ".php": [FORM_JS, FORM_HTML],
  ".m": [FORM_JS, FORM_PCT],
};

const ALL_FORMS = [...new Set([...STYLES.flatMap(([, forms]) => forms), ...Object.values(DYNAMIC_FORMS).flat()])];

function fileData(file) {
  const f = String(file || "").replace(/\\/g, "/");
  return { f, ext: path.extname(f).toLowerCase(), base: path.basename(f).toLowerCase() };
}

function matchingForms(file) {
  const { f, ext, base } = fileData(file);
  if (DYNAMIC_FORMS[ext]) return DYNAMIC_FORMS[ext].slice();
  const out = [];
  for (const [re, forms] of STYLES) if (re.test(f) || re.test(base)) for (const form of forms) if (!out.includes(form)) out.push(form);
  return out;
}

function contextSource(context) {
  if (!context) return null;
  if (typeof context === "string") return context;
  if (typeof context.source === "string") return context.source;
  if (typeof context.draft === "string") return context.draft;
  return null;
}

function contextOffset(context, source) {
  if (context && typeof context === "object" && Number.isFinite(Number(context.offset))) return Math.max(0, Math.min(source.length, Number(context.offset)));
  return 0;
}

function htmlRegionAt(source, offset) {
  const re = /<(script|style|template)\b[^>]*>|<\/(script|style|template)\s*>/gi;
  const ranges = [];
  let open = null;
  let m;
  while ((m = re.exec(source))) {
    const isClose = m[0][1] === "/";
    const tag = String((isClose ? m[2] : m[1]) || "").toLowerCase();
    if (isClose) {
      if (open && open.tag === tag) {
        ranges.push({ tag, start: open.index, end: m.index + m[0].length });
        open = null;
      }
    } else if (!open) {
      open = { tag, index: m.index };
    }
  }
  if (open) ranges.push({ tag: open.tag, start: open.index, end: source.length });
  for (const r of ranges) if (offset >= r.start && offset <= r.end) return r.tag;
  return "template";
}

function inPhpBlock(source, offset) {
  const before = source.slice(0, offset);
  const lastOpen = before.lastIndexOf("<?php");
  const lastShortOpen = before.lastIndexOf("<?=");
  const open = Math.max(lastOpen, lastShortOpen);
  if (open < 0) return false;
  const close = before.lastIndexOf("?>");
  return close < open;
}

function looksLikeMatlab(source) {
  if (/@interface|@implementation|@end\b|#import\b|#include\b|^\s*[-+]\s*\(/m.test(source)) return false;
  return /^\s*function\b/m.test(source) && /\bend\b/.test(source);
}

function pickForm(file, context) {
  const { ext } = fileData(file);
  const forms = matchingForms(file);
  if (!forms.length) return null;
  const source = contextSource(context);
  const offset = source ? contextOffset(context, source) : 0;
  if (ext === ".vue" || ext === ".svelte") {
    if (source) {
      const tag = htmlRegionAt(source, offset);
      if (tag === "script") return FORM_JS;
      if (tag === "style") return FORM_CSS;
      if (tag === "template") {
        // 只有确实像模板（HTML 标签）时才用 HTML 注释；否则可能是缺 <script> 包裹的纯 JS 片段。
        if (/<[a-zA-Z][\s\S]*>/.test(source) && !/\bfunction\b|\bconst\b|\blet\b|\bvar\b|=>/.test(source)) return FORM_HTML;
        return FORM_JS;
      }
    }
    if (context && typeof context === "object" && context.region === "template") return FORM_HTML;
    if (context && typeof context === "object" && context.region === "style") return FORM_CSS;
    if (context && typeof context === "object" && context.region === "script") return FORM_JS;
    if (source && /<template\b/i.test(source)) return FORM_HTML;
    return FORM_JS;
  }
  if (ext === ".php") {
    if (source) return inPhpBlock(source, offset) ? FORM_JS : (/^\s*</.test(source) || /<[a-zA-Z][\s\S]*>/.test(source) ? FORM_HTML : FORM_JS);
    if (context && typeof context === "object" && context.region === "php") return FORM_JS;
    return FORM_JS;
  }
  if (ext === ".m") {
    if (source && looksLikeMatlab(source)) return FORM_PCT;
    return FORM_JS;
  }
  return forms[0];
}

/** 该文件类型的占位行生成器；返回 null 表示该格式不能安全插注释（如 JSON）。 */
export function padStyle(file, context = null) {
  const form = pickForm(file, context);
  if (!form) return null;
  return (indent = "") => (indent || "") + form;
}

/** 该文件类型对应的系统补行整行形式；未知格式返回空数组。 */
export function padForms(file) {
  return matchingForms(file);
}



export function isSystemPadLine(line, file) {
  const text = String(line).replace(/\r$/, "").trim();
  const forms = matchingForms(file);
  const list = forms.length ? forms : ALL_FORMS;
  return list.includes(text);
}

export function countLines(text) {
  return String(text).split("\n").length;
}

export function isPadLine(line) {
  return String(line).includes(PAD_MARK);
}



export function conserveLines(draft, budget, file, context = null) {
  let ls = String(draft).split("\n");
  let insertedIndices = [];
  if (ls.length > budget) {
    const keep = [];
    let excess = ls.length - budget;
    for (let i = ls.length - 1; i >= 0; i--) {
      if (excess > 0 && isPadLine(ls[i])) {
        excess--;
        continue;
      }
      keep.unshift(ls[i]);
    }
    ls = keep;
    if (ls.length > budget) return { ok: false, code: "LINE_BUDGET_EXCEEDED", over: ls.length - budget, budget, lines: ls.length, insertedIndices: [] };
  }
  if (ls.length < budget) {
    const style = padStyle(file, context);
    if (!style) return { ok: false, code: "LINE_PAD_UNSUPPORTED", short: budget - ls.length, budget, lines: ls.length, insertedIndices: [] };
    // 占位行插在块闭合行（} ] ) 或闭合标签）之前，缩进跟随块内最后一行非空内容
    const closing = ls.length > 1 && /^\s*(<\/[\w:-]+>|[}\])]+[;,)]*|end|fi|done|esac|#endregion)\s*$/.test(ls[ls.length - 1]) ? ls.pop() : null;
    const lastNonEmpty = [...ls].reverse().find((l) => l.trim() && !isPadLine(l)) || "";
    const indent = (/^\s*/.exec(lastNonEmpty) || [""])[0];
    while (ls.length + (closing != null ? 1 : 0) < budget) {
      insertedIndices.push(ls.length);
      ls.push(style(indent));
    }
    if (closing != null) ls.push(closing);
  }
  return { ok: true, text: ls.join("\n"), padded: ls.filter(isPadLine).length, insertedIndices, budget };
}
