'use strict';

/*
 * 右侧「已连接 Agent」小屏幕：把在线 Agent 匹配到本机安装/运行的软件，
 * 取它的本地图标；点击时激活（或启动）该软件自己的窗口。
 * 只按 renderer 传来的名称提示匹配，绝不接受任意可执行文件路径。
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const APP_ALIASES = [
  { id: 'opencode', name: 'OpenCode', re: /opencode/i },
  { id: 'hermes', name: 'Hermes', re: /hermes/i },
  { id: 'cursor', name: 'Cursor', re: /cursor/i },
  { id: 'deepseek-harness', name: 'DeepSeek Harness', re: /deepseek|harness/i },
  { id: 'vscode', name: 'VS Code', re: /visual studio code|\bvs ?code\b|vscode/i },
  { id: 'codearts', name: 'CodeArts Agent', re: /codearts/i },
  { id: 'claude', name: 'Claude', re: /claude|anthropic/i },
  { id: 'codex', name: 'Codex', re: /codex/i },
  { id: 'gemini', name: 'Gemini', re: /gemini/i },
  { id: 'kimi', name: 'Kimi', re: /kimi|moonshot/i },
  { id: 'qoder', name: 'Qoder', re: /qoder/i },
  { id: 'windsurf', name: 'Windsurf', re: /windsurf/i },
  { id: 'trae', name: 'Trae', re: /\btrae\b/i },
  { id: 'tuanjie', name: 'Tuanjie Cowork', re: /tuanjie|cowork/i },
  { id: 'sansan', name: 'Sansan', re: /sansan/i },
];

const GENERIC_PROCESS = /^(node|electron|powershell|pwsh|cmd|conhost|windowsterminal|explorer|svchost|runtimebroker|searchhost|textinputhost|applicationframehost|systemsettings|dwm|ctfmon|sihost|taskhostw|openconsole|wezterm|alacritty|mintty|git-bash)$/i;
// 自定义模糊匹配时忽略过于泛化的进程名，避免把 "claude-code" 这类提示误撞到 VS Code 的 Code.exe。
const GENERIC_PROCESS_NAME = /^(code|main|app|desktop|client|agent|server|helper|service|update|launcher|runtime|host)$/i;

function normText(v) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
}

function hintText(hint) {
  return [
    hint.appHint,
    hint.name,
    hint.windowName,
    hint.toolName,
    hint.kind,
    hint.rawKind,
    hint.rawToolName,
    hint.client,
    hint.agentKey,
    hint.group,
  ]
    .map(normText)
    .filter(Boolean)
    .join(' ');
}

// 权威字段优先：软件自报 appHint / toolName / kind 先于显示名（窗口显示名可被用户改成其它软件词）。
const HINT_PRIORITY = ['appHint', 'toolName', 'kind', 'rawKind', 'rawToolName', 'client', 'agentKey', 'name', 'windowName', 'group'];

function createAgentApps(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const electronApp = opts.app || null;
  const shell = opts.shell || null;
  const spawn = typeof opts.spawn === 'function' ? opts.spawn : null;
  const execFileFn = typeof opts.execFile === 'function' ? opts.execFile : execFile;
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const injectedProcs = Array.isArray(opts.processes) ? opts.processes : null;
  const injectedPrograms = Array.isArray(opts.programs) ? opts.programs : null;
  const injectedIcon = typeof opts.icon === 'function' ? opts.icon : null;
  const injectedActivate = typeof opts.activate === 'function' ? opts.activate : null;

  const iconCache = new Map();
  let procCache = { at: 0, list: [] };
  let appCache = { at: 0, list: [] };
  let inflightProcs = null;

  function runPowershell(script, timeoutMs) {
    return new Promise((resolve) => {
      if (platform !== 'win32') return resolve({ code: -1, stdout: '' });
      try {
        execFileFn(
          'powershell.exe',
          ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
          { windowsHide: true, timeout: timeoutMs || 4500, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' },
          (err, stdout) => {
            const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
            resolve({ code, stdout: String(stdout || '') });
          }
        );
      } catch (_) {
        resolve({ code: -1, stdout: '' });
      }
    });
  }

  function normalizeProcess(p) {
    const raw = p && typeof p === 'object' ? p : {};
    return {
      pid: Number(raw.pid != null ? raw.pid : raw.Id) || 0,
      processName: normText(raw.processName != null ? raw.processName : raw.ProcessName),
      exe: normText(raw.exe != null ? raw.exe : raw.Path),
      title: normText(raw.title != null ? raw.title : raw.MainWindowTitle),
      window: raw.window != null ? Boolean(raw.window) : Number(raw.MainWindowHandle || 0) !== 0,
    };
  }

  async function listProcesses(force) {
    if (injectedProcs) return injectedProcs.map(normalizeProcess).filter((p) => p.pid > 0);
    if (platform !== 'win32') return [];
    if (!force && Date.now() - procCache.at < 4000) return procCache.list;
    if (inflightProcs && !force) return inflightProcs;
    const script =
      'Get-Process -ErrorAction SilentlyContinue | ' +
      'Select-Object Id,ProcessName,Path,MainWindowTitle,MainWindowHandle | ConvertTo-Json -Compress';
    const job = runPowershell(script, 4500).then((r) => {
      let list = [];
      try {
        const raw = r.stdout.trim();
        const data = raw ? JSON.parse(raw) : [];
        list = (Array.isArray(data) ? data : [data]).map(normalizeProcess).filter((p) => p.pid > 0);
      } catch (_) {
        list = [];
      }
      procCache = { at: Date.now(), list };
      return list;
    });
    inflightProcs = job;
    try {
      return await job;
    } finally {
      inflightProcs = null;
    }
  }

  function listLocalPrograms(force) {
    if (injectedPrograms) {
      return injectedPrograms
        .map((x) => ({
          exe: normText(x && x.exe),
          name: normText(x && x.name) || path.basename(normText(x && x.exe), path.extname(normText(x && x.exe))),
        }))
        .filter((x) => x.exe);
    }
    if (!force && Date.now() - appCache.at < 30000) return appCache.list;
    const list = [];
    const seen = new Set();
    const add = (exe, name) => {
      const p = normText(exe).replace(/^"|"$/g, '');
      if (!p || !/\.exe$/i.test(p)) return;
      const key = p.toLowerCase();
      if (seen.has(key)) return;
      try {
        if (!fs.statSync(p).isFile()) return;
      } catch (_) {
        return;
      }
      seen.add(key);
      list.push({ exe: p, name: normText(name) || path.basename(p, path.extname(p)) });
    };

    const local = env.LOCALAPPDATA || '';
    const home = env.USERPROFILE || '';
    const known = [
      [path.join(local, 'Programs', '@opencode-aidesktop', 'opencode-desktop.exe'), 'OpenCode'],
      [path.join(local, 'Programs', 'opencode', 'OpenCode.exe'), 'OpenCode'],
      [path.join(local, 'Programs', 'cursor', 'Cursor.exe'), 'Cursor'],
      [path.join(local, 'Programs', 'Microsoft VS Code', 'Code.exe'), 'VS Code'],
      [path.join(local, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'), 'DeepSeek Harness'],
      [path.join(local, 'Programs', 'claude', 'Claude.exe'), 'Claude'],
      [path.join(local, 'AnthropicClaude', 'claude.exe'), 'Claude'],
      [path.join(local, 'Programs', 'Codex', 'Codex.exe'), 'Codex'],
      [path.join(local, 'Programs', 'Qoder', 'Qoder.exe'), 'Qoder'],
      [path.join(local, 'Programs', 'Trae', 'Trae.exe'), 'Trae'],
      [path.join(local, 'Programs', 'Windsurf', 'Windsurf.exe'), 'Windsurf'],
      [path.join(local, 'hermes', 'hermes-agent', 'apps', 'desktop', 'release', 'win-unpacked', 'Hermes.exe'), 'Hermes'],
      [path.join(home, 'AppData', 'Local', 'Programs', 'Tuanjie Cowork', 'cowork.exe'), 'Tuanjie Cowork'],
    ];
    for (const [exe, name] of known) add(exe, name);

    // 开始菜单快捷方式：按本机实际安装情况发现软件名与可执行文件
    if (platform === 'win32' && shell && typeof shell.readShortcutLink === 'function') {
      const roots = [
        path.join(env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
        path.join(env.ProgramData || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
      ].filter((d) => d && fs.existsSync(d));
      const stack = roots.slice();
      let seenCount = 0;
      while (stack.length && seenCount < 500) {
        const dir = stack.pop();
        let entries = [];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch (_) {
          continue;
        }
        for (const ent of entries) {
          if (seenCount >= 500) break;
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            stack.push(full);
            continue;
          }
          if (!/\.lnk$/i.test(ent.name)) continue;
          seenCount += 1;
          try {
            const sc = shell.readShortcutLink(full);
            if (sc && /\.exe$/i.test(String(sc.target || ''))) add(sc.target, path.basename(ent.name, '.lnk'));
          } catch (_) {
            /* 忽略损坏/无权限的快捷方式 */
          }
        }
      }
    }

    appCache = { at: Date.now(), list };
    return list;
  }

  async function getIcon(exe) {
    const key = String(exe || '').toLowerCase();
    if (!key) return '';
    if (iconCache.has(key)) return iconCache.get(key);
    let icon = '';
    try {
      if (injectedIcon) {
        icon = normText(await injectedIcon(exe));
      } else if (electronApp && typeof electronApp.getFileIcon === 'function') {
        const img = await electronApp.getFileIcon(exe, { size: 'large' });
        if (img && typeof img.isEmpty === 'function' && !img.isEmpty()) icon = img.toDataURL();
      }
    } catch (_) {
      icon = '';
    }
    iconCache.set(key, icon);
    return icon;
  }

  function matchAlias(text) {
    for (const a of APP_ALIASES) if (a.re.test(text)) return a;
    return null;
  }

  function matchAliasHint(hint) {
    for (const key of HINT_PRIORITY) {
      const text = normText(hint && hint[key]);
      if (!text) continue;
      const a = matchAlias(text);
      if (a) return a;
    }
    return null;
  }

  function processMatchesAlias(p, alias) {
    // 只用进程名与可执行文件路径匹配，避免把窗口标题里恰好含关键词的其它软件当成目标。
    return alias.re.test([p.processName, p.exe].filter(Boolean).join(' '));
  }

  function cleanProcessName(p) {
    return normText(p && p.processName)
      .replace(/[-_ ]?(desktop|app|client)$/i, '')
      .toLowerCase();
  }

  async function finishResult(hint, appName, exe, pid, title, source, iconExe) {
    const icon = iconExe || exe ? await getIcon(iconExe || exe) : '';
    return {
      ok: true,
      id: String(hint.id || ''),
      appName: normText(appName) || path.basename(String(exe || ''), path.extname(String(exe || ''))) || 'Agent',
      exe: exe || '',
      pid: Number(pid) || 0,
      running: !!pid,
      windowTitle: normText(title),
      icon,
      source,
    };
  }

  async function resolveOne(rawHint, procs, apps) {
    const hint = rawHint && typeof rawHint === 'object' ? rawHint : {};
    const text = hintText(hint);
    if (!text) return null;

    const alias = matchAliasHint(hint);
    if (alias) {
      const matches = procs.filter((p) => !GENERIC_PROCESS.test(p.processName) && p.exe && processMatchesAlias(p, alias));
      // 优先有主窗口的进程（点击图标时能直接激活窗口）
      const hit = matches.find((p) => p.window) || matches[0];
      const installed = apps.find((x) => alias.re.test(x.name + ' ' + path.basename(x.exe)));
      if (hit) return finishResult(hint, alias.name, hit.exe, hit.pid, hit.title, 'running', installed ? installed.exe : hit.exe);
      if (installed) return finishResult(hint, alias.name, installed.exe, 0, '', 'installed');
      // 已知软件别名（如 claude / codex）本机没装也没运行：不再模糊匹配到别的软件
      return null;
    }

    // 未在目录里的自定义软件：按正在运行的进程名直接匹配（避免 node/powershell 等通用进程）
    const lower = text.toLowerCase();
    const tokens = lower.split(/[^a-z0-9\u4e00-\u9fa5]+/).filter((t) => t.length >= 3);
    const compact = tokens.join('');
    for (const p of procs) {
      if (GENERIC_PROCESS.test(p.processName) || !p.exe) continue;
      const pn = cleanProcessName(p).replace(/[^a-z0-9\u4e00-\u9fa5]/g, '');
      if (!pn || pn.length < 5 || GENERIC_PROCESS_NAME.test(pn)) continue;
      // 进程名整体出现在提示的紧凑串里（如 "QwenAgent" vs "qwen-agent" / "qwen agent"）
      if (tokens.includes(pn) || tokens.some((t) => t.includes(pn)) || compact.includes(pn)) {
        return finishResult(hint, p.title || p.processName, p.exe, p.pid, p.title, 'running');
      }
    }

    // 最后按本机已安装软件名匹配（按完整词/短语，避免 "code" 命中 "codex"）
    const inst = apps.find((x) => {
      const name = x.name.toLowerCase();
      const base = path.basename(x.exe, '.exe').toLowerCase();
      return (name.length >= 5 && lower.includes(name)) || (base.length >= 5 && (tokens.includes(base) || compact.includes(base)));
    });
    if (inst) return finishResult(hint, inst.name, inst.exe, 0, '', 'installed');
    return null;
  }

  async function activatePid(pid) {
    if (injectedActivate) {
      try {
        return Boolean(await injectedActivate(Number(pid)));
      } catch (_) {
        return false;
      }
    }
    const id = Number(pid);
    if (platform !== 'win32' || !Number.isFinite(id) || id <= 0) return false;
    const script = [
      '$p = Get-Process -Id ' + id + ' -ErrorAction SilentlyContinue',
      'if (-not $p -or $p.MainWindowHandle -eq 0) { exit 3 }',
      '$ws = New-Object -ComObject WScript.Shell',
      'if ($ws.AppActivate(' + id + ')) { exit 0 }',
      "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class SansanWinActivate { [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport(\"user32.dll\")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow); }' -ErrorAction SilentlyContinue",
      '$activated = $false',
      'try { if ([SansanWinActivate]::ShowWindowAsync($p.MainWindowHandle, 9)) { $activated = $true }; if ([SansanWinActivate]::SetForegroundWindow($p.MainWindowHandle)) { $activated = $true } } catch {}',
      'if ($activated) { exit 0 } else { exit 2 }',
    ].join('; ');
    const r = await runPowershell(script, 4500);
    return r.code === 0;
  }

  async function resolve(hints) {
    const list = Array.isArray(hints) ? hints.slice(0, 64) : [];
    if (!list.length) return { ok: true, apps: [] };
    const procs = await listProcesses(false);
    const apps = listLocalPrograms(false);
    const out = [];
    for (const raw of list) {
      const hint = raw && typeof raw === 'object' ? raw : {};
      const r = await resolveOne(hint, procs, apps);
      if (r) out.push(r);
    }
    return { ok: true, apps: out };
  }

  async function open(hintRaw) {
    const hint = hintRaw && typeof hintRaw === 'object' ? hintRaw : {};
    const procs = await listProcesses(true);
    const apps = listLocalPrograms(false);
    const r = await resolveOne(hint, procs, apps);
    if (!r || !r.exe) return { ok: false, error: 'no local app matched' };
    if (r.pid) {
      const activated = await activatePid(r.pid);
      if (activated) return { ok: true, action: 'activated', appName: r.appName, pid: r.pid, icon: r.icon };
    }
    try {
      if (!spawn) return { ok: false, error: 'spawn unavailable' };
      const child = spawn(r.exe, [], { detached: true, stdio: 'ignore', windowsHide: false });
      if (child && typeof child.unref === 'function') child.unref();
      return { ok: true, action: 'launched', appName: r.appName, exe: r.exe, icon: r.icon };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  }

  return { resolve, open, _listProcesses: listProcesses, _listLocalPrograms: listLocalPrograms };
}

module.exports = { createAgentApps, APP_ALIASES };
