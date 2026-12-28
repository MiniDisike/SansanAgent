'use strict';

/*
 * runtime.json：daemon 发布、其它进程发现 Sansan 后台服务的唯一入口。
 * 只有 daemon 写；UI / CLI / 外部 AI 只读。原子写，失效可判定。
 */

const fs = require('fs');
const path = require('path');
const paths = require('./paths');

const SCHEMA = 'sansan-runtime/1';
const PROTOCOL = 'sansan-collab/1';

function runtimeFile(file) {
  return file ? path.resolve(file) : paths.runtimeFile();
}

function readRuntime(file) {
  try {
    const target = runtimeFile(file);
    if (!fs.existsSync(target)) return null;
    const data = JSON.parse(fs.readFileSync(target, 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch (_) {
    return null;
  }
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function isAlive(info) {
  if (!info || typeof info !== 'object') return false;
  if (info.state !== 'running') return false;
  if (info.schema && info.schema !== SCHEMA) return false;
  if (!info.hubUrl) return false;
  return isPidAlive(info.pid);
}

function normalize(input) {
  const i = input && typeof input === 'object' ? input : {};
  const nowIso = new Date().toISOString();
  const out = {
    schema: SCHEMA,
    version: String(i.version || '0.0.0'),
    pid: Number(i.pid) || process.pid,
    daemon: true,
    hubUrl: String(i.hubUrl || ''),
    hubPort: Number(i.hubPort) || 0,
    mcpUrl: String(i.mcpUrl || (i.hubUrl ? String(i.hubUrl) + '/mcp' : '')),
    gatewayUrl: String(i.gatewayUrl || ''),
    gatewayPort: Number(i.gatewayPort) || 0,
    gatewayState: String(i.gatewayState || 'idle'),
    protocol: String(i.protocol || PROTOCOL),
    controlToken: String(i.controlToken || ''),
    userData: String(i.userData || paths.userDataDir()),
    startedAt: String(i.startedAt || nowIso),
    updatedAt: String(i.updatedAt || nowIso),
    state: i.state === 'stopped' ? 'stopped' : 'running',
  };
  return out;
}

function writeRuntime(info, file) {
  const target = runtimeFile(file);
  const body = normalize(info);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(body, null, 2), 'utf8');
  fs.renameSync(tmp, target);
  return body;
}

function updateRuntime(patch, file) {
  const cur = readRuntime(file);
  if (!cur) return null;
  return writeRuntime({ ...cur, ...(patch || {}), updatedAt: new Date().toISOString() }, file);
}

function markStopped(file) {
  const cur = readRuntime(file);
  if (!cur) return null;
  return writeRuntime({ ...cur, state: 'stopped', updatedAt: new Date().toISOString() }, file);
}

function clearRuntime(file) {
  try {
    fs.rmSync(runtimeFile(file), { force: true });
  } catch (_) {
    /* ignore */
  }
}

module.exports = { SCHEMA, PROTOCOL, runtimeFile, readRuntime, writeRuntime, updateRuntime, markStopped, clearRuntime, isPidAlive, isAlive };
