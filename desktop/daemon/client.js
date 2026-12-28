'use strict';

/*
 * UI ↔ daemon 客户端：读 runtime.json、必要时拉起 daemon、经回环控制接口调用。
 * UI 关闭不影响 daemon；本模块从不主动停止 daemon（除非用户显式请求）。
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const paths = require('../lib/paths');
const runtime = require('../lib/runtime');

// 构建标记：前端/后台源码改动后递增；ensureDaemon 发现旧版 daemon 在跑会先停再拉起，避免新界面配旧后台。
const BUILD_ID = '20261229-3';

function expectedVersion() {
  try {
    const pkg = require('../package.json');
    return String((pkg && pkg.version) || '0.0.0') + '+' + BUILD_ID;
  } catch (_) {
    return '';
  }
}

// 打包后 daemon 脚本在 asar 内无法被外部 node 直接执行，必须指向 asar.unpacked 的真实路径。
function externalPath(p) {
  return String(p).replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
}

function daemonScript() {
  return externalPath(path.join(paths.appRoot(), 'daemon', 'sansan-daemon.js'));
}

function readRuntime() {
  return runtime.readRuntime();
}

function isRunning(info) {
  return runtime.isAlive(info);
}

function httpJson(url, options) {
  const o = options || {};
  return new Promise((resolve, reject) => {
    let req;
    try {
      const u = new URL(url);
      req = http.request(
        {
          host: u.hostname,
          port: u.port,
          path: u.pathname + u.search,
          method: o.method || 'GET',
          headers: o.headers || {},
          timeout: o.timeoutMs || 10000,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let body = null;
            try {
              body = text ? JSON.parse(text) : null;
            } catch (_) {
              body = { raw: text };
            }
            resolve({ status: res.statusCode, body });
          });
        },
      );
    } catch (err) {
      reject(err);
      return;
    }
    req.on('timeout', () => {
      req.destroy(new Error('请求超时'));
    });
    req.on('error', reject);
    if (o.body !== undefined) req.write(typeof o.body === 'string' ? o.body : JSON.stringify(o.body));
    req.end();
  });
}

async function health(info) {
  const cur = info || readRuntime();
  if (!isRunning(cur)) throw new Error('Sansan 后台服务未运行');
  const r = await httpJson(String(cur.hubUrl).replace(/\/+$/, '') + '/sansan/daemon/health', { timeoutMs: 5000 });
  return r.body;
}

async function call(info, method, args) {
  const cur = info || readRuntime();
  if (!isRunning(cur)) throw new Error('Sansan 后台服务未运行');
  const r = await httpJson(String(cur.hubUrl).replace(/\/+$/, '') + '/sansan/daemon/call', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-sansan-control': String(cur.controlToken || '') },
    body: JSON.stringify({ method, args: args && typeof args === 'object' ? args : {} }),
    timeoutMs: 120000,
  });
  if (r.status !== 200 || !r.body || r.body.ok !== true) {
    const err = new Error((r.body && (r.body.error || r.body.message)) || `控制接口失败 HTTP ${r.status}`);
    err.code = r.body && r.body.code;
    err.status = r.status;
    throw err;
  }
  return r.body.data;
}

async function restartGateway(info) {
  return call(info, 'restart-gateway', {});
}

/**
 * 拉取 daemon 事件流（Hub / 工作台事件，长轮询）。
 * after：只取 seq 大于该值的事件；waitMs：无事件时最长等待（≤25s）。
 * 返回 { ok, seq, events:[{seq, at, ev}] }。
 */
async function events(info, after, waitMs) {
  const cur = info || readRuntime();
  if (!isRunning(cur)) throw new Error('Sansan 后台服务未运行');
  const q = new URLSearchParams({ after: String(Number(after) || 0), wait: String(Math.min(Math.max(Number(waitMs) || 0, 0), 25000)) });
  const r = await httpJson(String(cur.hubUrl).replace(/\/+$/, '') + '/sansan/daemon/events?' + q.toString(), {
    headers: { 'x-sansan-control': String(cur.controlToken || '') },
    timeoutMs: 40000,
  });
  if (r.status !== 200 || !r.body || r.body.ok !== true) {
    const err = new Error((r.body && (r.body.error || r.body.message)) || `事件流失败 HTTP ${r.status}`);
    err.code = r.body && r.body.code;
    err.status = r.status;
    throw err;
  }
  return r.body;
}

async function stopDaemon(info) {
  return call(info, 'stop', {});
}

function spawnDaemon(options) {
  const o = options || {};
  const node = paths.nodeRuntime();
  if (!node) {
    const err = new Error('未找到可用的 Node.js 运行时（24.16+ / 26.1+），无法启动后台服务');
    err.code = 'daemon.no_node';
    throw err;
  }
  const script = daemonScript();
  if (!fs.existsSync(script)) {
    const err = new Error('未找到后台服务入口：' + script);
    err.code = 'daemon.no_script';
    throw err;
  }
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  // 纯 Node 的 daemon 拿不到 Electron 的 resourcesPath；安装版必须显式给 agent 目录。
  if (!env.SANSAN_AGENT_HOME && typeof process.resourcesPath === 'string' && process.resourcesPath) {
    env.SANSAN_AGENT_HOME = path.join(process.resourcesPath, 'agent');
  }
  const wantVer = expectedVersion();
  if (wantVer) env.SANSAN_VERSION = wantVer;
  else if (!env.SANSAN_VERSION) {
    try {
      env.SANSAN_VERSION = require('../package.json').version;
    } catch (_) {
      /* 拿不到就交给 daemon 自己解析 */
    }
  }
  const child = spawn(node.exe, [script], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env,
    // 打包后 appRoot 是 app.asar，不是真实目录；cwd 必须指向磁盘上存在的目录。
    cwd: o.cwd || path.dirname(script),
  });
  child.on('error', () => {});
  child.unref();
  return { pid: child.pid, node: node.exe };
}

function waitForRuntime(timeoutMs, expectPid) {
  const deadline = Date.now() + (timeoutMs || 30000);
  return new Promise((resolve, reject) => {
    const tick = () => {
      const info = readRuntime();
      if (isRunning(info) && (!expectPid || Number(info.pid) === Number(expectPid))) {
        resolve(info);
        return;
      }
      if (Date.now() >= deadline) {
        const err = new Error('等待后台服务就绪超时（runtime.json 未出现或已失效）');
        err.code = 'daemon.timeout';
        reject(err);
        return;
      }
      setTimeout(tick, 250);
    };
    tick();
  });
}

async function ensureDaemon(options) {
  const o = options || {};
  const wantVer = expectedVersion();
  const current = readRuntime();
  if (isRunning(current) && (!wantVer || String(current.version || '') === wantVer)) return current;
  if (o.spawn === false) throw new Error('Sansan 后台服务未运行');
  if (isRunning(current)) {
    // 版本/构建号不一致：先停掉旧 daemon，等待其退出，避免新前端与旧后台源码混跑。
    try { await stopDaemon(current); } catch (_) { /* ignore */ }
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const cur = readRuntime();
      if (!isRunning(cur) || Number(cur.pid) !== Number(current.pid)) break;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  const started = spawnDaemon(o);
  const info = await waitForRuntime(o.timeoutMs || 30000, started.pid);
  info.spawnedPid = started.pid;
  return info;
}

module.exports = { externalPath, daemonScript, readRuntime, isRunning, health, call, events, restartGateway, stopDaemon, spawnDaemon, waitForRuntime, ensureDaemon };
