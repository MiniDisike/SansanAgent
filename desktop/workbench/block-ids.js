'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readJson, writeJson, writeAtomic, insideRoot } = require('./fsx');
const { markerShell, familyOf } = require('./lang');

const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });

/** 严格 UTF-8 解码：非 UTF-8 文件一律拒绝，避免 Buffer.toString 静默替换 U+FFFD 后写坏原文件。 */
function decodeUtf8Strict(buf, rel) {
  try {
    return UTF8_FATAL.decode(buf);
  } catch (err) {
    throw fail(409, '文件不是有效的 UTF-8 编码，拒绝编辑以免损坏：' + rel, 'file.encoding_unsupported');
  }
}

const CATEGORY_RE = /^[A-Z]{2}$/;

function escRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

function markerRe(file) {
  const { open, close } = markerShell(file);
  const tail = close ? '(?:' + escRe(close) + ')?' : '';
  return new RegExp('^(\\s*)' + escRe(open) + '\\s?([A-Z]{2})(?:(\\d{3,})-(\\d+)-(\\d+)|(\\+))\\s*' + tail + '\\s*$');
}

function pad(seq) {
  return String(seq).padStart(3, '0');
}

function blockId(cat, seq) {
  return cat + pad(seq);
}

function parseId(text) {
  const m = /^([A-Z]{2})(\d{3,})(?:-(\d+)-(\d+))?$/.exec(String(text || '').trim());
  if (!m) return null;
  return { cat: m[1], seq: Number(m[2]), id: m[1] + m[2], ver: m[3] == null ? null : Number(m[3]), mod: m[4] == null ? null : Number(m[4]) };
}

function formatMarker(file, indent, id, ver, mod) {
  const { open, close } = markerShell(file);
  return (indent || '') + open + id + '-' + ver + '-' + mod + close;
}

function hashOf(body) {
  return crypto.createHash('sha1').update(String(body).replace(/\r\n/g, '\n')).digest('hex').slice(0, 16);
}

function fail(status, message, code) {
  return Object.assign(new Error(message), { status, code: code || '' });
}

/** 行级增删统计（按行多重集抵消；只用于活动流展示，不参与任何判定）。 */
function diffStat(oldText, newText) {
  const a = String(oldText == null ? '' : oldText).replace(/\r\n/g, '\n').split('\n');
  const b = String(newText == null ? '' : newText).replace(/\r\n/g, '\n').split('\n');
  const rem = new Map();
  a.forEach((l) => rem.set(l, (rem.get(l) || 0) + 1));
  let added = 0;
  b.forEach((l) => {
    const n = rem.get(l) || 0;
    if (n > 0) rem.set(l, n - 1);
    else added += 1;
  });
  let removed = 0;
  rem.forEach((n) => { removed += n; });
  return { added, removed };
}

function splitText(text) {
  const src = String(text == null ? '' : text);
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  return { eol, lines: src.split(/\r?\n/) };
}

function parse(text, file) {
  const { eol, lines } = splitText(text);
  const re = markerRe(file);
  const marks = [];
  lines.forEach((line, i) => {
    const m = re.exec(line);
    if (!m) return;
    const placeholder = m[6] === '+';
    marks.push({
      line: i,
      indent: m[1],
      cat: m[2],
      seq: placeholder ? null : Number(m[3]),
      id: placeholder ? null : m[2] + m[3],
      ver: placeholder ? null : Number(m[4]),
      mod: placeholder ? null : Number(m[5]),
      placeholder,
    });
  });
  marks.forEach((mk, k) => {
    const end = k + 1 < marks.length ? marks[k + 1].line : lines.length;
    mk.start = mk.line + 1;
    mk.end = end;
    mk.body = lines.slice(mk.start, end).join('\n');
  });
  return { eol, lines, marks };
}

const DECL = {
  slash: /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\b|class\b|interface\b|enum\b|(?:const|let|var)\s+[\w$]+\s*=\s*(?:async\s*)?(?:\(|function\b|class\b|[\w$]+\s*=>))|^(?:pub\s+)?(?:fn|struct|enum|impl|trait|mod)\b|^func\b/,
  hash: /^(?:async\s+)?(?:def|class)\s/,
  dash: /^(?:create|local\s+function|function)\b/i,
  css: /^[^\s@}][^{]*\{\s*$/,
  markup: /^#{1,3}\s/,
};

function createBlocks(root, options) {
  const opts = options || {};
  const archiveDir = opts.archiveDir || path.join(root, '.sansan-archive');
  const regFile = path.join(archiveDir, 'blocks', 'registry.json');
  const snapDir = path.join(archiveDir, 'blocks', 'snapshots');
  const histDir = path.join(archiveDir, 'block-history');
  const now = typeof opts.now === 'function' ? opts.now : () => new Date().toISOString();
  let reg = null;

  function load() {
    if (reg) return reg;
    const raw = readJson(regFile, null);
    reg = raw && typeof raw === 'object' && raw.blocks ? raw : { version: 1, seq: {}, blocks: {} };
    reg.seq = reg.seq || {};
    reg.blocks = reg.blocks || {};
    return reg;
  }

  function save() {
    writeJson(regFile, load());
  }

  function snapPath(id) {
    return path.join(snapDir, id + '.txt');
  }

  function readSnap(id) {
    try {
      return fs.readFileSync(snapPath(id), 'utf8');
    } catch (_) {
      return null;
    }
  }

  function snapRows(entry, fallback) {
    const snap = readSnap(entry.id);
    if (snap == null) return fallback;
    return (snap === '' ? 1 : String(snap).split('\n').length) + 1;
  }

  function writeSnap(id, body) {
    writeAtomic(snapPath(id), body);
  }

  function appendHistory(id, entry) {
    fs.mkdirSync(histDir, { recursive: true });
    fs.appendFileSync(path.join(histDir, id + '.jsonl'), JSON.stringify(entry) + '\n');
  }

  function readHistory(id) {
    let raw = '';
    try {
      raw = fs.readFileSync(path.join(histDir, id + '.jsonl'), 'utf8');
    } catch (_) {
      return [];
    }
    return raw
      .split('\n')
      .filter(Boolean)
      .map((l, i) => {
        try {
          return Object.assign({ index: i }, JSON.parse(l));
        } catch (_) {
          return null;
        }
      })
      .filter(Boolean);
  }

  /* ── 行模块版本资料库（每块一份独立资料库；提案不碰源码） ── */
  const libDir = path.join(archiveDir, 'line-library');
  const libModDir = (id) => path.join(libDir, 'modules', id);
  const libVersDir = (id) => path.join(libModDir(id), 'versions');
  const libActiveFile = (id) => path.join(libModDir(id), 'active.json');

  function libNormBody(body) {
    return String(body == null ? '' : body).replace(/\r\n/g, '\n');
  }

  function libReadVersion(id, vid) {
    const v = readJson(path.join(libVersDir(id), vid + '.json'), null);
    return v && v.body != null ? v : null;
  }

  function libListRaw(id) {
    let names = [];
    try {
      names = fs.readdirSync(libVersDir(id)).filter((n) => n.endsWith('.json'));
    } catch (_) {
      return [];
    }
    const out = [];
    names.forEach((n) => {
      const v = readJson(path.join(libVersDir(id), n), null);
      if (v && v.id) out.push(v);
    });
    return out;
  }

  function libSorted(id) {
    return libListRaw(id).sort((a, b) => (String(a.at || '').localeCompare(String(b.at || '')))
      || ((a.kind === 'baseline' ? 0 : 1) - (b.kind === 'baseline' ? 0 : 1))
      || String(a.id).localeCompare(String(b.id)));
  }

  function libActive(id) {
    const a = readJson(libActiveFile(id), null);
    return a && typeof a.active === 'string' ? a.active : '';
  }

  function libSetActive(id, vid) {
    if (!vid) return;
    writeJson(libActiveFile(id), { module: id, active: vid, updatedAt: now() });
  }

  function libWriteVersion(id, body, info) {
    const info0 = info || {};
    const bodyN = libNormBody(body);
    const dir = libVersDir(id);
    fs.mkdirSync(dir, { recursive: true });
    let rec = null;
    for (let attempt = 0; attempt < 6 && !rec; attempt += 1) {
      const vid = 'v-' + Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex');
      const candidate = {
        id: vid,
        module: id,
        file: info0.file || '',
        body: bodyN,
        hash: hashOf(bodyN),
        by: info0.by || '外部',
        at: info0.at || now(),
        kind: info0.kind || 'edit',
        mainLine: info0.mainLine || '',
        note: info0.note || '',
      };
      try {
        fs.writeFileSync(path.join(dir, vid + '.json'), JSON.stringify(candidate, null, 2), { flag: 'wx' });
        rec = candidate;
      } catch (err) {
        if (!err || err.code !== 'EEXIST') throw err;
      }
    }
    if (!rec) throw Object.assign(new Error('版本写入冲突：' + id), { status: 409 });
    return rec;
  }

  function libWriteSnapshot(id, rel, body, by) {
    const at = new Date().toISOString();
    return libWriteVersion(id, body, { file: rel, by: by || '用户', at, kind: 'snapshot' });
  }

  function libPublic(v, active, n) {
    const body = libNormBody(v.body);
    return { id: v.id, module: v.module, n, body, hash: v.hash, by: v.by, at: v.at, kind: v.kind, mainLine: v.mainLine || '', note: v.note || '', lines: body ? body.split('\n').length : 0, active: v.id === active };
  }

  /** 用户整文件编辑校验：返回归一化（LF）文本；不合法时抛 400，调用方不写盘。 */
function assertUserText(text, file) {
  if (typeof text !== 'string') throw fail(400, '保存内容必须是文本', 'invalid_text');
  if (text.indexOf('\u0000') >= 0) throw fail(400, '文件内容包含非法空字符（NUL）', 'invalid_text');
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!normalized.trim()) throw fail(400, '文件内容为空，不能保存', 'empty_text');
  const re = markerRe(file);
  const looks = /^\s*(?:\/\/|#|--|\/\*|<!--)\s?([A-Z]{2})(?=[0-9+])/;
  const lines = normalized.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (looks.test(lines[i]) && !re.test(lines[i])) {
      throw fail(400, '代码块标记不合法（第 ' + (i + 1) + ' 行）：' + String(lines[i]).trim().slice(0, 80), 'invalid_marker');
    }
  }
  return normalized;
}

/** 新建代码块的首个版本：用户保存时可把初始版本记在用户名下。 */
  function libSyncBlock(id, rel, currentBody, opts) {
    const o = opts || {};
    const body = libNormBody(currentBody);
    const hash = hashOf(body);
    const list = libListRaw(id);
    const active = libActive(id);
    const mainLine = o.mainLine || '';
    if (!list.length) {
      const baseBody = o.baselineBody != null ? libNormBody(o.baselineBody) : body;
      const base = libWriteVersion(id, baseBody, { file: rel, by: o.baselineBy || '初始', at: o.baselineAt || now(), kind: o.baselineKind || 'baseline', mainLine });
      if (base.hash === hash) { libSetActive(id, base.id); return; }
      const cur = libWriteVersion(id, body, { file: rel, by: o.by || '编辑', kind: o.baselineHash && hash === o.baselineHash ? 'confirmed' : 'working', mainLine });
      libSetActive(id, cur.id);
      return;
    }
    const activeRec = list.find((v) => v.id === active);
    if (activeRec && activeRec.hash === hash) return;
    let target = list.find((v) => v.hash === hash);
    if (!target) target = libWriteVersion(id, body, { file: rel, by: o.by || '编辑', kind: o.baselineHash && hash === o.baselineHash ? 'confirmed' : 'working', mainLine });
    libSetActive(id, target.id);
  }

  function libSummaries(rel) {
    const hit = resolve(rel);
    if (!fs.existsSync(hit.abs)) return [];
    const parsed = parse(fs.readFileSync(hit.abs, 'utf8'), hit.rel);
    const r = load();
    const out = [];
    parsed.marks.forEach((mk, i) => {
      const e = r.blocks[mk.id];
      if (!e) return;
      libSyncBlock(e.id, hit.rel, mk.body, { baselineHash: e.hash, baselineBody: readSnap(e.id), baselineAt: e.createdAt, by: '' });
      const list = libSorted(e.id);
      const active = libActive(e.id);
      const act = list.find((v) => v.id === active) || null;
      out.push({ id: e.id, sid: 'S' + i, label: e.id + '-' + e.ver + '-' + e.mod, line: mk.line, count: list.length, proposals: list.filter((v) => v.kind === '提案' && v.id !== active).length, activeVersion: active, activeBy: act ? act.by : '', activeAt: act ? act.at : '' });
    });
    return out;
  }

  function libVersions(rel, id) {
    const first = id ? locate(id).hit : resolve(rel);
    if (!first || !fs.existsSync(first.abs)) throw Object.assign(new Error('文件不存在：' + (rel || id)), { status: 404 });
    sync(first.rel);
    if (!id) return { file: first.rel, modules: libSummaries(first.rel) };
    const at = locate(id);
    const e = at.e;
    libSyncBlock(e.id, at.hit.rel, at.mk.body, { baselineHash: e.hash, baselineBody: readSnap(e.id), baselineAt: e.createdAt, by: '' });
    const list = libSorted(e.id);
    const active = libActive(e.id);
    const activeMain = formatMarker(at.hit.rel, at.mk.indent, e.id, e.ver, e.mod);
    return {
      file: at.hit.rel, id: e.id, label: e.id + '-' + e.ver + '-' + e.mod,
      pending: !!e.pending, pendingBy: e.pending ? e.pending.by : '',
      activeVersion: active, currentBody: at.mk.body,
      versions: list.map((v, i) => Object.assign(libPublic(v, active, i + 1), { mainLine: v.id === active ? activeMain : (v.mainLine || activeMain) })),
    };
  }

  function proposeVersion(id, body, info) {
    const first = locate(id);
    sync(first.hit.rel);
    const at = locate(id);
    const e = at.e;
    const hit = at.hit;
    const mk = at.mk;
    libSyncBlock(e.id, hit.rel, mk.body, { baselineHash: e.hash, baselineBody: readSnap(e.id), baselineAt: e.createdAt, by: (info && info.by) || '' });
    const mainLine = formatMarker(hit.rel, mk.indent, e.id, e.ver, e.mod);
    const v = libWriteVersion(e.id, body, { file: hit.rel, by: (info && info.by) || 'AI', at: now(), kind: '提案', mainLine, note: (info && info.note) || '' });
    const active = libActive(e.id);
    const diff = diffStat(mk.body, body == null ? '' : body);
    return { id: e.id, file: hit.rel, label: e.id + '-' + e.ver + '-' + e.mod, version: libPublic(v, active, 0), added: diff.added, removed: diff.removed };
  }

  function applyVersion(id, versionId, info) {
    const at = locate(id);
    const e = at.e;
    const v = libReadVersion(e.id, versionId);
    if (!v) throw Object.assign(new Error('没有这个版本：' + versionId), { status: 404 });
    const next = libNormBody(v.body).split('\n');
    at.parsed.lines.splice(at.mk.start, at.mk.end - at.mk.start, ...next);
    writeAtomic(at.hit.abs, at.parsed.lines.join(at.parsed.eol));
    libSetActive(e.id, v.id);
    const res = sync(at.hit.rel, { by: (info && info.by) || v.by || '版本切换' });
    return Object.assign({}, res, { applied: v.id, file: at.hit.rel });
  }

  function nextSeq(cat) {
    const r = load();
    let max = Number(r.seq[cat] || 0);
    for (const id of Object.keys(r.blocks)) {
      const p = parseId(id);
      if (p && p.cat === cat && p.seq > max) max = p.seq;
    }
    r.seq[cat] = max + 1;
    return max + 1;
  }

  function resolve(rel) {
    const hit = insideRoot(root, rel);
    if (!hit) throw Object.assign(new Error('路径不在工程内：' + rel), { status: 400 });
    return hit;
  }

  function fileStillHas(file, id) {
    const hit = insideRoot(root, file);
    if (!hit || !fs.existsSync(hit.abs)) return false;
    try {
      return parse(fs.readFileSync(hit.abs, 'utf8'), hit.rel).marks.some((m) => m.id === id);
    } catch (_) {
      return false;
    }
  }

  function register(cat, rel, body, ver, mod, seq) {
    const r = load();
    const s = seq == null ? nextSeq(cat) : seq;
    if (seq != null && Number(r.seq[cat] || 0) < seq) r.seq[cat] = seq;
    const id = blockId(cat, s);
    r.blocks[id] = { id, file: rel, ver: ver || 1, mod: mod || 0, total: mod || 0, hash: hashOf(body), pending: null, writers: {}, createdAt: now(), updatedAt: now() };
    writeSnap(id, body);
    return r.blocks[id];
  }

  function statusOf(entry) {
    if (!entry) return 'new';
    if (entry.pending) return 'pending';
    return 'clean';
  }

  function sync(rel, info) {
    const by = (info && info.by) || '';
    const hit = resolve(rel);
    if (!fs.existsSync(hit.abs)) throw Object.assign(new Error('文件不存在：' + hit.rel), { status: 404 });
    const text = fs.readFileSync(hit.abs, 'utf8');
    const parsed = parse(text, hit.rel);
    const r = load();
    const seen = new Set();
    let rewrite = false;
    let dirty = false;
    const fixes = [];
    let logicalCursor = parsed.marks.length ? parsed.marks[0].line : 0;
    for (let mi = 0; mi < parsed.marks.length; mi += 1) {
      const mk = parsed.marks[mi];
      const nextLine = mi + 1 < parsed.marks.length ? parsed.marks[mi + 1].line : parsed.lines.length;
      const curRows = Math.max(0, nextLine - mk.line);
      let entry = mk.id ? r.blocks[mk.id] : null;
      const dup = mk.id && seen.has(mk.id);
      const foreign = entry && entry.file !== hit.rel && !entry.missing && fileStillHas(entry.file, mk.id);
      if (mk.placeholder || dup || foreign) {
        entry = register(mk.cat, hit.rel, mk.body, 1, 0);
        if (mk.id) fixes.push({ from: mk.id, to: entry.id, reason: dup ? 'duplicate' : 'copied' });
        mk.id = entry.id;
        mk.seq = parseId(entry.id).seq;
        dirty = true;
      } else if (!entry) {
        entry = register(mk.cat, hit.rel, mk.body, mk.ver, mk.mod, mk.seq);
        dirty = true;
      } else if (entry.file !== hit.rel || entry.missing) {
        entry.file = hit.rel;
        entry.missing = false;
        dirty = true;
      }
      if (mk.ver !== entry.ver || mk.mod !== entry.mod) {
        if (!mk.placeholder && mk.ver != null && !fixes.some((f) => f.to === entry.id)) fixes.push({ id: entry.id, from: mk.cat + pad(mk.seq) + '-' + mk.ver + '-' + mk.mod, to: entry.id + '-' + entry.ver + '-' + entry.mod, reason: 'tampered' });
        mk.ver = entry.ver;
        mk.mod = entry.mod;
      }
      const want = formatMarker(hit.rel, mk.indent, entry.id, entry.ver, entry.mod);
      if (parsed.lines[mk.line] !== want) {
        parsed.lines[mk.line] = want;
        rewrite = true;
      }
      const h = hashOf(mk.body);
      libSyncBlock(entry.id, hit.rel, mk.body, { baselineHash: entry.hash, baselineBody: readSnap(entry.id), baselineAt: entry.createdAt, by: by || '', baselineBy: info && info.baselineBy, baselineKind: info && info.baselineKind, mainLine: parsed.lines[mk.line] });
      const prevSpan = entry.span && Number.isInteger(entry.span.line) && Number.isInteger(entry.span.rows) ? entry.span : null;
      if (h === entry.hash) {
        if (entry.pending) { entry.pending = null; dirty = true; }
        logicalCursor += curRows;
      } else if (entry.pending) {
        const p = entry.pending;
        if (!Number.isInteger(p.lockStart) || !Number.isInteger(p.lockRows)) {
          p.lockStart = logicalCursor;
          p.lockRows = snapRows(entry, prevSpan ? prevSpan.rows : curRows);
          dirty = true;
        }
        logicalCursor = p.lockStart + p.lockRows;
        if (p.hash !== h) {
          entry.pending = { hash: h, by: by || p.by || '外部', at: now(), lockStart: p.lockStart, lockRows: p.lockRows };
          dirty = true;
        } else if (by && p.by !== by) {
          p.by = by;
          dirty = true;
        }
      } else {
        const lockRows = prevSpan ? prevSpan.rows : snapRows(entry, curRows);
        entry.pending = { hash: h, by: by || '外部', at: now(), lockStart: logicalCursor, lockRows };
        logicalCursor += lockRows;
        dirty = true;
      }
      if (!entry.span || entry.span.line !== mk.line || entry.span.rows !== curRows) {
        entry.span = { line: mk.line, rows: curRows };
        dirty = true;
      }
      seen.add(entry.id);
    }
    for (const entry of Object.values(r.blocks)) {
      if (entry.file === hit.rel && !seen.has(entry.id) && !entry.missing) {
        entry.missing = true;
        dirty = true;
      }
    }
    if (rewrite) writeAtomic(hit.abs, parsed.lines.join(parsed.eol));
    if (dirty || rewrite) save();
    return describe(hit.rel, parsed, fixes, rewrite);
  }

  function describe(rel, parsed, fixes, rewritten) {
    const r = load();
    const mainBase = parsed.marks.length ? parsed.marks[0].line : 0;
    const blocks = parsed.marks.map((mk, bi) => {
      const e = r.blocks[mk.id];
      return {
        id: mk.id,
        label: e.id + '-' + e.ver + '-' + e.mod,
        cat: mk.cat,
        ver: e.ver,
        mod: e.mod,
        total: e.total || e.mod,
        line: mk.line,
        start: mk.start,
        end: mk.end,
        mainLine: mainBase + bi + 1,
        status: statusOf(e),
        pendingBy: e.pending ? e.pending.by : '',
        writers: e.writers || {},
      };
    });
    return { file: rel, blocks, fixes: fixes || [], rewritten: !!rewritten, text: parsed.lines.join(parsed.eol) };
  }

  function confirm(rel, ids, info) {
    const by = (info && info.by) || '用户';
    sync(rel);
    const hit = resolve(rel);
    const parsed = parse(fs.readFileSync(hit.abs, 'utf8'), hit.rel);
    const r = load();
    const want = Array.isArray(ids) && ids.length ? new Set(ids) : null;
    const done = [];
    for (const mk of parsed.marks) {
      const e = r.blocks[mk.id];
      if (!e || !e.pending || (want && !want.has(e.id))) continue;
      const prev = readSnap(e.id);
      const writer = e.pending.by || '外部';
      appendHistory(e.id, { id: e.id, kind: 'replace', ver: e.ver, mod: e.mod, at: now(), by: writer, confirmedBy: by, hash: e.hash, next: e.pending.hash, file: e.file, body: prev == null ? '' : prev });
      e.mod += 1;
      e.total = (e.total || 0) + 1;
      e.hash = hashOf(mk.body);
      e.pending = null;
      e.updatedAt = now();
      e.writers = e.writers || {};
      e.writers[writer] = (e.writers[writer] || 0) + 1;
      writeSnap(e.id, mk.body);
      libSyncBlock(e.id, hit.rel, mk.body, { baselineHash: e.hash, baselineBody: readSnap(e.id), baselineAt: e.createdAt, by: writer });
      parsed.lines[mk.line] = formatMarker(hit.rel, mk.indent, e.id, e.ver, e.mod);
      done.push(e.id + '-' + e.ver + '-' + e.mod);
    }
    if (done.length) {
      writeAtomic(hit.abs, parsed.lines.join(parsed.eol));
      save();
    }
    return Object.assign(describe(hit.rel, parse(fs.readFileSync(hit.abs, 'utf8'), hit.rel)), { confirmed: done });
  }

  function locate(id) {
    const e = load().blocks[id];
    if (!e) throw Object.assign(new Error('没有这个块号：' + id), { status: 404 });
    const hit = resolve(e.file);
    const parsed = parse(fs.readFileSync(hit.abs, 'utf8'), hit.rel);
    const mk = parsed.marks.find((m) => m.id === id);
    if (!mk) throw Object.assign(new Error('块号已不在文件中：' + id), { status: 404 });
    return { e, hit, parsed, mk };
  }

  function history(id) {
    const p = parseId(id);
    const key = p ? p.id : String(id || '');
    const e = load().blocks[key];
    if (!e) throw Object.assign(new Error('没有这个块号：' + key), { status: 404 });
    let current = '';
    try {
      current = locate(key).mk.body;
    } catch (_) {
      current = readSnap(key) || '';
    }
    const entries = readHistory(key).reverse().map((h) => ({ index: h.index, kind: h.kind, ver: h.ver, mod: h.mod, at: h.at, by: h.by, hash: h.hash, lines: h.body == null ? 0 : String(h.body).split('\n').length }));
    return { id: key, label: key + '-' + e.ver + '-' + e.mod, file: e.file, ver: e.ver, mod: e.mod, total: e.total || e.mod, pending: e.pending, writers: e.writers || {}, missing: !!e.missing, current, entries };
  }

  function historyBody(id, index) {
    const h = readHistory(id).find((x) => x.index === Number(index));
    if (!h) throw Object.assign(new Error('没有这条历史'), { status: 404 });
    return { id, index: h.index, ver: h.ver, mod: h.mod, at: h.at, by: h.by, body: h.body || '' };
  }

  function replaceBody(id, body, info) {
    const { hit, parsed, mk } = locate(id);
    const next = String(body == null ? '' : body).replace(/\r\n/g, '\n').split('\n');
    parsed.lines.splice(mk.start, mk.end - mk.start, ...next);
    writeAtomic(hit.abs, parsed.lines.join(parsed.eol));
    return sync(hit.rel, info);
  }

  function restore(id, index, info) {
    const h = historyBody(id, index);
    return replaceBody(id, h.body, { by: (info && info.by) || '恢复' });
  }

  function bumpVersion(id, info) {
    const { e, hit, parsed, mk } = locate(id);
    if (e.pending) throw Object.assign(new Error('先确认待定修改再升版本'), { status: 409 });
    appendHistory(e.id, { id: e.id, kind: 'version', ver: e.ver, mod: e.mod, at: now(), by: (info && info.by) || '用户', hash: e.hash, file: e.file, body: mk.body });
    e.ver += 1;
    e.mod = 0;
    e.updatedAt = now();
    parsed.lines[mk.line] = formatMarker(hit.rel, mk.indent, e.id, e.ver, e.mod);
    writeAtomic(hit.abs, parsed.lines.join(parsed.eol));
    save();
    return sync(hit.rel);
  }

  /**
   * 用户整文件编辑保存：
   * - 与保存前文件逐块比较，正文有变化的已有模块各写入一个新的不可变版本（by=用户，kind=用户）并设为正文；
   * - 写盘保留原文件 EOL 与 UTF-8 BOM；不合法文本在写盘前直接报错；
   * - sync 沿用确认门：被改动的模块标为待确认，确认后 mod +1；旧版本全部保留；
   * - 新增 //XX+ 占位符由 sync 自动分配块号并入库（首个版本记在用户名下）。
   */
  function saveUserEdit(rel, text, info) {
    const o = info || {};
    const by = o.by || '用户';
    const kind = o.kind || '用户';
    const hit = resolve(rel);
    if (!fs.existsSync(hit.abs)) throw fail(404, '文件不存在：' + hit.rel);
    let st;
    try { st = fs.statSync(hit.abs); } catch (_) { throw fail(404, '文件不存在：' + hit.rel); }
    if (!st.isFile()) throw fail(400, '不是文件：' + hit.rel);
    const buf = fs.readFileSync(hit.abs);
    const origBuf = Buffer.from(buf);
    const hadBom = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
    // 严格 UTF-8 解码：非 UTF-8 直接 409 file.encoding_unsupported，不写任何内容。
    let orig = decodeUtf8Strict(buf, hit.rel);
    if (orig.charCodeAt(0) === 0xFEFF) orig = orig.slice(1);
    const eol = orig.indexOf('\r\n') >= 0 ? '\r\n' : '\n';
    let incoming = typeof text === 'string' ? text : '';
    if (incoming.charCodeAt(0) === 0xFEFF) incoming = incoming.slice(1);
    const normalized = assertUserText(incoming, hit.rel);
    const oldParsed = parse(orig, hit.rel);
    const newParsed = parse(normalized, hit.rel);
    const r = load();
    const oldBodies = new Map();
    const oldIds = new Set();
    for (const mk of oldParsed.marks) {
      if (mk.placeholder || !mk.id) continue;
      oldIds.add(mk.id);
      oldBodies.set(mk.id, libNormBody(mk.body));
    }
    const changed = [];
    const seen = new Set();
    for (const mk of newParsed.marks) {
      if (mk.placeholder || !mk.id || seen.has(mk.id)) continue;
      const entry = r.blocks[mk.id];
      if (!entry) continue;
      seen.add(mk.id);
      const newBody = libNormBody(mk.body);
      const newHash = hashOf(newBody);
      const had = oldBodies.has(mk.id);
      let isChanged;
      if (had) isChanged = oldBodies.get(mk.id) !== newBody;
      else {
        const act = libListRaw(mk.id).find((v) => v.id === libActive(mk.id)) || null;
        isChanged = !act || act.hash !== newHash;
      }
      if (isChanged) changed.push({ mk, entry, newBody });
    }
    const outText = normalized.replace(/\n/g, eol);
    const outBuf = Buffer.from((hadBom ? '\uFEFF' : '') + outText, 'utf8');

    /* 写盘与版本库/注册表一致性：任一步失败都回滚文件原字节、版本文件、active 与注册表。 */
    let regBefore = null;
    try { regBefore = fs.readFileSync(regFile); } catch (_) { regBefore = null; }
    const priorIds = new Set(Object.keys(load().blocks));
    let priorMods = new Set();
    try { priorMods = new Set(fs.readdirSync(path.join(libDir, 'modules'))); } catch (_) { priorMods = new Set(); }
    const moduleSnaps = new Map();
    const snapIds = new Set();
    for (const mk of oldParsed.marks) if (mk.id) snapIds.add(mk.id);
    for (const mk of newParsed.marks) if (mk.id) snapIds.add(mk.id);
    for (const id of snapIds) {
      let versions = null;
      try { versions = new Set(fs.readdirSync(libVersDir(id)).filter((n) => n.endsWith('.json'))); } catch (_) { versions = null; }
      let activeRaw = null;
      try { activeRaw = fs.readFileSync(libActiveFile(id)); } catch (_) { activeRaw = null; }
      moduleSnaps.set(id, { dirExisted: fs.existsSync(libModDir(id)), versions, activeRaw });
    }
    const rollback = () => {
      try { writeAtomic(hit.abs, origBuf); } catch (_) {}
      // 先按快照恢复本次涉及的模块，再清掉本次新建的模块目录（新块分配的新号）
      try {
        const modsDir = path.join(libDir, 'modules');
        let curMods = [];
        try { curMods = fs.readdirSync(modsDir); } catch (_) { curMods = []; }
        for (const name of curMods) {
          if (!priorMods.has(name)) {
            try { fs.rmSync(path.join(modsDir, name), { recursive: true, force: true }); } catch (_) {}
          }
        }
      } catch (_) {}
      for (const [id, snap] of moduleSnaps) {
        try {
          if (!snap.dirExisted) {
            fs.rmSync(libModDir(id), { recursive: true, force: true });
            continue;
          }
          const vdir = libVersDir(id);
          if (snap.versions == null) {
            fs.rmSync(vdir, { recursive: true, force: true });
          } else {
            let have = [];
            try { have = fs.readdirSync(vdir); } catch (_) { have = []; }
            for (const n of have) {
              if (n.endsWith('.json') && !snap.versions.has(n)) {
                try { fs.rmSync(path.join(vdir, n), { force: true }); } catch (_) {}
              }
            }
          }
          if (snap.activeRaw == null) fs.rmSync(libActiveFile(id), { force: true });
          else writeAtomic(libActiveFile(id), snap.activeRaw);
        } catch (_) {}
      }
      try {
        if (regBefore == null) fs.rmSync(regFile, { force: true });
        else writeAtomic(regFile, regBefore);
      } catch (_) {}
      try {
        const cur = readJson(regFile, null);
        const blocks = cur && cur.blocks ? cur.blocks : {};
        for (const id of Object.keys(blocks)) {
          if (!priorIds.has(id)) { try { fs.rmSync(snapPath(id), { force: true }); } catch (_) {} }
        }
      } catch (_) {}
      reg = null;
    };

    const versions = [];
    const at = now();
    let res;
    try {
      for (const c of changed) {
        const mainLine = formatMarker(hit.rel, c.mk.indent, c.entry.id, c.entry.ver, c.entry.mod);
        const v = libWriteVersion(c.entry.id, c.newBody, { file: hit.rel, by, at, kind, mainLine, note: o.note || '' });
        libSetActive(c.entry.id, v.id);
        versions.push({ id: c.entry.id, version: v.id, kind: v.kind, by: v.by, mainLine });
      }
      writeAtomic(hit.abs, outBuf);
      res = sync(hit.rel, { by, baselineBy: by, baselineKind: kind });
    } catch (err) {
      rollback();
      throw err;
    }
    const created = res.blocks.filter((b) => !oldIds.has(b.id)).map((b) => b.id);
    const pending = res.blocks.filter((b) => b.status === 'pending').map((b) => b.id);
    const diff = diffStat(orig.replace(/\r\n/g, '\n'), normalized);
    return Object.assign({}, res, {
      ok: true,
      changed: changed.map((c) => c.entry.id),
      created,
      pending,
      versions,
      added: diff.added,
      removed: diff.removed,
      bom: hadBom,
      eol: eol === '\r\n' ? 'crlf' : 'lf',
    });
  }

  function addBlock(rel, line, cat) {
    const c = String(cat || 'AA').toUpperCase();
    if (!CATEGORY_RE.test(c)) throw Object.assign(new Error('分类必须是两位大写字母'), { status: 400 });
    const hit = resolve(rel);
    const { eol, lines } = splitText(fs.existsSync(hit.abs) ? fs.readFileSync(hit.abs, 'utf8') : '');
    const at = Math.max(0, Math.min(lines.length, Number.isInteger(line) ? line : lines.length));
    const indent = (/^(\s*)/.exec(lines[at] || '') || ['', ''])[1];
    const { open, close } = markerShell(hit.rel);
    lines.splice(at, 0, indent + open + c + '+' + close);
    writeAtomic(hit.abs, lines.join(eol));
    const res = sync(hit.rel);
    const made = res.blocks.find((b) => b.line === at);
    return Object.assign(res, { created: made ? made.label : '' });
  }

  function autoTag(rel, cat) {
    const c = String(cat || 'AA').toUpperCase();
    if (!CATEGORY_RE.test(c)) throw Object.assign(new Error('分类必须是两位大写字母'), { status: 400 });
    const hit = resolve(rel);
    const fam = familyOf(hit.rel) || 'slash';
    const decl = DECL[fam];
    const parsed = parse(fs.readFileSync(hit.abs, 'utf8'), hit.rel);
    const marked = new Set(parsed.marks.map((m) => m.line));
    const { open, close } = markerShell(hit.rel);
    const out = [];
    let added = 0;
    parsed.lines.forEach((line, i) => {
      const prevMarked = marked.has(i - 1);
      if (decl && decl.test(line) && !prevMarked && !marked.has(i)) {
        out.push(open + c + '+' + close);
        added += 1;
      }
      out.push(line);
    });
    if (added) writeAtomic(hit.abs, out.join(parsed.eol));
    return Object.assign(sync(hit.rel), { added });
  }

  function fileStats() {
    const out = {};
    for (const e of Object.values(load().blocks)) {
      if (e.missing) continue;
      const s = out[e.file] || (out[e.file] = { blocks: 0, mods: 0, pending: 0 });
      s.blocks += 1;
      s.mods += e.total || e.mod || 0;
      if (e.pending) s.pending += 1;
    }
    return out;
  }

  function reload() {
    reg = null;
    return load();
  }

  return { root, archiveDir, sync, confirm, history, historyBody, restore, replaceBody, bumpVersion, addBlock, autoTag, fileStats, reload, versions: libVersions, proposeVersion, applyVersion, saveUserEdit, lineLibraryDir: libDir, registry: load };
}

module.exports = { createBlocks, parse, parseId, formatMarker, markerRe, hashOf, diffStat };
