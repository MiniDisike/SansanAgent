'use strict';

const fs = require('fs');
const path = require('path');
const { createSettings } = require('./settings');
const { createPermissions, PERMS } = require('./permissions');
const { createBlocks, diffStat } = require('./block-ids');
const { createArchive, ARCHIVE_NAME } = require('./archive');
const { createExtensions } = require('./extensions');
const cluster = require('./cluster');
const annotations = require('./annotations');
const { insideRoot, isUnder, writeAtomic, writeJson, toPosix } = require('./fsx');

const MAX_READ = 4 * 1024 * 1024;
const SNIFF_BYTES = 8 * 1024;
const ACTIVE_MS = 8000;

function fail(status, message, code) {
  return Object.assign(new Error(message), { status, code: code || '' });
}

function createWorkbench(options) {
  const opts = options || {};
  const userDataDir = opts.userDataDir;
  const emit = typeof opts.emit === 'function' ? opts.emit : () => {};
  const softwareRoots = typeof opts.softwareRoots === 'function' ? opts.softwareRoots : () => opts.softwareRoots || [];
  const settings = createSettings({ userDataDir, flagsFile: opts.flagsFile, env: opts.env });
  const perms = createPermissions({ userDataDir, devMode: () => settings.devMode() });
  const extensions = createExtensions({
    userDataDir,
    stateDir: opts.stateDir,
    agentHome: opts.agentHome,
    externalSources: () => {
      const env = (opts.env && opts.env.SANSAN_EXTERNAL_PLUGIN_DIRS) || process.env.SANSAN_EXTERNAL_PLUGIN_DIRS || '';
      return [path.join(userDataDir, 'external-plugins')].concat(env ? String(env).split(path.delimiter).filter(Boolean) : []);
    },
  });
  const blocksByRoot = new Map();
  const watchers = new Map();
  const activity = new Map();
  function externalStdioPath() {
  // Packaged: mcp-stdio.js is asar-unpacked so an external node can run it; report the real on-disk path.
  return path.join(__dirname, 'mcp-stdio.js').replace(/([\\\\/])app\.asar([\\\\/])/, '$1app.asar.unpacked$2');
}

  function stdioNode() {
    // 安装版自带 resources/node/node.exe：生成接入片段时优先用它，干净机器没全局 node 也能连。
    try {
      const r = require('../lib/paths').nodeRuntime();
      if (r && r.exe) return r.exe;
    } catch (_) { /* 回退到系统 node */ }
    return 'node';
  }

let endpoint = { url: '', stdio: externalStdioPath(), node: stdioNode() };

  function blocksOf(p) {
    let b = blocksByRoot.get(p.root);
    if (!b) {
      b = createBlocks(p.root);
      blocksByRoot.set(p.root, b);
    }
    return b;
  }

  function archiveOf(p) {
    return createArchive(p.root);
  }

  function projectRef(ref) {
    const list = settings.projects();
    if (!ref) {
      const act = list.find((p) => p.id === settings.active()) || list[0];
      if (!act) throw fail(404, '还没有导入工程');
      return act;
    }
    const s = String(ref);
    const hit = list.find((p) => p.id === s) || list.find((p) => p.name.toLowerCase() === s.toLowerCase()) || list.find((p) => path.resolve(p.root).toLowerCase() === path.resolve(s).toLowerCase());
    if (!hit) throw fail(404, '工程不存在：' + s);
    return hit;
  }

  function fileIn(p, rel) {
    const hit = insideRoot(p.root, rel);
    if (!hit) throw fail(400, '路径不在工程内：' + rel);
    return hit;
  }

  function isArchivePath(rel) {
    return rel === ARCHIVE_NAME || rel.startsWith(ARCHIVE_NAME + '/');
  }

  function isSoftware(abs) {
    return softwareRoots().some((r) => r && isUnder(abs, r));
  }

  function touch(p, rel, by, meta) {
    const key = p.id + '\n' + rel;
    const at = Date.now();
    const m = meta && typeof meta === 'object' ? meta : {};
    const rec = {
      project: p.id, rel, by: by || '', at, ttl: ACTIVE_MS,
      action: m.action || '', kind: m.kind || (by ? 'ai' : 'external'),
      block: m.block || '', version: m.version || '', source: m.source || 'workbench',
    };
    if (typeof m.added === 'number') rec.added = m.added;
    if (typeof m.removed === 'number') rec.removed = m.removed;
    activity.set(key, rec);
    emit(Object.assign({ type: 'activity' }, rec));
  }

  function watchProject(p, initialFiles) {
    if (watchers.has(p.id)) return;
    const stop = cluster.watch(p.root, (ch) => {
      if (ch.archive) return;
      // 目录事件 / 已删除条目（exists=false）不当作「正在改写的文件」：
      // 写入子文件时递归监听常会附带父目录事件，不能让它顶掉真正要显示的文件。
      if (!ch.exists) return;
      const recent = activity.get(p.id + '\n' + ch.rel);
      // 工作台 / 协作写入（touch）已经发过带作者与块号的 activity 事件；监听器迟到的回声直接忽略，
      // 否则会重复触发自动打开，甚至覆盖「编辑保存后补放待刷新事件」。
      if (recent && Date.now() - recent.at < 1500) return;
      emit({
        type: 'activity', project: p.id, rel: ch.rel, by: '', at: Date.now(), ttl: ACTIVE_MS,
        exists: ch.exists, event: ch.event, action: ch.event, kind: 'external', source: 'watch',
      });
    }, { initial: initialFiles });
    watchers.set(p.id, stop);
  }

  function unwatch(id) {
    const stop = watchers.get(id);
    if (stop) stop();
    watchers.delete(id);
  }

  function publicAgent(a) {
    return { key: a.key, name: a.name, kind: a.kind, color: a.color, peerId: a.peerId || '', client: a.client || '', perms: Object.assign({}, a.perms), effective: { software: a.perms.software && settings.devMode() }, writes: a.writes, reads: a.reads, denied: a.denied, recent: (a.recent || []).slice(0, 8), firstSeen: a.firstSeen, lastSeen: a.lastSeen, online: false };
  }

  function adoptRolesProject() {
    try {
      if (settings.projects().length) return;
      const sd = typeof opts.stateDir === 'function' ? opts.stateDir() : opts.stateDir;
      if (!sd) return;
      const file = path.join(sd, 'sansan-roles', 'projects.json');
      if (!fs.existsSync(file)) return;
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      const list = Array.isArray(data && data.projects) ? data.projects : [];
      const cur = list.find((p) => p && p.id === data.currentId);
      if (!cur || typeof cur.path !== 'string' || !path.isAbsolute(cur.path)) return;
      if (!fs.existsSync(cur.path) || !fs.statSync(cur.path).isDirectory()) return;
      settings.addProject(cur.path);
      emit({ type: 'state' });
    } catch (_) {}
  }
  function state() {
    adoptRolesProject();
    return {
      devMode: settings.devMode(),
      flags: settings.flags(),
      projects: settings.projects(),
      active: settings.active(),
      agents: perms.list().map(publicAgent),
      endpoint,
      ui: settings.ui(),
    };
  }

  function scanProject(ref) {
    const p = projectRef(ref);
    const res = cluster.scan(p.root);
    const stats = blocksOf(p).fileStats();
    const writers = {};
    for (const a of perms.list()) {
      for (const w of a.recent || []) {
        if (w.project !== p.id) continue;
        const s = writers[w.rel] || (writers[w.rel] = {});
        s[a.name] = (s[a.name] || 0) + 1;
      }
    }
    const hot = [];
    const nowMs = Date.now();
    for (const v of activity.values()) if (v.project === p.id && nowMs - v.at < ACTIVE_MS) hot.push(v);
    watchProject(p, res.files);
    return Object.assign(res, { project: p, stats, writers, active: hot });
  }

  // Reads only text. Known binary extensions are rejected by name; anything else is
  // sniffed for a NUL byte in the first SNIFF_BYTES so unknown formats never get
  // silently decoded as UTF-8 (which produced mojibake for PNG/ICO/ZIP before).
  function assertTextFile(abs, rel, known) {
    let st = known;
    if (!st) {
      try {
        st = fs.statSync(abs);
      } catch (_) {
        throw fail(404, '文件不存在：' + rel);
      }
    }
    if (!st.isFile()) throw fail(400, '不是文件：' + rel, 'not_a_file');
    let fd;
    try {
      fd = fs.openSync(abs, 'r');
    } catch (err) {
      throw fail(err && err.code === 'ENOENT' ? 404 : 403, '无法读取：' + rel, 'read_failed');
    }
    let head = Buffer.alloc(0);
    try {
      const n = Math.min(st.size, SNIFF_BYTES);
      if (n > 0) {
        head = Buffer.alloc(n);
        fs.readSync(fd, head, 0, n, 0);
      }
    } finally {
      fs.closeSync(fd);
    }
    if (cluster.isBinaryName(rel) || head.includes(0)) {
      throw fail(415, '二进制/资源文件不能按文本打开：' + rel + '（可改为导出原件或在预览中查看）', 'binary_file_not_text');
    }
    return st;
  }

  function readTextFile(abs, rel, known) {
    assertTextFile(abs, rel, known);
    return fs.readFileSync(abs, 'utf8');
  }

  function readFile(ref, rel) {
    const p = projectRef(ref);
    const hit = fileIn(p, rel);
    if (!fs.existsSync(hit.abs)) throw fail(404, '文件不存在：' + hit.rel);
    let st;
    try {
      st = fs.statSync(hit.abs);
    } catch (_) {
      throw fail(404, '文件不存在：' + hit.rel);
    }
    if (!st.isFile()) throw fail(400, '不是文件：' + hit.rel, 'not_a_file');
    if (st.size > MAX_READ) throw fail(413, '文件过大');
    const text = readTextFile(hit.abs, hit.rel, st);
    if (isArchivePath(hit.rel)) return { project: p.id, file: hit.rel, text, blocks: [], archive: true };
    const res = blocksOf(p).sync(hit.rel);
    return { project: p.id, file: hit.rel, text: res.text, blocks: res.blocks, fixes: res.fixes, size: st.size, mtime: st.mtimeMs };
  }

  function writeFileAs(ref, rel, content, by) {
    const p = projectRef(ref);
    const hit = fileIn(p, rel);
    if (isArchivePath(hit.rel)) throw fail(403, '归档目录只能由 Sansan 写入', 'ARCHIVE_LOCKED');
    let before = '';
    try { before = fs.existsSync(hit.abs) ? fs.readFileSync(hit.abs, 'utf8') : ''; } catch (_) { before = ''; }
    const diff = diffStat(before, String(content == null ? '' : content));
    writeAtomic(hit.abs, String(content == null ? '' : content));
    touch(p, hit.rel, by, { action: 'write', kind: '写入', added: diff.added, removed: diff.removed });
    const res = blocksOf(p).sync(hit.rel, { by });
    emit({ type: 'blocks', project: p.id, rel: hit.rel, by: by || '', action: 'write', kind: '写入', at: Date.now(), added: diff.added, removed: diff.removed });
    return { project: p.id, file: hit.rel, blocks: res.blocks, fixes: res.fixes };
  }

  function blockOp(ref, fn, meta) {
    const p = projectRef(ref);
    const out = fn(blocksOf(p), p);
    if (out && out.file) {
      const m = typeof meta === 'function' ? meta(out) : (meta || {});
      emit(Object.assign({ type: 'blocks', project: p.id, rel: out.file, at: Date.now() }, m || {}));
      // 工作台写盘也登记活动（touch）：文件监听器随后收到的回声会被跳过，
      // 不会把切版本/确认/保存误当成盘外改动去清掉版本面板或待刷新事件。
      if (m && m.by) {
        touch(p, out.file, m.by, {
          action: m.action || '',
          kind: m.kind || '',
          block: m.block || '',
          version: m.version || '',
          added: typeof m.added === 'number' ? m.added : out.added,
          removed: typeof m.removed === 'number' ? m.removed : out.removed,
        });
      }
    }
    return out;
  }

  const ui = {
    state,
    setDevMode: ({ on }) => {
      settings.setDevMode(on);
      emit({ type: 'state' });
      return state();
    },
    addProject: ({ root, cat }) => {
      const p = settings.addProject(root, { cat });
      emit({ type: 'state' });
      return { project: p, state: state() };
    },
    removeProject: ({ id }) => {
      unwatch(id);
      settings.removeProject(id);
      emit({ type: 'state' });
      return state();
    },
    setActive: ({ id }) => {
      settings.setActive(id);
      return state();
    },
    setCategory: ({ id, cat }) => settings.setCategory(id, cat),
    setUi: ({ patch }) => settings.ui(patch),
    scan: ({ project }) => scanProject(project),
    read: ({ project, rel }) => readFile(project, rel),
    confirm: ({ project, rel, ids }) => blockOp(project, (b) => b.confirm(rel, ids, { by: '用户' }), (out) => ({ by: '用户', action: 'confirm', kind: '确认', block: (out.confirmed && out.confirmed[0] ? String(out.confirmed[0]).slice(0, 5) : ''), blocks: out.confirmed || [] })),
    addBlock: ({ project, rel, line, cat }) => blockOp(project, (b, p) => b.addBlock(rel, line, cat || p.cat || 'AA'), (out) => ({ by: '用户', action: 'addBlock', kind: '新块', block: out.created ? String(out.created).slice(0, 5) : '', created: out.created || '' })),
    autoTag: ({ project, rel, cat }) => blockOp(project, (b, p) => b.autoTag(rel, cat || p.cat || 'AA'), { by: '用户', action: 'autoTag', kind: '自动标记' }),
    history: ({ project, id }) => blocksOf(projectRef(project)).history(id),
    historyBody: ({ project, id, index }) => blocksOf(projectRef(project)).historyBody(id, index),
    versions: ({ project, rel, id }) => blocksOf(projectRef(project)).versions(rel, id),
    applyVersion: ({ project, rel, id, version, by }) => blockOp(project, (b) => b.applyVersion(id, version, { by: by || '版本切换' }), (out) => ({ by: by || '版本切换', action: 'applyVersion', kind: '版本切换', block: String(id || '').slice(0, 5), version: version || '', applied: out.applied || '' })),
    restore: ({ project, id, index }) => blockOp(project, (b) => b.restore(id, index, { by: '恢复' }), (out) => ({ by: '恢复', action: 'restore', kind: '恢复', block: String(id || '').slice(0, 5), index })),
    bumpVersion: ({ project, id }) => blockOp(project, (b) => b.bumpVersion(id, { by: '用户' }), (out) => ({ by: '用户', action: 'bumpVersion', kind: '升版本', block: String(id || '').slice(0, 5) })),
    saveUserEdit: ({ project, rel, text, oldText, by }) => {
      const p = projectRef(project);
      const hit = fileIn(p, rel);
      if (isArchivePath(hit.rel)) throw fail(403, '归档目录只能由 Sansan 写入', 'ARCHIVE_LOCKED');
      if (!fs.existsSync(hit.abs)) throw fail(404, '文件不存在：' + hit.rel);
      if (typeof text !== 'string') throw fail(400, '保存内容必须是文本', 'invalid_text');
      if (Buffer.byteLength(text, 'utf8') > MAX_READ * 2) throw fail(413, '文件过大', 'too_large');
      assertTextFile(hit.abs, hit.rel);
      // 用户编辑期间若磁盘文件被其它 Agent 改写：拒绝静默覆盖，保留草稿让用户取消后重新打开再改。
      if (typeof oldText === 'string') {
        let diskNow = '';
        try { diskNow = fs.readFileSync(hit.abs, 'utf8'); } catch (_) { diskNow = ''; }
        if (diskNow.replace(/\r\n/g, '\n') !== oldText.replace(/\r\n/g, '\n')) {
          throw fail(409, '文件在编辑期间已被外部修改，未保存覆盖；请取消编辑后重新打开文件再改', 'file.stale');
        }
      }
      const who = by || '用户';
      const out = blockOp(p.id, (b) => b.saveUserEdit(hit.rel, text, { by: who, kind: '用户' }), (o) => ({
        by: who, action: 'saveUserEdit', kind: '用户编辑',
        block: (o.changed && o.changed[0]) || (o.created && o.created[0]) || '',
        changed: o.changed || [], created: o.created || [], pending: o.pending || [],
        added: o.added, removed: o.removed,
      }));
      return out;
    },
    archiveList: ({ project }) => archiveOf(projectRef(project)).list(),
    archiveRead: ({ project, path: p }) => {
      const arch = archiveOf(projectRef(project));
      const src = insideRoot(arch.dir, p);
      if (src && fs.existsSync(src.abs)) assertTextFile(src.abs, ARCHIVE_NAME + '/' + src.rel);
      return arch.read(p);
    },
    archiveMoveIn: ({ project, rel, cat }) => archiveOf(projectRef(project)).moveIn(rel, cat),
    archiveRestore: ({ project, path: p }) => archiveOf(projectRef(project)).restore(p),
    archiveExtract: ({ project, rel }) => archiveOf(projectRef(project)).extractAnnotations(rel),
    archiveStrip: ({ project, rel }) => {
      const p = projectRef(project);
      const out = archiveOf(p).stripAnnotations(rel);
      blocksOf(p).sync(rel, { by: '注释移出' });
      return out;
    },
    archiveMoveOut: ({ project, dest }) => {
      const p = projectRef(project);
      blocksByRoot.delete(p.root);
      return archiveOf(p).moveOut(dest);
    },
    extList: () => extensions.list(),
    extInspect: async ({ source }) => (typeof extensions.inspectAny === 'function' ? extensions.inspectAny(source) : extensions.inspect(source)),
    extInstall: async ({ sources, replace }) => {
      const out = typeof extensions.installAny === 'function' ? await extensions.installAny(sources, { replace }) : extensions.install(sources, { replace });
      emit({ type: 'ext' });
      return out;
    },
    extMarket: ({ source }) => extensions.market(source),
    extMarketInstall: async ({ source, ids, replace }) => {
      const out = await extensions.installMarket(source, { ids: Array.isArray(ids) ? ids : [], replace: !!replace });
      emit({ type: 'ext' });
      return out;
    },
    extSetEnabled: ({ type, id, on }) => {
      const out = extensions.setEnabled(type, id, on);
      emit({ type: 'ext' });
      return out;
    },
    extRemove: ({ type, id }) => {
      const out = extensions.remove(type, id);
      emit({ type: 'ext' });
      return out;
    },
    extConfigPatch: () => extensions.configPatch(),
    extRestarted: () => {
      extensions.markRestarted();
      return extensions.list();
    },
    setPerm: ({ name, perm, on }) => {
      const a = perms.set(name, perm, on);
      emit({ type: 'agents' });
      return publicAgent(a);
    },
    removeAgent: ({ name }) => {
      perms.remove(name);
      emit({ type: 'agents' });
      return state();
    },
  };

  function call(op, args) {
    const fn = Object.prototype.hasOwnProperty.call(ui, op) ? ui[op] : null;
    if (!fn) throw fail(404, '未知操作：' + op);
    return fn(args && typeof args === 'object' ? args : {});
  }

  function gate(name, perm, target) {
    if (!perms.can(name, perm)) {
      perms.note(name, 'denied');
      emit({ type: 'agents', denied: { name, perm } });
      const need = perm === 'software' && !settings.devMode() ? 'devMode' : perm;
      throw fail(403, 'permission denied: ' + need + (target ? ' (' + target + ')' : ''), 'PERMISSION_DENIED');
    }
  }

  const agent = {
    register: (name, meta) => {
      const a = perms.ensure(name, meta);
      emit({ type: 'agents' });
      return publicAgent(a);
    },
    status: (name) => {
      const a = perms.get(name);
      return { agent: a ? publicAgent(a) : null, devMode: settings.devMode(), projects: settings.projects().map((p) => ({ id: p.id, name: p.name, root: p.root, active: p.id === settings.active() })), perms: PERMS };
    },
    projects: () => settings.projects().map((p) => ({ id: p.id, name: p.name, root: p.root })),
    listFiles: (name, { project, dir }) => {
      gate(name, 'read');
      const p = projectRef(project);
      const res = cluster.scan(p.root);
      const allowNotes = perms.can(name, 'notes');
      const prefix = dir ? toPosix(dir).replace(/\/+$/, '') + '/' : '';
      const files = res.files.filter((f) => (allowNotes || !f.archive) && (!prefix || f.rel.startsWith(prefix))).map((f) => ({ rel: f.rel, kind: f.kind, binary: f.binary, size: f.size }));
      return { project: p.id, files, total: res.total, limit: res.limit, truncated: res.truncated, failed: res.failed, errors: res.errors };
    },
    read: (name, { project, path: rel }) => {
      gate(name, 'read', rel);
      const p = projectRef(project);
      const hit = fileIn(p, rel);
      if (isArchivePath(hit.rel)) gate(name, 'notes', rel);
      const out = readFile(p.id, hit.rel);
      perms.note(name, 'read');
      const withNotes = perms.can(name, 'notes');
      return { project: p.id, path: out.file, text: withNotes || out.archive ? out.text : annotations.project(out.text, out.file), annotations: withNotes ? 'included' : 'hidden', blocks: out.blocks.map((b) => ({ id: b.id, label: b.label, line: b.line + 1, mainLine: b.mainLine, status: b.status })) };
    },
    annotations: (name, { project, path: rel }) => {
      gate(name, 'notes', rel);
      const p = projectRef(project);
      const hit = fileIn(p, rel);
      if (!fs.existsSync(hit.abs)) throw fail(404, '文件不存在：' + hit.rel);
      return { project: p.id, path: hit.rel, notes: annotations.notes(readTextFile(hit.abs, hit.rel), hit.rel) };
    },
    write: (name, { project, path: rel, content }) => {
      gate(name, 'write', rel);
      const p = projectRef(project);
      const hit = fileIn(p, rel);
      if (isSoftware(hit.abs)) gate(name, 'software', rel);
      const out = writeFileAs(p.id, hit.rel, content, perms.get(name).name);
      perms.note(name, 'write', { project: p.id, rel: hit.rel });
      emit({ type: 'agents' });
      return { project: p.id, path: out.file, blocks: out.blocks.map((b) => ({ id: b.id, label: b.label, status: b.status })), fixes: out.fixes };
    },
    editBlock: (name, { project, id, body }) => {
      gate(name, 'write', id);
      const p = projectRef(project);
      const b = blocksOf(p);
      const entry = b.registry().blocks[String(id || '').slice(0, 5)] || b.registry().blocks[id];
      if (!entry) throw fail(404, '没有这个块号：' + id);
      const hit = fileIn(p, entry.file);
      if (isSoftware(hit.abs)) gate(name, 'software', entry.file);
      const who = perms.get(name).name;
      const out = b.proposeVersion(entry.id, body, { by: who });
      touch(p, entry.file, who, { action: 'propose', kind: '提案', block: out.id, version: out.version.id, added: out.added, removed: out.removed });
      perms.note(name, 'write', { project: p.id, rel: entry.file, block: entry.id });
      emit({ type: 'blocks', project: p.id, rel: entry.file, by: who, action: 'propose', kind: '提案', block: out.id, version: out.version.id, at: Date.now(), added: out.added, removed: out.removed });
      emit({ type: 'agents' });
      const res = b.sync(entry.file);
      return { project: p.id, path: out.file, id: out.id, version: out.version, blocks: res.blocks.map((x) => ({ id: x.id, label: x.label, status: x.status, versions: x.versions, proposals: x.proposals })) };
    },
    blocks: (name, { project, path: rel }) => {
      gate(name, 'read', rel);
      const out = readFile(project, rel);
      return { path: out.file, blocks: out.blocks.map((b) => ({ id: b.id, label: b.label, line: b.line + 1, mainLine: b.mainLine, end: b.end, status: b.status, pendingBy: b.pendingBy })) };
    },
    history: (name, { project, id }) => {
      gate(name, 'notes', id);
      const h = blocksOf(projectRef(project)).history(String(id || '').slice(0, 5));
      return Object.assign({}, h, { current: undefined });
    },
  };

  function setEndpoint(url) {
    endpoint = { url, stdio: externalStdioPath(), node: stdioNode() };
    try {
      writeJson(path.join(settings.dir, 'endpoint.json'), { url, pid: process.pid, at: new Date().toISOString() });
    } catch (_) {}
    emit({ type: 'state' });
  }

  function close() {
    for (const id of [...watchers.keys()]) unwatch(id);
  }

  return { call, agent, state, setEndpoint, close, settings, perms, extensions, ops: Object.keys(ui) };
}

module.exports = { createWorkbench, ACTIVE_MS };
