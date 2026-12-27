'use strict';

const SLASH = ['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'mts', 'cts', 'c', 'h', 'cc', 'cpp', 'hpp', 'cxx', 'cs', 'java', 'kt', 'kts', 'go', 'rs', 'swift', 'scala', 'dart', 'php', 'groovy', 'gradle', 'jsonc', 'zig', 'v', 'sol', 'proto', 'glsl', 'hlsl', 'shader', 'scss', 'less'];
const HASH = ['py', 'pyw', 'sh', 'bash', 'zsh', 'rb', 'pl', 'yml', 'yaml', 'toml', 'ini', 'conf', 'cfg', 'ps1', 'psm1', 'r', 'cmake', 'mk', 'dockerfile', 'nim', 'ex', 'exs', 'jl', 'tf', 'env', 'gitignore'];
const DASH = ['sql', 'lua', 'hs', 'elm', 'ada'];
const CSS = ['css'];
const MARKUP = ['html', 'htm', 'xml', 'svg', 'md', 'markdown', 'vue', 'svelte', 'xaml', 'csproj', 'plist'];

const FAMILY = new Map();
for (const e of SLASH) FAMILY.set(e, 'slash');
for (const e of HASH) FAMILY.set(e, 'hash');
for (const e of DASH) FAMILY.set(e, 'dash');
for (const e of CSS) FAMILY.set(e, 'css');
for (const e of MARKUP) FAMILY.set(e, 'markup');

const SYNTAX = {
  slash: { line: '//', block: ['/*', '*/'], strings: ['"', "'", '`'] },
  hash: { line: '#', block: null, strings: ['"', "'"] },
  dash: { line: '--', block: null, strings: ['"', "'"] },
  css: { line: null, block: ['/*', '*/'], strings: ['"', "'"] },
  markup: { line: null, block: ['<!--', '-->'], strings: [] },
};

function extOf(file) {
  const base = String(file || '').replace(/\\/g, '/').split('/').pop().toLowerCase();
  if (base === 'dockerfile') return 'dockerfile';
  if (base === 'makefile') return 'mk';
  if (base.startsWith('.') && base.indexOf('.', 1) < 0) return base.slice(1);
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(i + 1) : '';
}

function familyOf(file) {
  return FAMILY.get(extOf(file)) || null;
}

function syntaxOf(file) {
  const f = familyOf(file);
  return f ? SYNTAX[f] : null;
}

function markerShell(file) {
  const f = familyOf(file) || 'slash';
  if (f === 'css') return { open: '/*', close: '*/' };
  if (f === 'markup') return { open: '<!--', close: '-->' };
  if (f === 'hash') return { open: '#', close: '' };
  if (f === 'dash') return { open: '--', close: '' };
  return { open: '//', close: '' };
}

module.exports = { extOf, familyOf, syntaxOf, markerShell };
