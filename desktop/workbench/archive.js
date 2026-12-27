'use strict';

const fs = require('fs');
const path = require('path');
const { readJson, writeJson, writeAtomic, insideRoot, moveAny, freeName, stamp, toPosix } = require('./fsx');
const annotations = require('./annotations');

const ARCHIVE_NAME = '.sansan-archive';
const CATEGORIES = ['annotations', 'block-history', 'blocks', 'notes', 'production-docs', 'replaced'];
const MOVABLE = ['notes', 'production-docs'];

function createArchive(root, options) {
  const opts = options || {};
  const dir = opts.archiveDir || path.join(root, ARCHIVE_NAME);
  const manifestFile = path.join(dir, 'manifest.json');
  const now = typeof opts.now === 'function' ? opts.now : () => new Date().toISOString();

  function ensure() {
    for (const c of CATEGORIES) fs.mkdirSync(path.join(dir, c), { recursive: true });
    if (!fs.existsSync(manifestFile)) writeJson(manifestFile, { version: 1, project: path.basename(root), createdAt: now(), items: [] });
    return dir;
  }

  function manifest() {
    const m = readJson(manifestFile, null);
    return m && Array.isArray(m.items) ? m : { version: 1, project: path.basename(root), createdAt: now(), items: [] };
  }

  function record(item) {
    ensure();
    const m = manifest();
    m.items.push(Object.assign({ at: now() }, item));
    writeJson(manifestFile, m);
  }

  function walk(base, prefix, out) {
    let entries = [];
    try {
      entries = fs.readdirSync(base, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const e of entries) {
      const abs = path.join(base, e.name);
      const rel = prefix ? prefix + '/' + e.name : e.name;
      if (e.isDirectory()) walk(abs, rel, out);
      else if (e.isFile()) {
        let st = null;
        try {
          st = fs.statSync(abs);
        } catch (_) {
          continue;
        }
        out.push({ rel, size: st.size, mtime: st.mtimeMs });
      }
    }
  }

  function list() {
    const items = manifest().items;
    const origin = new Map();
    for (const it of items) if (it.to && it.from && !it.restored) origin.set(it.to, it.from);
    const groups = CATEGORIES.map((cat) => {
      const files = [];
      walk(path.join(dir, cat), '', files);
      return { cat, files: files.map((f) => Object.assign(f, { path: cat + '/' + f.rel, origin: origin.get(cat + '/' + f.rel) || '' })) };
    });
    return { dir, exists: fs.existsSync(dir), groups, total: groups.reduce((s, g) => s + g.files.length, 0) };
  }

  function moveIn(rel, cat) {
    if (!MOVABLE.includes(cat)) throw Object.assign(new Error('只能移入 notes 或 production-docs'), { status: 400 });
    const hit = insideRoot(root, rel);
    if (!hit || !fs.existsSync(hit.abs)) throw Object.assign(new Error('文件不存在：' + rel), { status: 404 });
    if (hit.rel === ARCHIVE_NAME || hit.rel.startsWith(ARCHIVE_NAME + '/')) throw Object.assign(new Error('已在归档内'), { status: 400 });
    ensure();
    const target = freeName(path.join(dir, cat, hit.rel));
    moveAny(hit.abs, target);
    const to = toPosix(path.relative(dir, target));
    record({ kind: 'move', from: hit.rel, to });
    return { from: hit.rel, to };
  }

  function restore(archived) {
    const clean = toPosix(String(archived || ''));
    const m = manifest();
    const item = [...m.items].reverse().find((it) => it.to === clean && it.from && !it.restored);
    if (!item) throw Object.assign(new Error('没有原位置记录'), { status: 404 });
    const src = insideRoot(dir, clean);
    const dest = insideRoot(root, item.from);
    if (!src || !dest || !fs.existsSync(src.abs)) throw Object.assign(new Error('归档文件不存在'), { status: 404 });
    const target = freeName(dest.abs);
    moveAny(src.abs, target);
    item.restored = now();
    writeJson(manifestFile, m);
    return { from: clean, to: toPosix(path.relative(root, target)) };
  }

  function extractAnnotations(rel) {
    const hit = insideRoot(root, rel);
    if (!hit || !fs.existsSync(hit.abs)) throw Object.assign(new Error('文件不存在：' + rel), { status: 404 });
    const text = fs.readFileSync(hit.abs, 'utf8');
    const list = annotations.notes(text, hit.rel);
    ensure();
    const base = path.join(dir, 'annotations', hit.rel);
    writeJson(base + '.notes.json', { file: hit.rel, at: now(), count: list.length, notes: list });
    const md = ['# ' + hit.rel, ''].concat(list.map((n) => '- L' + n.line + (n.endLine !== n.line ? '-' + n.endLine : '') + ' ' + n.text.replace(/\n/g, ' '))).join('\n') + '\n';
    writeAtomic(base + '.notes.md', md);
    record({ kind: 'annotations', from: hit.rel, to: 'annotations/' + hit.rel + '.notes.json', count: list.length });
    return { file: hit.rel, count: list.length, to: 'annotations/' + hit.rel + '.notes.json' };
  }

  function stripAnnotations(rel) {
    const hit = insideRoot(root, rel);
    if (!hit || !fs.existsSync(hit.abs)) throw Object.assign(new Error('文件不存在：' + rel), { status: 404 });
    const extracted = extractAnnotations(hit.rel);
    const text = fs.readFileSync(hit.abs, 'utf8');
    const res = annotations.strip(text, hit.rel);
    if (!res.removed) return Object.assign(extracted, { removed: 0 });
    const copy = path.join(dir, 'replaced', hit.rel + '.' + stamp() + '.orig');
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.writeFileSync(copy, text);
    writeAtomic(hit.abs, res.text);
    record({ kind: 'strip', from: hit.rel, to: toPosix(path.relative(dir, copy)), count: res.removed });
    return Object.assign(extracted, { removed: res.removed, original: toPosix(path.relative(dir, copy)) });
  }

  function read(archived) {
    const src = insideRoot(dir, archived);
    if (!src || !fs.existsSync(src.abs)) throw Object.assign(new Error('归档文件不存在'), { status: 404 });
    const st = fs.statSync(src.abs);
    if (st.size > 4 * 1024 * 1024) throw Object.assign(new Error('文件过大'), { status: 413 });
    return { path: src.rel, text: fs.readFileSync(src.abs, 'utf8') };
  }

  function moveOut(destDir) {
    if (!fs.existsSync(dir)) throw Object.assign(new Error('还没有归档'), { status: 404 });
    const dest = path.resolve(String(destDir || ''));
    if (!destDir || !fs.existsSync(dest)) throw Object.assign(new Error('目标文件夹不存在'), { status: 400 });
    const target = freeName(path.join(dest, path.basename(root) + '-sansan-archive'));
    moveAny(dir, target);
    return { to: target };
  }

  return { dir, ensure, list, moveIn, restore, extractAnnotations, stripAnnotations, read, moveOut, manifest };
}

module.exports = { createArchive, ARCHIVE_NAME, CATEGORIES, MOVABLE };
