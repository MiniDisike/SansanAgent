'use strict';




const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const paths = require('../lib/paths');
const runtime = require('../lib/runtime');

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
  if (!env.SANSAN_VERSION) {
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

function waitForRuntime(timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 30000);
  return new Promise((resolve, reject) => {
    const tick = () => {
      const info = readRuntime();
      if (isRunning(info)) {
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
  const current = readRuntime();
  if (isRunning(current)) return current;
  if (o.spawn === false) throw new Error('Sansan 后台服务未运行');
  const started = spawnDaemon(o);
  const info = await waitForRuntime(o.timeoutMs || 30000);
  info.spawnedPid = started.pid;
  return info;
}

module.exports = { externalPath, daemonScript, readRuntime, isRunning, health, call, events, restartGateway, stopDaemon, spawnDaemon, waitForRuntime, ensureDaemon };
