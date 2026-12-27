

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';
import { applyFuses } from './apply-fuses.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
function looksLikeAgentHome(dir) {
  return ['runtime/openclaw.mjs', 'scripts/start.mjs', 'product/roles/index.js'].every((rel) => fs.existsSync(path.join(dir, rel)));
}
const parentDir = path.resolve(root, '..');
const agentSrc = process.env.SANSAN_AGENT_HOME
  ? path.resolve(process.env.SANSAN_AGENT_HOME)
  : looksLikeAgentHome(parentDir)
    ? parentDir
    : '';
const nodeSrc = path.resolve(process.env.SANSAN_NODE_SOURCE || 'C:\\Program Files\\nodejs\\node.exe');
const outRoot = path.join(root, 'release');
const APP_NAME = 'Sansan';

function fail(message) {
  console.error(`[pack] ${message}`);
  process.exit(1);
}

function nodeVersionOk(text) {
  const m = /^v?(\d+)\.(\d+)\./.exec(String(text || '').trim());
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (major === 24 && minor >= 16) return true;
  if (major === 26 && minor >= 1) return true;
  return major > 26;
}

function dirSize(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else {
        try {
          total += fs.statSync(full).size;
        } catch (_) {
          /* ignore */
        }
      }
    }
  }
  return total;
}

function copyAgent(src, dest) {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (process.platform === 'win32') {
    const excluded = ['.git', 'state', 'ui-draft', 'desktop'].map((name) => path.join(src, name));
    const args = [
      src,
      dest,
      '/E',
      '/MT:8',
      '/NFL',
      '/NDL',
      '/NJH',
      '/NJS',
      '/NP',
      '/R:1',
      '/W:1',
      '/XD',
      ...excluded,
    ];
    const r = spawnSync('robocopy', args, { windowsHide: true, stdio: 'ignore' });
    if (r.status == null || r.status > 7) {
      throw new Error(`robocopy 失败，退出码 ${r.status}`);
    }
    return;
  }
  fs.cpSync(src, dest, {
    recursive: true,
    filter: (from) => {
      const rel = path.relative(src, from);
      if (!rel) return true;
      const top = rel.split(path.sep)[0];
      return !['.git', 'state', 'ui-draft', 'desktop'].includes(top);
    },
  });
}

async function main() {
  // 0. 校验来源
  if (!agentSrc) {
    fail('未找到 SansanCodeAgent 根目录：请将 desktop/ 放在仓库内，或用环境变量 SANSAN_AGENT_HOME 指定仓库根目录');
  }
  for (const rel of ['runtime/openclaw.mjs', 'scripts/start.mjs', 'product/roles/index.js', 'product/occupancy/index.js', 'product/task-warden/index.js', 'product/notes/comment-gate.mjs']) {
    if (!fs.existsSync(path.join(agentSrc, rel))) fail(`SansanAgent 目录不完整：缺少 ${rel}（${agentSrc}）`);
  }
  if (!fs.existsSync(path.join(root, 'src', 'index.html'))) fail('缺少 src/index.html');
  if (!fs.existsSync(path.join(root, 'assets', 'icon.ico'))) fail('缺少 assets/icon.ico，请先运行 npm run icon:build');
  if (!fs.existsSync(nodeSrc)) fail(`找不到 Node.js 可执行文件：${nodeSrc}`);
  const nv = spawnSync(nodeSrc, ['-v'], { encoding: 'utf8', windowsHide: true }).stdout || '';
  if (!nodeVersionOk(nv)) fail(`Node.js 版本不满足内嵌 Gateway 运行时要求（需要 24.16+ 或 26.1+）：${nv.trim()}`);

  console.log(`[pack] app=${pkg.productName} ${pkg.version}`);
  console.log(`[pack] agent=${agentSrc}`);
  console.log(`[pack] node=${nodeSrc} (${nv.trim()})`);

  // 1. electron-packager（离线可复用 cache\electron 里的 Electron 发行 zip）
  const zipDir = path.resolve(process.env.ELECTRON_ZIP_DIR || path.join(root, 'cache', 'electron'));
  const appPaths = await packager({
    dir: root,
    name: APP_NAME,
    platform: 'win32',
    arch: 'x64',
    out: outRoot,
    overwrite: true,
    asar: { unpack: '**/workbench/mcp-stdio.js' },
    prune: true,
    ...(fs.existsSync(zipDir) ? { electronZipDir: zipDir } : {}),
    icon: path.join(root, 'assets', 'icon.ico'),
    appVersion: pkg.version,
    win32metadata: {
      ProductName: 'Sansan',
      FileDescription: 'SansanCodeAgent 桌面应用',
      CompanyName: 'Sansan',
      InternalName: 'Sansan',
      OriginalFilename: 'Sansan.exe',
    },
    ignore: [
      /^\/release($|\/)/,
      /^\/test($|\/)/,
      /^\/说明($|\/)/,
      /^\/scripts($|\/)/,
      /^\/resources($|\/)/,
      /^\/node_modules($|\/)/,
      /^\/cache($|\/)/,
      /^\/backups($|\/)/,
      /^\/docs($|\/)/,
      /^\/\.git($|\/)/,
      /^\/README\.md$/,
    ],
  });
  const appDir = appPaths[0];
  const resDir = path.join(appDir, 'resources');
  console.log(`[pack] electron app: ${appDir}`);

  // 2. resources/agent：SansanAgent 原样复制
  const agentDest = path.join(resDir, 'agent');
  console.log('[pack] copying SansanAgent runtime + plugins -> resources/agent ...');
  copyAgent(agentSrc, agentDest);

  // Agent 工作区模板（AGENTS.md / SOUL.md / IDENTITY.md / USER.md / BOOTSTRAP.md 等）：
  // 内嵌运行时快照没有携带 docs/reference/templates，缺少它们时 Agent 无法初始化工作区。
  const templatesSrc = path.join(root, 'assets', 'workspace-templates', 'docs', 'reference', 'templates');
  if (fs.existsSync(path.join(templatesSrc, 'AGENTS.md'))) {
    const templatesDest = path.join(agentDest, 'docs', 'reference', 'templates');
    fs.mkdirSync(templatesDest, { recursive: true });
    for (const name of fs.readdirSync(templatesSrc)) {
      if (name.endsWith('.md')) fs.copyFileSync(path.join(templatesSrc, name), path.join(templatesDest, name));
    }
  } else {
    console.warn('[pack] warning: assets/workspace-templates/docs/reference/templates/AGENTS.md not found; agent runs will fail until templates exist');
  }

  // 3. resources/node：Node 运行时（内嵌 Gateway 运行时要求 Node 24.16+ / 26.1+）
  const nodeDestDir = path.join(resDir, 'node');
  fs.rmSync(nodeDestDir, { recursive: true, force: true });
  fs.mkdirSync(nodeDestDir, { recursive: true });
  fs.copyFileSync(nodeSrc, path.join(nodeDestDir, path.basename(nodeSrc)));
  for (const extra of ['LICENSE']) {
    const sibling = path.join(path.dirname(nodeSrc), extra);
    if (fs.existsSync(sibling)) fs.copyFileSync(sibling, path.join(nodeDestDir, extra));
  }

  // 3.5 预热 Node 编译缓存（针对发布目录里的最终路径生成，随应用分发；首次打开不必现场编译）
  const cacheDest = path.join(resDir, 'agent-cache');
  fs.rmSync(cacheDest, { recursive: true, force: true });
  fs.mkdirSync(cacheDest, { recursive: true });
  const prewarmScript = path.join(agentDest, 'runtime', 'gateway-prewarm.mjs');
  const nodeExe = path.join(nodeDestDir, path.basename(nodeSrc));
  console.log('[pack] prewarming Node compile cache (runtime/gateway-prewarm.mjs) ...');
  const prewarmEnv = { ...process.env, NODE_COMPILE_CACHE: cacheDest, SANSAN_HOME: agentDest };
  delete prewarmEnv.NODE_DISABLE_COMPILE_CACHE;
  delete prewarmEnv.OPENCLAW_PACKAGED_COMPILE_CACHE_RESPAWNED;
  delete prewarmEnv.OPENCLAW_COMPILE_CACHE_DISABLED_RESPAWNED;
  const pwStart = Date.now();
  const pw = spawnSync(nodeExe, [prewarmScript], {
    cwd: agentDest,
    env: prewarmEnv,
    stdio: 'ignore',
    windowsHide: true,
    timeout: 5 * 60 * 1000,
  });
  if (pw.status !== 0) fail(`compile cache prewarm 失败：status=${pw.status} signal=${pw.signal || ''}`);
  let cacheFiles = 0;
  const countCache = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) countCache(full);
      else cacheFiles += 1;
    }
  };
  countCache(cacheDest);
  if (!cacheFiles) fail('compile cache prewarm 没有生成缓存文件');
  console.log(`[pack] compile cache: ${cacheFiles} files, ${(dirSize(cacheDest) / (1024 * 1024)).toFixed(1)} MB, ${((Date.now() - pwStart) / 1000).toFixed(1)}s`);

  // 4. Fuses
  const exe = path.join(appDir, `${APP_NAME}.exe`);
  await applyFuses(exe);

  // 5. 随发布目录附带许可与使用说明（便于整体分发）
  for (const extra of ['LICENSE', 'README.md', 'THIRD_PARTY_NOTICES.md']) {
    const src = path.join(root, extra);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(appDir, extra));
  }
  const agentLicense = path.join(agentSrc, 'LICENSE');
  if (fs.existsSync(agentLicense)) fs.copyFileSync(agentLicense, path.join(appDir, 'LICENSE-SansanCodeAgent.txt'));

  // 6. 便携分发 zip（Windows 自带 bsdtar；压缩整目录，文件名带版本号）
  const zipPath = path.join(outRoot, `${APP_NAME}-${pkg.version}-win32-x64.zip`);
  try {
    if (fs.existsSync(zipPath)) fs.rmSync(zipPath, { force: true });
    const zip = spawnSync('tar', ['-a', '-c', '-f', zipPath, '-C', outRoot, path.basename(appDir)], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 10 * 60 * 1000,
    });
    if (zip.status === 0 && fs.existsSync(zipPath)) {
      console.log(`[pack] portable zip: ${zipPath} (${(fs.statSync(zipPath).size / (1024 * 1024)).toFixed(0)} MB)`);
    } else {
      console.warn(`[pack] warning: portable zip skipped (tar status=${zip.status})`);
    }
  } catch (err) {
    console.warn(`[pack] warning: portable zip skipped (${err && err.message})`);
  }

  console.log(`[pack] done: ${exe}`);
  console.log(`[pack] resources/agent size: ${(dirSize(agentDest) / (1024 * 1024)).toFixed(1)} MB`);
  console.log(`[pack] resources/node size: ${(dirSize(nodeDestDir) / (1024 * 1024)).toFixed(1)} MB`);
}

main().catch((err) => {
  console.error('[pack] failed:', err && err.stack ? err.stack : err);
  process.exit(1);
});
