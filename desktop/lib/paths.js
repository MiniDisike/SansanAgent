'use strict';

/*
 * 统一路径模块：产品运行期所有路径的唯一来源。
 *
 * 解析顺序固定为「环境变量 → 打包资源（process.resourcesPath）→ 相对开发目录（__dirname）」。
 * 本文件不得出现任何盘符或个人目录；开发机路径只能以相对方式探测。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const APP_DIR_NAME = 'Sansan';

function appRoot() {
  return path.resolve(__dirname, '..');
}

function resourcesRoot() {
  const dir = process.resourcesPath;
  return typeof dir === 'string' && dir ? path.resolve(dir) : '';
}

function envPath(name) {
  const v = process.env[name];
  return typeof v === 'string' && v.trim() ? path.resolve(v.trim()) : '';
}

function appDataRoot() {
  if (process.env.APPDATA) return path.resolve(process.env.APPDATA);
  if (process.platform === 'win32') return path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(os.homedir(), '.config');
}

function userDataDir() {
  return envPath('SANSAN_USER_DATA') || path.join(appDataRoot(), APP_DIR_NAME);
}

function logsDir() {
  return envPath('SANSAN_LOG_DIR') || path.join(userDataDir(), 'logs');
}

function stateDir() {
  return envPath('OPENCLAW_STATE_DIR') || path.join(userDataDir(), 'state');
}

function runtimeFile() {
  return envPath('SANSAN_RUNTIME_FILE') || path.join(userDataDir(), 'runtime.json');
}

function compileCacheDir() {
  return envPath('SANSAN_COMPILE_CACHE') || path.join(userDataDir(), 'cache', 'node-compile');
}

function daemonLockFile() {
  return envPath('SANSAN_DAEMON_LOCK') || path.join(userDataDir(), 'daemon.lock');
}

function daemonLogFile() {
  return path.join(logsDir(), 'daemon.log');
}

function isAgentHome(dir) {
  if (!dir) return false;
  return (
    fs.existsSync(path.join(dir, 'runtime', 'openclaw.mjs')) &&
    fs.existsSync(path.join(dir, 'scripts', 'start.mjs')) &&
    fs.existsSync(path.join(dir, 'product', 'roles', 'index.js'))
  );
}

function agentHomeCandidates() {
  const out = [];
  const env = envPath('SANSAN_AGENT_HOME');
  if (env) out.push(env);
  const res = resourcesRoot();
  if (res) out.push(path.join(res, 'agent'));
  out.push(path.join(appRoot(), 'resources', 'agent'));
  out.push(path.resolve(appRoot(), '..', 'SansanAgent'));
  return [...new Set(out)];
}

function agentHome() {
  for (const dir of agentHomeCandidates()) {
    if (isAgentHome(dir)) return dir;
  }
  return '';
}

function nodeVersionOk(text) {
  const m = /^v?(\d+)\.(\d+)\./.exec(String(text || '').trim());
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (major === 24 && minor >= 16) return true;
  if (major === 26 && minor >= 1) return true;
  return major > 26;
}

function nodeRuntimeCandidates() {
  const exeName = process.platform === 'win32' ? 'node.exe' : 'node';
  const out = [];
  const env = envPath('SANSAN_NODE');
  if (env) out.push(env);
  const res = resourcesRoot();
  if (res) out.push(path.join(res, 'node', exeName));
  out.push(path.join(appRoot(), 'resources', 'node', exeName));
  const exec = process.execPath ? path.resolve(process.execPath) : '';
  if (exec && new RegExp(`^node(\\.exe)?$`, 'i').test(path.basename(exec))) out.push(exec);
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    const d = dir.trim().replace(/^"|"$/g, '');
    if (d) out.push(path.join(d, exeName));
  }
  return [...new Set(out)];
}

function probeNodeVersion(exe) {
  try {
    const r = spawnSync(exe, ['-v'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    return r.status === 0 ? String(r.stdout || '').trim() : '';
  } catch (_) {
    return '';
  }
}

function nodeRuntime() {
  let fallback = null;
  for (const exe of nodeRuntimeCandidates()) {
    if (path.isAbsolute(exe) && !fs.existsSync(exe)) continue;
    const version = probeNodeVersion(exe);
    if (!version) continue;
    if (nodeVersionOk(version)) return { exe, version };
    if (!fallback) fallback = { exe, version };
  }
  return fallback;
}

module.exports = {
  appRoot,
  resourcesRoot,
  userDataDir,
  logsDir,
  stateDir,
  runtimeFile,
  compileCacheDir,
  daemonLockFile,
  daemonLogFile,
  isAgentHome,
  agentHomeCandidates,
  agentHome,
  nodeVersionOk,
  nodeRuntimeCandidates,
  probeNodeVersion,
  nodeRuntime,
};
