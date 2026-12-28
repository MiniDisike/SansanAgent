'use strict';

/*
 * Gateway 运行时管理（daemon 专用，纯 Node）。
 * 由后台守护进程持有 OpenClaw Gateway 子进程；UI 只通过 runtime.json 的 gatewayUrl 连接。
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');
const paths = require('../lib/paths');

function createGatewayRunner(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const host = opts.host || '127.0.0.1';
  const port = Number(opts.port) || Number(process.env.SANSAN_GATEWAY_PORT || 18789);
  const url = `http://${host}:${port}`;
  const stateDir = opts.stateDir || paths.stateDir();
  const agentHome = opts.agentHome || paths.agentHome();

  let proc = null;
  let pollTimer = null;
  let quitting = false;
  let restartCount = 0;
  let generation = 0;
  const state = { state: 'idle', detail: '', pid: 0, since: Date.now(), owned: false };

  function setState(next, detail) {
    state.state = next;
    state.detail = detail || '';
    state.since = Date.now();
    log('gateway-state', `${next}${detail ? ' ' + detail : ''}`);
  }

  function snapshot() {
    return { ...state, url, port, agentHome, stateDir, nodePath: state.nodePath || '' };
  }

  function probe(timeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (v) => {
        if (settled) return;
        settled = true;
        resolve(v);
      };
      try {
        const req = http.get({ host, port, path: '/sansan/roster', timeout: timeoutMs || 1500 }, (res) => {
          res.resume();
          done({ ok: true, status: res.statusCode });
        });
        req.on('timeout', () => {
          req.destroy();
          done({ ok: false });
        });
        req.on('error', () => done({ ok: false }));
      } catch (_) {
        done({ ok: false });
      }
    });
  }

  // 冷启动实测 2~7 分钟（模块图 + 插件装载），按次数限会误判超时。
  // 到点上报 timeout 后继续慢轮询，真正就绪时仍翻转为 ready（runtime.json 会同步给 UI）。
  const POLL_TIMEOUT_MS = 15 * 60 * 1000;
  const POLL_SLOW_MS = 10000;
  let pollDeadline = 0;

  function schedulePoll(attempt, intervalMs) {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(async () => {
      pollTimer = null;
      if (quitting) return;
      if (state.state !== 'starting' && state.state !== 'timeout') return;
      if (attempt === 0) pollDeadline = Date.now() + POLL_TIMEOUT_MS;
      const res = await probe(1500);
      if (state.state !== 'starting' && state.state !== 'timeout') return;
      if (res.ok && res.status === 200) {
        restartCount = 0;
        setState('ready', 'sansan/roster HTTP 200');
        return;
      }
      if (state.state === 'starting' && Date.now() >= pollDeadline) {
        setState('timeout', '等待 Gateway 就绪超过 15 分钟，见 logs/gateway.log；继续后台等待');
      }
      schedulePoll(attempt + 1, state.state === 'timeout' ? POLL_SLOW_MS : intervalMs);
    }, attempt === 0 ? 2500 : intervalMs || 2000);
  }

  async function start() {
    if (opts.disabled || process.env.SANSAN_NO_GATEWAY === '1') {
      setState('disabled', 'SANSAN_NO_GATEWAY');
      return snapshot();
    }
    if (!agentHome) {
      setState('missing-agent', '未找到 SansanAgent 目录');
      return snapshot();
    }
    const existing = await probe(1200);
    if (existing.ok && existing.status === 200) {
      setState('external', `端口 ${port} 已有 Gateway 在运行，直接沿用`);
      return snapshot();
    }
    if (existing.ok) {
      setState('starting', `端口 ${port} 上已有 Gateway（HTTP ${existing.status}），等它就绪`);
      schedulePoll(0);
      return snapshot();
    }
    const node = paths.nodeRuntime();
    if (!node) {
      setState('missing-node', '未找到 Node.js 24.16+ / 26.1+');
      return snapshot();
    }
    state.nodePath = node.exe;
    const compileCache = paths.compileCacheDir();
    try {
      fs.mkdirSync(compileCache, { recursive: true });
    } catch (_) {
      /* ignore */
    }
    try {
      fs.mkdirSync(stateDir, { recursive: true });
    } catch (_) {
      /* ignore */
    }
    const logDir = paths.logsDir();
    let logFd = null;
    try {
      fs.mkdirSync(logDir, { recursive: true });
      const logPath = path.join(logDir, 'gateway.log');
      try {
        if (fs.statSync(logPath).size > 2 * 1024 * 1024) fs.writeFileSync(logPath, '');
      } catch (_) {
        /* 尚无日志 */
      }
      logFd = fs.openSync(logPath, 'a');
    } catch (_) {
      /* ignore */
    }
    const env = Object.assign({}, process.env, {
      SANSAN_HOME: agentHome,
      OPENCLAW_STATE_DIR: stateDir,
      NODE_COMPILE_CACHE: compileCache,
    }, opts.extraEnv && typeof opts.extraEnv === 'object' ? opts.extraEnv : {});
    delete env.NODE_DISABLE_COMPILE_CACHE;
    delete env.OPENCLAW_PACKAGED_COMPILE_CACHE_RESPAWNED;
    let cwd = agentHome;
    const templates = path.join(agentHome, 'docs', 'reference', 'templates', 'AGENTS.md');
    if (!fs.existsSync(templates)) {
      const bundled = path.join(paths.appRoot(), 'assets', 'workspace-templates');
      if (fs.existsSync(path.join(bundled, 'docs', 'reference', 'templates', 'AGENTS.md'))) cwd = bundled;
    }
    let child;
    const gen = ++generation;
    try {
      child = spawn(node.exe, [path.join(agentHome, 'scripts', 'start.mjs')], {
        cwd,
        env,
        stdio: ['ignore', logFd == null ? 'ignore' : logFd, logFd == null ? 'ignore' : logFd],
        windowsHide: true,
      });
    } catch (err) {
      setState('spawn-error', err && err.message ? err.message : String(err));
      return snapshot();
    } finally {
      if (logFd != null) {
        try {
          fs.closeSync(logFd);
        } catch (_) {
          /* ignore */
        }
      }
    }
    proc = child;
    state.owned = true;
    state.pid = child.pid || 0;
    setState('starting', `node ${node.version} · ${node.exe}`);
    child.on('error', (err) => {
      if (proc === child) proc = null;
      setState('spawn-error', err && err.message ? err.message : String(err));
    });
    child.on('exit', (code, signal) => {
      if (proc === child) proc = null;
      const codeText = code == null ? signal || '?' : code;
      if (quitting || gen !== generation) return;
      log('gateway-exit', `code=${codeText}`);
      if (state.state === 'starting') {
        setState('exited', `exit=${codeText}`);
        return;
      }
      // 崩溃自恢复：daemon 自己拉起的 Gateway 意外退出时有限次重启。
      if (state.owned && restartCount < 3) {
        restartCount += 1;
        setState('restarting', `exit=${codeText} attempt=${restartCount}`);
        const timer = setTimeout(() => {
          start().catch((err) => log('gateway-restart-error', err && err.message ? err.message : String(err)));
        }, 3000 * restartCount);
        timer.unref?.();
      } else {
        setState('exited', `exit=${codeText}`);
      }
    });
    schedulePoll(0);
    return snapshot();
  }

  function killTree(pid) {
    try {
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 8000 });
      else process.kill(Number(pid), 'SIGTERM');
    } catch (_) {
      /* ignore */
    }
  }

  function killListener() {
    if (process.platform !== 'win32') return;
    let out = '';
    try {
      out = spawnSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8', windowsHide: true, timeout: 3000 }).stdout || '';
    } catch (_) {
      return;
    }
    for (const line of String(out).split(/\r?\n/)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length >= 5 && new RegExp(`:${port}$`).test(cols[1]) && /LISTENING/i.test(cols[3])) {
        log('gateway-stop-listener', `pid=${cols[4]}`);
        killTree(cols[4]);
      }
    }
  }

  async function stop() {
    quitting = true;
    generation += 1;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    const child = proc;
    proc = null;
    if (child && child.pid) {
      log('gateway-stop', `pid=${child.pid}`);
      killTree(child.pid);
      killListener();
    }
    setState('stopped', '');
  }

  async function restart() {
    if (state.state === 'external') return { ok: false, error: '当前 Gateway 由其他进程启动，本应用不管理它的重启' };
    quitting = false;
    restartCount = 0;
    await stop();
    quitting = false;
    await start();
    return { ok: true, gateway: snapshot() };
  }

  return { start, stop, restart, probe, snapshot, url, port };
}

module.exports = { createGatewayRunner };
