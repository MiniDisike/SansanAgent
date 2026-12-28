/*
 * 打包后翻转 Electron Fuses（只在 pack 末尾或手动 --check 时运行）。
 * 用法：
 *   node scripts/apply-fuses.mjs <exe 或应用目录>
 *   node scripts/apply-fuses.mjs --check <exe>
 *
 * 与墨刻一致的安全加固：
 * - RunAsNode = false
 * - EnableNodeOptionsEnvironmentVariable = false
 * - EnableNodeCliInspectArguments = false
 * - EnableCookieEncryption = true
 * - EnableEmbeddedAsarIntegrityValidation = true
 * - OnlyLoadAppFromAsar = true
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { flipFuses, getCurrentFuseWire, FuseVersion, FuseV1Options } from '@electron/fuses';

function resolveExe(target) {
  const resolved = path.resolve(target);
  if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) return resolved;
  if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
    const candidates = fs.readdirSync(resolved).filter((name) => name.toLowerCase().endsWith('.exe'));
    const preferred = candidates.find((name) => !/electron\.exe$/i.test(name)) || candidates[0];
    if (preferred) return path.join(resolved, preferred);
  }
  throw new Error(`找不到应用可执行文件：${target}`);
}

export async function applyFuses(target) {
  const exe = resolveExe(target);
  await flipFuses(exe, {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
  });
  return exe;
}

async function main() {
  const args = process.argv.slice(2);
  const checkOnly = args.includes('--check');
  const target = args.find((arg) => !arg.startsWith('--'));
  if (!target) {
    console.error('用法：node scripts/apply-fuses.mjs [--check] <exe 或应用目录>');
    process.exit(1);
  }
  const exe = resolveExe(target);
  if (checkOnly) {
    const wire = await getCurrentFuseWire(exe);
    const out = {};
    for (const [name, index] of Object.entries(FuseV1Options)) {
      out[name] = wire[index];
    }
    console.log(JSON.stringify({ exe, fuses: out }, null, 2));
    return;
  }
  const done = await applyFuses(exe);
  console.log(`fuses applied: ${done}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[apply-fuses]', err && err.message ? err.message : err);
    process.exit(1);
  });
}
