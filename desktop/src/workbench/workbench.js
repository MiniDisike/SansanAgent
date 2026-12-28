(() => {
  'use strict';

  const desk = typeof window !== 'undefined' ? window.sansanDesktop || null : null;
  const api = desk && desk.wb ? desk.wb : null;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const svg = (d, vb) => '<svg viewBox="' + (vb || '0 0 24 24') + '" aria-hidden="true">' + d + '</svg>';
  const IC = {
    chev: '<path d="M6 9l6 6 6-6"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    fill: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
    unfill: '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>',
    link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
    copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a1 1 0 0 1 1-1h10"/>',
    x: '<path d="M6 6l12 12M18 6L6 18"/>',
    up: '<path d="M12 19V5M6 11l6-6 6 6"/>',
    down: '<path d="M12 5v14M6 13l6 6 6-6"/>',
    box: '<path d="M4 7l8-4 8 4v10l-8 4-8-4z"/><path d="M4 7l8 4 8-4M12 11v10"/>',
    grid: '<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>',
    refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 5v6h-6"/>',
  };
  const PERMS = [
    ['read', '读', '读工程文件'],
    ['notes', '注', '读分离注释 / 归档 / 块历史'],
    ['write', '写', '写工程文件'],
    ['software', '软', '修改本软件（需开发模式）'],
  ];
  const KIND_LABEL = { source: '源码', test: '测试', config: '配置', docs: '文档', asset: '资源', other: '其它', archive: '归档' };
  const KIND_ORDER = ['source', 'test', 'config', 'docs', 'asset', 'other', 'archive'];
  const ARCHIVE = '.sansan-archive';
  const SWEEP_MS = 1800;

  const S = {
    state: null,
    hub: null,
    scan: null,
    view: 'dir',
    sort: 'name',
    desc: false,
    filter: '',
    foldGrp: {},
    groupOpen: {},
    groupAuto: {},
    active: new Map(),
    writing: new Map(),
    docs: new Map(),
    open: [],
    cur: '',
    sel: -1,
    tab: 'files',
    ext: null,
    extMsg: null,
    collab: null,
    peerSel: '',
    archive: null,
    archiveView: null,
    drawer: null,
    hIndex: null,
    hBody: null,
    diff: false,
    panel: false,
  };

  async function call(op, args) {
    if (!api) throw new Error('桌面接口不可用');
    const r = await api.call(op, args || {});
    if (!r || !r.ok) throw Object.assign(new Error((r && r.error) || '操作失败'), { status: r && r.status });
    return r.data;
  }

  let toastTimer = 0;
  function toast(text, err) {
    const t = $('wbToast');
    if (!t) return;
    t.textContent = text;
    t.classList.toggle('err', !!err);
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), err ? 4200 : 2200);
  }

  async function guard(fn) {
    try {
      return await fn();
    } catch (err) {
      toast((err && err.message) || String(err), true);
      return null;
    }
  }

  function sizeLabel(n) {
    if (n < 1024) return n + 'B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + 'K';
    return (n / 1048576).toFixed(1) + 'M';
  }

  function timeLabel(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const p = (x) => String(x).padStart(2, '0');
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function project() {
    if (!S.state) return null;
    return S.state.projects.find((p) => p.id === S.state.active) || S.state.projects[0] || null;
  }

  function mount() {
    const side = document.querySelector('.side');
    if (!side || $('wbTop')) return false;
    side.id = side.id || 'side';
    const top = document.createElement('div');
    top.className = 'wb-pane wb-top';
    top.id = 'wbTop';
    while (side.firstChild) top.appendChild(side.firstChild);
    const agents = document.createElement('div');
    agents.className = 'wb-agents';
    agents.id = 'wbAgents';
    const entry = top.querySelector('#oaiEntry');
    top.insertBefore(agents, entry || null);
    const split = document.createElement('div');
    split.className = 'wb-split';
    split.id = 'wbSplit';
    split.setAttribute('role', 'separator');
    split.setAttribute('aria-orientation', 'horizontal');
    const bottom = document.createElement('div');
    bottom.className = 'wb-pane wb-bottom';
    bottom.id = 'wbBottom';
    side.append(top, split, bottom);
    const dot = document.createElement('i');
    dot.className = 'wb-dev-dot';
    dot.id = 'wbDevDot';
    dot.setAttribute('role', 'img');
    dot.setAttribute('aria-label', '开发模式');
    dot.hidden = true;
    const panel = document.createElement('section');
    panel.className = 'wb-panel';
    panel.id = 'wbPanel';
    panel.hidden = true;
    const pop = document.createElement('div');
    pop.className = 'wb-pop';
    pop.id = 'wbMcpPop';
    pop.hidden = true;
    const t = document.createElement('div');
    t.className = 'wb-toast';
    t.id = 'wbToast';
    t.hidden = true;
    document.body.append(dot, panel, pop, t);
    return true;
  }

  function applyDevDot() {
    const d = $('wbDevDot');
    const on = !!(S.state && S.state.devMode);
    if (d) {
      d.hidden = !on;
      d.title = on ? '开发模式已开启：AI 可申请软件级权限' : '';
      d.setAttribute('aria-label', on ? '开发模式已开启' : '开发模式已关闭');
    }
    const tog = $('wbDevToggle');
    if (tog) tog.checked = on;
  }

  function decorateGroups() {
    const wins = $('wins');
    if (!wins) return;
    const groups = [];
    let cur = null;
    for (const el of [...wins.children]) {
      if (el.matches && el.matches('.srow[data-drop]')) {
        cur = { el, members: [] };
        groups.push(cur);
        continue;
      }
      if (el.classList.contains('droppad') || (el.classList.contains('srow') && !el.classList.contains('child'))) {
        cur = null;
        continue;
      }
      if (cur) cur.members.push(el);
    }
    for (const g of groups) {
      const id = g.el.dataset.win;
      const hasCur = g.el.classList.contains('on') || g.members.some((m) => m.classList.contains('on'));
      if (hasCur) S.groupAuto[id] = true;
      const pref = S.groupOpen[id];
      const open = pref === undefined ? !!S.groupAuto[id] : pref;
      let btn = g.el.querySelector(':scope > .wb-fold');
      if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'wb-fold';
        btn.dataset.fold = id;
        btn.innerHTML = svg('<path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>');
        g.el.prepend(btn);
      }
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      btn.setAttribute('aria-label', open ? '折叠分组' : '展开分组');
      const count = g.members.filter((m) => m.classList.contains('srow')).length;
      if (!open && count) g.el.dataset.wbN = String(count);
      else delete g.el.dataset.wbN;
      for (const m of g.members) m.classList.toggle('wb-folded', !open);
    }
  }

  function bindGroups() {
    const wins = $('wins');
    if (!wins) return;
    new MutationObserver(() => decorateGroups()).observe(wins, { childList: true });
    wins.addEventListener(
      'click',
      (e) => {
        const b = e.target.closest && e.target.closest('.wb-fold');
        if (!b) return;
        e.preventDefault();
        e.stopPropagation();
        const id = b.dataset.fold;
        S.groupOpen[id] = b.getAttribute('aria-expanded') !== 'true';
        decorateGroups();
      },
      true,
    );
    wins.addEventListener('pointerdown', (e) => {
      if (e.target.closest && e.target.closest('.wb-fold')) e.stopPropagation();
    }, true);
    decorateGroups();
  }

  function setAllGroups(open) {
    const wins = $('wins');
    if (!wins) return;
    wins.querySelectorAll('.srow[data-drop]').forEach((el) => (S.groupOpen[el.dataset.win] = open));
    decorateGroups();
  }

  function hubPeer(a) {
    const peers = (S.hub && S.hub.peers) || [];
    return peers.find((p) => (a.peerId && p.id === a.peerId) || p.name.toLowerCase() === a.key) || null;
  }

  function renderAgents() {
    const box = $('wbAgents');
    if (!box) return;
    const agents = (S.state && S.state.agents) || [];
    const dev = !!(S.state && S.state.devMode);
    const nowMs = Date.now();
    const rows = agents.map((a) => {
      const peer = hubPeer(a);
      const online = !!(peer && peer.online);
      const writing = (S.writing.get(a.name) || 0) > nowMs;
      const perms = PERMS.map(([k, label, tip]) => {
        const on = !!a.perms[k];
        const v = k === 'software' && on && !dev;
        return '<button type="button" class="wb-perm' + (k === 'software' ? ' danger' : '') + (v ? ' void' : '') + '" data-perm="' + k + '" aria-pressed="' + on + '" title="' + esc(tip) + '">' + label + '</button>';
      }).join('');
      const enf = peer ? peer.sansanEnforced : null;
      const yue = '<button type="button" class="wb-perm" data-enforce="' + esc(peer ? peer.id : '') + '" aria-pressed="' + (enf === true) + '"' + (enf == null ? ' disabled' : '') + ' title="遵守 Sansan 约定">约</button>';
      const recent = (a.recent || []).slice(0, 5).map((r) => r.rel).join('\n');
      return '<div class="wb-banner' + (writing ? ' writing' : '') + (S.peerSel === a.key ? ' sel' : '') + '" data-agent="' + esc(a.key) + '" style="--c:' + esc(a.color) + '">' +
        '<span class="wb-bstrip"></span>' +
        '<span class="wb-bname" data-open-agent="' + esc(a.key) + '" title="' + esc(a.client || a.name) + '">' + esc(a.name) + '</span>' +
        '<span class="wb-bdot' + (online ? ' on' : '') + '"></span>' +
        '<span class="wb-bcount' + (a.writes ? ' hot' : '') + '" title="' + esc(recent) + '">' + a.writes + '</span>' +
        '<div class="wb-perms">' + perms + yue + '</div>' +
        '<button type="button" class="wb-ico wb-x" data-forget="' + esc(a.key) + '" aria-label="移除">' + svg(IC.x) + '</button>' +
        '</div>';
    }).join('');
    box.innerHTML = '<div class="wb-sec"><span>MCP</span><span class="wb-sec-n">' + (agents.length || '') + '</span><span class="flex"></span><button type="button" class="wb-ico" id="wbMcpBtn" title="接入地址" aria-label="接入地址">' + svg(IC.link) + '</button></div>' + rows;
  }

  function renderMcpPop() {
    const pop = $('wbMcpPop');
    if (!pop) return;
    const ep = (S.state && S.state.endpoint) || {};
    const url = ep.url || '';
    const json = JSON.stringify({ mcpServers: { sansan: { url } } });
    const stdio = ep.stdio ? 'node "' + ep.stdio + '"' : '';
    const row = (label, value, key) => '<div class="wb-kv"><span>' + label + '</span><code title="' + esc(value) + '">' + esc(value || '—') + '</code><button type="button" class="wb-ico" data-copy="' + key + '" aria-label="复制"' + (value ? '' : ' disabled') + '>' + svg(IC.copy) + '</button></div>';
    pop.innerHTML = row('HTTP', url, 'url') + row('JSON', url ? json : '', 'json') + row('stdio', stdio, 'stdio');
    pop._values = { url, json, stdio };
  }

  function toggleMcpPop(anchor) {
    const pop = $('wbMcpPop');
    if (!pop) return;
    if (!pop.hidden) {
      pop.hidden = true;
      return;
    }
    renderMcpPop();
    const r = anchor.getBoundingClientRect();
    pop.style.left = Math.round(r.right + 8) + 'px';
    pop.style.top = Math.round(Math.max(8, r.top - 6)) + 'px';
    pop.hidden = false;
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (_) {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast('已复制');
  }

  function bindAgents() {
    const box = $('wbAgents');
    box.addEventListener('click', async (e) => {
      const t = e.target.closest('button,[data-open-agent]');
      if (!t) return;
      if (t.id === 'wbMcpBtn') return toggleMcpPop(t);
      const card = t.closest('.wb-banner');
      const key = card && card.dataset.agent;
      if (t.dataset.perm && key) {
        const a = S.state.agents.find((x) => x.key === key);
        const next = t.getAttribute('aria-pressed') !== 'true';
        const res = await guard(() => call('setPerm', { name: a.name, perm: t.dataset.perm, on: next }));
        if (res) {
          Object.assign(a, res);
          renderAgents();
        }
        return;
      }
      if (t.dataset.enforce !== undefined && t.dataset.enforce) {
        if (!desk || !desk.otherAi) return;
        const next = t.getAttribute('aria-pressed') !== 'true';
        const r = await desk.otherAi.setEnforce(t.dataset.enforce, next);
        if (!r || !r.ok) toast((r && r.error) || '协作内核未就绪', true);
        await refreshHub();
        return;
      }
      if (t.dataset.forget) {
        const a = S.state.agents.find((x) => x.key === t.dataset.forget);
        if (a && (await guard(() => call('removeAgent', { name: a.name })))) await refreshState();
        return;
      }
      if (t.dataset.openAgent) {
        S.peerSel = t.dataset.openAgent;
        openPanel('collab');
      }
    });
    $('wbMcpPop').addEventListener('click', (e) => {
      const b = e.target.closest('[data-copy]');
      if (b) copyText($('wbMcpPop')._values[b.dataset.copy] || '');
    });
    document.addEventListener('pointerdown', (e) => {
      const pop = $('wbMcpPop');
      if (pop && !pop.hidden && !pop.contains(e.target) && !(e.target.closest && e.target.closest('#wbMcpBtn'))) pop.hidden = true;
    });
  }

  function sideClass(name, on) {
    const side = $('wbTop').parentElement;
    side.classList.toggle(name, on);
  }

  function bindSplit() {
    const split = $('wbSplit');
    const top = $('wbTop');
    const side = top.parentElement;
    const ui = (S.state && S.state.ui) || {};
    if (ui.topPct) side.style.setProperty('--wb-top-h', ui.topPct + '%');
    split.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      split.classList.add('drag');
      split.setPointerCapture(e.pointerId);
      const rect = side.getBoundingClientRect();
      const move = (ev) => {
        const pct = Math.max(18, Math.min(82, ((ev.clientY - rect.top) / rect.height) * 100));
        side.style.setProperty('--wb-top-h', pct.toFixed(1) + '%');
      };
      const up = () => {
        split.classList.remove('drag');
        split.removeEventListener('pointermove', move);
        split.removeEventListener('pointerup', up);
        const v = parseFloat(side.style.getPropertyValue('--wb-top-h'));
        if (api && v) call('setUi', { patch: { topPct: v } }).catch(() => {});
      };
      split.addEventListener('pointermove', move);
      split.addEventListener('pointerup', up);
    });
    split.addEventListener('dblclick', () => {
      side.style.removeProperty('--wb-top-h');
      if (api) call('setUi', { patch: { topPct: 0 } }).catch(() => {});
    });
  }

  function setFill(on) {
    sideClass('wb-fill', on);
    const b = $('wbFill');
    if (b) {
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      b.innerHTML = svg(on ? IC.unfill : IC.fill);
      b.title = on ? '还原' : '铺满';
      b.setAttribute('aria-label', b.title);
    }
    if (on) openPanel(S.tab || 'files');
  }

  function renderBottomShell() {
    const b = $('wbBottom');
    b.innerHTML =
      '<div class="wb-bh">' +
      '<button type="button" class="wb-ico" id="wbBotFold" aria-label="折叠文件" aria-expanded="true">' + svg(IC.chev) + '</button>' +
      '<select class="wb-sel" id="wbProj" aria-label="工程"></select>' +
      '<button type="button" class="wb-ico" id="wbImport" title="导入文件夹" aria-label="导入文件夹">' + svg(IC.plus) + '</button>' +
      '<button type="button" class="wb-ico" id="wbPanelBtn" title="工作台" aria-label="工作台" aria-pressed="false">' + svg(IC.grid) + '</button>' +
      '<button type="button" class="wb-ico" id="wbFill" title="铺满" aria-label="铺满" aria-pressed="false">' + svg(IC.fill) + '</button>' +
      '</div>' +
      '<div class="wb-tools">' +
      '<div class="wb-seg" id="wbView"><button type="button" data-view="dir" class="on">目录</button><button type="button" data-view="kind">类型</button><button type="button" data-view="hot">热点</button></div>' +
      '<select class="wb-mini" id="wbSort" aria-label="排序"><option value="name">名称</option><option value="mtime">修改</option><option value="size">大小</option><option value="mods">改动</option></select>' +
      '<button type="button" class="wb-ico" id="wbDir" aria-label="正序" title="正序">' + svg(IC.up) + '</button>' +
      '</div>' +
      '<div class="wb-tools"><input class="wb-filter" id="wbFilter" placeholder="过滤" autocomplete="off" spellcheck="false" /><span class="wb-count" id="wbCount"></span><button type="button" class="wb-ico" id="wbRescan" title="刷新" aria-label="刷新">' + svg(IC.refresh) + '</button></div>' +
      '<div class="wb-list" id="wbList"></div>';
  }

  function renderProjects() {
    const sel = $('wbProj');
    if (!sel) return;
    const ps = (S.state && S.state.projects) || [];
    const p = project();
    sel.innerHTML = ps.length ? ps.map((x) => '<option value="' + esc(x.id) + '"' + (p && p.id === x.id ? ' selected' : '') + '>' + esc(x.name) + '</option>').join('') + '<option value="__remove">移除当前工程</option>' : '<option value="">文件</option>';
    sel.disabled = !ps.length;
  }

  function fileStat(rel) {
    const s = S.scan && S.scan.stats && S.scan.stats[rel];
    const w = S.scan && S.scan.writers && S.scan.writers[rel];
    const writes = w ? Object.values(w).reduce((x, y) => x + y, 0) : 0;
    return { mods: s ? s.mods : 0, pending: s ? s.pending : 0, blocks: s ? s.blocks : 0, writes, writers: w || {} };
  }

  function sorted(files) {
    const dir = S.desc ? -1 : 1;
    const key = S.sort;
    const val = (f) => (key === 'mtime' ? f.mtime : key === 'size' ? f.size : key === 'mods' ? fileStat(f.rel).mods + fileStat(f.rel).writes : 0);
    return files.slice().sort((a, b) => {
      if (key !== 'name') {
        const d = val(a) - val(b);
        if (d) return d * dir;
      }
      return a.rel.localeCompare(b.rel, 'zh-Hans-CN', { numeric: true }) * (key === 'name' ? dir : 1);
    });
  }

  function buildGroups(files) {
    const groups = new Map();
    const add = (key, label, f, cls) => {
      if (!groups.has(key)) groups.set(key, { key, label, files: [], cls: cls || '' });
      groups.get(key).files.push(f);
    };
    if (S.view === 'hot') {
      const hot = files.filter((f) => !f.archive && (fileStat(f.rel).mods || fileStat(f.rel).writes || S.active.has(f.rel)));
      const keyOf = (f) => fileStat(f.rel).mods + fileStat(f.rel).writes;
      hot.sort((a, b) => keyOf(b) - keyOf(a) || a.rel.localeCompare(b.rel));
      const live = files.filter((f) => S.active.has(f.rel));
      if (live.length) groups.set('live', { key: 'live', label: '正在改', files: live, cls: '' });
      groups.set('hot', { key: 'hot', label: '热点', files: hot, cls: '' });
      return [...groups.values()];
    }
    for (const f of sorted(files)) {
      if (f.archive) add('~archive', ARCHIVE, f, 'archive');
      else if (S.view === 'kind') add('k:' + f.kind, KIND_LABEL[f.kind] || f.kind, f);
      else add('d:' + (f.top || ''), f.top || '/', f);
    }
    const list = [...groups.values()];
    if (S.view === 'kind') list.sort((a, b) => KIND_ORDER.indexOf(a.key.slice(2)) - KIND_ORDER.indexOf(b.key.slice(2)));
    else list.sort((a, b) => (a.key === '~archive') - (b.key === '~archive') || (a.key === 'd:') - (b.key === 'd:') || a.label.localeCompare(b.label, 'zh-Hans-CN', { numeric: true }));
    const arch = list.findIndex((g) => g.key === '~archive');
    if (arch >= 0) list.push(list.splice(arch, 1)[0]);
    return list;
  }

  function rowHtml(f, i, g) {
    const st = fileStat(f.rel);
    const inner = S.view === 'dir' && f.top && !f.archive ? f.rel.slice(f.top.length + 1) : f.archive ? f.rel.slice(ARCHIVE.length + 1) : f.rel;
    const slash = inner.lastIndexOf('/');
    const name = slash >= 0 ? '<i>' + esc(inner.slice(0, slash + 1)) + '</i>' + esc(inner.slice(slash + 1)) : esc(inner);
    const act = S.active.get(f.rel);
    const tip = f.rel + (act && act.by ? '\n' + act.by : '') + (st.writes ? '\n' + Object.entries(st.writers).map(([k, v]) => k + ' ' + v).join(' · ') : '');
    const mods = st.mods || st.pending ? '<span class="wb-mods' + (st.pending ? ' pend' : '') + '">' + (st.mods || '') + '</span>' : '<span class="wb-mods"></span>';
    return '<div class="wb-row' + (act ? ' is-active' : '') + (S.cur === f.rel ? ' on' : '') + '" data-rel="' + esc(f.rel) + '" title="' + esc(tip) + '"><span class="wb-idx">' + String(i + 1).padStart(2, '0') + '</span><span class="wb-k k-' + esc(f.kind) + '"></span><span class="wb-name">' + name + '</span><span class="wb-meta">' + sizeLabel(f.size) + '</span>' + mods + '<span class="wb-live"></span></div>';
  }

  let io = null;
  function viewportObserver() {
    if (io) io.disconnect();
    const root = $('wbList');
    if (!root || typeof IntersectionObserver !== 'function') return;
    io = new IntersectionObserver(
      (entries) => {
        for (const en of entries) {
          const el = en.target;
          if (en.isIntersecting) {
            el.style.setProperty('--wb-phase', -(performance.now() % SWEEP_MS).toFixed(0) + 'ms');
            el.classList.add('in-view');
          } else el.classList.remove('in-view');
        }
      },
      { root, threshold: 0 },
    );
    root.querySelectorAll('.wb-row.is-active').forEach((el) => io.observe(el));
  }

  function setRowActive(el, on) {
    if (!el) return;
    if (on) {
      if (!el.classList.contains('is-active')) {
        el.classList.add('is-active');
        if (io) io.observe(el);
      }
    } else if (el.classList.contains('is-active')) {
      el.classList.remove('is-active', 'in-view');
      if (io) io.unobserve(el);
    }
  }

  function rowEl(rel) {
    const list = $('wbList');
    return list ? list.querySelector('.wb-row[data-rel="' + CSS.escape(rel) + '"]') : null;
  }

  function markLiveGroups() {
    const list = $('wbList');
    if (!list) return;
    list.querySelectorAll('.wb-grp').forEach((g) => g.classList.toggle('live', !!g.querySelector('.wb-row.is-active')));
  }

  function renderList() {
    const list = $('wbList');
    if (!list) return;
    const sd = $('wbTop') && $('wbTop').parentElement;
    if (sd) sd.classList.toggle('wb-noproj', !(S.state && S.state.projects.length));
    const count = $('wbCount');
    if (!S.scan) {
      const has = S.state && S.state.projects.length;
      list.innerHTML = has ? '<div class="wb-hint">…</div>' : '<div class="wb-empty" id="wbEmpty"><button type="button" class="wb-btn" data-import="1">导入文件夹</button></div>';
      if (count) count.textContent = '';
      return;
    }
    const q = S.filter.trim().toLowerCase();
    const files = q ? S.scan.files.filter((f) => f.rel.toLowerCase().includes(q)) : S.scan.files;
    const groups = buildGroups(files);
    list.innerHTML = groups
      .map((g) => {
        const fold = !!S.foldGrp[S.view + g.key];
        return '<div class="wb-grp' + (fold ? ' fold' : '') + (g.cls ? ' ' + g.cls : '') + '" data-grp="' + esc(g.key) + '"><div class="wb-gh" data-grp-toggle="' + esc(g.key) + '">' + svg(IC.chev) + '<strong>' + esc(g.label) + '</strong><span class="wb-gl"></span><span class="wb-gm">' + g.files.length + '</span></div><div class="wb-rows">' + g.files.map((f, i) => rowHtml(f, i, g)).join('') + '</div></div>';
      })
      .join('') || '<div class="wb-hint">—</div>';
    if (count) count.textContent = files.length + (S.scan.truncated ? '+' : '');
    viewportObserver();
    markLiveGroups();
  }

  function onActivity(ev) {
    const p = project();
    if (!p || ev.project !== p.id) return;
    const until = Date.now() + (ev.ttl || 8000);
    S.active.set(ev.rel, { by: ev.by || '', until });
    if (ev.by) {
      S.writing.set(ev.by, until);
      renderAgents();
    }
    const el = rowEl(ev.rel);
    if (el) {
      setRowActive(el, true);
      markLiveGroups();
    } else if (S.scan && ev.exists !== false && !S.scan.files.some((f) => f.rel === ev.rel)) scheduleRescan();
    if (S.view === 'hot') renderList();
    tickStart();
    if (S.docs.has(ev.rel) && S.panel) scheduleDocReload(ev.rel);
  }

  let tick = 0;
  function tickStart() {
    if (tick) return;
    tick = setInterval(() => {
      const nowMs = Date.now();
      let changed = false;
      for (const [rel, v] of S.active) {
        if (v.until <= nowMs) {
          S.active.delete(rel);
          setRowActive(rowEl(rel), false);
          changed = true;
        }
      }
      let agentsChanged = false;
      for (const [name, until] of S.writing) {
        if (until <= nowMs) {
          S.writing.delete(name);
          agentsChanged = true;
        }
      }
      if (agentsChanged) renderAgents();
      if (changed) markLiveGroups();
      if (!S.active.size && !S.writing.size) {
        clearInterval(tick);
        tick = 0;
      }
    }, 500);
  }

  let rescanTimer = 0;
  function scheduleRescan() {
    clearTimeout(rescanTimer);
    rescanTimer = setTimeout(() => rescan(), 600);
  }

  async function rescan() {
    const p = project();
    if (!p || !api) {
      S.scan = null;
      renderList();
      return;
    }
    const res = await guard(() => call('scan', { project: p.id }));
    if (!res) return;
    S.scan = res;
    const nowMs = Date.now();
    for (const a of res.active || []) {
      const until = a.at + 8000;
      if (until > nowMs) S.active.set(a.rel, { by: a.by, until });
    }
    renderList();
    if (S.active.size) tickStart();
  }

  async function importFolder(pathHint) {
    let root = pathHint;
    if (!root) {
      const r = await guard(() => call('pick', { kind: 'folder' }));
      if (!r || r.canceled || !r.paths.length) return;
      root = r.paths[0];
    }
    const res = await guard(() => call('addProject', { root }));
    if (!res) return;
    S.state = res.state;
    S.scan = null;
    renderProjects();
    await rescan();
  }

  function bindBottom() {
    const b = $('wbBottom');
    b.addEventListener('click', async (e) => {
      const t = e.target.closest('button,[data-grp-toggle],.wb-row');
      if (!t) return;
      if (t.id === 'wbBotFold') {
        const folded = !$('wbTop').parentElement.classList.contains('wb-bottom-fold');
        sideClass('wb-bottom-fold', folded);
        if (folded) setFill(false);
        t.setAttribute('aria-expanded', folded ? 'false' : 'true');
        return;
      }
      if (t.id === 'wbImport' || t.dataset.import) return importFolder();
      if (t.id === 'wbFill') return setFill(!$('wbTop').parentElement.classList.contains('wb-fill'));
      if (t.id === 'wbPanelBtn') return S.panel ? closePanel() : openPanel(S.tab || 'files');
      if (t.id === 'wbRescan') return rescan();
      if (t.id === 'wbDir') {
        S.desc = !S.desc;
        t.innerHTML = svg(S.desc ? IC.down : IC.up);
        t.title = S.desc ? '倒序' : '正序';
        t.setAttribute('aria-label', t.title);
        return renderList();
      }
      if (t.dataset.view) {
        S.view = t.dataset.view;
        b.querySelectorAll('#wbView button').forEach((x) => x.classList.toggle('on', x === t));
        return renderList();
      }
      if (t.dataset.grpToggle !== undefined) {
        const k = S.view + t.dataset.grpToggle;
        S.foldGrp[k] = !S.foldGrp[k];
        t.parentElement.classList.toggle('fold', S.foldGrp[k]);
        return;
      }
      if (t.classList.contains('wb-row')) return openDoc(t.dataset.rel);
    });
    b.addEventListener('change', async (e) => {
      if (e.target.id === 'wbSort') {
        S.sort = e.target.value;
        renderList();
      } else if (e.target.id === 'wbProj') {
        const v = e.target.value;
        if (v === '__remove') {
          const p = project();
          if (p) {
            const st = await guard(() => call('removeProject', { id: p.id }));
            if (st) S.state = st;
          }
        } else if (v) {
          const st = await guard(() => call('setActive', { id: v }));
          if (st) S.state = st;
        }
        S.scan = null;
        S.active.clear();
        closeAllDocs();
        renderProjects();
        await rescan();
      }
    });
    let ft = 0;
    b.addEventListener('input', (e) => {
      if (e.target.id !== 'wbFilter') return;
      clearTimeout(ft);
      ft = setTimeout(() => {
        S.filter = e.target.value;
        renderList();
      }, 90);
    });
    b.addEventListener('dragover', (e) => {
      if (!e.dataTransfer || ![...e.dataTransfer.types].includes('Files')) return;
      e.preventDefault();
      b.classList.add('over');
    });
    b.addEventListener('dragleave', (e) => {
      if (!b.contains(e.relatedTarget)) b.classList.remove('over');
    });
    b.addEventListener('drop', (e) => {
      b.classList.remove('over');
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!f || !api || !api.pathForFile) return;
      e.preventDefault();
      const p = api.pathForFile(f);
      if (p) importFolder(p);
    });
  }

  function panelShell() {
    const p = $('wbPanel');
    const tabs = [['files', '文件'], ['ext', '插件'], ['collab', '协作'], ['archive', '归档']];
    p.innerHTML =
      '<header class="wb-ph"><nav class="wb-tabs" id="wbTabs">' + tabs.map(([k, l]) => '<button type="button" data-tab="' + k + '">' + l + '<span class="wb-badge" data-tab-badge="' + k + '" hidden></span></button>').join('') + '</nav><span class="flex"></span>' +
      '<label class="wb-switch red"><input type="checkbox" id="wbDevToggle" /><span class="wb-track"></span><span>开发模式</span></label>' +
      '<button type="button" class="iconbtn" id="wbClose" aria-label="关闭" title="关闭"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><use href="#ic-x"></use></svg></button></header>' +
      '<div class="wb-pbody" id="wbBody"></div>';
    applyDevDot();
  }

  function openPanel(tab) {
    S.tab = tab || S.tab || 'files';
    S.panel = true;
    $('wbPanel').hidden = false;
    const b = $('wbPanelBtn');
    if (b) b.setAttribute('aria-pressed', 'true');
    renderPanel();
  }

  function closePanel() {
    S.panel = false;
    $('wbPanel').hidden = true;
    const b = $('wbPanelBtn');
    if (b) b.setAttribute('aria-pressed', 'false');
    if ($('wbTop').parentElement.classList.contains('wb-fill')) setFill(false);
  }

  function renderPanel() {
    if (!S.panel) return;
    document.querySelectorAll('#wbTabs [data-tab]').forEach((b) => b.classList.toggle('on', b.dataset.tab === S.tab));
    const body = $('wbBody');
    if (S.tab === 'files') renderFiles(body);
    else if (S.tab === 'ext') renderExt(body);
    else if (S.tab === 'collab') renderCollab(body);
    else renderArchive(body);
  }

  function tabBadge(tab, n, cls) {
    const el = document.querySelector('[data-tab-badge="' + tab + '"]');
    if (!el) return;
    el.hidden = !n;
    el.textContent = n ? String(n) : '';
    el.className = 'wb-badge' + (cls ? ' ' + cls : '');
  }

  async function openDoc(rel) {
    const p = project();
    if (!p) return;
    const res = await guard(() => call('read', { project: p.id, rel }));
    if (!res) return;
    S.docs.set(rel, res);
    if (!S.open.includes(rel)) S.open.push(rel);
    S.cur = rel;
    S.sel = -1;
    document.querySelectorAll('#wbList .wb-row.on').forEach((el) => el.classList.remove('on'));
    const row = rowEl(rel);
    if (row) row.classList.add('on');
    if (res.fixes && res.fixes.length) toast(res.fixes.map((f) => f.from + ' → ' + f.to).join('  '));
    openPanel('files');
  }

  function closeAllDocs() {
    S.docs.clear();
    S.open = [];
    S.cur = '';
    S.drawer = null;
  }

  const reloadTimers = new Map();
  function scheduleDocReload(rel) {
    clearTimeout(reloadTimers.get(rel));
    reloadTimers.set(
      rel,
      setTimeout(async () => {
        const p = project();
        if (!p) return;
        const res = await call('read', { project: p.id, rel }).catch(() => null);
        if (!res) return;
        S.docs.set(rel, res);
        if (S.tab === 'files' && S.cur === rel) renderFiles($('wbBody'), true);
        updatePendingBadge();
      }, 300),
    );
  }

  function updatePendingBadge() {
    let n = 0;
    for (const d of S.docs.values()) n += (d.blocks || []).filter((b) => b.status === 'pending').length;
    tabBadge('files', n, 'warn');
  }

  function renderCode(doc) {
    const lines = String(doc.text).split(/\r?\n/);
    const byMarker = new Map();
    const owner = new Array(lines.length).fill(null);
    for (const b of doc.blocks || []) {
      byMarker.set(b.line, b);
      for (let i = b.start; i < b.end; i += 1) owner[i] = b;
    }
    const out = new Array(lines.length);
    for (let i = 0; i < lines.length; i += 1) {
      const b = byMarker.get(i);
      const sel = i === S.sel ? ' sel' : '';
      if (b) {
        const raw = lines[i];
        const at = raw.indexOf(b.id);
        const shell = at > 0 ? raw.slice(0, at).trim() : '';
        out[i] = '<div class="wb-ln wb-mk' + (b.status === 'pending' ? ' pend' : '') + sel + '" data-line="' + i + '"><span class="wb-g">' + (i + 1) + '</span><span class="wb-t"><span class="wb-bshell">' + esc(shell) + '</span><button type="button" class="wb-bid" data-block="' + esc(b.id) + '" title="' + esc(Object.entries(b.writers || {}).map(([k, v]) => k + ' ' + v).join(' · ')) + '">' + esc(b.label) + '</button>' + (b.status === 'pending' ? '<span class="wb-bby">' + esc(b.pendingBy || '') + '</span>' : '') + '</span></div>';
      } else {
        const o = owner[i];
        out[i] = '<div class="wb-ln' + (o ? ' inb' + (o.status === 'pending' ? ' pend' : '') : '') + sel + '" data-line="' + i + '"><span class="wb-g">' + (i + 1) + '</span><span class="wb-t">' + (esc(lines[i]) || ' ') + '</span></div>';
      }
    }
    return out.join('');
  }

  function renderFiles(body, keepScroll) {
    const prevScroll = keepScroll && $('wbCode') ? $('wbCode').scrollTop : 0;
    const doc = S.cur ? S.docs.get(S.cur) : null;
    const p = project();
    const tabs = S.open.map((rel) => {
      const d = S.docs.get(rel);
      const pend = d && (d.blocks || []).some((b) => b.status === 'pending');
      return '<button type="button" class="wb-doctab' + (rel === S.cur ? ' on' : '') + '" data-doc="' + esc(rel) + '" title="' + esc(rel) + '">' + (pend ? '<i class="wb-dt-p"></i>' : '') + '<span>' + esc(rel.split('/').pop()) + '</span><i class="wb-dt-x" data-doc-close="' + esc(rel) + '">' + svg(IC.x).replace('<svg', '<svg width="10" height="10" fill="none" stroke="currentColor" stroke-width="2"') + '</i></button>';
    }).join('');
    let main;
    if (!doc) main = '<div class="wb-hint"></div>';
    else {
      const pending = (doc.blocks || []).filter((b) => b.status === 'pending').length;
      const tools = doc.archive
        ? ''
        : '<button type="button" class="wb-btn primary" id="wbConfirm"' + (pending ? '' : ' disabled') + '>确认' + (pending ? ' ' + pending : '') + '</button>' +
          '<input class="wb-cat" id="wbCat" maxlength="2" value="' + esc((p && p.cat) || 'AA') + '" aria-label="分类" title="分类" />' +
          '<button type="button" class="wb-btn" id="wbAddBlock">＋块</button>' +
          '<button type="button" class="wb-btn" id="wbAutoTag">编号</button>' +
          '<select class="wb-mini" id="wbArchAct" aria-label="归档"><option value="">归档…</option><option value="extract">注释归档</option><option value="strip">注释移出</option><option value="notes">移入 notes</option><option value="production-docs">移入 production-docs</option></select>';
      main = '<div class="wb-ftool"><span class="wb-path" title="' + esc(doc.file) + '">' + esc(doc.file) + '</span>' + tools + '</div><div class="wb-code" id="wbCode">' + renderCode(doc) + '</div>';
    }
    body.innerHTML = '<div class="wb-files"><div class="wb-doctabs">' + tabs + '</div>' + main + '</div>' + drawerHtml();
    if (prevScroll && $('wbCode')) $('wbCode').scrollTop = prevScroll;
    updatePendingBadge();
  }

  function drawerHtml() {
    const d = S.drawer;
    if (!d) return '<aside class="wb-drawer" hidden></aside>';
    const h = d.data;
    const entries = h.entries.map((e) => '<button type="button" class="wb-hrow' + (S.hIndex === e.index ? ' on' : '') + '" data-hidx="' + e.index + '"><code>v' + e.ver + ' · #' + e.mod + '</code><span>' + esc(e.kind === 'version' ? '升版本' : e.by || '') + '</span><em>' + esc(timeLabel(e.at)) + '</em></button>').join('') || '<div class="wb-hint">—</div>';
    let view = '';
    if (S.hBody) {
      const old = String(S.hBody.body).split('\n');
      if (S.diff) {
        const cur = String(h.current).split('\n');
        const curSet = new Set(cur);
        const oldSet = new Set(old);
        view = old.filter((l) => !curSet.has(l)).map((l) => '<div class="del">- ' + esc(l) + '</div>').join('') + cur.map((l) => '<div class="' + (oldSet.has(l) ? '' : 'add') + '">' + (oldSet.has(l) ? '  ' : '+ ') + esc(l) + '</div>').join('');
      } else view = old.map((l) => '<div>' + (esc(l) || ' ') + '</div>').join('');
    } else view = String(h.current).split('\n').map((l) => '<div>' + (esc(l) || ' ') + '</div>').join('');
    const writers = Object.entries(h.writers || {}).map(([k, v]) => '<span class="wb-badge">' + esc(k) + ' ' + v + '</span>').join('');
    return '<aside class="wb-drawer" id="wbDrawer"><div class="wb-dh"><b>' + esc(h.label) + '</b><span class="flex" style="flex:1"></span><button type="button" class="wb-ico" id="wbDrawerX" aria-label="关闭">' + svg(IC.x) + '</button></div>' +
      '<div class="wb-dmeta"><span class="wb-badge">' + esc(h.file) + '</span><span class="wb-badge ok">Σ ' + h.total + '</span>' + (h.pending ? '<span class="wb-badge warn">' + esc(h.pending.by || '') + '</span>' : '') + writers + '</div>' +
      '<div class="wb-hlist">' + entries + '</div>' +
      '<div class="wb-hview">' + view + '</div>' +
      '<div class="wb-dfoot"><button type="button" class="wb-btn" id="wbHCur"' + (S.hBody ? '' : ' disabled') + '>当前</button><button type="button" class="wb-btn" id="wbHDiff"' + (S.hBody ? '' : ' disabled') + ' aria-pressed="' + S.diff + '">对比</button><span style="flex:1"></span><button type="button" class="wb-btn" id="wbHRestore"' + (S.hBody ? '' : ' disabled') + '>恢复</button><button type="button" class="wb-btn" id="wbHBump"' + (h.pending ? ' disabled' : '') + '>升版本</button></div></aside>';
  }

  async function openDrawer(id) {
    const p = project();
    const data = await guard(() => call('history', { project: p.id, id }));
    if (!data) return;
    S.drawer = { id, data };
    S.hIndex = null;
    S.hBody = null;
    S.diff = false;
    renderFiles($('wbBody'), true);
  }

  async function afterBlockOp(res) {
    if (!res) return;
    const p = project();
    const fresh = await guard(() => call('read', { project: p.id, rel: res.file || S.cur }));
    if (fresh) S.docs.set(fresh.file, fresh);
    if (S.drawer) {
      const data = await call('history', { project: p.id, id: S.drawer.id }).catch(() => null);
      S.drawer = data ? { id: S.drawer.id, data } : null;
    }
    renderFiles($('wbBody'), true);
    rescan();
  }

  async function filesClick(e) {
    const t = e.target.closest('button,[data-doc-close],.wb-g,.wb-hrow');
    if (!t) return;
    const p = project();
    if (t.dataset.docClose) {
      e.stopPropagation();
      const rel = t.dataset.docClose;
      S.open = S.open.filter((x) => x !== rel);
      S.docs.delete(rel);
      if (S.cur === rel) S.cur = S.open[S.open.length - 1] || '';
      S.drawer = null;
      return renderFiles($('wbBody'));
    }
    if (t.dataset.doc) {
      S.cur = t.dataset.doc;
      S.sel = -1;
      S.drawer = null;
      return renderFiles($('wbBody'));
    }
    if (t.classList.contains('wb-g')) {
      const ln = t.parentElement;
      S.sel = Number(ln.dataset.line);
      document.querySelectorAll('#wbCode .wb-ln.sel').forEach((x) => x.classList.remove('sel'));
      ln.classList.add('sel');
      return;
    }
    if (t.dataset.block) return openDrawer(t.dataset.block);
    if (t.id === 'wbConfirm') {
      const res = await guard(() => call('confirm', { project: p.id, rel: S.cur }));
      if (res) toast(res.confirmed.join('  '));
      return afterBlockOp(res);
    }
    if (t.id === 'wbAddBlock') {
      const cat = ($('wbCat').value || 'AA').toUpperCase();
      const res = await guard(() => call('addBlock', { project: p.id, rel: S.cur, line: S.sel >= 0 ? S.sel : undefined, cat }));
      if (res && res.created) toast(res.created);
      return afterBlockOp(res);
    }
    if (t.id === 'wbAutoTag') {
      const cat = ($('wbCat').value || 'AA').toUpperCase();
      const res = await guard(() => call('autoTag', { project: p.id, rel: S.cur, cat }));
      if (res) toast('+' + res.added);
      return afterBlockOp(res);
    }
    if (t.id === 'wbDrawerX') {
      S.drawer = null;
      return renderFiles($('wbBody'), true);
    }
    if (t.dataset.hidx !== undefined) {
      const res = await guard(() => call('historyBody', { project: p.id, id: S.drawer.id, index: Number(t.dataset.hidx) }));
      if (!res) return;
      S.hIndex = res.index;
      S.hBody = res;
      return renderFiles($('wbBody'), true);
    }
    if (t.id === 'wbHCur') {
      S.hIndex = null;
      S.hBody = null;
      S.diff = false;
      return renderFiles($('wbBody'), true);
    }
    if (t.id === 'wbHDiff') {
      S.diff = !S.diff;
      return renderFiles($('wbBody'), true);
    }
    if (t.id === 'wbHRestore' && S.hBody) {
      const res = await guard(() => call('restore', { project: p.id, id: S.drawer.id, index: S.hBody.index }));
      S.hBody = null;
      S.hIndex = null;
      return afterBlockOp(res);
    }
    if (t.id === 'wbHBump') {
      const res = await guard(() => call('bumpVersion', { project: p.id, id: S.drawer.id }));
      return afterBlockOp(res);
    }
  }

  async function filesChange(e) {
    if (e.target.id !== 'wbArchAct' || !e.target.value) return;
    const p = project();
    const v = e.target.value;
    e.target.value = '';
    const rel = S.cur;
    let res = null;
    if (v === 'extract') res = await guard(() => call('archiveExtract', { project: p.id, rel }));
    else if (v === 'strip') res = await guard(() => call('archiveStrip', { project: p.id, rel }));
    else res = await guard(() => call('archiveMoveIn', { project: p.id, rel, cat: v }));
    if (!res) return;
    if (v === 'extract' || v === 'strip') {
      toast(res.count + ' → ' + res.to);
      await afterBlockOp({ file: rel });
    } else {
      toast(res.to);
      S.open = S.open.filter((x) => x !== rel);
      S.docs.delete(rel);
      S.cur = S.open[S.open.length - 1] || '';
      renderFiles($('wbBody'));
      rescan();
    }
  }

  async function loadExt() {
    S.ext = await guard(() => call('extList'));
    S.loaded = null;
    if (desk && desk.openclaw && desk.openclaw.rpc) {
      try {
        const r = await desk.openclaw.rpc('plugins.list', {}, { timeoutMs: 4000 });
        const list = (r && (r.plugins || (r.result && r.result.plugins) || (r.data && r.data.plugins))) || [];
        S.loaded = new Map(list.map((x) => [x.id, x]));
      } catch (_) {
        S.loaded = null;
      }
    }
  }

  function extCard(item, type, core) {
    const live = S.loaded && S.loaded.get(item.id);
    const badges = [
      '<span class="wb-badge">' + esc(item.id) + '</span>',
      item.version ? '<span class="wb-badge">' + esc(item.version) + '</span>' : '',
      core ? '<span class="wb-badge ok">核心</span>' : '',
      live ? '<span class="wb-badge ok">已加载</span>' : '',
      item.tools && item.tools.length ? '<span class="wb-badge">' + item.tools.length + ' 工具</span>' : '',
      item.missingDeps && item.missingDeps.length ? '<span class="wb-badge warn" title="' + esc(item.missingDeps.join(', ')) + '">缺依赖 ' + item.missingDeps.length + '</span>' : '',
      item.exists === false ? '<span class="wb-badge warn">缺失</span>' : '',
    ].join('');
    const acts = core
      ? ''
      : '<label class="wb-switch"><input type="checkbox" data-ext-toggle="' + type + ':' + esc(item.id) + '"' + (item.enabled ? ' checked' : '') + ' /><span class="wb-track"></span></label><button type="button" class="wb-btn danger" data-ext-remove="' + type + ':' + esc(item.id) + '">移除</button>';
    return '<div class="wb-card' + (core || item.enabled ? '' : ' off') + '"><div><h4>' + esc(item.name || item.id) + badges + '</h4>' + (item.description ? '<p title="' + esc(item.description) + '">' + esc(item.description) + '</p>' : '') + '</div><div class="wb-acts">' + acts + '</div></div>';
  }

  function renderExt(body) {
    const x = S.ext;
    if (!x) {
      body.innerHTML = '<div class="wb-scroll"><div class="wb-hint">…</div></div>';
      loadExt().then(() => S.tab === 'ext' && renderExt($('wbBody')));
      return;
    }
    const msg = S.extMsg ? '<div class="wb-note ' + S.extMsg.cls + '">' + S.extMsg.html + '</div>' : '';
    body.innerHTML = '<div class="wb-scroll" id="wbExt">' +
      '<div class="wb-drop" id="wbDrop">' + svg(IC.box) + '<div class="wb-row2"><button type="button" class="wb-btn primary" id="wbExtPick">导入插件 / 技能</button>' + (x.restartNeeded ? '<button type="button" class="wb-btn" id="wbExtRestart">重启网关</button>' : '') + '</div></div>' + msg +
      '<div class="wb-h2"><span>插件</span><span class="wb-badge">' + x.plugins.length + '</span></div>' + (x.plugins.map((p) => extCard(p, 'plugin')).join('') || '') +
      '<div class="wb-h2"><span>技能</span><span class="wb-badge">' + x.skills.length + '</span><span class="flex"></span><span class="wb-badge" title="OpenClaw 自带">' + x.runtimeSkills + '</span></div>' + (x.skills.map((s) => extCard(s, 'skill')).join('') || '') +
      '<div class="wb-h2"><span>核心</span><span class="wb-badge">' + x.core.length + '</span></div>' + x.core.map((c) => extCard(c, 'plugin', true)).join('') +
      '</div>';
    tabBadge('ext', x.restartNeeded ? '!' : 0, 'warn');
  }

  async function installExt(sources, replace) {
    const res = await guard(() => call('extInstall', { sources, replace: !!replace }));
    if (!res) return;
    const ok = res.installed.map((i) => esc(i.id) + (i.missingDeps && i.missingDeps.length ? ' (缺依赖)' : '')).join('、');
    const bad = res.rejected.map((r) => esc((r.id || r.source.split(/[\\/]/).pop()) + '：' + r.error)).join('<br>');
    const dup = res.rejected.filter((r) => r.exists).map((r) => r.source);
    S.extMsg = { cls: bad ? (ok ? '' : 'err') : 'ok', html: (ok ? '✓ ' + ok : '') + (ok && bad ? '<br>' : '') + bad + (dup.length ? ' <button type="button" class="wb-btn" data-ext-replace="' + esc(JSON.stringify(dup)) + '">覆盖</button>' : '') };
    S.ext = res.list;
    renderExt($('wbBody'));
  }

  async function extClick(e) {
    const t = e.target.closest('button');
    if (!t) return;
    if (t.id === 'wbExtPick') {
      const r = await guard(() => call('pick', { kind: 'extension' }));
      if (r && !r.canceled && r.paths.length) installExt(r.paths);
      return;
    }
    if (t.id === 'wbExtRestart') {
      t.disabled = true;
      const r = await guard(() => call('restartGateway'));
      if (r && r.ok === false) toast(r.error || '重启失败', true);
      await loadExt();
      return renderExt($('wbBody'));
    }
    if (t.dataset.extReplace) return installExt(JSON.parse(t.dataset.extReplace), true);
    if (t.dataset.extRemove) {
      const [type, id] = t.dataset.extRemove.split(':');
      const r = await guard(() => call('extRemove', { type, id }));
      if (r) {
        S.ext = r;
        S.extMsg = null;
        renderExt($('wbBody'));
      }
    }
  }

  async function extChange(e) {
    const t = e.target;
    if (!t.dataset || !t.dataset.extToggle) return;
    const [type, id] = t.dataset.extToggle.split(':');
    const r = await guard(() => call('extSetEnabled', { type, id, on: t.checked }));
    if (r) {
      S.ext = r;
      renderExt($('wbBody'));
    }
  }

  function bindExtDrop(body) {
    body.addEventListener('dragover', (e) => {
      const d = $('wbDrop');
      if (!d || S.tab !== 'ext') return;
      e.preventDefault();
      d.classList.add('over');
    });
    body.addEventListener('dragleave', (e) => {
      const d = $('wbDrop');
      if (d && !body.contains(e.relatedTarget)) d.classList.remove('over');
    });
    body.addEventListener('drop', (e) => {
      if (S.tab !== 'ext') return;
      e.preventDefault();
      const d = $('wbDrop');
      if (d) d.classList.remove('over');
      const files = [...((e.dataTransfer && e.dataTransfer.files) || [])];
      const paths = files.map((f) => (api && api.pathForFile ? api.pathForFile(f) : '')).filter(Boolean);
      if (paths.length) installExt(paths);
    });
  }

  async function refreshHub() {
    if (!desk || !desk.otherAi) return;
    try {
      const r = await desk.otherAi.state('');
      if (r && r.ok) S.hub = r.state;
    } catch (_) {}
    renderAgents();
    if (S.panel && S.tab === 'collab') renderCollab($('wbBody'));
  }

  async function loadCollab(peerId) {
    if (!desk || !desk.otherAi || !desk.otherAi.collab) return null;
    try {
      const r = await desk.otherAi.collab(peerId || '');
      return r && r.ok ? r : null;
    } catch (_) {
      return null;
    }
  }

  function renderCollab(body) {
    const peers = (S.hub && S.hub.peers) || [];
    const info = (S.hub && S.hub.info && S.hub.info.sansanCollab) || { ready: false };
    const agents = (S.state && S.state.agents) || [];
    const selKey = S.peerSel;
    const sel = peers.find((p) => p.id === selKey || p.name.toLowerCase() === selKey) || null;
    const agent = sel ? agents.find((a) => a.key === sel.name.toLowerCase()) : agents.find((a) => a.key === selKey) || null;
    const list = peers.map((p) => '<button type="button" class="wb-peer' + (sel && sel.id === p.id ? ' on' : '') + '" data-peer="' + esc(p.id) + '" style="--c:' + esc(p.color || '') + '"><i></i><span><b>' + esc(p.name) + '</b><small>' + esc(p.kind) + ' · ' + (p.online ? '在线' : '离线') + (p.sansanBriefing ? ' · P' + esc(String(p.sansanBriefing.profileRev)) : '') + '</small></span><label class="wb-switch" title="遵守 Sansan 约定"><input type="checkbox" data-peer-enforce="' + esc(p.id) + '"' + (p.sansanEnforced ? ' checked' : '') + (p.sansanEnforced == null ? ' disabled' : '') + ' /><span class="wb-track"></span></label></button>').join('') || '<div class="wb-hint">—</div>';
    let detail = '';
    if (sel) {
      const br = sel.sansanBriefing || {};
      const c = S.collab && S.collab.peer && S.collab.peerId === sel.id ? S.collab.peer : null;
      const notes = c && Array.isArray(c.notes) ? c.notes : [];
      detail =
        '<div class="wb-h2"><span>' + esc(sel.name) + '</span><span class="wb-badge' + (br.delivered ? ' ok' : ' warn') + '">P' + esc(String(br.profileRev == null ? '—' : br.profileRev)) + (br.delivered ? ' · ' + esc(String(br.delivered.rev)) : '') + '</span></div>' +
        '<div class="wb-form" id="wbBrief" data-peer="' + esc(sel.id) + '">' +
        '<label>身份<input id="wbBRole" value="' + esc(br.role || '') + '" /></label>' +
        '<label>职责<textarea id="wbBDuty" rows="3">' + esc(br.duty || '') + '</textarea></label>' +
        '<label>长期需求 / 规则<textarea id="wbBRules" rows="4">' + esc(br.rules || '') + '</textarea></label>' +
        '<label>注意事项<textarea id="wbBNote" rows="2"></textarea></label>' +
        (notes.length ? '<ul class="wb-recent">' + notes.slice(-8).map((n) => '<li>· ' + esc(n.text || n) + '</li>').join('') + '</ul>' : '') +
        '<div class="wb-row2"><button type="button" class="wb-btn primary" id="wbBSave"' + (info.ready ? '' : ' disabled') + '>保存并下发</button></div></div>';
    }
    if (agent) {
      detail +=
        '<div class="wb-h2"><span>MCP</span><span class="wb-badge">' + esc(agent.client || agent.name) + '</span></div>' +
        '<div class="wb-row2">' + PERMS.map(([k, l, tip]) => '<label class="wb-switch' + (k === 'software' ? ' red' : '') + '" title="' + esc(tip) + '"><input type="checkbox" data-agent-perm="' + esc(agent.key) + ':' + k + '"' + (agent.perms[k] ? ' checked' : '') + ' /><span class="wb-track"></span><span>' + l + '</span></label>').join('') + '</div>' +
        '<div class="wb-h2"><span>写入</span><span class="wb-badge">' + agent.writes + '</span><span class="wb-badge">读 ' + agent.reads + '</span>' + (agent.denied ? '<span class="wb-badge warn">拒 ' + agent.denied + '</span>' : '') + '</div>' +
        '<ul class="wb-recent">' + (agent.recent || []).map((r) => '<li>' + esc(timeLabel(r.at)) + '  ' + esc(r.rel) + (r.block ? ' · ' + esc(r.block) : '') + '</li>').join('') + '</ul>';
    }
    body.innerHTML = '<div class="wb-scroll"><div class="wb-cgrid"><div>' +
      '<div class="wb-h2"><span>默认</span></div><div class="wb-card"><div><h4>遵守 Sansan 约定</h4></div><div class="wb-acts"><label class="wb-switch"><input type="checkbox" id="wbEnforceDefault"' + (info.defaultEnforce ? ' checked' : '') + (info.ready ? '' : ' disabled') + ' /><span class="wb-track"></span></label></div></div>' +
      '<div class="wb-h2"><span>本机 AI</span><span class="wb-badge">' + peers.length + '</span></div>' + list + '</div><div>' + detail + '</div></div></div>';
  }

  async function collabClick(e) {
    const t = e.target.closest('button,input');
    if (!t) return;
    if (t.matches('input')) return;
    if (t.dataset.peer && !t.closest('#wbBrief')) {
      S.peerSel = t.dataset.peer;
      const c = await loadCollab(t.dataset.peer);
      S.collab = c ? { peerId: t.dataset.peer, peer: c.peer } : null;
      return renderCollab($('wbBody'));
    }
    if (t.id === 'wbBSave') {
      const peerId = $('wbBrief').dataset.peer;
      const r = await desk.otherAi.setBriefing(peerId, { role: $('wbBRole').value, duty: $('wbBDuty').value, rules: $('wbBRules').value, note: $('wbBNote').value });
      if (!r || !r.ok) return toast((r && r.error) || '保存失败', true);
      toast('P' + r.rev);
      const c = await loadCollab(peerId);
      S.collab = c ? { peerId, peer: c.peer } : null;
      await refreshHub();
    }
  }

  async function collabChange(e) {
    const t = e.target;
    if (t.id === 'wbEnforceDefault') {
      const r = await desk.otherAi.setEnforceDefault(t.checked);
      if (!r || !r.ok) toast((r && r.error) || '协作内核未就绪', true);
      return refreshHub();
    }
    if (t.dataset.peerEnforce) {
      const r = await desk.otherAi.setEnforce(t.dataset.peerEnforce, t.checked);
      if (!r || !r.ok) toast((r && r.error) || '协作内核未就绪', true);
      return refreshHub();
    }
    if (t.dataset.agentPerm) {
      const [key, perm] = t.dataset.agentPerm.split(':');
      const a = S.state.agents.find((x) => x.key === key);
      const res = await guard(() => call('setPerm', { name: a.name, perm, on: t.checked }));
      if (res) Object.assign(a, res);
      renderAgents();
    }
  }

  async function renderArchive(body) {
    const p = project();
    if (!p) {
      body.innerHTML = '<div class="wb-scroll"><div class="wb-hint">—</div></div>';
      return;
    }
    const a = await guard(() => call('archiveList', { project: p.id }));
    if (!a || S.tab !== 'archive') return;
    S.archive = a;
    const groups = a.groups.map((g) => '<div class="wb-h2"><span>' + esc(g.cat) + '</span><span class="wb-badge">' + g.files.length + '</span></div>' + g.files.slice(0, 400).map((f) => '<div class="wb-afile" data-apath="' + esc(f.path) + '"><span>' + esc(f.rel) + '</span><em>' + esc(f.origin ? '← ' + f.origin : sizeLabel(f.size)) + '</em>' + (f.origin ? '<button type="button" class="wb-btn" data-arestore="' + esc(f.path) + '">还原</button>' : '<span></span>') + '</div>').join('')).join('');
    const view = S.archiveView ? '<div class="wb-h2"><span>' + esc(S.archiveView.path) + '</span></div><div class="wb-hview" style="max-height:50vh">' + String(S.archiveView.text).split('\n').map((l) => '<div>' + (esc(l) || ' ') + '</div>').join('') + '</div>' : '';
    body.innerHTML = '<div class="wb-scroll"><div class="wb-row2"><code class="wb-code-inline" style="flex:1">' + esc(a.dir) + '</code><button type="button" class="wb-btn" id="wbAReveal"' + (a.exists ? '' : ' disabled') + '>打开</button><button type="button" class="wb-btn" id="wbAMoveOut"' + (a.exists ? '' : ' disabled') + '>移出…</button></div>' + groups + view + '</div>';
    tabBadge('archive', a.total, '');
  }

  async function archiveClick(e) {
    const t = e.target.closest('button,.wb-afile');
    if (!t) return;
    const p = project();
    if (t.dataset.arestore) {
      e.stopPropagation();
      const r = await guard(() => call('archiveRestore', { project: p.id, path: t.dataset.arestore }));
      if (r) toast(r.to);
      S.archiveView = null;
      renderArchive($('wbBody'));
      return rescan();
    }
    if (t.id === 'wbAReveal') return call('reveal', { path: S.archive.dir + '/manifest.json' }).catch(() => {});
    if (t.id === 'wbAMoveOut') {
      const r = await guard(() => call('pick', { kind: 'folder' }));
      if (!r || r.canceled || !r.paths.length) return;
      const res = await guard(() => call('archiveMoveOut', { project: p.id, dest: r.paths[0] }));
      if (res) toast(res.to);
      S.archiveView = null;
      renderArchive($('wbBody'));
      return rescan();
    }
    if (t.dataset.apath) {
      const r = await guard(() => call('archiveRead', { project: p.id, path: t.dataset.apath }));
      if (r) {
        S.archiveView = r;
        renderArchive($('wbBody'));
      }
    }
  }

  function bindPanel() {
    const p = $('wbPanel');
    p.addEventListener('click', (e) => {
      const tab = e.target.closest('[data-tab]');
      if (tab) {
        S.tab = tab.dataset.tab;
        if (S.tab === 'ext') S.ext = null;
        if (S.tab === 'collab') refreshHub();
        return renderPanel();
      }
      if (e.target.closest('#wbClose')) return closePanel();
      if (S.tab === 'files') filesClick(e);
      else if (S.tab === 'ext') extClick(e);
      else if (S.tab === 'collab') collabClick(e);
      else archiveClick(e);
    });
    p.addEventListener('change', async (e) => {
      if (e.target.id === 'wbDevToggle') {
        const st = await guard(() => call('setDevMode', { on: e.target.checked }));
        if (st) S.state = st;
        applyDevDot();
        renderAgents();
        return;
      }
      if (S.tab === 'files') filesChange(e);
      else if (S.tab === 'ext') extChange(e);
      else if (S.tab === 'collab') collabChange(e);
    });
    bindExtDrop(p);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && S.panel && !document.querySelector('.settings:not([hidden]), .oai-panel:not([hidden])')) closePanel();
    });
  }

  async function refreshState() {
    if (!api) return;
    try {
      S.state = await call('state');
    } catch (_) {
      return;
    }
    applyDevDot();
    renderAgents();
    renderProjects();
  }

  function onEvent(ev) {
    if (!ev || !ev.type) return;
    if (ev.type === 'activity') return onActivity(ev);
    if (ev.type === 'agents' || ev.type === 'state') {
      refreshState().then(() => {
        if (S.panel && S.tab === 'collab') renderCollab($('wbBody'));
      });
      return;
    }
    if (ev.type === 'blocks') {
      if (S.docs.has(ev.rel)) scheduleDocReload(ev.rel);
      scheduleRescan();
      return;
    }
    if (ev.type === 'ext' && S.panel && S.tab === 'ext') {
      loadExt().then(() => renderExt($('wbBody')));
    }
  }

  async function init() {
    if (!mount()) return;
    renderBottomShell();
    panelShell();
    bindGroups();
    bindAgents();
    bindBottom();
    bindPanel();
    renderAgents();
    renderList();
    if (api) {
      api.onEvent(onEvent);
      await refreshState();
      bindSplit();
      if (desk.otherAi && desk.otherAi.onEvent) desk.otherAi.onEvent(() => refreshHub());
      await refreshHub();
      await rescan();
    } else bindSplit();
  }

  window.SansanWorkbench = {
    state: () => S,
    openPanel,
    closePanel,
    setFill,
    setAllGroups,
    openDoc,
    rescan,
    refresh: refreshState,
    importFolder,
    activity: onActivity,
    ready: null,
  };

  const start = () => {
    window.SansanWorkbench.ready = init().catch((err) => console.error('[workbench]', err));
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
