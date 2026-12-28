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

function out(text) {
  process.stdout.write(String(text == null ? '' : text) + '\n');
}

function err(text) {
  process.stderr.write(String(text == null ? '' : text) + '\n');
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
    out(JSON.stringify({ ok: rt.ok, file: rt.file, code: rt.code || null, reason: rt.reason || null, runtime: rt.data || null }, null, 2));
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
        out(JSON.stringify({ ok: true, file: rt.file, code: rt.code, registered: false, hubUrl: probe.url, note: 'Hub 在跑但未登记 runtime.json' }, null, 2));
      } else {
        out(probe.url);
        err('[sansan] 提示：Hub 在跑但未登记 runtime.json（可运行 sansan start 重新登记）。');
      }
      return 0;
    }
    if (json) out(JSON.stringify({ ok: false, file: rt.file, code: rt.code, reason: rt.reason }, null, 2));
    else printRuntime(rt, false);
    return 1;
  }
  if (json) {
    const d = rt.data || {};
    out(
      JSON.stringify(
        {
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
        },
        null,
        2,
      ),
    );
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
    out(
      JSON.stringify(
        {
          ok: running,
          file: rt.file,
          registered: rt.ok,
          hubUrl: running ? hubUrl : null,
          reason,
          runtime: rt.data || null,
          hub: probe ? { reachable: Boolean(probe.ok), status: probe.status || 0, url: hubUrl } : null,
        },
        null,
        2,
      ),
    );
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
    out(JSON.stringify({ ok: criticalOk, appRoot: APP_ROOT, userData: dir, checks }, null, 2));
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
    if (value.has(key)) {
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
  throw new Error(rt.reason || 'Hub 不可用');
}

function cliSessionKey(flags) {
  return String(flags.agentKey || process.env.SANSAN_AGENT_KEY || `cli:${flags.name || process.env.SANSAN_AGENT_NAME || 'sansan-cli'}`);
}

async function cliEnsureSession(base, flags, force) {
  const key = cliSessionKey(flags);
  const store = readCliSessions();
  const cur = store.sessions[key];
  if (!force && cur && cur.id && cur.token && cur.hubUrl === base && Number(cur.expiresAt || 0) > Date.now() + 2000) {
    return { key, ...cur };
  }
  const name = flags.name || process.env.SANSAN_AGENT_NAME || 'Sansan CLI';
  const kind = flags.kind || 'cli';
  const r = await httpJson(base + '/other-ai/join', { method: 'POST', body: { name, kind, group: 'CLI', agentKey: key }, timeoutMs: 5000 });
  if (!r.ok || !r.json || !r.json.token) {
    const msg = (r.json && (r.json.error || r.json.message)) || r.text || r.error || `HTTP ${r.status || 'error'}`;
    throw new Error('CLI 接入 Sansan Hub 失败：' + msg);
  }
  const entry = { id: r.json.id, token: r.json.token, name: r.json.name, expiresAt: r.json.expiresAt, hubUrl: base, updatedAt: Date.now() };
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
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const p = typeof pathFn === 'function' ? pathFn(session) : pathFn;
    const body = typeof bodyFn === 'function' ? bodyFn(session) : bodyFn;
    const r = await httpJson(base + p, { method, body, timeoutMs: (opts && opts.timeoutMs) || 15000 });
    if (attempt === 0 && isCliAuthError(r)) {
      session = await cliEnsureSession(base, flags, true);
      continue;
    }
    return { ...r, session };
  }
  return { ok: false, status: 0, error: 'reauth failed' };
}

function readTextOption(value, fileValue, label) {
  if (fileValue !== undefined) {
    if (fileValue === '-') return fs.readFileSync(0, 'utf8');
    return fs.readFileSync(path.resolve(fileValue), 'utf8');
  }
  return value;
}

function printCliResult(result, flags, human) {
  const json = result.json && typeof result.json === 'object' ? result.json : null;
  const ok = Boolean(result.ok && result.status < 400 && json && json.ok !== false);
  if (!flags.json) {
    if (json && typeof human === 'function') {
      const text = human(json, result);
      if (text) out(text);
    } else if (ok && json) {
      out(JSON.stringify(json, null, 2));
    }
  }
  if (flags.json) {
    if (json) out(JSON.stringify(json, null, 2));
    else out(JSON.stringify({ ok: false, status: result.status || 0, error: result.error || result.text || 'HTTP error' }, null, 2));
  } else if (!ok) {
    err((json && (json.message || json.error)) || result.error || result.text || `HTTP ${result.status || 'error'}`);
  }
  return ok ? 0 : 1;
}

const COLLAB_VALUE_FLAGS = ['name', 'kind', 'agent-key', 'root', 'body', 'body-file', 'file', 'start', 'start-anchor', 'end', 'end-anchor', 'content', 'content-file', 'patch', 'patch-file', 'briefing-rev', 'retry-ms', 'max-attempts', 'lease-ms', 'unit-id', 'handover-to', 'note'];
const COLLAB_BOOL_FLAGS = ['json', 'commit', 'seal', 'overwrite'];
const COLLAB_MULTI_FLAGS = ['alt-start'];

async function cmdCollab(args) {
  const sub = args[0] && !args[0].startsWith('--') ? args[0] : 'context';
  const rest = sub === args[0] ? args.slice(1) : args;
  const flags = parseFlags(rest, { value: COLLAB_VALUE_FLAGS, bool: COLLAB_BOOL_FLAGS, multi: COLLAB_MULTI_FLAGS });
  if (flags._.length) throw usageError('多余的位置参数：' + flags._.join(' '));
  const base = await cliHubBase();
  if (flags.root) flags.root = path.resolve(flags.root);
  if (sub === 'edit') {
    if (!flags.file) throw usageError('collab edit 需要 --file');
    if (!flags.startAnchor && !flags.start) throw usageError('collab edit 需要 --start-anchor');
    const content = readTextOption(flags.content, flags.contentFile);
    const patch = readTextOption(flags.patch, flags.patchFile);
    if ((content === undefined) === (patch === undefined)) throw usageError('collab edit 需要且只能传 --content/--content-file 或 --patch/--patch-file 之一');
    const input = {
      file: flags.file,
      root: flags.root,
      start_anchor: flags.startAnchor || flags.start,
      end_anchor: flags.endAnchor || flags.end,
      alt_start_anchors: flags.altStart || [],
      ...(content !== undefined ? { content } : { patch }),
      commit: flags.commit !== false,
      seal: Boolean(flags.seal),
      overwrite: Boolean(flags.overwrite),
    };
    if (flags.briefingRev) input.briefingRev = flags.briefingRev;
    if (flags.retryMs !== undefined) input.retry_ms = Number(flags.retryMs);
    if (flags.maxAttempts !== undefined) input.max_attempts = Number(flags.maxAttempts);
    if (flags.leaseMs !== undefined) input.lease_ms = Number(flags.leaseMs);
    const peer = await cliEnsureSession(base, flags, false);
    const adapter = {
      handle: async ({ action, body }) => {
        const r = await cliCallAuthed(base, flags, 'POST', `/other-ai/collab/${encodeURIComponent(action)}`, (s) => Object.assign({}, body || {}, { id: s.id, token: s.token }), { timeoutMs: 20000 });
        const rb = r.json && typeof r.json === 'object' ? r.json : { ok: false, code: 'collab.http', message: r.error || r.text || `HTTP ${r.status || 'error'}` };
        return { status: Number(r.status) || (rb.ok === false ? 400 : 200), body: rb };
      },
    };
    const er = await editUnit({ collab: adapter, agentId: peer.id, input });
    const rb = er.body || { ok: false, code: 'edit.failed', message: 'edit failed' };
    return printCliResult({ ok: er.status < 400 && rb.ok !== false, status: er.status, json: rb }, flags, (j) => (j.ok ? `${j.status}: ${j.file} (${j.unit_id})` : `${j.code}: ${j.message || j.error}`));
  }
  let body = {};
  const rawBody = readTextOption(flags.body, flags.bodyFile);
  if (rawBody !== undefined) {
    let parsed;
    try {
      parsed = JSON.parse(rawBody);
    } catch (_) {
      throw usageError('--body 必须是 JSON 对象');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw usageError('--body 必须是 JSON 对象');
    body = parsed;
  }
  const set = (k, v) => {
    if (v !== undefined) body[k] = v;
  };
  set('root', flags.root);
  set('file', flags.file);
  set('start_anchor', flags.startAnchor || flags.start);
  set('end_anchor', flags.endAnchor || flags.end);
  set('unit_id', flags.unitId);
  set('overwrite', flags.overwrite === true ? true : undefined);
  set('handover_to', flags.handoverTo);
  set('note', flags.note);
  set('briefingRev', flags.briefingRev);
  const content = readTextOption(flags.content, flags.contentFile);
  if (content !== undefined) set('content', content);
  const patch = readTextOption(flags.patch, flags.patchFile);
  if (patch !== undefined) set('patch', patch);
  const r = await cliCallAuthed(base, flags, 'POST', `/other-ai/collab/${encodeURIComponent(sub)}`, (s) => Object.assign({}, body, { id: s.id, token: s.token }), { timeoutMs: 30000 });
  return printCliResult(r, flags, (j) => (j.ok ? `${sub}: ok${j.unit_id ? ' unit=' + j.unit_id : ''}` : `${j.code || 'error'}: ${j.message || j.error || ''}`));
}

const MSG_VALUE_FLAGS = ['name', 'kind', 'agent-key', 'to', 'room', 'room-id', 'text', 'text-file', 'wait', 'wait-ms', 'timeout', 'timeout-ms', 'reply-to', 'after', 'limit', 'request-id', 'purpose', 'members', 'member'];
const MSG_BOOL_FLAGS = ['json', 'expects-reply', 'expect-reply', 'peek', 'fallback', 'open'];

function splitList(v) {
  return String(v || '').split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
}

function msgHuman(j) {
  if (!j || typeof j !== 'object') return '';
  if (Array.isArray(j.messages)) {
    if (!j.messages.length) return '（无新消息）';
    return j.messages.map((m) => `[${m.seq}] ${m.fromName || m.fromId}${m.roomId ? ' @' + (m.roomName || m.roomId) : ''}: ${m.text}`).join('\n');
  }
  if (j.reply) return `回复：${j.reply.text}\n(${j.reply.fromName || j.reply.fromId})`;
  if (j.request) return `request ${j.request.id}: ${j.request.status}${j.request.fallback ? ' · fallback=' + j.request.fallback.status : ''}`;
  if (Array.isArray(j.peers)) return j.peers.map((p) => `${p.online ? '*' : '-'} ${p.id} ${p.name} [${p.kind}]${p.coordinator ? ' (总调度)' : ''}`).join('\n');
  if (Array.isArray(j.rooms)) return j.rooms.map((r) => `${r.id} ${r.name} (${r.memberCount} 人, 未读 ${r.unread})`).join('\n') || '（无群聊）';
  if (j.room) return `群聊 ${j.room.id} ${j.room.name} (${j.room.memberCount} 人)`;
  return j.ok ? 'ok' : `${j.code || 'error'}: ${j.message || j.error || ''}`;
}

async function cmdMsg(args) {
  const sub = args[0] && !args[0].startsWith('--') ? args[0] : 'peers';
  let rest = sub === args[0] ? args.slice(1) : args;
  const flags = parseFlags(rest, { value: MSG_VALUE_FLAGS, bool: MSG_BOOL_FLAGS });
  const base = await cliHubBase();
  const authPath = (pathname, query) => (s) => {
    const q = new URLSearchParams(query || {});
    q.set('id', s.id);
    q.set('token', s.token);
    return pathname + '?' + q.toString();
  };
  if (sub === 'peers') {
    if (flags._.length) throw usageError('msg peers 不接受位置参数');
    const r = await cliCallAuthed(base, flags, 'GET', authPath('/other-ai/bus/peers', {}));
    return printCliResult(r, flags, msgHuman);
  }
  if (sub === 'inbox') {
    if (flags._.length) throw usageError('msg inbox 不接受位置参数');
    const q = {};
    if (flags.after !== undefined) q.after = flags.after;
    if (flags.peek) q.peek = '1';
    if (flags.limit !== undefined) q.limit = flags.limit;
    const r = await cliCallAuthed(base, flags, 'GET', authPath('/other-ai/bus/inbox', q));
    return printCliResult(r, flags, msgHuman);
  }
  if (sub === 'requests') {
    const reqId = flags.requestId || flags._[0];
    if (!reqId) throw usageError('msg requests 需要 --request-id');
    const r = await cliCallAuthed(base, flags, 'GET', authPath('/other-ai/bus/requests', { request_id: reqId }));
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
    const r = await cliCallAuthed(base, flags, 'POST', '/other-ai/bus/send', (s) => Object.assign({}, body, { id: s.id, token: s.token }), { timeoutMs });
    return printCliResult(r, flags, msgHuman);
  }
  if (sub === 'room') {
    const action = rest[0] && !rest[0].startsWith('--') ? rest[0] : 'list';
    rest = rest === args ? rest : rest.slice(1);
    const rf = parseFlags(rest, { value: MSG_VALUE_FLAGS, bool: MSG_BOOL_FLAGS });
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
    const r = await cliCallAuthed(base, rf, 'POST', '/other-ai/bus/rooms', (s) => Object.assign({}, body, { id: s.id, token: s.token }));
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
    '  collab context|edit|... [--json]  并行写单元；edit 自动 context→occupy→write/write_patch→commit/seal',
    '  msg peers|send|inbox|room|requests [--json]  AI 间单聊/群聊/兜底',
    '',
    '示例：',
    '  sansan collab edit --root G:\\proj --file src/a.ts --start-anchor "export function a() {" --patch-file fix.patch --json',
    '  sansan msg peers --json',
    '  sansan msg send --to Nova --text "你改哪一段？" --expects-reply --wait 15000 --json',
    '  sansan msg inbox --json',
    '',
    '退出码：0 正常 · 1 服务不可用或检查失败/请求失败 · 2 用法错误',
  ].join('\n');
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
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
    err('[sansan] 未处理的错误：' + ((e && e.message) || e));
    process.exitCode = 1;
  });
