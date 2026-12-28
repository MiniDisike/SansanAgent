'use strict';

/*
 * 右侧功能轨 · 已连接 Agent 小电子屏：
 * - 平时隐藏，有 Agent 连接（在线）后出现在「设置」下方；连多少个显示多少个；
 * - 把在线 Agent 匹配到本机软件，取本地图标，渲染成点阵 LED（红绿灯式圆点像素）显示；
 *   只在内存画布里重绘，不修改、不覆盖原始图标文件；
 * - 屏幕背景/描边/灯色全部随主题变量变化；
 * - 点击图标激活/启动对应软件自己的窗口；找不到本机窗口时退回「其它 AI」抽屉；
 * - 右键图标可关闭该连接（令牌立即失效，自动阻断当前接入）。
 */
(function () {
  const SC = window.SansanConsole;
  const $ = SC.$;
  const api = SC.api;
  const desk = window.sansanDesktop || null;
  const GRID = 12; // 12×12 点阵
  const CSS_SIZE = 30; // 显示尺寸（CSS px）
  const PALETTE = ['#2c8a68', '#3768c8', '#b5832c', '#cf5440', '#7a5fc4', '#2c7f8a'];

  const S = {
    enabled: !!(desk && desk.agentApps && desk.wb && desk.otherAi && desk.otherAi.close),
    resolved: new Map(), // peerId -> { key, pending, app, pixel }
    busy: new Set(),
    identCache: new Map(),
    timer: 0,
    seq: 0,
    binded: false,
    menuPeer: '',
  };

  function onlinePeers() {
    const h = SC.store && SC.store.hub;
    return ((h && h.peers) || []).filter((p) => p && p.online);
  }

  function hintOf(p) {
    return {
      id: p.id || '',
      name: p.name || '',
      windowName: p.windowName || '',
      toolName: p.toolName || '',
      kind: p.kind || '',
      rawKind: p.rawKind || '',
      rawToolName: p.rawToolName || '',
      appHint: p.appHint || '',
      group: p.group || '',
      agentKey: p.agentKey || '',
    };
  }

  function hintKey(p) {
    return [p.name, p.windowName, p.toolName, p.kind, p.rawKind, p.rawToolName, p.appHint, p.agentKey].map((v) => String(v || '')).join('\u0001');
  }

  function hashOf(text) {
    let h = 2166136261;
    const s = String(text || '');
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function canvasSize() {
    const dpr = Math.min(3, Math.max(1, Number(window.devicePixelRatio) || 1));
    return Math.round(CSS_SIZE * dpr);
  }

  function clampByte(v) {
    const n = Math.round(Number(v) || 0);
    return n < 0 ? 0 : n > 255 ? 255 : n;
  }

  /** 把图标的一个像素点变成 LED 点阵里的一颗亮灯颜色（保留色相，太暗/太亮时提亮/压暗以适配浅深主题）。 */
  function ledColor(r, g, b, a) {
    if (a < 46) return '';
    let rr = Number(r) || 0;
    let gg = Number(g) || 0;
    let bb = Number(b) || 0;
    const lum = 0.299 * rr + 0.587 * gg + 0.114 * bb;
    if (lum < 100) {
      const t = ((100 - lum) / 100) * 0.44;
      rr += (255 - rr) * t;
      gg += (255 - gg) * t;
      bb += (255 - bb) * t;
    } else if (lum > 205) {
      const t = ((lum - 205) / 50) * 0.2;
      rr *= 1 - t;
      gg *= 1 - t;
      bb *= 1 - t;
    }
    const avg = (rr + gg + bb) / 3;
    const sat = 1.14;
    rr = clampByte(avg + (rr - avg) * sat);
    gg = clampByte(avg + (gg - avg) * sat);
    bb = clampByte(avg + (bb - avg) * sat);
    const alpha = Math.min(1, 0.62 + (a / 255) * 0.38);
    return 'rgba(' + rr + ',' + gg + ',' + bb + ',' + alpha.toFixed(3) + ')';
  }

  /** 画一整块点阵屏：所有格子先画「熄灭的暗点」，有颜色的格子再点亮成圆点 LED。 */
  function drawLedGrid(ctx, size, colorAt) {
    const cell = size / GRID;
    const offR = cell * 0.3;
    const onR = cell * 0.355;
    for (let y = 0; y < GRID; y += 1) {
      for (let x = 0; x < GRID; x += 1) {
        const cx = (x + 0.5) * cell;
        const cy = (y + 0.5) * cell;
        ctx.beginPath();
        ctx.arc(cx, cy, offR, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(128,136,132,0.17)';
        ctx.fill();
        const col = colorAt(x, y);
        if (!col) continue;
        ctx.beginPath();
        ctx.arc(cx, cy, onR, 0, Math.PI * 2);
        ctx.fillStyle = col;
        ctx.fill();
      }
    }
  }

  /** 未匹配到本机软件时的点阵头像：对称点阵图案（只在内存画布生成，不写盘）。 */
  function identicon(seed) {
    const key = String(seed || 'agent');
    if (S.identCache.has(key)) return S.identCache.get(key);
    let url = '';
    try {
      const size = canvasSize();
      const c = document.createElement('canvas');
      c.width = size;
      c.height = size;
      const ctx = c.getContext('2d');
      if (ctx) {
        const h0 = hashOf(key);
        const color = PALETTE[h0 % PALETTE.length];
        let h = h0;
        const lit = new Set();
        for (let row = 0; row < 8; row += 1) {
          for (let col = 0; col < 4; col += 1) {
            h ^= h << 13;
            h ^= h >>> 17;
            h ^= h << 5;
            if (((h >>> 0) & 3) === 0) continue;
            const x = 2 + col;
            const y = 2 + row;
            lit.add(x + ',' + y);
            lit.add((GRID - 1 - x) + ',' + y);
          }
        }
        if (!lit.size) {
          lit.add('5,5');
          lit.add('6,5');
          lit.add('5,6');
          lit.add('6,6');
        }
        drawLedGrid(ctx, size, (x, y) => (lit.has(x + ',' + y) ? color : ''));
        url = c.toDataURL('image/png');
      }
    } catch (_) {
      url = '';
    }
    S.identCache.set(key, url);
    return url;
  }

  function loadImage(url) {
    return new Promise((resolve) => {
      if (!url || typeof Image !== 'function') return resolve(null);
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = url;
    });
  }

  /** 把本地软件图标降采样成 12×12 颜色格，再画成点阵 LED 圆点（只在内存画布处理，原图标文件不动）。 */
  async function pixelize(url) {
    if (!url) return '';
    const img = await loadImage(url);
    if (!img || !img.naturalWidth || !img.naturalHeight) return '';
    try {
      const small = document.createElement('canvas');
      small.width = GRID;
      small.height = GRID;
      const sctx = small.getContext('2d', { willReadFrequently: true });
      if (!sctx) return '';
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      const side = Math.min(w, h);
      const sx = Math.floor((w - side) / 2);
      const sy = Math.floor((h - side) / 2);
      sctx.imageSmoothingEnabled = true;
      sctx.imageSmoothingQuality = 'high';
      sctx.drawImage(img, sx, sy, side, side, 0, 0, GRID, GRID);
      const data = sctx.getImageData(0, 0, GRID, GRID).data;
      const size = canvasSize();
      const out = document.createElement('canvas');
      out.width = size;
      out.height = size;
      const ctx = out.getContext('2d');
      if (!ctx) return '';
      drawLedGrid(ctx, size, (x, y) => {
        const i = (y * GRID + x) * 4;
        return ledColor(data[i], data[i + 1], data[i + 2], data[i + 3]);
      });
      return out.toDataURL('image/png');
    } catch (_) {
      return '';
    }
  }

  function tooltipOf(p, rec) {
    const app = rec && rec.app ? rec.app : null;
    const appName = app && app.appName ? String(app.appName) : '';
    const label = appName || p.toolName || p.name || 'Agent';
    const peerName = String(p.windowName || p.name || '').trim();
    if (String(p.kind || '').toLowerCase() === 'sansan') {
      return '打开 ' + (p.windowName || p.name || label);
    }
    if (app && app.running) return '点击激活 ' + (appName || label) + ' 窗口' + (peerName ? ' · ' + peerName : '');
    if (app) return '点击启动 ' + (appName || label) + (peerName && peerName !== appName ? ' · ' + peerName : '');
    if (rec && rec.pending) return '正在识别本机软件：' + label;
    return '在其它 AI 抽屉中打开 ' + (peerName || label);
  }

  function renderDock(peers) {
    const box = $('#railAgents');
    const list = $('#railAgentsList');
    const nEl = $('#railAgentsN');
    if (!box || !list || !nEl) return;
    if (!S.enabled || !peers.length) {
      box.hidden = true;
      if (S.menuPeer) closeMenu();
      return;
    }
    if (S.menuPeer && !peers.some((p) => p.id === S.menuPeer)) closeMenu();
    box.hidden = false;
    nEl.textContent = String(peers.length);
    const keepScroll = list.scrollTop;
    list.innerHTML = peers.map((p) => {
      const rec = S.resolved.get(p.id) || {};
      const app = rec.app || null;
      const appName = app && app.appName ? String(app.appName) : '';
      const label = appName || p.toolName || p.name || 'Agent';
      const icon = rec.pixel || identicon(label + '|' + (p.id || ''));
      const tip = tooltipOf(p, rec);
      const busy = S.busy.has(p.id);
      return (
        '<button type="button" class="ra-btn' + (busy ? ' busy' : '') + '" data-ra-peer="' + SC.esc(p.id) + '" title="' + SC.esc(tip) + '" aria-label="' + SC.esc(tip) + '">' +
        '<img alt="" draggable="false" src="' + icon + '">' +
        '<i class="ra-led"></i>' +
        '</button>'
      );
    }).join('');
    list.scrollTop = keepScroll;
  }

  function refresh() {
    S.timer = 0;
    const peers = onlinePeers();
    if (!S.enabled || !peers.length) {
      renderDock([]);
      return;
    }
    const targets = [];
    for (const p of peers) {
      const hk = hintKey(p);
      const cur = S.resolved.get(p.id);
      if (!cur || cur.key !== hk || cur.pending) {
        targets.push(p);
        S.resolved.set(p.id, { key: hk, pending: true, app: null, pixel: '' });
      }
    }
    renderDock(peers);
    if (!targets.length) return;
    const seq = ++S.seq;
    const hints = targets.map(hintOf);
    Promise.resolve()
      .then(() => api.agentApps.resolve(hints))
      .then(async (res) => {
        const apps = res && Array.isArray(res.apps) ? res.apps : [];
        const byId = new Map(apps.map((a) => [String((a && a.id) || ''), a]));
        const done = [];
        for (const p of targets) {
          const hit = byId.get(String(p.id)) || null;
          let pixel = '';
          if (hit && hit.icon) pixel = await pixelize(hit.icon);
          done.push([p.id, { key: hintKey(p), pending: false, app: hit, pixel }]);
        }
        if (seq !== S.seq) return;
        for (const [id, rec] of done) S.resolved.set(id, rec);
        if (S.resolved.size > 192) {
          const live = new Set(onlinePeers().map((p) => p.id));
          for (const id of Array.from(S.resolved.keys())) if (!live.has(id)) S.resolved.delete(id);
        }
        renderDock(onlinePeers());
      })
      .catch(() => {
        if (seq !== S.seq) return;
        for (const p of targets) {
          const cur = S.resolved.get(p.id);
          if (cur && cur.pending) S.resolved.set(p.id, { key: hintKey(p), pending: false, app: null, pixel: '' });
        }
        renderDock(onlinePeers());
      });
  }

  function scheduleRefresh() {
    if (S.timer) return;
    S.timer = setTimeout(refresh, 60);
  }

  /* ── 右键菜单：关闭连接（阻断当前接入）────────────────── */

  function ensureMenu() {
    let el = $('#raMenu');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'raMenu';
    el.className = 'ra-menu';
    el.setAttribute('role', 'menu');
    document.body.appendChild(el);
    el.addEventListener('click', onMenuClick);
    return el;
  }

  function closeMenu() {
    S.menuPeer = '';
    const el = $('#raMenu');
    if (el) el.classList.remove('show');
  }

  function openMenu(peerId, x, y) {
    const p = onlinePeers().find((item) => item.id === peerId);
    if (!p) return;
    const el = ensureMenu();
    S.menuPeer = peerId;
    const name = p.windowName || p.name || 'Agent';
    const rec = S.resolved.get(peerId);
    const appName = rec && rec.app && rec.app.appName ? String(rec.app.appName) : '';
    el.innerHTML =
      '<div class="ra-menu-h" title="' + SC.esc(appName ? appName + ' · ' + name : name) + '">' +
      '<span>' + SC.esc(name) + '</span>' + (appName ? '<em>' + SC.esc(appName) + '</em>' : '') +
      '</div>' +
      '<button type="button" class="ra-menu-x" data-ra-close="1" role="menuitem">' + SC.ic('power') + '<span>关闭连接（阻断当前接入）</span></button>';
    const rect = el.getBoundingClientRect();
    const W = rect.width || 188;
    const H = rect.height || 74;
    const left = Math.min(Math.max(8, Number(x) || 0), Math.max(8, window.innerWidth - W - 8));
    const top = Math.min(Math.max(8, Number(y) || 0), Math.max(8, window.innerHeight - H - 8));
    el.style.left = Math.round(left) + 'px';
    el.style.top = Math.round(top) + 'px';
    el.classList.add('show');
  }

  async function closeConnection(id) {
    if (!id || S.busy.has(id)) return;
    const p = onlinePeers().find((item) => item.id === id);
    const label = (p && (p.windowName || p.name)) || 'Agent';
    S.busy.add(id);
    renderDock(onlinePeers());
    let res = null;
    try {
      res = await api.otherAi.close(id);
    } catch (err) {
      res = { ok: false, error: (err && err.message) || String(err) };
    }
    S.busy.delete(id);
    if (res && res.ok === false) {
      renderDock(onlinePeers());
      SC.toast('关闭连接失败：' + (res.error || '未知错误'), 'x');
      return;
    }
    try {
      if (SC.store && typeof SC.store.refreshHub === 'function') await SC.store.refreshHub();
    } catch (_) { /* 由 hub 事件兜底刷新 */ }
    renderDock(onlinePeers());
    SC.toast('已关闭连接：' + label + '（当前接入已阻断）', 'check');
  }

  async function onMenuClick(e) {
    const btn = e.target && e.target.closest ? e.target.closest('[data-ra-close]') : null;
    if (!btn) return;
    const id = S.menuPeer;
    closeMenu();
    await closeConnection(id);
  }

  function onListContext(e) {
    const btn = e.target && e.target.closest ? e.target.closest('.ra-btn') : null;
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    openMenu(btn.dataset.raPeer || '', e.clientX, e.clientY);
  }

  /* ── 点击图标：打开对应软件窗口 / 其它 AI 抽屉 ─────────── */

  async function onListClick(e) {
    const btn = e.target && e.target.closest ? e.target.closest('.ra-btn') : null;
    if (!btn) return;
    const id = btn.dataset.raPeer;
    if (!id || S.busy.has(id)) return;
    const p = onlinePeers().find((x) => x.id === id);
    if (!p) return;

    // Sansan 雇员：窗口就在本软件里，直接打开该窗口的对话 / 操作面板。
    if (String(p.kind || '').toLowerCase() === 'sansan') {
      if (SC.sidebar && typeof SC.sidebar.openPeerChat === 'function') SC.sidebar.openPeerChat(id);
      else if (SC.sidebar && typeof SC.sidebar.onWindowClick === 'function') SC.sidebar.onWindowClick(id);
      SC.toast('已打开 ' + (p.windowName || p.name || '窗口'), 'check');
      return;
    }

    S.busy.add(id);
    renderDock(onlinePeers());
    let res = null;
    try {
      res = await api.agentApps.open(hintOf(p));
    } catch (_) {
      res = null;
    }
    S.busy.delete(id);
    if (res && res.ok) {
      const rec = S.resolved.get(id);
      const appName = res.appName || (rec && rec.app && rec.app.appName) || p.toolName || p.name || 'Agent';
      if (rec && rec.app) rec.app = Object.assign({}, rec.app, { appName });
      renderDock(onlinePeers());
      SC.toast((res.action === 'launched' ? '已启动 ' : '已切换到 ') + appName + ' 窗口', 'check');
      return;
    }
    renderDock(onlinePeers());
    // 没匹配到本机软件窗口：退回「其它 AI」抽屉，直接打开这个 Agent 的对话 / 操作入口。
    if (SC.otherAi && typeof SC.otherAi.openPeer === 'function') {
      SC.otherAi.openPeer(id);
      SC.toast('未找到本机软件窗口，已在其它 AI 抽屉打开 ' + (p.windowName || p.name || 'Agent'));
    } else {
      SC.toast('未找到 ' + (p.name || 'Agent') + ' 的本地窗口', 'x');
    }
  }

  function init() {
    if (S.binded) return;
    S.binded = true;
    const list = $('#railAgentsList');
    if (!list) return;
    list.addEventListener('click', onListClick);
    list.addEventListener('contextmenu', onListContext);
    document.addEventListener('click', (e) => {
      const m = $('#raMenu');
      if (!m || !m.classList.contains('show')) return;
      if (e.target && e.target.closest && e.target.closest('#raMenu')) return;
      closeMenu();
    });
    document.addEventListener('contextmenu', (e) => {
      const m = $('#raMenu');
      if (!m || !m.classList.contains('show')) return;
      if (e.target && e.target.closest && (e.target.closest('#raMenu') || e.target.closest('#railAgents'))) return;
      closeMenu();
    });
    SC.overlay.add({
      id: 'rail-agent-menu',
      z: 96,
      isOpen: () => {
        const m = $('#raMenu');
        return !!(m && m.classList.contains('show'));
      },
      close: closeMenu,
    });
    SC.on('hub', scheduleRefresh);
    SC.on('hub-event', (ev) => {
      if (!ev) return;
      if (ev.type === 'changed' || ev.type === 'collab') scheduleRefresh();
    });
    if (!S.enabled) {
      renderDock([]);
      return;
    }
    if (SC.store && SC.store.hub) scheduleRefresh();
    else if (SC.store && typeof SC.store.refreshHub === 'function') {
      Promise.resolve(SC.store.refreshHub()).then(scheduleRefresh).catch(() => {});
    }
  }

  SC.agentDock = {
    init,
    refresh: scheduleRefresh,
    _pixelize: pixelize,
    _identicon: identicon,
    _closeMenu: closeMenu,
    _grid: GRID,
  };
})();
