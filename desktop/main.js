'use strict';

/*
 * Sansan 桌面外壳（总调度台 UI）。
 *
 * 分工：
 * - 界面：窗口加载 src/console/console.html（SANSAN_LEGACY_UI=1 时退回 src/index.html）。
 * - 后台：默认由独立守护进程 daemon/sansan-daemon.js 承载其它 AI Hub、协作占位引擎、
 *   OpenClaw Gateway 与埋点；本进程只做显示与人机操作，启动时读 runtime.json 连接，
 *   必要时拉起 daemon。关闭窗口不停止后台服务。
 * - 路径：全部来自 lib/paths.js（环境变量 → 打包资源 → 相对开发目录），不写死盘符。
 * - 兼容：SANSAN_EMBEDDED_DAEMON=1 时回到一体化行为（UI 自己启动 Hub 与 Gateway），
 *   仅供测试与回退。
 *
 * 开发运行：npm start        打包运行：release\Sansan-win32-x64\Sansan.exe
 */

const { app, BrowserWindow, Menu, ipcMain, shell, nativeTheme, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn, spawnSync, execFile } = require('child_process');
const fsp = fs.promises;
const tray = require('./tray');
const { createWorkbench } = require('./workbench/service');
const { createOtherAiHub } = require('./other-ai-hub');
const { createPeerBus } = require('./lib/peer-bus');
const { createMcpBridge } = require('./workbench/mcp-bridge');
const daemonClient = require('./daemon/client');
const { createDaemonEventPump } = require('./lib/daemon-events');
const { createDaemonGatewayWatcher, mapGatewayState, readStartupPhase } = require('./lib/daemon-gateway-state');
const { createWindowState } = require('./lib/window-state');
const { createAgentApps } = require('./lib/agent-apps');

const isDev = process.argv.includes('--dev');
const noGateway = process.argv.includes('--no-gateway');
const GATEWAY_HOST = '127.0.0.1';
const GATEWAY_PORT = 18789;
let GATEWAY_URL = `http://${GATEWAY_HOST}:${GATEWAY_PORT}`;
const MAIN_REVEAL_FALLBACK_MS = 2800;

let win = null;
let mainRevealed = false;
let revealTimer = null;
let revealFallbackTimer = null;
let forceClose = false;
let quitting = false;

let gatewayProc = null;
let gatewayPollTimer = null;
let gateway = {
  state: 'idle', // idle | starting | ready | external | exited | spawn-error | missing-agent | missing-node | disabled
  detail: '',
  pid: 0,
  agentHome: '',
  nodePath: '',
  stateDir: '',
  logPath: '',
  compileCache: '',
  since: 0,
  pollDeadline: 0,
};

app.setName('Sansan');
if (process.platform === 'win32') app.setAppUserModelId('sansan.code.agent');
// 测试或多配置隔离时可指定独立的用户数据目录（日志、Gateway 状态与缓存随之隔离）。
if (process.env.SANSAN_USER_DATA) {
  try {
    app.setPath('userData', path.resolve(process.env.SANSAN_USER_DATA));
  } catch (err) {
    console.error('[userData]', err && err.message);
  }
}

/* ------------------------------------------------------------------ */
/* 诊断日志（只记录事件与错误码，不记录用户内容）                         */
/* ------------------------------------------------------------------ */

function logStartup(event, detail = '') {
  try {
    const dir = app.getPath('userData');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'startup.log');
    try {
      if (fs.statSync(file).size > 256 * 1024) fs.writeFileSync(file, '');
    } catch (_) {
      /* 尚无日志文件 */
    }
    const suffix = detail ? ` ${String(detail).replace(/[\r\n]+/g, ' ').slice(0, 300)}` : '';
    fs.appendFileSync(file, `[${new Date().toISOString()}] ${event}${suffix}\n`);
  } catch (_) {
    /* 日志失败不影响启动 */
  }
}

/* ------------------------------------------------------------------ */
/* 启动画面与主窗口                                                     */
/* ------------------------------------------------------------------ */

function focusMainWindow(source = 'manual') {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
  logStartup('window-focus', source);
}

function revealMainWindow(source = 'manual') {
  if (mainRevealed) {
    focusMainWindow(source);
    return;
  }
  if (!win || win.isDestroyed()) return;
  mainRevealed = true;
  if (revealTimer) {
    clearTimeout(revealTimer);
    revealTimer = null;
  }
  if (revealFallbackTimer) {
    clearTimeout(revealFallbackTimer);
    revealFallbackTimer = null;
  }
  win.show();
  win.focus();
  logStartup('window-shown', source);
}

function scheduleReveal(source) {
  if (quitting || mainRevealed || tray.startHidden()) return;
  if (!win || win.isDestroyed()) return;
  revealMainWindow(source);
}

/* ------------------------------------------------------------------ */
/* 窗口几何：记住上次尺寸与位置（正常桌面工具的常规行为）              */
/* 读写与校验在 lib/window-state.js，这里只负责接到窗口事件上。        */
/* ------------------------------------------------------------------ */
const windowState = createWindowState({
  file: path.join(app.getPath('userData'), 'window-state.json'),
  minWidth: 1080,
  minHeight: 640,
});

function saveWindowState() {
  if (!win || win.isDestroyed()) return;
  try {
    windowState.save(win.getNormalBounds(), win.isMaximized());
  } catch (_) {
    /* 写不进去不影响主流程 */
  }
}

function createWindow() {
  mainRevealed = false;
  const legacyUi = process.env.SANSAN_LEGACY_UI === '1';
  const { geom, saved } = legacyUi ? { geom: { width: 1440, height: 920 }, saved: null } : windowState.pick();
  win = new BrowserWindow({
    ...geom,
    minWidth: 1080,
    minHeight: 640,
    show: false,
    frame: legacyUi,
    title: 'Sansan',
    backgroundColor: legacyUi ? '#efece6' : '#ece8e1',
    icon: path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      spellcheck: false,
      devTools: isDev || !app.isPackaged,
      allowRunningInsecureContent: false,
      webSecurity: true,
      navigateOnDragDrop: false,
      safeDialogs: true,
    },
  });
  logStartup('window-created', `version=${app.getVersion()}`);
  win.once('ready-to-show', () => {
    if (!win || win.isDestroyed()) return;
    logStartup('ready-to-show');
    if (saved && saved.maximized) {
      try { win.maximize(); } catch (_) { /* ignore */ }
    }
    scheduleReveal('ready-to-show');
  });
  win.webContents.once('dom-ready', () => logStartup('dom-ready'));
  win.webContents.once('did-finish-load', () => {
    logStartup('did-finish-load');
    // 权威状态推送给窗口：否则界面要等到下一次状态变化才第一次知道网关到底连没连上。
    broadcastGateway();
    setTimeout(() => broadcastGateway(), 600);
    if (win && !win.isDestroyed()) scheduleReveal('did-finish-load');
  });
  win.webContents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
    if (isMainFrame) {
      logStartup('did-fail-load', `code=${code} desc=${description}`);
      revealMainWindow('did-fail-load');
    }
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    logStartup('render-process-gone', `reason=${details && details.reason ? details.reason : 'unknown'}`);
    revealMainWindow('render-process-gone');
  });
  win.webContents.on('unresponsive', () => logStartup('renderer-unresponsive'));
  win.on('closed', () => {
    logStartup('window-closed');
    mainRevealed = false;
    win = null;
  });
  revealFallbackTimer = setTimeout(() => {
    logStartup('reveal-timeout-fallback');
    if (!tray.startHidden()) revealMainWindow('startup-timeout-fallback');
  }, MAIN_REVEAL_FALLBACK_MS);
  win.setMenuBarVisibility(false);
  // 最大化 / 还原状态推给渲染层，标题栏按钮图标随之切换。
  const pushWinState = () => {
    try {
      if (win && !win.isDestroyed()) win.webContents.send('sansan:win-state', { maximized: win.isMaximized() });
    } catch (_) {
      /* 窗口销毁瞬间忽略 */
    }
  };
  win.on('maximize', pushWinState);
  win.on('unmaximize', pushWinState);
  const uiFile = legacyUi ? path.join(__dirname, 'src', 'index.html') : path.join(__dirname, 'src', 'console', 'console.html');
  // 界面语言：默认跟用户设置（localStorage，英文）；测试/隔离运行可用 SANSAN_UI_LANG 显式指定
  const uiLang = ['en', 'zh'].includes(String(process.env.SANSAN_UI_LANG || '')) ? String(process.env.SANSAN_UI_LANG) : '';
  win.loadFile(uiFile, uiLang ? { query: { lang: uiLang } } : {}).catch((err) => {
    logStartup('load-file-error', err && err.message);
  });
  // 渲染层边界：禁止新窗口/外部导航/webview；生产包拦截常用 DevTools 快捷键。
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    try {
      if (url !== win.webContents.getURL()) event.preventDefault();
    } catch (_) {
      event.preventDefault();
    }
  });
  win.webContents.on('will-redirect', (event) => event.preventDefault());
  win.webContents.on('will-attach-webview', (event) => event.preventDefault());
  if (app.isPackaged) {
    win.webContents.on('before-input-event', (event, input) => {
      const key = String(input.key || '').toLowerCase();
      if (
        key === 'f12' ||
        (input.control && input.shift && ['i', 'j', 'c'].includes(key)) ||
        (input.meta && input.alt && ['i', 'j', 'c'].includes(key))
      ) {
        event.preventDefault();
      }
    });
  }
  win.on('close', (event) => {
    if (!forceClose && tray.hideOnClose()) { event.preventDefault(); win.hide(); return; }
    // 托盘常驻：关闭默认只隐藏；真正退出走托盘菜单。
    forceClose = true;
  });
  // 尺寸 / 位置改动落盘（防抖），下次启动按上次的几何开窗
  let winStateT = 0;
  const scheduleWinState = () => {
    clearTimeout(winStateT);
    winStateT = setTimeout(saveWindowState, 500);
  };
  win.on('resize', scheduleWinState);
  win.on('move', scheduleWinState);
  win.on('maximize', scheduleWinState);
  win.on('unmaximize', scheduleWinState);
  win.on('close', saveWindowState);
}

/* ------------------------------------------------------------------ */
/* 内嵌 SansanAgent：OpenClaw Gateway 运行时 + 九月项目团插件            */
/* ------------------------------------------------------------------ */

function isAgentHome(dir) {
  if (!dir) return false;
  return (
    fs.existsSync(path.join(dir, 'runtime', 'openclaw.mjs')) &&
    fs.existsSync(path.join(dir, 'scripts', 'start.mjs')) &&
    fs.existsSync(path.join(dir, 'product', 'roles', 'index.js'))
  );
}

function resolveAgentHome() {
  const paths = require('./lib/paths');
  const candidates = paths.agentHomeCandidates();
  for (const dir of candidates) {
    if (isAgentHome(dir)) return dir;
  }
  // 顺序：环境变量 → 打包资源 → 相对开发目录（不写盘符）。
  // 开发机的同级 SansanAgent 目录只按 __dirname 相对探测；
  // 安装到其他机器时由 resources/agent 或 SANSAN_AGENT_HOME 生效。
  if (process.env.SANSAN_DEBUG_PATHS === '1') {
    console.log('[agent-home] 未找到，候选：', candidates.join(' | '));
  }
  return '';
}

function nodeVersionOk(versionText) {
  const m = /^v?(\d+)\.(\d+)\./.exec(String(versionText || '').trim());
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (major === 24 && minor >= 16) return true;
  if (major === 26 && minor >= 1) return true;
  return major > 26;
}

function probeNodeAsync(exe) {
  // 异步探测版本，不阻塞主进程加载界面（同步 spawnSync 会卡住窗口首帧约 0.5–1 秒）。
  return new Promise((resolve) => {
    try {
      execFile(exe, ['-v'], { encoding: 'utf8', timeout: 5000, windowsHide: true }, (err, stdout) => {
        if (err) resolve('');
        else resolve(String(stdout || '').trim());
      });
    } catch (_) {
      resolve('');
    }
  });
}

async function resolveNode() {
  const exeName = process.platform === 'win32' ? 'node.exe' : 'node';
  const candidates = [];
  if (process.env.SANSAN_NODE) candidates.push(path.resolve(process.env.SANSAN_NODE));
  if (app.isPackaged) {
    candidates.push(path.join(process.resourcesPath, 'node', exeName));
  } else {
    candidates.push(path.join(__dirname, 'resources', 'node', exeName));
  }
  // 当前进程与 PATH 中的 node 由路径模块统一探测，不再写死安装盘符。
  for (const extra of require('./lib/paths').nodeRuntimeCandidates()) if (!candidates.includes(extra)) candidates.push(extra);
  // 版本校验仍由下方循环完成（24.16+ / 26.1+）。
  candidates.push(exeName);
  let fallback = null;
  for (const exe of candidates) {
    if (!exe) continue;
    if (path.isAbsolute(exe) && !fs.existsSync(exe)) continue;
    const version = await probeNodeAsync(exe);
    if (!version) continue;
    if (nodeVersionOk(version)) return { exe, version };
    if (!fallback) fallback = { exe, version };
  }
  return fallback;
}

/*
 * Gateway 的 Node 编译缓存（NODE_COMPILE_CACHE）。
 * 不设它时 OpenClaw 前台 Gateway 主线程不启用编译缓存，每次启动都要现场解析/编译几万个模块，
 * 在这台机器上要 100–240 秒。设成固定目录后：
 * - 首次运行把打包时预热的缓存（resources/agent-cache）复制到用户目录；
 * - 之后每次启动直接复用并自动续写，启动时间减半以上。
 * 缓存按源文件路径命中：挪动 release 目录后第一次会重新编译并自动回填，不影响功能。
 */
function compileCacheBase() {
  if (process.env.SANSAN_COMPILE_CACHE) return path.resolve(process.env.SANSAN_COMPILE_CACHE);
  return path.join(app.getPath('userData'), 'cache', 'node-compile');
}

async function ensureCompileCache() {
  // 发布目录可写时直接用随包分发的缓存（已经针对这条路径预热，省掉首次启动再复制 4,000+ 个文件）。
  if (app.isPackaged) {
    const bundled = path.join(process.resourcesPath, 'agent-cache');
    try {
      if (fs.existsSync(path.join(bundled, 'openclaw'))) {
        fs.accessSync(bundled, fs.constants.W_OK);
        return bundled;
      }
    } catch (_) {
      /* 只读安装时退回用户目录 */
    }
  }
  const base = compileCacheBase();
  try {
    if (fs.existsSync(path.join(base, 'openclaw'))) return base;
    if (app.isPackaged) {
      const bundled = path.join(process.resourcesPath, 'agent-cache');
      if (fs.existsSync(bundled)) {
        const t0 = Date.now();
        const staging = path.join(app.getPath('userData'), 'cache', 'node-compile.seeding');
        await fsp.rm(staging, { recursive: true, force: true });
        await fsp.mkdir(path.dirname(staging), { recursive: true });
        await fsp.cp(bundled, staging, { recursive: true });
        await fsp.rm(base, { recursive: true, force: true });
        await fsp.rename(staging, base);
        logStartup('compile-cache-seeded', `ms=${Date.now() - t0}`);
        return base;
      }
    }
    fs.mkdirSync(base, { recursive: true });
  } catch (err) {
    logStartup('compile-cache-error', err && err.message ? err.message : String(err));
    try {
      fs.mkdirSync(base, { recursive: true });
    } catch (_) {
      /* ignore */
    }
  }
  return base;
}

function gatewaySnapshot() {
  return {
    state: gateway.state,
    detail: gateway.detail,
    pid: gateway.pid,
    agentHome: gateway.agentHome,
    nodePath: gateway.nodePath,
    stateDir: gateway.stateDir,
    logPath: gateway.logPath,
    compileCache: gateway.compileCache,
    url: GATEWAY_URL,
    since: gateway.since,
    rpcReady: gatewayRpc.ready,
    userData: app.getPath('userData'),
  };
}

function broadcastGateway() {
  const snap = gatewaySnapshot();
  try {
    if (win && !win.isDestroyed()) win.webContents.send('sansan:gateway-state', snap);
  } catch (_) {
    /* ignore */
  }
}

function setGateway(state, detail = '') {
  // since 表示「进入当前状态多久了」：只有状态真的变化才重置，
  // 启动阶段细节刷新不应把已等待时间清零。
  const changed = gateway.state !== state || gateway.detail !== detail;
  const stateChanged = gateway.state !== state;
  gateway.state = state;
  gateway.detail = detail;
  if (stateChanged || !gateway.since) gateway.since = Date.now();
  if (changed) logStartup('gateway-state', `${state}${detail ? ' ' + detail : ''}`);
  broadcastGateway();
  if ((state === 'ready' || state === 'external') && !noGateway) {
    connectGatewayRpcWithRetry(0);
  }
}

function connectGatewayRpcWithRetry(attempt) {
  gatewayRpc.ensure().catch((err) => {
    logStartup('gateway-rpc-connect-error', `attempt=${attempt} ${err && err.message ? err.message : String(err)}`);
    // 刚就绪的 Gateway 偶尔还没开始接受 WebSocket；稍后重试几次，直到连接成功。
    if (!quitting && gatewayRpc.gatewayReady() && attempt < 20) {
      const timer = setTimeout(() => connectGatewayRpcWithRetry(attempt + 1), 2000);
      if (timer.unref) timer.unref();
    }
  });
}

function probeGateway(timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      const req = http.get(
        { host: GATEWAY_HOST, port: GATEWAY_PORT, path: '/sansan/roster', timeout: timeoutMs },
        (res) => {
          res.resume();
          done({ ok: true, status: res.statusCode });
        },
      );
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

// 启动就绪的等待上限：实测冷启动 2~7 分钟（模块图 + 插件装载），按次数限会误判超时。
// 到点先如实上报 timeout（界面给出可操作提示），但继续慢轮询，真正就绪时仍翻转为 ready。
const GATEWAY_POLL_TIMEOUT_MS = 15 * 60 * 1000;
const GATEWAY_POLL_SLOW_MS = 10000;

function scheduleGatewayPoll(attempt, intervalMs) {
  if (gatewayPollTimer) clearTimeout(gatewayPollTimer);
  gatewayPollTimer = setTimeout(async () => {
    gatewayPollTimer = null;
    if (quitting) return;
    // timeout 之后仍继续慢轮询：晚到的就绪同样要让界面翻绿。
    if (gateway.state !== 'starting' && gateway.state !== 'timeout') return;
    if (attempt === 0) gateway.pollDeadline = Date.now() + GATEWAY_POLL_TIMEOUT_MS;
    const res = await probeGateway(1500);
    if (gateway.state !== 'starting' && gateway.state !== 'timeout') return;
    // Gateway 启动过程中会先对任意路由回 503；/sansan/roster 回 200 才说明角色插件路由已挂上。
    if (res.ok && res.status === 200) {
      setGateway('ready', 'sansan/roster HTTP 200');
      return;
    }
    if (gateway.state === 'starting' && gateway.pollDeadline && Date.now() >= gateway.pollDeadline) {
      logStartup('gateway-poll-giveup', `attempt=${attempt} last=${res.ok ? res.status : 'no-response'}`);
      setGateway('timeout', '等待 Gateway 就绪超过 15 分钟，可查看 logs/gateway.log；已转为后台继续等待');
    }
    scheduleGatewayPoll(attempt + 1, gateway.state === 'timeout' ? GATEWAY_POLL_SLOW_MS : intervalMs);
  }, attempt === 0 ? 2500 : intervalMs || 2000);
}

async function startGateway() {
  if (noGateway || process.env.SANSAN_NO_GATEWAY === '1') {
    setGateway('disabled', '--no-gateway');
    return;
  }
  const agentHome = resolveAgentHome();
  gateway.agentHome = agentHome;
  if (!agentHome) {
    setGateway('missing-agent', '未找到 SansanAgent 目录（runtime/openclaw.mjs、scripts/start.mjs）');
    return;
  }
  const stateDir = process.env.OPENCLAW_STATE_DIR
    ? path.resolve(process.env.OPENCLAW_STATE_DIR)
    : path.join(app.getPath('userData'), 'state');
  gateway.stateDir = stateDir;
  const existing = await probeGateway(1200);
  if (existing.ok && existing.status === 200) {
    setGateway('external', '端口 18789 上已有 Gateway 在运行，直接沿用');
    return;
  }
  if (existing.ok) {
    // 端口上已有别人拉起的 Gateway，还在启动：不重复起第二份，只等它就绪。
    setGateway('starting', `端口 18789 上已有 Gateway（HTTP ${existing.status}），等它就绪`);
    scheduleGatewayPoll(0);
    return;
  }
  const node = await resolveNode();
  if (!node) {
    setGateway('missing-node', '未找到 Node.js 24.16+ / 26.1+（内嵌 Gateway 运行时要求）');
    return;
  }
  gateway.nodePath = node.exe;
  const compileCache = await ensureCompileCache();
  gateway.compileCache = compileCache;
  fs.mkdirSync(stateDir, { recursive: true });

  let logFd = null;
  try {
    const logDir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    gateway.logPath = path.join(logDir, 'gateway.log');
    try {
      if (fs.statSync(gateway.logPath).size > 2 * 1024 * 1024) fs.writeFileSync(gateway.logPath, '');
    } catch (_) {
      /* 尚无日志 */
    }
    logFd = fs.openSync(gateway.logPath, 'a');
  } catch (_) {
    gateway.logPath = '';
  }

  const env = Object.assign({}, process.env, {
    SANSAN_HOME: agentHome,
    OPENCLAW_STATE_DIR: stateDir,
    NODE_COMPILE_CACHE: compileCache,
  });
  delete env.NODE_DISABLE_COMPILE_CACHE;
  delete env.OPENCLAW_PACKAGED_COMPILE_CACHE_RESPAWNED;
  // OpenClaw 需要工作区模板（AGENTS.md 等，位于 docs/reference/templates）来初始化并运行 Agent。
  // 发布副本自带该目录；开发运行时若 Agent 目录缺模板，则把工作目录指向应用自带的模板根。
  let spawnCwd = agentHome;
  const agentTemplates = path.join(agentHome, 'docs', 'reference', 'templates', 'AGENTS.md');
  if (!fs.existsSync(agentTemplates)) {
    const bundledTemplates = app.isPackaged
      ? path.join(process.resourcesPath, 'workspace-templates')
      : path.join(__dirname, 'assets', 'workspace-templates');
    if (fs.existsSync(path.join(bundledTemplates, 'docs', 'reference', 'templates', 'AGENTS.md'))) {
      spawnCwd = bundledTemplates;
    }
  }
  let child = null;
  try {
    child = spawn(node.exe, [path.join(agentHome, 'scripts', 'start.mjs')], {
      cwd: spawnCwd,
      env,
      stdio: ['ignore', logFd == null ? 'ignore' : logFd, logFd == null ? 'ignore' : logFd],
      windowsHide: true,
    });
  } catch (err) {
    if (logFd != null) {
      try {
        fs.closeSync(logFd);
      } catch (_) {
        /* ignore */
      }
    }
    setGateway('spawn-error', err && err.message ? err.message : String(err));
    return;
  }
  if (logFd != null) {
    try {
      fs.closeSync(logFd);
    } catch (_) {
      /* ignore */
    }
  }
  gatewayProc = child;
  gateway.pid = child.pid || 0;
  setGateway('starting', `node ${node.version} · ${node.exe}`);
  child.on('error', (err) => {
    if (gatewayProc === child) gatewayProc = null;
    setGateway('spawn-error', err && err.message ? err.message : String(err));
  });
  child.on('exit', (code, signal) => {
    if (gatewayProc === child) gatewayProc = null;
    if (quitting) return;
    // timeout 状态下进程也退出时，必须翻成 exited（否则界面会永远停在「已超时」）。
    if (gateway.state === 'starting' || gateway.state === 'timeout') {
      setGateway('exited', `exit=${code == null ? signal || '?' : code}`);
    } else {
      logStartup('gateway-exit', `code=${code == null ? signal || '?' : code}`);
    }
  });
  scheduleGatewayPoll(0);
}

function killTree(pid) {
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 8000 });
    } else {
      process.kill(Number(pid), 'SIGTERM');
    }
  } catch (_) {
    /* ignore */
  }
}

// OpenClaw 的 CLI 启动器会用 respawn 方式再拉起 Gateway 子进程；只杀 start.mjs 的进程树时，
// 刚 respawn 出来的子进程可能已经脱离进程树。这里补一步：结束仍监听 18789 的进程（只在本应用
// 自己启动过 Gateway 时调用）。
function killGatewayListener() {
  if (process.platform !== 'win32') return;
  for (let pass = 0; pass < 2; pass += 1) {
    let out = '';
    try {
      out = spawnSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8', windowsHide: true, timeout: 3000 }).stdout || '';
    } catch (_) {
      return;
    }
    let killed = false;
    for (const line of out.split(/\r?\n/)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length >= 5 && /:18789$/.test(cols[1]) && /LISTENING/i.test(cols[3])) {
        logStartup('gateway-stop-listener', `pid=${cols[4]}`);
        killTree(cols[4]);
        killed = true;
      }
    }
    if (!killed) return;
  }
}

function stopGateway() {
  if (gatewayPollTimer) {
    clearTimeout(gatewayPollTimer);
    gatewayPollTimer = null;
  }
  gatewayRpc.disconnect();
  const child = gatewayProc;
  gatewayProc = null;
  if (!child || !child.pid) return;
  logStartup('gateway-stop', `pid=${child.pid}`);
  try {
    if (process.platform === 'win32') {
      // 连同 start.mjs 拉起的 runtime/openclaw.mjs 子进程一起结束。
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 8000 });
      killGatewayListener();
    } else {
      child.kill('SIGTERM');
    }
  } catch (_) {
    try {
      child.kill();
    } catch (__) {
      /* ignore */
    }
  }
}

/* ------------------------------------------------------------------ */
/* Gateway WebSocket RPC 客户端（桌面外壳与内嵌运行时之间的桥）            */
/* ------------------------------------------------------------------ */

class GatewayRpc {
  constructor() {
    this.ws = null;
    this.ready = false;
    this.connecting = null;
    this.seq = 0;
    this.pending = new Map();
    this.closedByUs = false;
    this.retryTimer = null;
    this.token = '';
  }

  gatewayReady() {
    return gateway.state === 'ready' || gateway.state === 'external';
  }

  tokenCandidates() {
    const out = [];
    if (process.env.OPENCLAW_GATEWAY_TOKEN) out.push(process.env.OPENCLAW_GATEWAY_TOKEN);
    const dirs = [];
    // 沿用的外部 Gateway 通常由仓库里的 sansan.cmd 启动，令牌在 Agent 目录的 state 下。
    if (gateway.state === 'external' && gateway.agentHome) dirs.push(path.join(gateway.agentHome, 'state'));
    if (gateway.stateDir) dirs.push(gateway.stateDir);
    if (gateway.agentHome) dirs.push(path.join(gateway.agentHome, 'state'));
    if (process.env.OPENCLAW_STATE_DIR) dirs.push(path.resolve(process.env.OPENCLAW_STATE_DIR));
    for (const dir of dirs) {
      try {
        const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'openclaw.json'), 'utf8'));
        const token = cfg && cfg.gateway && cfg.gateway.auth && cfg.gateway.auth.token;
        if (typeof token === 'string' && token && !out.includes(token)) out.push(token);
      } catch (_) {
        /* 某个候选目录没有配置 */
      }
    }
    return out;
  }

  connectOnce(token) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let ws = null;
      let connectId = '';
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(handshakeTimer);
        if (err) {
          try {
            if (ws) ws.close();
          } catch (_) {
            /* ignore */
          }
          reject(err);
        } else {
          resolve(value);
        }
      };
      const handshakeTimer = setTimeout(() => finish(new Error('连接 Gateway 超时')), 8000);
      try {
        ws = new WebSocket(GATEWAY_URL.replace(/^http/, 'ws'));
      } catch (err) {
        finish(err);
        return;
      }
      this.ws = ws;
      this.token = token;
      ws.addEventListener('message', (ev) => {
        let m;
        try {
          m = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
        } catch (_) {
          return;
        }
        if (m.type === 'event' && m.event === 'connect.challenge') {
          connectId = 'connect-' + (++this.seq);
          try {
            ws.send(
              JSON.stringify({
                type: 'req',
                id: connectId,
                method: 'connect',
                params: {
                  minProtocol: 4,
                  maxProtocol: 4,
                  client: {
                    id: 'gateway-client',
                    displayName: 'Sansan Desktop',
                    version: app.getVersion(),
                    platform: process.platform,
                    mode: 'backend',
                  },
                  auth: { token },
                  role: 'operator',
                  scopes: ['operator.admin'],
                },
              }),
            );
          } catch (err) {
            finish(err);
          }
          return;
        }
        if (m.type === 'res' && m.id === connectId) {
          if (m.ok) {
            if (!settled) {
              settled = true;
              clearTimeout(handshakeTimer);
              this.ready = true;
              resolve(m.payload);
            }
          } else {
            const err = new Error((m.error && m.error.message) || 'Gateway 拒绝连接');
            err.gatewayCode = m.error && m.error.code;
            finish(err);
          }
          return;
        }
        if (m.type === 'res' && this.pending.has(m.id)) {
          const p = this.pending.get(m.id);
          this.pending.delete(m.id);
          clearTimeout(p.timer);
          if (m.ok) p.resolve(m.payload);
          else {
            const err = new Error((m.error && m.error.message) || 'Gateway RPC 失败');
            err.gatewayCode = m.error && m.error.code;
            err.details = m.error && m.error.details;
            p.reject(err);
          }
          return;
        }
        if (m.type === 'event') {
          try {
            if (win && !win.isDestroyed()) {
              win.webContents.send('sansan:gateway-event', { event: m.event, payload: m.payload });
            }
          } catch (_) {
            /* 窗口还没准备好 */
          }
        }
      });
      ws.addEventListener('error', () => finish(new Error('无法连接 Gateway（127.0.0.1:18789）')));
      ws.addEventListener('close', (ev) => {
        if (this.ws === ws) {
          this.ws = null;
          this.ready = false;
        }
        finish(new Error('Gateway 连接已断开' + (ev && ev.reason ? '：' + ev.reason : '')));
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error('Gateway 连接已断开'));
        }
        this.pending.clear();
        if (!this.closedByUs && !quitting && !this.connecting && this.gatewayReady() && !this.retryTimer) {
          this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            this.ensure().catch(() => {});
          }, 2000);
          if (this.retryTimer.unref) this.retryTimer.unref();
        }
      });
    });
  }

  async ensure() {
    if (this.ready && this.ws) return;
    if (!this.gatewayReady()) {
      const waitedSec = gateway.since ? Math.max(0, Math.round((Date.now() - gateway.since) / 1000)) : 0;
      const startingText =
        waitedSec >= 10
          ? `Gateway 正在启动（已等待 ${waitedSec} 秒），请稍候再试`
          : 'Gateway 正在启动，请稍候再试';
      const stateText =
        {
          starting: startingText,
          disabled: 'Gateway 已被 --no-gateway 禁用',
          'missing-node': '缺少 Node.js 24.16+ / 26.1+，无法启动内嵌 Gateway',
          'missing-agent': '未找到 Agent 目录，无法启动内嵌 Gateway',
          idle: 'Gateway 尚未启动',
          exited: 'Gateway 已退出，可在 设置 → 网关 中重启',
          timeout: 'Gateway 启动超过 15 分钟，已转为后台继续等待；可在 设置 → 网关 查看日志',
        }[gateway.state] || `Gateway 未就绪（${gateway.state}）`;
      const err = new Error(stateText);
      err.notReady = true;
      throw err;
    }
    if (this.connecting) return this.connecting;
    this.closedByUs = false;
    const tokens = this.tokenCandidates();
    if (!tokens.length) throw new Error('未找到 Gateway 访问令牌（openclaw.json），可在 设置 → 网关 中重启');
    this.connecting = (async () => {
      let lastErr = null;
      for (const token of tokens) {
        try {
          return await this.connectOnce(token);
        } catch (err) {
          lastErr = err;
          this.ready = false;
          this.ws = null;
        }
      }
      throw lastErr || new Error('Gateway 连接失败');
    })().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  async rpc(method, params, timeoutMs) {
    if (!method || typeof method !== 'string') throw new Error('缺少 RPC 方法名');
    await this.ensure();
    const id = 'r' + (++this.seq);
    const wait = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30000;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`Gateway RPC 响应超时：${method}`));
        }
      }, wait);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ type: 'req', id, method, params: params && typeof params === 'object' ? params : {} }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  disconnect() {
    this.closedByUs = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const ws = this.ws;
    this.ws = null;
    this.ready = false;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('Gateway 连接已关闭'));
    }
    this.pending.clear();
    try {
      if (ws) ws.close();
    } catch (_) {
      /* ignore */
    }
  }
}

const gatewayRpc = new GatewayRpc();

/* ------------------------------------------------------------------ */
/* 本地其它 AI 消息中心（Other-AI Hub）                                  */
/* ------------------------------------------------------------------ */

let otherAiHub = null;
let otherAiBus = null;
let otherAiInternalToken = '';
let workbench = null;

function getWorkbench() {
  if (workbench) return workbench;
  workbench = createWorkbench({
    userDataDir: app.getPath('userData'),
    stateDir: () => gateway.stateDir || process.env.OPENCLAW_STATE_DIR || path.join(app.getPath('userData'), 'state'),
    agentHome: () => gateway.agentHome || resolveAgentHome() || '',
    softwareRoots: () => [__dirname, gateway.agentHome || resolveAgentHome() || ''],
    emit: (event) => {
      try {
        for (const w of BrowserWindow.getAllWindows()) {
          if (w && !w.isDestroyed()) w.webContents.send('sansan:wb-event', event);
        }
      } catch (_) {}
    },
  });
  return workbench;
}

function publishMcpEndpoint(port) {
  if (port) {
    getWorkbench().setEndpoint('http://127.0.0.1:' + port + '/mcp');
    process.env.SANSAN_BUS_URL = 'http://127.0.0.1:' + port;
  }
  return port;
}

/**
 * 界面工作台调用的唯一入口：默认分离模式全部转发给 daemon 的 Workbench 实例。
 * 否则主进程本地实例与 daemon（MCP/协作真正运行处）各有一份 settings/perms 缓存，会出现
 * “界面点了权限 MCP 不生效 / 界面加的工程 MCP 看不到 / MCP 面板显示未连接”。
 */
async function workbenchCall(op, args) {
  if (daemonMode) {
    const info = await daemonClient.ensureDaemon({ timeoutMs: 30000 });
    return await daemonClient.call(info, 'wb', { op, args: args && typeof args === 'object' ? args : {} });
  }
  return getWorkbench().call(op, args);
}

/**
 * 外部 AI 协作内核（task-warden/kernel/collab.js + occupancy）：懒加载。
 * 状态目录必须与网关里的 task-warden 插件同一份（OPENCLAW_STATE_DIR/task-warden），
 * 这样外部 AI 与内部窗口看到的是同一本账、同一份写单元占位图、同一份长期简报。
 */
async function loadSansanCollab() {
  const home = gateway.agentHome || resolveAgentHome();
  const stateRoot = gateway.stateDir || process.env.OPENCLAW_STATE_DIR;
  if (!home || !stateRoot) return null;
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

function initOtherAiHub() {
  if (otherAiHub) return otherAiHub;
  otherAiHub = createOtherAiHub({
    userDataDir: app.getPath('userData'),
    collab: () => loadSansanCollab(),
    preferredPort: Number(process.env.SANSAN_OTHER_AI_PORT || 18790),
    // 全新状态自带第一个窗口「Sansan雇员1」
    seedDefaultWindow: true,
    emit: (event) => {
      try {
        for (const w of BrowserWindow.getAllWindows()) {
          if (w && !w.isDestroyed()) w.webContents.send('sansan:other-ai-event', event);
        }
      } catch (_) {
        /* ignore */
      }
    },
  });
  otherAiInternalToken = process.env.SANSAN_INTERNAL_TOKEN || require('crypto').randomBytes(18).toString('hex');
  process.env.SANSAN_INTERNAL_TOKEN = otherAiInternalToken;
  otherAiBus = createPeerBus({ userDataDir: app.getPath('userData'), hub: otherAiHub, internalToken: otherAiInternalToken, coordinatorKey: 'openclaw:coordinator', log: (event, detail) => logStartup(event, detail) });
  otherAiBus.attach();
  const bridge = createMcpBridge({ hub: otherAiHub, workbench: getWorkbench(), bus: otherAiBus, log: logStartup });
  otherAiHub.addRoute((req, res, ctx) => bridge.handle(req, res, ctx));
  return otherAiHub;
}

function otherAiReady() {
  const hub = initOtherAiHub();
  return hub.start().then((port) => {
    publishMcpEndpoint(port);
    return hub;
  });
}

async function otherAiCall(method, args) {
  try {
    const data = daemonMode
      ? await daemonClient.call(await daemonClient.ensureDaemon({ timeoutMs: 30000 }), method, args)
      : await require('./lib/other-ai-dispatch').dispatchOtherAi(await otherAiReady(), method, args);
    if (data && typeof data === 'object' && !Array.isArray(data)) return { ok: true, ...data };
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
}

// UI ↔ daemon：默认分离模式；SANSAN_EMBEDDED_DAEMON=1 保留一体化行为。
const daemonMode = process.env.SANSAN_EMBEDDED_DAEMON !== '1';

/* ------------------------------------------------------------------ */
/* 分离模式事件泵：daemon 里的 Hub / 工作台事件 → 前台窗口              */
/* 没有这条通路，其它 Agent 的接入、写文件、占位、封板都只留在后台。      */
/* 实现见 lib/daemon-events.js（可单测），这里只负责投递到所有窗口。    */
/* ------------------------------------------------------------------ */
const daemonEventPump = createDaemonEventPump({
  client: daemonClient,
  forward: (channel, ev) => {
    // Gateway 状态事件：daemon 是权威方，直接落到本进程状态机（不转发给窗口，
    // 窗口由 setGateway 的 broadcastGateway 统一广播）。
    if (ev && ev.type === 'gateway-state') {
      const mapped = mapGatewayState(ev.state, { detail: ev.detail, hubUrl: ev.hubUrl });
      applyDaemonGateway({ state: mapped.state, detail: mapped.detail, url: ev.url });
      return;
    }
    try {
      for (const w of BrowserWindow.getAllWindows()) {
        if (w && !w.isDestroyed()) w.webContents.send(channel, ev);
      }
    } catch (_) {
      /* 窗口销毁瞬间忽略 */
    }
  },
  log: logStartup,
  shouldStop: () => quitting,
});

/**
 * 把 daemon 上报的 Gateway 状态落到本进程（并广播给窗口）。
 * daemon 是状态权威方；本函数是唯一入口，事件与兜底轮询都走这里。
 */
function applyDaemonGateway(next) {
  if (!next || typeof next !== 'object') return;
  const url = typeof next.url === 'string' ? next.url.replace(/\/+$/, '') : '';
  if (url && url !== GATEWAY_URL) GATEWAY_URL = url;
  if (next.state === gateway.state && (next.detail || '') === gateway.detail) return;
  setGateway(next.state, next.detail || '');
}

async function adoptDaemon(info) {
  if (!info) return;
  gateway.agentHome = require('./lib/paths').agentHome();
  gateway.stateDir = require('./lib/paths').stateDir();
  const mapped = mapGatewayState(info.gatewayState, { hubUrl: info.hubUrl });
  applyDaemonGateway({ state: mapped.state, detail: mapped.detail, url: info.gatewayUrl });
}

/**
 * 分离模式的 Gateway 状态跟随：启动时只读一次 runtime.json 是不够的——
 * daemon 里的 Gateway 要几分钟才就绪，之后的翻转、崩溃与重启都必须同步到界面。
 * 事件通路（见 daemonEventPump 的 forward）负责即时，这里是 1s 兜底轮询。
 */
function startDaemonGatewayWatch() {
  const logPath = path.join(app.getPath('userData'), 'logs', 'gateway.log');
  const watcher = createDaemonGatewayWatcher({
    readRuntime: daemonClient.readRuntime,
    isAlive: daemonClient.isRunning,
    readPhase: () => readStartupPhase(logPath),
    logPath,
    initialKey: gateway.state,
    initialDetail: gateway.detail,
    shouldStop: () => quitting,
    apply: applyDaemonGateway,
  });
  watcher.run().catch((err) => logStartup('gateway-watch-error', err && err.message ? err.message : String(err)));
  return watcher;
}
ipcMain.handle('sansan:other-ai-state', (_event, peerId) => otherAiCall('state', { peerId: typeof peerId === 'string' ? peerId : '' }));
ipcMain.handle('sansan:other-ai-join', (_event, info) => otherAiCall('join', info && typeof info === 'object' ? info : {}));
// 一键新建窗口：编号与默认名由 Hub 统一分配（Sansan雇员N + 私有序列码），界面不弹表单
ipcMain.handle('sansan:other-ai-create-window', (_event, info) => otherAiCall('create-window', info && typeof info === 'object' ? info : {}));
ipcMain.handle('sansan:other-ai-close', (_event, peerId) => otherAiCall('close', { peerId: typeof peerId === 'string' ? peerId : '' }));
// 右键菜单：归档（移到历史，对话保留）与删除（记录+对话+评价一并删除，不可恢复）
ipcMain.handle('sansan:other-ai-archive', (_event, peerId) => otherAiCall('archive-peer', { peerId: typeof peerId === 'string' ? peerId : '' }));
ipcMain.handle('sansan:other-ai-delete', (_event, peerId) => otherAiCall('delete-peer', { peerId: typeof peerId === 'string' ? peerId : '' }));
ipcMain.handle('sansan:other-ai-close-all', () => otherAiCall('close-all', {}));
ipcMain.handle('sansan:other-ai-send', (_event, req) =>
  otherAiCall('send', { peerId: req && typeof req.peerId === 'string' ? req.peerId : '', text: req && typeof req.text === 'string' ? req.text : '' }),
);
ipcMain.handle('sansan:other-ai-summarize', (_event, peerId) => otherAiCall('summarize', { peerId: typeof peerId === 'string' ? peerId : '' }));
ipcMain.handle('sansan:other-ai-set-window-only', (_event, req) =>
  otherAiCall('set-window-only', { peerId: req && typeof req.peerId === 'string' ? req.peerId : '', enabled: Boolean(req && req.enabled) }),
);
ipcMain.handle('sansan:other-ai-set-enforce', (_event, req) =>
  otherAiCall('set-enforce', { peerId: req && typeof req.peerId === 'string' ? req.peerId : '', enabled: Boolean(req && req.enabled) }),
);
ipcMain.handle('sansan:other-ai-set-enforce-default', (_event, req) => otherAiCall('set-enforce-default', { enabled: Boolean(req && req.enabled) }));
ipcMain.handle('sansan:other-ai-briefing', (_event, req) =>
  otherAiCall('set-briefing', { peerId: req && typeof req.peerId === 'string' ? req.peerId : '', briefing: req && typeof req === 'object' ? { role: req.role, duty: req.duty, rules: req.rules, note: req.note } : {} }),
);
ipcMain.handle('sansan:other-ai-collab', (_event, peerId) => otherAiCall('collab', { peerId: typeof peerId === 'string' ? peerId : '' }));
// 只读历史：按 peer id 读取窗口对话（含离线 / 已归档；不写盘、不改状态）。
ipcMain.handle('sansan:other-ai-thread', (_event, peerId) => otherAiCall('thread', { peerId: typeof peerId === 'string' ? peerId : '' }));
ipcMain.handle('sansan:other-ai-set-lock', (_event, req) =>
  otherAiCall('set-lock', { peerId: req && typeof req.peerId === 'string' ? req.peerId : '', locked: Boolean(req && req.locked) }),
);
// 窗口元数据：工作组 / 角色 / 模型（界面设置，AI 经 collab context 读到）
ipcMain.handle('sansan:other-ai-set-window-meta', (_event, req) =>
  otherAiCall('set-window-meta', { peerId: req && typeof req.peerId === 'string' ? req.peerId : '', patch: req && req.patch && typeof req.patch === 'object' ? req.patch : {} }),
);
ipcMain.handle('sansan:other-ai-window-info', (_event, peerId) => otherAiCall('window-info', { peerId: typeof peerId === 'string' ? peerId : '' }));

// 右侧「已连接 Agent」小屏幕：按名称提示匹配本机软件、取本地图标；点击时激活/启动该软件自己的窗口。
let agentApps = null;
function agentAppsApi() {
  if (!agentApps) agentApps = createAgentApps({ app, shell, spawn, env: process.env, platform: process.platform });
  return agentApps;
}
ipcMain.handle('sansan:agent-apps-resolve', async (_event, hints) => {
  try {
    return await agentAppsApi().resolve(Array.isArray(hints) ? hints.slice(0, 64) : []);
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err), apps: [] };
  }
});
ipcMain.handle('sansan:agent-apps-open', async (_event, hint) => {
  try {
    return await agentAppsApi().open(hint && typeof hint === 'object' ? hint : {});
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
});
// 后台服务状态查询（preload 暴露为 sansanDesktop.daemon.status / stop）。
ipcMain.handle('sansan:daemon-status', () => ({ embedded: !daemonMode, running: Boolean(daemonMode && daemonClient.isRunning(daemonClient.readRuntime())), runtime: daemonMode ? daemonClient.readRuntime() : null, gateway: gatewaySnapshot(), events: { seq: daemonEventPump.state.seq, forwarded: daemonEventPump.state.forwarded, running: daemonEventPump.state.running, lastError: daemonEventPump.state.lastError } }));
// 托盘「停止后台服务并退出」：仅分离模式，且必须由用户显式触发。
ipcMain.handle('sansan:daemon-stop', async () => {
  if (!daemonMode) return { ok: false, error: '内嵌模式由界面自身管理' };
  const info = daemonClient.readRuntime();
  return await daemonClient.stopDaemon(info).then(() => ({ ok: true })).catch((err) => ({ ok: false, error: (err && err.message) || String(err) }));
});

/* ------------------------------------------------------------------ */
/* 生命周期                                                             */
/* ------------------------------------------------------------------ */

ipcMain.handle('sansan:info', () => ({
  product: 'Sansan',
  version: app.getVersion(),
  packaged: app.isPackaged,
  ui: process.env.SANSAN_LEGACY_UI === '1' ? 'src/index.html' : 'src/console/console.html',
  uiSource: 'docs/dispatch-console-prototype.html',
  gateway: gatewaySnapshot(),
}));

ipcMain.handle('sansan:ow-rpc', async (_event, req) => {
  const method = req && typeof req.method === 'string' ? req.method : '';
  const params = req && req.params && typeof req.params === 'object' ? req.params : {};
  const timeoutMs = req && Number.isFinite(req.timeoutMs) ? req.timeoutMs : 30000;
  try {
    const payload = await gatewayRpc.rpc(method, params, timeoutMs);
    return { ok: true, payload };
  } catch (err) {
    return {
      ok: false,
      error: {
        message: (err && err.message) || 'Gateway RPC 失败',
        code: (err && err.gatewayCode) || '',
        notReady: Boolean(err && err.notReady),
      },
    };
  }
});

ipcMain.handle('sansan:restart-gateway', () => restartGatewayOwned());

require('./workbench/ipc').registerWorkbenchIpc(ipcMain, { call: (op, args) => workbenchCall(op, args) }, { dialog, shell, getWin: () => win, restartGateway: () => restartGatewayOwned() });

async function restartGatewayOwned() {
  if (daemonMode) return daemonClient.restartGateway(await daemonClient.ensureDaemon({ timeoutMs: 30000 })).catch((err) => ({ ok: false, error: (err && err.message) || String(err) }));
  if (gateway.state === 'external') return { ok: false, error: '当前 Gateway 由其他进程启动，本应用不管理它的重启；请关闭对应进程后再启动应用。' };
  // 内嵌模式保留原有 Gateway 重启行为（下方继续）。
  if (!gatewayProc && gateway.state !== 'starting' && gateway.state !== 'ready') {
    return { ok: false, error: '当前没有由本应用启动的 Gateway。' };
  }
  stopGateway();
  setGateway('idle', '手动重启中');
  try {
    await startGateway();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
}

// 界面主题同步到原生窗口：四套主题，暗色三套让 Windows 原生层与窗口底色一起变暗。
const WINDOW_THEME_BG = { light: '#ece8e1', iron: '#0b151a', postal: '#1f221b', dark: '#101012' };
ipcMain.handle('sansan:set-theme', (_event, rawTheme) => {
  const theme = Object.prototype.hasOwnProperty.call(WINDOW_THEME_BG, rawTheme) ? rawTheme : 'light';
  try {
    nativeTheme.themeSource = theme === 'light' ? 'light' : 'dark';
  } catch (_) {
    /* ignore */
  }
  if (win && !win.isDestroyed()) {
    try {
      win.setBackgroundColor(WINDOW_THEME_BG[theme]);
    } catch (_) {
      /* ignore */
    }
  }
  return { ok: true, theme };
});

ipcMain.handle('sansan:win-control', (_event, action) => {
  if (!win || win.isDestroyed()) return { ok: false, error: '窗口不可用' };
  if (action === 'minimize') win.minimize();
  else if (action === 'maximize') { if (win.isMaximized()) win.unmaximize(); else win.maximize(); }
  else if (action === 'close') win.close();
  else if (action === 'attention') {
    // 后台事件提示：只闪任务栏按钮，不抢焦点、不改路由
    try {
      win.flashFrame(true);
      clearTimeout(win._flashT);
      win._flashT = setTimeout(() => { try { if (win && !win.isDestroyed()) win.flashFrame(false); } catch (_) {} }, 4000);
    } catch (_) { /* ignore */ }
  } else if (action !== 'state') return { ok: false, error: '未知窗口操作' };
  return { ok: true, action, maximized: win.isMaximized() };
});

ipcMain.handle('sansan:open-external', async (_event, rawUrl) => {
  try {
    const url = new URL(String(rawUrl || ''));
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, error: '只允许打开 http/https 链接' };
    await shell.openExternal(url.href);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
});

/* ---------- AI 自造技能：写入用户数据目录 ai-skills/（经 skills.load.extraDirs 挂载） ---------- */
function aiSkillsDirPath() {
  return path.join(app.getPath('userData'), 'ai-skills');
}

function normalizeAiSkillName(raw) {
  const name = String(raw || '').trim().toLowerCase();
  return /^[a-z0-9][a-z0-9-]{1,39}$/.test(name) ? name : '';
}

ipcMain.handle('sansan:ai-skill-info', () => ({ ok: true, dir: aiSkillsDirPath() }));

ipcMain.handle('sansan:ai-skill-save', (_event, req) => {
  try {
    const name = normalizeAiSkillName(req && req.name);
    if (!name) return { ok: false, error: '技能名称不合法（仅小写字母、数字与连字符，2–40 字符）' };
    const content = req && typeof req.content === 'string' ? req.content : '';
    if (!content.trim()) return { ok: false, error: '技能内容为空' };
    if (Buffer.byteLength(content, 'utf8') > 64 * 1024) return { ok: false, error: '技能内容超过 64 KB 上限' };
    if (!/^---\r?\n[\s\S]*?\r?\n---/.test(content)) return { ok: false, error: '技能缺少 YAML frontmatter' };
    const root = aiSkillsDirPath();
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, 'SKILL.md');
    const tmp = target + '.tmp-' + process.pid + '-' + Date.now().toString(36);
    fs.writeFileSync(tmp, content.replace(/\r\n/g, '\n'), 'utf8');
    try {
      fs.renameSync(tmp, target);
    } catch (_) {
      fs.rmSync(target, { force: true });
      fs.renameSync(tmp, target);
    }
    return { ok: true, name, dir, path: target, bytes: Buffer.byteLength(content, 'utf8') };
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
});

ipcMain.handle('sansan:ai-skill-remove', (_event, rawName) => {
  try {
    const name = normalizeAiSkillName(rawName);
    if (!name) return { ok: false, error: '技能名称不合法' };
    fs.rmSync(path.join(aiSkillsDirPath(), name), { recursive: true, force: true });
    return { ok: true, name };
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
});

function maskSecretValue(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.length <= 8) return s.slice(0, 2) + '••••••' + s.slice(-2);
  return s.slice(0, 4) + '••••••••' + s.slice(-4);
}

// 只回传已保存 API Key 的首尾掩码（例如 ab12••••••••wxyz），完整密钥永远不进入渲染层。
ipcMain.handle('sansan:secret-masks', () => {
  try {
    const dir = gateway.stateDir || process.env.OPENCLAW_STATE_DIR || path.join(app.getPath('userData'), 'state');
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'openclaw.json'), 'utf8'));
    const providers = (cfg && cfg.models && cfg.models.providers) || {};
    const out = {};
    for (const [id, p] of Object.entries(providers)) {
      if (p && typeof p.apiKey === 'string' && p.apiKey.trim()) out[id] = maskSecretValue(p.apiKey);
    }
    return { ok: true, providers: out };
  } catch (err) {
    return { ok: false, providers: {}, error: (err && err.message) || String(err) };
  }
});

// 读取本地模型服务（Ollama / LM Studio / vLLM / llama.cpp / 自定义兼容接口）的 /models 列表。
// 只做一次短超时的 GET，不携带任何密钥，不写入磁盘。
ipcMain.handle('sansan:probe-models', async (_event, rawBaseUrl) => {
  try {
    const raw = String(rawBaseUrl || '').trim();
    if (!raw) return { ok: false, error: '请先填写 Base URL' };
    let url;
    try {
      url = new URL(raw);
    } catch (_) {
      return { ok: false, error: 'Base URL 格式不正确' };
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, error: 'Base URL 只支持 http/https' };
    const base = url.origin + url.pathname.replace(/\/+$/, '');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    let res;
    try {
      res = await fetch(base + '/models', { method: 'GET', signal: ctrl.signal, headers: { Accept: 'application/json' } });
    } catch (err) {
      const msg = err && err.name === 'AbortError' ? '连接超时（6 秒）' : (err && err.message) || String(err);
      return { ok: false, error: msg };
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) return { ok: false, error: '服务返回 HTTP ' + res.status };
    const text = await res.text();
    if (text.length > 2 * 1024 * 1024) return { ok: false, error: '返回内容过大，已停止解析' };
    let data;
    try {
      data = JSON.parse(text);
    } catch (_) {
      return { ok: false, error: '返回内容不是 JSON' };
    }
    const list = Array.isArray(data && data.data) ? data.data : Array.isArray(data && data.models) ? data.models : Array.isArray(data) ? data : null;
    if (!list) return { ok: false, error: '返回内容里没有模型列表' };
    const seen = new Set();
    const models = [];
    for (const item of list) {
      const id = typeof item === 'string' ? item : item && typeof item === 'object' ? item.id || item.name || item.model : '';
      const value = typeof id === 'string' ? id.trim() : '';
      if (!value || seen.has(value)) continue;
      seen.add(value);
      models.push(value);
      if (models.length >= 200) break;
    }
    return { ok: true, models };
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
});

ipcMain.handle('sansan:open-app-path', async (_event, kind) => {
  try {
    if (kind === 'gateway-log') {
      const logFile = gateway.logPath || path.join(app.getPath('userData'), 'logs', 'gateway.log');
      if (fs.existsSync(logFile)) {
        shell.showItemInFolder(logFile);
        return { ok: true };
      }
      const dir = path.join(app.getPath('userData'), 'logs');
      fs.mkdirSync(dir, { recursive: true });
      await shell.openPath(dir);
      return { ok: true };
    }
    let target = '';
    if (kind === 'state') target = gateway.stateDir || path.join(app.getPath('userData'), 'state');
    else if (kind === 'logs') target = path.join(app.getPath('userData'), 'logs');
    else if (kind === 'userData') target = app.getPath('userData');
    else if (kind === 'other-ai') target = path.join(app.getPath('userData'), 'cache', 'other-ai');
    else if (kind === 'workspace' && gateway.agentHome) target = path.join(gateway.agentHome, 'workspace');
    if (!target) return { ok: false, error: '未知路径' };
    fs.mkdirSync(target, { recursive: true });
    const res = await shell.openPath(target);
    return res ? { ok: false, error: res } : { ok: true };
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    logStartup('second-instance');
    if (!win || win.isDestroyed()) return;
    if (mainRevealed) focusMainWindow('second-instance');
    else revealMainWindow('second-instance');
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    if (daemonMode) {
      await adoptDaemon(await daemonClient.ensureDaemon({ timeoutMs: 30000 })).catch((err) => logStartup('daemon-connect-error', err && err.message ? err.message : String(err)));
      startDaemonGatewayWatch();
      daemonEventPump.run().catch((err) => logStartup('daemon-event-pump-error', err && err.message ? err.message : String(err)));
    } else {
      try {
        initOtherAiHub();
        otherAiHub.start().then(publishMcpEndpoint).catch((err) => logStartup('other-ai-hub-error', err && err.message ? err.message : String(err)));
        startGateway().catch((err) => setGateway('spawn-error', err && err.message ? err.message : String(err)));
      } catch (err) {
        logStartup('other-ai-hub-init-error', err && err.message ? err.message : String(err));
      }
    }
    createWindow();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });

  app.on('window-all-closed', () => {
    if (!tray.keepAlive()) app.quit();
  });

  app.on('before-quit', () => {
    quitting = true;
    try {
      if (workbench) workbench.close();
    } catch (_) {}
    // daemon 独立存活：UI 的 before-quit 不再停止 Hub 与 Gateway。
    if (daemonMode) return;
    try {
      if (otherAiBus) otherAiBus.stop();
    } catch (_) {}
    try {
      if (otherAiHub) otherAiHub.stop();
    } catch (_) {}
    stopGateway();
  });

  process.on('exit', () => {
    quitting = true;
    // 内嵌模式才需要在这里收尾；分离模式交给 daemon 自己。
    if (daemonMode) return;
    try {
      if (otherAiBus) otherAiBus.stop();
    } catch (_) {}
    try {
      if (otherAiHub) otherAiHub.stop();
    } catch (_) {}
    stopGateway();
  });
}
