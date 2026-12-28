'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawnSync } = require('child_process');
const { readJson, writeJson, toPosix } = require('./fsx');
const adapters = require('./plugin-adapters');

const PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const SKIP = new Set(['.git', '.svn', '.hg', '.DS_Store', 'Thumbs.db']);

function frontmatter(text) {
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(String(text || ''));
  if (!m) return null;
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (kv) out[kv[1]] = kv[2].replace(/^["']|["']$/g, '').trim();
  }
  return out;
}

function skillKey(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function copyTree(src, dest) {
  fs.cpSync(src, dest, { recursive: true, filter: (from) => !SKIP.has(path.basename(from)) });
}

function extract(zip) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sansan-ext-'));
  const attempts = process.platform === 'win32'
    ? [['tar', ['-xf', zip, '-C', tmp]], ['powershell', ['-NoProfile', '-Command', 'Expand-Archive -LiteralPath ' + JSON.stringify(zip) + ' -DestinationPath ' + JSON.stringify(tmp) + ' -Force']]]
    : [['unzip', ['-q', '-o', zip, '-d', tmp]], ['tar', ['-xf', zip, '-C', tmp]]];
  for (const [cmd, args] of attempts) {
    const r = spawnSync(cmd, args, { windowsHide: true, stdio: 'ignore', timeout: 120000 });
    if (r.status === 0 && fs.readdirSync(tmp).length) return tmp;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  throw Object.assign(new Error('无法解压：' + path.basename(zip)), { status: 400 });
}

function unwrap(dir) {
  const items = fs.readdirSync(dir).filter((n) => !SKIP.has(n) && n !== '__MACOSX');
  if (items.length === 1 && fs.statSync(path.join(dir, items[0])).isDirectory()) return path.join(dir, items[0]);
  return dir;
}

function inspectDir(dir) {
  const pj = path.join(dir, 'openclaw.plugin.json');
  if (fs.existsSync(pj)) return inspectPlugin(dir);
  const sk = path.join(dir, 'SKILL.md');
  if (fs.existsSync(sk)) return [inspectSkill(dir, sk)];
  const found = [];
  for (const name of fs.readdirSync(dir)) {
    const sub = path.join(dir, name);
    if (!fs.statSync(sub).isDirectory()) continue;
    if (fs.existsSync(path.join(sub, 'openclaw.plugin.json'))) found.push(...inspectPlugin(sub));
    else if (fs.existsSync(path.join(sub, 'SKILL.md'))) found.push(inspectSkill(sub, path.join(sub, 'SKILL.md')));
  }
  if (!found.length) throw Object.assign(new Error('没有找到 openclaw.plugin.json 或 SKILL.md'), { status: 400 });
  return found;
}

function inspectPlugin(dir) {
  const manifest = readJson(path.join(dir, 'openclaw.plugin.json'), null);
  if (!manifest || typeof manifest !== 'object') throw Object.assign(new Error('openclaw.plugin.json 无法解析'), { status: 400 });
  const id = String(manifest.id || '').trim();
  if (!PLUGIN_ID.test(id)) throw Object.assign(new Error('插件 id 不合法：' + id), { status: 400 });
  const pkg = readJson(path.join(dir, 'package.json'), {});
  const entries = (pkg.openclaw && Array.isArray(pkg.openclaw.extensions) ? pkg.openclaw.extensions : []).map(String);
  const problems = [];
  if (!entries.length) problems.push('package.json 缺少 openclaw.extensions');
  for (const e of entries) if (!fs.existsSync(path.resolve(dir, e))) problems.push('入口不存在：' + e);
  const deps = Object.keys(pkg.dependencies || {});
  const missingDeps = deps.filter((d) => !fs.existsSync(path.join(dir, 'node_modules', ...d.split('/'))));
  return [{ type: 'plugin', id, name: manifest.name || id, description: manifest.description || '', version: pkg.version || '', dir, entries, problems, missingDeps, tools: (manifest.contracts && manifest.contracts.tools) || [] }];
}

function inspectSkill(dir, file) {
  const text = fs.readFileSync(file, 'utf8');
  const fm = frontmatter(text);
  const problems = [];
  if (!fm) problems.push('SKILL.md 缺少 YAML frontmatter');
  else if (!fm.name) problems.push('frontmatter 缺少 name');
  const id = skillKey((fm && fm.name) || path.basename(dir));
  if (!id) problems.push('技能名称为空');
  return { type: 'skill', id, name: (fm && fm.name) || id, description: (fm && fm.description) || '', dir, file, single: false, problems };
}

function inspectFile(file) {
  const text = fs.readFileSync(file, 'utf8');
  const fm = frontmatter(text);
  if (!fm) throw Object.assign(new Error('Markdown 缺少 YAML frontmatter'), { status: 400 });
  const id = skillKey(fm.name || path.basename(file, path.extname(file)));
  const problems = fm.name ? [] : ['frontmatter 缺少 name'];
  return [{ type: 'skill', id, name: fm.name || id, description: fm.description || '', dir: path.dirname(file), file, single: true, problems }];
}

function createExtensions(options) {
  const opts = options || {};
  const root = path.join(opts.userDataDir, 'extensions');
  const pluginsDir = path.join(root, 'plugins');
  const skillsDir = path.join(root, 'skills');
  const offDir = path.join(root, 'skills-disabled');
  const stateDir = typeof opts.stateDir === 'function' ? opts.stateDir : () => opts.stateDir || path.join(opts.userDataDir, 'state');
  const agentHome = typeof opts.agentHome === 'function' ? opts.agentHome : () => opts.agentHome || '';
  const now = typeof opts.now === 'function' ? opts.now : () => new Date().toISOString();
  let restartNeeded = false;
  const ECO_LABEL = { openclaw: 'OpenClaw（龙虾）', claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', hermes: 'Hermes' };

  function externalSources() {
    const v = typeof opts.externalSources === 'function' ? opts.externalSources() : opts.externalSources;
    const list = Array.isArray(v) ? v : v ? [v] : [];
    const seen = new Set();
    const out = [];
    for (const s of list) {
      if (!s) continue;
      const p = path.resolve(String(s));
      if (seen.has(p)) continue;
      seen.add(p);
      out.push(p);
    }
    return out;
  }

  function externalScan() {
    const out = [];
    const seen = new Set();
    for (const src of externalSources()) {
      let cleanup = null;
      try {
        if (!fs.existsSync(src)) continue;
        let target = src;
        if (fs.statSync(src).isFile() && /\.zip$/i.test(src)) {
          cleanup = extract(src);
          target = unwrap(cleanup);
        }
        const res = adapters.detect(target);
        if (res.error) continue;
        for (const d of res.items) {
          const key = d.ecosystem + ':' + d.id + ':' + d.entry;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push(d);
        }
      } catch (_) {
      } finally {
        if (cleanup) fs.rmSync(cleanup, { recursive: true, force: true });
      }
    }
    out.sort(adapters.compareDescriptors);
    return out;
  }

  function regFile() {
    return path.join(stateDir(), 'sansan-extensions.json');
  }

  function load() {
    const r = readJson(regFile(), null);
    const out = r && typeof r === 'object' ? r : {};
    out.version = 1;
    out.plugins = out.plugins && typeof out.plugins === 'object' ? out.plugins : {};
    out.skills = out.skills && typeof out.skills === 'object' ? out.skills : {};
    out.skillDirs = [skillsDir];
    return out;
  }

  function save(r) {
    fs.mkdirSync(skillsDir, { recursive: true });
    writeJson(regFile(), r);
  }

  function core() {
    const home = agentHome();
    if (!home) return [];
    const prod = path.join(home, 'product');
    let names = [];
    try {
      names = fs.readdirSync(prod);
    } catch (_) {
      return [];
    }
    const out = [];
    for (const n of names) {
      const m = readJson(path.join(prod, n, 'openclaw.plugin.json'), null);
      if (m && m.id) out.push({ id: m.id, name: m.name || m.id, description: m.description || '', dir: path.join(prod, n), tools: (m.contracts && m.contracts.tools) || [] });
    }
    return out;
  }

  function runtimeSkills() {
    const home = agentHome();
    if (!home) return 0;
    try {
      return fs.readdirSync(path.join(home, 'runtime', 'skills')).filter((n) => fs.existsSync(path.join(home, 'runtime', 'skills', n, 'SKILL.md'))).length;
    } catch (_) {
      return 0;
    }
  }

  function list() {
    const r = load();
    const plugins = Object.entries(r.plugins).map(([id, p]) => {
      const live = fs.existsSync(p.path) ? inspectPlugin(p.path)[0] : null;
      return { id, name: p.name || id, description: p.description || '', version: p.version || '', path: p.path, enabled: p.enabled !== false, installedAt: p.installedAt, exists: !!live, problems: live ? live.problems : ['目录缺失'], missingDeps: live ? live.missingDeps : [], tools: live ? live.tools : [] };
    });
    const skills = Object.entries(r.skills).map(([id, s]) => {
      const dir = path.join(s.enabled === false ? offDir : skillsDir, id);
      return { id, name: s.name || id, description: s.description || '', enabled: s.enabled !== false, installedAt: s.installedAt, path: dir, exists: fs.existsSync(path.join(dir, 'SKILL.md')) };
    });
    return { core: core(), plugins, skills, runtimeSkills: runtimeSkills(), external: externalScan(), registry: regFile(), dirs: { plugins: pluginsDir, skills: skillsDir }, restartNeeded };
  }

  function inspectPath(dir, cleanup) {
    let nativeErr = null;
    try {
      return { items: inspectDir(dir), external: [], cleanup };
    } catch (err) {
      nativeErr = err;
    }
    const res = adapters.detect(dir);
    if (res.items.length) return { items: res.imports, external: res.items, cleanup };
    throw nativeErr;
  }

  function inspect(source) {
    const src = path.resolve(String(source || ''));
    if (!source || !fs.existsSync(src)) throw Object.assign(new Error('路径不存在'), { status: 400 });
    const st = fs.statSync(src);
    if (st.isDirectory()) return inspectPath(src, null);
    if (/\.zip$/i.test(src)) {
      const tmp = extract(src);
      try {
        return inspectPath(unwrap(tmp), tmp);
      } catch (err) {
        fs.rmSync(tmp, { recursive: true, force: true });
        throw err;
      }
    }
    if (/\.md$/i.test(src)) {
      try {
        return { items: inspectFile(src), external: [], cleanup: null };
      } catch (err) {
        const res = adapters.detect(src);
        if (res.items.length) return { items: res.imports, external: res.items, cleanup: null };
        throw err;
      }
    }
    throw Object.assign(new Error('只支持文件夹、.zip 或 SKILL.md'), { status: 400 });
  }

  function install(sources, options) {
    const replace = !!(options && options.replace);
    const list0 = Array.isArray(sources) ? sources : [sources];
    const r = load();
    const coreIds = new Set(core().map((c) => c.id));
    const installed = [];
    const rejected = [];
    for (const source of list0) {
      let found;
      try {
        found = inspect(source);
      } catch (err) {
        rejected.push({ source: String(source), error: err.message });
        continue;
      }
      try {
        const external = Array.isArray(found.external) ? found.external : [];
        for (const d of external) {
          if (d.compat === 'read-only') {
            rejected.push({ source: String(source), id: d.id, error: '不支持安装：' + (ECO_LABEL[d.ecosystem] || d.ecosystem) + '（' + d.ecosystem + '）的兼容级别为 read-only（只读），不能运行外部代码' });
          }
        }
        if (!found.items.length && external.length && !external.some((d) => d.compat === 'read-only')) {
          rejected.push({ source: String(source), error: '没有可安装的内容' });
        }
        for (const item of found.items) {
          if (item.problems.length) {
            rejected.push({ source: String(source), id: item.id, error: item.problems.join('；') });
            continue;
          }
          if (item.type === 'plugin') {
            if (coreIds.has(item.id)) {
              rejected.push({ source: String(source), id: item.id, error: '与核心插件同名' });
              continue;
            }
            const dest = path.join(pluginsDir, item.id);
            if (fs.existsSync(dest)) {
              if (!replace) {
                rejected.push({ source: String(source), id: item.id, error: '已安装', exists: true });
                continue;
              }
              fs.rmSync(dest, { recursive: true, force: true });
            }
            copyTree(item.dir, dest);
            r.plugins[item.id] = { path: dest, enabled: true, name: item.name, description: item.description, version: item.version, installedAt: now(), source: toPosix(String(source)) };
            restartNeeded = true;
            installed.push({ type: 'plugin', id: item.id, missingDeps: item.missingDeps });
          } else {
            const dest = path.join(skillsDir, item.id);
            const off = path.join(offDir, item.id);
            if (fs.existsSync(dest) || fs.existsSync(off)) {
              if (!replace) {
                rejected.push({ source: String(source), id: item.id, error: '已安装', exists: true });
                continue;
              }
              fs.rmSync(dest, { recursive: true, force: true });
              fs.rmSync(off, { recursive: true, force: true });
            }
            if (item.single) {
              fs.mkdirSync(dest, { recursive: true });
              if (item.content) fs.writeFileSync(path.join(dest, 'SKILL.md'), item.content);
              else fs.copyFileSync(item.file, path.join(dest, 'SKILL.md'));
            } else copyTree(item.dir, dest);
            r.skills[item.id] = { name: item.name, description: item.description, enabled: true, installedAt: now(), source: toPosix(String(source)) };
            installed.push({ type: 'skill', id: item.id });
          }
        }
      } finally {
        if (found.cleanup) fs.rmSync(found.cleanup, { recursive: true, force: true });
      }
    }
    if (installed.length) save(r);
    return { installed, rejected, restartNeeded, list: list() };
  }

  function setEnabled(type, id, on) {
    const r = load();
    if (type === 'plugin') {
      if (!r.plugins[id]) throw Object.assign(new Error('插件未安装：' + id), { status: 404 });
      r.plugins[id].enabled = Boolean(on);
      restartNeeded = true;
    } else {
      const s = r.skills[id];
      if (!s) throw Object.assign(new Error('技能未安装：' + id), { status: 404 });
      const from = path.join(s.enabled === false ? offDir : skillsDir, id);
      const to = path.join(on ? skillsDir : offDir, id);
      if (from !== to && fs.existsSync(from)) {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.rmSync(to, { recursive: true, force: true });
        fs.renameSync(from, to);
      }
      s.enabled = Boolean(on);
    }
    save(r);
    return list();
  }

  function remove(type, id) {
    const r = load();
    if (type === 'plugin') {
      if (!r.plugins[id]) throw Object.assign(new Error('插件未安装：' + id), { status: 404 });
      fs.rmSync(path.join(pluginsDir, id), { recursive: true, force: true });
      delete r.plugins[id];
      restartNeeded = true;
    } else {
      if (!r.skills[id]) throw Object.assign(new Error('技能未安装：' + id), { status: 404 });
      fs.rmSync(path.join(skillsDir, id), { recursive: true, force: true });
      fs.rmSync(path.join(offDir, id), { recursive: true, force: true });
      delete r.skills[id];
    }
    save(r);
    return list();
  }

  function configPatch() {
    const r = load();
    const paths = [];
    const entries = {};
    for (const [id, p] of Object.entries(r.plugins)) {
      if (!fs.existsSync(p.path)) continue;
      paths.push(p.path);
      entries[id] = { enabled: p.enabled !== false };
    }
    return { pluginPaths: paths, pluginEntries: entries, skillDirs: [skillsDir] };
  }

  /* ── 通用插件市场 / 远程地址安装（Claude / Codex / OpenCode / OpenClaw / npm / GitHub）── */

  const REMOTE_LIMIT = 30 * 1024 * 1024;

  function bad(message, status) {
    return Object.assign(new Error(message), { status: status || 400 });
  }

  function slug(raw, fallback) {
    const s = String(raw || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '')
      .slice(0, 56);
    return s || fallback || 'item';
  }

  function isRemote(source) {
    const s = String(source || '').trim();
    return /^(?:https?:\/\/|github:|npm:)/i.test(s) || /^[a-z][a-z0-9+.-]*:\/\//i.test(s);
  }

  function rmQuiet(...dirs) {
    for (const d of dirs) {
      if (!d) continue;
      try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    }
  }

  function downloadFile(url, dest, redirects) {
    const redirect = redirects || 0;
    return new Promise((resolve, reject) => {
      let u;
      try { u = new URL(url); } catch (_) { return reject(bad('地址不合法：' + url)); }
      if (!/^https?:$/.test(u.protocol)) return reject(bad('地址不合法：只支持 http/https 地址'));
      const mod = u.protocol === 'https:' ? https : http;
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      let req;
      try {
        req = mod.get(u, { headers: { 'User-Agent': 'SansanAgent/1.0', Accept: '*/*' }, timeout: 60000 }, (res) => {
          const status = Number(res.statusCode) || 0;
          if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
            res.resume();
            if (redirect >= 5) return fail(bad('重定向次数过多'));
            let next;
            try { next = new URL(String(res.headers.location), u).toString(); } catch (_) { return fail(bad('重定向地址不合法')); }
            downloadFile(next, dest, redirect + 1).then((v) => { if (!settled) { settled = true; resolve(v); } }, fail);
            return;
          }
          if (status < 200 || status >= 300) {
            res.resume();
            return fail(bad('下载失败：HTTP ' + status));
          }
          const out = fs.createWriteStream(dest);
          let bytes = 0;
          res.on('data', (chunk) => {
            bytes += chunk.length;
            if (bytes > REMOTE_LIMIT) {
              try { req.destroy(); } catch (_) {}
              try { out.destroy(); } catch (_) {}
              fail(bad('下载内容超过 30MB 上限'));
            }
          });
          res.on('error', (err) => { try { out.destroy(); } catch (_) {} fail(bad('下载失败：' + ((err && err.message) || String(err)))); });
          out.on('error', (err) => fail(bad('写入下载文件失败：' + ((err && err.message) || String(err)))));
          out.on('finish', () => {
            if (settled) return;
            settled = true;
            out.close(() => resolve({ bytes, contentType: String(res.headers['content-type'] || ''), url: u.toString() }));
          });
          res.pipe(out);
        });
      } catch (err) {
        return fail(bad('下载失败：' + ((err && err.message) || String(err))));
      }
      req.on('timeout', () => { try { req.destroy(new Error('timeout')); } catch (_) {} });
      req.on('error', (err) => fail(bad('下载失败：' + ((err && err.message) || String(err)))));
    });
  }

  function extractArchive(file) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sansan-ext-arc-'));
    const attempts = process.platform === 'win32'
      ? [['tar', ['-xf', file, '-C', tmp]], ['powershell', ['-NoProfile', '-Command', 'Expand-Archive -LiteralPath ' + JSON.stringify(file) + ' -DestinationPath ' + JSON.stringify(tmp) + ' -Force']]]
      : [['tar', ['-xf', file, '-C', tmp]], ['unzip', ['-q', '-o', file, '-d', tmp]]];
    for (const [cmd, args] of attempts) {
      const r = spawnSync(cmd, args, { windowsHide: true, stdio: 'ignore', timeout: 120000 });
      if (r.status === 0 && fs.existsSync(tmp) && fs.readdirSync(tmp).length) return tmp;
    }
    rmQuiet(tmp);
    throw bad('无法解压：' + path.basename(String(file || '')));
  }

  function looksLikeZip(file) {
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const b = Buffer.alloc(2);
        fs.readSync(fd, b, 0, 2, 0);
        return b[0] === 0x50 && b[1] === 0x4b;
      } finally { fs.closeSync(fd); }
    } catch (_) { return false; }
  }

  function looksLikeGzip(file) {
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const b = Buffer.alloc(2);
        fs.readSync(fd, b, 0, 2, 0);
        return b[0] === 0x1f && b[1] === 0x8b;
      } finally { fs.closeSync(fd); }
    } catch (_) { return false; }
  }

  function prepareDownloaded(file, tmpRoot) {
    if (looksLikeZip(file) || looksLikeGzip(file)) {
      const extracted = extractArchive(file);
      return { path: unwrap(extracted), cleanup: () => rmQuiet(tmpRoot, extracted) };
    }
    if (/\.(?:md|json)$/i.test(file)) return { path: file, cleanup: () => rmQuiet(tmpRoot) };
    throw bad('无法识别的下载文件类型（支持 zip / tar.gz / SKILL.md / 市场清单 JSON）');
  }

  function npmPack(spec) {
    const clean = String(spec || '').trim();
    if (!clean) throw bad('npm 地址缺少包名，例如 npm:@scope/plugin');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sansan-npm-'));
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const r = spawnSync(npm, ['pack', clean, '--pack-destination', tmpRoot, '--silent'], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 120000,
      shell: process.platform === 'win32',
    });
    if (r.status !== 0) {
      rmQuiet(tmpRoot);
      const msg = String((r.stderr || r.stdout || '') + '').trim().split(/\r?\n/).filter(Boolean).pop() || '请确认已安装 npm 且网络可用';
      throw bad('npm 下载失败：' + msg.slice(0, 180));
    }
    let tgz = '';
    try {
      const names = fs.readdirSync(tmpRoot);
      tgz = names.find((n) => /\.tgz$/i.test(n)) || '';
      if (!tgz) throw bad('npm pack 没有产出 .tgz');
      const extracted = extractArchive(path.join(tmpRoot, tgz));
      return { path: unwrap(extracted), cleanup: () => rmQuiet(tmpRoot, extracted) };
    } catch (err) {
      rmQuiet(tmpRoot);
      throw err;
    }
  }

  async function fetchRemote(source) {
    const raw = String(source || '').trim();
    if (!isRemote(raw)) throw bad('不是远程地址：' + raw);
    if (/^npm:/i.test(raw)) return npmPack(raw.slice(4));
    let repo = '';
    let refs = [];
    if (/^github:/i.test(raw)) {
      const m = /^([\w.-]+\/[\w.-]+)(?:#(.+))?$/.exec(raw.slice(7).trim());
      if (!m) throw bad('GitHub 地址格式应为 github:owner/repo 或 github:owner/repo#branch');
      repo = m[1];
      refs = m[2] ? [m[2]] : ['main', 'master'];
    } else if (/^https?:\/\//i.test(raw)) {
      const gh = /^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/tree\/([^/?#]+))?\/?(?:[?#].*)?$/i.exec(raw);
      if (gh) {
        repo = gh[1] + '/' + gh[2];
        refs = gh[3] ? [gh[3]] : ['main', 'master'];
      }
    }
    if (repo) {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sansan-gh-'));
      let lastErr = null;
      for (const ref of refs) {
        const cleanRef = String(ref).split('/').map((seg) => encodeURIComponent(seg)).join('/');
        const zurl = 'https://codeload.github.com/' + repo + '/zip/refs/heads/' + cleanRef;
        const file = path.join(tmpRoot, 'repo-' + cleanRef.replace(/[^\w.-]/g, '_') + '.zip');
        try {
          await downloadFile(zurl, file);
          const extracted = extractArchive(file);
          return { path: unwrap(extracted), cleanup: () => rmQuiet(tmpRoot, extracted) };
        } catch (err) {
          lastErr = err;
          try { fs.rmSync(file, { force: true }); } catch (_) {}
        }
      }
      rmQuiet(tmpRoot);
      throw lastErr || bad('GitHub 仓库下载失败：' + repo);
    }
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sansan-dl-'));
    let fileName = 'download.bin';
    try {
      const u = new URL(raw);
      fileName = decodeURIComponent((u.pathname.split('/').pop() || 'download.bin')).replace(/[^\w.@-]+/g, '_') || 'download.bin';
    } catch (_) {
      rmQuiet(tmpRoot);
      throw bad('地址不合法：' + raw);
    }
    const file = path.join(tmpRoot, fileName);
    try {
      await downloadFile(raw, file);
      return prepareDownloaded(file, tmpRoot);
    } catch (err) {
      rmQuiet(tmpRoot);
      throw err;
    }
  }

  const MARKET_NAMES = new Set(['marketplace.json', 'plugins-marketplace.json', 'plugins.json']);

  function isMarketFileName(name) {
    const base = String(name || '').toLowerCase();
    return MARKET_NAMES.has(base) || /market/i.test(base);
  }

  function findMarketFile(dir) {
    const names = ['.claude-plugin/marketplace.json', 'marketplace.json', 'plugins-marketplace.json', 'plugins.json'];
    for (const rel of names) {
      const abs = path.join(dir, ...rel.split('/'));
      try {
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return abs;
      } catch (_) { /* ignore */ }
    }
    return '';
  }

  function guessEcosystem(entry, src) {
    const explicit = String((entry && entry.ecosystem) || '').toLowerCase();
    if (explicit) return explicit;
    const hay = [entry && entry.name, entry && entry.description, entry && entry.source && entry.source.ecosystem, ...(Array.isArray(entry && entry.keywords) ? entry.keywords : []), src]
      .filter(Boolean).join(' ').toLowerCase();
    if (/claude|anthropic/.test(hay)) return 'claude';
    if (/codex|openai/.test(hay)) return 'codex';
    if (/opencode/.test(hay)) return 'opencode';
    if (/hermes/.test(hay)) return 'hermes';
    if (/openclaw|clawhub/.test(hay)) return 'openclaw';
    return 'generic';
  }

  function parseMarketEntries(manifest, baseUrl, marketRoot) {
    const list = Array.isArray(manifest)
      ? manifest
      : (Array.isArray(manifest && manifest.plugins) ? manifest.plugins
        : (Array.isArray(manifest && manifest.items) ? manifest.items
          : (Array.isArray(manifest && manifest.extensions) ? manifest.extensions : [])));
    const out = [];
    const used = new Set();
    const resolveRel = (s) => {
      if (!s) return '';
      if (/^(https?:|github:|npm:)/i.test(s)) return s;
      if (baseUrl) {
        try { return new URL(s, baseUrl).toString(); } catch (_) { /* fall back to local */ }
      }
      return path.resolve(marketRoot, s);
    };
    list.forEach((e, idx) => {
      if (!e || typeof e !== 'object') return;
      const name = String(e.name || e.id || e.title || ('plugin-' + (idx + 1))).trim();
      const rawSrc = e.source != null ? e.source : (e.path != null ? e.path : (e.url || e.repo || e.package || e.npm || ''));
      let src = '';
      if (typeof rawSrc === 'string') {
        src = resolveRel(rawSrc.trim());
      } else if (rawSrc && typeof rawSrc === 'object') {
        const kind = String(rawSrc.source || rawSrc.type || '').toLowerCase();
        if (kind === 'github' || rawSrc.repo) src = 'github:' + String(rawSrc.repo || rawSrc.path || '') + (rawSrc.ref ? '#' + rawSrc.ref : (rawSrc.sha ? '#' + rawSrc.sha : ''));
        else if (kind === 'npm' || rawSrc.package || rawSrc.npm) src = 'npm:' + String(rawSrc.package || rawSrc.npm || rawSrc.name || '');
        else if (rawSrc.url || rawSrc.git || kind === 'url' || kind === 'git') src = String(rawSrc.url || rawSrc.git || '');
        else if (rawSrc.path) src = resolveRel(String(rawSrc.path).trim());
      }
      const id = slug(name, 'plugin-' + (idx + 1));
      let uid0 = id;
      let n = 2;
      while (used.has(uid0)) { uid0 = id + '-' + n; n += 1; }
      used.add(uid0);
      const remote = isRemote(src);
      out.push({
        id: uid0,
        name,
        description: String(e.description || e.desc || e.summary || '').replace(/\s+/g, ' ').slice(0, 400),
        version: String(e.version || ''),
        author: String((e.author && (e.author.name || e.author)) || (manifest && manifest.owner && (manifest.owner.name || manifest.owner)) || ''),
        ecosystem: guessEcosystem(e, src),
        kind: String(e.kind || e.type || (/skill/i.test(String(e.name || '') + ' ' + String(e.description || '')) ? 'skill' : 'plugin')),
        source: src,
        remote,
        exists: src && !remote ? fs.existsSync(src) : undefined,
      });
    });
    return out;
  }

  async function openMarket(source) {
    const raw = String(source || '').trim();
    if (!raw) throw bad('缺少插件市场地址');
    let local = '';
    let cleanup = null;
    let baseUrl = '';
    if (isRemote(raw)) {
      const got = await fetchRemote(raw);
      local = got.path;
      cleanup = got.cleanup;
      if (/^https?:\/\//i.test(raw) && !/\.(?:zip|tgz|tar\.gz)(?:[?#].*)?$/i.test(raw)) baseUrl = raw;
    } else {
      const abs = path.resolve(raw);
      if (!fs.existsSync(abs)) throw bad('地址不存在：' + raw);
      if (fs.statSync(abs).isDirectory()) local = abs;
      else if (/\.zip$/i.test(abs) || looksLikeZip(abs)) {
        const extracted = extractArchive(abs);
        local = unwrap(extracted);
        cleanup = () => rmQuiet(extracted);
      } else local = abs;
    }
    try {
      let manifestFile = '';
      if (fs.existsSync(local) && fs.statSync(local).isFile()) manifestFile = local;
      else if (fs.existsSync(local) && fs.statSync(local).isDirectory()) manifestFile = findMarketFile(local);
      if (!manifestFile) {
        const err = bad('不是插件市场清单（未找到 marketplace.json）');
        err.notMarket = true;
        throw err;
      }
      let manifest;
      try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); } catch (_) { throw bad('市场清单 JSON 无法解析'); }
      if (!manifest || typeof manifest !== 'object') throw bad('市场清单格式不正确');
      // Claude 市场：.claude-plugin/marketplace.json 的相对 source 相对市场根目录解析
      const parent = path.dirname(manifestFile);
      const marketRoot = path.basename(parent) === '.claude-plugin' ? path.dirname(parent) : parent;
      const entries = parseMarketEntries(manifest, baseUrl, marketRoot);
      if (!entries.length) throw bad('市场清单里没有可安装的插件条目');
      return {
        info: {
          name: String(manifest.name || path.basename(marketRoot)),
          description: String(manifest.description || ''),
          version: String(manifest.version || ''),
          owner: manifest.owner ? (manifest.owner.name || String(manifest.owner)) : '',
          entries,
        },
        cleanup,
      };
    } catch (err) {
      if (cleanup) cleanup();
      throw err;
    }
  }

  async function market(source) {
    const mk = await openMarket(source);
    if (mk.cleanup) mk.cleanup();
    return Object.assign({ ok: true, source: String(source || '') }, mk.info);
  }

  async function installMarket(source, options) {
    const opt = options && typeof options === 'object' ? options : {};
    const mk = await openMarket(source);
    try {
      const want = Array.isArray(opt.ids) && opt.ids.length ? new Set(opt.ids.map(String)) : null;
      const chosen = mk.info.entries.filter((e) => !want || want.has(e.id) || want.has(e.name));
      if (!chosen.length) throw bad('没有选中可安装的市场条目');
      const installed = [];
      const rejected = [];
      for (const entry of chosen) {
        if (!entry.source) {
          rejected.push({ source: entry.name, id: entry.id, error: '该市场条目没有可用的下载来源' });
          continue;
        }
        let localPath = entry.source;
        let got = null;
        try {
          if (isRemote(entry.source)) {
            got = await fetchRemote(entry.source);
            localPath = got.path;
          }
          const r = install([localPath], { replace: !!opt.replace });
          r.installed.forEach((x) => installed.push(Object.assign({ market: entry.name, ecosystem: entry.ecosystem }, x)));
          r.rejected.forEach((x) => rejected.push(Object.assign({ market: entry.name }, x)));
        } catch (err) {
          rejected.push({ source: entry.source, id: entry.id, market: entry.name, error: (err && err.message) || String(err) });
        } finally {
          if (got && got.cleanup) got.cleanup();
        }
      }
      const l = list();
      return { installed, rejected, restartNeeded: l.restartNeeded, list: l, market: mk.info.name };
    } finally {
      if (mk.cleanup) mk.cleanup();
    }
  }

  /** 远程/本地统一安装入口：URL / github: / npm: / 市场目录 / 市场清单 / 本地插件技能路径 / zip。 */
  async function installAny(sources, options) {
    const opt = options && typeof options === 'object' ? options : {};
    const rawList = Array.isArray(sources) ? sources : [sources];
    const installed = [];
    const rejected = [];
    for (const raw0 of rawList) {
      const raw = String(raw0 || '').trim();
      if (!raw) continue;
      let got = null;
      try {
        // 直接指向远程 JSON 市场清单：交给 installMarket 以保留 URL 基准来解析相对条目
        if (isRemote(raw) && /\.json(?:[?#].*)?$/i.test(raw)) {
          const r = await installMarket(raw, opt);
          installed.push(...r.installed);
          rejected.push(...r.rejected);
          continue;
        }
        // 本地 zip：若里面是市场清单则按市场安装，否则回落到普通插件/技能压缩包安装
        if (!isRemote(raw) && /\.zip$/i.test(raw) && fs.existsSync(raw) && fs.statSync(raw).isFile()) {
          try {
            const r = await installMarket(raw, opt);
            installed.push(...r.installed);
            rejected.push(...r.rejected);
            continue;
          } catch (err) {
            if (!err || !err.notMarket) throw err;
          }
        }
        let src = raw;
        if (isRemote(raw)) {
          got = await fetchRemote(raw);
          src = got.path;
        }
        let marketTarget = '';
        if (fs.existsSync(src)) {
          const st = fs.statSync(src);
          if (st.isDirectory()) {
            const mf = findMarketFile(src);
            const direct = fs.existsSync(path.join(src, 'openclaw.plugin.json')) || fs.existsSync(path.join(src, 'SKILL.md'));
            if (mf && !direct) marketTarget = src;
          } else if (st.isFile() && /\.json$/i.test(src) && isMarketFileName(path.basename(src))) {
            marketTarget = src;
          }
        }
        if (marketTarget) {
          const r = await installMarket(marketTarget, opt);
          installed.push(...r.installed);
          rejected.push(...r.rejected);
        } else {
          const r = install([src], { replace: !!opt.replace });
          installed.push(...r.installed);
          rejected.push(...r.rejected);
        }
      } catch (err) {
        rejected.push({ source: raw, error: (err && err.message) || String(err) });
      } finally {
        if (got && got.cleanup) got.cleanup();
      }
    }
    const l = list();
    return { installed, rejected, restartNeeded: l.restartNeeded, list: l };
  }

  /** 远程/本地统一预览入口（保留 inspect 的数组形状）。 */
  async function inspectAny(source) {
    const raw = String(source || '').trim();
    if (!raw) throw bad('缺少地址');
    if (!isRemote(raw)) {
      const abs = path.resolve(raw);
      if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
        const mf = findMarketFile(abs);
        const direct = fs.existsSync(path.join(abs, 'openclaw.plugin.json')) || fs.existsSync(path.join(abs, 'SKILL.md'));
        if (mf && !direct) {
          const mk = await openMarket(abs);
          if (mk.cleanup) mk.cleanup();
          return mk.info.entries.map((e) => ({ type: 'market-entry', id: e.id, name: e.name, ecosystem: e.ecosystem, kind: e.kind, description: e.description, version: e.version, entry: e.source, compat: 'bridged', problems: [] }));
        }
      }
      return inspect(raw);
    }
    const got = await fetchRemote(raw);
    try {
      const src = got.path;
      if (fs.existsSync(src) && fs.statSync(src).isDirectory()) {
        const mf = findMarketFile(src);
        const direct = fs.existsSync(path.join(src, 'openclaw.plugin.json')) || fs.existsSync(path.join(src, 'SKILL.md'));
        if (mf && !direct) {
          const mk = await openMarket(src);
          if (mk.cleanup) mk.cleanup();
          return mk.info.entries.map((e) => ({ type: 'market-entry', id: e.id, name: e.name, ecosystem: e.ecosystem, kind: e.kind, description: e.description, version: e.version, entry: e.source, compat: 'bridged', problems: [] }));
        }
      }
      return inspect(src);
    } finally {
      if (got.cleanup) got.cleanup();
    }
  }

  function markRestarted() {
    restartNeeded = false;
  }

  function preview(source) {
    const found = inspect(source);
    if (found.cleanup) fs.rmSync(found.cleanup, { recursive: true, force: true });
    const items = found.items.map(({ dir, file, content, ...rest }) => rest);
    const external = Array.isArray(found.external) ? found.external : [];
    return external.length ? { items, external } : items;
  }

  return { list, inspect: preview, install, setEnabled, remove, configPatch, markRestarted, market, installMarket, installAny, inspectAny, isRemote, dirs: { root, plugins: pluginsDir, skills: skillsDir, disabled: offDir }, registryFile: regFile };
}

module.exports = { createExtensions, frontmatter, skillKey };
