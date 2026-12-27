'use strict';

const { syntaxOf } = require('./lang');
const { markerRe } = require('./block-ids');

function scan(text, file) {
  const syn = syntaxOf(file);
  const src = String(text == null ? '' : text);
  const spans = [];
  if (!syn) return spans;
  const triple = syn.line === '#';
  let i = 0;
  let line = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (triple && (src.startsWith('"""', i) || src.startsWith("'''", i))) {
      const q = src.slice(i, i + 3);
      const end = src.indexOf(q, i + 3);
      const stop = end < 0 ? n : end + 3;
      for (let k = i; k < stop; k += 1) if (src[k] === '\n') line += 1;
      i = stop;
      continue;
    }
    if (syn.strings.includes(ch)) {
      let k = i + 1;
      while (k < n && src[k] !== ch) {
        if (src[k] === '\\') k += 1;
        else if (src[k] === '\n' && ch !== '`') break;
        k += 1;
      }
      for (let j = i + 1; j < Math.min(k, n); j += 1) if (src[j] === '\n') line += 1;
      i = k < n && src[k] === ch ? k + 1 : k;
      continue;
    }
    if (syn.line && src.startsWith(syn.line, i) && !(syn.line === '//' && src[i - 1] === ':')) {
      let k = src.indexOf('\n', i);
      if (k < 0) k = n;
      const raw = src.slice(i, k).replace(/\r$/, '');
      spans.push({ start: i, end: i + raw.length, line, endLine: line, raw, text: raw.slice(syn.line.length).trim(), form: 'line' });
      i = k;
      continue;
    }
    if (syn.block && src.startsWith(syn.block[0], i)) {
      const end = src.indexOf(syn.block[1], i + syn.block[0].length);
      const stop = end < 0 ? n : end + syn.block[1].length;
      const raw = src.slice(i, stop);
      const startLine = line;
      for (let k = i; k < stop; k += 1) if (src[k] === '\n') line += 1;
      spans.push({ start: i, end: stop, line: startLine, endLine: line, raw, text: raw.slice(syn.block[0].length, end < 0 ? undefined : -syn.block[1].length).trim(), form: 'block' });
      i = stop;
      continue;
    }
    i += 1;
  }
  return spans;
}

function isMarker(raw, file) {
  return markerRe(file).test(raw.trim());
}

function notes(text, file) {
  return scan(text, file)
    .filter((s) => !isMarker(s.raw, file))
    .map((s) => ({ line: s.line + 1, endLine: s.endLine + 1, text: s.text, form: s.form }));
}

function project(text, file) {
  const src = String(text == null ? '' : text);
  const spans = scan(src, file).filter((s) => !isMarker(s.raw, file));
  if (!spans.length) return src;
  let out = '';
  let at = 0;
  for (const s of spans) {
    out += src.slice(at, s.start);
    out += s.raw.replace(/[^\n]/g, '');
    at = s.end;
  }
  out += src.slice(at);
  return out
    .split('\n')
    .map((l) => l.replace(/[ \t]+(\r?)$/, '$1'))
    .join('\n');
}

function strip(text, file) {
  const src = String(text == null ? '' : text);
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const spans = scan(src, file).filter((s) => !isMarker(s.raw, file));
  if (!spans.length) return { text: src, removed: 0 };
  const commentOnly = new Set();
  const lines = src.split(/\r?\n/);
  const projected = project(src, file).split(/\r?\n/);
  projected.forEach((l, i) => {
    if (!l.trim() && lines[i].trim()) commentOnly.add(i);
  });
  const kept = projected.filter((_, i) => !commentOnly.has(i));
  return { text: kept.join(eol), removed: spans.length };
}

module.exports = { scan, notes, project, strip };
