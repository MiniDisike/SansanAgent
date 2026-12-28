'use strict';

/*
 * 窗口几何状态：记住上次尺寸 / 位置 / 最大化，下次启动按同一份几何开窗。
 * 只负责读写与校验（不碰 BrowserWindow），主进程负责在事件里调用保存。
 */

const fs = require('fs');
const path = require('path');

function createWindowState(options) {
  const o = options || {};
  const file = o.file;
  const minWidth = Number(o.minWidth) || 1080;
  const minHeight = Number(o.minHeight) || 640;
  const fallback = Object.assign({ width: 1440, height: 920 }, o.fallback || {});

  function load() {
    try {
      const s = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!s || typeof s !== 'object') return null;
      const width = Number(s.width);
      const height = Number(s.height);
      if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
      if (width < minWidth || height < minHeight) return null;
      return {
        x: Number.isFinite(s.x) ? s.x : null,
        y: Number.isFinite(s.y) ? s.y : null,
        width: Math.round(width),
        height: Math.round(height),
        maximized: !!s.maximized,
      };
    } catch (_) {
      return null;
    }
  }

  // 记录的几何必须仍落在某块屏幕的工作区内，否则回到默认（换显示器 / 拔屏的常规处理）。
  function defaultDisplays() {
    const { screen } = require('electron');
    return screen.getAllDisplays();
  }
  const displays = typeof o.displays === 'function' ? o.displays : defaultDisplays;

  function onScreen(b) {
    if (!b || b.x == null || b.y == null) return true;
    try {
      return displays().some((d) => {
        const a = d.workArea;
        const overlapX = Math.min(b.x + b.width, a.x + a.width) - Math.max(b.x, a.x);
        const overlapY = Math.min(b.y + b.height, a.y + a.height) - Math.max(b.y, a.y);
        return overlapX >= 80 && overlapY >= 48;
      });
    } catch (_) {
      return true;
    }
  }

  function pick() {
    const saved = load();
    if (!saved || !onScreen(saved)) {
      const geom = Object.assign({}, fallback);
      if (geom.x == null || geom.y == null) {
        delete geom.x;
        delete geom.y;
      }
      return { geom, saved: null };
    }
    const geom = { x: saved.x, y: saved.y, width: saved.width, height: saved.height };
    if (geom.x == null || geom.y == null) {
      delete geom.x;
      delete geom.y;
    }
    return { geom, saved };
  }

  function save(bounds, maximized) {
    if (!bounds || !file) return false;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(
        tmp,
        JSON.stringify({ x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, maximized: !!maximized }),
        'utf8',
      );
      fs.renameSync(tmp, file);
      return true;
    } catch (_) {
      return false;
    }
  }

  return { load, pick, save, file };
}

module.exports = { createWindowState };
