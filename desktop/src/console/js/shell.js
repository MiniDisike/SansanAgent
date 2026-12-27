'use strict';

/* Sansan 总调度台 · 外壳：页面路由、主题、仪表灯、状态栏、指令面板 */
(function () {
  const SC = window.SansanConsole;
  const api = SC.api;
  const $ = SC.$;
  const $$ = SC.$$;
  const VIEWS = ['overview', 'dispatch', 'plugins', 'collab', 'archive'];
  const writing = new Map();

  const shell = {
    view: 'dispatch',

    init() {
      SC.ring.init();
      SC.theme.restore();
      SC.on('theme', () => shell.syncTheme());
      shell.syncTheme();

      $$('#views button').forEach((b) => b.addEventListener('click', () => shell.go(b.dataset.v)));
      const hash = (location.hash || '').replace('#', '');
      if (VIEWS.includes(hash)) shell.go(hash, false);

      const wMin = $('#wMin'), wMax = $('#wMax'), wX = $('#wX');
      if (wMin) wMin.addEventListener('click', () => api.win('minimize'));
      if (wMax) wMax.addEventListener('click', () => shell.toggleMaximize());
      if (wX) wX.addEventListener('click', () => api.win('close'));
      // 标题栏双击最大化 / 还原（无边框窗口的常规操作）
      const tb = $('.titlebar');
      if (tb) tb.addEventListener('dblclick', (e) => {
        if (e.target.closest('button, .seg, .lamps, .wctl, input')) return;
        shell.toggleMaximize();
      });
      shell.syncWinState(true);
      if (api.desk && typeof api.desk.onWinState === 'function') api.desk.onWinState((snap) => shell.applyWinState(snap && snap.maximized));

      const wsBtn = $('#wsBtn');
      if (wsBtn) wsBtn.addEventListener('click', (e) => { e.stopPropagation(); shell.toggleWsPop(); });

      const cmdk = $('#cmdk');
      if (cmdk) cmdk.addEventListener('click', () => shell.openPalette());
      document.addEventListener('keydown', (e) => {
        const k = String(e.key || '').toLowerCase();
        if ((e.ctrlKey || e.metaKey) && !e.altKey && k === 'k') { e.preventDefault(); shell.openPalette(); return; }
        // Ctrl+1..5 切换页面、Ctrl+, 打开设置：一个动作一个家，与面板入口同一份实现
        if ((e.ctrlKey || e.metaKey) && !e.altKey && /^[1-5]$/.test(k) && !e.shiftKey) {
          e.preventDefault();
          shell.go(VIEWS[Number(k) - 1]);
          return;
        }
        if ((e.ctrlKey || e.metaKey) && k === ',') { e.preventDefault(); SC.emit('open-settings'); return; }
        if (e.key === 'Escape') {
          // 一次只关最上层浮层；没人认领时才落到旧的兜底逻辑
          if (SC.overlay.closeTop()) {
            e.preventDefault();
            e.stopImmediatePropagation();
          } else shell.closePalette();
        }
      });

      SC.overlay.add({ id: 'palette', z: 98, isOpen: () => { const p = $('#cmdkPop'); return !!(p && p.classList.contains('show')); }, close: () => shell.closePalette() });
      SC.overlay.add({ id: 'ws-pop', z: 40, isOpen: () => { const p = $('#wsPop'); return !!(p && p.classList.contains('show')); }, close: () => $('#wsPop')?.classList.remove('show') });

      document.addEventListener('click', (e) => {
        if (!e.target.closest('#wsPop') && !e.target.closest('#wsBtn')) $('#wsPop')?.classList.remove('show');
        if (!e.target.closest('#setPop') && !e.target.closest('[data-rail="set"]')) $('#setPop')?.classList.remove('show');
      });

      $$('[data-th]').forEach((b) => b.addEventListener('click', () => SC.theme.apply(b.dataset.th)));

      SC.on('wb', (d) => shell.onWb(d));
      SC.on('hub', (h) => shell.onHub(h));
      SC.on('gateway', (g) => shell.onGateway(g));
      SC.on('cursor', (c) => shell.onCursor(c));
      SC.on('mode', (m) => shell.onMode(m));
      SC.on('wb-event', (ev) => { if (ev.type === 'activity' && ev.rel) shell.noteWriting(ev.project + '/' + ev.rel, ev.ttl || 8000); });
      SC.on('pending', (n) => shell.setLamps({ pending: n }));
      SC.on('activity-focus', () => shell.go('dispatch'));

      if (SC.mode) SC.mode.init();
      if (api.available) { SC.store.start(); SC.store.refreshAll(); }
      else if (SC.demo && SC.demo.on) shell.seedDemo();

      setInterval(() => {
        const now = Date.now();
        let dirty = false;
        writing.forEach((exp, key) => { if (exp <= now) { writing.delete(key); dirty = true; } });
        if (dirty) shell.setLamps({ writing: writing.size });
      }, 1000);
    },

    go(view, push) {
      if (!VIEWS.includes(view)) view = 'dispatch';
      shell.view = view;
      $$('#views button').forEach((b) => b.classList.toggle('on', b.dataset.v === view));
      $$('.view').forEach((s) => s.classList.toggle('on', s.id === 'v-' + view));
      if (push !== false) { try { history.replaceState(null, '', '#' + view); } catch (_) {} }
      SC.emit('view', view);
    },

    /* 窗口：最大化切换与图标同步（无边框窗口没有系统按钮） */
    toggleMaximize() {
      if (!api.available) { SC.toast('窗口按钮 · maximize'); return; }
      Promise.resolve(api.win('maximize'))
        .then((r) => { if (r && typeof r.maximized === 'boolean') shell.applyWinState(r.maximized); else shell.syncWinState(true); })
        .catch(() => shell.syncWinState(true));
    },

    async syncWinState(query) {
      if (!query) { shell.applyWinState(!!shell._maxed); return; }
      if (!api.available || (SC.demo && SC.demo.on)) return;
      try {
        const r = await api.win('state');
        if (r && typeof r.maximized === 'boolean') shell.applyWinState(r.maximized);
      } catch (_) {
        /* 桥不可用时保持默认图标 */
      }
    },

    applyWinState(maxed) {
      shell._maxed = !!maxed;
      const b = $('#wMax');
      if (!b) return;
      const use = b.querySelector('use');
      if (use) use.setAttribute('href', maxed ? '#unmax' : '#max');
      b.title = maxed ? '还原' : '最大化';
      b.setAttribute('aria-label', maxed ? '还原' : '最大化');
    },

    syncTheme() {
      const cur = SC.theme.current;
      $$('[data-th]').forEach((b) => b.classList.toggle('on', b.dataset.th === cur));
    },

    seedDemo() {
      if (!SC.demo || !SC.demo.on) return;
      const d = SC.demo;
      shell.setLamps({ connected: d.ais.filter((a) => a.on).length, writing: d.FILES.filter((f) => f.s === 'writing').length, pending: 2 });
      shell.setDevDot(true);
      $('#wsName').textContent = 'CoMo 工作区';
      $('#stAgent').innerHTML = '<b>Hermes</b> S1 写入';
      $('#stMode').textContent = '流水线';
    },

    onWb(d) {
      if (!d) return;
      shell.setDevDot(!!d.devMode);
      const active = (d.projects || []).find((p) => p.id === d.active);
      if ($('#wsName')) $('#wsName').textContent = active ? active.name + ' 工作区' : 'Sansan 工作区';
      const wsBtn = $('#wsBtn');
      if (wsBtn) wsBtn.title = active ? active.name + ' 工作区 · ' + (active.root || '') : '切换工作区';
      if (active && $('#projName')) $('#projName').textContent = active.name;
      if (active && $('#projPath')) $('#projPath').textContent = active.root || '';
      const online = (d.agents || []).filter((a) => a.online).length;
      shell.setLamps({ connected: online });
    },

    onHub(h) {
      if (!h) return;
      const all = h.peers || [];
      const toolKey = (p) => String(p.toolName || p.name || p.id || '').toLowerCase();
      const isRec = (p) => { const t = Number(p.lastSeenAt || 0); return !p.online && t && Date.now() - t < 1800000 && !/^probe/i.test(String(p.kind || p.name || '')); };
      const onlineTools = new Set(all.filter((p) => p.online).map(toolKey));
      const recentTools = new Set(all.filter((p) => isRec(p)).map(toolKey).filter((k) => !onlineTools.has(k)));
      const recent = recentTools.size;
      shell.setLamps({ connected: onlineTools.size + recent });
      const lampEl = $('#kOn');
      if (lampEl && lampEl.parentElement) lampEl.parentElement.title = '在线工具 ' + onlineTools.size + (recent ? ' · 最近活跃工具 ' + recent : '') + ' · 连接 ' + (h.onlineCount || 0) + ' · 点击打开其它 AI 抽屉（消息 / 日志 / AI 评价）';
      const mini = $('#stMini');
      if (mini) {
        const seen = new Set();
        mini.innerHTML = all.filter((p) => p.online && !seen.has(toolKey(p)) && seen.add(toolKey(p))).map((p) => '<i style="--c:' + SC.esc(p.color || 'var(--cobalt)') + '"></i>').join('');
      }
    },

    onGateway(g) {
      if (!g) return;
      const map = { ready: '已连接', starting: '连接中', external: '已连接', disabled: '未连接', idle: '未连接', exited: '未连接', timeout: '未连接', 'spawn-error': '未连接', 'missing-node': '未连接', 'missing-agent': '未连接' };
      if ($('#stAgent') && g.state && map[g.state]) {
        $('#stAgent').innerHTML = '<b>网关</b> ' + map[g.state];
      }
    },

    onCursor(c) {
      if (!c) return;
      if ($('#pos')) $('#pos').textContent = '文件行 ' + (c.file || 1) + ' · 内部 ' + (c.inner || 1);
      if ($('#stPos')) $('#stPos').textContent = 'Ln ' + (c.file || 1) + ', Col ' + (c.col || 1);
    },

    onMode(m) {
      if (!m) return;
      if ($('#stMode')) $('#stMode').textContent = m.label || m.mode || '';
      if ($('#compModeName')) $('#compModeName').textContent = m.short || m.label || '';
    },

    setDevDot(on) {
      const dot = $('#devdot');
      if (!dot) return;
      dot.hidden = !on;
      const label = on ? '开发模式已开启：AI 可申请软件级权限' : '开发模式已关闭';
      dot.title = on ? label : '';
      dot.setAttribute('aria-label', label);
    },

    setLamps(patch) {
      if (!patch) return;
      if (patch.connected != null && $('#kOn')) $('#kOn').textContent = patch.connected;
      if (patch.writing != null && $('#kW')) $('#kW').textContent = patch.writing;
      if (patch.pending != null && $('#kC')) $('#kC').textContent = patch.pending;
    },

    noteWriting(key, ttl) {
      writing.set(key, Date.now() + (ttl || 8000));
      shell.setLamps({ writing: writing.size });
    },

    toggleWsPop() {
      const pop = $('#wsPop');
      if (!pop) return;
      const btn = $('#wsBtn').getBoundingClientRect();
      pop.style.left = Math.round(btn.left) + 'px';
      pop.style.top = Math.round(btn.bottom + 6) + 'px';
      pop.classList.toggle('show');
      shell.renderWsList();
    },

    renderWsList() {
      const box = $('#wsList');
      if (!box) return;
      let projects = (SC.store.wb && SC.store.wb.projects) || [];
      if (!projects.length && SC.demo && SC.demo.on) projects = ((SC.demo.wb('state') || {}).projects) || [];
      if (!projects.length) { box.innerHTML = '<div style="padding:8px 10px;font-size:12px;color:var(--ink3)">暂无项目</div>'; return; }
      box.innerHTML = projects.map((p) =>
        '<button class="tr" data-ws="' + SC.esc(p.id) + '" style="display:flex;align-items:center;gap:9px;width:100%;height:32px;padding:0 8px;border-radius:7px;font-size:12.5px;color:var(--ink2)">' +
        '<i class="recess"></i><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + SC.esc(p.name) + '</span>' +
        '<span class="mono" style="margin-left:auto;font-size:10.5px;color:var(--ink4)">' + SC.esc(p.cat || '') + '</span></button>').join('');
      box.querySelectorAll('[data-ws]').forEach((b) => b.addEventListener('click', async () => {
        $('#wsPop')?.classList.remove('show');
        if (api.available) { await api.wbSafe('setActive', { id: b.dataset.ws }); SC.store.refreshWb(); SC.emit('project-changed', b.dataset.ws); }
      }));
    },

    paletteActions() {
      const acts = [
        { label: '总览', hint: '页面', run: () => shell.go('overview') },
        { label: '调度', hint: '页面', run: () => shell.go('dispatch') },
        { label: '插件', hint: '页面', run: () => shell.go('plugins') },
        { label: '协作', hint: '页面', run: () => shell.go('collab') },
        { label: '归档', hint: '页面', run: () => shell.go('archive') },
        { label: '聚焦指令输入框', hint: '调度', run: () => $('#compInput')?.focus() },
        { label: '打开工程文件', hint: '右栏', run: () => SC.code && SC.code.openDrawer('files') },
        { label: '打开文档', hint: '右栏', run: () => SC.code && SC.code.openDrawer('doc') },
        { label: '其它 AI 抽屉', hint: '左栏', run: () => SC.otherAi && SC.otherAi.open() },
        { label: '筛选工程文件', hint: '左栏', run: () => { SC.code && SC.code.openDrawer('files'); $('#fq')?.focus(); } },
        { label: '本地 AI 与 MCP', hint: '左栏', run: () => SC.sidebar && SC.sidebar.openAis && SC.sidebar.openAis() },
        { label: '打开 MCP 接入', hint: '左栏', run: () => { if (SC.sidebar && SC.sidebar.openAis) SC.sidebar.openAis(); $('#mcpBtn')?.click(); } },
        { label: '新建分组', hint: '左栏', run: () => $('#groupAdd')?.click() },
        { label: '设置', hint: '设置', run: () => SC.settings && SC.settings.open() },
        { label: '暖纸浅色', hint: '主题', run: () => SC.theme.apply('light') },
        { label: '工业青铁', hint: '主题', run: () => SC.theme.apply('iron') },
        { label: '军邮橄榄', hint: '主题', run: () => SC.theme.apply('postal') },
        { label: '熏黑暗色', hint: '主题', run: () => SC.theme.apply('dark') },
      ];
      return acts;
    },

    openPalette() {
      let pop = $('#cmdkPop');
      if (!pop) {
        pop = SC.el('div', { id: 'cmdkPop', class: 'pop glass', style: 'width:440px;padding:8px;top:52px;left:calc(50% - 220px)' });
        pop.innerHTML = '<div class="flt" style="height:30px;margin-bottom:6px"><svg class="i s"><use href="#search"/></svg><input id="cmdkQ" placeholder="跳转、指令、文件" /><button id="cmdkX" class="ib" type="button" title="关闭" aria-label="关闭搜索" style="margin-left:4px">×</button></div><div id="cmdkList" style="max-height:320px;overflow:auto"></div>';
        document.body.appendChild(pop);
        pop.querySelector('#cmdkX').addEventListener('click', () => shell.closePalette());
        document.addEventListener('pointerdown', (e) => {
          const p = $('#cmdkPop');
          if (!p || !p.classList.contains('show')) return;
          if (p.contains(e.target) || (e.target.closest && e.target.closest('#cmdk'))) return;
          shell.closePalette();
        }, true);
        const input = pop.querySelector('#cmdkQ');
        input.addEventListener('input', () => shell.renderPalette(input.value));
        input.addEventListener('keydown', (e) => {
          const items = pop.querySelectorAll('[data-pa]');
          const cur = pop.querySelector('[data-pa].sel');
          let idx = Array.from(items).indexOf(cur);
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            idx = SC.clamp(idx + (e.key === 'ArrowDown' ? 1 : -1), 0, items.length - 1);
            items.forEach((x, i) => x.classList.toggle('sel', i === idx));
            items[idx]?.scrollIntoView({ block: 'nearest' });
          } else if (e.key === 'Enter') {
            e.preventDefault();
            (cur || items[0])?.click();
          } else if (e.key === 'Escape') shell.closePalette();
        });
      }
      pop.classList.add('show');
      shell.renderPalette('');
      const q = pop.querySelector('#cmdkQ');
      q.value = '';
      shell._paletteReturn = document.activeElement && document.activeElement !== document.body ? document.activeElement : null;
      setTimeout(() => q.focus(), 10);
    },

    renderPalette(query) {
      const list = $('#cmdkList');
      if (!list) return;
      const q = String(query || '').trim().toLowerCase();
      const acts = shell.paletteActions().filter((a) => !q || a.label.toLowerCase().includes(q) || a.hint.toLowerCase().includes(q));
      list.innerHTML = acts.map((a, i) =>
        '<button data-pa="' + i + '" class="' + (i === 0 ? 'sel' : '') + '" style="display:flex;align-items:center;gap:10px;width:100%;height:32px;padding:0 10px;border-radius:7px;font-size:12.5px;color:var(--ink2)">' +
        '<span>' + SC.esc(a.label) + '</span><span class="mono" style="margin-left:auto;font-size:10.5px;color:var(--ink4)">' + SC.esc(a.hint) + '</span></button>').join('') ||
        '<div style="padding:10px;font-size:12px;color:var(--ink3)">无匹配</div>';
      list.querySelectorAll('[data-pa]').forEach((b) => {
        b.addEventListener('mouseenter', () => { list.querySelectorAll('[data-pa]').forEach((x) => x.classList.remove('sel')); b.classList.add('sel'); });
        b.addEventListener('click', () => { const a = acts[+b.dataset.pa]; shell.closePalette(); if (a) a.run(); });
      });
      const first = list.querySelector('[data-pa]');
      if (first) first.classList.add('sel');
    },

    closePalette() {
      const pop = $('#cmdkPop');
      if (!pop || !pop.classList.contains('show')) return;
      pop.classList.remove('show');
      pop.querySelector('#cmdkQ')?.blur();
      const back = shell._paletteReturn;
      shell._paletteReturn = null;
      if (back && typeof back.focus === 'function' && document.contains(back)) {
        try { back.focus({ preventScroll: true }); } catch (_) { /* ignore */ }
      }
    },
  };

  SC.shell = shell;
})();
