'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readJson, writeJson } = require('./fsx');

function createSettings(options) {
  const opts = options || {};
  const dir = path.join(opts.userDataDir, 'workbench');
  const file = path.join(dir, 'settings.json');
  const flagsFile = opts.flagsFile || path.join(__dirname, 'flags.json');
  const env = opts.env || process.env;
  let data = null;

  function load() {
    if (data) return data;
    const raw = readJson(file, {});
    data = {
      devMode: typeof raw.devMode === 'boolean' ? raw.devMode : null,
      projects: Array.isArray(raw.projects) ? raw.projects.filter((p) => p && typeof p.root === 'string') : [],
      active: typeof raw.active === 'string' ? raw.active : '',
      ui: raw.ui && typeof raw.ui === 'object' ? raw.ui : {},
    };
    return data;
  }

  function save() {
    writeJson(file, load());
  }

  function flags() {
    const f = readJson(flagsFile, {});
    return { devModeDefault: f.devModeDefault !== false };
  }

  function devMode() {
    const e = String(env.SANSAN_DEV_MODE || '').trim();
    if (e === '1' || e.toLowerCase() === 'true') return true;
    if (e === '0' || e.toLowerCase() === 'false') return false;
    const d = load().devMode;
    return d == null ? flags().devModeDefault : d;
  }

  function setDevMode(on) {
    load().devMode = Boolean(on);
    save();
    return devMode();
  }

  function projects() {
    return load().projects.slice();
  }

  function addProject(root, extra) {
    const abs = path.resolve(String(root || ''));
    if (!root || !fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw Object.assign(new Error('文件夹不存在'), { status: 400 });
    const d = load();
    let p = d.projects.find((x) => path.resolve(x.root).toLowerCase() === abs.toLowerCase());
    if (!p) {
      p = { id: 'pj-' + crypto.randomBytes(4).toString('hex'), root: abs, name: path.basename(abs) || abs, addedAt: new Date().toISOString(), cat: 'AA' };
      d.projects.push(p);
    }
    if (extra && typeof extra.cat === 'string' && /^[A-Z]{2}$/.test(extra.cat)) p.cat = extra.cat;
    d.active = p.id;
    save();
    return p;
  }

  function removeProject(id) {
    const d = load();
    d.projects = d.projects.filter((p) => p.id !== id);
    if (d.active === id) d.active = d.projects.length ? d.projects[0].id : '';
    save();
    return true;
  }

  function setActive(id) {
    const d = load();
    if (!d.projects.some((p) => p.id === id)) throw Object.assign(new Error('工程不存在'), { status: 404 });
    d.active = id;
    save();
    return id;
  }

  function project(id) {
    const p = load().projects.find((x) => x.id === id);
    if (!p) throw Object.assign(new Error('工程不存在'), { status: 404 });
    return p;
  }

  function setCategory(id, cat) {
    const p = project(id);
    if (!/^[A-Z]{2}$/.test(String(cat || ''))) throw Object.assign(new Error('分类必须是两位大写字母'), { status: 400 });
    p.cat = cat;
    save();
    return p;
  }

  function ui(patch) {
    const d = load();
    if (patch && typeof patch === 'object') {
      d.ui = Object.assign({}, d.ui, patch);
      save();
    }
    return d.ui;
  }

  return { dir, devMode, setDevMode, flags, projects, addProject, removeProject, setActive, project, setCategory, ui, active: () => load().active };
}

module.exports = { createSettings };
