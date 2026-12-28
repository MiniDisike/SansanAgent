'use strict';

/*
 * Sansan 后台调度守护进程（纯 Node，无窗口）。
 *
 * 持有：其它 AI Hub（协作内核 / MCP 桥 / 埋点）、OpenClaw Gateway 子进程、runtime.json。
 * 生命周期独立于桌面 UI：关闭、升级或崩溃 UI 都不影响本进程。
 *
 * 运行：<node> daemon/sansan-daemon.js
 * 单实例锁：<userData>/daemon.lock
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const paths = require('../lib/paths');
const runtime = require('../lib/runtime');
const { createOtherAiHub } = require('../other-ai-hub');
const { createPeerBus } = require('../lib/peer-bus');
const { createWorkbench } = require('../workbench/service');
const { createMcpBridge } = require('../workbench/mcp-bridge');
const { createGatewayRunner } = require('./gateway-runner');
const { dispatchOtherAi } = require('../lib/other-ai-dispatch');

const VERSION = (() => {
  if (process.env.SANSAN_VERSION) return process.env.SANSAN_VERSION;
  const root = paths.appRoot();
  const unpacked = root.replace(/([\\/])app\.asar$/, '$1app.asar.unpacked');
  for (const file of [path.join(unpacked, 'package.json'), path.join(root, 'package.json')]) {
    try {
      const v = JSON.parse(fs.readFileSync(file, 'utf8')).version;
      if (v) return v;
    } catch (_) {
      /* 下一个候选 */
    }
  }
  return '0.0.0';
})();

let logStream = null;

function log(event, detail) {
  const line = `[${new Date().toISOString()}] ${event}${detail ? ' ' + String(detail).replace(/[\r\n]+/g, ' ').slice(0, 600) : ''}\n`;
  try {
    if (!logStream) {
      fs.mkdirSync(paths.logsDir(), { recursive: true });
      logStream = fs.createWriteStream(paths.daemonLogFile(), { flags: 'a' });
    }
    logStream.write(line);
  } catch (_) {
    /* 日志失败不影响服务 */
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

// ── 单实例锁 ─────────────────────────────────────────────────────────────
const lockFile = paths.daemonLockFile();
let lockOwned = false;

function acquireLock() {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), { flag: 'wx' });
      lockOwned = true;
      return { ok: true };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      const cur = readJson(lockFile);
      if (cur && runtime.isPidAlive(cur.pid) && Number(cur.pid) !== process.pid) return { ok: false, holder: cur };
      try {
        fs.rmSync(lockFile, { force: true });
      } catch (_) {
        /* ignore */
      }
    }
  }
  return { ok: false, holder: readJson(lockFile) };
}

function releaseLock() {
  if (!lockOwned) return;
  lockOwned = false;
  try {
    const cur = readJson(lockFile);
    if (!cur || Number(cur.pid) === process.pid) fs.rmSync(lockFile, { force: true });
  } catch (_) {
    /* ignore */
  }
}

// ── 协作内核加载（与 main.js 同一逻辑，路径来自 lib/paths） ───────────────
async function loadSansanCollab() {
  const home = paths.agentHome();
  const stateRoot = paths.stateDir();
  if (!home) return null;
  if (!process.env.OPENCLAW_STATE_DIR) process.env.OPENCLAW_STATE_DIR = stateRoot;
  const { pathToFileURL } = require('url');
  const collabFile = path.join(home, 'product', 'task-warden', 'kernel', 'collab.js');
  const occFile = path.join(home, 'product', 'occupancy', 'occupancy-service.js');
  if (!fs.existsSync(collabFile)) return null;
  const mod = await import(pathToFileURL(collabFile).href);
  let occupancy = null;
  try {
    if (fs.existsSync(occFile)) occupancy = await import(pathToFileURL(occFile).href);
  } catch (_) {
    occupancy = null;
  }
  let formsMod = null;
  try {
    const formsFile = path.join(home, 'product', 'roles', 'forms.js');
    if (fs.existsSync(formsFile)) formsMod = await import(pathToFileURL(formsFile).href);
  } catch (_) {
    formsMod = null;
  }
  const stateDir = process.env.SANSAN_KERNEL_STATE || path.join(stateRoot, 'task-warden');
  return mod.createCollab({
    stateDir,
    occupancy,
    forms: formsMod
      ? {
          current: () => {
            const f = formsMod.loadForms();
            return { hash: formsMod.contentHash(f), text: formsMod.formPromptText(f, { reason: 'briefing', includeExtras: false }) };
          },
        }
      : null,
    pluginRoots: [path.join(home, 'product')],
    resolveRoot: (body) => {
      const r = body && typeof body.root === 'string' && body.root.trim() ? body.root.trim() : process.env.SANSAN_WORKSPACE_DIR || path.join(home, 'workspace');
      if (!fs.existsSync(r)) throw Object.assign(new Error('工程根不存在：' + r), { status: 400 });
      return r;
    },
  });
}

// ── 主流程 ───────────────────────────────────────────────────────────────
async function main() {
  const lock = acquireLock();
  if (!lock.ok) {
    const holder = lock.holder || {};
    console.log(`[daemon] already running pid=${holder.pid || '?'}`);
    return 0;
  }

  if (!process.env.OPENCLAW_STATE_DIR) process.env.OPENCLAW_STATE_DIR = paths.stateDir();
  const controlToken = crypto.randomBytes(18).toString('hex');
  const internalToken = process.env.SANSAN_INTERNAL_TOKEN || crypto.randomBytes(18).toString('hex');
  const startedAt = new Date().toISOString();
  let hub = null;
  let bus = null;
  let workbench = null;
  let gateway = null;
  let stopping = false;

  const gatewayUrlDefault = `http://127.0.0.1:${Number(process.env.SANSAN_GATEWAY_PORT || 18789)}`;

  async function shutdown(reason, code) {
    if (stopping) return;
    stopping = true;
    log('daemon-stop', reason);
    try {
      if (gateway) await gateway.stop();
    } catch (_) {
      /* ignore */
    }
    try {
      if (bus) bus.stop();
    } catch (_) {
      /* ignore */
    }
    try {
      if (hub) await hub.stop();
    } catch (_) {
      /* ignore */
    }
    try {
      if (workbench) workbench.close();
    } catch (_) {
      /* ignore */
    }
    try {
      runtime.markStopped();
    } catch (_) {
      /* ignore */
    }
    releaseLock();
    setTimeout(() => process.exit(code == null ? 0 : code), 50).unref();
  }

  process.on('SIGINT', () => shutdown('SIGINT', 0));
  process.on('SIGTERM', () => shutdown('SIGTERM', 0));
  process.on('exit', () => {
    try {
      runtime.markStopped();
    } catch (_) {
      /* ignore */
    }
    releaseLock();
  });
  process.on('uncaughtException', (err) => log('uncaught-exception', err && err.stack ? err.stack : String(err)));
  process.on('unhandledRejection', (err) => log('unhandled-rejection', err && err.stack ? err.stack : String(err)));

  log('daemon-start', `pid=${process.pid} version=${VERSION} userData=${paths.userDataDir()}`);

  // 事件流：Hub 与工作台的事件先入环形缓冲，UI 经 GET /sansan/daemon/events 长轮询拉取。
  // 这是「其它 Agent 的改动必须出现在前台」的唯一通路（此前 emit 是空函数，事件直接丢弃）。
  const EVENT_LIMIT = 500;
  const eventLog = [];
  let eventSeq = 0;
  const eventWaiters = new Set();

  function pushEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    eventSeq += 1;
    eventLog.push({ seq: eventSeq, at: Date.now(), ev });
    if (eventLog.length > EVENT_LIMIT) eventLog.splice(0, eventLog.length - EVENT_LIMIT);
    const waiters = Array.from(eventWaiters);
    eventWaiters.clear();
    for (const w of waiters) {
      try {
        w();
      } catch (_) {
        /* 单个等待者失败不影响其它等待者 */
      }
    }
  }

  function eventsAfter(after) {
    const out = [];
    for (const rec of eventLog) if (rec.seq > after) out.push(rec);
    return out;
  }

  workbench = createWorkbench({
    userDataDir: paths.userDataDir(),
    stateDir: () => paths.stateDir(),
    agentHome: () => paths.agentHome(),
    softwareRoots: () => [paths.appRoot(), paths.agentHome()].filter(Boolean),
    emit: pushEvent,
  });

  hub = createOtherAiHub({
    userDataDir: paths.userDataDir(),
    collab: () => loadSansanCollab(),
    preferredPort: Number(process.env.SANSAN_OTHER_AI_PORT || 18790),
    // 全新状态自带第一个窗口「Sansan雇员1」
    seedDefaultWindow: true,
    emit: pushEvent,
  });

  bus = createPeerBus({
    userDataDir: paths.userDataDir(),
    hub,
    internalToken,
    coordinatorKey: 'openclaw:coordinator',
    log: (event, detail) => log(event, detail),
  });
  bus.attach();
  const bridge = createMcpBridge({ hub, workbench, bus, log });
  hub.addRoute((req, res, ctx) => bridge.handle(req, res, ctx));

  // UI 控制接口：只监听回环，令牌来自 runtime.json。
  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 1024 * 1024) throw Object.assign(new Error('请求体过大'), { status: 413 });
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    return raw ? JSON.parse(raw) : {};
  }

  function sendJson(res, status, obj) {
    const body = JSON.stringify(obj);
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.end(body);
  }

  function hasControlToken(req) {
    const given = String((req && req.headers && req.headers['x-sansan-control']) || '');
    const expect = controlToken;
    return given.length === expect.length && given.length > 0 && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expect));
  }

  async function dispatch(method, args) {
    if (method === 'restart-gateway') return gateway ? gateway.restart() : { ok: false, error: 'Gateway 未初始化' };
    if (method === 'stop') {
      setImmediate(() => shutdown('control-stop', 0));
      return { ok: true, stopping: true };
    }
    // 工作台 IPC 统一落到 daemon 的 Workbench 实例：权限、工程、扩展注册表只保留一份真相，
    // 避免界面进程与后台 MCP/协作进程各持缓存导致「界面开权限 MCP 不生效 / 工程不同步」。
    if (method === 'wb') {
      const op = String((args && args.op) || '');
      const wbArgs = args && args.args && typeof args.args === 'object' ? args.args : {};
      return await workbench.call(op, wbArgs);
    }
    return dispatchOtherAi(hub, method, args);
  }

  hub.addRoute(async (req, res, ctx) => {
    const { pathname, method } = ctx;
    if (!pathname.startsWith('/sansan/daemon/')) return false;
    if (method === 'GET' && pathname === '/sansan/daemon/health') {
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        hubPort: hub.port,
        gatewayPort: gateway ? gateway.port : 0,
        version: VERSION,
        startedAt,
        state: stopping ? 'stopping' : 'running',
      });
      return true;
    }
    if (method === 'GET' && pathname === '/sansan/daemon/events') {
      if (!hasControlToken(req)) {
        sendJson(res, 401, { ok: false, code: 'auth.control_token', error: '控制令牌无效' });
        return true;
      }
      const q = ctx.url.searchParams;
      const after = Number(q.get('after')) || 0;
      const waitMs = Math.min(Math.max(Number(q.get('wait')) || 0, 0), 25000);
      const meta = { pid: process.pid, startedAt, version: VERSION };
      const immediate = eventsAfter(after);
      if (immediate.length || waitMs <= 0) {
        sendJson(res, 200, Object.assign({ ok: true, seq: eventSeq, events: immediate }, meta));
        return true;
      }
      let finished = false;
      let timer = null;
      const waiter = () => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        eventWaiters.delete(waiter);
        sendJson(res, 200, Object.assign({ ok: true, seq: eventSeq, events: eventsAfter(after) }, meta));
      };
      timer = setTimeout(waiter, waitMs);
      eventWaiters.add(waiter);
      req.on('close', () => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        eventWaiters.delete(waiter);
      });
      return true;
    }
    if (method === 'POST' && pathname === '/sansan/daemon/call') {
      if (!hasControlToken(req)) {
        sendJson(res, 401, { ok: false, code: 'auth.control_token', error: '控制令牌无效' });
        return true;
      }
      let body;
      try {
        body = await readBody(req);
      } catch (err) {
        sendJson(res, Number(err && err.status) || 400, { ok: false, code: 'daemon.body', error: (err && err.message) || '请求体无效' });
        return true;
      }
      try {
        const data = await dispatch(String(body.method || ''), body.args);
        sendJson(res, 200, { ok: true, data: data === undefined ? null : data });
      } catch (err) {
        sendJson(res, Number(err && err.status) || 500, { ok: false, code: (err && err.code) || 'daemon.call', error: (err && err.message) || String(err) });
      }
      return true;
    }
    sendJson(res, 404, { ok: false, code: 'daemon.route', error: '未找到该控制接口' });
    return true;
  });

  const port = await hub.start();
  log('hub-listening', `port=${port}`);
  try {
    workbench.setEndpoint(`http://127.0.0.1:${port}/mcp`);
  } catch (err) {
    log('mcp-endpoint-error', err && err.message ? err.message : String(err));
  }

  gateway = createGatewayRunner({
    log: (event, detail) => {
      log(event, detail);
      if (event === 'gateway-state') {
        const state = String(detail || '').split(/\s+/)[0] || '';
        const url = gateway ? gateway.url : gatewayUrlDefault;
        runtime.updateRuntime({ gatewayState: state, gatewayUrl: url });
        // 推给前台：状态翻转立即可见，不用等 UI 自己轮询。
        pushEvent({
          type: 'gateway-state',
          state,
          detail: String(detail || '').slice(state.length).trim(),
          url,
          hubUrl: `http://127.0.0.1:${port}`,
          at: Date.now(),
        });
      }
    },
    extraEnv: {
      SANSAN_BUS_URL: `http://127.0.0.1:${port}`,
      SANSAN_INTERNAL_TOKEN: internalToken,
    },
  });

  const gatewaySnap = await gateway.start();

  runtime.writeRuntime({
    version: VERSION,
    pid: process.pid,
    hubUrl: `http://127.0.0.1:${port}`,
    hubPort: port,
    mcpUrl: `http://127.0.0.1:${port}/mcp`,
    gatewayUrl: gatewaySnap.url || gatewayUrlDefault,
    gatewayPort: gatewaySnap.port || 0,
    gatewayState: gatewaySnap.state,
    protocol: runtime.PROTOCOL,
    controlToken,
    userData: paths.userDataDir(),
    startedAt,
    state: stopping ? 'stopped' : 'running',
  });
  log('runtime-published', runtime.runtimeFile());

  console.log(`[daemon] running pid=${process.pid} hub=${port} gateway=${gatewaySnap.port} state=${gatewaySnap.state}`);
  return new Promise(() => {});
}

main()
  .then((code) => {
    if (typeof code === 'number') process.exit(code);
  })
  .catch((err) => {
    log('daemon-fatal', err && err.stack ? err.stack : String(err));
    console.error('[daemon] fatal:', err && err.stack ? err.stack : err);
    process.exit(1);
  });
