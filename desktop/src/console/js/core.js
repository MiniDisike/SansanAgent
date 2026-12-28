'use strict';

/* Sansan 总调度台 · 核心：工具、事件总线、主题 */
(function () {
  const SC = (window.SansanConsole = window.SansanConsole || {});

  SC.version = '0.7.0';
  SC.$ = (s, r) => (r || document).querySelector(s);
  SC.$$ = (s, r) => Array.prototype.slice.call((r || document).querySelectorAll(s));

  SC.esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  SC.ic = (name, cls) => '<svg class="' + (cls || 'i s') + '"><use href="#' + name + '"/></svg>';

  SC.el = (tag, attrs, html) => {
    const node = document.createElement(tag);
    Object.entries(attrs || {}).forEach(([k, v]) => {
      if (k === 'class') node.className = v;
      else if (k === 'dataset') Object.assign(node.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else if (v != null) node.setAttribute(k, v);
    });
    if (html != null) node.innerHTML = html;
    return node;
  };

  SC.clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
  SC.pad2 = (n) => String(n).padStart(2, '0');
  SC.uid = (p) => (p || 'id') + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
  SC.debounce = (fn, ms) => {
    let t = 0;
    return function (...args) {
      clearTimeout(t);
      t = setTimeout(() => fn.apply(this, args), ms);
    };
  };

  SC.fmtTime = (iso) => {
    if (!iso) return '--:--';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return SC.pad2(d.getHours()) + ':' + SC.pad2(d.getMinutes());
  };
  SC.fmtStamp = (iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return SC.pad2(d.getMonth() + 1) + '-' + SC.pad2(d.getDate()) + ' ' + SC.pad2(d.getHours()) + ':' + SC.pad2(d.getMinutes());
  };
  SC.fmtBytes = (n) => {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  };
  SC.fmtCount = (n) => {
    n = Number(n) || 0;
    if (n >= 1e6) return (n / 1e6).toFixed(1) + 'm';
    if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
    return String(n);
  };
  SC.relTime = (iso) => {
    if (!iso) return '';
    const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
    if (!Number.isFinite(s)) return '';
    if (s < 10) return '现在';
    if (s < 60) return s + 's';
    if (s < 3600) return Math.floor(s / 60) + 'm';
    if (s < 86400) return Math.floor(s / 3600) + 'h';
    return Math.floor(s / 86400) + 'd';
  };

  /* 事件总线 */
  const handlers = new Map();
  SC.on = (name, fn) => {
    if (!handlers.has(name)) handlers.set(name, new Set());
    handlers.get(name).add(fn);
    return () => handlers.get(name) && handlers.get(name).delete(fn);
  };
  SC.emit = (name, payload) => {
    (handlers.get(name) || []).forEach((fn) => {
      try { fn(payload); } catch (err) { console.error('[console] event', name, err); }
    });
  };
  SC.bus = { on: SC.on, emit: SC.emit };

  /* 浮层栈：Esc 一次只关最上层（一个取消手势只做一件事）。
   * 各模块在 init 时登记 {id, z, isOpen, close}；z 越大越靠上。
   * shell.init 最先注册 keydown，因此分发器先于各模块自己的 Esc 兜底执行。 */
  const overlays = [];
  SC.overlay = {
    add(entry) {
      if (!entry || typeof entry.isOpen !== 'function' || typeof entry.close !== 'function') return () => {};
      const id = entry.id || SC.uid('ov');
      // 同 id 重复登记视为更新，避免浮层每次打开都叠一层
      for (let i = overlays.length - 1; i >= 0; i -= 1) if (overlays[i].id === id) overlays.splice(i, 1);
      const item = { id, z: Number(entry.z) || 0, isOpen: entry.isOpen, close: entry.close };
      overlays.push(item);
      overlays.sort((a, b) => b.z - a.z);
      return () => {
        const i = overlays.indexOf(item);
        if (i >= 0) overlays.splice(i, 1);
      };
    },
    list() {
      return overlays.slice();
    },
    top() {
      for (const o of overlays) {
        try {
          if (o.isOpen()) return o;
        } catch (_) {
          /* 单个浮层查询失败不影响其它 */
        }
      }
      return null;
    },
    closeTop() {
      const t = SC.overlay.top();
      if (!t) return false;
      try {
        t.close();
      } catch (err) {
        console.error('[console] overlay close', t.id, err);
      }
      return true;
    },
  };

  /* 主题 */
  const THEMES = ['light', 'iron', 'postal', 'dark'];
  const THEME_KEY = 'sansan-ui-theme';
  const DARK = new Set(['iron', 'postal', 'dark']);
  const themeApi = {
    THEMES,
    current: 'light',
    isDark: () => DARK.has(themeApi.current),
    apply(theme, persist) {
      if (!THEMES.includes(theme)) theme = 'light';
      themeApi.current = theme;
      const root = document.documentElement;
      root.classList.add('theme-switch');
      root.setAttribute('data-theme', theme);
      root.classList.toggle('dk', DARK.has(theme));
      void root.offsetWidth;
      clearTimeout(themeApi._switchT);
      themeApi._switchT = setTimeout(() => root.classList.remove('theme-switch'), 80);
      if (persist !== false) { try { localStorage.setItem(THEME_KEY, theme); } catch (_) {} }
      const desk = window.sansanDesktop;
      if (desk && typeof desk.setTheme === 'function') {
        Promise.resolve(desk.setTheme(theme)).catch(() => {});
      }
      SC.emit('theme', theme);
    },
    restore() {
      let saved = '';
      try { saved = localStorage.getItem(THEME_KEY) || ''; } catch (_) {}
      themeApi.apply(THEMES.includes(saved) ? saved : 'light', false);
    },
  };
  SC.theme = themeApi;

  /* 外圈包边：可在设置里去掉 */
  const RING_KEY = 'sansan-console-ring';
  const ring = {
    enabled: true,
    set(on, persist) {
      ring.enabled = !!on;
      document.documentElement.classList.toggle('ring-off', !ring.enabled);
      if (persist !== false) { try { localStorage.setItem(RING_KEY, ring.enabled ? '1' : '0'); } catch (_) {} }
      SC.emit('ring', ring.enabled);
    },
    init() {
      let v = '1';
      try { v = localStorage.getItem(RING_KEY) || '1'; } catch (_) {}
      ring.set(v !== '0', false);
    },
  };
  SC.ring = ring;

  /* 提示 */
  SC.toast = (text, icon) => {
    const box = SC.$('#toast');
    if (!box) return;
    box.innerHTML = (icon ? SC.ic(icon) : '') + SC.esc(text);
    box.classList.add('show');
    clearTimeout(SC.toast._t);
    SC.toast._t = setTimeout(() => box.classList.remove('show'), 1800);
  };

  SC.copy = async (text) => {
    try { await navigator.clipboard.writeText(String(text)); return true; } catch (_) { return false; }
  };
})();
