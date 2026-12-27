'use strict';

const fs = require('fs');
const path = require('path');

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  fs.writeFileSync(tmp, data);
  try {
    fs.renameSync(tmp, file);
  } catch (_) {
    fs.rmSync(file, { force: true });
    fs.renameSync(tmp, file);
  }
}

function writeJson(file, obj) {
  writeAtomic(file, JSON.stringify(obj, null, 2));
}

function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

function insideRoot(root, rel) {
  const clean = toPosix(String(rel || '')).replace(/^\/+/, '');
  if (!clean || clean.split('/').some((s) => s === '..')) return null;
  const abs = path.resolve(root, clean);
  const relBack = path.relative(path.resolve(root), abs);
  if (!relBack || relBack.startsWith('..') || path.isAbsolute(relBack)) return null;
  return { abs, rel: toPosix(relBack) };
}

function isUnder(abs, base) {
  if (!base) return false;
  const a = path.resolve(abs).toLowerCase();
  const b = path.resolve(base).toLowerCase();
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}

function moveAny(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
  } catch (err) {
    if (err && err.code !== 'EXDEV' && err.code !== 'EPERM') throw err;
    fs.cpSync(from, to, { recursive: true });
    fs.rmSync(from, { recursive: true, force: true });
  }
}

function freeName(target) {
  if (!fs.existsSync(target)) return target;
  const dir = path.dirname(target);
  const ext = path.extname(target);
  const base = path.basename(target, ext);
  for (let i = 2; i < 1000; i += 1) {
    const next = path.join(dir, base + ' (' + i + ')' + ext);
    if (!fs.existsSync(next)) return next;
  }
  return path.join(dir, base + '-' + Date.now().toString(36) + ext);
}

function stamp(d) {
  const t = d instanceof Date ? d : new Date();
  const p = (n) => String(n).padStart(2, '0');
  return t.getFullYear() + p(t.getMonth() + 1) + p(t.getDate()) + '-' + p(t.getHours()) + p(t.getMinutes()) + p(t.getSeconds());
}

module.exports = { readJson, writeAtomic, writeJson, toPosix, insideRoot, isUnder, moveAny, freeName, stamp };
