

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const installerDir = path.join(root, 'release', 'installer');
const stageRoot = path.join(root, 'release', 'stage');
const cacheDir = path.join(root, 'cache', 'installer');

function fail(message) {
  console.error(`[installer] ${message}`);
  process.exit(1);
}

function resolveStageDir() {
  if (process.env.SANSAN_STAGE_DIR) return path.resolve(process.env.SANSAN_STAGE_DIR);
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(stageRoot, 'last-pack.json'), 'utf8'));
    if (manifest && manifest.appDir && fs.existsSync(manifest.appDir)) return path.resolve(manifest.appDir);
  } catch (_) {
    /* 没有清单时退回默认目录名 */
  }
  const candidate = path.join(stageRoot, 'Sansan-win32-x64');
  return fs.existsSync(candidate) ? candidate : '';
}

function findIscc() {
  const candidates = [];
  if (process.env.SANSAN_ISCC) candidates.push(path.resolve(process.env.SANSAN_ISCC));
  candidates.push(path.join(cacheDir, 'innosetup', 'ISCC.exe'));
  if (process.env.LOCALAPPDATA) candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Inno Setup 6', 'ISCC.exe'));
  candidates.push('C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe');
  candidates.push('C:\\Program Files\\Inno Setup 6\\ISCC.exe');
  for (const file of candidates) {
    if (file && fs.existsSync(file)) return file;
  }
  return '';
}

function ensureIscc() {
  const found = findIscc();
  if (found) return found;
  console.log('[installer] 未找到 Inno Setup 编译器，从 npm 获取便携版 innosetup ...');
  fs.mkdirSync(cacheDir, { recursive: true });
  const cmd = process.env.ComSpec || 'cmd.exe';
  const r = spawnSync(cmd, ['/d', '/s', '/c', `npm pack innosetup --silent --pack-destination "${cacheDir}"`], {
    cwd: cacheDir,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10 * 60 * 1000,
  });
  if (r.status !== 0) fail('无法下载 innosetup 包：' + String(r.stderr || r.stdout || '').trim());
  const tgz = fs
    .readdirSync(cacheDir)
    .filter((f) => /^innosetup-.*\.tgz$/.test(f))
    .sort()
    .pop();
  if (!tgz) fail('npm pack 没有产出 innosetup-*.tgz');
  const extractDir = path.join(cacheDir, 'innosetup-extract');
  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.mkdirSync(extractDir, { recursive: true });
  const tar = spawnSync('tar', ['-xf', path.join(cacheDir, tgz), '-C', extractDir], { windowsHide: true, encoding: 'utf8' });
  if (tar.status !== 0) fail('解压 innosetup 包失败：' + String(tar.stderr || '').trim());
  const dest = path.join(cacheDir, 'innosetup');
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(path.join(extractDir, 'package', 'bin'), dest, { recursive: true });
  const iscc = path.join(dest, 'ISCC.exe');
  if (!fs.existsSync(iscc)) fail('innosetup 包里没有 ISCC.exe');
  console.log('[installer] 已准备便携编译器：' + iscc);
  return iscc;
}

function main() {
  const stage = resolveStageDir();
  if (!stage) fail('未找到打包产物：先运行 npm run pack（release\\stage\\Sansan-win32-x64）');
  if (!fs.existsSync(path.join(stage, 'Sansan.exe'))) fail('打包产物缺少 Sansan.exe：' + stage);
  if (!fs.existsSync(path.join(stage, 'bin', 'sansan.cmd'))) console.warn('[installer] warning: stage 里没有 bin\\sansan.cmd（CLI 不会随安装包分发）');
  fs.mkdirSync(installerDir, { recursive: true });
  const iscc = ensureIscc();
  const iss = path.join(root, 'build', 'installer', 'sansan.iss');
  const args = [
    `/DAppVersion=${pkg.version}`,
    `/DStageDir=${stage}`,
    `/DOutputDir=${installerDir}`,
    `/DIconFile=${path.join(root, 'assets', 'icon.ico')}`,
    '/Qp',
    iss,
  ];
  console.log(`[installer] ISCC: ${iscc}`);
  console.log(`[installer] stage: ${stage}`);
  console.log(`[installer] version: ${pkg.version}`);
  const t0 = Date.now();
  const r = spawnSync(iscc, args, { cwd: path.dirname(iss), encoding: 'utf8', windowsHide: true, timeout: 90 * 60 * 1000 });
  if (r.status !== 0) {
    console.error(String(r.stdout || ''));
    console.error(String(r.stderr || ''));
    fail('ISCC 编译失败，退出码 ' + r.status);
  }
  const out = path.join(installerDir, `Sansan-Setup-${pkg.version}.exe`);
  if (!fs.existsSync(out)) fail('ISCC 成功但没有产出安装器：' + out);
  const size = fs.statSync(out).size;
  console.log(`[installer] done: ${out} (${(size / (1024 * 1024)).toFixed(1)} MB, ${((Date.now() - t0) / 1000).toFixed(0)}s)`);
}

main();
