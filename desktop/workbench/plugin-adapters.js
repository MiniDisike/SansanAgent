'use strict';

const fs = require('fs');
const path = require('path');

const MAX_DEPTH = 6;
const MAX_ENTRIES = 4000;
const MAX_FILE = 256 * 1024;
const MAX_TOTAL = 8 * 1024 * 1024;
const MAX_ENTRY_SCAN = 100;
const OPENCODE_IMPORT = /(?:from\s*|require\(\s*|import\(\s*)['"]@opencode-ai\/plugin['"]/;
const SKIP = new Set(['.git', '.svn', '.hg', 'node_modules', '__MACOSX', '.DS_Store', 'Thumbs.db']);
const ECOSYSTEM_RANK = { openclaw: 0, claude: 1, codex: 2, opencode: 3, hermes: 4 };
const KIND_RANK = { plugin: 0, skill: 1, command: 2, agent: 3, mcp: 4 };

function cmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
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

function uid(used, base, fallback) {
  const b = slug(base, fallback);
  let id = b;
  let n = 2;
  while (used.has(id)) {
    id = b + '-' + n;
    n += 1;
  }
  used.add(id);
  return id;
}

function walk(root) {
  const out = [];
  const stack = [{ abs: root, rel: '', depth: 0 }];
  let count = 0;
  while (stack.length) {
    const cur = stack.pop();
    let names;
    try {
      names = fs.readdirSync(cur.abs).sort();
    } catch (_) {
      continue;
    }
    for (const name of names) {
      if (SKIP.has(name)) continue;
      const abs = path.join(cur.abs, name);
      const rel = cur.rel ? cur.rel + '/' + name : name;
      let st;
      try {
        st = fs.lstatSync(abs);
      } catch (_) {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      count += 1;
      if (count > MAX_ENTRIES) return out;
      if (st.isDirectory()) {
        if (cur.depth < MAX_DEPTH) stack.push({ abs, rel, depth: cur.depth + 1 });
      } else if (st.isFile()) {
        out.push({ abs, rel, size: st.size });
      }
    }
  }
  out.sort((a, b) => cmp(a.rel, b.rel));
  return out;
}

function readText(ctx, entry) {
  if (!entry) return '';
  if (ctx.cache.has(entry.rel)) return ctx.cache.get(entry.rel);
  let text = '';
  if (entry.size <= MAX_FILE && ctx.budget > 0) {
    try {
      const len = Math.min(entry.size, MAX_FILE, ctx.budget);
      const fd = fs.openSync(entry.abs, 'r');
      try {
        const buf = Buffer.alloc(len);
        const n = fs.readSync(fd, buf, 0, len, 0);
        text = buf.subarray(0, n).toString('utf8');
        ctx.budget -= n;
      } finally {
        fs.closeSync(fd);
      }
    } catch (_) {
      text = '';
    }
  }
  ctx.cache.set(entry.rel, text);
  return text;
}

function readJson(ctx, rel) {
  const entry = ctx.byRel.get(rel);
  if (!entry) return null;
  try {
    const v = JSON.parse(readText(ctx, entry));
    return v && typeof v === 'object' ? v : null;
  } catch (_) {
    return null;
  }
}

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

function bodyOf(text) {
  const s = String(text || '');
  const m = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(s);
  return m ? s.slice(m[0].length) : s;
}

function skillText(name, description, body) {
  const desc = String(description || '').replace(/\s+/g, ' ').slice(0, 200);
  return '---\nname: ' + name + '\ndescription: ' + desc + '\n---\n\n' + String(body || '').trim() + '\n';
}

function addImport(imports, ctx, entry, id, name, description) {
  const text = readText(ctx, entry);
  const fm = frontmatter(text);
  const content = fm && fm.name ? '' : skillText(name, description, bodyOf(text));
  imports.push({ type: 'skill', id, name, description: description || '', dir: path.dirname(entry.abs), file: entry.abs, single: true, problems: [], content });
}

function push(out, d) {
  out.push({
    id: d.id,
    name: d.name || d.id,
    ecosystem: d.ecosystem,
    kind: d.kind,
    version: d.version || '',
    description: d.description || '',
    entry: d.entry || '',
    compat: d.compat,
    reason: d.reason || ''
  });
}

function looksClaude(m) {
  if (!m || typeof m !== 'object') return false;
  if (/claude/i.test(String(m.$schema || ''))) return true;
  const keys = ['commands', 'agents', 'skills', 'hooks', 'mcpServers'];
  return keys.some((k) => k in m) && ('name' in m || 'version' in m || 'description' in m);
}

function claudeManifestRel(ctx) {
  if (ctx.byRel.has('.claude-plugin/plugin.json')) return '.claude-plugin/plugin.json';
  if (ctx.byRel.has('plugin.json') && looksClaude(readJson(ctx, 'plugin.json'))) return 'plugin.json';
  return '';
}

function hasOpenCodeDep(ctx) {
  const pkg = readJson(ctx, 'package.json');
  if (!pkg) return false;
  return Boolean((pkg.dependencies && pkg.dependencies['@opencode-ai/plugin']) || (pkg.devDependencies && pkg.devDependencies['@opencode-ai/plugin']));
}

function findOpenCodeEntry(ctx) {
  let scanned = 0;
  for (const f of ctx.files) {
    if (!/\.(?:js|ts|mjs|cjs|tsx|jsx)$/.test(f.rel)) continue;
    if (scanned >= MAX_ENTRY_SCAN) break;
    scanned += 1;
    if (readText(ctx, f).match(OPENCODE_IMPORT)) return f.rel;
  }
  return '';
}

function openClaw(ctx, out) {
  for (const f of ctx.files) {
    if (path.posix.basename(f.rel) !== 'openclaw.plugin.json') continue;
    const dir = path.posix.dirname(f.rel);
    const m = readJson(ctx, f.rel) || {};
    const pkg = readJson(ctx, dir === '.' ? 'package.json' : dir + '/package.json') || {};
    const entries = pkg.openclaw && Array.isArray(pkg.openclaw.extensions) ? pkg.openclaw.extensions.map(String) : [];
    const id = uid(ctx.used, m.id || path.posix.basename(dir), 'plugin');
    push(out, {
      id,
      name: m.name || m.id || id,
      ecosystem: 'openclaw',
      kind: 'plugin',
      version: pkg.version || m.version || '',
      description: m.description || '',
      entry: entries[0] ? path.posix.join(dir, entries[0]) : f.rel,
      compat: 'native',
      reason: 'OpenClaw 原生插件，可直接安装运行'
    });
  }
}

function claude(ctx, out, imports) {
  const manifestRel = claudeManifestRel(ctx);
  const m = manifestRel ? readJson(ctx, manifestRel) || {} : {};
  const base = path.posix.basename(ctx.root) || 'plugin';
  const pluginId = manifestRel ? uid(ctx.used, 'claude-' + (m.name || base), 'claude-plugin') : '';
  const commands = ctx.files.filter((f) => /(^|\/)(commands|\.claude\/commands)\/[^/]+\.md$/.test(f.rel));
  const agents = ctx.files.filter((f) => /(^|\/)(agents|\.claude\/agents)\/[^/]+\.md$/.test(f.rel));
  const skills = ctx.files.filter((f) => /(^|\/)\.claude\/skills\/[^/]+\/SKILL\.md$/.test(f.rel));
  const hooks = ctx.files.filter((f) => /(^|\/)hooks\/[^/]+$/.test(f.rel));
  const hasMcp = Boolean((m.mcpServers && typeof m.mcpServers === 'object' && Object.keys(m.mcpServers).length) || ctx.byRel.has('.mcp.json'));
  if (manifestRel) {
    const codeEntry = /\.(?:js|ts|mjs|cjs|sh|ps1|py)$/i.test(String(m.main || m.entry || ''));
    const code = hooks.length > 0 || hasMcp || codeEntry;
    const mdCount = commands.length + agents.length + skills.length;
    const compat = code ? 'read-only' : mdCount ? 'bridged' : 'read-only';
    push(out, {
      id: pluginId,
      name: m.name || base,
      ecosystem: 'claude',
      kind: 'plugin',
      version: m.version || '',
      description: m.description || '',
      entry: manifestRel,
      compat,
      reason: compat === 'read-only' ? 'Claude Code 插件含可执行代码或 MCP 配置，只能查看' : 'Claude Code 插件的 Markdown 资产可导入为 OpenClaw 技能或提示词'
    });
    if (hooks.length) {
      push(out, {
        id: uid(ctx.used, pluginId + '-hooks'),
        name: (m.name || base) + ' hooks',
        ecosystem: 'claude',
        kind: 'plugin',
        version: m.version || '',
        description: '',
        entry: hooks[0].rel,
        compat: 'read-only',
        reason: 'Claude Code hooks 会执行外部脚本，只能查看'
      });
    }
    if (hasMcp) {
      push(out, {
        id: uid(ctx.used, pluginId + '-mcp'),
        name: (m.name || base) + ' MCP',
        ecosystem: 'claude',
        kind: 'mcp',
        version: m.version || '',
        description: '',
        entry: m.mcpServers ? manifestRel : '.mcp.json',
        compat: 'read-only',
        reason: 'Claude Code MCP 配置，只能查看，不能代为运行'
      });
    }
  }
  for (const f of commands) {
    const fm = frontmatter(readText(ctx, f)) || {};
    const name = fm.name || path.posix.basename(f.rel, '.md');
    const id = uid(ctx.used, 'claude-' + name, 'claude-command');
    push(out, {
      id,
      name,
      ecosystem: 'claude',
      kind: 'command',
      version: fm.version || '',
      description: fm.description || '',
      entry: f.rel,
      compat: 'bridged',
      reason: 'Claude Code 命令，可导入为 OpenClaw 技能'
    });
    addImport(imports, ctx, f, id, name, fm.description || '');
  }
  for (const f of agents) {
    const fm = frontmatter(readText(ctx, f)) || {};
    const name = fm.name || path.posix.basename(f.rel, '.md');
    const id = uid(ctx.used, 'claude-' + name, 'claude-agent');
    push(out, {
      id,
      name,
      ecosystem: 'claude',
      kind: 'agent',
      version: fm.version || '',
      description: fm.description || '',
      entry: f.rel,
      compat: 'bridged',
      reason: 'Claude Code 代理提示词，可导入为 OpenClaw 技能'
    });
    addImport(imports, ctx, f, id, name, fm.description || '');
  }
}

function codex(ctx, out, imports) {
  const hasOpenCode = Boolean(ctx.byRel.get('opencode.json') || ctx.byRel.get('opencode.jsonc') || hasOpenCodeDep(ctx));
  const agents = ctx.byRel.get('AGENTS.md');
  if (agents && !hasOpenCode) {
    const id = uid(ctx.used, 'codex-agents');
    push(out, {
      id,
      name: 'AGENTS.md',
      ecosystem: 'codex',
      kind: 'agent',
      version: '',
      description: '',
      entry: agents.rel,
      compat: 'bridged',
      reason: 'Codex 指令文件，可导入为提示词'
    });
    addImport(imports, ctx, agents, id, 'AGENTS', '');
  }
  for (const f of ctx.files) {
    if (!/^prompts\/[^/]+\.md$/.test(f.rel)) continue;
    const fm = frontmatter(readText(ctx, f)) || {};
    const name = fm.name || path.posix.basename(f.rel, '.md');
    const id = uid(ctx.used, 'codex-' + name, 'codex-prompt');
    push(out, {
      id,
      name,
      ecosystem: 'codex',
      kind: 'command',
      version: fm.version || '',
      description: fm.description || '',
      entry: f.rel,
      compat: 'bridged',
      reason: 'Codex 提示词，可导入为 OpenClaw 技能'
    });
    addImport(imports, ctx, f, id, name, fm.description || '');
  }
  const cfg = ctx.byRel.get('config.toml');
  if (cfg) {
    const text = readText(ctx, cfg);
    if (/^\s*\[mcp_servers[.\]]/m.test(text)) {
      push(out, {
        id: uid(ctx.used, 'codex-mcp'),
        name: 'Codex MCP',
        ecosystem: 'codex',
        kind: 'mcp',
        version: '',
        description: '',
        entry: cfg.rel,
        compat: 'read-only',
        reason: 'Codex MCP 服务器配置，只能查看'
      });
    }
    if (/^\s*\[profiles[.\]]/m.test(text)) {
      push(out, {
        id: uid(ctx.used, 'codex-profiles'),
        name: 'Codex profiles',
        ecosystem: 'codex',
        kind: 'plugin',
        version: '',
        description: '',
        entry: cfg.rel,
        compat: 'read-only',
        reason: 'Codex 配置档，只能查看'
      });
    }
  }
}

function opencode(ctx, out, imports) {
  const cfg = ctx.byRel.get('opencode.json') || ctx.byRel.get('opencode.jsonc');
  const dep = hasOpenCodeDep(ctx);
  if (cfg) {
    push(out, {
      id: uid(ctx.used, 'opencode-config'),
      name: 'opencode.json',
      ecosystem: 'opencode',
      kind: 'plugin',
      version: '',
      description: '',
      entry: cfg.rel,
      compat: 'read-only',
      reason: 'OpenCode 配置，只能查看'
    });
    if (/"mcp"\s*:/.test(readText(ctx, cfg))) {
      push(out, {
        id: uid(ctx.used, 'opencode-mcp'),
        name: 'OpenCode MCP',
        ecosystem: 'opencode',
        kind: 'mcp',
        version: '',
        description: '',
        entry: cfg.rel,
        compat: 'read-only',
        reason: 'OpenCode MCP 配置，只能查看，不能代为运行'
      });
    }
  }
  const entry = findOpenCodeEntry(ctx);
  if (dep || entry) {
    const pkg = readJson(ctx, 'package.json') || {};
    push(out, {
      id: uid(ctx.used, 'opencode-plugin'),
      name: 'OpenCode plugin',
      ecosystem: 'opencode',
      kind: 'plugin',
      version: pkg.version || '',
      description: '',
      entry: entry || (typeof pkg.main === 'string' ? pkg.main : ''),
      compat: 'read-only',
      reason: 'OpenCode 插件入口含可执行代码，只能查看'
    });
  }
  const agents = ctx.byRel.get('AGENTS.md');
  if (agents && (cfg || dep || entry)) {
    const id = uid(ctx.used, 'opencode-agents');
    push(out, {
      id,
      name: 'AGENTS.md',
      ecosystem: 'opencode',
      kind: 'agent',
      version: '',
      description: '',
      entry: agents.rel,
      compat: 'bridged',
      reason: 'OpenCode 指令文件，可导入为提示词'
    });
    addImport(imports, ctx, agents, id, 'AGENTS', '');
  }
  for (const f of ctx.files) {
    if (!/(^|\/)(command|\.opencode\/command)\/[^/]+\.md$/.test(f.rel)) continue;
    const fm = frontmatter(readText(ctx, f)) || {};
    const name = fm.name || path.posix.basename(f.rel, '.md');
    const id = uid(ctx.used, 'opencode-' + name, 'opencode-command');
    push(out, {
      id,
      name,
      ecosystem: 'opencode',
      kind: 'command',
      version: fm.version || '',
      description: fm.description || '',
      entry: f.rel,
      compat: 'bridged',
      reason: 'OpenCode 命令，可导入为 OpenClaw 技能'
    });
    addImport(imports, ctx, f, id, name, fm.description || '');
  }
}

function hermes(ctx, out) {
  const f = ctx.byRel.get('hermes.json');
  if (!f) return;
  const m = readJson(ctx, 'hermes.json') || {};
  const id = uid(ctx.used, 'hermes-' + (m.name || path.posix.basename(ctx.root)), 'hermes-plugin');
  push(out, {
    id,
    name: m.name || id,
    ecosystem: 'hermes',
    kind: 'plugin',
    version: m.version || '',
    description: m.description || '',
    entry: 'hermes.json',
    compat: 'read-only',
    reason: 'Hermes 插件清单，只能查看，不能运行'
  });
}

function skills(ctx, out, imports) {
  const claudePlugin = Boolean(claudeManifestRel(ctx));
  for (const f of ctx.files) {
    if (path.posix.basename(f.rel) !== 'SKILL.md') continue;
    let ecosystem;
    let compat;
    let reason;
    if (f.rel === 'SKILL.md') {
      ecosystem = 'openclaw';
      compat = 'native';
      reason = 'OpenClaw 原生技能，可直接安装';
    } else if (f.rel.startsWith('.claude/skills/')) {
      ecosystem = 'claude';
      compat = 'bridged';
      reason = 'Claude Code 技能，可导入为 OpenClaw 技能';
    } else if (/(^|\/)skills\//.test(f.rel)) {
      if (claudePlugin) {
        ecosystem = 'claude';
        compat = 'bridged';
        reason = 'Claude Code 技能，可导入为 OpenClaw 技能';
      } else {
        ecosystem = 'hermes';
        compat = 'bridged';
        reason = 'Hermes 技能目录中的 SKILL.md，可导入为 OpenClaw 技能';
      }
    } else if (f.rel.split('/').length === 2) {
      ecosystem = 'openclaw';
      compat = 'native';
      reason = 'OpenClaw 原生技能，可直接安装';
    } else {
      ecosystem = 'hermes';
      compat = 'bridged';
      reason = '技能目录中的 SKILL.md，可导入为 OpenClaw 技能';
    }
    const fm = frontmatter(readText(ctx, f)) || {};
    const name = fm.name || path.posix.basename(path.posix.dirname(f.rel)) || 'skill';
    const id = uid(ctx.used, (ecosystem === 'openclaw' ? '' : ecosystem + '-') + name, ecosystem + '-skill');
    push(out, {
      id,
      name,
      ecosystem,
      kind: 'skill',
      version: fm.version || '',
      description: fm.description || '',
      entry: f.rel,
      compat,
      reason
    });
    if (compat === 'bridged') addImport(imports, ctx, f, id, name, fm.description || '');
  }
}

function compareDescriptors(a, b) {
  return (ECOSYSTEM_RANK[a.ecosystem] - ECOSYSTEM_RANK[b.ecosystem]) || (KIND_RANK[a.kind] - KIND_RANK[b.kind]) || cmp(a.id, b.id) || cmp(a.entry, b.entry);
}

function detectAt(root) {
  const files = walk(root);
  const ctx = {
    root,
    files,
    byRel: new Map(files.map((f) => [f.rel, f])),
    budget: MAX_TOTAL,
    cache: new Map(),
    used: new Set()
  };
  const out = [];
  const imports = [];
  openClaw(ctx, out);
  claude(ctx, out, imports);
  codex(ctx, out, imports);
  opencode(ctx, out, imports);
  hermes(ctx, out);
  skills(ctx, out, imports);
  out.sort(compareDescriptors);
  imports.sort((a, b) => cmp(a.id, b.id));
  return { items: out, imports, error: '' };
}

function detectFile(file) {
  const rel = path.posix.basename(file).replace(/\\/g, '/');
  const st = fs.statSync(file);
  const entry = { abs: file, rel, size: st.size };
  const ctx = { root: path.dirname(file), files: [entry], byRel: new Map([[rel, entry]]), budget: MAX_TOTAL, cache: new Map(), used: new Set() };
  const out = [];
  const imports = [];
  const lower = rel.toLowerCase();
  if (lower === 'agents.md') {
    const id = uid(ctx.used, 'codex-agents');
    push(out, { id, name: 'AGENTS.md', ecosystem: 'codex', kind: 'agent', entry: rel, compat: 'bridged', reason: 'Codex 指令文件，可导入为提示词' });
    addImport(imports, ctx, entry, id, 'AGENTS', '');
  } else if (lower === 'skill.md') {
    const fm = frontmatter(readText(ctx, entry)) || {};
    push(out, { id: uid(ctx.used, fm.name || 'skill'), name: fm.name || 'skill', ecosystem: 'openclaw', kind: 'skill', version: fm.version || '', description: fm.description || '', entry: rel, compat: 'native', reason: 'OpenClaw 原生技能，可直接安装' });
  } else if (lower === 'hermes.json') {
    const m = readJson(ctx, rel) || {};
    push(out, { id: uid(ctx.used, 'hermes-' + (m.name || 'plugin')), name: m.name || 'hermes', ecosystem: 'hermes', kind: 'plugin', version: m.version || '', description: m.description || '', entry: rel, compat: 'read-only', reason: 'Hermes 插件清单，只能查看，不能运行' });
  } else if (lower === 'opencode.json' || lower === 'opencode.jsonc') {
    push(out, { id: uid(ctx.used, 'opencode-config'), name: 'opencode.json', ecosystem: 'opencode', kind: 'plugin', entry: rel, compat: 'read-only', reason: 'OpenCode 配置，只能查看' });
  } else if (lower === 'config.toml') {
    const text = readText(ctx, entry);
    if (/^\s*\[mcp_servers[.\]]/m.test(text)) push(out, { id: uid(ctx.used, 'codex-mcp'), name: 'Codex MCP', ecosystem: 'codex', kind: 'mcp', entry: rel, compat: 'read-only', reason: 'Codex MCP 服务器配置，只能查看' });
    if (/^\s*\[profiles[.\]]/m.test(text)) push(out, { id: uid(ctx.used, 'codex-profiles'), name: 'Codex profiles', ecosystem: 'codex', kind: 'plugin', entry: rel, compat: 'read-only', reason: 'Codex 配置档，只能查看' });
  } else if (lower === 'plugin.json' && (file.includes('.claude-plugin') || looksClaude(readJson(ctx, rel)))) {
    const m = readJson(ctx, rel) || {};
    push(out, { id: uid(ctx.used, 'claude-' + (m.name || 'plugin')), name: m.name || 'plugin', ecosystem: 'claude', kind: 'plugin', version: m.version || '', description: m.description || '', entry: rel, compat: 'read-only', reason: 'Claude Code 插件清单，只能查看' });
  } else if (/\.(?:js|ts|mjs|cjs|tsx|jsx)$/.test(lower) && readText(ctx, entry).match(OPENCODE_IMPORT)) {
    push(out, { id: uid(ctx.used, 'opencode-plugin'), name: 'OpenCode plugin', ecosystem: 'opencode', kind: 'plugin', entry: rel, compat: 'read-only', reason: 'OpenCode 插件入口含可执行代码，只能查看' });
  }
  out.sort(compareDescriptors);
  return { items: out, imports, error: out.length ? '' : '无法识别的格式' };
}

function detect(source) {
  try {
    if (!source) return { items: [], imports: [], error: '路径不存在' };
    let root = path.resolve(String(source));
    if (!fs.existsSync(root)) return { items: [], imports: [], error: '路径不存在' };
    const st = fs.lstatSync(root);
    if (st.isSymbolicLink()) root = fs.realpathSync(root);
    if (fs.statSync(root).isDirectory()) return detectAt(root);
    if (fs.statSync(root).isFile()) return detectFile(root);
    return { items: [], imports: [], error: '不支持的文件类型' };
  } catch (err) {
    return { items: [], imports: [], error: err && err.message ? err.message : String(err) };
  }
}

module.exports = { detect, compareDescriptors };
