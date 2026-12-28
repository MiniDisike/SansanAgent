/*
 * 打包 Sansan 桌面应用（Windows x64）：
 *   1. @electron/packager 生成 release\stage\Sansan-win32-x64\Sansan.exe（app.asar 内含 main.js / preload.js / src/console）
 *   2. 把 Agent 目录（内嵌 OpenClaw Gateway 运行时 + 九月项目团插件，原样不改）复制到 resources/agent
 *   3. 复制 Node.js 24.16+ / 26.1+ 运行时到 resources/node/node.exe（内嵌 Gateway 运行时要求）并翻转 Electron Fuses
 *
 * 可用环境变量覆盖来源：
 *   SANSAN_AGENT_HOME   默认相对探测 ../SansanAgent（开发）或 resources\agent
 *   SANSAN_NODE_SOURCE  默认 process.execPath / PATH 中的 node
 *   SANSAN_PACK_NODE    Node 24/26 下自动改用这里的 Node 22 重新执行打包
 *   ELECTRON_ZIP_DIR    默认 cache\electron（放 electron-v40.10.2-win32-x64.zip，npx/electron 已下载时可复用）
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';
import { applyFuses } from './apply-fuses.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const agentSrc = resolveAgentSrc(root);
const nodeSrc = resolveNodeSrc(root);
const outRoot = path.join(root, 'release', 'stage');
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
  // 0. 校验来源与打包用 Node（Node 24/26 下 packager 会静默退出）
  for (const rel of ['runtime/openclaw.mjs', 'scripts/start.mjs', 'product/roles/index.js', 'product/occupancy/index.js', 'product/task-warden/index.js', 'product/notes/comment-gate.mjs']) {
    if (!fs.existsSync(path.join(agentSrc, rel))) fail(`SansanAgent 目录不完整：缺少 ${rel}（${agentSrc}）`);
  }
  if (!fs.existsSync(path.join(root, 'src', 'index.html'))) fail('缺少 src/index.html');
  if (!fs.existsSync(path.join(root, 'assets', 'icon.ico'))) fail('缺少 assets/icon.ico，请先运行 npm run icon:build');
  ensurePackagerNode();
  if (!fs.existsSync(nodeSrc)) fail(`找不到 Node.js 可执行文件：${nodeSrc}`);
  const nv = spawnSync(nodeSrc, ['-v'], { encoding: 'utf8', windowsHide: true }).stdout || '';
  if (!nodeVersionOk(nv)) fail(`Node.js 版本不满足内嵌 Gateway 运行时要求（需要 24.16+ 或 26.1+）：${nv.trim()}`);
  console.log(`[pack] app=${pkg.productName} ${pkg.version}`);
  console.log(`[pack] stage=${outRoot}`);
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
    asar: { unpack: '**/{workbench/**,daemon/**,lib/**,other-ai-hub.js,usage-telemetry.js}' },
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
      /^\/logs($|\/)/,
      /^\/state($|\/)/,
      /^\/\.sansan($|\/)/,
      /^\/\.warden($|\/)/,
      /^\/console-ui-run.*\.log$/,
      /^\/web-next($|\/)/,
      /^\/docs($|\/)/,
      /^\/\.git($|\/)/,
      /^\/README\.md$/,
    ],
  });
  const appDir = appPaths && appPaths[0]; if (!appDir) fail('electron-packager 没有产出目录：Node 24/26 的 extract-zip 会静默退出，请改用 Node 22 运行或设置 SANSAN_PACK_NODE');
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

  // 5.5 CLI 与安装器衔接：bin/ 随程序目录分发（安装器把它加入用户 PATH），并写 stage 清单供安装器读取。
  const binSrc = path.join(root, 'bin');
  if (fs.existsSync(binSrc)) fs.cpSync(binSrc, path.join(appDir, 'bin'), { recursive: true });
  const manifestFile = path.join(outRoot, 'last-pack.json');
  const manifest = { appDir, appName: APP_NAME, productName: pkg.productName, version: pkg.version, exe, builtAt: new Date().toISOString() };
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2), 'utf8');
  console.log(`[pack] installer manifest: ${manifestFile}`);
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

function resolveAgentSrc(rootDir) {
  if (process.env.SANSAN_AGENT_HOME) return path.resolve(process.env.SANSAN_AGENT_HOME);
  for (const dir of [path.resolve(rootDir, '..', 'SansanAgent'), path.join(rootDir, 'resources', 'agent')]) {
    if (fs.existsSync(path.join(dir, 'runtime', 'openclaw.mjs'))) return dir;
  }
  return path.resolve(rootDir, '..', 'SansanAgent');
}

function resolveNodeSrc(rootDir) {
  const exeName = process.platform === 'win32' ? 'node.exe' : 'node';
  const candidates = [process.env.SANSAN_NODE_SOURCE, process.execPath];
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) candidates.push(path.join(dir.replace(/^"|"$/g, ''), exeName));
  for (const exe of candidates) {
    if (!exe) continue;
    if (path.isAbsolute(exe) && !fs.existsSync(exe)) continue;
    try {
      const v = spawnSync(exe, ['-v'], { encoding: 'utf8', windowsHide: true }).stdout || '';
      if (nodeVersionOk(v)) return path.resolve(exe);
    } catch (_) {
      /* 下一个候选 */
    }
  }
  return process.execPath;
}

function ensurePackagerNode() {
  const major = Number(String(process.versions.node || '0').split('.')[0]);
  if (major !== 24 && major !== 26) return;
  const exeName = process.platform === 'win32' ? 'node.exe' : 'node';
  const candidates = [process.env.SANSAN_PACK_NODE, ...String(process.env.PATH || '').split(path.delimiter).map((d) => path.join(d.replace(/^"|"$/g, ''), exeName))];
  for (const exe of candidates) {
    if (!exe || !fs.existsSync(exe)) continue;
    if (path.resolve(exe) === path.resolve(process.execPath)) continue;
    const v = spawnSync(exe, ['-v'], { encoding: 'utf8', windowsHide: true }).stdout || '';
    if (/^v?22\./.test(v.trim())) {
      console.log(`[pack] Node ${process.versions.node} 下 @electron/packager 会静默退出，改用 ${exe} (${v.trim()}) 重新执行`);
      const r = spawnSync(exe, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: 'inherit', windowsHide: true });
      process.exit(r.status == null ? 0 : r.status);
    }
  }
  fail(`当前 Node ${process.versions.node} 下 @electron/packager 会静默退出：请用 Node 22 运行，或设置 SANSAN_PACK_NODE 指向 Node 22。`);
}

main().catch((err) => {
  console.error('[pack] failed:', err && err.stack ? err.stack : err);
  process.exit(1);
});
