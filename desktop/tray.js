'use strict';

/*
 * 托盘常驻与界面设置。
 *
 * - 关闭主窗口默认隐藏到托盘（设置可关）；真正退出走托盘菜单。
 * - 托盘菜单：打开总调度台 / 后台服务状态 / 退出界面 / 停止后台服务并退出。
 * - 后台服务由 daemon 独立运行：runtime.json 发现地址，停止走 POST /sansan/daemon/call
 *   （x-sansan-control: runtime.controlToken），失败再按 pid 结束进程树。
 *   --autostart / --tray 启动时窗口不显示，只有托盘。
 * - 开机自启写 HKCU\...\Run 值 Sansan，安装器写同一个值，UI 设置开关读写它。
 */

const { app, Tray, Menu, nativeImage, ipcMain, BrowserWindow, dialog } = require('electron');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_VALUE = 'Sansan';
const RUNTIME_SCHEMA = 'sansan-runtime/1';

let tray = null;
let quitting = false;
let settingsCache = null;

app.on('before-quit', () => {
  quitting = true;
});

function userDataDir() {
  return app.getPath('userData');
}

function settingsFile() {
  return path.join(userDataDir(), 'ui-settings.json');
}

function loadSettings() {
  if (settingsCache) return settingsCache;
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) || {};
  } catch (_) {
    raw = {};
  }
  settingsCache = {
    closeToTray: typeof raw.closeToTray === 'boolean' ? raw.closeToTray : true,
  };
  return settingsCache;
}

function saveSettings() {
  try {
    const file = settingsFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(loadSettings(), null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch (_) {
    /* 设置写不进去不影响主流程 */
  }
}

function runtimeFile() {
  if (process.env.SANSAN_RUNTIME_FILE) return path.resolve(process.env.SANSAN_RUNTIME_FILE);
  return path.join(userDataDir(), 'runtime.json');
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

function readRuntimeSync() {
  try {
    const data = JSON.parse(fs.readFileSync(runtimeFile(), 'utf8'));
    if (!data || data.schema !== RUNTIME_SCHEMA) return null;
    if (!pidAlive(data.pid)) return null;
    if (data.state && data.state !== 'running') return null;
    return data;
  } catch (_) {
    return null;
  }
}

function daemonStatus() {
  const rt = readRuntimeSync();
  if (!rt) return { running: false, text: '后台服务：未运行' };
  let host = '';
  try {
    host = new URL(String(rt.hubUrl)).host;
  } catch (_) {
    host = String(rt.hubUrl || '');
  }
  return { running: true, text: `后台服务：运行中 · ${host}`, runtime: rt };
}

function autostartCommand() {
  if (app.isPackaged) return `"${process.execPath}" --autostart`;
  return `"${process.execPath}" "${app.getAppPath()}" --autostart`;
}

function readAutostart() {
  if (process.platform !== 'win32') return { enabled: false, command: '' };
  try {
    const r = spawnSync('reg', ['query', RUN_KEY, '/v', RUN_VALUE], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
    if (r.status !== 0) return { enabled: false, command: '' };
    const m = /Sansan\s+REG_SZ\s+(.+)/.exec(String(r.stdout || ''));
    const command = m ? m[1].trim() : '';
    return { enabled: Boolean(command), command };
  } catch (_) {
    return { enabled: false, command: '' };
  }
}

function writeAutostart(enabled) {
  if (process.platform !== 'win32') return { ok: false, error: '仅支持 Windows', enabled: false, command: '' };
  if (enabled) {
    const r = spawnSync('reg', ['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', autostartCommand(), '/f'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 4000,
    });
    if (r.status !== 0) {
      return { ok: false, error: String(r.stderr || r.stdout || '').trim() || `reg add 退出码 ${r.status}`, enabled: false, command: '' };
    }
  } else {
    spawnSync('reg', ['delete', RUN_KEY, '/v', RUN_VALUE, '/f'], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
  }
  const after = readAutostart();
  return { ok: true, enabled: after.enabled, command: after.command };
}

function findWindow() {
  const all = BrowserWindow.getAllWindows();
  return all.find((w) => w && !w.isDestroyed()) || null;
}

function showWindow() {
  const win = findWindow();
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function activeAgentCount() {
  try {
    const dir = path.join(userDataDir(), 'agents');
    const now = Date.now();
    return fs
      .readdirSync(dir)
      .filter((name) => {
        if (!name.endsWith('.json')) return false;
        try {
          const rec = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
          return rec && Number(rec.expiresAt || 0) > now;
        } catch (_) {
          return false;
        }
      }).length;
  } catch (_) {
    return 0;
  }
}

function postDaemonStop() {
  return new Promise((resolve) => {
    const rt = readRuntimeSync();
    if (!rt) {
      resolve({ ok: true, notRunning: true });
      return;
    }
    if (!rt.controlToken) {
      resolve({ ok: false, error: 'runtime.json 没有 controlToken' });
      return;
    }
    let url;
    try {
      url = new URL(String(rt.hubUrl).replace(/\/+$/, '') + '/sansan/daemon/call');
    } catch (_) {
      resolve({ ok: false, error: 'runtime.json 的 hubUrl 无效' });
      return;
    }
    const body = Buffer.from(JSON.stringify({ method: 'stop', args: {} }), 'utf8');
    const req = http.request(
      {
        host: url.hostname,
        port: url.port || 80,
        path: url.pathname,
        method: 'POST',
        timeout: 3000,
        headers: { 'content-type': 'application/json', 'content-length': body.length, 'x-sansan-control': String(rt.controlToken) },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch (_) {
            json = null;
          }
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 400, status: res.statusCode, json });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('超时')));
    req.on('error', (e) => resolve({ ok: false, error: (e && e.message) || String(e) }));
    req.write(body);
    req.end();
  });
}

async function confirmStop(detail) {
  const win = findWindow();
  const options = {
    type: 'warning',
    buttons: ['取消', '仍然停止'],
    defaultId: 0,
    cancelId: 0,
    title: '停止后台服务',
    message: '确定停止后台服务？',
    detail: String(detail || ''),
  };
  const result = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
  return result.response === 1;
}

async function stopDaemon() {
  if (!daemonStatus().running) return true;
  const active = activeAgentCount();
  if (active > 0 && !(await confirmStop(`当前仍有 ${active} 个外部 AI 的接入记录，停止后台服务会中断它们的占位、心跳与写入。`))) return false;
  const before = readRuntimeSync();
  const oldPid = before ? Number(before.pid) : 0;
  const r = await postDaemonStop();
  if (!r.ok) {
    if (!before) return true;
    spawnSync('taskkill', ['/PID', String(oldPid), '/T', '/F'], { windowsHide: true, timeout: 8000 });
    return !pidAlive(oldPid);
  }
  // 等旧 daemon 真正退出，避免 UI 的 ensureDaemon 在退出前把它重新拉起。
  for (let i = 0; i < 40; i += 1) {
    if (!pidAlive(oldPid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return true;
}

async function stopAndQuit() {
  if (!(await stopDaemon())) return;
  quitting = true;
  app.quit();
}

function buildMenu() {
  const st = daemonStatus();
  return Menu.buildFromTemplate([
    { label: '打开总调度台', click: () => showWindow() },
    { label: st.text, enabled: false },
    { type: 'separator' },
    { label: '退出界面', click: () => { quitting = true; app.quit(); } },
    { label: '停止后台服务并退出', click: () => { stopAndQuit(); } },
  ]);
}

function createTray() {
  if (tray) return tray;
  try {
    const iconPath = path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png');
    const icon = nativeImage.createFromPath(iconPath);
    tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon);
  } catch (_) {
    tray = null;
    return null;
  }
  tray.setToolTip('Sansan');
  tray.on('click', () => showWindow());
  tray.on('double-click', () => showWindow());
  tray.on('right-click', () => {
    try {
      tray.popUpContextMenu(buildMenu());
    } catch (_) {
      /* ignore */
    }
  });
  return tray;
}

function init() {
  loadSettings();
  createTray();
  return { tray: Boolean(tray), closeToTray: loadSettings().closeToTray, startHidden: startHidden() };
}

function embeddedCompat() {
  // 一体化兼容模式（SANSAN_EMBEDDED_DAEMON=1，含既有测试）保留旧行为：关闭窗口即退出。
  return process.env.SANSAN_EMBEDDED_DAEMON === '1';
}

function hideOnClose() {
  if (quitting || embeddedCompat()) return false;
  return Boolean(tray && loadSettings().closeToTray);
}

function keepAlive() {
  return Boolean(tray && !embeddedCompat() && loadSettings().closeToTray && !quitting);
}

function startHidden() {
  return process.argv.includes('--autostart') || process.argv.includes('--tray');
}

ipcMain.handle('sansan:ui-settings-get', () => ({ ok: true, settings: loadSettings(), tray: Boolean(tray), startHidden: startHidden() }));
ipcMain.handle('sansan:ui-settings-set', (_event, patch) => {
  const p = patch && typeof patch === 'object' ? patch : {};
  if (typeof p.closeToTray === 'boolean') loadSettings().closeToTray = p.closeToTray;
  saveSettings();
  return { ok: true, settings: loadSettings() };
});
ipcMain.handle('sansan:autostart-get', () => ({ ok: true, ...readAutostart() }));
ipcMain.handle('sansan:autostart-set', (_event, req) => {
  const enabled = Boolean(req && req.enabled);
  const r = writeAutostart(enabled);
  return { ok: r.ok !== false, enabled: Boolean(r.enabled), command: r.command || '', error: r.error || '' };
});

module.exports = { init, hideOnClose, keepAlive, startHidden };

// 托盘图标必须在 app ready 之后创建；main.js 不必额外调用。
if (app.isReady()) init();
else app.whenReady().then(() => init()).catch(() => {});
