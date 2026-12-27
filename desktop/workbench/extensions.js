'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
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

  return { list, inspect: preview, install, setEnabled, remove, configPatch, markRestarted, dirs: { root, plugins: pluginsDir, skills: skillsDir, disabled: offDir }, registryFile: regFile };
}

module.exports = { createExtensions, frontmatter, skillKey };
