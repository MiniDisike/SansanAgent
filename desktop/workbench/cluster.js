'use strict';

const fs = require('fs');
const path = require('path');
const { toPosix } = require('./fsx');
const { ARCHIVE_NAME } = require('./archive');

const IGNORE = new Set(['node_modules', '.git', '.svn', '.hg', 'dist', 'build', 'out', 'release', 'cache', '.cache', '.next', '.nuxt', 'coverage', 'target', '__pycache__', '.venv', 'venv', '.idea', '.vs', '.gradle', 'bin', 'obj', '.turbo', '.parcel-cache']);
const SOURCE = new Set(['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'mts', 'cts', 'vue', 'svelte', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'java', 'kt', 'go', 'rs', 'swift', 'py', 'rb', 'php', 'lua', 'dart', 'scala', 'sh', 'ps1', 'sql', 'html', 'htm', 'css', 'scss', 'less', 'glsl', 'hlsl', 'zig']);
const CONFIG = new Set(['json', 'jsonc', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'env', 'lock', 'xml', 'plist', 'gradle', 'properties', 'editorconfig', 'gitignore', 'gitattributes', 'npmrc', 'csproj', 'sln']);
const DOCS = new Set(['md', 'markdown', 'txt', 'rst', 'adoc', 'pdf', 'doc', 'docx']);
const ASSET = new Set(['png', 'jpg', 'jpeg', 'gif', 'svg', 'ico', 'icns', 'webp', 'bmp', 'ttf', 'otf', 'woff', 'woff2', 'mp3', 'wav', 'ogg', 'mp4', 'webm', 'glb', 'gltf', 'obj', 'fbx', 'blend', 'wasm']);
const KINDS = ['source', 'test', 'config', 'docs', 'asset', 'other'];
// Binary formats that must never be decoded as UTF-8 text. Text-shaped assets (svg/gltf/obj)
// stay out on purpose; unknown types are caught by the NUL-byte sniff in service.readFile.
const BINARY = new Set(['png', 'jpg', 'jpeg', 'gif', 'ico', 'icns', 'webp', 'bmp', 'tif', 'tiff', 'avif', 'heic', 'psd', 'ttf', 'otf', 'woff', 'woff2', 'eot', 'mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'mp4', 'webm', 'mov', 'avi', 'mkv', 'glb', 'fbx', 'blend', 'wasm', 'zip', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'tar', 'jar', 'war', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'exe', 'dll', 'so', 'dylib', 'node', 'class', 'pyc', 'pyo', 'o', 'a', 'lib', 'db', 'sqlite', 'sqlite3', 'parquet', 'arrow', 'bin', 'pkl', 'npy', 'npz', 'onnx', 'pt', 'pth', 'safetensors', 'ckpt', 'h5', 'mat', 'dmg', 'msi', 'iso', 'img', 'deb', 'rpm', 'apk', 'ipa']);
// Default project scan cap: this is an IPC/UI payload bound, not a correctness number.
// The console renders one DOM row per file and ships the whole list as JSON over IPC/MCP,
// so ~20k entries keeps responses at a few MB; callers may pass options.limit (tests,
// or a future paged UI) instead of depending on this value.
const SCAN_LIMIT = 20000;
const MAX_ERRORS = 100;

function extName(name) {
  const lower = name.toLowerCase();
  if (lower.startsWith('.') && lower.indexOf('.', 1) < 0) return lower.slice(1);
  const i = lower.lastIndexOf('.');
  return i > 0 ? lower.slice(i + 1) : '';
}

function kindOf(rel, ext) {
  const lower = rel.toLowerCase();
  if (/(^|\/)(test|tests|__tests__|spec|e2e)(\/|$)/.test(lower) || /\.(test|spec)\.[a-z]+$/.test(lower)) return 'test';
  if (SOURCE.has(ext)) return 'source';
  if (CONFIG.has(ext) || /^(dockerfile|makefile|license)$/i.test(path.posix.basename(lower))) return 'config';
  if (DOCS.has(ext)) return 'docs';
  if (ASSET.has(ext)) return 'asset';
  return 'other';
}

function isBinaryName(name) {
  const base = String(name || '').split(/[\\/]/).pop();
  return BINARY.has(extName(base));
}

function scan(root, options) {
  const opts = options || {};
  const wanted = Number(opts.limit);
  const limit = Number.isFinite(wanted) && wanted > 0 ? Math.floor(wanted) : SCAN_LIMIT;
  const base = path.resolve(root);
  const files = [];
  const errors = [];
  let errorCount = 0;
  let total = 0;
  let truncated = false;
  let failed = false;
  const note = (rel, err) => {
    errorCount += 1;
    if (errors.length >= MAX_ERRORS) return;
    errors.push({ rel: rel || '.', code: (err && err.code) || '', message: (err && err.message) || String(err) });
  };
  const stack = [''];
  while (stack.length) {
    const relDir = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(path.join(base, relDir), { withFileTypes: true });
    } catch (err) {
      if (!relDir) failed = true;
      note(relDir, err);
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const rel = relDir ? relDir + '/' + e.name : e.name;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (IGNORE.has(e.name.toLowerCase())) continue;
        stack.push(rel);
        continue;
      }
      if (!e.isFile()) continue;
      total += 1;
      if (files.length >= limit) {
        truncated = true;
        continue;
      }
      let st = null;
      try {
        st = fs.statSync(path.join(base, rel));
      } catch (err) {
        note(rel, err);
        continue;
      }
      const parts = rel.split('/');
      const archive = parts[0] === ARCHIVE_NAME;
      const ext = extName(e.name);
      files.push({ rel, name: e.name, dir: parts.slice(0, -1).join('/'), top: parts.length > 1 ? parts[0] : '', ext, kind: archive ? 'archive' : kindOf(rel, ext), archive, binary: isBinaryName(rel), size: st.size, mtime: Math.round(st.mtimeMs), ctime: Math.round(st.ctimeMs) });
    }
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { root: base, name: path.basename(base), total, returned: files.length, limit, truncated, failed, errorCount, errors, files };
}

function ignoredRel(rel) {
  return rel.split('/').some((seg) => IGNORE.has(seg.toLowerCase()));
}

function watch(root, onChange, options) {
  const delay = (options && options.debounceMs) || 120;
  const initial = options && Array.isArray(options.initial) ? options.initial : [];
  const startedAt = Date.now();
  const known = new Map();
  const fingerprint = (st) => ({ size: st.size, mtime: Math.round(st.mtimeMs), ctime: Math.round(st.ctimeMs) });
  const same = (a, b) => !!a && !!b && a.size === b.size && a.mtime === b.mtime && (a.ctime == null || b.ctime == null || a.ctime === b.ctime);
  for (const f of initial) {
    if (!f || !f.rel) continue;
    const rel = toPosix(String(f.rel));
    const mtime = Number(f.mtime);
    const ctime = Number(f.ctime);
    if (!Number.isFinite(mtime) || !Number.isFinite(Number(f.size))) continue;
    known.set(rel, { size: Number(f.size), mtime: Math.round(mtime), ctime: Number.isFinite(ctime) ? Math.round(ctime) : null });
  }
  const timers = new Map();
  let watcher = null;
  try {
    watcher = fs.watch(root, { recursive: true }, (event, filename) => {
      if (!filename) return;
      const rel = toPosix(filename);
      if (ignoredRel(rel) || rel.includes('.tmp-')) return;
      if (timers.has(rel)) clearTimeout(timers.get(rel));
      timers.set(
        rel,
        setTimeout(() => {
          timers.delete(rel);
          let st = null;
          try {
            st = fs.statSync(path.join(root, rel));
          } catch (_) {
            st = null;
          }
          if (!st || !st.isFile()) {
            if (known.has(rel)) known.delete(rel);
            onChange({ rel, event, exists: false, archive: rel.split('/')[0] === ARCHIVE_NAME });
            return;
          }
          // Windows 下读取文件更新 atime 也会触发 change；仅 size/mtime/ctime 变化才算改动。
          const cur = fingerprint(st);
          const prev = known.get(rel);
          if (!prev) {
            known.set(rel, cur);
            const recent = Math.max(st.mtimeMs, st.ctimeMs, st.birthtimeMs || 0) >= startedAt - 2000;
            if (!recent) return;
            onChange({ rel, event, exists: true, archive: rel.split('/')[0] === ARCHIVE_NAME });
            return;
          }
          if (same(prev, cur)) return;
          known.set(rel, cur);
          onChange({ rel, event, exists: true, archive: rel.split('/')[0] === ARCHIVE_NAME });
        }, delay),
      );
    });
    watcher.on('error', () => {});
  } catch (_) {
    watcher = null;
  }
  return () => {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
    try {
      if (watcher) watcher.close();
    } catch (_) {}
  };
}

module.exports = { scan, watch, kindOf, KINDS, IGNORE, isBinaryName, SCAN_LIMIT };
