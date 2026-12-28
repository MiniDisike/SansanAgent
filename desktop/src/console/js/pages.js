'use strict';

/* Sansan 总调度台 · 四页：总览 / 插件 / 协作 / 归档 */
(function () {
  const SC = window.SansanConsole;
  const api = SC.api;
  const $ = SC.$;
  const $$ = SC.$$;

  const AI_COLORS = ['var(--violet)', 'var(--cobalt)', 'var(--green)', 'var(--amber)', 'var(--teal)', 'var(--coral)'];
  const ECO_LABEL = { openclaw: 'OpenClaw', claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', hermes: 'Hermes' };
  const COMPAT_LABEL = { native: '原生', bridged: '桥接', 'read-only': '只读' };
  const CAT_LABEL = { annotations: '注释', 'block-history': '块历史', blocks: '块', notes: '笔记', 'production-docs': '生产资料', replaced: '替换' };
  const CAT_COLOR = { annotations: 'var(--teal)', 'block-history': 'var(--amber)', blocks: 'var(--violet)', notes: 'var(--green)', 'production-docs': 'var(--violet)', replaced: 'var(--coral)' };
  const GATE_KIND = { denied: ['拒绝', 'r'], briefing: ['简报', 'v'], mode: ['约定', 'c'], lock: ['锁', 'a'], summary: ['摘要', 'n'] };
  const ACTIVE_MS = 8000;

  const S = {
    view: 'dispatch',
    ovRange: 'live',
    activity: [],
    byAi: new Map(),
    series: { connected: [], writing: [], pending: [], agents: [], projects: [] },
    scan: null,
    scanProject: '',
    scanAt: 0,
    health: '',
    ext: null,
    pFilter: 'all',
    pQuery: '',
    extMsg: null,
    market: null,
    extUrlOpen: false,
    delArm: '',
    delTimer: 0,
    collab: null,
    peerId: '',
    briefDirty: false,
    logsOpen: false,
    archive: null,
    arcSel: '',
    arcView: null,
    arcArm: '',
    arcTimer: 0,
    exportDest: '',
    exportTimer: 0,
    busy: {},
    gen: { ov: 0, collab: 0, arc: 0 },
  };

  function errMsg(e) {
    return e && e.message ? e.message : String(e || '未知错误');
  }
  function initial(name) {
    const s = String(name || '?').trim();
    return s ? s.slice(0, 1).toUpperCase() : '?';
  }
  function safeColor(c, i) {
    const s = String(c || '');
    if (/^#[0-9a-f]{3,8}$/i.test(s) || /^var\(--[a-z0-9-]+\)$/i.test(s) || /^rgba?\([^)]*\)$/i.test(s)) return s;
    return AI_COLORS[(i || 0) % AI_COLORS.length];
  }
  function colorFor(id) {
    const s = String(id || '');
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return AI_COLORS[h % AI_COLORS.length];
  }
  function aiKey(name) {
    return String(name || '').trim().toLowerCase();
  }
  function pnum(rev) {
    const m = /^P(\d+)/.exec(String(rev || ''));
    return m ? Number(m[1]) : 0;
  }
  function sizeText(v) {
    return typeof v === 'number' ? SC.fmtBytes(v) : String(v == null ? '' : v);
  }
  function setBusy(key, on) {
    if (on) S.busy[key] = true;
    else delete S.busy[key];
  }
  function isBusy(key) {
    return !!S.busy[key];
  }
  function activeProjectId() {
    const wb = SC.store.wb || {};
    return wb.active || '';
  }
  function pageMsg(page, text, cls) {
    const host = $('#v-' + page + ' .pg-b');
    if (!host) return;
    let el = host.querySelector(':scope > .pline');
    if (!el) {
      el = document.createElement('div');
      el.className = 'pline';
      host.insertBefore(el, host.firstChild);
    }
    el.className = 'pline' + (cls ? ' ' + cls : '');
    el.innerHTML = text ? (cls === 'err' ? SC.ic('x') : cls === 'ok' ? SC.ic('check') : '') + SC.esc(text) : '';
  }

  /* ── 活动历史 ─────────────────────────────────────── */
  function addActivity(item) {
    if (!item || !item.rel) return;
    const at = Number(item.at) || Date.now();
    const by = String(item.by || '');
    const rel = String(item.rel);
    const project = String(item.project || '');
    for (let i = S.activity.length - 1; i >= 0 && i >= S.activity.length - 40; i--) {
      const x = S.activity[i];
      if (x.at === at && x.by === by && x.rel === rel) return;
    }
    const it = { at, by, rel, project };
    S.activity.push(it);
    if (S.activity.length > 600) S.activity.shift();
    if (by) {
      const k = aiKey(by);
      const list = S.byAi.get(k) || [];
      list.push(it);
      if (list.length > 80) list.shift();
      S.byAi.set(k, list);
    }
  }

  function seedAgents(wb) {
    if (!wb) return;
    (wb.agents || []).forEach((a) => {
      (a.recent || []).forEach((r) => {
        if (!r || !r.rel) return;
        const at = typeof r.at === 'number' ? r.at : Date.parse(r.at) || Date.now();
        addActivity({ at, by: a.name, rel: r.rel, project: r.project || wb.active || '' });
      });
    });
  }

  function rangeStart(range, now) {
    if (range === 'day') {
      const d = new Date(now);
      d.setHours(0, 0, 0, 0);
      return d.getTime();
    }
    if (range === 'week') return now - 7 * 864e5;
    return now - 5 * 60e3;
  }
  function rangeLabel(range) {
    if (range === 'day') return '今日';
    if (range === 'week') return '近 7 天';
    return '近 5 分钟';
  }

  /* ── 总览 ─────────────────────────────────────────── */
  function recordSeries(patch) {
    Object.keys(patch).forEach((k) => {
      const arr = S.series[k];
      if (!arr) return;
      const v = Number(patch[k]) || 0;
      if (arr.length && arr[arr.length - 1] === v) return;
      arr.push(v);
      if (arr.length > 16) arr.shift();
    });
  }

  function sparkHtml(k) {
    const vals = k.spark || k.series || null;
    if (!vals || vals.length < 3) return '';
    const max = Math.max.apply(null, vals) || 1;
    return '<div class="spark" style="--c:' + k.color + '">' + vals.map((v) => '<i style="height:' + Math.max(8, Math.round((Number(v) || 0) / max * 100)) + '%"></i>').join('') + '</div>';
  }
  function kpiHtml(k) {
    return '<div class="kpi"><span>' + SC.esc(k.label) + '</span><b' + (k.tone ? ' style="color:' + k.tone + '"' : '') + '>' + SC.esc(k.value) + (k.sub ? '<small>' + SC.esc(k.sub) + '</small>' : '') + '</b>' + sparkHtml(k) + '</div>';
  }

  function gatewayState() {
    const g = SC.store.gateway || {};
    if (g.state && g.state !== 'unknown') return g.state;
    if (SC.demo.on && SC.demo.gateways) return SC.demo.gateways.state;
    return S.health || 'unknown';
  }
  function gatewayLabel() {
    const s = gatewayState();
    if (s === 'ready' || s === 'external') return '已连接';
    if (s === 'starting') return '连接中';
    if (s === 'unknown') return '待连接';
    return '未连接';
  }
  function gatewayColor() {
    const s = gatewayState();
    return s === 'ready' || s === 'external' ? 'var(--green)' : s === 'starting' ? 'var(--amber)' : 'var(--ink3)';
  }
  function pendingCount() {
    const stats = (S.scan && S.scan.stats) || {};
    return Object.keys(stats).reduce((n, k) => n + (Number(stats[k] && stats[k].pending) || 0), 0);
  }

  function aiRows(start, now) {
    const wb = SC.store.wb || {};
    const hub = SC.store.hub || {};
    const peers = hub.peers || [];
    const agents = wb.agents || [];
    const byPeer = new Map(peers.map((p) => [p.id, p]));
    const rows = [];
    const index = new Map();
    peers.forEach((p, i) => {
      const row = { name: p.name, kind: p.kind || 'MCP', color: safeColor(p.color, i), online: !!p.online, writes: 0, file: '', spans: [], status: 'off', key: aiKey(p.name) };
      index.set(row.key, row);
      rows.push(row);
    });
    agents.forEach((a, i) => {
      const k = aiKey(a.name);
      let row = index.get(k);
      if (!row) {
        row = { name: a.name, kind: a.client || a.kind || 'MCP', color: safeColor(a.color, peers.length + i), online: false, writes: 0, file: '', spans: [], status: 'off', key: k };
        index.set(k, row);
        rows.push(row);
      }
      row.writes = Number(a.writes) || row.writes;
      row.kind = row.kind || a.client || a.kind || 'MCP';
      const p = a.peerId ? byPeer.get(a.peerId) : null;
      if (p && p.online) row.online = true;
    });
    const span = Math.max(1, now - start);
    rows.forEach((row) => {
      const list = (S.byAi.get(row.key) || []).filter((e) => e.at >= start);
      list.sort((a, b) => a.at - b.at);
      row.spans = list.slice(-48).map((e) => {
        const pct = SC.clamp((e.at - start) / span * 100, 0, 99);
        return { start: pct, end: Math.min(100, pct + 1.4), live: now - e.at < ACTIVE_MS };
      });
      const last = list[list.length - 1];
      row.file = last ? last.rel : '';
      row.writing = !!last && now - last.at < ACTIVE_MS;
      row.status = row.writing ? 'writing' : row.online ? 'idle' : 'off';
    });
    return rows;
  }

  function agRow(r) {
    const spans = (r.spans || []).map((s) => '<i class="' + (s.live ? 'live' : '') + '" style="left:' + s.start.toFixed(2) + '%;width:' + Math.max(0.6, s.end - s.start).toFixed(2) + '%"></i>').join('');
    const chip = r.status === 'writing' ? '<span class="chip a">写入中</span>' : r.status === 'idle' ? '<span class="chip g">空闲</span>' : '<span class="chip n">未连接</span>';
    return '<div class="agrow" style="--c:' + r.color + '">' +
      '<div class="agn"><span class="av" style="background:' + r.color + ';margin:0">' + SC.esc(initial(r.name)) + '</span><div><b>' + SC.esc(r.name) + '</b><small>' + SC.esc(r.kind || '') + '</small></div></div>' +
      '<div class="track">' + spans + '<span class="now" style="right:0"></span></div>' +
      '<span class="mono ag-cell" style="color:var(--ink2)">' + SC.esc(r.file || '—') + '</span>' +
      '<span class="mono ag-cell">' + SC.ic('pen') + ' ' + SC.esc(String(r.writes || 0)) + '</span>' +
      chip + '</div>';
  }

  function matrixFiles(events) {
    const files = ((S.scan && S.scan.files) || []).filter((f) => !f.archive);
    const counts = new Map();
    files.forEach((f) => counts.set(f.rel, 0));
    events.forEach((e) => {
      if (counts.has(e.rel)) counts.set(e.rel, counts.get(e.rel) + 1);
    });
    return files.slice().sort((a, b) => (counts.get(b.rel) || 0) - (counts.get(a.rel) || 0)).slice(0, 6);
  }
  function cellState(key, rel, start, now) {
    const list = (S.byAi.get(key) || []).filter((e) => e.at >= start);
    const base = String(rel).split('/').pop();
    let last = 0;
    let hit = false;
    list.forEach((e) => {
      if (e.rel === rel || String(e.rel).split('/').pop() === base) {
        hit = true;
        if (e.at > last) last = e.at;
      }
    });
    if (!hit) return '';
    return now - last < ACTIVE_MS ? 'w' : 'c';
  }
  function renderMatrix(rows, start, now) {
    const el = $('#matrix');
    if (!el) return;
    const wb = SC.store.wb || {};
    const proj = (wb.projects || []).find((p) => p.id === wb.active) || (S.scan && S.scan.project) || null;
    const files = matrixFiles(S.activity.filter((e) => e.at >= start));
    const mx = $('#mxProj');
    if (mx) mx.textContent = proj ? (proj.name || proj.id) : '';
    if (!files.length) {
      el.style.gridTemplateColumns = '1fr';
      el.innerHTML = '<div class="mx-empty">暂无文件 · 打开项目后显示占用矩阵</div>';
      return;
    }
    const showRows = rows.slice(0, 8);
    const cells = showRows.map((r) => files.map((f) => cellState(r.key, f.rel, start, now)));
    if (!showRows.length || !cells.some((row) => row.some(Boolean))) {
      el.style.gridTemplateColumns = '1fr';
      el.innerHTML = '<div class="mx-empty"><span class="mx-empty-t">暂无 AI 占用 · 当前全部空闲</span><div class="mx-empty-files">' +
        files.map((f) => '<span class="mx-file" title="' + SC.esc(f.rel) + '"><b>' + SC.esc(String(f.name || f.rel).replace(/\.[^.]+$/, '')) + '</b><span class="chip n">空闲</span></span>').join('') +
        '</div></div>';
      return;
    }
    el.style.gridTemplateColumns = '130px repeat(' + files.length + ',1fr)';
    files.forEach((f, j) => {
      const writers = [];
      cells.forEach((c, i) => { if (c[j] === 'w') writers.push(i); });
      if (writers.length > 1) writers.forEach((i) => { cells[i][j] = 'x'; });
    });
    let html = '<div class="mh"></div>' + files.map((f) => '<div class="mh" title="' + SC.esc(f.rel) + '">' + SC.esc(String(f.name || f.rel).replace(/\.[^.]+$/, '')) + '</div>').join('');
    html += showRows.map((r, i) => '<div style="font-weight:500;gap:7px"><i class="bar3" style="background:' + r.color + '"></i>' + SC.esc(r.name) + '</div>' + files.map((f, j) => {
      const v = cells[i][j];
      const title = r.name + ' · ' + f.rel + (v === 'w' ? ' · 写入中' : v === 'c' ? ' · 最近修改' : v === 'x' ? ' · 冲突' : '');
      return '<div style="--c:' + r.color + '" title="' + SC.esc(title) + '"><span class="cell ' + v + '"></span></div>';
    }).join('')).join('');
    el.innerHTML = html;
  }

  function projectRows(wb) {
    const projects = wb.projects || [];
    const agents = (wb.agents || []).length;
    const seen = new Map();
    S.activity.forEach((e) => {
      if (!e.project) return;
      const set = seen.get(e.project) || new Set();
      if (e.by) set.add(aiKey(e.by));
      seen.set(e.project, set);
    });
    return projects.map((p, i) => ({
      name: p.name || p.id,
      path: p.root || '',
      color: safeColor(p.color, i),
      meta: (p.id === wb.active ? agents : (seen.get(p.id) ? seen.get(p.id).size : 0)) + ' AI',
      chip: p.id === wb.active ? 'g' : 'n',
      status: p.id === wb.active ? '当前' : '待命',
    }));
  }
  function renderProjects(rows) {
    const n = $('#projN');
    if (n) n.textContent = String(rows.length);
    const box = $('#projs');
    if (!box) return;
    box.innerHTML = rows.length ? rows.map((p) => '<div class="crow"><span class="pic" style="background:' + p.color + '">' + SC.esc(initial(p.name)) + '</span><div class="agn"><div><b>' + SC.esc(p.name) + '</b><small title="' + SC.esc(p.path) + '">' + SC.esc(p.path) + '</small></div></div><span class="mono" style="font-size:11px;color:var(--ink3)">' + SC.esc(p.meta) + '</span><span class="chip ' + p.chip + '">' + SC.esc(p.status) + '</span></div>').join('') : '<div class="aempty">暂无项目</div>';
  }

  async function ensureScan(project) {
    const now = Date.now();
    if (S.scan && S.scanProject === project && now - S.scanAt < 2000) return S.scan;
    S.scanAt = now;
    const res = await api.wbSafe('scan', { project }, null);
    if (res) {
      S.scan = res;
      S.scanProject = project;
    }
    return S.scan;
  }

  function renderOverviewDemo() {
    const d = SC.demo.OVERVIEW;
    $('#kpis').innerHTML = d.kpis.map(kpiHtml).join('');
    $('#agRange').textContent = rangeLabel(S.ovRange);
    $('#agrows').innerHTML = d.tracks.map((t) => agRow({
      name: t.name,
      kind: t.sub,
      color: safeColor((SC.demo.AG[t.k] || {}).c),
      spans: (t.spans || []).map((s) => ({ start: s[0], end: s[1], live: !!s[2] })),
      file: t.file,
      writes: t.n,
      status: t.live ? (t.sub === '未连接' ? 'off' : 'writing') : 'off',
    })).join('');
    const files = d.matrixFiles || [];
    const keys = Object.keys(d.matrix || {});
    const el = $('#matrix');
    el.style.gridTemplateColumns = '130px repeat(' + Math.max(1, files.length) + ',1fr)';
    $('#mxProj').textContent = SC.demo.project.name + '/src';
    el.innerHTML = '<div class="mh"></div>' + files.map((f) => '<div class="mh">' + SC.esc(f.replace(/\.[^.]+$/, '')) + '</div>').join('') +
      keys.map((k) => {
        const a = SC.demo.AG[k] || {};
        return '<div style="font-weight:500;gap:7px"><i class="bar3" style="background:' + safeColor(a.c) + '"></i>' + SC.esc(a.n || k) + '</div>' + (d.matrix[k] || []).map((v) => '<div style="--c:' + safeColor(a.c) + '"><span class="cell ' + SC.esc(v) + '"></span></div>').join('');
      }).join('');
    $('#projN').textContent = String(d.projects.length);
    $('#projs').innerHTML = d.projects.map((p) => '<div class="crow"><span class="pic" style="background:' + safeColor(p.c) + '">' + SC.esc(initial(p.n)) + '</span><div class="agn"><div><b>' + SC.esc(p.n) + '</b><small title="' + SC.esc(p.p) + '">' + SC.esc(p.p) + '</small></div></div><span class="mono" style="font-size:11px;color:var(--ink3)">' + SC.esc(p.meta) + '</span><span class="chip ' + SC.esc(p.chip) + '">' + SC.esc(p.st) + '</span></div>').join('');
  }

  function renderOverview() {
    const wb = SC.store.wb || {};
    const hub = SC.store.hub || {};
    const now = Date.now();
    const start = rangeStart(S.ovRange, now);
    const rows = aiRows(start, now);
    const peers = hub.peers || [];
    const online = typeof hub.onlineCount === 'number' ? hub.onlineCount : peers.filter((p) => p.online).length;
    const pending = pendingCount();
    recordSeries({ connected: online, writing: rows.filter((r) => r.writing).length, pending, agents: (wb.agents || []).length, projects: (wb.projects || []).length });
    const kpis = [
      { label: '已连接 AI', value: String(online), sub: ' / ' + peers.length, color: 'var(--green)', series: S.series.connected },
      { label: '本地 AI', value: String((wb.agents || []).length), color: 'var(--violet)', series: S.series.agents },
      { label: '项目', value: String((wb.projects || []).length), color: 'var(--cobalt)', series: S.series.projects },
      { label: '待确认', value: String(pending), color: 'var(--amber)', series: S.series.pending },
      { label: '网关', value: gatewayLabel(), tone: gatewayColor() },
    ];
    $('#kpis').innerHTML = kpis.map(kpiHtml).join('');
    $('#agRange').textContent = rangeLabel(S.ovRange);
    $('#agrows').innerHTML = rows.length ? rows.map(agRow).join('') : '<div class="aempty">暂无接入的 AI</div>';
    renderMatrix(rows, start, now);
    renderProjects(projectRows(wb));
  }

  async function refreshOverview() {
    if (SC.demo.on) return renderOverviewDemo();
    const gen = ++S.gen.ov;
    if (!SC.store.wb) await SC.store.refreshWb();
    if (!SC.store.hub) await SC.store.refreshHub();
    if (gen !== S.gen.ov) return;
    const wb = SC.store.wb || {};
    const active = wb.active || ((wb.projects || [])[0] || {}).id;
    if (active) await ensureScan(active);
    if (gen !== S.gen.ov) return;
    renderOverview();
  }

  async function probeHealth() {
    try {
      const r = await api.rpc('health', {});
      S.health = r ? 'ready' : 'unknown';
    } catch (_) {
      S.health = 'exited';
    }
    if (S.view === 'overview') renderOverview();
  }

  /* ── 插件 ─────────────────────────────────────────── */
  function extRows() {
    const x = S.ext;
    if (!x) return [];
    const rows = [];
    (x.core || []).forEach((c) => {
      const o = typeof c === 'string' ? { id: c, name: c } : (c || {});
      rows.push({ type: 'core', id: String(o.id || o.name || ''), name: o.name || o.id || '', desc: o.description || '', version: o.version || '', source: '内置', enabled: true, locked: true, tools: Array.isArray(o.tools) ? o.tools : [] });
    });
    (x.plugins || []).forEach((p) => {
      rows.push({ type: 'plugin', id: String(p.id || ''), name: p.name || p.id, desc: p.description || '', version: p.version || '', source: '本地', enabled: p.enabled !== false, exists: p.exists !== false, missingDeps: p.missingDeps || [], tools: p.tools || [] });
    });
    (x.skills || []).forEach((s) => {
      rows.push({ type: 'skill', id: String(s.id || ''), name: s.name || s.id, desc: s.description || '', version: '', source: '本地', enabled: s.enabled !== false, exists: s.exists !== false });
    });
    const rt = x.runtimeSkills;
    const rtN = Array.isArray(rt) ? rt.length : Number(rt) || 0;
    if (rtN) rows.push({ type: 'runtime', id: '__runtime', name: '运行时技能', desc: 'OpenClaw 自带', version: '', source: '内置', enabled: true, locked: true, count: rtN });
    (x.external || []).forEach((d) => {
      rows.push({ type: 'external', id: String(d.id || ''), name: d.name || d.id, desc: d.description || '', version: d.version || '', source: ECO_LABEL[d.ecosystem] || d.ecosystem || '外部', enabled: false, locked: true, ecosystem: d.ecosystem, compat: d.compat, reason: d.reason || '', kind: d.kind || 'plugin' });
    });
    return rows;
  }

  function extVisible() {
    const q = S.pQuery.trim().toLowerCase();
    return extRows().filter((r) => {
      if (S.pFilter === 'skill' && !(r.type === 'skill' || r.type === 'runtime' || (r.type === 'external' && r.kind === 'skill'))) return false;
      if (S.pFilter === 'plugin' && !(r.type === 'plugin' || r.type === 'core' || (r.type === 'external' && r.kind !== 'skill'))) return false;
      if (!q) return true;
      return [r.name, r.id, r.desc, r.source, r.ecosystem, r.version].join(' ').toLowerCase().indexOf(q) >= 0;
    });
  }

  function pluginRow(r) {
    const typeChip = r.type === 'core' ? '<span class="chip n">核心</span>'
      : r.type === 'plugin' ? '<span class="chip c">插件</span>'
        : r.type === 'skill' ? '<span class="chip v">技能</span>'
          : r.type === 'runtime' ? '<span class="chip t">运行时</span>'
            : '<span class="chip t">外部</span>';
    const eco = r.ecosystem ? ' <span class="chip n">' + SC.esc(ECO_LABEL[r.ecosystem] || r.ecosystem) + '</span>' : '';
    const compat = r.compat ? '<span class="chip ' + (r.compat === 'native' ? 'g' : r.compat === 'bridged' ? 'a' : 'r') + '">' + SC.esc(COMPAT_LABEL[r.compat] || r.compat) + '</span>' : '';
    const call = r.type === 'external' ? compat : r.type === 'runtime' ? SC.esc(String(r.count || 0)) : r.tools && r.tools.length ? SC.esc(String(r.tools.length)) : '--';
    const key = r.type + ':' + r.id;
    const toggle = r.locked
      ? '<span class="lock">' + SC.ic('lock') + '锁定</span>'
      : '<button class="toggle' + (r.enabled ? ' on' : '') + '" data-ext-toggle="' + SC.esc(key) + '"' + (isBusy('ext:' + key) ? ' disabled' : '') + '></button>';
    const del = r.locked ? '' : '<button class="ib del' + (S.delArm === key ? ' arm' : '') + '" data-ext-del="' + SC.esc(key) + '"' + (isBusy('ext:' + key) ? ' disabled' : '') + ' title="' + (S.delArm === key ? '再次点击确认卸载' : '卸载') + '">' + SC.ic('trash') + '</button>';
    const missing = r.missingDeps && r.missingDeps.length ? ' <span class="chip a">缺依赖 ' + r.missingDeps.length + '</span>' : '';
    const gone = r.exists === false ? ' <span class="chip r">缺失</span>' : '';
    const reason = r.reason ? ' <span class="chip n" title="' + SC.esc(r.reason) + '">' + SC.esc(r.compat ? (COMPAT_LABEL[r.compat] || r.compat) : '') + '</span>' : '';
    return '<tr>' +
      '<td><div class="pn"><span class="pic" style="background:' + colorFor(r.id) + '">' + SC.esc(String(r.name || r.id).slice(0, 2)) + '</span><div><b title="' + SC.esc(r.name || r.id) + '">' + SC.esc(r.name || r.id) + '</b><small title="' + SC.esc(r.desc || r.id) + '">' + SC.esc(r.desc || r.id) + missing + gone + reason + '</small></div></div></td>' +
      '<td>' + typeChip + eco + '</td>' +
      '<td class="mono" style="font-size:11.5px">' + SC.esc(r.version || '--') + '</td>' +
      '<td style="color:var(--ink2)">' + SC.esc(r.source || '') + '</td>' +
      '<td class="mono" style="font-size:11.5px;color:var(--ink2)">' + call + '</td>' +
      '<td style="text-align:right">' + toggle + '</td>' +
      '<td>' + del + '</td></tr>';
  }

  function renderExtBanner() {
    const host = $('#v-plugins .pg-b');
    if (!host) return;
    let b = $('#extRestart');
    const need = !!(S.ext && S.ext.restartNeeded);
    if (!need) {
      if (b) b.remove();
      return;
    }
    if (!b) {
      b = document.createElement('div');
      b.id = 'extRestart';
      b.className = 'banner';
      host.insertBefore(b, $('#drop') || host.firstChild);
    }
    b.innerHTML = '<i class="ml warn run"></i><span>插件有更改，重启网关后生效</span><span class="sp"></span><button class="btn sm" id="extRestartBtn"' + (isBusy('restart') ? ' disabled' : '') + '>' + SC.ic('power') + ' 重启网关</button>';
  }

  function renderPlugins() {
    const tb = $('#ptable tbody');
    if (!tb) return;
    const rows = extVisible();
    tb.innerHTML = rows.length ? rows.map(pluginRow).join('') : '<tr><td colspan="7" class="pempty">暂无技能或插件</td></tr>';
    renderExtBanner();
    ['instBtn', 'dropFolder'].forEach((id) => {
      const b = $('#' + id);
      if (b) b.disabled = isBusy('install');
    });
    if (S.extMsg) pageMsg('plugins', S.extMsg.text, S.extMsg.cls);
    else pageMsg('plugins', '', '');
  }

  async function loadPlugins(force) {
    if (SC.demo.on && S.ext && !force) return renderPlugins();
    try {
      S.ext = await api.wb('extList', {});
      S.extMsg = null;
    } catch (e) {
      S.ext = S.ext || { core: [], plugins: [], skills: [], runtimeSkills: 0, external: [], restartNeeded: false };
      S.extMsg = { text: '读取失败：' + errMsg(e), cls: 'err' };
    }
    renderPlugins();
  }

  function localExtSet(type, id, on) {
    if (!S.ext) return;
    const arr = type === 'plugin' ? S.ext.plugins : S.ext.skills;
    (arr || []).forEach((p) => { if (p.id === id) p.enabled = on; });
    S.ext.restartNeeded = true;
  }
  function localExtRemove(type, id) {
    if (!S.ext) return;
    if (type === 'plugin') S.ext.plugins = (S.ext.plugins || []).filter((p) => p.id !== id);
    else S.ext.skills = (S.ext.skills || []).filter((s) => s.id !== id);
    S.ext.restartNeeded = true;
  }
  function splitKey(key) {
    const i = String(key).indexOf(':');
    return [String(key).slice(0, i), String(key).slice(i + 1)];
  }

  async function toggleExt(type, id, on) {
    const key = type + ':' + id;
    if (isBusy('ext:' + key)) return;
    setBusy('ext:' + key, true);
    renderPlugins();
    try {
      if (SC.demo.on) {
        localExtSet(type, id, on);
        S.extMsg = { text: id + (on ? ' 已启用' : ' 已停用'), cls: 'ok' };
      } else {
        S.ext = await api.wb('extSetEnabled', { type, id, on });
        S.extMsg = { text: id + (on ? ' 已启用' : ' 已停用'), cls: 'ok' };
      }
    } catch (e) {
      S.extMsg = { text: '切换失败：' + errMsg(e), cls: 'err' };
    } finally {
      setBusy('ext:' + key, false);
      renderPlugins();
    }
  }

  function armDelete(key) {
    if (S.delArm === key) {
      S.delArm = '';
      clearTimeout(S.delTimer);
      return true;
    }
    S.delArm = key;
    clearTimeout(S.delTimer);
    S.delTimer = setTimeout(() => {
      if (S.delArm === key) {
        S.delArm = '';
        renderPlugins();
      }
    }, 3000);
    renderPlugins();
    return false;
  }

  async function removeExt(type, id) {
    const key = type + ':' + id;
    if (isBusy('ext:' + key)) return;
    setBusy('ext:' + key, true);
    renderPlugins();
    try {
      if (SC.demo.on) localExtRemove(type, id);
      else S.ext = await api.wb('extRemove', { type, id });
      S.extMsg = { text: id + ' 已卸载', cls: 'ok' };
    } catch (e) {
      S.extMsg = { text: '卸载失败：' + errMsg(e), cls: 'err' };
    } finally {
      setBusy('ext:' + key, false);
      S.delArm = '';
      renderPlugins();
    }
  }

  async function installExt(sources, replace) {
    if (!sources || !sources.length || isBusy('install')) return;
    setBusy('install', true);
    renderPlugins();
    try {
      if (SC.demo.on) {
        if (!S.ext) S.ext = { core: [], plugins: [], skills: [], external: [], restartNeeded: false };
        const id = 'demo-' + Date.now().toString(36);
        S.ext.plugins = S.ext.plugins || [];
        S.ext.plugins.push({ id, name: 'demo-skill', description: '演示安装', version: '0.1.0', enabled: true });
        S.extMsg = { text: '演示模式：已加入一行本地演示', cls: 'ok' };
      } else {
        const res = await api.wb('extInstall', { sources, replace: !!replace });
        if (res && res.list) S.ext = res.list;
        const ok = ((res && res.installed) || []).map((i) => i.id + (i.missingDeps && i.missingDeps.length ? '（缺依赖）' : '')).join('、');
        const bad = ((res && res.rejected) || []).map((r) => (r.id || String(r.source || '').split(/[\\/]/).pop()) + '：' + (r.error || '失败') + (r.exists ? '（已存在）' : '')).join('；');
        S.extMsg = { text: [ok ? '已安装 ' + ok : '', bad].filter(Boolean).join(' · ') || '没有可安装的内容', cls: bad ? (ok ? '' : 'err') : 'ok' };
      }
    } catch (e) {
      S.extMsg = { text: '安装失败：' + errMsg(e), cls: 'err' };
    } finally {
      setBusy('install', false);
      renderPlugins();
    }
  }

  async function pickExtensions() {
    if (SC.demo.on) return installExt(['demo']);
    try {
      const r = await api.wb('pick', { kind: 'extension' });
      if (!r || r.canceled || !(r.paths || []).length) return;
      await installExt(r.paths);
    } catch (e) {
      S.extMsg = { text: '选择失败：' + errMsg(e), cls: 'err' };
      renderPlugins();
    }
  }

  async function restartExt() {
    if (isBusy('restart')) return;
    setBusy('restart', true);
    renderPlugins();
    try {
      if (SC.demo.on) {
        if (S.ext) S.ext.restartNeeded = false;
        S.extMsg = { text: '演示模式：已标记重启', cls: 'ok' };
      } else {
        await api.wb('restartGateway', {});
        S.ext = await api.wb('extRestarted', {});
        S.extMsg = { text: '网关已重启', cls: 'ok' };
      }
    } catch (e) {
      S.extMsg = { text: '重启失败：' + errMsg(e), cls: 'err' };
    } finally {
      setBusy('restart', false);
      renderPlugins();
    }
  }

  /* ── 通用插件市场 / 远程地址安装 ───────────────────── */
  function setExtUrlOpen(open) {
    S.extUrlOpen = !!open;
    const row = $('#extUrlRow');
    if (row) row.hidden = !S.extUrlOpen;
    if (S.extUrlOpen) {
      const input = $('#extUrlInput');
      if (input) setTimeout(() => input.focus(), 20);
    } else if (S.market) {
      S.market = null;
      renderMarket();
    }
  }

  function renderMarket() {
    const box = $('#extMarket');
    if (!box) return;
    const m = S.market;
    if (!m || !Array.isArray(m.entries) || !m.entries.length) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    const busy = isBusy('install');
    const rows = m.entries.map((e) => {
      const eco = e.ecosystem && e.ecosystem !== 'generic' ? '<span class="chip n">' + SC.esc(ECO_LABEL[e.ecosystem] || e.ecosystem) + '</span>' : '';
      return '<div class="market-row">' +
        '<div class="mi"><b title="' + SC.esc(e.name || e.id) + '">' + SC.esc(e.name || e.id) + (e.version ? ' <span class="mono" style="font-weight:400;color:var(--ink3)">' + SC.esc(e.version) + '</span>' : '') + ' ' + eco + '</b>' +
        '<small title="' + SC.esc(e.description || '') + '">' + SC.esc(e.description || e.source || '') + '</small>' +
        '<em title="' + SC.esc(e.source || '') + '">' + SC.esc(e.source || '') + '</em></div>' +
        '<button class="btn sm" data-mkt-one="' + SC.esc(e.id) + '"' + (busy || !e.source ? ' disabled' : '') + '>' + _iconAdd() + ' 安装</button>' +
        '</div>';
    }).join('');
    box.hidden = false;
    box.innerHTML = '<div class="market-h"><b title="' + SC.esc(m.source || m.name || '') + '">' + SC.esc(m.name || '插件市场') + '</b>' +
      '<small>' + m.entries.length + ' 项</small>' +
      '<span class="sp"><button class="btn sm grn" id="extMktAll"' + (busy ? ' disabled' : '') + '>' + _iconAdd() + ' 安装全部</button>' +
      '<button class="btn sm" id="extMktClose">关闭</button></span></div>' + rows;
  }

  // 复用页面已有 SVG 图标
  function _iconAdd() {
    return '<svg class="i s"><use href="#plus"/></svg>';
  }

  async function submitExtUrl() {
    const input = $('#extUrlInput');
    const source = String((input && input.value) || '').trim();
    if (!source) {
      SC.toast('请先粘贴插件市场或插件地址');
      if (input) input.focus();
      return;
    }
    if (isBusy('install')) return;
    setBusy('install', true);
    S.market = null;
    renderMarket();
    renderPlugins();
    let marketErr = '';
    try {
      if (SC.demo.on) {
        S.market = { name: '演示市场', source, entries: [{ id: 'demo-skill', name: 'demo-skill', description: '演示安装（真实模式会解析市场清单 / 远程压缩包）', ecosystem: 'openclaw', source }] };
        S.extMsg = { text: '演示模式：已解析地址', cls: 'ok' };
      } else {
        const info = await api.wb('extMarket', { source });
        S.market = Object.assign({ source }, info || {});
        S.extMsg = { text: '已解析插件市场「' + (S.market.name || source) + '」，共 ' + ((S.market.entries || []).length) + ' 项', cls: 'ok' };
      }
    } catch (e) {
      marketErr = errMsg(e);
    } finally {
      setBusy('install', false);
      renderPlugins();
      renderMarket();
    }
    // 不是市场清单：按普通远程包 / 仓库 / npm 包直接安装
    if (marketErr) {
      if (/不是插件市场清单/.test(marketErr)) {
        await installExt([source]);
      } else {
        S.extMsg = { text: '解析失败：' + marketErr, cls: 'err' };
        renderPlugins();
      }
    }
  }

  async function installMarketSel(ids) {
    const m = S.market;
    if (!m || !m.source || isBusy('install')) return;
    const list = (ids && ids.length ? ids : (m.entries || []).map((e) => e.id)).filter(Boolean);
    if (!list.length) return;
    setBusy('install', true);
    renderPlugins();
    renderMarket();
    try {
      if (SC.demo.on) {
        if (!S.ext) S.ext = { core: [], plugins: [], skills: [], external: [], restartNeeded: false };
        S.ext.plugins = S.ext.plugins || [];
        const id = 'demo-' + Date.now().toString(36);
        S.ext.plugins.push({ id, name: list[0], description: '演示安装', version: '0.1.0', enabled: true });
        S.extMsg = { text: '演示模式：已加入一行本地演示', cls: 'ok' };
      } else {
        const res = await api.wb('extMarketInstall', { source: m.source, ids: list, replace: false });
        if (res && res.list) S.ext = res.list;
        const ok = ((res && res.installed) || []).map((i) => i.id + (i.missingDeps && i.missingDeps.length ? '（缺依赖）' : '')).join('、');
        const bad = ((res && res.rejected) || []).map((r) => (r.id || String(r.source || '').split(/[\\/]/).pop()) + '：' + (r.error || '失败') + (r.exists ? '（已存在）' : '')).join('；');
        S.extMsg = { text: [ok ? '已安装 ' + ok : '', bad].filter(Boolean).join(' · ') || '没有可安装的内容', cls: bad ? (ok ? '' : 'err') : 'ok' };
      }
    } catch (e) {
      S.extMsg = { text: '安装失败：' + errMsg(e), cls: 'err' };
    } finally {
      setBusy('install', false);
      renderPlugins();
      renderMarket();
    }
  }

  /* ── 协作 ─────────────────────────────────────────── */
  function ensurePeerSelect(peers) {
    let sel = $('#peerSel');
    if (!sel) {
      const sp = $('#v-collab .pg-h .sp');
      if (!sp) return null;
      sel = SC.el('select', { id: 'peerSel', class: 'psel', title: '选择其它 AI' });
      sp.insertBefore(sel, sp.firstChild);
      sel.addEventListener('change', () => {
        S.peerId = sel.value;
        S.briefDirty = false;
        loadCollab(true);
      });
    }
    const list = peers || [];
    sel.style.display = list.length > 1 ? '' : 'none';
    sel.innerHTML = list.map((p) => '<option value="' + SC.esc(p.id) + '"' + (p.id === S.peerId ? ' selected' : '') + '>' + SC.esc(p.name) + '</option>').join('');
    return sel;
  }

  function setDirty(on) {
    S.briefDirty = !!on;
    const el = $('#sync');
    if (!el) return;
    el.className = 'sync' + (on ? ' pend' : '');
    el.innerHTML = '<i></i>' + (on ? '未发布' : '已同步');
  }

  function setBriefVer(value) {
    const el = $('#verB');
    if (!el) return;
    const none = value == null || value === '';
    el.textContent = none ? '未发布' : String(value);
    el.classList.toggle('none', none);
  }

  function bsec(label, sub, inner, opts) {
    const o = opts || {};
    return '<div class="bsec"><label>' + SC.esc(label) + '<small>' + SC.esc(sub) + '</small></label><div class="ed' + (o.ro ? ' ro' : '') + '"' +
      (o.field ? ' contenteditable spellcheck="false" data-b="' + SC.esc(o.field) + '"' : '') + '>' + inner + '</div></div>';
  }

  function renderBrief(sel, cp, force) {
    if (!force) return;
    const body = $('#briefBody');
    if (!body) return;
    const br = (sel && sel.sansanBriefing) || {};
    const id = (cp && cp.identity) || {};
    const notes = (cp && cp.notes) || [];
    if (!sel && !cp) {
      body.innerHTML = '<div class="aempty">暂无简报</div>';
      setBriefVer(null);
      $('#briefSha').textContent = '';
      setDirty(false);
      return;
    }
    const name = id.name || (sel && sel.name) || '';
    const role = id.role != null ? id.role : br.role || '';
    const duty = id.duty != null ? id.duty : br.duty || '';
    const rules = id.rules != null ? id.rules : br.rules || '';
    const voice = id.voice != null ? id.voice : br.voice;
    const secs = [];
    secs.push(bsec('身份', 'identity · 只读', SC.esc(name), { ro: true }));
    secs.push(bsec('角色', 'role', SC.esc(role), { field: 'role' }));
    secs.push(bsec('职责', 'duty', SC.esc(duty), { field: 'duty' }));
    secs.push(bsec('长期要求', 'rules', SC.esc(rules), { field: 'rules' }));
    secs.push(bsec('注意事项', 'notes · ' + notes.length,
      (notes.length ? '<div class="notelist">' + notes.map((n) => '<div class="noterow"><span class="mono">[' + SC.esc(n.id) + ' v' + SC.esc(String(n.ver)) + ']</span> ' + SC.esc(n.text) + '</div>').join('') + '</div>' : '') +
      '<div class="newnote" contenteditable spellcheck="false" data-b="note" data-ph="新增注意事项"></div>', {}));
    if (voice) secs.push(bsec('原话', 'voice · 只读', SC.esc(voice), { ro: true }));
    body.innerHTML = secs.join('');
    const pRev = br.profileRev;
    setBriefVer(pRev == null ? null : 'P' + pRev);
    const dig = cp && cp.delivered && cp.delivered.digest;
    $('#briefSha').textContent = dig ? 'sha ' + String(dig).slice(0, 4) + '·' + String(dig).slice(4, 8) : '';
    setDirty(false);
  }

  function gateRow(e, peers) {
    const meta = GATE_KIND[e.kind] || ['记录', 'n'];
    const p = peers.find((x) => x.id === e.peerId);
    return '<div class="grow"><span class="gt">' + SC.esc(SC.fmtTime(e.at)) + '</span><span class="ga">' + SC.esc(p ? p.name : (e.peerId ? e.peerId : '系统')) + '</span><span class="chip ' + meta[1] + '">' + meta[0] + '</span><span class="gp">' + SC.esc(e.text || '') + '</span></div>';
  }

  function renderGates(hub, peers) {
    const box = $('#gates');
    if (!box) return;
    const entries = ((hub.logs && hub.logs.entries) || []).filter((e) => GATE_KIND[e.kind]).slice(-40).reverse();
    $('#gateN').textContent = entries.length ? String(entries.length) : '';
    box.innerHTML = entries.length ? entries.map((e) => gateRow(e, peers)).join('') : '<div class="aempty">暂无闸门记录</div>';
  }

  function renderCollabDemo() {
    const d = SC.demo.COLLAB;
    const AG = SC.demo.AG;
    ensurePeerSelect([]);
    const gt = $('#globT');
    if (gt) {
      gt.classList.toggle('on', !!d.glob);
      gt.disabled = false;
    }
    $('#crows').innerHTML = d.rows.map((r) => {
      const a = AG[r.k] || {};
      const on = r.inh ? !!d.glob : !!r.on;
      return '<div class="crow"><div class="agn"><span class="av" style="background:' + safeColor(a.c) + ';margin:0">' + SC.esc(a.k || '') + '</span><div><b>' + SC.esc(a.n || r.k) + '</b><small>' + (r.inh ? '跟随默认' : '单独设置') + '</small></div></div><span class="mode" style="color:' + (on ? 'var(--violet)' : 'var(--ink3)') + '">' + (on ? '约定' : '免闸门') + '</span><button class="toggle' + (on ? ' on' : '') + '" data-enforce="' + SC.esc(r.k) + '"></button></div>';
    }).join('');
    $('#acks').innerHTML = d.acks.map((x) => {
      const a = AG[x[0]] || {};
      return '<span class="ack' + (x[1] < d.version ? ' stale' : '') + '" style="--c:' + safeColor(a.c) + '"><i></i>' + SC.esc(a.n || x[0]) + '<em>v' + SC.esc(String(x[1])) + '</em></span>';
    }).join('');
    $('#ackV').textContent = 'v' + d.version;
    setBriefVer('v' + d.version);
    $('#briefSha').textContent = '';
    $('#gates').innerHTML = d.gates.map((g) => {
      const a = AG[g[1]] || {};
      const cls = g[2] === '200' ? 'g' : g[2] === '403' ? 'r' : 'a';
      return '<div class="grow" style="--c:' + safeColor(a.c) + '"><span class="gt">' + SC.esc(g[0]) + '</span><span class="ga">' + SC.esc(a.n || g[1]) + '</span><span class="chip ' + cls + ' mono">' + SC.esc(g[2]) + '</span><span class="gp">' + SC.esc(g[3]) + '</span></div>';
    }).join('');
    $('#gateN').textContent = String(d.gates.length);
    $('#briefBody').innerHTML = d.brief.map((b) => '<div class="bsec"><label>' + SC.esc(b[0]) + '<small>' + SC.esc(b[1]) + '</small></label><div class="ed">' + b[2] + '</div></div>').join('');
    setDirty(false);
    const pub = $('#pubBtn');
    if (pub) pub.disabled = false;
  }

  function renderCollab() {
    if (SC.demo.on) return renderCollabDemo();
    const hub = SC.store.hub || {};
    const peers = hub.peers || [];
    const c = S.collab || {};
    const sel = peers.find((p) => p.id === S.peerId) || null;
    ensurePeerSelect(peers);
    const glob = !!c.defaultEnforce;
    const gt = $('#globT');
    if (gt) {
      gt.classList.toggle('on', glob);
      gt.disabled = isBusy('collab');
    }
    $('#crows').innerHTML = peers.length ? peers.map((p, i) => {
      const own = c.agents && Object.prototype.hasOwnProperty.call(c.agents, p.id) ? !!c.agents[p.id] : null;
      const on = own == null ? glob : own;
      return '<div class="crow"><div class="agn"><span class="av" style="background:' + safeColor(p.color, i) + ';margin:0">' + SC.esc(initial(p.name)) + '</span><div><b>' + SC.esc(p.name) + '</b><small>' + SC.esc(p.kind || '') + ' · ' + (own == null ? '跟随默认' : '单独设置') + '</small></div></div>' +
        '<span class="mode" style="color:' + (on ? 'var(--violet)' : 'var(--ink3)') + '">' + (on ? '约定' : '免闸门') + '</span>' +
        '<button class="toggle' + (on ? ' on' : '') + '" data-enforce="' + SC.esc(p.id) + '"' + (isBusy('collab') ? ' disabled' : '') + '></button></div>';
    }).join('') : '<div class="aempty">暂无接入的 AI</div>';
    $('#acks').innerHTML = peers.length ? peers.map((p, i) => {
      const br = p.sansanBriefing;
      const rev = br && br.profileRev != null ? br.profileRev : null;
      const del = br && br.delivered ? String(br.delivered.rev || '') : '';
      const stale = !br || rev == null || !del || pnum(del) < rev || (p.id === S.peerId && c.peer && c.peer.briefingRev ? del !== c.peer.briefingRev : false);
      return '<span class="ack' + (stale ? ' stale' : '') + '" style="--c:' + safeColor(p.color, i) + '"><i></i>' + SC.esc(p.name) + '<em>' + (rev == null ? '--' : 'P' + SC.esc(String(rev))) + (del ? ' · ' + SC.esc(del) : ' · 未送达') + '</em></span>';
    }).join('') : '<span class="aempty">暂无</span>';
    $('#ackV').textContent = sel && sel.sansanBriefing && sel.sansanBriefing.profileRev != null ? 'P' + sel.sansanBriefing.profileRev : '';
    renderBrief(sel, c.peer, !S.briefDirty);
    renderGates(hub, peers);
    const pub = $('#pubBtn');
    if (pub) pub.disabled = !S.peerId || isBusy('brief') || isBusy('collab');
  }

  async function loadCollab(force) {
    if (SC.demo.on) return renderCollabDemo();
    const gen = ++S.gen.collab;
    if (!SC.store.hub) await SC.store.refreshHub();
    if (gen !== S.gen.collab) return;
    const peers = ((SC.store.hub || {}).peers) || [];
    if (!S.peerId || !peers.some((p) => p.id === S.peerId)) S.peerId = peers[0] ? peers[0].id : '';
    try {
      const r = await api.otherAi.collab(S.peerId);
      if (gen !== S.gen.collab) return;
      if (r && r.ok) {
        S.collab = r;
        pageMsg('collab', '', '');
      } else {
        S.collab = null;
        pageMsg('collab', (r && r.error) || '协作内核未就绪', 'err');
      }
    } catch (e) {
      S.collab = null;
      pageMsg('collab', '协作读取失败：' + errMsg(e), 'err');
    }
    renderCollab();
  }

  async function setGlobal(on) {
    if (SC.demo.on) {
      SC.demo.COLLAB.glob = on ? 1 : 0;
      return renderCollabDemo();
    }
    if (isBusy('collab')) return;
    setBusy('collab', true);
    renderCollab();
    try {
      const r = await api.otherAi.setEnforceDefault(on);
      if (!r || !r.ok) throw new Error((r && r.error) || '协作内核未就绪');
      await loadCollab(true);
      if (SC.store) await SC.store.refreshHub();
    } catch (e) {
      pageMsg('collab', '设置失败：' + errMsg(e), 'err');
    } finally {
      setBusy('collab', false);
      renderCollab();
    }
  }

  async function setPeerEnforce(pid, on) {
    if (SC.demo.on) {
      const r = SC.demo.COLLAB.rows.find((x) => x.k === pid);
      if (r) {
        if (r.inh) r.inh = 0;
        r.on = on ? 1 : 0;
      }
      return renderCollabDemo();
    }
    if (isBusy('collab')) return;
    setBusy('collab', true);
    renderCollab();
    try {
      const r = await api.otherAi.setEnforce(pid, on);
      if (!r || !r.ok) throw new Error((r && r.error) || '协作内核未就绪');
      await loadCollab(true);
      if (SC.store) await SC.store.refreshHub();
    } catch (e) {
      pageMsg('collab', '设置失败：' + errMsg(e), 'err');
    } finally {
      setBusy('collab', false);
      renderCollab();
    }
  }

  async function publishBrief() {
    if (SC.demo.on) {
      const d = SC.demo.COLLAB;
      d.version += 1;
      d.acks[0][1] = d.version;
      renderCollabDemo();
      return SC.toast('简报 v' + d.version + ' 已下发');
    }
    if (!S.peerId || isBusy('brief')) return;
    const body = $('#briefBody');
    if (!body) return;
    const val = (f) => {
      const ed = body.querySelector('[data-b="' + f + '"]');
      return ed ? ed.textContent.trim() : undefined;
    };
    const payload = {};
    const role = val('role');
    const duty = val('duty');
    const rules = val('rules');
    const note = val('note');
    if (role !== undefined) payload.role = role;
    if (duty !== undefined) payload.duty = duty;
    if (rules !== undefined) payload.rules = rules;
    if (note) payload.note = note;
    setBusy('brief', true);
    renderCollab();
    try {
      const r = await api.otherAi.setBriefing(S.peerId, payload);
      if (!r || !r.ok) throw new Error((r && r.error) || '发布失败');
      S.briefDirty = false;
      SC.toast('简报已下发 P' + (r.rev == null ? '' : r.rev));
      await loadCollab(true);
      if (SC.store) await SC.store.refreshHub();
    } catch (e) {
      pageMsg('collab', '发布失败：' + errMsg(e), 'err');
    } finally {
      setBusy('brief', false);
      renderCollab();
    }
  }

  function toggleLogs(force) {
    const open = force === undefined ? !S.logsOpen : !!force;
    S.logsOpen = open;
    let pop = $('#logPop');
    if (!open) {
      if (pop) pop.remove();
      return;
    }
    if (SC.demo.on) {
      S.logsOpen = false;
      return SC.toast('演示模式没有日志');
    }
    const hub = SC.store.hub || {};
    const entries = ((hub.logs && hub.logs.entries) || []).slice(-40).reverse();
    if (!entries.length) {
      S.logsOpen = false;
      return SC.toast('暂无日志');
    }
    const peers = hub.peers || [];
    if (!pop) {
      pop = document.createElement('div');
      pop.id = 'logPop';
      pop.className = 'logpop panel glass';
      $('#v-collab .page').appendChild(pop);
    }
    pop.innerHTML = '<div class="panel-h">其它 AI 日志<span class="n">' + entries.length + '</span><span class="sp"><button class="ib" id="logPopX">' + SC.ic('x') + '</button></span></div><div class="scroll loglist">' + entries.map((e) => {
      const p = peers.find((x) => x.id === e.peerId);
      return '<div class="lline"><span class="lt">' + SC.esc(SC.fmtTime(e.at)) + '</span><span class="lk">' + SC.esc(e.kind || '') + '</span><span class="lp">' + SC.esc(p ? p.name : '') + '</span><span class="lx">' + SC.esc(e.text || '') + '</span></div>';
    }).join('') + '</div>';
    const x = pop.querySelector('#logPopX');
    if (x) x.addEventListener('click', () => toggleLogs(false));
  }

  /* ── 归档 ─────────────────────────────────────────── */
  function arcProject() {
    return activeProjectId();
  }

  function renderArchive() {
    const a = S.archive;
    const root = $('#arcRoot');
    const meta = $('#arcMeta');
    if (root) { root.textContent = a && a.dir ? a.dir : '.sansan-archive'; root.title = a && a.dir ? a.dir : '.sansan-archive'; }
    let size = 0;
    let sized = false;
    if (a) {
      a.groups.forEach((g) => (g.files || []).forEach((f) => {
        if (typeof f.size === 'number') {
          size += f.size;
          sized = true;
        }
      }));
    }
    if (meta) meta.textContent = a ? a.total + ' 项' + (sized ? ' · ' + SC.fmtBytes(size) : '') : '';
    const tree = $('#atree');
    if (tree) {
      if (!a || !a.total) tree.innerHTML = '<div class="aempty">暂无归档</div>';
      else {
        tree.innerHTML = a.groups.filter((g) => (g.files || []).length).map((g) => {
          const col = CAT_COLOR[g.cat] || 'var(--ink3)';
          return '<div class="acat" style="--c:' + col + '"><i></i>' + SC.esc(CAT_LABEL[g.cat] || g.cat) + '<em>' + g.files.length + '</em></div>' +
            g.files.slice(0, 400).map((f) => '<div class="aitem' + (S.arcSel === f.path ? ' sel' : '') + '" data-apath="' + SC.esc(f.path) + '" title="' + SC.esc(f.path) + '">' + SC.esc(f.name || f.rel || f.path) + '<small>' + SC.esc(sizeText(f.size)) + (f.origin ? ' ←' : '') + '</small></div>').join('');
        }).join('');
      }
    }
    const aph = $('#aph');
    const prev = $('#aprev');
    if (aph) {
      aph.innerHTML = S.arcView ? '<span class="mono" style="font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + SC.esc(S.arcView.path) + '</span>' : '';
    }
    if (prev) {
      if (!S.arcView) prev.innerHTML = '<div class="aempty">选择左侧文件预览</div>';
      else {
        const lines = String(S.arcView.text || '').split('\n').slice(0, 2000);
        prev.innerHTML = lines.map((l, i) => '<div class="ln"><span class="nb">' + (i + 1) + '</span><span class="tx">' + (SC.esc(l) || ' ') + '</span></div>').join('');
      }
    }
    const rb = $('#arcRestore');
    if (rb) {
      rb.disabled = !S.arcSel || isBusy('archive');
      rb.innerHTML = SC.ic('restore') + (S.arcArm && S.arcArm === S.arcSel ? ' 确认恢复' : ' 恢复');
      rb.classList.toggle('grn', !!S.arcSel && S.arcArm === S.arcSel);
    }
    const eb = $('#exportBtn');
    if (eb) {
      eb.disabled = isBusy('archive');
      eb.innerHTML = SC.ic('out') + (S.exportDest ? ' 确认移出' : ' 移出成品目录');
      eb.classList.toggle('danger', !!S.exportDest);
      eb.title = S.exportDest ? '目标：' + S.exportDest : '把整个归档目录移出成品目录';
    }
  }

  async function loadArchive(force) {
    if (SC.demo.on && S.archive && !force) return renderArchive();
    const gen = ++S.gen.arc;
    try {
      const a = await api.wb('archiveList', { project: arcProject() });
      if (gen !== S.gen.arc) return;
      S.archive = a;
      if (S.arcSel && !(a.groups || []).some((g) => (g.files || []).some((f) => f.path === S.arcSel))) {
        S.arcSel = '';
        S.arcView = null;
      }
      pageMsg('archive', '', '');
    } catch (e) {
      if (gen !== S.gen.arc) return;
      if (!S.archive) S.archive = { dir: '', exists: false, groups: [], total: 0 };
      pageMsg('archive', '读取失败：' + errMsg(e), 'err');
    }
    renderArchive();
  }

  async function openArchive(path) {
    S.arcSel = path;
    S.arcArm = '';
    renderArchive();
    const gen = ++S.gen.arc;
    try {
      const v = await api.wb('archiveRead', { project: arcProject(), path });
      if (gen !== S.gen.arc || S.arcSel !== path) return;
      S.arcView = v;
    } catch (e) {
      if (gen !== S.gen.arc) return;
      S.arcView = null;
      pageMsg('archive', '预览失败：' + errMsg(e), 'err');
    }
    renderArchive();
  }

  async function restoreArc() {
    if (!S.arcSel || isBusy('archive')) return;
    if (S.arcArm !== S.arcSel) {
      S.arcArm = S.arcSel;
      clearTimeout(S.arcTimer);
      S.arcTimer = setTimeout(() => {
        if (S.arcArm === S.arcSel) {
          S.arcArm = '';
          renderArchive();
        }
      }, 3000);
      renderArchive();
      return;
    }
    S.arcArm = '';
    if (SC.demo.on) return SC.toast('演示模式：不写文件');
    setBusy('archive', true);
    renderArchive();
    try {
      const r = await api.wb('archiveRestore', { project: arcProject(), path: S.arcSel });
      SC.toast('已恢复到 ' + (r && r.to ? r.to : '原位置'));
      S.arcView = null;
      await loadArchive(true);
    } catch (e) {
      pageMsg('archive', '恢复失败：' + errMsg(e), 'err');
    } finally {
      setBusy('archive', false);
      renderArchive();
    }
  }

  async function exportArc() {
    if (isBusy('archive')) return;
    if (SC.demo.on) return SC.toast('演示模式：不写文件');
    if (S.exportDest) {
      const dest = S.exportDest;
      S.exportDest = '';
      clearTimeout(S.exportTimer);
      setBusy('archive', true);
      renderArchive();
      try {
        const r = await api.wb('archiveMoveOut', { project: arcProject(), dest });
        SC.toast('已移出到 ' + (r && r.to ? r.to : dest));
        S.arcView = null;
        await loadArchive(true);
      } catch (e) {
        pageMsg('archive', '移出失败：' + errMsg(e), 'err');
      } finally {
        setBusy('archive', false);
        renderArchive();
      }
      return;
    }
    try {
      const r = await api.wb('pick', { kind: 'directory' });
      if (!r || r.canceled || !(r.paths || []).length) return;
      S.exportDest = r.paths[0];
      clearTimeout(S.exportTimer);
      S.exportTimer = setTimeout(() => {
        S.exportDest = '';
        renderArchive();
      }, 8000);
      pageMsg('archive', '目标：' + S.exportDest + ' · 再次点击确认移出', '');
      renderArchive();
    } catch (e) {
      pageMsg('archive', '选择失败：' + errMsg(e), 'err');
    }
  }

  /* ── 事件绑定 ─────────────────────────────────────── */
  function bindOverview() {
    const seg = $('#ovRange');
    if (seg) seg.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      $$('#ovRange button').forEach((x) => x.classList.toggle('on', x === b));
      S.ovRange = b.dataset.r || 'live';
      refreshOverview();
    });
    const go = $('#ovDispatch');
    if (go) go.addEventListener('click', async () => {
      const input = $('#compInput');
      const text = input ? input.value.trim() : '';
      // 输入框里已有任务时：真派发（角色分配 + 常驻表单按 task_start 注入），再进调度页
      if (text && SC.api.available) {
        try {
          await SC.api.rpc('sansan.startTask', { text });
          SC.toast('已派发任务 · 表单已注入');
        } catch (_) {
          /* 网关未就绪：仍然进调度页，由用户直接发送 */
        }
      }
      if (SC.shell) SC.shell.go('dispatch');
      if (input) setTimeout(() => input.focus(), 30);
    });
  }

  function bindDrop() {
    const drop = $('#drop');
    if (!drop) return;
    ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => {
      e.preventDefault();
      drop.classList.add('over');
    }));
    ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => {
      e.preventDefault();
      drop.classList.remove('over');
    }));
    drop.addEventListener('drop', async (e) => {
      if (SC.demo.on) return SC.toast('演示模式：安装只做本地演示');
      const files = Array.prototype.slice.call((e.dataTransfer && e.dataTransfer.files) || []);
      const paths = files.map((f) => api.pathForFile(f)).filter(Boolean);
      if (paths.length) await installExt(paths);
      else SC.toast('没有可读取的文件路径');
    });
  }

  function bindPlugins() {
    const view = $('#v-plugins');
    if (!view) return;
    view.addEventListener('click', (e) => {
      const t = e.target.closest('button');
      if (!t) return;
      if (t.id === 'instBtn' || t.id === 'dropFolder') return pickExtensions();
      if (t.id === 'dropUrl') return setExtUrlOpen(!S.extUrlOpen);
      if (t.id === 'extUrlGo') return submitExtUrl();
      if (t.id === 'extUrlCancel') return setExtUrlOpen(false);
      if (t.id === 'extMktClose') { S.market = null; renderMarket(); return; }
      if (t.id === 'extMktAll') return installMarketSel(S.market ? (S.market.entries || []).map((x) => x.id) : []);
      if (t.dataset.mktOne) return installMarketSel([t.dataset.mktOne]);
      if (t.id === 'extRestartBtn') return restartExt();
      if (t.dataset.extToggle) {
        const key = t.dataset.extToggle;
        const parts = splitKey(key);
        const row = extRows().find((r) => r.type === parts[0] && r.id === parts[1]);
        if (row) toggleExt(parts[0], parts[1], !row.enabled);
        return;
      }
      if (t.dataset.extDel) {
        const key = t.dataset.extDel;
        if (armDelete(key)) {
          const parts = splitKey(key);
          removeExt(parts[0], parts[1]);
        }
      }
    });
    const seg = $('#pseg');
    if (seg) seg.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      $$('#pseg button').forEach((x) => x.classList.toggle('on', x === b));
      S.pFilter = b.dataset.k || 'all';
      renderPlugins();
    });
    const q = $('#pq');
    if (q) q.addEventListener('input', SC.debounce(() => {
      S.pQuery = q.value;
      renderPlugins();
    }, 120));
    const urlInput = $('#extUrlInput');
    if (urlInput) urlInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitExtUrl();
      } else if (e.key === 'Escape') {
        e.stopPropagation();
        setExtUrlOpen(false);
      }
    });
    bindDrop();
  }

  function bindCollab() {
    const view = $('#v-collab');
    if (!view) return;
    const gt = $('#globT');
    if (gt) gt.addEventListener('click', () => setGlobal(!((S.collab && S.collab.defaultEnforce) || (SC.demo.on && SC.demo.COLLAB.glob))));
    view.addEventListener('click', (e) => {
      const t = e.target.closest('button');
      if (!t) return;
      if (t.dataset.enforce) {
        const pid = t.dataset.enforce;
        if (SC.demo.on) {
          const row = SC.demo.COLLAB.rows.find((x) => x.k === pid);
          return setPeerEnforce(pid, row ? !(row.inh ? SC.demo.COLLAB.glob : row.on) : true);
        }
        const c = S.collab || {};
        const own = c.agents && Object.prototype.hasOwnProperty.call(c.agents, pid) ? !!c.agents[pid] : null;
        const eff = own == null ? !!c.defaultEnforce : own;
        return setPeerEnforce(pid, !eff);
      }
      if (t.id === 'pubBtn') return publishBrief();
      if (t.id === 'colHist') return toggleLogs();
    });
    view.addEventListener('input', (e) => {
      if (e.target.closest && e.target.closest('#briefBody [contenteditable]')) setDirty(true);
    });
    document.addEventListener('click', (e) => {
      if (S.logsOpen && !e.target.closest('.logpop') && !e.target.closest('#colHist')) toggleLogs(false);
    });
  }

  function bindArchive() {
    const view = $('#v-archive');
    if (!view) return;
    view.addEventListener('click', (e) => {
      const item = e.target.closest('[data-apath]');
      if (item) return openArchive(item.dataset.apath);
      const t = e.target.closest('button');
      if (!t) return;
      if (t.id === 'arcRestore') restoreArc();
      else if (t.id === 'exportBtn') exportArc();
    });
  }

  /* ── 刷新调度 ─────────────────────────────────────── */
  function onView(v) {
    S.view = v;
    if (v === 'overview') refreshOverview();
    else if (v === 'plugins') loadPlugins();
    else if (v === 'collab') loadCollab();
    else if (v === 'archive') loadArchive();
  }
  function onWb(d) {
    seedAgents(d);
    laterOverview();
    laterPlugins();
    laterArchive();
  }
  function onHub() {
    laterOverview();
    laterCollab();
  }
  function onHubEvent(ev) {
    if (!ev || ev.type !== 'changed') return;
    laterCollab();
    laterOverview();
  }
  function onWbEvent(ev) {
    if (!ev) return;
    if (ev.type === 'activity') {
      addActivity({ at: ev.at, by: ev.by, rel: ev.rel, project: ev.project });
      laterOverview();
    }
  }

  const laterOverview = SC.debounce(() => { if (S.view === 'overview') refreshOverview(); }, 150);
  const laterPlugins = SC.debounce(() => { if (S.view === 'plugins') loadPlugins(); }, 200);
  const laterCollab = SC.debounce(() => { if (S.view === 'collab') loadCollab(); }, 200);
  const laterArchive = SC.debounce(() => { if (S.view === 'archive') loadArchive(); }, 250);

  const pages = {
    init() {
      S.view = (SC.shell && SC.shell.view) || 'dispatch';
      bindOverview();
      bindPlugins();
      bindCollab();
      bindArchive();
      ensurePeerSelect([]);
      SC.on('view', onView);
      SC.on('wb', onWb);
      SC.on('hub', onHub);
      SC.on('hub-event', onHubEvent);
      SC.on('wb-event', onWbEvent);
      SC.on('gateway', () => { if (S.view === 'overview') laterOverview(); });
      if (SC.store.wb) seedAgents(SC.store.wb);
      if (S.view === 'overview') refreshOverview();
      else if (S.view === 'plugins') loadPlugins();
      else if (S.view === 'collab') loadCollab();
      else if (S.view === 'archive') loadArchive();
      if (!SC.demo.on && (!SC.store.gateway || SC.store.gateway.state === 'unknown')) probeHealth();
    },
    refresh() {
      onView(S.view);
    },
  };

  SC.pages = pages;
})();
