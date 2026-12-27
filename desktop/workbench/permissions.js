'use strict';

const path = require('path');
const { readJson, writeJson } = require('./fsx');

const PERMS = ['read', 'notes', 'write', 'software'];
const COLORS = ['#3b82f6', '#16a34a', '#f59e0b', '#a855f7', '#ef4444', '#0ea5e9', '#ec4899', '#14b8a6'];

function keyOf(name) {
  return String(name || '').trim().toLowerCase();
}

function createPermissions(options) {
  const opts = options || {};
  const file = path.join(opts.userDataDir, 'workbench', 'agents.json');
  const devMode = typeof opts.devMode === 'function' ? opts.devMode : () => false;
  const now = typeof opts.now === 'function' ? opts.now : () => new Date().toISOString();
  let data = null;

  function load() {
    if (data) return data;
    const raw = readJson(file, {});
    data = { agents: raw.agents && typeof raw.agents === 'object' ? raw.agents : {} };
    return data;
  }

  function save() {
    writeJson(file, load());
  }

  function ensure(name, meta) {
    const key = keyOf(name);
    if (!key) throw Object.assign(new Error('缺少 AI 名称'), { status: 400 });
    const d = load();
    let a = d.agents[key];
    if (!a) {
      a = d.agents[key] = {
        key,
        name: String(name).trim().slice(0, 40),
        kind: (meta && meta.kind) || 'mcp',
        color: COLORS[Object.keys(d.agents).length % COLORS.length],
        perms: { read: false, notes: false, write: false, software: false },
        writes: 0,
        reads: 0,
        denied: 0,
        recent: [],
        firstSeen: now(),
        lastSeen: now(),
      };
    }
    if (meta) {
      if (meta.peerId) a.peerId = meta.peerId;
      if (meta.client) a.client = String(meta.client).slice(0, 80);
      if (meta.kind) a.kind = meta.kind;
    }
    a.lastSeen = now();
    save();
    return a;
  }

  function get(name) {
    return load().agents[keyOf(name)] || null;
  }

  function list() {
    return Object.values(load().agents).sort((a, b) => String(b.lastSeen).localeCompare(String(a.lastSeen)));
  }

  function set(name, perm, on) {
    if (!PERMS.includes(perm)) throw Object.assign(new Error('未知权限：' + perm), { status: 400 });
    const a = get(name);
    if (!a) throw Object.assign(new Error('AI 不存在：' + name), { status: 404 });
    a.perms[perm] = Boolean(on);
    save();
    return a;
  }

  function can(name, perm) {
    const a = get(name);
    if (!a || !a.perms[perm]) return false;
    if (perm === 'software' && !devMode()) return false;
    return true;
  }

  function note(name, kind, item) {
    const a = get(name);
    if (!a) return null;
    if (kind === 'write') {
      a.writes += 1;
      a.recent = [Object.assign({ at: now() }, item)].concat(a.recent || []).slice(0, 20);
    } else if (kind === 'read') a.reads += 1;
    else if (kind === 'denied') a.denied += 1;
    a.lastSeen = now();
    save();
    return a;
  }

  function remove(name) {
    const d = load();
    delete d.agents[keyOf(name)];
    save();
    return true;
  }

  return { PERMS, ensure, get, list, set, can, note, remove };
}

module.exports = { createPermissions, PERMS };
