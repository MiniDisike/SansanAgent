#!/usr/bin/env node
'use strict';

/*
 * sansan CLI：通过 %APPDATA%\Sansan\runtime.json 发现本地 Sansan 后台服务。
 * 纯 Node 实现，不依赖 Electron，也不 require 应用内的任何模块，
 * 因此既能由安装目录的 resources\node\node.exe 运行，也能在开发目录用系统 node 运行。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const CLI_LIB_DIR = [
  path.join(__dirname, '..', 'lib'),
  path.join(__dirname, '..', 'resources', 'app.asar.unpacked', 'lib'),
].find((dir) => fs.existsSync(path.join(dir, 'collab-edit.js'))) || path.join(__dirname, '..', 'lib');
const { editUnit } = require(path.join(CLI_LIB_DIR, 'collab-edit.js'));

const APP_ROOT = path.resolve(__dirname, '..');
const EXE_NAME = process.platform === 'win32' ? 'Sansan.exe' : 'Sansan';
const NODE_EXE = process.platform === 'win32' ? 'node.exe' : 'node';
const RUNTIME_SCHEMA = 'sansan-runtime/1';
const DEFAULT_PROTOCOL = 'sansan-collab/1';

function isBrokenPipe(e) {
  return Boolean(e && (e.code === 'EPIPE' || e.code === 'ERR_STREAM_DESTROYED' || e.code === 'ERR_STREAM_WRITE_AFTER_END'));
}

// 下游管道提前关闭（如 PowerShell `| Select-Object -First N`）：静默成功退出，不让已完成的写操作显示为非零失败。
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (e) => {
    if (isBrokenPipe(e)) process.exit(0);
    try {
      process.stderr.write('[sansan] 输出流错误：' + ((e && e.message) || e) + '\n');
    } catch (_) {
      /* ignore */
    }
    process.exit(1);
  });
}

function out(text) {
  try {
    process.stdout.write(String(text == null ? '' : text) + '\n');
  } catch (e) {
    if (isBrokenPipe(e)) process.exit(0);
    throw e;
  }
}

// 非 TTY（被管道/重定向）时输出单行 JSON：方便脚本读取，也避免 Windows PowerShell 5.1 的
// `Select-Object -First N` 在读到第 N 行时强杀仍在输出的上游进程（表现为 EXIT=-1）。
function emitJson(obj) {
  out(process.stdout.isTTY ? JSON.stringify(obj, null, 2) : JSON.stringify(obj));
}

function err(text) {
  try {
    process.stderr.write(String(text == null ? '' : text) + '\n');
  } catch (e) {
    if (isBrokenPipe(e)) process.exit(0);
    throw e;
  }
}

function userDataDir() {
  if (process.env.SANSAN_USER_DATA) return path.resolve(process.env.SANSAN_USER_DATA);
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'Sansan');
}

function runtimeFileCandidates() {
  // 显式 SANSAN_RUNTIME_FILE 是硬隔离：测试/多实例时不再回退到用户真实 runtime。
  if (process.env.SANSAN_RUNTIME_FILE) return [path.resolve(process.env.SANSAN_RUNTIME_FILE)];
  const list = [path.join(userDataDir(), 'runtime.json')];
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const fallback = path.join(appData, 'Sansan', 'runtime.json');
  if (!list.includes(fallback)) list.push(fallback);
  return list;
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return Boolean(e && e.code === 'EPERM');
  }
}

// runtime.json 缺失/失效时，仍然探测默认 Hub 端口（数据里出现过「Hub 在跑但 CLI 报未启动」）。
function defaultHubUrl() {
  const port = Number(process.env.SANSAN_OTHER_AI_PORT) || 18790;
  return 'http://127.0.0.1:' + port;
}

function canProbeUnregistered(rt) {
  return !rt.ok && (rt.code === 'runtime.missing' || rt.code === 'runtime.stale');
}

async function probeDefaultHub() {
  const url = defaultHubUrl();
  const probe = await httpJson(url + '/other-ai/info', { timeoutMs: 1500 });
  return probe.ok ? { ok: true, url, info: probe.json } : { ok: false, url, error: probe.error || ('HTTP ' + probe.status) };
}

function envPositiveInt(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function joinTimeoutMs() {
  return envPositiveInt('SANSAN_CLI_JOIN_TIMEOUT_MS', 5000);
}

function retryBackoffMs() {
  return envPositiveInt('SANSAN_CLI_RETRY_MS', 250);
}

function runtimeDiag(rt) {
  let url = rt && rt.ok ? rt.hubUrl : '';
  if (!url && rt && rt.data && rt.data.hubUrl) url = String(rt.data.hubUrl);
  if (!url) url = defaultHubUrl();
  let u = null;
  try {
    u = new URL(url);
  } catch (_) {
    u = null;
  }
  const pidRaw = rt && rt.ok ? rt.pid : rt && rt.data ? Number(rt.data.pid) : null;
  const pid = Number.isInteger(pidRaw) && pidRaw > 0 ? pidRaw : null;
  return {
    url,
    host: u ? u.hostname : null,
    port: u && u.port ? Number(u.port) : u ? 80 : null,
    pid,
    registered: Boolean(rt && rt.ok),
    version: (rt && rt.data && rt.data.version) || null,
    runtimeCode: rt && !rt.ok ? rt.code || null : null,
  };
}

function hubDiag(base) {
  const rt = readRuntime();
  const d = runtimeDiag(rt);
  let u = null;
  try {
    u = new URL(String(base || d.url));
  } catch (_) {
    u = null;
  }
  return {
    url: base ? String(base) : d.url,
    host: u ? u.hostname : d.host,
    port: u && u.port ? Number(u.port) : u ? 80 : d.port,
    pid: d.pid,
    registered: d.registered,
    version: d.version,
  };
}

function cliErrorFromBody(body) {
  const b = body && typeof body === 'object' ? body : {};
  const e = new Error(b.message || b.error || b.code || 'CLI 请求失败');
  e.cliBody = b;
  return e;
}

function transportErrorBody(base, phase, rawError, attempts, idempotent) {
  const raw = String(rawError || 'network error');
  const timeout = /timeout|timed out|ETIMEDOUT/i.test(raw);
  const retried = Number(attempts) > 1;
  const message = timeout
    ? `请求 Sansan Hub 超时（阶段 ${phase}，尝试 ${attempts} 次${retried ? '，含 1 次退避重试' : ''}）`
    : `无法连接 Sansan Hub（阶段 ${phase}，尝试 ${attempts} 次${retried ? '，含 1 次退避重试' : ''}）：${raw}`;
  return {
    ok: false,
    code: timeout ? 'hub.timeout' : 'hub.network',
    message,
    error: message,
    status: 0,
    retryable: Boolean(idempotent),
    phase,
    attempts: Number(attempts) || 1,
    retried,
    hub: hubDiag(base),
    raw_error: raw,
    nextActions: idempotent
      ? [
          { action: 'retry', reason: '幂等读请求已自动退避重试仍失败；稍后重试，或运行 sansan status / sansan doctor 检查 Hub' },
          { action: 'diagnose', reason: '核对 hub 的 pid/port 是否存活；必要时 sansan start 重新拉起服务' },
        ]
      : [
          { action: 'check_state', reason: '写请求不做自动重试（避免重复提交/重复落盘）：先运行 sansan status 或 collab context 确认服务端是否已生效' },
          { action: 'retry_after_check', reason: '确认未生效后再手动重试；若已生效不要重复提交' },
        ],
  };
}

async function httpJsonAttempts(url, opts, attempts, backoffMs) {
  const maxAttempts = Math.max(1, Number(attempts) || 1);
  let r = null;
  let used = 0;
  for (let i = 1; i <= maxAttempts; i += 1) {
    used = i;
    r = await httpJson(url, opts);
    if (r.status !== undefined) break;
    if (i < maxAttempts) await sleep(backoffMs);
  }
  return Object.assign({}, r, { attempts: used });
}

function parseRuntimeAt(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return { ok: false, file, code: 'runtime.unreadable', reason: '读取失败：' + ((e && e.message) || e) };
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return { ok: false, file, code: 'runtime.invalid_json', reason: 'runtime.json 不是有效 JSON：' + ((e && e.message) || e) };
  }
  if (!data || typeof data !== 'object') return { ok: false, file, code: 'runtime.invalid', reason: 'runtime.json 内容不是对象' };
  if (data.schema !== RUNTIME_SCHEMA) {
    return { ok: false, file, code: 'runtime.schema', reason: `schema 不受支持：${String(data.schema || '(空)')}，期望 ${RUNTIME_SCHEMA}` };
  }
  const pid = Number(data.pid);
  if (!Number.isInteger(pid) || pid <= 0) return { ok: false, file, code: 'runtime.pid', reason: 'pid 无效：' + String(data.pid) };
  let hub = null;
  try {
    hub = new URL(String(data.hubUrl || ''));
  } catch (_) {
    hub = null;
  }
  if (!hub || hub.protocol !== 'http:' || !/^127\.0\.0\.1$|^localhost$/.test(hub.hostname)) {
    return { ok: false, file, code: 'runtime.hub_url', reason: 'hubUrl 无效或不是回环地址：' + String(data.hubUrl || '') };
  }
  if (data.state && data.state !== 'running') {
    return { ok: false, file, code: 'runtime.stopped', reason: `服务状态为 ${data.state}`, data };
  }
  if (!pidAlive(pid)) {
    return { ok: false, file, code: 'runtime.stale', reason: `runtime.json 指向的进程 ${pid} 已不存在（服务可能异常退出）`, data };
  }
  return { ok: true, file, data, pid, hubUrl: String(data.hubUrl) };
}

function readRuntime() {
  const files = runtimeFileCandidates();
  let lastMissing = null;
  for (const file of files) {
    if (!fs.existsSync(file)) {
      lastMissing = { ok: false, file, code: 'runtime.missing', reason: '未找到 runtime.json（后台服务未启动或从未运行过）' };
      continue;
    }
    const parsed = parseRuntimeAt(file);
    if (parsed.ok) return parsed;
    // 找到文件但失效：直接报告这个文件的问题，不再回退到其它候选
    return parsed;
  }
  return lastMissing || { ok: false, file: files[0], code: 'runtime.missing', reason: '未找到 runtime.json' };
}

function httpJson(urlString, options) {
  const o = options || {};
  return new Promise((resolve) => {
    let url;
    try {
      url = new URL(urlString);
    } catch (e) {
      resolve({ ok: false, error: '无效地址：' + urlString });
      return;
    }
    const body = o.body == null ? null : Buffer.from(JSON.stringify(o.body), 'utf8');
    const req = http.request(
      {
        host: url.hostname,
        port: url.port || 80,
        path: url.pathname + url.search,
        method: o.method || 'GET',
        timeout: o.timeoutMs || 2500,
        headers: Object.assign(
          { accept: 'application/json' },
          body ? { 'content-type': 'application/json', 'content-length': body.length } : {},
          o.headers || {},
        ),
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size <= 1024 * 1024) chunks.push(c);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch (_) {
            json = null;
          }
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 400, status: res.statusCode, json, text });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', (e) => resolve({ ok: false, error: (e && e.message) || String(e) }));
    if (body) req.write(body);
    req.end();
  });
}

function bundledNode() {
  const exe = path.join(APP_ROOT, 'resources', 'node', NODE_EXE);
  return fs.existsSync(exe) ? exe : '';
}

function appExe() {
  const exe = path.join(APP_ROOT, EXE_NAME);
  return fs.existsSync(exe) ? exe : '';
}

function electronDevExe() {
  if (appExe()) return '';
  const exe = path.join(APP_ROOT, 'node_modules', 'electron', 'dist', EXE_NAME);
  return fs.existsSync(exe) ? exe : '';
}

function spawnDetached(exe, args, extraEnv) {
  const child = spawn(exe, args, {
    cwd: APP_ROOT,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: Object.assign({}, process.env, extraEnv || {}),
  });
  child.unref();
  return child;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForHub(timeoutMs) {
  const until = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < until) {
    const rt = readRuntime();
    if (rt.ok) {
      const probe = await httpJson(rt.hubUrl.replace(/\/+$/, '') + '/other-ai/info', { timeoutMs: 1200 });
      if (probe.ok) return { ok: true, runtime: rt, info: probe.json };
      last = probe.error || `HTTP ${probe.status}`;
    } else {
      last = rt.reason;
    }
    await sleep(350);
  }
  return { ok: false, reason: last || '等待超时' };
}

function daemonScript() {
  // 打包后 daemon 脚本从 asar.unpacked 运行（纯 Node 读不了 asar），与 daemon/client.js 的映射一致。
  const candidates = [
    path.join(APP_ROOT, 'daemon', 'sansan-daemon.js'),
    path.join(APP_ROOT, 'resources', 'app.asar.unpacked', 'daemon', 'sansan-daemon.js'),
  ];
  for (const file of candidates) if (fs.existsSync(file)) return file;
  return '';
}

function nodeRuntime() {
  const bundled = bundledNode();
  if (bundled) return bundled;
  return /^node(\.exe)?$/i.test(path.basename(process.execPath)) ? process.execPath : 'node';
}

function daemonLaunch() {
  const script = daemonScript();
  if (!script) return null;
  return { exe: nodeRuntime(), args: [script] };
}

/// 纯 Node 子进程拿不到 Electron 的 resourcesPath；安装版的 agent 在 resources\agent，
/// 这里显式交给 daemon，否则它会报 missing-agent。开发树没有这个目录时保持原样。
function daemonEnv() {
  const env = {};
  const agent = path.join(APP_ROOT, 'resources', 'agent');
  if (fs.existsSync(path.join(agent, 'runtime', 'openclaw.mjs'))) env.SANSAN_AGENT_HOME = agent;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8'));
    if (pkg.version) env.SANSAN_VERSION = pkg.version;
  } catch (_) {
    /* 安装版 package.json 在 asar 里，版本显示留给 daemon 自己的解析 */
  }
  return env;
}

function uiLaunch(extraArgs) {
  const args = extraArgs || [];
  if (appExe()) return { exe: appExe(), args };
  const dev = electronDevExe();
  if (dev) return { exe: dev, args: ['.'].concat(args) };
  return null;
}

function printRuntime(rt, json) {
  if (json) {
    emitJson({ ok: rt.ok, file: rt.file, code: rt.code || null, reason: rt.reason || null, runtime: rt.data || null });
    return;
  }
  if (rt.ok) {
    out(rt.hubUrl);
    return;
  }
  err(`[sansan] ${rt.reason}`);
  err(`[sansan] 文件：${rt.file}`);
  err('[sansan] 运行 sansan doctor 查看完整诊断。');
}

async function cmdEndpoint(args) {
  const json = args.includes('--json');
  const rt = readRuntime();
  if (!rt.ok) {
    const probe = canProbeUnregistered(rt) ? await probeDefaultHub() : { ok: false };
    if (probe.ok) {
      if (json) {
        emitJson({ ok: true, file: rt.file, code: rt.code, registered: false, hubUrl: probe.url, note: 'Hub 在跑但未登记 runtime.json' });
      } else {
        out(probe.url);
        err('[sansan] 提示：Hub 在跑但未登记 runtime.json（可运行 sansan start 重新登记）。');
      }
      return 0;
    }
    if (json) emitJson({ ok: false, file: rt.file, code: rt.code, reason: rt.reason });
    else printRuntime(rt, false);
    return 1;
  }
  if (json) {
    const d = rt.data || {};
    emitJson({
      ok: true,
      file: rt.file,
      hubUrl: rt.hubUrl,
      mcpUrl: d.mcpUrl || '',
      gatewayUrl: d.gatewayUrl || '',
      protocol: d.protocol || DEFAULT_PROTOCOL,
      version: d.version || '',
      pid: rt.pid,
      state: d.state || 'running',
      startedAt: d.startedAt || '',
    });
  } else {
    out(rt.hubUrl);
  }
  return 0;
}

async function cmdStatus(args) {
  const json = args.includes('--json');
  const rt = readRuntime();
  let probe = null;
  let hubUrl = rt.ok ? rt.hubUrl : '';
  let unregistered = false;
  if (rt.ok) {
    probe = await httpJson(rt.hubUrl.replace(/\/+$/, '') + '/other-ai/info', { timeoutMs: 2000 });
  } else if (canProbeUnregistered(rt)) {
    const p = await probeDefaultHub();
    if (p.ok) {
      unregistered = true;
      hubUrl = p.url;
      probe = { ok: true, status: 200, json: p.info };
    }
  }
  const running = Boolean(probe && probe.ok);
  const reason = unregistered ? 'Hub 在跑但未登记 runtime.json' : rt.reason || (probe && !probe.ok ? probe.error || `HTTP ${probe.status}` : null);
  if (json) {
    emitJson({
      ok: running,
      file: rt.file,
      registered: rt.ok,
      hubUrl: running ? hubUrl : null,
      reason,
      runtime: rt.data || null,
      hub: probe ? { reachable: Boolean(probe.ok), status: probe.status || 0, url: hubUrl } : null,
    });
    return running ? 0 : 1;
  }
  const d = rt.data || {};
  out(`后台服务：${running ? (unregistered ? '运行中（Hub 在跑，runtime.json 未登记）' : '运行中') : rt.ok ? 'runtime.json 存在但 Hub 无响应' : '未运行'}`);
  if (rt.ok) {
    out(`  PID      ${rt.pid}`);
    out(`  Hub      ${rt.hubUrl}`);
    if (d.gatewayUrl && d.gatewayState !== 'disabled') out(`  Gateway  ${d.gatewayUrl}`);
    if (d.version) out(`  版本     ${d.version}`);
    if (d.protocol) out(`  协议     ${d.protocol}`);
    if (d.startedAt) out(`  启动于   ${d.startedAt}`);
  } else if (unregistered) {
    out(`  Hub      ${hubUrl}`);
    out('  说明     未找到 runtime.json，但默认端口有 Hub 响应；可用 sansan start 重新登记。');
  } else {
    out(`  原因     ${rt.reason}`);
    out(`  文件     ${rt.file}`);
  }
  out(`数据目录：${userDataDir()}`);
  return running ? 0 : 1;
}

async function cmdStart(args) {
  const wantUi = args.includes('--ui');
  const existing = await waitForHub(1200);
  if (existing.ok) {
    out(`后台服务已在运行：${existing.runtime.hubUrl}`);
  } else {
    const launch = daemonLaunch();
    if (!launch) {
      err('[sansan] 找不到可启动的后台服务（Sansan.exe / daemon/sansan-daemon.js 都不存在）。');
      return 1;
    }
    try {
      spawnDetached(launch.exe, launch.args, daemonEnv());
    } catch (e) {
      err('[sansan] 启动失败：' + ((e && e.message) || e));
      return 1;
    }
    const ready = await waitForHub(30000);
    if (!ready.ok) {
      err('[sansan] 后台服务未在 30 秒内就绪：' + ready.reason);
      err('[sansan] 运行 sansan doctor 查看诊断，或查看日志目录：' + path.join(userDataDir(), 'logs'));
      return 1;
    }
    out(`后台服务已启动：${ready.runtime.hubUrl}`);
  }
  if (wantUi) {
    const ui = uiLaunch();
    if (!ui) {
      err('[sansan] 找不到界面可执行文件（Sansan.exe 或开发依赖 electron）。');
      return 1;
    }
    spawnDetached(ui.exe, ui.args);
    out('总调度台已打开。');
  }
  return 0;
}

async function cmdStop() {
  const rt = readRuntime();
  if (!rt.ok) {
    if (rt.code === 'runtime.stopped') {
      out('后台服务已停止。');
      return 0;
    }
    out('后台服务未运行。' + (rt.code === 'runtime.stale' ? '（runtime.json 已失效）' : ''));
    return 0;
  }
  const pid = rt.pid;
  const controlToken = rt.data && rt.data.controlToken ? String(rt.data.controlToken) : '';
  const stopRes = controlToken
    ? await httpJson(rt.hubUrl.replace(/\/+$/, '') + '/sansan/daemon/call', {
        method: 'POST',
        body: { method: 'stop', args: {} },
        timeoutMs: 3000,
        headers: { 'x-sansan-control': controlToken },
      })
    : { ok: false, error: 'runtime.json 没有 controlToken' };
  if (stopRes.ok) {
    const until = Date.now() + 10000;
    while (Date.now() < until) {
      if (!pidAlive(pid)) {
        out('后台服务已停止。');
        return 0;
      }
      await sleep(250);
    }
  }
  if (!pidAlive(pid)) {
    out('后台服务已停止。');
    return 0;
  }
  err(`[sansan] 优雅停止${stopRes.ok ? '超时' : '接口不可用'}（${stopRes.error || stopRes.status || 'no-response'}），强制结束进程 ${pid}。`);
  const kill = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 8000, encoding: 'utf8' });
  if (pidAlive(pid)) {
    err('[sansan] 无法停止进程 ' + pid + '：' + String((kill && (kill.stderr || kill.stdout)) || '').trim());
    return 1;
  }
  out('后台服务已停止。');
  return 0;
}

async function cmdOpen() {
  const ui = uiLaunch();
  if (!ui) {
    err('[sansan] 找不到界面可执行文件（Sansan.exe 或开发依赖 electron）。');
    return 1;
  }
  spawnDetached(ui.exe, ui.args);
  out('总调度台已打开。');
  return 0;
}

async function cmdDoctor(args) {
  const json = args.includes('--json');
  const checks = [];
  const add = (id, label, ok, detail, critical) => checks.push({ id, label, ok: Boolean(ok), detail: detail || '', critical: critical !== false });

  const nodeExe = bundledNode();
  let nodeVersion = '';
  if (nodeExe) {
    const r = spawnSync(nodeExe, ['-v'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    nodeVersion = String((r && r.stdout) || '').trim();
  }
  add('app', '程序目录', fs.existsSync(path.join(APP_ROOT, 'main.js')) || Boolean(appExe()), APP_ROOT);
  add('node', '内置 Node 运行时', Boolean(nodeExe) || Boolean(process.version), nodeExe ? `${nodeExe} ${nodeVersion}` : `未随包分发，使用当前 ${process.version}`);
  if (nodeExe && nodeVersion) {
    const m = /^v(\d+)\.(\d+)/.exec(nodeVersion);
    const major = m ? Number(m[1]) : 0;
    const minor = m ? Number(m[2]) : 0;
    add('node-version', 'Node 版本满足 24.16+ / 26.1+', (major === 24 && minor >= 16) || (major === 26 && minor >= 1) || major > 26, nodeVersion);
  }

  const rt = readRuntime();
  add('runtime-file', 'runtime.json', rt.ok, rt.ok ? rt.file : `${rt.file}：${rt.reason}`, false);
  if (rt.ok) {
    add('pid', '后台进程存活', pidAlive(rt.pid), 'PID ' + rt.pid);
    const probe = await httpJson(rt.hubUrl.replace(/\/+$/, '') + '/sansan/daemon/health', { timeoutMs: 2500 });
    add('hub', '后台控制面可访问', probe.ok, probe.ok ? `${rt.hubUrl} · ${(probe.json && probe.json.version) || ''}` : `${rt.hubUrl}：${probe.error || 'HTTP ' + probe.status}`);
    if (rt.data && rt.data.gatewayUrl) {
      const gw = await httpJson(String(rt.data.gatewayUrl).replace(/\/+$/, '') + '/sansan/roster', { timeoutMs: 1500 });
      add('gateway', 'Gateway 可访问', gw.ok, gw.ok ? String(rt.data.gatewayUrl) : `${rt.data.gatewayUrl}：${gw.error || 'HTTP ' + gw.status}`, false);
    }
  } else {
    const probe = canProbeUnregistered(rt) ? await probeDefaultHub() : { ok: false };
    if (probe.ok) {
      add('pid', '后台进程存活', true, '未登记 runtime.json（Hub 在 ' + probe.url + ' 响应）', false);
      add('hub', 'Hub 可访问', true, probe.url + ' · 未登记 runtime.json', false);
    } else {
      add('pid', '后台进程存活', false, rt.reason);
      add('hub', 'Hub 可访问', false, '依赖 runtime.json');
    }
  }

  let writable = false;
  let writeDetail = '';
  const dir = userDataDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probeFile = path.join(dir, `.cli-write-probe-${process.pid}`);
    fs.writeFileSync(probeFile, 'ok');
    fs.rmSync(probeFile, { force: true });
    writable = true;
    writeDetail = dir;
  } catch (e) {
    writeDetail = dir + '：' + ((e && e.message) || e);
  }
  add('data-dir', '数据目录可写', writable, writeDetail);

  const binDir = path.join(APP_ROOT, 'bin');
  const pathHasBin = String(process.env.PATH || '')
    .split(path.delimiter)
    .some((p) => path.resolve(p || '.').toLowerCase() === binDir.toLowerCase());
  add('path', 'bin 目录在 PATH', pathHasBin, pathHasBin ? binDir : `${binDir} 不在当前 PATH（安装后需新开终端）`, false);

  const criticalOk = checks.every((c) => c.ok || !c.critical);
  if (json) {
    emitJson({ ok: criticalOk, appRoot: APP_ROOT, userData: dir, checks });
    return criticalOk ? 0 : 1;
  }
  out(`Sansan 诊断 · ${APP_ROOT}`);
  for (const c of checks) {
    const mark = c.ok ? '[ok]  ' : c.critical ? '[fail]' : '[warn]';
    out(`${mark} ${c.label}${c.detail ? '：' + c.detail : ''}`);
  }
  out(criticalOk ? '结论：关键项全部通过。' : '结论：存在关键项失败，见上方 [fail]。');
  return criticalOk ? 0 : 1;
}

function camelKey(k) {
  return String(k).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

function usageError(message) {
  const err = new Error(message);
  err.usage = true;
  return err;
}

function parseFlags(args, spec) {
  const value = new Set((spec && spec.value) || []);
  const bool = new Set((spec && spec.bool) || []);
  const multi = new Set((spec && spec.multi) || []);
  const out = { _: [] };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith('--')) {
      out._.push(arg);
      continue;
    }
    let key = arg.slice(2);
    let inline = null;
    const eq = key.indexOf('=');
    if (eq >= 0) {
      inline = key.slice(eq + 1);
      key = key.slice(0, eq);
    }
    if (bool.has(key)) {
      out[camelKey(key)] = inline == null ? true : !(inline === 'false' || inline === '0' || inline === 'no');
      continue;
    }
    if (key.startsWith('no-') && bool.has(key.slice(3))) {
      out[camelKey(key.slice(3))] = false;
      continue;
    }
    if (value.has(key) || multi.has(key)) {
      const v = inline != null ? inline : i + 1 < args.length ? args[++i] : '';
      const ck = camelKey(key);
      if (multi.has(key)) {
        if (!Array.isArray(out[ck])) out[ck] = [];
        out[ck].push(v);
      } else {
        out[ck] = v;
      }
      continue;
    }
    throw usageError(`未知选项：--${key}`);
  }
  return out;
}

function cliSessionFile() {
  if (process.env.SANSAN_CLI_SESSION_FILE) return path.resolve(process.env.SANSAN_CLI_SESSION_FILE);
  return path.join(userDataDir(), 'cli-sessions.json');
}

function readCliSessions() {
  try {
    const data = JSON.parse(fs.readFileSync(cliSessionFile(), 'utf8'));
    if (data && data.sessions && typeof data.sessions === 'object') return data;
  } catch (_) {
    /* ignore */
  }
  return { version: 1, sessions: {} };
}

function writeCliSessions(data) {
  const file = cliSessionFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

async function cliHubBase() {
  const rt = readRuntime();
  if (rt.ok) return rt.hubUrl.replace(/\/+$/, '');
  if (canProbeUnregistered(rt)) {
    const probe = await probeDefaultHub();
    if (probe.ok) return probe.url.replace(/\/+$/, '');
  }
  const d = runtimeDiag(rt);
  const message = `无法发现 Sansan Hub（阶段 discover）：${rt.reason || 'Hub 不可用'}`;
  throw cliErrorFromBody({
    ok: false,
    code: 'hub.unavailable',
    message,
    error: message,
    status: 0,
    retryable: true,
    phase: 'discover',
    hub: { url: d.url, host: d.host, port: d.port, pid: d.pid, registered: d.registered, version: d.version },
    raw_error: rt.reason || 'Hub 不可用',
    nextActions: [
      { action: 'status', reason: '运行 sansan status --json 查看服务与 runtime.json 状态' },
      { action: 'doctor', reason: '运行 sansan doctor 查看关键项诊断' },
      { action: 'start', reason: '若服务确实未运行，运行 sansan start 启动后台服务' },
    ],
  });
}

function cliExplicitName(flags) {
  return String(flags.name || process.env.SANSAN_AGENT_NAME || '').trim();
}

function cliSessionKey(flags) {
  const explicitKey = flags.agentKey || process.env.SANSAN_AGENT_KEY;
  if (explicitKey) return String(explicitKey);
  return `cli:${cliExplicitName(flags) || 'sansan-cli'}`;
}

function cliDefaultName(key) {
  // 不同 agentKey 不再共用固定显示名「Sansan CLI」，避免在 Hub/桌面上同名难辨；同一 key 重连仍稳定同名。
  const hash = crypto.createHash('sha1').update(String(key)).digest('hex').slice(0, 8);
  return `Sansan CLI ${hash}`;
}

async function cliEnsureSession(base, flags, force) {
  const key = cliSessionKey(flags);
  const store = readCliSessions();
  const cur = store.sessions[key];
  if (!force && cur && cur.id && cur.token && cur.hubUrl === base && Number(cur.expiresAt || 0) > Date.now() + 2000) {
    return { key, ...cur };
  }
  const name = cliExplicitName(flags) || cliDefaultName(key);
  const kind = flags.kind || 'cli';
  // join 带稳定 agentKey，是幂等接入：网络超时/断连退避重试一次（不会新建重复席位）。
  const r = await httpJsonAttempts(
    base + '/other-ai/join',
    { method: 'POST', body: { name, kind, group: 'CLI', agentKey: key }, timeoutMs: joinTimeoutMs() },
    2,
    retryBackoffMs(),
  );
  if (r.status === undefined) {
    throw cliErrorFromBody(transportErrorBody(base, 'join', r.error, r.attempts, true));
  }
  if (!r.ok || !r.json || !r.json.token) {
    const msg = (r.json && (r.json.message || r.json.error)) || r.text || r.error || `HTTP ${r.status || 'error'}`;
    const message = `CLI 接入 Sansan Hub 失败（阶段 join）：${msg}`;
    const body = Object.assign(
      {},
      r.json && typeof r.json === 'object' && !Array.isArray(r.json) ? r.json : {},
      {
        ok: false,
        code: (r.json && r.json.code) || 'hub.join_failed',
        message,
        error: message,
        status: Number(r.status) || 0,
        retryable: Number(r.status) >= 500 || Number(r.status) === 429,
        phase: 'join',
        attempts: r.attempts,
        hub: hubDiag(base),
      },
    );
    if (!Array.isArray(body.nextActions) || !body.nextActions.length) {
      body.nextActions = [
        { action: 'status', reason: '运行 sansan status --json 检查 Hub 是否可达' },
        { action: 'retry', reason: '稍后重试；若 Hub 正在重启，等待几秒后再试' },
      ];
    }
    throw cliErrorFromBody(body);
  }
  const entry = {
    id: r.json.id,
    token: r.json.token,
    name: r.json.name,
    expiresAt: r.json.expiresAt,
    hubUrl: base,
    updatedAt: Date.now(),
  };
  if (r.json.identity_collision === true) {
    entry.identityCollision = true;
    entry.existingPeer = r.json.existing_peer || null;
    if (flags.json !== true) {
      err('[sansan] 提示：' + (r.json.hint || '同名席位属于其它身份；已按当前 agentKey 新建独立窗口，后续请继续使用同一 agentKey。'));
    }
  }
  store.sessions[key] = entry;
  writeCliSessions(store);
  return { key, ...entry };
}

function isCliAuthError(r) {
  if (!r || r.status !== 403) return false;
  const code = r.json && r.json.code;
  if (code === 'auth.invalid_token' || code === 'bus.invalid_token') return true;
  return /令牌|participant|参与者|重新 join|rejoin/i.test(String((r.json && (r.json.error || r.json.message)) || r.text || ''));
}

async function cliCallAuthed(base, flags, method, pathFn, bodyFn, opts) {
  let session = await cliEnsureSession(base, flags, false);
  const o = opts || {};
  const phase = o.phase || 'request';
  const idempotent = o.idempotent === true;
  const timeoutMs = o.timeoutMs || 15000;
  const maxAttempts = idempotent ? 2 : 1;
  for (let authAttempt = 0; authAttempt < 2; authAttempt += 1) {
    const p = typeof pathFn === 'function' ? pathFn(session) : pathFn;
    const body = typeof bodyFn === 'function' ? bodyFn(session) : bodyFn;
    const r = await httpJsonAttempts(base + p, { method, body, timeoutMs }, maxAttempts, retryBackoffMs());
    if (r.status === undefined) {
      // 只对幂等只读步骤重试；写/提交步骤不自动重试，返回诊断让调用方先核对服务端状态。
      const errBody = transportErrorBody(base, phase, r.error, r.attempts, idempotent);
      return { ok: false, status: 0, json: errBody, text: '', error: r.error, transport: true, session };
    }
    if (authAttempt === 0 && isCliAuthError(r)) {
      session = await cliEnsureSession(base, flags, true);
      continue;
    }
    if (!r.ok) {
      const j = r.json && typeof r.json === 'object' && !Array.isArray(r.json) ? Object.assign({}, r.json) : null;
      if (j) {
        if (j.retryable === undefined) j.retryable = Number(r.status) >= 500 || Number(r.status) === 429 || Number(r.status) === 408;
        if (j.status === undefined) j.status = Number(r.status) || 0;
        if (j.phase === undefined) j.phase = phase;
        if (j.hub === undefined) j.hub = hubDiag(base);
        return { ...r, json: j, session };
      }
    }
    return { ...r, session };
  }
  const message = `重新接入 Sansan Hub 后仍鉴权失败（阶段 ${phase}）`;
  return {
    ok: false,
    status: 0,
    json: { ok: false, code: 'hub.reauth_failed', message, error: message, status: 0, retryable: true, phase, hub: hubDiag(base) },
    text: '',
    error: message,
    transport: true,
    session,
  };
}

function stripBom(text) {
  return String(text).replace(/^\uFEFF/, '');
}

function readFileText(fileValue, label) {
  let raw;
  try {
    raw = fileValue === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(path.resolve(fileValue), 'utf8');
  } catch (e) {
    throw usageError(`读取 ${label || '文件'} 失败（${fileValue}）：${(e && e.message) || e}`);
  }
  return stripBom(raw);
}

function readTextOption(value, fileValue, label) {
  if (fileValue !== undefined) return readFileText(fileValue, label);
  return value;
}

function normalizeAnchorFileText(raw) {
  let text = stripBom(raw).replace(/\r\n?/g, '\n');
  if (text.endsWith('\n')) text = text.slice(0, -1);
  return text;
}

function readAnchorOption(inline, fileValue, label) {
  if (inline !== undefined && fileValue !== undefined) throw usageError(`${label} 与 ${label}-file 只能传一个`);
  if (fileValue !== undefined) {
    const text = normalizeAnchorFileText(readFileText(fileValue, `${label}-file`));
    if (!text.trim()) throw usageError(`${label}-file 内容为空（${fileValue}）`);
    return text;
  }
  return inline;
}

function rangeHuman(j) {
  if (!j || typeof j !== 'object') return '';
  if (j.global_start_line == null || j.global_end_line == null) return '';
  const exc = j.end_exclusive === true || j.end_inclusive === false;
  const flags = [];
  if (j.end_inclusive !== undefined) flags.push(`end_inclusive=${j.end_inclusive === true}`);
  if (j.end_exclusive !== undefined) flags.push(`end_exclusive=${j.end_exclusive === true}`);
  if (!flags.length) flags.push(exc ? 'end_exclusive=true' : 'end_inclusive=true');
  return `lines ${j.global_start_line}-${j.global_end_line} (${flags.join(', ')})`;
}

function clipText(v, max) {
  const t = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  const n = max || 160;
  return t.length > n ? t.slice(0, n) + '…' : t;
}

function actionText(a) {
  if (typeof a === 'string') return a;
  if (!a || typeof a !== 'object') return String(a);
  const head = a.action ? String(a.action) : 'action';
  const bits = [];
  if (a.tool) bits.push('tool=' + a.tool);
  if (a.endpoint) bits.push('endpoint=' + a.endpoint);
  if (a.unit_id) bits.push('unit_id=' + a.unit_id);
  if (a.reason) bits.push(a.reason);
  else if (a.hint) bits.push(a.hint);
  else if (a.body) bits.push('body=' + JSON.stringify(a.body));
  return `${head}${bits.length ? ': ' + bits.join(' · ') : ''}`;
}

function diagText(diag) {
  if (!diag) return '';
  const h = diag.hub || diag;
  const bits = [];
  if (h.url) bits.push(`hub=${h.url}`);
  if (h.port != null) bits.push(`port=${h.port}`);
  if (h.pid != null) bits.push(`pid=${h.pid}`);
  else bits.push('pid=unknown');
  if (h.registered === false) bits.push('runtime未登记');
  if (h.version) bits.push(`version=${h.version}`);
  if (diag.phase) bits.push(`phase=${diag.phase}`);
  if (diag.attempts != null) bits.push(`attempts=${diag.attempts}`);
  return bits.join(' · ');
}

function formatErrorBody(j, result) {
  const b = j && typeof j === 'object' ? j : {};
  const code = b.code || 'error';
  const msg = b.message || b.error || (result && (result.error || result.text)) || '';
  const lines = [];
  const status = Number(b.status != null ? b.status : result && result.status);
  lines.push(`[sansan] ${code}${msg ? ': ' + msg : ''}${status ? ` (status=${status})` : ''}`);
  const meta = [];
  if (b.retryable !== undefined) meta.push(`retryable=${b.retryable === true}`);
  if (b.param) meta.push(`param=${b.param}`);
  if (b.reason) meta.push(`reason=${b.reason}`);
  if (b.which) meta.push(`which=${b.which}`);
  if (b.file) meta.push(`file=${typeof b.file === 'string' ? b.file : JSON.stringify(b.file)}`);
  if (typeof b.anchor === 'string') meta.push(`anchor=${JSON.stringify(clipText(b.anchor, 120))}`);
  if (typeof b.end_anchor === 'string') meta.push(`end_anchor=${JSON.stringify(clipText(b.end_anchor, 120))}`);
  if (b.unit_id) meta.push(`unit_id=${b.unit_id}`);
  const range = rangeHuman(b);
  if (range) meta.push(range);
  if (meta.length) lines.push('  ' + meta.join(' · '));
  const diag = (result && result.diag) || (b.hub ? { hub: b.hub, phase: b.phase, attempts: b.attempts } : null);
  if (diag) {
    const d = diagText(diag);
    if (d) lines.push('  ' + d);
  }
  // 候选位置：candidate_lines（带原文）与 candidates（纯行号）是同一信息，只打印一份。
  const candLines = Array.isArray(b.candidate_lines)
    ? b.candidate_lines
    : Array.isArray(b.candidates) && b.candidates.some((c) => c && typeof c === 'object' && ('line' in c || 'text' in c))
      ? b.candidates
      : [];
  if (candLines.length) {
    lines.push('  candidate_lines:');
    for (const c of candLines.slice(0, 12)) {
      if (c && typeof c === 'object') {
        const lineNo = c.line != null ? c.line : c.lineNumber;
        lines.push(`    line ${lineNo != null ? lineNo : '?'}: ${clipText(c.text || c.snippet || '', 160)}`);
      } else {
        lines.push(`    ${c}`);
      }
    }
    if (candLines.length > 12) lines.push(`    … 共 ${candLines.length} 处`);
  } else if (Array.isArray(b.candidates) && b.candidates.length) {
    lines.push('  candidates: ' + b.candidates.slice(0, 20).map((c) => (c && typeof c === 'object' ? JSON.stringify(c) : String(c))).join(', '));
  }
  if (Array.isArray(b.rejected_hunks) && b.rejected_hunks.length) {
    lines.push('  rejected_hunks:');
    for (const h of b.rejected_hunks.slice(0, 12)) lines.push(`    ${typeof h === 'string' ? h : JSON.stringify(h)}`);
    if (b.rejected_hunks.length > 12) lines.push(`    … 共 ${b.rejected_hunks.length} 个`);
  }
  const blocking = Array.isArray(b.blocking_units) && b.blocking_units.length
    ? b.blocking_units
    : Array.isArray(b.blocking) && b.blocking.some((x) => x && typeof x === 'object')
      ? b.blocking
      : [];
  if (blocking.length) {
    lines.push('  blocking:');
    for (const blk of blocking.slice(0, 8)) {
      if (blk && typeof blk === 'object') {
        const bits = [];
        if (blk.unit_id) bits.push(blk.unit_id);
        if (blk.agent) bits.push('agent=' + blk.agent);
        if (blk.anchor) bits.push('anchor=' + JSON.stringify(clipText(blk.anchor, 80)));
        lines.push('    ' + (bits.length ? bits.join(' · ') : JSON.stringify(blk)));
      } else {
        lines.push('    ' + String(blk));
      }
    }
  } else if (b.holder && typeof b.holder === 'object' && b.holder.id) {
    lines.push(`  holder: ${b.holder.id}${b.holder.unit_id ? ' · ' + b.holder.unit_id : ''}`);
  }
  if (Array.isArray(b.nextActions) && b.nextActions.length) {
    lines.push('  nextActions:');
    for (const a of b.nextActions.slice(0, 8)) lines.push('    - ' + actionText(a));
    if (b.nextActions.length > 8) lines.push(`    … 共 ${b.nextActions.length} 条`);
  }
  return lines.join('\n');
}

function synthesizeErrorBody(result) {
  const raw = result && (result.error || result.text) ? String(result.error || result.text) : `HTTP ${result && result.status ? result.status : 'error'}`;
  const timeout = /timeout|timed out/i.test(raw);
  return {
    ok: false,
    code: result && result.code ? result.code : timeout ? 'hub.timeout' : 'hub.request_failed',
    message: raw,
    error: raw,
    status: result && result.status != null ? result.status : 0,
    retryable: Boolean(result && result.diag && result.diag.idempotent),
  };
}

function printCliResult(result, flags, human) {
  const json = result.json && typeof result.json === 'object' ? result.json : null;
  const ok = Boolean(result.ok && result.status < 400 && json && json.ok !== false);
  if (flags.json) {
    if (json) emitJson(json);
    else {
      emitJson(Object.assign(synthesizeErrorBody(result), result.diag ? {
        hub: result.diag.hub,
        phase: result.diag.phase,
        attempts: result.diag.attempts,
      } : {}));
    }
    return ok ? 0 : 1;
  }
  if (ok) {
    if (json && typeof human === 'function') {
      const text = human(json, result);
      if (text) out(text);
      else emitJson(json);
    } else if (json) {
      emitJson(json);
    } else if (result.text) {
      out(result.text);
    }
    return 0;
  }
  // 非 JSON 模式：错误只打印一次（到 stderr），不再让人类回执与 stderr 重复输出同一 message。
  err(formatErrorBody(json || synthesizeErrorBody(result), result));
  return 1;
}

const COLLAB_VALUE_FLAGS = [
  'name', 'kind', 'agent-key', 'root', 'body', 'body-file', 'request-file', 'file',
  'start', 'start-anchor', 'start-anchor-file', 'end', 'end-anchor', 'end-anchor-file',
  'content', 'content-file', 'patch', 'patch-file', 'briefing-rev', 'retry-ms', 'max-attempts',
  'lease-ms', 'unit-id', 'handover-to', 'note',
];
const COLLAB_BOOL_FLAGS = ['json', 'commit', 'seal', 'overwrite', 'partial', 'end-inclusive', 'end-exclusive'];
const COLLAB_MULTI_FLAGS = ['alt-start'];
const COLLAB_ACTIONS = new Set([
  'context', 'status', 'ack', 'occupy', 'write', 'write_patch', 'commit', 'seal', 'takeover',
  'cleanup_pads', 'read_comments', 'drop_comments', 'release', 'abandon', 'claim', 'require',
  'record', 'check', 'present', 'patch',
]);

function readJsonObjectFile(fileValue, label) {
  const raw = readFileText(fileValue, label);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw usageError(`${label} 不是有效 JSON：${(e && e.message) || e}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw usageError(`${label} 必须是 JSON 对象`);
  return parsed;
}

function mergeFlagOrRequest(flagVal, reqVal, fallback) {
  if (flagVal !== undefined) return flagVal;
  if (reqVal !== undefined) return reqVal;
  return fallback;
}

function buildEditInput(flags) {
  let req = {};
  if (flags.body !== undefined || flags.bodyFile !== undefined) {
    throw usageError('collab edit 不支持 --body/--body-file；请用 --content/--content-file、--patch/--patch-file 或 --request-file');
  }
  if (flags.requestFile !== undefined) req = readJsonObjectFile(flags.requestFile, '--request-file');
  const startInline = mergeFlagOrRequest(flags.startAnchor !== undefined ? flags.startAnchor : flags.start, req.start_anchor, undefined);
  const startAnchor = readAnchorOption(startInline, flags.startAnchorFile, '--start-anchor');
  const endInline = mergeFlagOrRequest(flags.endAnchor !== undefined ? flags.endAnchor : flags.end, req.end_anchor, undefined);
  const endAnchor = readAnchorOption(endInline, flags.endAnchorFile, '--end-anchor');
  const file = mergeFlagOrRequest(flags.file, req.file, undefined);
  if (!file) throw usageError('collab edit 需要 --file（或 --request-file 里带 file）');
  if (!startAnchor) throw usageError('collab edit 需要 --start-anchor 或 --start-anchor-file（或 --request-file 里带 start_anchor）');
  const hasFlagContent = flags.content !== undefined || flags.contentFile !== undefined;
  const hasFlagPatch = flags.patch !== undefined || flags.patchFile !== undefined;
  const content = hasFlagContent ? readTextOption(flags.content, flags.contentFile, '--content-file') : req.content;
  const patch = hasFlagPatch ? readTextOption(flags.patch, flags.patchFile, '--patch-file') : req.patch;
  if ((content === undefined) === (patch === undefined)) {
    throw usageError('collab edit 需要且只能传 --content/--content-file 或 --patch/--patch-file 之一（或 --request-file 里带 content / patch 之一）');
  }
  const rootVal = mergeFlagOrRequest(flags.root, req.root, undefined);
  const endInclusive = mergeFlagOrRequest(flags.endInclusive, req.end_inclusive !== undefined ? req.end_inclusive : req.endInclusive, undefined);
  const endExclusive = mergeFlagOrRequest(flags.endExclusive, req.end_exclusive !== undefined ? req.end_exclusive : req.endExclusive, undefined);
  const commit = mergeFlagOrRequest(flags.commit, req.commit, true) !== false;
  const seal = mergeFlagOrRequest(flags.seal, req.seal, false) === true;
  const overwrite = mergeFlagOrRequest(flags.overwrite, req.overwrite, false) === true;
  const partial = mergeFlagOrRequest(flags.partial, req.partial, false) === true;
  const altStart = mergeFlagOrRequest(flags.altStart, req.alt_start_anchors, []);
  const briefingRev = mergeFlagOrRequest(flags.briefingRev, req.briefingRev !== undefined ? req.briefingRev : req.briefing_rev, undefined);
  const retryMs = mergeFlagOrRequest(flags.retryMs, req.retry_ms, undefined);
  const maxAttempts = mergeFlagOrRequest(flags.maxAttempts, req.max_attempts, undefined);
  const leaseMs = mergeFlagOrRequest(flags.leaseMs, req.lease_ms, undefined);
  const input = {
    file,
    ...(rootVal ? { root: path.resolve(String(rootVal)) } : {}),
    start_anchor: startAnchor,
    alt_start_anchors: Array.isArray(altStart) ? altStart : [],
    ...(content !== undefined ? { content } : { patch }),
    commit,
    seal,
    overwrite,
  };
  if (partial) input.partial = true;
  if (endAnchor !== undefined) input.end_anchor = endAnchor;
  if (endInclusive !== undefined) input.end_inclusive = endInclusive;
  if (endExclusive !== undefined) input.end_exclusive = endExclusive;
  if (briefingRev !== undefined && briefingRev !== null && briefingRev !== '') input.briefingRev = briefingRev;
  if (retryMs !== undefined) input.retry_ms = Number(retryMs);
  if (maxAttempts !== undefined) input.max_attempts = Number(maxAttempts);
  if (leaseMs !== undefined) input.lease_ms = Number(leaseMs);
  return input;
}

async function cmdCollab(args) {
  if (args[0] === 'help') {
    out(collabHelpText(args[1]));
    return 0;
  }
  const sub = args[0] && !args[0].startsWith('--') ? args[0] : 'context';
  const rest = sub === args[0] ? args.slice(1) : args;
  const flags = parseFlags(rest, { value: COLLAB_VALUE_FLAGS, bool: COLLAB_BOOL_FLAGS, multi: COLLAB_MULTI_FLAGS });
  if (flags._.length) throw usageError('多余的位置参数：' + flags._.join(' '));
  if (sub === 'edit') {
    const input = buildEditInput(flags);
    const base = await cliHubBase();
    const peer = await cliEnsureSession(base, flags, false);
    const adapter = {
      handle: async ({ action, body }) => {
        const idempotent = action === 'context' || action === 'status' || action === 'check' || action === 'read_comments';
        const r = await cliCallAuthed(base, flags, 'POST', `/other-ai/collab/${encodeURIComponent(action)}`, (s) => Object.assign({}, body || {}, { id: s.id, token: s.token }), {
          timeoutMs: 20000,
          phase: `collab.edit.${action}`,
          idempotent,
        });
        const rb = r.json && typeof r.json === 'object'
          ? r.json
          : { ok: false, code: 'collab.http', message: r.error || r.text || `HTTP ${r.status || 'error'}`, retryable: Boolean(r.transport), status: Number(r.status) || 0 };
        const status = Number(r.status) || (r.transport ? 503 : rb.ok === false ? 400 : 200);
        return { status, body: rb };
      },
    };
    const er = await editUnit({ collab: adapter, agentId: peer.id, input });
    const rb = er.body || { ok: false, code: 'edit.failed', message: 'edit failed' };
    return printCliResult({ ok: er.status < 400 && rb.ok !== false, status: er.status, json: rb }, flags, (j) => {
      const rng = rangeHuman(j);
      const w = j.write && j.write.applied != null ? ` · write applied=${j.write.applied}` : '';
      return `${j.status || 'ok'}: ${j.file || input.file} (${j.unit_id || 'no-unit'})${rng ? ' · ' + rng : ''}${w}`;
    });
  }
  // 非 edit：先完成参数/文件读取与 JSON body 组装，再做 Hub 发现（用法错误优先于连接错误）。
  if (flags.requestFile !== undefined && flags.bodyFile !== undefined) throw usageError('--request-file 与 --body-file 只能传一个');
  if (flags.requestFile !== undefined && flags.body !== undefined) throw usageError('--request-file 与 --body 只能传一个');
  let body = {};
  const bodyFile = flags.requestFile !== undefined ? flags.requestFile : flags.bodyFile;
  const bodyLabel = flags.requestFile !== undefined ? '--request-file' : '--body-file';
  if (bodyFile !== undefined) {
    body = readJsonObjectFile(bodyFile, bodyLabel);
  } else if (flags.body !== undefined) {
    let parsed;
    try {
      parsed = JSON.parse(flags.body);
    } catch (_) {
      throw usageError('--body 必须是 JSON 对象');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw usageError('--body 必须是 JSON 对象');
    body = parsed;
  }
  const startInline = flags.startAnchor !== undefined ? flags.startAnchor : flags.start;
  const startAnchor = readAnchorOption(startInline, flags.startAnchorFile, '--start-anchor');
  const endInline = flags.endAnchor !== undefined ? flags.endAnchor : flags.end;
  const endAnchor = readAnchorOption(endInline, flags.endAnchorFile, '--end-anchor');
  const content = readTextOption(flags.content, flags.contentFile, '--content-file');
  const patch = readTextOption(flags.patch, flags.patchFile, '--patch-file');
  if (flags.root !== undefined) flags.root = path.resolve(flags.root);
  const set = (k, v) => {
    if (v !== undefined) body[k] = v;
  };
  set('root', flags.root);
  set('file', flags.file);
  set('start_anchor', startAnchor);
  set('end_anchor', endAnchor);
  set('unit_id', flags.unitId);
  if (flags.overwrite !== undefined) set('overwrite', flags.overwrite === true);
  set('handover_to', flags.handoverTo);
  set('note', flags.note);
  set('briefingRev', flags.briefingRev);
  if (flags.endInclusive !== undefined) set('end_inclusive', flags.endInclusive);
  if (flags.endExclusive !== undefined) set('end_exclusive', flags.endExclusive);
  if (flags.partial !== undefined) set('partial', flags.partial === true);
  if (flags.leaseMs !== undefined) set('lease_ms', Number(flags.leaseMs));
  if (content !== undefined) set('content', content);
  if (patch !== undefined) set('patch', patch);
  if (!COLLAB_ACTIONS.has(sub)) throw usageError('未知 collab 子命令：' + sub + '（可用 --help 查看）');
  const base = await cliHubBase();
  const idempotent = sub === 'context' || sub === 'status' || sub === 'check' || sub === 'read_comments';
  const r = await cliCallAuthed(base, flags, 'POST', `/other-ai/collab/${encodeURIComponent(sub)}`, (s) => Object.assign({}, body, { id: s.id, token: s.token }), {
    timeoutMs: 30000,
    phase: `collab.${sub}`,
    idempotent,
  });
  return printCliResult(r, flags, (j) => {
    const rng = rangeHuman(j);
    if (sub === 'context') return `context: ok${j.root ? ' · root=' + j.root : ''}${j.mode ? ' · mode=' + j.mode : ''}`;
    if (sub === 'check') return `check: ok${rng ? ' · ' + rng : ''}`;
    if (sub === 'read_comments') return `read_comments: ok${rng ? ' · ' + rng : ''}`;
    return `${sub}: ok${j.unit_id ? ' unit=' + j.unit_id : ''}${rng ? ' · ' + rng : ''}`;
  });
}

const MSG_VALUE_FLAGS = ['name', 'kind', 'agent-key', 'to', 'room', 'room-id', 'text', 'text-file', 'wait', 'wait-ms', 'timeout', 'timeout-ms', 'reply-to', 'after', 'limit', 'request-id', 'purpose', 'members', 'member'];
const MSG_BOOL_FLAGS = ['json', 'expects-reply', 'expect-reply', 'peek', 'fallback', 'open'];

function splitList(v) {
  return String(v || '').split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
}

function deliveryHuman(d) {
  if (!d || typeof d !== 'object') return '';
  if (d.room || d.recipients != null) {
    return `投递：群聊 ${d.room || ''} · 成员 ${d.recipients != null ? d.recipients : '?'} 人 · 在线 ${d.online != null ? d.online : '?'} 人`;
  }
  const online = d.online === true;
  const queued = d.queued === true;
  return `投递：${online && !queued ? '对方在线，已投递' : '对方离线，已入队（queued）'}（to=${d.to || '?'} online=${online} queued=${queued}）`;
}

function nextActionsHuman(list) {
  if (!Array.isArray(list) || !list.length) return '';
  return 'nextActions:\n' + list.map((a) => '  - ' + actionText(a)).join('\n');
}

function msgHuman(j) {
  if (!j || typeof j !== 'object') return '';
  if (Array.isArray(j.messages)) {
    if (!j.messages.length) return '（无新消息）';
    return j.messages.map((m) => `[${m.seq}] ${m.fromName || m.fromId}${m.roomId ? ' @' + (m.roomName || m.roomId) : ''}: ${m.text}`).join('\n');
  }
  if (Array.isArray(j.peers)) return j.peers.map((p) => `${p.online ? '*' : '-'} ${p.id} ${p.name} [${p.kind}]${p.coordinator ? ' (总调度)' : ''}`).join('\n');
  if (Array.isArray(j.rooms)) return j.rooms.map((r) => `${r.id} ${r.name} (${r.memberCount} 人, 未读 ${r.unread})`).join('\n') || '（无群聊）';
  if (j.message) {
    const m = j.message;
    const target = m.roomId ? `@${m.roomName || m.roomId}` : `→ ${m.toId || (j.delivery && j.delivery.to) || ''}`;
    const lines = [`[${m.seq != null ? m.seq : '?'}] ${m.fromName || m.fromId || ''} ${target}: ${m.text != null ? m.text : ''}`];
    const dh = deliveryHuman(j.delivery);
    if (dh) lines.push(dh);
    if (j.request) {
      const fb = j.request.fallback ? ` · fallback=${j.request.fallback.status}${j.request.fallback.reason ? '(' + j.request.fallback.reason + ')' : ''}` : '';
      lines.push(`request ${j.request.id}: ${j.request.status}${fb}`);
    }
    if (j.reply) lines.push(`回复：${j.reply.text} (${j.reply.fromName || j.reply.fromId || ''})`);
    const na = nextActionsHuman(j.nextActions);
    if (na) lines.push(na);
    return lines.join('\n');
  }
  if (j.reply) return `回复：${j.reply.text}\n(${j.reply.fromName || j.reply.fromId})`;
  if (j.request) {
    const fb = j.request.fallback ? ` · fallback=${j.request.fallback.status}${j.request.fallback.reason ? '(' + j.request.fallback.reason + ')' : ''}` : '';
    return `request ${j.request.id}: ${j.request.status}${fb}`;
  }
  if (j.room) return `群聊 ${j.room.id} ${j.room.name} (${j.room.memberCount} 人)`;
  const parts = [j.ok ? 'ok' : `${j.code || 'error'}: ${j.message || j.error || ''}`];
  const dh = deliveryHuman(j.delivery);
  if (dh) parts.push(dh);
  const na = nextActionsHuman(j.nextActions);
  if (na) parts.push(na);
  return parts.join('\n');
}

async function cmdMsg(args) {
  if (args[0] === 'help') {
    out(msgHelpText(args[1]));
    return 0;
  }
  const sub = args[0] && !args[0].startsWith('--') ? args[0] : 'peers';
  const rest = sub === args[0] ? args.slice(1) : args;
  const flags = parseFlags(rest, { value: MSG_VALUE_FLAGS, bool: MSG_BOOL_FLAGS });
  // 先在无网络依赖的分支完成参数校验（未知子命令/缺参数时仍返回退出码 2，而不是连接错误）。
  if (!['peers', 'inbox', 'requests', 'send', 'room'].includes(sub)) throw usageError('未知 msg 子命令：' + sub);
  const base = await cliHubBase();
  const authPath = (pathname, query) => (s) => {
    const q = new URLSearchParams(query || {});
    q.set('id', s.id);
    q.set('token', s.token);
    return pathname + '?' + q.toString();
  };
  if (sub === 'peers') {
    if (flags._.length) throw usageError('msg peers 不接受位置参数');
    const r = await cliCallAuthed(base, flags, 'GET', authPath('/other-ai/bus/peers', {}), undefined, { phase: 'msg.peers', idempotent: true });
    return printCliResult(r, flags, msgHuman);
  }
  if (sub === 'inbox') {
    if (flags._.length) throw usageError('msg inbox 不接受位置参数');
    const q = {};
    if (flags.after !== undefined) q.after = flags.after;
    if (flags.peek) q.peek = '1';
    if (flags.limit !== undefined) q.limit = flags.limit;
    // inbox 会推进游标，超时不自动重试，避免响应丢失后重试拿到空页。
    const r = await cliCallAuthed(base, flags, 'GET', authPath('/other-ai/bus/inbox', q), undefined, { phase: 'msg.inbox', idempotent: false });
    return printCliResult(r, flags, msgHuman);
  }
  if (sub === 'requests') {
    const reqId = flags.requestId || flags._[0];
    if (!reqId) throw usageError('msg requests 需要 --request-id');
    const r = await cliCallAuthed(base, flags, 'GET', authPath('/other-ai/bus/requests', { request_id: reqId }), undefined, { phase: 'msg.requests', idempotent: true });
    return printCliResult(r, flags, msgHuman);
  }
  if (sub === 'send') {
    if (flags._.length) throw usageError('msg send 不接受位置参数；用 --to/--room/--text');
    const text = readTextOption(flags.text, flags.textFile);
    if (!text || !String(text).trim()) throw usageError('msg send 需要 --text 或 --text-file');
    const expects = Boolean(flags.expectsReply || flags.expectReply);
    const waitRaw = flags.waitMs !== undefined ? flags.waitMs : flags.wait;
    const timeoutRaw = flags.timeoutMs !== undefined ? flags.timeoutMs : flags.timeout;
    const body = {
      to: flags.to,
      room: flags.room,
      text: String(text),
      expects_reply: expects,
      wait_ms: waitRaw !== undefined ? Number(waitRaw) : undefined,
      timeout_ms: timeoutRaw !== undefined ? Number(timeoutRaw) : undefined,
      reply_to: flags.replyTo,
      fallback: flags.fallback === false ? false : undefined,
    };
    const timeoutMs = Math.max(10000, Math.min(40000, Number(waitRaw || 0) + 5000));
    const r = await cliCallAuthed(base, flags, 'POST', '/other-ai/bus/send', (s) => Object.assign({}, body, { id: s.id, token: s.token }), { timeoutMs, phase: 'msg.send', idempotent: false });
    return printCliResult(r, flags, msgHuman);
  }
  if (sub === 'room') {
    const hasAction = Boolean(rest[0] && !rest[0].startsWith('--'));
    const action = hasAction ? rest[0] : 'list';
    const rf = parseFlags(hasAction ? rest.slice(1) : rest, { value: MSG_VALUE_FLAGS, bool: MSG_BOOL_FLAGS });
    const body = {
      action,
      room_id: rf.roomId || rf.room,
      room: rf.room,
      name: rf.name,
      purpose: rf.purpose,
      member: rf.member,
      open: rf.open === false ? false : undefined,
      members: rf.members !== undefined ? splitList(rf.members) : rf._.length ? rf._ : undefined,
    };
    const r = await cliCallAuthed(base, rf, 'POST', '/other-ai/bus/rooms', (s) => Object.assign({}, body, { id: s.id, token: s.token }), { phase: 'msg.room.' + action, idempotent: action === 'list' });
    return printCliResult(r, rf, msgHuman);
  }
  throw usageError('未知 msg 子命令：' + sub);
}

function helpText() {
  return [
    'sansan <子命令> [选项]',
    '',
    '子命令：',
    '  endpoint [--json]   打印本地 Hub 地址（来自 runtime.json；缺失时探测默认端口）',
    '  status [--json]     显示后台服务状态（runtime.json 未登记但 Hub 在跑也会报告）',
    '  start [--ui]        启动后台服务；--ui 同时打开总调度台',
    '  stop                停止后台服务',
    '  open                打开总调度台',
    '  doctor [--json]     检查 runtime.json、端口、数据目录、Node 版本、PATH',
    '  collab <action> [--json]  并行写单元；edit 自动 context→occupy→write/write_patch→commit/seal',
    '  msg <peers|send|inbox|room|requests> [--json]  AI 间单聊/群聊/兜底',
    '',
    '子命令帮助：sansan <子命令> --help（例如 sansan collab edit --help、sansan msg send --help）',
    '',
    '示例：',
    '  sansan collab edit --root G:\\proj --file src\\a.ts --start-anchor-file start.txt --end-anchor-file end.txt --end-exclusive --content-file unit.txt --json',
    '  sansan collab edit --root G:\\proj --file src\\a.ts --request-file edit.json --json',
    '  sansan msg peers --json',
    '  sansan msg send --to Nova --text "你改哪一段？" --expects-reply --wait 15000 --json',
    '  sansan msg inbox --json',
    '',
    '退出码：0 正常 · 1 服务不可用或检查失败/请求失败 · 2 用法错误',
  ].join('\n');
}

function subHelpText(cmd) {
  const map = {
    endpoint: '用法：sansan endpoint [--json]\n  打印本地 Hub 地址（来自 runtime.json；缺失/失效时探测默认端口 18790 或 SANSAN_OTHER_AI_PORT）。',
    status: '用法：sansan status [--json]\n  显示后台服务状态、PID、Hub/Gateway 地址、版本与数据目录。',
    start: '用法：sansan start [--ui]\n  启动后台服务（已在运行则复用）；--ui 同时打开总调度台。',
    stop: '用法：sansan stop\n  通过控制面优雅停止后台服务，超时才强制结束。',
    open: '用法：sansan open\n  打开总调度台窗口。',
    doctor: '用法：sansan doctor [--json]\n  检查程序目录、Node 版本、runtime.json、PID、Hub/Gateway、数据目录、PATH；--json 输出结构化结果。',
  };
  return map[cmd] || helpText();
}

function collabHelpText(sub) {
  const s = String(sub || '').trim();
  const head = [
    '用法：sansan collab <action> [选项] [--json]',
    '  action：context | status | occupy | write | write_patch | commit | seal | release | abandon | takeover | cleanup_pads | read_comments | drop_comments | edit',
    '  公共：--root <dir> --file <path> --name <显示名> --agent-key <稳定身份> --json',
    '  非 edit 可用 --body <json> | --body-file <file> | --request-file <file|-> 传 JSON 请求体；显式同名选项覆盖 body 字段。',
  ];
  const editLines = [
    '',
    'collab edit（一键 context→occupy→write/write_patch→commit/seal）：',
    '  --root <dir>                工程根（相对 file 按它解析；也可由 context 推断）',
    '  --file <path>               目标文件（相对 root 或绝对路径）',
    '  --start-anchor <text>       起始锚点（文件内唯一子串，保留原空白）',
    '  --start-anchor-file <file>  从文件读起始锚点（UTF-8；CRLF→LF；去掉末尾一个换行；- 读 stdin）',
    '  --end-anchor <text>         结束锚点（默认包含 end_anchor 所在整行到行尾）',
    '  --end-anchor-file <file>    从文件读结束锚点（同上；适合含空格/引号/换行的锚点）',
    '  --end-exclusive             不包含 end_anchor 所在行（范围为 end_anchor 行首之前）',
    '  --no-end-inclusive          等价于 --end-exclusive（--end-inclusive 显式包含，默认）',
    '  --no-end-exclusive          显式关闭 exclusive（等价于默认包含）',
    '  --content <text> | --content-file <file>   整段写单元内容（二选一；空/仅换行/纯空白会被拒绝）',
    '  --patch <diff> | --patch-file <file>       局部 hunk（与 content 二选一；hunk 行号是写单元内 1 基行号，不是文件全局行号）',
    '  --commit / --no-commit      默认提交落盘；--no-commit 仅留草稿（回执 status=draft）',
    '  --seal                      提交并封板（后续用 takeover 接手）',
    '  --overwrite                 commit/seal 时覆盖协议外磁盘改动（默认 unit.stale 409）',
    '  --partial                   write_patch 允许只应用有效 hunk（默认全有或全无）',
    '  --alt-start <text>          备选起始锚点（可重复；主锚点找不到时回退）',
    '  --briefing-rev <rev>        长期简报版本；过时 409 会自动刷新重试',
    '  --retry-ms <ms> --max-attempts <n> --lease-ms <ms>',
    '  --request-file <file|->     JSON 对象提供上述字段（file/root/start_anchor/end_anchor/content/patch/...），显式选项覆盖它',
    '',
    '  回执：成功含 unit_id、status(committed|sealed|draft)、global_start_line/global_end_line、end_inclusive/end_exclusive；',
    '  失败只输出一次结构化错误（含 code/message/retryable/candidates/candidate_lines/nextActions/rejected_hunks）。',
  ];
  const genericLines = [
    '',
    'collab occupy / write / write_patch / commit / seal / release / takeover 等：',
    '  --start-anchor-file <file> / --end-anchor-file <file> 同样适用；',
    '  --end-inclusive / --no-end-inclusive / --end-exclusive 控制是否包含 end_anchor 所在行；',
    '  write_patch 的 hunk 行号始终是写单元内 1 基行号（unit-local）；',
    '  write 的 content 为空字符串/仅换行/纯空白会被拒绝（400 invalid_param, reason=empty_content）。',
    '',
    '示例：',
    '  sansan collab edit --root G:\\proj --file src\\a.rs --start-anchor-file start.txt --end-anchor-file end.txt --end-exclusive --content-file unit.txt --json',
    '  sansan collab edit --file src\\a.txt --start-anchor "fn a() {" --patch-file fix.patch --json',
    '  sansan collab occupy --file src\\a.rs --start-anchor-file start.txt --end-anchor-file end.txt --end-exclusive --json',
    '  sansan collab context --root G:\\proj --json',
  ];
  if (s === 'edit') return head.concat(editLines).join('\n');
  if (s) return head.concat(genericLines).join('\n');
  return head.concat(editLines, genericLines).join('\n');
}

function msgHelpText() {
  return [
    '用法：sansan msg <peers|send|inbox|room|requests> [选项] [--json]',
    '',
    '  peers [--json]                         列出其它 AI 同伴（自动 join；默认名由 agentKey 派生，可用 --name 覆盖）',
    '  send --to <id|name> --text <text> [--text-file <file>] [--expects-reply] [--wait <ms>] [--timeout <ms>] [--no-fallback] [--reply-to <msg|req>]',
    '  send --room <id|name> --text <text>    群聊发言',
    '  inbox [--after <seq>] [--limit <n>] [--peek]  读取收件箱（默认推进游标）',
    '  requests --request-id <req>            查看提问请求状态/回复',
    '  room list | create --name <name> [--members a,b] [--purpose <text>] [--open|--no-open] | join --room <id|name> [--member <id|name>] | leave ...',
    '',
    '  公共选项：--agent-key <key>（稳定身份；默认 env SANSAN_AGENT_KEY 或 cli:<name>）、--name <显示名>、--kind <kind>、--json',
    '  --text-file <file|-> 读取 UTF-8 文件；- 表示 stdin。',
    '  非 JSON 回执会展示 delivery（在线已投递 / 对方离线已入队 queued）与 nextActions。',
    '  send 等写操作不做自动重试；join 与只读幂等步骤（peers/room list/requests/context）遇网络错误自动退避重试一次。',
    '',
    '示例：',
    '  sansan msg peers --json',
    '  sansan msg send --to Nova --text "你改哪一段？" --expects-reply --wait 15000 --json',
    '  sansan msg inbox --json',
    '  sansan msg room create --name "同文件并行" --members Nova --json',
  ].join('\n');
}

const KNOWN_COMMANDS = new Set(['endpoint', 'status', 'start', 'stop', 'open', 'doctor', 'collab', 'msg']);

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h') {
    out(helpText());
    return 0;
  }
  if (cmd === 'help') {
    const target = rest[0];
    if (target === 'collab') {
      out(collabHelpText(rest[1] || ''));
      return 0;
    }
    if (target === 'msg') {
      out(msgHelpText());
      return 0;
    }
    if (target && KNOWN_COMMANDS.has(target) && target !== 'collab' && target !== 'msg') {
      out(subHelpText(target));
      return 0;
    }
    out(helpText());
    return 0;
  }
  if (cmd === '--version' || cmd === '-v') {
    let version = '';
    try {
      version = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')).version || '';
    } catch (_) {
      version = '';
    }
    if (!version) {
      const rt = readRuntime();
      version = (rt.ok && rt.data && rt.data.version) || 'unknown';
    }
    out('sansan ' + version);
    return 0;
  }
  if (!KNOWN_COMMANDS.has(cmd)) {
    err(`未知子命令：${cmd}`);
    err(helpText());
    return 2;
  }
  if (rest.includes('--help') || rest.includes('-h') || rest[0] === 'help') {
    const first = rest[0] === 'help' ? rest[1] : rest[0];
    const sub = first && !String(first).startsWith('-') ? first : '';
    if (cmd === 'collab') out(collabHelpText(sub));
    else if (cmd === 'msg') out(msgHelpText());
    else out(subHelpText(cmd));
    return 0;
  }
  switch (cmd) {
    case 'endpoint':
      return cmdEndpoint(rest);
    case 'status':
      return cmdStatus(rest);
    case 'start':
      return cmdStart(rest);
    case 'stop':
      return cmdStop(rest);
    case 'open':
      return cmdOpen(rest);
    case 'doctor':
      return cmdDoctor(rest);
    case 'collab':
      return cmdCollab(rest);
    case 'msg':
      return cmdMsg(rest);
    default:
      err(`未知子命令：${cmd}`);
      err(helpText());
      return 2;
  }
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((e) => {
    if (e && e.usage) {
      err('[sansan] ' + e.message);
      err(helpText());
      process.exitCode = 2;
      return;
    }
    const wantJson = process.argv.slice(2).some((a) => a === '--json' || a.startsWith('--json='));
    const body = e && e.cliBody
      ? e.cliBody
      : {
          ok: false,
          code: 'cli.error',
          message: (e && e.message) || String(e),
          error: (e && e.message) || String(e),
          status: 0,
          retryable: false,
        };
    if (wantJson) emitJson(body);
    else err(formatErrorBody(body, null));
    process.exitCode = 1;
  });
