'use strict';

function recentLamp(c) { return c && c.recent ? 'done' : 'off'; }

/* 左栏：调度分组 / 本地 AI / 工程文件簇 */
(function () {
  const SC = window.SansanConsole;
  const $ = SC.$;
  const $$ = SC.$$;

  const PM = [
    ['读', 'read', 'eye', '读工程文件'],
    ['注', 'notes', 'bmark', '读注释与归档'],
    ['写', 'write', 'pen', '写工程文件'],
    ['软', 'software', 'wrench', '修改本软件'],
    ['约', 'enforce', 'compass', '遵守 Sansan 约定'],
  ];
  const EN = { 读: 'read', 注: 'notes', 写: 'write', 软: 'software' };
  const LS_GROUPS = 'sansan-console-groups';
  const LS_CUSTOM = 'sansan-console-custom-groups';
  const LS_ALIAS = 'sansan-console-group-alias';
  const LS_ORDER = 'sansan-console-group-order';
  // 窗口树折叠状态（按 peer id 记折叠；默认展开）
  const LS_TREE = 'sansan-console-window-tree';
  const HOT_TTL = 8000;

  const EXT_COLOR = (() => {
    const map = {};
    const put = (color, list) => list.split(' ').forEach((k) => { map[k] = color; });
    put('var(--cobalt)', 'rs js mjs cjs jsx ts tsx mts cts vue svelte c h cc cpp hpp cs java kt go swift py rb php lua dart scala sh ps1 sql zig');
    put('var(--violet)', 'css scss less html htm glsl hlsl wgsl');
    put('var(--amber)', 'json jsonc yml yaml toml ini cfg conf env lock xml plist gradle properties');
    put('var(--teal)', 'md markdown txt rst adoc pdf doc docx');
    put('var(--green)', 'png jpg jpeg gif svg ico icns webp bmp ttf otf woff woff2 mp3 wav ogg mp4 webm glb gltf obj fbx blend wasm');
    return map;
  })();
  const KIND_COLOR = { source: 'var(--cobalt)', test: 'var(--green)', config: 'var(--amber)', docs: 'var(--teal)', asset: 'var(--violet)', archive: 'var(--coral)' };
  const FILE_LAMP = { writing: 'warn run', changed: 'warn', conflict: 'alert run', sealed: 'done', added: 'done' };
  const ECOS = [
    { id: 'openclaw', label: 'OpenClaw' },
    { id: 'claude', label: 'Claude Code' },
    { id: 'codex', label: 'Codex' },
    { id: 'opencode', label: 'OpenCode' },
    { id: 'hermes', label: 'Hermes' },
  ];
  const PRESETS = {
    只读: { 读: 1, 注: 0, 写: 0, 约: 0 },
    标准: { 读: 1, 注: 1, 写: 1, 约: 0 },
    完全: { 读: 1, 注: 1, 写: 1, 约: 1 },
  };

  function lsGet(key) {
    try { return localStorage.getItem(key); } catch (_) { return null; }
  }
  function lsSet(key, value) {
    try { localStorage.setItem(key, value); } catch (_) {}
  }
  function trunc(text, n) {
    const s = String(text == null ? '' : text);
    // 按码点截断：不要从中间切开代理对，否则 emoji 会变成 �。
    const chars = Array.from(s);
    return chars.length > n ? chars.slice(0, n).join('') + '…' : s;
  }
  // 名字里全是 ? / �（客户端用非 UTF-8 编码发送时造成）就没有可读信息，显示时回退到工具名。
  function unreadableName(text) {
    const s = String(text == null ? '' : text);
    const solid = (s.match(/[^\s]/g) || []).length;
    if (!solid) return false;
    const bad = (s.match(/[?\uFFFD\u25A1\u25AF]/g) || []).length;
    return bad / solid >= 0.6;
  }
  function usableName(v) {
    const s = String(v == null ? '' : v);
    return s && !unreadableName(s) ? s : '';
  }

  const sidebar = {
    demo: false,
    wb: null,
    hub: null,
    scan: null,
    files: [],
    groups: [],
    cards: [],
    endpoint: {},
    mode: 'dir',
    sortDesc: false,
    query: '',
    folded: new Set(),
    selectedRel: '',
    groupState: { open: {}, cur: '', sel: '' },
    treeCollapsed: {},
    customGroups: [],
    groupAliases: {},
    groupOrder: [],
    activity: new Map(),
    edits: new Map(),
    hits: new Map(),
    scanSeq: 0,
    scanningFor: '',
    scannedProject: '',
    uiApplied: false,
    prevWrites: {},
    io: null,
    mcpEco: 'openclaw',
    presetCard: null,

    init() {
      this.demo = !!(SC.demo && SC.demo.on && !SC.api.available);
      this.loadGroups();
      this.bind();
      // Esc：侧栏面板与弹层只关最上层
      SC.overlay.add({ id: 'ais-panel', z: 44, isOpen: () => this.aisOpen(), close: () => this.toggleAis(false) });
      SC.overlay.add({ id: 'mcp-pop', z: 45, isOpen: () => { const p = $('#mcpPop'); return !!(p && p.classList.contains('show')); }, close: () => $('#mcpPop')?.classList.remove('show') });
      SC.overlay.add({ id: 'group-add-pop', z: 45, isOpen: () => { const p = $('#groupAddPop'); return !!(p && p.classList.contains('show')); }, close: () => $('#groupAddPop')?.classList.remove('show') });
      SC.overlay.add({ id: 'proj-pop', z: 45, isOpen: () => { const p = $('#projPop'); return !!(p && p.classList.contains('show')); }, close: () => $('#projPop')?.classList.remove('show') });
      SC.overlay.add({ id: 'perm-menu', z: 45, isOpen: () => { const p = $('#permMenu'); return !!(p && p.classList.contains('show')); }, close: () => $('#permMenu')?.classList.remove('show') });
      const pop = $('#mcpPop');
      if (pop) pop.classList.add('glass');
      this.schedule = SC.debounce(() => this.refresh(), 120);
      this.scheduleFiles = SC.debounce(() => this.renderFiles(), 120);
      this.buildMcpCfg();
      if (this.demo) {
        this.renderDemo();
        this.renderMcp();
        return;
      }
      SC.on('wb', (d) => { this.wb = d; this.schedule(); });
      SC.on('hub', (h) => { this.hub = h; this.schedule(); });
      SC.on('wb-event', (ev) => this.onEvent(ev));
      SC.on('hub-event', (ev) => this.onHubEvent(ev));
      SC.on('project-changed', (id) => { this.edits.clear(); this.scanProject(id); });
      if (SC.store) {
        this.wb = SC.store.wb || null;
        this.hub = SC.store.hub || null;
      }
      this.timer = setInterval(() => this.sweep(), 1000);
      this.refresh();
    },

    /* ── 状态与刷新 ───────────────────────────────────── */
    refresh() {
      if (this.hub) {
        this.groups = this.buildGroups();
        this.renderGroups();
      }
      if (this.wb) {
        this.endpoint = this.wb.endpoint || this.endpoint;
        this.applyUi();
        this.syncProject();
        this.cards = this.buildCards();
        this.renderAis();
        if (this.wb.active && this.wb.active !== this.scannedProject && this.wb.active !== this.scanningFor) this.scanProject(this.wb.active);
        else this.renderFiles();
      } else if (this.hub) {
        this.cards = this.buildCards();
        this.renderAis();
      }
      this.renderMcp();
    },

    syncProject() {
      const wb = this.wb || {};
      const active = (wb.projects || []).find((p) => p.id === wb.active) || null;
      const name = $('#projName');
      const path = $('#projPath');
      if (name) { name.textContent = active ? active.name : '未打开项目'; name.title = active ? active.name : ''; }
      if (path) { path.textContent = active ? active.root || '' : ''; path.title = active ? active.root || '' : ''; }
    },

    applyUi() {
      if (this.uiApplied || !this.wb) return;
      const ui = this.wb.ui || {};
      if (['dir', 'type', 'hot'].includes(ui.sideMode)) this.mode = ui.sideMode;
      if (typeof ui.sideSort === 'boolean') this.sortDesc = ui.sideSort;
      $$('#fmode button').forEach((b) => b.classList.toggle('on', b.dataset.m === this.mode));
      const sort = $('#sortBtn');
      if (sort) sort.classList.toggle('on', this.sortDesc);
      this.uiApplied = true;
    },

    persistUi() {
      if (this.demo || !SC.api.available) return;
      SC.api.wb('setUi', { patch: { sideMode: this.mode, sideSort: this.sortDesc } }).catch(() => {});
    },

    /* ── 调度分组 ─────────────────────────────────────── */
    loadGroups() {
      let saved = null;
      try { saved = JSON.parse(lsGet(LS_GROUPS) || 'null'); } catch (_) { saved = null; }
      this.groupState = {
        open: saved && saved.open && typeof saved.open === 'object' ? saved.open : {},
        cur: saved && typeof saved.cur === 'string' ? saved.cur : '',
        sel: saved && typeof saved.sel === 'string' ? saved.sel : '',
      };
      const parse = (key, fallback) => { try { const v = JSON.parse(lsGet(key) || 'null'); return v == null ? fallback : v; } catch (_) { return fallback; } };
      const custom = parse(LS_CUSTOM, []);
      const alias = parse(LS_ALIAS, {});
      const order = parse(LS_ORDER, []);
      this.customGroups = Array.isArray(custom) ? custom.map((n) => String(n || '').trim()).filter(Boolean) : [];
      this.groupAliases = alias && typeof alias === 'object' && !Array.isArray(alias) ? alias : {};
      this.groupOrder = Array.isArray(order) ? order.map((n) => String(n || '')).filter(Boolean) : [];
      this.treeCollapsed = {};
      try {
        const tc = JSON.parse(lsGet(LS_TREE) || 'null');
        if (tc && typeof tc === 'object' && !Array.isArray(tc)) {
          Object.keys(tc).forEach((k) => { if (tc[k]) this.treeCollapsed[k] = true; });
        }
      } catch (_) { this.treeCollapsed = {}; }
    },

    saveGroups() {
      if (this.demo) return;
      lsSet(LS_GROUPS, JSON.stringify(this.groupState));
    },

    saveTreeState() {
      if (this.demo) return;
      lsSet(LS_TREE, JSON.stringify(this.treeCollapsed || {}));
    },

    loadTreeState() {
      this.treeCollapsed = {};
      try {
        const tc = JSON.parse(lsGet(LS_TREE) || 'null');
        if (tc && typeof tc === 'object' && !Array.isArray(tc)) {
          Object.keys(tc).forEach((k) => { if (tc[k]) this.treeCollapsed[k] = true; });
        }
      } catch (_) { this.treeCollapsed = {}; }
    },

    isTreeCollapsed(id) {
      return !!(id && this.treeCollapsed && this.treeCollapsed[id]);
    },

    toggleTreeCollapsed(id) {
      if (!id) return;
      if (this.isTreeCollapsed(id)) delete this.treeCollapsed[id];
      else this.treeCollapsed[id] = true;
      this.saveTreeState();
      this.renderGroups();
    },

    saveMeta() {
      lsSet(LS_CUSTOM, JSON.stringify(this.customGroups || []));
      lsSet(LS_ALIAS, JSON.stringify(this.groupAliases || {}));
      lsSet(LS_ORDER, JSON.stringify(this.groupOrder || []));
    },

    groupLabel(name) {
      const a = this.groupAliases && this.groupAliases[name];
      return a && String(a).trim() ? String(a).trim() : name;
    },

    orderGroups(groups) {
      const rank = new Map((this.groupOrder || []).map((n, i) => [n, i]));
      return (groups || []).slice().sort((a, b) => {
        const ra = rank.has(a.name) ? rank.get(a.name) : 1e9;
        const rb = rank.has(b.name) ? rank.get(b.name) : 1e9;
        return ra - rb;
      });
    },

    withCustomGroups(groups) {
      const out = groups.slice();
      const seen = new Set(out.map((g) => g.name));
      (this.customGroups || []).forEach((name) => {
        if (seen.has(name)) return;
        seen.add(name);
        out.push({ name, color: 'var(--violet)', lamp: 'off', windows: [], custom: true });
      });
      return out;
    },

    isRecent(p) {
      const t = Number((p && p.lastSeenAt) || 0);
      return !!(p && !p.online && t && Date.now() - t < 1800000);
    },

    stripDup(name) {
      const m = /^(.*\S)\s*[-_#]\s*(\d+)$/.exec(String(name || ''));
      if (!m || Number(m[2]) < 2) return String(name || '');
      return m[1];
    },

    toolOf(p, all) {
      if (!p) return '';
      const direct = usableName(p.toolName);
      if (direct) return direct;
      const name = String(p.name || '');
      const base = this.stripDup(name);
      if (base !== name) {
        const b = base.toLowerCase();
        const related = (all || []).some((o) => o !== p && (String(o.name || '').toLowerCase() === b || String(o.toolName || '').toLowerCase() === b || this.stripDup(o.name).toLowerCase() === b));
        if (related) return usableName(base) || usableName(p.kind) || '本地 AI';
      }
      return usableName(name) || usableName(p.kind) || '本地 AI';
    },

    windowOf(p, idx) {
      const raw = p && p.windowName ? String(p.windowName) : '';
      if (raw && !unreadableName(raw)) return raw;
      const tool = (p && (usableName(p.toolName) || usableName(p.kind))) || '本地 AI';
      const n = Number(p && p.windowIndex) || (Number(idx) || 0) + 1;
      return tool + ' · 窗口 #' + n;
    },

    isStaleProbe(p) {
      return !!(p && !p.online && /^probe/i.test(String(p.kind || p.name || '')) && !this.isRecent(p));
    },

    buildGroups() {
      const peers = ((this.hub && this.hub.peers) || []).filter((p) => !this.isStaleProbe(p));
      const map = new Map();
      const all = (this.hub && this.hub.peers) || [];
      peers.forEach((p) => {
        // 显式工作组优先（拖拽归组写进 peer.windowGroup），否则按工具聚类
        const name = (p.windowGroup && String(p.windowGroup).trim()) || this.toolOf(p, all) || '本地 AI';
        if (!map.has(name)) map.set(name, []);
        map.get(name).push(p);
      });
      for (const list of map.values()) list.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
      const out = Array.from(map.entries()).map(([name, list]) => ({
        name,
        color: (list.find((p) => p.color) || {}).color || 'var(--cobalt)',
        lamp: list.some((p) => p.online) ? 'warn run' : list.length ? 'done' : 'off',
        windows: list,
      }));
      return typeof this.withCustomGroups === 'function' ? this.withCustomGroups(out) : out;
    },

    activeProject() {
      if (this.demo) return { id: 'demo', name: (this.demoProject && this.demoProject.name) || '' };
      const wb = this.wb || {};
      return (wb.projects || []).find((p) => p.id === wb.active) || null;
    },

    resolveCur(groups) {
      const st = this.groupState;
      let cur = groups.find((g) => g.name === st.cur) || null;
      if (!cur && st.sel) cur = groups.find((g) => (g.windows || []).some((w) => w.id === st.sel)) || null;
      if (!cur) {
        const ap = this.activeProject();
        if (ap && ap.name) cur = groups.find((g) => g.name === ap.name || g.name.includes(ap.name) || ap.name.includes(g.name)) || null;
      }
      if (!cur) cur = groups[0] || null;
      if (cur && st.cur !== cur.name) {
        st.cur = cur.name;
        this.saveGroups();
      }
      return cur;
    },

    isOpen(name) {
      const open = this.groupState.open;
      if (Object.prototype.hasOwnProperty.call(open, name)) return !!open[name];
      return name === this._cur;
    },

    peerStatus(p) {
      if (!p.online) {
        if (this.isRecent(p)) return '最近活跃 · ' + SC.relTime(p.lastSeenAt);
        return '未连接';
      }
      const t = SC.relTime(p.lastSeenAt || p.lastMessageAt);
      if (p.lastPreview) return trunc(p.lastPreview, 22);
      return t ? '已连接 · ' + t : '已连接';
    },

    /* ── 窗口从属树（雇员层级） ─────────────────────────── */
    /** 某窗口的全部后代 id（防环）。 */
    descIdsOf(peerId) {
      const peers = (this.hub && this.hub.peers) || [];
      const out = new Set();
      const queue = [String(peerId || '')];
      const seen = new Set(queue);
      while (queue.length) {
        const cur = queue.shift();
        for (const p of peers) {
          if (!p || p.parentId !== cur || p.id === cur || seen.has(p.id)) continue;
          seen.add(p.id);
          out.add(p.id);
          queue.push(p.id);
        }
      }
      return Array.from(out);
    },

    /** 有效工作区/继承来源：优先用 Hub 算好的字段，缺省时按 parentId 推导。 */
    workspaceOfPeer(p) {
      const empty = { own: '', root: '', roots: [], inheritedFrom: '', inheritedFromName: '', previous: [], inherit: true, keepPrevious: false };
      if (!p) return empty;
      const peers = (this.hub && this.hub.peers) || [];
      const byId = new Map(peers.map((x) => [x.id, x]));
      const own = String(p.project || '');
      const inherit = p.inheritWorkspace !== false;
      let inheritedFrom = '';
      if (inherit) {
        const seen = new Set([p.id]);
        let cur = byId.get(p.parentId);
        while (cur && !seen.has(cur.id)) {
          seen.add(cur.id);
          if (cur.project) { inheritedFrom = cur.id; break; }
          cur = byId.get(cur.parentId);
        }
      }
      const fromPeer = inheritedFrom ? byId.get(inheritedFrom) : null;
      const inheritedRoot = fromPeer ? String(fromPeer.project || '') : '';
      const root = p.workspaceRoot != null ? String(p.workspaceRoot || '') : (inheritedRoot || own);
      const previous = Array.isArray(p.previousWorkspaces) ? p.previousWorkspaces.slice() : [];
      const keepPrevious = p.keepPreviousWorkspace === true;
      let roots = Array.isArray(p.workspaceRoots) ? p.workspaceRoots.slice() : null;
      if (!roots) {
        roots = [];
        if (root) roots.push(root);
        if (keepPrevious) previous.forEach((r) => { if (r && !roots.some((x) => String(x).toLowerCase() === String(r).toLowerCase())) roots.push(r); });
      }
      return {
        own,
        root,
        roots,
        inheritedFrom,
        inheritedFromName: fromPeer ? (fromPeer.windowName || fromPeer.name || '') : '',
        previous,
        inherit,
        keepPrevious,
      };
    },

    /** 窗口树：按 parentId 建父子表；父窗口不存在/不在可见集合时视为顶级，防丢窗口。 */
    buildTree(peers) {
      const visible = (peers || []).filter((p) => p && p.id);
      const ids = new Set(visible.map((p) => p.id));
      const byParent = new Map();
      const roots = [];
      const sorted = visible.slice().sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
      for (const p of sorted) {
        const pid = p.parentId && p.parentId !== p.id && ids.has(p.parentId) ? p.parentId : '';
        if (pid) {
          if (!byParent.has(pid)) byParent.set(pid, []);
          byParent.get(pid).push(p);
        } else {
          roots.push(p);
        }
      }
      return { roots, byParent, ids, sorted };
    },

    wndRowHtml(p, ctx) {
      const c = ctx || {};
      const hasKids = Number(c.kidsCount) > 0;
      const collapsed = c.collapsed === true;
      const on = !!p.id && p.id === this.groupState.sel;
      const color = p.color || 'var(--cobalt)';
      const role = p.label != null ? p.label : this.peerStatus(p);
      const status = this.peerStatus(p);
      const wname = unreadableName(p.name) ? this.windowOf(p, 0) : (p.name || this.windowOf(p, 0));
      const rawWin = [p.rawName, p.rawWindowName, p.name, p.windowName].find((v) => v && unreadableName(v)) || '';
      const ws = this.workspaceOfPeer(p);
      const parent = p.parentId ? (this.hub && this.hub.peers || []).find((x) => x.id === p.parentId) : null;
      const permText = '权限 ' + (p.permissionMode === 'full' ? '全部权限（免除询问）' : '受限权限');
      const wsLabel = ws.root ? this.projectLabel(ws.root) : '';
      const wsBits = [ws.root ? '工作区 ' + (wsLabel && wsLabel !== ws.root ? wsLabel + '（' + ws.root + '）' : ws.root) : '工作区 未设置'];
      if (ws.inheritedFrom) wsBits.push('继承自 ' + (ws.inheritedFromName || ws.inheritedFrom));
      if (ws.previous.length) wsBits.push('旧工作区 ' + ws.previous.length + ' 个' + (ws.keepPrevious ? '（保留访问）' : '（不可访问）'));
      const metaBits = [
        parent ? '上级 ' + (parent.windowName || parent.name || parent.id) : '顶级窗口',
        hasKids ? '下级 ' + c.kidsCount + ' 个' : '',
        p.role ? '角色 ' + p.role : '',
        p.model ? '模型 ' + p.model : '',
        permText,
        ...wsBits,
      ].filter(Boolean);
      const tip = [p.name || '', p.id || '', role, status, ...metaBits,
        p.seqCode ? '序列码 ' + p.seqCode : '',
        (p.formerNames && p.formerNames.length) ? '曾用名 ' + p.formerNames.join(' / ') : '',
        rawWin ? '原名「' + rawWin + '」含替换字符（接入方需按 UTF-8 发送）' : ''].filter(Boolean).join(' · ');
      const roleChip = p.role ? '<span class="wn-role" title="角色">' + SC.esc(p.role) + '</span>' : '';
      const modelChip = p.model ? '<span class="wn-model" title="' + SC.esc(p.model) + '">' + SC.esc(String(p.model).split('/').pop()) + '</span>' : '';
      const fold = hasKids
        ? '<button type="button" class="wnd-fold" data-wnd-fold="1" aria-expanded="' + (collapsed ? 'false' : 'true') + '" title="' + (collapsed ? '展开下级' : '折叠下级') + '">' + SC.ic('chev', 'i s chev') + '<span class="wnd-cnt">' + Number(c.kidsCount) + '</span></button>'
        : '';
      return '<div class="wnd' + (on ? ' on' : '') + (hasKids ? ' has-kids' : '') + '" data-peer="' + SC.esc(p.id || p.name || '') + '" draggable="true" style="--c:' + SC.esc(color) + '" title="' + SC.esc(tip) + '">' +
        fold + '<i class="wbar"></i>' +
        // 第一行：固定窗口名（改名/派角色才变）；第二行：随聊天自动更新的摘要 —— 它是对窗口的解释，不改名字
        '<span class="wtx"><span class="wnm">' + SC.esc(wname) + '</span><span class="wsub">' + SC.esc(status) + '</span></span>' + roleChip + modelChip +
        '<button type="button" class="wnd-m" data-wnd-menu="1" title="窗口设置：角色 / 模型 / 隶属与工作区" aria-label="窗口设置">' + SC.ic('dots', 'i s') + '</button>' +
        '<button type="button" class="wnd-x" data-wnd-close="1" title="关闭窗口" aria-label="关闭 ' + SC.esc(wname) + '">' + SC.ic('x', 'i') + '</button></div>';
    },

    /* 窗口搜索：按名称 / 工具 / 角色 / 模型 / 工作区 / 权限 / id 匹配（大小写不敏感） */
    matchesQuery(p) {
      const q = String(this.winQuery || '').trim().toLowerCase();
      if (!q) return true;
      const hay = [p.name, p.windowName, p.toolName, p.kind, p.role, p.model, p.windowGroup, p.id, p.project, p.workspaceRoot, p.permissionMode === 'full' ? '全部权限 免除询问' : '受限权限']
        .filter((v) => v != null && String(v) !== '').join(' ').toLowerCase();
      return hay.indexOf(q) >= 0;
    },

    /** 真实数据：窗口从属树（顶级窗口直接是 .wnd 行；子窗口缩进递归显示）。 */
    renderTree() {
      const box = $('#groups');
      if (!box) return;
      const query = String(this.winQuery || '').trim();
      const q = query.toLowerCase();
      // 已关闭的窗口（closedAt）不再留在窗口树里；历史对话仍可在「其它 AI」抽屉的未连接列表里只读查看。
      const allPeers = ((this.hub && this.hub.peers) || []).filter((p) => p && p.id && !p.closedAt && !this.isStaleProbe(p));
      // 选中的窗口已关闭/被归档后清掉过期选中态，避免顶栏仍拿隐藏窗口当当前窗口。
      if (this.groupState.sel && !allPeers.some((p) => p.id === this.groupState.sel)) {
        this.groupState.sel = '';
        this.saveGroups();
      }
      const tree = this.buildTree(allPeers);
      let showSet = null;
      if (q) {
        const byId = new Map(allPeers.map((p) => [p.id, p]));
        const matched = new Set(allPeers.filter((p) => this.matchesQuery(p)).map((p) => p.id));
        showSet = new Set(matched);
        // 命中子窗口时保留祖先路径；命中父窗口时整棵子树一起匹配。
        matched.forEach((id) => {
          const seen = new Set([id]);
          let cur = byId.get(id);
          while (cur && cur.parentId && !seen.has(cur.parentId)) {
            const pid = cur.parentId;
            if (!byId.has(pid)) break;
            seen.add(pid);
            showSet.add(pid);
            cur = byId.get(pid);
          }
          const queue = (tree.byParent.get(id) || []).slice();
          const walked = new Set();
          while (queue.length) {
            const k = queue.shift();
            if (!k || walked.has(k.id)) continue;
            walked.add(k.id);
            showSet.add(k.id);
            (tree.byParent.get(k.id) || []).forEach((x) => queue.push(x));
          }
        });
        if (!matched.size) {
          box.innerHTML = '<div class="wn-search-empty">没有匹配「' + SC.esc(query) + '」的窗口</div>';
          this._cur = '';
          return;
        }
      }
      const kidsOf = (id) => (tree.byParent.get(id) || []).filter((k) => !showSet || showSet.has(k.id));
      const visited = new Set();
      const renderNode = (p, depth) => {
        if (!p || visited.has(p.id)) return '';
        visited.add(p.id);
        const kids = kidsOf(p.id);
        const collapsed = !q && this.isTreeCollapsed(p.id);
        const row = this.wndRowHtml(p, { kidsCount: kids.length, collapsed, depth });
        const kidsHtml = kids.length ? '<div class="wt-kids">' + kids.map((k) => renderNode(k, depth + 1)).join('') + '</div>' : '';
        return '<div class="wt-node' + (collapsed ? ' collapsed' : '') + (kids.length ? ' has-kids' : '') + '" data-node="' + SC.esc(p.id) + '" style="--depth:' + depth + '">' + row + kidsHtml + '</div>';
      };
      const roots = tree.roots.filter((p) => !showSet || showSet.has(p.id));
      let html = roots.map((p) => renderNode(p, 0)).join('');
      // 兜底（理论上无环）：仍未渲染的窗口直接平铺，绝不让窗口从侧栏消失。
      const leftover = allPeers.filter((p) => (!showSet || showSet.has(p.id)) && !visited.has(p.id));
      if (leftover.length) html += leftover.map((p) => renderNode(p, 0)).join('');
      const rootCount = roots.length + leftover.length;
      const rootHtml = '<div class="wt-root" data-wnd-root="1" title="顶级窗口 · 把窗口拖到这里（或下方空白处）即可脱离上级，回到顶级">' +
        '<span class="wt-root-t">顶级窗口</span><span class="wt-root-h">拖到此处脱离上级</span><span class="cnt">' + rootCount + '</span></div>';
      this._cur = '';
      box.innerHTML = rootHtml + '<div class="wnd-tree" data-wnd-tree="1">' + (html || '<div class="wnd-empty">暂无窗口</div>') + '</div>';
    },

    renderGroups() {
      if (this.demo) return this.renderGroupsLegacy();
      return this.renderTree();
    },

    /** 演示模式沿用旧分组渲染（console-inpage.js 的演示用例依赖 .grp/.grp-h）。 */
    renderGroupsLegacy() {
      const box = $('#groups');
      if (!box) return;
      const query = String(this.winQuery || '').trim();
      const all = this.orderGroups(this.groups || []);
      const groups = query
        ? all.map((g) => Object.assign({}, g, { windows: (g.windows || []).filter((p) => this.matchesQuery(p)) })).filter((g) => (g.windows || []).length)
        : all;
      if (!groups.length) {
        box.innerHTML = query ? '<div class="wn-search-empty">没有匹配「' + SC.esc(query) + '」的窗口</div>' : '';
        this._cur = '';
        return;
      }
      const cur = this.resolveCur(groups);
      this._cur = cur ? cur.name : '';
      box.innerHTML = groups.map((g) => {
        const open = this.isOpen(g.name);
        const list = g.windows || [];
        const label = this.groupLabel(g.name);
        const wins = list.map((p, wi) => {
          const on = !!p.id && p.id === this.groupState.sel;
          const color = p.color || g.color || 'var(--cobalt)';
          const role = p.label != null ? p.label : this.peerStatus(p);
          const status = this.peerStatus(p);
          const wname = this.demo || p.label != null ? (unreadableName(p.name) ? this.windowOf(p, wi) : (p.name || '')) : this.windowOf(p, wi);
          const rawWin = [p.rawName, p.rawWindowName, p.name, p.windowName].find((v) => v && unreadableName(v)) || '';
          const metaBits = [p.role ? '角色 ' + p.role : '', p.model ? '模型 ' + p.model : '', p.windowGroup ? '工作组 ' + p.windowGroup : ''].filter(Boolean);
          const tip = this.demo
            ? [wname, role].filter(Boolean).join(' · ')
            : [p.name || '', p.id || '', role, status, ...metaBits,
              p.seqCode ? '序列码 ' + p.seqCode : '',
              p.project ? '项目 ' + this.projectLabel(p.project) : '',
              (p.formerNames && p.formerNames.length) ? '曾用名 ' + p.formerNames.join(' / ') : '',
              rawWin ? '原名「' + rawWin + '」含替换字符（接入方需按 UTF-8 发送）' : ''].filter(Boolean).join(' · ');
          const roleChip = p.role ? '<span class="wn-role" title="角色">' + SC.esc(p.role) + '</span>' : '';
          const modelChip = p.model ? '<span class="wn-model" title="' + SC.esc(p.model) + '">' + SC.esc(String(p.model).split('/').pop()) + '</span>' : '';
          return '<div class="wnd' + (on ? ' on' : '') + '" data-peer="' + SC.esc(p.id || p.name || '') + '" draggable="true" style="--c:' + SC.esc(color) + '" title="' + SC.esc(tip) + '">' +
            '<i class="wbar"></i>' +
            // 第一行：固定窗口名（改名/派角色才变）；第二行：随聊天自动更新的摘要 —— 它是对窗口的解释，不改名字
            '<span class="wtx"><span class="wnm">' + SC.esc(wname) + '</span><span class="wsub">' + SC.esc(status) + '</span></span>' + roleChip + modelChip +
            '<button type="button" class="wnd-m" data-wnd-menu="1" title="窗口设置：角色 / 模型 / 工作组" aria-label="窗口设置">' + SC.ic('dots', 'i s') + '</button>' +
            '<button type="button" class="wnd-x" data-wnd-close="1" title="关闭窗口" aria-label="关闭 ' + SC.esc(wname) + '">' + SC.ic('x', 'i') + '</button></div>';
        }).join('');
        const empty = list.length ? '' : '<div class="wnd-empty">' + (g.custom ? '本地分组 · 暂无窗口' : '暂无窗口') + '</div>';
        return '<div class="grp' + (open ? ' open' : '') + (g.name === this._cur ? ' cur' : '') + '" data-g="' + SC.esc(g.name) + '" style="--c:' + SC.esc(g.color || 'var(--cobalt)') + '">' +
          '<div class="grp-h" draggable="true" title="点击展开 / 折叠 · 双击名称重命名 · 拖动排序">' + SC.ic('chev', 'i s chev') +
          '<i class="gbar"></i>' +
          '<span class="gnm">' + SC.esc(label) + '</span>' +
          '<span class="cnt">' + list.length + '</span></div>' +
          '<div class="grp-b"><div>' + wins + empty + '</div></div></div>';
      }).join('');
    },

    onGroupClick(name) {
      if (!name) return;
      const st = this.groupState;
      if (name === this._cur) st.open[name] = !this.isOpen(name);
      else {
        st.cur = name;
        st.open[name] = true;
      }
      this.saveGroups();
      this.renderGroups();
    },

    onWindowClick(peerId) {
      if (!peerId) return;
      if (this.demo) {
        const g = (this.groups || []).find((x) => (x.windows || []).some((w) => w.id === peerId));
        if (g) {
          this.groupState.cur = g.name;
          this.groupState.open[g.name] = true;
        }
      } else {
        // 展开所有祖先，保证选中的窗口在树里可见
        const peers = (this.hub && this.hub.peers) || [];
        const byId = new Map(peers.map((p) => [p.id, p]));
        let cur = byId.get(peerId);
        const seen = new Set([peerId]);
        while (cur && cur.parentId && !seen.has(cur.parentId)) {
          if (this.treeCollapsed && this.treeCollapsed[cur.parentId]) delete this.treeCollapsed[cur.parentId];
          seen.add(cur.parentId);
          cur = byId.get(cur.parentId);
        }
        this.saveTreeState();
      }
      this.groupState.sel = peerId;
      this.saveGroups();
      this.renderGroups();
    },

    async closeWindow(peerId) {
      if (!peerId) return;
      const host = (this.groups || []).find((x) => (x.windows || []).some((w) => w.id === peerId));
      const win = this.demo ? (host ? (host.windows || []).find((w) => w.id === peerId) : null) : this.wndOf(peerId);
      const wname = (win && (win.name || win.windowName)) || '';
      if (this.demo) {
        if (host) host.windows = host.windows.filter((w) => w.id !== peerId);
        if (this.groupState.sel === peerId) this.groupState.sel = '';
        this.renderGroups();
        SC.toast('已关闭窗口' + (wname ? '「' + wname + '」' : ''), 'x');
        return;
      }
      try {
        if (!SC.api || !SC.api.otherAi) throw new Error('桌面接口不可用');
        const res = await SC.api.otherAi.close(peerId);
        if (res && res.ok === false) throw new Error(res.error || '关闭失败');
        if (this.groupState.sel === peerId) { this.groupState.sel = ''; this.saveGroups(); }
        // 立即把该窗口标记为已关闭并从窗口树移除（不等待下一次 hub 轮询），关闭后窗口条马上消失。
        if (this.hub && Array.isArray(this.hub.peers)) {
          const target = this.hub.peers.find((p) => p && p.id === peerId);
          if (target) {
            target.closedAt = Date.now();
            target.online = false;
            this.renderGroups();
            this.renderAis();
          }
        }
        if (SC.store && SC.store.refreshHub) await SC.store.refreshHub();
        SC.toast('已关闭窗口' + (wname ? '「' + wname + '」' : ''), 'x');
      } catch (err) {
        if (SC.store && SC.store.refreshHub) SC.store.refreshHub().catch(() => {});
        SC.toast((err && err.message) || '关闭失败', 'x');
      }
    },

    /**
     * 窗口右键菜单：窗口设置 / 关闭 / 归档 / 删除。
     * 归档 = 记录移到历史表、对话保留可只读回看；删除 = 记录+对话+评价一并删除（需二次确认）。
     */
    /**
     * 窗口右键菜单（侧栏窗口行与「其它 AI」抽屉共用）。
     * @param {string} pid 窗口（peer）id
     * @param {number} x 触发位置 X
     * @param {number} y 触发位置 Y
     * @param {HTMLElement} [row] 触发行；抽屉里右键时传 null（用鼠标位置造虚拟锚点）
     * @param {number} [z] SC.overlay 层级：抽屉是 60，菜单必须更高 Esc 才先关菜单
     */
    openWndCtx(pid, x, y, row, z, fallbackName) {
      const id = String(pid || (row && row.dataset && row.dataset.peer) || '');
      const nm = row && row.querySelector ? row.querySelector('.wnm') : null;
      const live = id ? this.peerById(id) : null;
      const domName = String((nm && nm.textContent) || fallbackName || '');
      // 活动窗口用真实 peer；抽屉里已归档的记录不在 hub.peers 里，用行内名字兜底（只给「删除」）
      const peer = live || (id ? { id, name: domName, windowName: domName } : null) || (domName ? { id: '', name: domName, windowName: domName } : null);
      if (!peer) return;
      const wname = this.windowOf(peer, 0);
      // 窗口设置浮层需要一个带 getBoundingClientRect 的锚点：抽屉里没有侧栏行，就用鼠标位置造一个
      const anchor = row || {
        dataset: { peer: id },
        querySelector: () => null,
        getBoundingClientRect: () => {
          const left = Number(x) || 0;
          const top = Number(y) || 0;
          return { left, top, right: left + 12, bottom: top + 12, width: 12, height: 12 };
        },
      };
      // 右键/设置浮层挂在 body 上，视觉层级要高于设置面板(80)与其它 AI 抽屉(60)，Esc 栈才一致。
      const baseZ = Number(z) > 0 ? Number(z) : 82;
      let pop = $('#wndCtx');
      if (!pop) {
        pop = SC.el('div', { id: 'wndCtx', class: 'pop glass wnd-ctx' });
        document.body.appendChild(pop);
      }
      // 已归档 / 未知记录只给「删除」：窗口设置、关闭、归档对它都会 404
      const full = !!live || this.demo;
      const seq = String((live && live.seqCode) || peer.seqCode || '');
      pop.innerHTML =
        '<h5>' + SC.esc(wname) + (seq ? '<i class="ctx-code">' + SC.esc(seq) + '</i>' : '') + '</h5>' +
        (full
          ? '<button type="button" data-ctx="settings">' + SC.ic('gear') + '窗口设置</button>' +
            (live ? '<button type="button" data-ctx="child">' + SC.ic('plus') + '新建 Sansan 雇员（附属）</button>' : '') +
            (live && peer.parentId ? '<button type="button" data-ctx="detach">' + SC.ic('expand') + '脱离上级</button>' : '') +
            '<button type="button" data-ctx="close">' + SC.ic('power') + '关闭窗口</button>' +
            '<div class="ctx-sep"></div>' +
            '<button type="button" data-ctx="project">' + SC.ic('folder') + '<span class="ctx-tx">项目文件夹</span><span class="ctx-v">' + SC.esc(this.projectLabel(peer.project)) + '</span></button>' +
            '<button type="button" data-ctx="archive">' + SC.ic('box') + '归档窗口</button>'
          : '<div style="font-size:11px;color:var(--ink4);padding:0 8px 6px">该记录已归档，只能彻底删除</div>') +
        '<button type="button" class="danger" data-ctx="delete" data-armed="0">' + SC.ic('trash') + '<span>删除窗口</span></button>';
      const W = 200;
      const H = live ? 256 : 178;
      pop.style.left = Math.round(SC.clamp(Number(x) || 0, 8, Math.max(8, window.innerWidth - W - 8))) + 'px';
      pop.style.top = Math.round(SC.clamp(Number(y) || 0, 8, Math.max(8, window.innerHeight - H - 8))) + 'px';
      pop.classList.add('show');
      const resetArmed = () => {
        const d = pop.querySelector('[data-ctx="delete"]');
        if (!d) return;
        d.dataset.armed = '0';
        d.classList.remove('armed');
        const s = d.querySelector('span');
        if (s) s.textContent = '删除窗口';
      };
      const close = () => {
        pop.classList.remove('show');
        resetArmed();
      };
      pop.onclick = (e) => {
        // 项目文件夹二级页：选工程 / 清除 / 返回
        const pick = e.target.closest('button[data-proj-pick]');
        if (pick) {
          e.stopPropagation();
          this.setPeerProject(peer.id, pick.dataset.projPick || '');
          return;
        }
        if (e.target.closest('button[data-proj-back]')) {
          e.stopPropagation();
          this.openWndCtx(peer.id, x, y, row, baseZ, fallbackName);
          return;
        }
        const b = e.target.closest('button[data-ctx]');
        if (!b) return;
        e.stopPropagation();
        const act = b.dataset.ctx;
        if (act === 'project') {
          this.openWndProjectPicker(pop, peer);
          return;
        }
        if (act === 'settings') {
          close();
          this.openWndMenu(anchor, baseZ + 1);
          return;
        }
        if (act === 'child') {
          close();
          this.createWindowNow(peer.id);
          return;
        }
        if (act === 'detach') {
          close();
          this.reparentPeer(peer.id, '');
          return;
        }
        if (act === 'close') {
          close();
          this.closeWindow(peer.id);
          return;
        }
        if (act === 'archive') {
          close();
          this.archiveWindow(peer.id);
          return;
        }
        if (act === 'delete') {
          // 二次确认：第一次点只把按钮变成「确认删除…」，4 秒内再点才执行。
          if (b.dataset.armed !== '1') {
            b.dataset.armed = '1';
            b.classList.add('armed');
            const s = b.querySelector('span');
            if (s) s.textContent = '确认删除「' + wname + '」';
            if (this._ctxArmTimer) clearTimeout(this._ctxArmTimer);
            this._ctxArmTimer = setTimeout(() => resetArmed(), 4000);
            return;
          }
          if (this._ctxArmTimer) clearTimeout(this._ctxArmTimer);
          close();
          this.deleteWindow(peer.id);
        }
      };
      SC.overlay.add({ id: 'wnd-ctx', z: baseZ, isOpen: () => pop.classList.contains('show'), close });
    },

    async archiveWindow(peerId) {
      if (!peerId) return;
      if (this.demo) {
        SC.toast('演示模式下不能归档窗口', 'x');
        return;
      }
      const win = this.wndOf(peerId);
      const wname = (win && (win.windowName || win.name)) || '';
      try {
        if (!SC.api || !SC.api.otherAi || !SC.api.otherAi.archive) throw new Error('桌面接口不可用');
        const res = await SC.api.otherAi.archive(peerId);
        if (res && res.ok === false) throw new Error(res.error || '归档失败');
        if (this.groupState.sel === peerId) {
          this.groupState.sel = '';
          this.saveGroups();
        }
        if (SC.store && SC.store.refreshHub) await SC.store.refreshHub();
        SC.toast('已归档窗口' + (wname ? '「' + wname + '」' : '') + '，对话保留可回看', 'check');
      } catch (err) {
        SC.toast((err && err.message) || '归档失败', 'x');
      }
    },

    async deleteWindow(peerId) {
      if (!peerId) return;
      if (this.demo) {
        SC.toast('演示模式下不能删除窗口', 'x');
        return;
      }
      const win = this.wndOf(peerId);
      const wname = (win && (win.windowName || win.name)) || '';
      try {
        if (!SC.api || !SC.api.otherAi || !SC.api.otherAi.remove) throw new Error('桌面接口不可用');
        const res = await SC.api.otherAi.remove(peerId);
        if (res && res.ok === false) throw new Error(res.error || '删除失败');
        if (this.groupState.sel === peerId) {
          this.groupState.sel = '';
          this.saveGroups();
        }
        if (SC.store && SC.store.refreshHub) await SC.store.refreshHub();
        SC.toast('已删除窗口' + (wname ? '「' + wname + '」' : '') + '及其对话记录', 'x');
      } catch (err) {
        SC.toast((err && err.message) || '删除失败', 'x');
      }
    },

    /** 项目文件夹绑定值 → 可读标签（优先用工程名，退化成路径末段）。 */
    projectLabel(root) {
      const r = String(root || '');
      if (!r) return '未绑定';
      const hit = (this.projects() || []).find((p) => String(p.root || p.id || '') === r);
      if (hit && hit.name) return hit.name;
      const seg = r.split(/[\\/]/).filter(Boolean);
      return seg.length ? seg[seg.length - 1] : r;
    },

    /** 右键 → 项目文件夹二级页：列出已打开的工程，选中即绑定（AI 拿它当自己的工作根）。 */
    openWndProjectPicker(pop, peer) {
      if (!pop) return;
      const list = this.projects() || [];
      const cur = String(peer.project || '');
      pop.innerHTML =
        '<h5>项目文件夹<i class="ctx-code">' + SC.esc(this.windowOf(peer, 0)) + '</i></h5>' +
        (list.length
          ? list.map((p) => {
              const val = String(p.root || p.id || '');
              const on = !!val && val === cur;
              return '<button type="button" data-proj-pick="' + SC.esc(val) + '"' + (on ? ' class="on"' : '') + '>' +
                SC.ic('folder') + '<span class="ctx-tx">' + SC.esc(p.name || val) + '</span>' +
                (on ? '<span class="ctx-v">当前</span>' : '') + '</button>';
            }).join('')
          : '<div style="font-size:11px;color:var(--ink4);padding:0 8px 6px">还没有打开的工程</div>') +
        (cur ? '<div class="ctx-sep"></div><button type="button" data-proj-pick="">' + SC.ic('x') + '清除绑定</button>' : '') +
        '<div class="ctx-sep"></div><button type="button" data-proj-back="1">' + SC.ic('chev') + '返回</button>';
    },

    async setPeerProject(peerId, root) {
      if (!peerId) return;
      if (this.demo) {
        SC.toast('演示模式下不能设置项目文件夹', 'x');
        return;
      }
      const res = await this.setPeerMeta(peerId, { project: String(root || '') });
      if (res) SC.toast(root ? '已绑定项目文件夹「' + this.projectLabel(root) + '」' : '已清除项目文件夹', 'check');
    },

    /**
     * 新建窗口：**一键直达，不弹表单**。
     * 编号与默认名（Sansan雇员N）由 Hub 统一分配——只有仍显示默认名的窗口才占号，
     * 改名 / 派角色 / 删除都会把号让出来，所以拿到的永远是最小可用号。
     */
    async createWindowNow(parentId) {
      if (this.demo) {
        SC.toast('演示模式下不能新建窗口', 'x');
        return null;
      }
      if (this._waddBusy) return null;
      this._waddBusy = true;
      try {
        if (!SC.api || !SC.api.otherAi || !SC.api.otherAi.createWindow) throw new Error('桌面接口不可用');
        // 顶级新建：parentId=''（不再写 windowGroup，避免又出现同名分组头）；右键附属：parentId=父窗口 id。
        const pid = String(parentId == null ? '' : parentId).trim();
        const res = await SC.api.otherAi.createWindow({ group: '本地', kind: 'sansan', parentId: pid });
        if (!res || res.ok === false) throw new Error((res && res.error) || '新建窗口失败');
        if (SC.store && SC.store.refreshHub) await SC.store.refreshHub();
        // 搜索过滤状态下新建窗口：清空搜索，保证新窗口立刻可见。
        this.winQuery = '';
        const wsInp = $('#wndSearch');
        if (wsInp) wsInp.value = '';
        const wsX = $('#wndSearchX');
        if (wsX) wsX.hidden = true;
        const id = res.id || '';
        if (pid) {
          // 附属新窗口：自动展开父节点并选中新窗口
          if (this.treeCollapsed) delete this.treeCollapsed[pid];
          this.saveTreeState();
        }
        this.groupState.sel = id;
        this.saveGroups();
        this.renderGroups();
        const parent = pid ? this.peerById(pid) : null;
        const tail = parent ? '（附属「' + this.windowOf(parent, 0) + '」）' : '';
        SC.toast('已新建窗口「' + (res.windowName || '') + '」' + tail + (res.seqCode ? ' · ' + res.seqCode : ''), 'check');
        return res;
      } catch (err) {
        SC.toast((err && err.message) || '新建窗口失败', 'x');
        return null;
      } finally {
        this._waddBusy = false;
      }
    },

    openGroupAdd(anchor) {
      let pop = $('#groupAddPop');
      if (!pop) {
        pop = SC.el('div', { id: 'groupAddPop', class: 'pop glass', style: 'width:240px;padding:12px' });
        pop.innerHTML = '<h4>新建项目团</h4>' +
          '<div class="flt" style="height:30px;margin-bottom:9px"><input id="groupAddName" maxlength="24" placeholder="项目团名称" /></div>' +
          '<div style="display:flex;gap:6px;justify-content:flex-end"><button type="button" class="btn sm" data-gadd-cancel>取消</button><button type="button" class="btn sm pri" data-gadd-ok>创建</button></div>';
        document.body.appendChild(pop);
        pop.querySelector('[data-gadd-ok]').addEventListener('click', () => this.commitAddGroup());
        pop.querySelector('[data-gadd-cancel]').addEventListener('click', () => pop.classList.remove('show'));
        const inp = pop.querySelector('#groupAddName');
        inp.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') { e.preventDefault(); this.commitAddGroup(); }
          else if (e.key === 'Escape') pop.classList.remove('show');
        });
      }
      if (pop.classList.contains('show')) { pop.classList.remove('show'); return; }
      const r = anchor.getBoundingClientRect();
      pop.style.left = Math.round(Math.min(window.innerWidth - 252, Math.max(8, r.right - 240))) + 'px';
      pop.style.top = Math.round(r.bottom + 6) + 'px';
      pop.classList.add('show');
      const inp = pop.querySelector('#groupAddName');
      inp.value = '';
      setTimeout(() => inp.focus(), 20);
    },

    commitAddGroup() {
      const pop = $('#groupAddPop');
      const inp = pop && pop.querySelector('#groupAddName');
      const name = String(inp ? inp.value : '').trim();
      if (!name) { if (inp) inp.focus(); return; }
      const dup = (this.groups || []).some((g) => g.name === name || this.groupLabel(g.name) === name) || (this.customGroups || []).includes(name);
      if (dup) { SC.toast('已有同名项目团', 'x'); return; }
      this.customGroups.push(name);
      if (!this.groups) this.groups = [];
      this.groups.push({ name, color: 'var(--violet)', lamp: 'off', windows: [], custom: true });
      this.groupState.cur = name;
      this.groupState.open[name] = true;
      this.saveMeta();
      this.saveGroups();
      if (pop) pop.classList.remove('show');
      this.renderGroups();
      SC.toast('已新建项目团「' + name + '」', 'check');
    },

    grpEl(name) {
      return Array.from(document.querySelectorAll('#groups .grp')).find((e) => e.dataset.g === name) || null;
    },

    /**
     * 「⋯」菜单 / 项目团标题右键：分组相关操作全部收在这里（标题栏不再单放 + 按钮）。
     * @param {HTMLElement} [anchor] 定位锚点（标题栏 ⋯ 按钮）
     * @param {number} [x] 右键时的鼠标位置
     * @param {number} [y]
     * @param {string} [targetGroup] 右键的是哪个项目团（不传则用当前项）
     */
    openGroupMore(anchor, x, y, targetGroup) {
      let pop = $('#groupMorePop');
      if (!pop) {
        pop = SC.el('div', { id: 'groupMorePop', class: 'pop glass wnd-ctx' });
        document.body.appendChild(pop);
        pop.onclick = (e) => {
          const b = e.target.closest('button[data-more]');
          if (!b) return;
          e.stopPropagation();
          const act = b.dataset.more;
          const target = pop.dataset.target || '';
          pop.classList.remove('show');
          if (act === 'new-team') this.openGroupAdd($('#groupMore') || b);
          else if (act === 'rename-team') this.renameGroupByName(target);
          else if (act === 'toggle-team') this.onGroupClick(target);
          else if (act === 'expand-all') { this.treeCollapsed = {}; this.saveTreeState(); this.renderGroups(); }
          else if (act === 'collapse-all') {
            const next = {};
            ((this.hub && this.hub.peers) || []).forEach((p) => { if (p && p.id) next[p.id] = true; });
            this.treeCollapsed = next;
            this.saveTreeState();
            this.renderGroups();
          } else if (act === 'mini') this.toggleMini();
        };
      }
      const cur = String(targetGroup || (this.groupState && this.groupState.cur) || '');
      const grp = cur ? (this.groups || []).find((g) => g.name === cur) : null;
      pop.dataset.target = cur;
      if (!this.demo) {
        pop.innerHTML =
          '<h5>窗口列表</h5>' +
          '<button type="button" data-more="expand-all">' + SC.ic('down') + '展开全部下级</button>' +
          '<button type="button" data-more="collapse-all">' + SC.ic('chev') + '折叠全部下级</button>' +
          '<div class="ctx-sep"></div>' +
          '<button type="button" data-more="mini">' + SC.ic('collapse') + (this.mini ? '展开侧栏' : '收起侧栏（只留灯带）') + '</button>';
      } else {
        pop.innerHTML =
          '<h5>项目团</h5>' +
          '<button type="button" data-more="new-team">' + SC.ic('plus') + '新建项目团</button>' +
          (grp
            ? '<button type="button" data-more="rename-team">' + SC.ic('pen') + '重命名「' + SC.esc(this.groupLabel(cur)) + '」</button>' +
              '<button type="button" data-more="toggle-team">' + SC.ic('chev') + (this.isOpen(cur) ? '折叠' : '展开') + '「' + SC.esc(this.groupLabel(cur)) + '」</button>'
            : '') +
          '<div class="ctx-sep"></div>' +
          '<button type="button" data-more="mini">' + SC.ic('collapse') + (this.mini ? '展开侧栏' : '收起侧栏（只留灯带）') + '</button>';
      }
      if (Number.isFinite(x) && Number.isFinite(y)) {
        pop.style.left = Math.round(SC.clamp(x, 8, Math.max(8, window.innerWidth - 210))) + 'px';
        pop.style.top = Math.round(SC.clamp(y, 8, Math.max(8, window.innerHeight - 190))) + 'px';
      } else if (anchor && anchor.getBoundingClientRect) {
        const r = anchor.getBoundingClientRect();
        pop.style.left = Math.round(Math.min(window.innerWidth - 210, Math.max(8, r.right - 200))) + 'px';
        pop.style.top = Math.round(r.bottom + 6) + 'px';
      }
      pop.classList.add('show');
      SC.overlay.add({ id: 'group-more', z: 46, isOpen: () => pop.classList.contains('show'), close: () => pop.classList.remove('show') });
    },

    renameGroupByName(name) {
      const el = this.grpEl(name);
      if (el) this.startRenameGrp(el);
      else this.openGroupAdd($('#groupMore'));
    },

    /** 侧栏收起：只剩一条灯带（色条），聊天区吃掉让出来的宽度。 */
    toggleMini() {
      const side = $('#side');
      if (!side) return;
      const mini = !side.classList.contains('mini');
      side.classList.toggle('mini', mini);
      this.mini = mini;
      lsSet('sansan-console-side-mini', mini ? '1' : '');
      SC.toast(mini ? '侧栏已收起为图标栏（点顶部按钮展开）' : '侧栏已展开', 'check');
    },

    restoreMini() {
      const side = $('#side');
      if (!side) return;
      this.mini = lsGet('sansan-console-side-mini') === '1';
      side.classList.toggle('mini', this.mini);
    },

    startRenameGrp(grpEl) {
      if (!grpEl || grpEl.querySelector('.gnm-edit')) return;
      const name = grpEl.dataset.g;
      const labelEl = grpEl.querySelector('.gnm');
      if (!labelEl || !name) return;
      const old = this.groupLabel(name);
      const input = SC.el('input', { class: 'gnm-edit', type: 'text', value: old, maxlength: '32', 'aria-label': '重命名分组' });
      labelEl.replaceWith(input);
      input.focus();
      input.select();
      let done = false;
      const finish = (save) => {
        if (done) return;
        done = true;
        const val = String(input.value || '').trim();
        if (save && val && val !== old) {
          if (this.customGroups.includes(name)) {
            const i = this.customGroups.indexOf(name);
            this.customGroups[i] = val;
            this.groupOrder = this.groupOrder.map((n) => (n === name ? val : n));
            const g = (this.groups || []).find((x) => x.name === name);
            if (g) g.name = val;
            if (this.groupState.cur === name) this.groupState.cur = val;
            if (this.groupState.open && Object.prototype.hasOwnProperty.call(this.groupState.open, name)) {
              this.groupState.open[val] = this.groupState.open[name];
              delete this.groupState.open[name];
            }
          } else {
            this.groupAliases[name] = val;
          }
          this.saveMeta();
          this.saveGroups();
          SC.toast('已重命名分组', 'check');
        }
        this.renderGroups();
      };
      input.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') { e.preventDefault(); finish(true); }
        else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
      });
      input.addEventListener('blur', () => finish(true));
      input.addEventListener('click', (e) => e.stopPropagation());
      input.addEventListener('dblclick', (e) => e.stopPropagation());
    },

    bindGroupDrag() {
      const box = $('#groups');
      if (!box) return;
      let dragName = '';
      box.addEventListener('dragstart', (e) => {
        const h = e.target.closest && e.target.closest('.grp-h');
        if (!h) return;
        const grp = h.parentNode;
        dragName = grp.dataset.g || '';
        grp.classList.add('dragging');
        try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', dragName); } catch (_) {}
      });
      box.addEventListener('dragend', () => {
        dragName = '';
        $$('#groups .grp').forEach((g) => g.classList.remove('dragging', 'drag-over'));
      });
      box.addEventListener('dragover', (e) => {
        const g = e.target.closest && e.target.closest('.grp');
        if (!g || !dragName || g.dataset.g === dragName) return;
        e.preventDefault();
        $$('#groups .grp').forEach((x) => x.classList.toggle('drag-over', x === g));
      });
      box.addEventListener('drop', (e) => {
        const g = e.target.closest && e.target.closest('.grp');
        if (!g || !dragName || g.dataset.g === dragName) return;
        e.preventDefault();
        const names = this.orderGroups(this.groups || []).map((x) => x.name);
        const from = names.indexOf(dragName);
        const to = names.indexOf(g.dataset.g);
        if (from < 0 || to < 0) return;
        names.splice(to, 0, names.splice(from, 1)[0]);
        this.groupOrder = names;
        this.saveMeta();
        this.renderGroups();
      });
    },

    /* ── 左栏窗口 → 消息抽屉 ─────────────────────────── */
    /** 窗口列表：真实模式取 Hub peers；演示模式从左侧分组窗口合成（不伪造在线）。 */
    peekPeers() {
      if (!this.demo) return (this.hub && this.hub.peers) || [];
      const out = [];
      (this.groups || []).forEach((g) => {
        (g.windows || []).forEach((w, i) => {
          out.push({
            id: w.id,
            name: w.name,
            toolName: g.name || '',
            windowName: w.name,
            windowIndex: i + 1,
            online: !!w.online,
            lastSeenAt: Number(w.lastSeenAt) || 0,
            lastMessageAt: Number(w.lastMessageAt) || 0,
            messageCount: Number(w.messageCount) || 0,
            color: w.color || g.color,
            demoAgent: w.agentKey || '',
          });
        });
      });
      return out;
    },

    /** 侧栏窗口 → 抽屉里的窗口 id（演示模式按 agentKey 映射到 demo-H 这类 id）。 */
    historyTargetId(p) {
      return this.demo && p && p.demoAgent ? 'demo-' + p.demoAgent : (p && p.id) || '';
    },

    writersOf(rel) {
      const out = [];
      const act = this.activeFor(rel);
      if (act && act.by) out.push({ name: act.by, count: 1, color: this.agentColor(act.by) });
      const w = this.scan && this.scan.writers && this.scan.writers[rel];
      if (w) Object.keys(w).forEach((n) => {
        if (!out.some((x) => x.name === n)) out.push({ name: n, count: Number(w[n]) || 0, color: this.agentColor(n) });
      });
      return out.sort((a, b) => b.count - a.count);
    },

    /** 左栏窗口直达消息抽屉：点窗口就打开「本机其它 AI 调度与消息」并选中该窗口，不再弹出中间浮层。 */
    openPeerChat(peerId) {
      if (!peerId) return;
      const peers = this.peekPeers();
      const peer = peers.find((p) => p && (p.id === peerId || this.historyTargetId(p) === peerId));
      const selectId = peer ? (peer.id || peerId) : peerId;
      const targetId = peer ? this.historyTargetId(peer) : peerId;
      this.onWindowClick(selectId);
      if (SC.otherAi && SC.otherAi.openPeer) SC.otherAi.openPeer(targetId);
    },

    /* ── 本地 AI 卡片 ─────────────────────────────────── */
    buildCards() {
      const peers = (this.hub && this.hub.peers) || [];
      const agents = (this.wb && this.wb.agents) || [];
      const used = new Set();
      const out = [];
      agents.forEach((a) => {
        const peer = peers.find((p) => (a.peerId && p.id === a.peerId) || (a.name && p.name === a.name)) || null;
        if (peer) used.add(peer.id);
        out.push(this.makeCard(a, peer));
      });
      peers.forEach((p) => { if (!used.has(p.id)) out.push(this.makeCard(null, p)); });
      const grouped = this.demo ? out : this.groupCards(out, peers);
      grouped.sort((x, y) => Number(y.online) - Number(x.online) || Number(y.recent) - Number(x.recent));
      return grouped;
    },

    groupCards(cards, peers) {
      const map = new Map();
      cards.forEach((c) => {
        const members = c.peerId ? peers.filter((p) => p.id === c.peerId) : peers.filter((p) => p.name === c.name);
        let tool = members.length ? this.toolOf(members[0], peers) : c.name;
        if (!members.length) {
          const base = this.stripDup(c.name);
          if (base !== c.name && peers.some((p) => String(p.toolName || p.name) === base)) tool = base;
        }
        const key = String(tool || c.name).toLowerCase();
        if (!map.has(key)) map.set(key, { tool: tool || c.name, cards: [], members: [] });
        const g = map.get(key);
        g.cards.push(c);
        members.forEach((p) => { if (!g.members.some((m) => m.id === p.id)) g.members.push(p); });
      });
      const out = [];
      map.forEach((g) => {
        const live = peers.filter((p) => !this.isStaleProbe(p) && String(this.toolOf(p, peers)).toLowerCase() === String(g.tool).toLowerCase());
        live.forEach((p) => { if (!g.members.some((m) => m.id === p.id)) g.members.push(p); });
        if (!live.length && g.members.length && g.members.every((p) => this.isStaleProbe(p)) && !g.cards.some((c) => c.agentName)) return;
        g.members.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
        const base = g.cards.find((c) => c.agentName) || g.cards[0];
        const online = g.members.some((p) => p.online) || g.cards.some((c) => c.online);
        const recent = !online && g.members.some((p) => this.isRecent(p));
        const lastAt = Math.max(0, ...g.members.map((p) => Number(p.lastSeenAt || p.lastMessageAt || 0)));
        const writes = g.cards.reduce((s, c) => (c.writes == null ? s : (s || 0) + Number(c.writes || 0)), null);
        const onlineCard = g.cards.find((c) => c.online) || base;
        out.push({
          ...base,
          name: g.tool,
          tool: g.tool,
          online,
          recent,
          color: (g.members.find((p) => p.online) || g.members[0] || {}).color || base.color,
          writes: writes == null ? base.writes : writes,
          last: lastAt ? SC.relTime(lastAt) : base.last,
          lamp: g.cards.some((c) => c.lamp === 'warn run') ? 'warn run' : online ? 'done' : recent ? 'done' : 'off',
          peerId: (onlineCard && onlineCard.peerId) || base.peerId,
          members: g.members.map((p, i) => ({ id: p.id, label: this.windowOf(p, i), name: p.name, online: !!p.online, recent: this.isRecent(p), status: this.peerStatus(p), color: p.color })),
        });
      });
      return out;
    },

    makeCard(agent, peer) {
      const raw = (agent && agent.perms) || {};
      const perms = {};
      const permArgs = {};
      PM.forEach(([zh, en]) => {
        if (zh === '约') {
          let v = raw['约'] != null ? raw['约'] : raw.enforce;
          if (v == null && peer) v = peer.sansanEnforced;
          if (v == null) v = !!(this.hub && this.hub.info && this.hub.info.sansanCollab && this.hub.info.sansanCollab.defaultEnforce);
          perms[zh] = v ? 1 : 0;
          permArgs[zh] = '约';
        } else {
          perms[zh] = raw[zh] != null ? !!raw[zh] : !!raw[en];
          permArgs[zh] = raw[zh] != null ? zh : en;
        }
      });
      const name = (agent && agent.name) || (peer && peer.name) || '';
      const online = peer ? !!peer.online : !!(agent && agent.online);
      const lastAt = peer ? (peer.lastSeenAt || peer.lastMessageAt) : agent && agent.lastSeen;
      const now = Date.now();
      let busy = false;
      this.activity.forEach((v) => { if (v.exp > now && v.by && v.by === name) busy = true; });
      return {
        name,
        color: (peer && peer.color) || (agent && agent.color) || 'var(--cobalt)',
        online,
        writes: agent ? agent.writes : null,
        last: SC.relTime(lastAt),
        lamp: busy ? 'warn run' : online ? 'done' : 'off',
        perms,
        permArgs,
        peerId: (peer && peer.id) || (agent && agent.peerId) || '',
        agentName: agent ? agent.name : '',
      };
    },

    renderAis() {
      const box = $('#ais');
      if (!box) return;
      const prev = this.prevWrites || {};
      const now = {};
      box.innerHTML = (this.cards || []).map((c, i) => {
        now[c.name] = c.writes;
        const bump = c.writes != null && prev[c.name] != null && c.writes > prev[c.name];
        const rail = PM.map(([zh, en, icon, tip]) => {
          const off = zh !== '约' && !c.agentName;
          return '<button class="pi' + (c.perms[zh] ? ' on' : '') + '" data-p="' + zh + '" data-tip="' + tip + '" aria-label="' + tip + '" aria-pressed="' + (c.perms[zh] ? 'true' : 'false') + '"' + (off ? ' disabled' : '') + '>' +
            '<svg><use href="#' + icon + '"/></svg></button>';
        }).join('') +
          '<button class="pi pset" data-preset="1" data-tip="权限预设" aria-label="权限预设"><svg><use href="#chev"/></svg></button>';
        const members = c.members || [];
        const multi = !this.demo && members.length > 0;
        const opened = multi && this.isToolOpen(c.tool || c.name);
        const kids = opened ? '<div class="ai-w">' + members.map((m) => {
          const lamp = m.online ? 'run' : m.recent ? 'done' : '';
          const sel = m.id === this.groupState.sel;
          return '<div class="wnd aiw' + (sel ? ' on' : '') + '" data-peer="' + SC.esc(m.id) + '" style="--c:' + SC.esc(m.color || c.color) + '" title="' + SC.esc(m.name + ' · ' + m.id + ' · ' + m.status) + '">' +
            '<i class="bl ' + lamp + '"></i><span class="wnm">' + SC.esc(m.label) + '</span><span class="ag">' + SC.esc(m.status) + '</span></div>';
        }).join('') + '</div>' : '';
        const badge = multi ? '<span class="aicnt" title="连接数">' + members.length + '</span>' : '';
        return '<div class="ai ' + (c.online ? 'on' : 'off') + (multi ? ' tool' : '') + (opened ? ' open' : '') + '" style="--c:' + SC.esc(c.color) + '" data-i="' + i + '" data-tool="' + SC.esc(c.tool || c.name) + '">' +
          '<i class="bl ' + SC.esc(c.lamp || 'off') + '"></i>' +
          '<div class="ai-r"' + (multi ? ' data-tooltoggle="1" title="点击展开或收起各次连接"' : '') + '>' + (multi ? SC.ic('chev', 'i s chev') : '') + '<span class="nm">' + SC.esc(c.name || '--') + '</span>' + badge +
          '<i class="ml ' + (c.online ? 'done' : recentLamp(c)) + '"></i>' +
          '<span class="wc' + (bump ? ' bump' : '') + '" title="写入次数">' + SC.ic('act') + '<b>' + (c.writes == null ? '–' : SC.esc(c.writes)) + '</b></span></div>' +
          '<div class="perms"><span class="prail">' + rail + '</span>' +
          '<span class="last">' + SC.esc(c.last || '') + '</span></div>' + kids + '</div>';
      }).join('');
      this.prevWrites = now;
      const n = $('#aiN');
      if (n) n.textContent = String((this.cards || []).length);
    },

    isToolOpen(tool) {
      const open = this.toolOpen || (this.toolOpen = {});
      if (Object.prototype.hasOwnProperty.call(open, tool)) return !!open[tool];
      return false;
    },

    async onPermClick(btn) {
      const host = btn.closest('.ai');
      const card = host ? this.cards[+host.dataset.i] : null;
      if (!card) return;
      const perm = btn.dataset.p;
      const next = !btn.classList.contains('on');
      btn.classList.toggle('on', next);
      btn.setAttribute('aria-pressed', next ? 'true' : 'false');
      const before = card.perms[perm];
      card.perms[perm] = next ? 1 : 0;
      if (this.demo) {
        if (card.demo && card.demo.p) card.demo.p[perm] = next ? 1 : 0;
        return;
      }
      try {
        if (perm === '约') {
          if (card.peerId) {
            await SC.api.otherAi.setEnforce(card.peerId, next);
            await SC.store.refreshHub(card.peerId);
          } else {
            await SC.api.otherAi.setEnforceDefault(next);
            await SC.store.refreshHub();
          }
        } else {
          if (!card.agentName) throw new Error('AI 未接入工作台');
          await SC.api.wb('setPerm', { name: card.agentName, perm: card.permArgs[perm] || EN[perm], on: next });
          await SC.store.refreshWb();
        }
      } catch (err) {
        btn.classList.toggle('on', !next);
        btn.setAttribute('aria-pressed', next ? 'false' : 'true');
        card.perms[perm] = before;
        SC.toast((err && err.message) || '操作失败', 'x');
      }
    },

    openPresetMenu(btn) {
      const host = btn.closest('.ai');
      const card = host ? this.cards[+host.dataset.i] : null;
      if (!card) return;
      this.presetCard = card;
      let menu = $('#permMenu');
      if (!menu) {
        menu = SC.el('div', { id: 'permMenu', class: 'pop glass', style: 'width:104px;padding:4px' });
        document.body.appendChild(menu);
        menu.addEventListener('click', (e) => {
          const it = e.target.closest('[data-preset]');
          if (it) this.applyPreset(it.dataset.preset);
        });
      }
      if (menu.classList.contains('show') && menu.dataset.for === card.name) {
        menu.classList.remove('show');
        return;
      }
      menu.dataset.for = card.name;
      menu.innerHTML = Object.keys(PRESETS).map((k) => '<button data-preset="' + k + '">' + k + '</button>').join('');
      const r = btn.getBoundingClientRect();
      const w = 104;
      const h = 3 * 26 + 8;
      menu.style.left = Math.round(Math.max(8, Math.min(r.right - w, window.innerWidth - w - 12))) + 'px';
      menu.style.top = Math.round(r.bottom + 4 + h > window.innerHeight ? Math.max(8, r.top - h - 4) : r.bottom + 4) + 'px';
      menu.classList.add('show');
    },

    applyPreset(key) {
      const target = PRESETS[key];
      const card = this.presetCard;
      $('#permMenu')?.classList.remove('show');
      if (!target || !card) return;
      const changed = [];
      ['读', '注', '写'].forEach((zh) => {
        if ((card.perms[zh] ? 1 : 0) !== target[zh]) changed.push({ perm: zh, on: !!target[zh] });
      });
      const enforce = (card.perms['约'] ? 1 : 0) !== target['约'];
      changed.forEach((c) => { card.perms[c.perm] = c.on ? 1 : 0; });
      if (enforce) card.perms['约'] = target['约'];
      this.renderAis();
      if (this.demo) {
        if (card.demo && card.demo.p) {
          changed.forEach((c) => { card.demo.p[c.perm] = c.on ? 1 : 0; });
          if (enforce) card.demo.p['约'] = target['约'];
        }
        return;
      }
      (async () => {
        try {
          for (const c of changed) {
            if (!card.agentName) continue;
            await SC.api.wb('setPerm', { name: card.agentName, perm: card.permArgs[c.perm] || EN[c.perm], on: c.on });
          }
          if (enforce) {
            if (card.peerId) await SC.api.otherAi.setEnforce(card.peerId, !!target['约']);
            else await SC.api.otherAi.setEnforceDefault(!!target['约']);
          }
        } catch (err) {
          SC.toast((err && err.message) || '操作失败', 'x');
        } finally {
          await Promise.allSettled([SC.store.refreshWb(), SC.store.refreshHub(card.peerId || '')]);
        }
      })();
    },

    /* ── MCP 弹层 ─────────────────────────────────────── */
    renderMcp() {
      const ep = this.endpoint || {};
      const http = $('#mcpHttp');
      const stdio = $('#mcpStdio');
      const token = $('#mcpToken');
      if (http) http.textContent = ep.url || '--';
      if (stdio) stdio.textContent = ep.stdio || '--';
      if (token) token.textContent = '••••••••';
      const ok = !!ep.url;
      const chip = $('#mcpState');
      if (chip) {
        chip.textContent = ok ? '监听中' : '未连接';
        chip.className = 'chip ' + (ok ? 'g' : 'n');
      }
      const ml = $('#mcpBtn .ml');
      if (ml) ml.className = 'ml ' + (ok ? 'done' : 'off');
      const rot = $('#mcpRotate');
      if (rot) {
        rot.disabled = true;
        rot.title = '后端未提供令牌轮换接口';
      }
      this.renderMcpCfg();
    },

    buildMcpCfg() {
      const pop = $('#mcpPop');
      if (!pop || $('#mcpCfg')) return;
      const box = SC.el('div', { id: 'mcpCfg', class: 'mcp-cfg' });
      box.innerHTML = '<div class="mcp-cfg-h"><span class="mcp-cfg-t">接入配置</span>' +
        '<button class="ib" id="mcpCopySnip" title="复制片段" aria-label="复制片段"><svg class="i s"><use href="#copy"/></svg></button></div>' +
        '<div class="seg sm" id="mcpEco">' +
        ECOS.map((e) => '<button data-eco="' + e.id + '"' + (e.id === this.mcpEco ? ' class="on"' : '') + '>' + e.label + '</button>').join('') +
        '</div><pre class="mcp-snip" id="mcpSnippet"></pre>';
      const row = $('#mcpCopyCfg') ? $('#mcpCopyCfg').parentNode : null;
      if (row && row.parentNode === pop) pop.insertBefore(box, row);
      else pop.appendChild(box);
      this.renderMcpCfg();
    },

    renderMcpCfg() {
      const pre = $('#mcpSnippet');
      if (!pre) return;
      pre.textContent = this.mcpSnippet(this.mcpEco);
      $$('#mcpEco button').forEach((b) => {
        b.classList.toggle('on', b.dataset.eco === this.mcpEco);
        b.setAttribute('aria-pressed', b.dataset.eco === this.mcpEco ? 'true' : 'false');
      });
    },

    mcpSnippet(eco) {
      const ep = this.endpoint || {};
      const url = ep.url || '';
      const stdio = ep.stdio || '--';
      const node = ep.node || 'node';
      const j = (v) => JSON.stringify(v);
      if (eco === 'openclaw') {
        if (url) return '"mcp": { "servers": { "sansan": {\n  "transport": "streamable-http",\n  "url": ' + j(url) + '\n} } }';
        return '"mcp": { "servers": { "sansan": {\n  "command": ' + j(node) + ',\n  "args": [' + j(stdio) + ']\n} } }';
      }
      if (eco === 'claude') return '"mcpServers": { "sansan": {\n  "command": ' + j(node) + ',\n  "args": [' + j(stdio) + ']\n} }';
      if (eco === 'codex') return '[mcp_servers.sansan]\ncommand = ' + j(node) + '\nargs = [' + j(stdio) + ']';
      if (eco === 'opencode') return '"mcp": { "servers": { "sansan": {\n  "type": "local",\n  "command": [' + j(node) + ', ' + j(stdio) + ']\n} } }';
      if (eco === 'hermes') {
        if (url) return 'mcp_servers:\n  sansan:\n    url: ' + j(url);
        return 'mcp_servers:\n  sansan:\n    command: ' + j(node) + '\n    args:\n      - ' + j(stdio);
      }
      return '';
    },

    selectEco(id) {
      if (!ECOS.some((e) => e.id === id)) return;
      this.mcpEco = id;
      this.renderMcpCfg();
    },

    toggleMcp() {
      const pop = $('#mcpPop');
      const btn = $('#mcpBtn');
      if (!pop || !btn) return;
      if (pop.classList.contains('show')) {
        pop.classList.remove('show');
        return;
      }
      // 按钮在底部面板里：程序化触发（命令面板 / 引导）时先把面板打开再定位
      if (!this.aisOpen()) this.toggleAis(true);
      const r = btn.getBoundingClientRect();
      const w = pop.offsetWidth || 380;
      const h = pop.offsetHeight || 220;
      pop.style.left = Math.round(Math.max(8, Math.min(r.right + 10, window.innerWidth - w - 12))) + 'px';
      pop.style.top = Math.round(SC.clamp(r.top - 6, 8, window.innerHeight - h - 12)) + 'px';
      pop.classList.add('show');
    },

    /* ── 侧栏底部面板：本地 AI / 其它 AI / MCP 收在一个按钮后面 ── */
    aisOpen() {
      const p = $('#aisPanel');
      return !!(p && !p.hidden);
    },

    toggleAis(force) {
      const p = $('#aisPanel');
      const btn = $('#aisBtn');
      if (!p || !btn) return;
      const open = force === undefined ? p.hidden : !!force;
      p.hidden = !open;
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (open) $('#mcpPop')?.classList.remove('show');
      SC.emit('ais-panel', open);
    },

    openAis() {
      this.toggleAis(true);
    },

    /* ── 窗口：角色 / 模型 / 从属树 / 工作区 / 权限模式（数据在 Hub，AI 经 collab context 读到） ── */

    peerById(id) {
      if (!id) return null;
      const list = (this.hub && this.hub.peers) || [];
      return list.find((p) => p.id === id) || list.find((p) => p.name === id) || null;
    },

    /** 按 id 找窗口：真实数据取 Hub peer，演示/兜底取左侧分组窗口。 */
    wndOf(peerId) {
      const p = this.peerById(peerId);
      if (p) return p;
      for (const g of this.groups || []) {
        const w = (g.windows || []).find((x) => x && x.id === peerId);
        if (w) return w;
      }
      return null;
    },

    async setPeerMeta(peerId, patch) {
      if (!peerId || this.demo || !SC.api.available || !SC.api.otherAi.setWindowMeta) {
        SC.toast('演示模式下不写入窗口设置');
        return null;
      }
      try {
        const res = await SC.api.otherAi.setWindowMeta(peerId, patch);
        if (res && res.ok !== false) {
          await SC.store.refreshHub();
          return res;
        }
        SC.toast((res && res.error) || '窗口设置失败');
      } catch (err) {
        SC.toast('窗口设置失败：' + ((err && err.message) || err));
      }
      return null;
    },

    /** 旧版拖拽归组（仅演示/旧逻辑兜底）：把 from 并进 groupName。 */
    async assignPeerToGroup(fromId, groupName, alsoId) {
      const name = String(groupName || '').trim().slice(0, 60);
      if (!fromId || !name) return null;
      const res = await this.setPeerMeta(fromId, { windowGroup: name });
      if (!res) return null;
      const target = alsoId ? this.peerById(alsoId) : null;
      if (target && !target.windowGroup) await this.setPeerMeta(target.id, { windowGroup: name });
      SC.toast('已并入工作组「' + name + '」');
      return res;
    },

    /**
     * 改挂窗口（拖拽 / 设置里的上级选择 / 右键脱离上级）：
     * 只改 parentId（记忆、线程、seqCode、角色均由 Hub 原样保留）；
     * 成功后自动展开新上级并选中该窗口。
     */
    async reparentPeer(peerId, parentId) {
      const id = String(peerId || '');
      const pid = String(parentId || '');
      if (!id) return null;
      const before = this.peerById(id);
      const curParent = String((before && before.parentId) || '');
      if (before && curParent === pid) {
        if (pid) return { ok: true, unchanged: true };
        SC.toast('该窗口已在顶级');
        return { ok: true, unchanged: true };
      }
      const target = pid ? this.peerById(pid) : null;
      const res = await this.setPeerMeta(id, { parentId: pid });
      if (!res) return null;
      if (pid) {
        // 自动展开父节点（清掉折叠标记）
        if (this.treeCollapsed) delete this.treeCollapsed[pid];
        this.saveTreeState();
      }
      this.groupState.sel = id;
      this.saveGroups();
      this.renderGroups();
      SC.toast(pid ? '已挂到「' + this.windowOf(target || { name: pid }, 0) + '」下面' : '已脱离上级，回到顶级窗口', 'check');
      return res;
    },

    async refreshModelOptions() {
      if (this.demo || !SC.api.available) return [];
      try {
        const [cfg, auth, ml] = await Promise.all([
          SC.api.rpc('config.get', {}, { timeoutMs: 10000 }).catch(() => null),
          SC.api.rpc('models.authStatus', {}, { timeoutMs: 8000 }).catch(() => null),
          SC.api.rpc('models.list', { view: 'all' }, { timeoutMs: 10000 }).catch(() => null),
        ]);
        const parsed = (cfg && cfg.parsed) || cfg || {};
        const providers = (parsed.models && parsed.models.providers) || {};
        const configured = new Set(((auth && auth.providers) || []).map((p) => p && p.provider).filter(Boolean));
        for (const id of Object.keys(providers)) configured.add(id);
        const out = [];
        const seen = new Set();
        const add = (ref, name, prov) => {
          const r = String(ref || '').trim();
          if (!r || seen.has(r)) return;
          seen.add(r);
          out.push({ ref: r, name: String(name || r), provider: String(prov || r.split('/')[0] || '') });
        };
        for (const [pid, p] of Object.entries(providers)) {
          if (!p || !Array.isArray(p.models)) continue;
          for (const m of p.models) {
            const id = typeof m === 'string' ? m : (m && (m.id || m.model));
            if (!id) continue;
            add(pid + '/' + id, (m && m.name) || id, (p && p.name) || pid);
          }
        }
        if (configured.size) {
          for (const m of (ml && ml.models) || []) {
            const prov = m.provider || m.providerId || m.providerKey || '';
            const id = m.id || m.model || '';
            if (!prov || !id || !configured.has(prov)) continue;
            add(prov + '/' + id, m.name || id, prov);
          }
        }
        this._modelOpts = out;
        const sel = $('#wndModel');
        if (sel && sel.tagName === 'SELECT' && sel.dataset.peer) {
          const keep = sel.value || sel.dataset.cur || '';
          sel.innerHTML = this.wndModelOptionsHtml(keep, keep);
          sel.value = Array.from(sel.options).some((o) => o.value === keep) ? keep : '';
        }
      } catch (_) {
        this._modelOpts = this._modelOpts || [];
      }
      return this._modelOpts || [];
    },

    wndModelOptionsHtml(cur, extra) {
      const opts = this._modelOpts || [];
      const has = opts.some((o) => o.ref === cur);
      let html = '<option value="">跟随默认</option>' + opts.map((o) =>
        '<option value="' + SC.esc(o.ref) + '"' + (o.ref === cur ? ' selected' : '') + '>' + SC.esc(o.name + ' · ' + o.provider) + '</option>').join('');
      if (cur && !has) html += '<option value="' + SC.esc(cur) + '" selected>' + SC.esc(cur) + '</option>';
      if (extra && extra !== cur && !opts.some((o) => o.ref === extra)) html += '<option value="' + SC.esc(extra) + '" selected>' + SC.esc(extra) + '</option>';
      return html;
    },

    openWndMenu(row, z) {
      const pid = row && row.dataset.peer;
      const nm = row && row.querySelector('.wnm');
      const livePeer = this.peerById(pid);
      // 演示态的窗口没有 hub peer 记录：用行内信息兜底，设置时按“演示模式”提示
      const peer = livePeer || (row ? { id: pid || '', name: (nm && nm.textContent) || '', windowName: (nm && nm.textContent) || '', kind: '', role: '', model: '', windowGroup: '' } : null);
      if (!peer) return;
      let pop = $('#wndMenu');
      if (!pop) {
        pop = SC.el('div', { id: 'wndMenu', class: 'pop glass wnd-menu' });
        document.body.appendChild(pop);
      }
      const demoMenu = this.demo || !livePeer;
      const ROLES = ['总调度', '研究员', '写作者', '审查'];
      const curRole = peer.role || '';
      const curModel = peer.model || '';
      const wndLabel = (p) => (p && (unreadableName(p.name) ? this.windowOf(p, 0) : (p.name || this.windowOf(p, 0)))) || '';
      const parentId = String(peer.parentId || '');
      const hasParent = !!parentId;
      const inherit = peer.inheritWorkspace !== false;
      const keepPrev = peer.keepPreviousWorkspace === true;
      const permMode = peer.permissionMode === 'full' ? 'full' : 'restricted';
      const ws = this.workspaceOfPeer(peer);
      const prev = ws.previous || [];
      const peersAll = (this.hub && this.hub.peers) || [];
      const blocked = new Set([peer.id].concat(this.descIdsOf(peer.id)));
      const parentOpts = peersAll
        .filter((p) => p && p.id && !p.closedAt && !this.isStaleProbe(p) && !blocked.has(p.id))
        .sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0))
        .map((p) => '<option value="' + SC.esc(p.id) + '"' + (p.id === parentId ? ' selected' : '') + '>' + SC.esc(wndLabel(p)) + '</option>')
        .join('');
      const wsHtml = ws.root
        ? '<div class="wm-row wm-ws-row"><span class="wm-ws-k">有效工作区</span><span class="wm-ws-name" title="' + SC.esc(ws.root) + '">' + SC.esc(this.projectLabel(ws.root)) + '</span>' +
          (ws.inheritedFrom ? '<span class="wm-hint">继承自 ' + SC.esc(ws.inheritedFromName || ws.inheritedFrom) + '</span>' : '') +
          '</div>' +
          '<div class="wm-row"><span class="wm-hint wm-ws-path" title="' + SC.esc(ws.root) + '">' + SC.esc(ws.root) + '</span></div>'
        : '<div class="wm-row wm-ws-row"><span class="wm-ws-k">有效工作区</span><span class="wm-hint">未设置（右键「项目文件夹」可绑定）</span></div>';
      const treeHtml = demoMenu
        ? '<div class="wm-sec">工作组</div>' +
          '<div class="wm-row">' + (peer.windowGroup
            ? '<span class="wm-group">' + SC.esc(peer.windowGroup) + '</span><button type="button" class="wm-chip" data-wm-group="clear">退出</button>'
            : '<span class="wm-hint">把本窗口拖到另一个窗口上即可归组</span>') + '</div>'
        : '<div class="wm-sec">隶属与工作区</div>' +
          '<div class="wm-row"><select id="wndParent" class="wm-select" data-peer="' + SC.esc(peer.id) + '" data-cur="' + SC.esc(parentId) + '" aria-label="上级窗口">' +
            '<option value="">无（顶级窗口）</option>' + parentOpts +
          '</select></div>' +
          wsHtml +
          '<div class="wm-row">' +
            '<button type="button" class="wm-chip' + (hasParent && inherit ? ' on' : '') + '" data-wm-inherit="1"' + (hasParent ? '' : ' disabled') + ' title="' + SC.esc(hasParent ? '继承上级窗口的有效工作区；关闭后只使用自己的项目文件夹' : '先设置上级窗口才能继承它的工作区') + '">继承上级工作区</button>' +
            '<button type="button" class="wm-chip' + (keepPrev ? ' on' : '') + '" data-wm-keep="1"' + (prev.length ? '' : ' disabled') + ' title="' + SC.esc(prev.length ? '旧工作区：' + prev.join('；') : '窗口移动/改挂后会自动把旧工作区记到这里') + '">保留之前工作区权限' + (prev.length ? '（' + prev.length + '）' : '') + '</button>' +
          '</div>' +
          (prev.length ? '<div class="wm-row"><span class="wm-hint wm-ws-path" title="' + SC.esc(prev.join('；')) + '">旧工作区 ' + prev.length + ' 个' + (keepPrev ? ' · 保留访问' : ' · 不可访问') + '</span></div>' : '') +
          '<div class="wm-row"><span class="wm-hint">权限模式</span>' +
            '<button type="button" class="wm-chip' + (permMode === 'restricted' ? ' on' : '') + '" data-wm-perm="restricted" title="受限权限：沿用本地 AI 卡片的逐项权限轨">限制权限</button>' +
            '<button type="button" class="wm-chip' + (permMode === 'full' ? ' on' : '') + '" data-wm-perm="full" title="全部权限、免除询问：MCP 文件工具自动授予读/注/写/软（software 仍遵守 devMode）">全部权限（免除询问）</button>' +
          '</div>';
      pop.innerHTML =
        '<h4>' + SC.esc(this.windowOf(peer, 0)) + '</h4>' +
        '<div class="wm-sec">角色身份</div>' +
        '<div class="wm-row">' + [''].concat(ROLES).map((r) =>
          '<button type="button" class="wm-chip' + (curRole === r ? ' on' : '') + '" data-wm-role="' + SC.esc(r) + '">' + (r || '无') + '</button>').join('') +
        '<input id="wndRole" maxlength="40" placeholder="自定义角色" value="' + SC.esc(ROLES.includes(curRole) || !curRole ? '' : curRole) + '" /></div>' +
        '<div class="wm-sec">模型</div>' +
        '<div class="wm-row"><select id="wndModel" class="wm-select" data-peer="' + SC.esc(peer.id) + '" data-cur="' + SC.esc(curModel) + '" aria-label="窗口模型">' + this.wndModelOptionsHtml(curModel) + '</select></div>' +
        treeHtml;
      const r = row.getBoundingClientRect();
      pop.style.left = Math.round(Math.min(r.right + 8, window.innerWidth - 300)) + 'px';
      pop.style.top = Math.round(SC.clamp(r.top - 8, 8, Math.max(8, window.innerHeight - 360))) + 'px';
      pop.classList.add('show');
      const menuH = pop.offsetHeight || 360;
      pop.style.top = Math.round(SC.clamp(r.top - 8, 8, Math.max(8, window.innerHeight - menuH - 8))) + 'px';

      const close = () => pop.classList.remove('show');
      pop.onclick = async (e) => {
        const b = e.target.closest('button[data-wm-role], button[data-wm-group], button[data-wm-inherit], button[data-wm-keep], button[data-wm-perm]');
        if (!b) return;
        e.stopPropagation();
        if (b.disabled) return;
        if (b.dataset.wmRole !== undefined) {
          // 预设角色按钮直接按按钮值保存，不再被输入框里预填的旧自定义角色覆盖。
          await this.setPeerMeta(peer.id, { role: b.dataset.wmRole || '' });
          close();
          return;
        }
        if (b.dataset.wmGroup === 'clear') {
          await this.setPeerMeta(peer.id, { windowGroup: '' });
          SC.toast('已退出工作组');
          close();
          return;
        }
        if (b.dataset.wmInherit !== undefined) {
          const next = !(peer.inheritWorkspace !== false);
          const res = await this.setPeerMeta(peer.id, { inheritWorkspace: next });
          if (res) {
            close();
            SC.toast(next ? '已开启继承上级工作区' : '已关闭继承，改用自身项目文件夹', 'check');
          }
          return;
        }
        if (b.dataset.wmKeep !== undefined) {
          const next = !(peer.keepPreviousWorkspace === true);
          const res = await this.setPeerMeta(peer.id, { keepPreviousWorkspace: next });
          if (res) {
            close();
            SC.toast(next ? '已保留之前工作区的访问权限' : '已关闭之前工作区的访问权限', 'check');
          }
          return;
        }
        if (b.dataset.wmPerm !== undefined) {
          const mode = b.dataset.wmPerm === 'full' ? 'full' : 'restricted';
          if (mode === permMode) return;
          const res = await this.setPeerMeta(peer.id, { permissionMode: mode });
          if (res) {
            close();
            SC.toast(mode === 'full' ? '已切换为全部权限（免除询问）' : '已切换为受限权限', 'check');
          }
        }
      };
      pop.onchange = async (e) => {
        const modelSel = e.target.closest('#wndModel');
        if (modelSel) {
          e.stopPropagation();
          await this.setPeerMeta(peer.id, { model: modelSel.value || '' });
          close();
          SC.toast(modelSel.value ? '已设置窗口模型：' + modelSel.value : '窗口模型：跟随默认');
          return;
        }
        const parentSel = e.target.closest('#wndParent');
        if (parentSel) {
          e.stopPropagation();
          const nextParent = parentSel.value || '';
          if (nextParent === parentId) return;
          const res = await this.setPeerMeta(peer.id, { parentId: nextParent });
          if (res) {
            if (nextParent && this.treeCollapsed) delete this.treeCollapsed[nextParent];
            this.saveTreeState();
            close();
            const target = nextParent ? this.peerById(nextParent) : null;
            SC.toast(nextParent ? '已挂到「' + wndLabel(target || { name: nextParent }) + '」下面' : '已脱离上级，回到顶级窗口', 'check');
          }
        }
      };
      const roleInp = $('#wndRole');
      if (roleInp) {
        roleInp.addEventListener('keydown', async (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            await this.setPeerMeta(peer.id, { role: roleInp.value.trim() || '' });
            close();
          } else if (e.key === 'Escape') {
            e.stopPropagation();
            close();
          }
        });
      }
      if (!this.demo) this.refreshModelOptions();
      SC.overlay.add({ id: 'wnd-menu', z: Number(z) > 0 ? Number(z) : 82, isOpen: () => pop.classList.contains('show'), close });
    },

    /**
     * 窗口从属树拖拽（HTML5 DnD）：
     * - 拖到另一个 .wnd 上 → 改挂为其下级（不能拖到自己/自己的后代，后端拒绝并 toast）；
     * - 拖到顶级根区域（.wt-root）或 #groups 空白处 → 脱离上级，回到顶级。
     */
    bindWndDrag() {
      const box = $('#groups');
      if (!box || box._wndDrag) return;
      box._wndDrag = true;
      const clearMarks = () => {
        $$('#groups .drop-ok, #groups .drop-no').forEach((el) => el.classList.remove('drop-ok', 'drop-no'));
        box.classList.remove('drop-root');
      };
      box.addEventListener('dragstart', (e) => {
        if (this.demo) return;
        const w = e.target.closest('.wnd');
        if (!w || !w.dataset.peer) return;
        this._dragPeer = w.dataset.peer;
        box.classList.add('dragging-tree');
        try {
          e.dataTransfer.setData('text/plain', w.dataset.peer);
          e.dataTransfer.effectAllowed = 'move';
        } catch (_) { /* ignore */ }
        w.classList.add('dragging');
      });
      box.addEventListener('dragend', () => {
        this._dragPeer = '';
        box.classList.remove('dragging-tree');
        $$('#groups .wnd.dragging').forEach((el) => el.classList.remove('dragging'));
        clearMarks();
      });
      box.addEventListener('dragover', (e) => {
        if (!this._dragPeer || this.demo) return;
        if (!e.target.closest || !e.target.closest('#groups')) return;
        const w = e.target.closest('#groups .wnd');
        // 拖到 .wnd 上 = 改挂为下级；拖到 .wt-root 或 #groups 空白处 = 回到顶级。
        e.preventDefault();
        try { e.dataTransfer.dropEffect = 'move'; } catch (_) { /* ignore */ }
        clearMarks();
        if (w) {
          const targetId = w.dataset.peer || '';
          if (!targetId || targetId === this._dragPeer || this.descIdsOf(this._dragPeer).includes(targetId)) {
            w.classList.add('drop-no');
            return;
          }
          w.classList.add('drop-ok');
        } else {
          // 顶级根区域 / 空白处：脱离上级
          box.classList.add('drop-root');
          const rz = box.querySelector('.wt-root');
          if (rz) rz.classList.add('drop-ok');
        }
      });
      box.addEventListener('dragleave', (e) => {
        const related = e.relatedTarget;
        if (!related || !box.contains(related)) clearMarks();
      });
      box.addEventListener('drop', async (e) => {
        if (!this._dragPeer || this.demo) return;
        if (!e.target.closest || !e.target.closest('#groups')) return;
        e.preventDefault();
        const from = this._dragPeer;
        this._dragPeer = '';
        clearMarks();
        const w = e.target.closest('#groups .wnd');
        const targetId = w && w.dataset.peer ? w.dataset.peer : '';
        if (targetId && targetId === from) return;
        // 自指/后代不在这里吞掉：调用后端 setWindowMeta，由后端拒绝并 toast。
        await this.reparentPeer(from, targetId);
      });
    },

    copyConfig() {
      const ep = this.endpoint || {};
      const entry = ep.url ? { url: ep.url } : { command: 'node', args: [ep.stdio || ''] };
      this.copy(JSON.stringify({ mcpServers: { sansan: entry } }, null, 2));
    },

    async copy(text) {
      if (!text || text === '--') {
        SC.toast('没有可复制的内容');
        return;
      }
      let ok = await SC.copy(text);
      if (!ok) {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
        ta.remove();
      }
      SC.toast(ok ? '已复制' : '复制失败', ok ? 'check' : 'x');
    },

    /* ── 工程文件簇 ───────────────────────────────────── */
    async scanProject(id) {
      if (this.demo || !SC.api.available) return;
      const project = id || (this.wb && this.wb.active);
      if (!project) {
        this.scan = null;
        this.files = [];
        this.scannedProject = '';
        this.renderFiles();
        return;
      }
      const seq = ++this.scanSeq;
      this.scanningFor = project;
      const res = await SC.api.wbSafe('scan', { project });
      if (seq !== this.scanSeq) return;
      this.scanningFor = '';
      if (!res) return;
      this.scan = res;
      this.scannedProject = project;
      this.files = res.files || [];
      this.activity.clear();
      this.seedActivity(res);
      this.renderFiles();
      this.cards = this.buildCards();
      this.renderAis();
    },

    seedActivity(res) {
      const now = Date.now();
      (res.active || []).forEach((v) => {
        if (!v || !v.rel) return;
        const ttl = Number(v.ttl) || HOT_TTL;
        const at = v.at || now;
        const exp = at + ttl;
        if (exp > now) this.activity.set((v.project || this.scannedProject) + '\n' + v.rel, { exp, by: v.by || '', at });
      });
    },

    onEvent(ev) {
      if (!ev) return;
      if (ev.type === 'activity' && ev.rel) {
        const ttl = Number(ev.ttl) || HOT_TTL;
        const now = Date.now();
        const hk = (ev.project || '') + '\n' + ev.rel;
        // 文件监听器常会对一次带署名的 Agent 写入再补发一条无署名（by=''）的回声：
        // 1.8 秒内保留刚登记的作者名，避免把 Nova / Grok Bot 改写成「外部」。
        const prevAct = this.activity.get(hk);
        const prevEdit = this.edits.get(hk);
        const recentBy = (rec) => rec && rec.by && rec.by !== '外部' && rec.by !== '外部 AI' && now - Number(rec.at || 0) < 1800;
        const rawBy = ev.by || '';
        const by = rawBy || (recentBy(prevAct) ? prevAct.by : '') || (recentBy(prevEdit) ? prevEdit.by : '') || '外部';
        const at = rawBy ? now : (recentBy(prevAct) ? Number(prevAct.at) || now : recentBy(prevEdit) ? Number(prevEdit.at) || now : now);
        this.activity.set(hk, { exp: now + ttl, by, at });
        this.hits.set(hk, (this.hits.get(hk) || 0) + 1);
        this.noteLiveFile(Object.assign({}, ev, { by }), '外部');
      } else if (ev.type === 'blocks' && ev.rel) {
        const hk = (ev.project || '') + '\n' + ev.rel;
        this.hits.set(hk, (this.hits.get(hk) || 0) + 1);
        this.noteLiveFile(ev, '外部');
      }
    },

    /** 其它本地 Agent 直接写盘 / MCP 写入都走这里：立即登记改动；新文件自动重扫，保证文档页马上列出。 */
    noteLiveFile(ev, fallbackBy) {
      if (!ev || !ev.rel) return;
      const rel = String(ev.rel).replace(/\\/g, '/');
      if (/(^|\/)\.sansan-archive(\/|$)/.test(rel)) return;
      const now = Date.now();
      const rawBy = ev.by || '';
      const key = this.demo ? ('\n' + rel) : ((ev.project || this.scannedProject || '') + '\n' + rel);
      const prev = this.edits.get(key);
      // 盘外监听回声（无署名 / 只剩兜底「外部」）不覆盖刚刚带署名的 Agent 改动。
      const keepPrev = (!rawBy || rawBy === fallbackBy || rawBy === '外部') && prev && prev.by && prev.by !== '外部' && prev.by !== '外部 AI' && now - Number(prev.at || 0) < 1800;
      const by = keepPrev ? prev.by : (rawBy || fallbackBy || '外部');
      const action = keepPrev && !ev.action ? prev.action : (ev.action || ev.event || (keepPrev ? prev.action : '') || 'change');
      this.noteEdit(Object.assign({}, ev, { rel, by, action }));
      const known = (this.files || []).some((f) => f && f.rel === rel);
      if (!known && !this.demo && this.scannedProject && typeof this.scanProject === 'function') {
        if (this._rescanTimer) clearTimeout(this._rescanTimer);
        this._rescanTimer = setTimeout(() => {
          this._rescanTimer = 0;
          this.scanProject(this.scannedProject);
        }, 220);
      }
      if (this.scheduleFiles) this.scheduleFiles();
    },

    /** 登记「AI / 用户刚改过哪个文件」：活动时效过后仍留在「已经改动」列表里，直到刷新工程。 */
    noteEdit(ev) {
      if (!ev || !ev.rel) return;
      if (/(^|\/)\.sansan-archive(\/|$)/.test(String(ev.rel))) return;
      const key = this.demo ? ('\n' + ev.rel) : ((ev.project || this.scannedProject || '') + '\n' + ev.rel);
      const prev = this.edits.get(key) || {};
      this.edits.set(key, {
        by: ev.by || prev.by || '',
        action: ev.action || prev.action || '',
        kind: ev.kind || prev.kind || '',
        block: ev.block || prev.block || '',
        at: Number(ev.at) || Date.now(),
      });
    },

    onHubEvent(ev) {
      if (!ev || ev.type !== 'collab' || !ev.rel) return;
      if (/(^|\/)\.sansan-archive(\/|$)/.test(String(ev.rel))) return;
      if (ev.ok === false) return;
      // 协作事件带 root：不是当前工程的事件不记进当前工程列表。
      if (ev.root) {
        const proj = (this.wb && (this.wb.projects || []).find((p) => p.id === this.wb.active)) || (this.scan && this.scan.project) || null;
        const norm = (v) => String(v || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
        if (proj && proj.root && norm(proj.root) !== norm(ev.root)) return;
      }
      const by = ev.agentName || ev.agentId || '外部 AI';
      this.noteLiveFile({ project: this.scannedProject || '', rel: ev.rel, by, action: ev.action || 'collab', kind: 'AI协作', at: Date.now() }, '外部 AI');
      const hk = (this.scannedProject || '') + '\n' + ev.rel;
      this.hits.set(hk, (this.hits.get(hk) || 0) + 1);
      if (this.scheduleFiles) this.scheduleFiles();
    },

    sweep() {
      const now = Date.now();
      let dirty = false;
      this.activity.forEach((v, k) => {
        if (v.exp <= now) {
          this.activity.delete(k);
          dirty = true;
        }
      });
      if (dirty) this.scheduleFiles();
      const sig = ((this.hub && this.hub.peers) || []).map((p) => p.id + (p.online ? 1 : 0) + (this.isRecent(p) ? 'r' : '') + (this.isStaleProbe(p) ? 's' : '')).join('|');
      if (sig !== this._peerSig) {
        this._peerSig = sig;
        if (this.hub) this.schedule();
      }
    },

    activeFor(rel) {
      const v = this.activity.get(this.scannedProject + '\n' + rel);
      return v && v.exp > Date.now() ? v : null;
    },

    statusOf(f) {
      if (this.demo) {
        const ed = this.edits.get('\n' + f.rel);
        if (ed) return { cls: 'changed', lamp: 'warn', by: ed.by || '', color: this.agentColor(ed.by), action: ed.action || '' };
        const d = f.demo || {};
        const cls = d.s || '';
        return { cls, lamp: FILE_LAMP[cls] || '', by: d.a || '', color: this.agentColor(d.a) };
      }
      const act = this.activeFor(f.rel);
      if (act) return { cls: 'writing', lamp: 'warn run', by: act.by, color: this.agentColor(act.by) };
      const ed = this.edits.get(this.scannedProject + '\n' + f.rel);
      if (ed) return { cls: 'changed', lamp: 'warn', by: ed.by || '', color: this.agentColor(ed.by), action: ed.action || '' };
      const w = this.scan && this.scan.writers && this.scan.writers[f.rel];
      const names = w ? Object.keys(w) : [];
      if (names.length > 1) return { cls: 'conflict', lamp: 'alert run', by: '', color: '' };
      if (names.length === 1) return { cls: 'changed', lamp: 'warn', by: '', color: '' };
      const st = this.scan && this.scan.stats && this.scan.stats[f.rel];
      if (st && st.pending) return { cls: 'changed', lamp: 'warn', by: '', color: '' };
      return { cls: '', lamp: '', by: '', color: '' };
    },

    agentColor(name) {
      if (!name) return 'var(--cobalt)';
      if (name === '用户') return 'var(--amber)';
      if (this.demo && SC.demo.AG && SC.demo.AG[name]) return SC.demo.AG[name].c;
      const c = (this.cards || []).find((x) => x.agentName === name || x.name === name);
      return c ? c.color : 'var(--cobalt)';
    },

    hotScore(f) {
      if (this.demo) return (f.demo && f.demo.e) || 0;
      const w = this.scan && this.scan.writers && this.scan.writers[f.rel];
      const wn = w ? Object.values(w).reduce((s, n) => s + (Number(n) || 0), 0) : 0;
      const st = this.scan && this.scan.stats && this.scan.stats[f.rel];
      return (this.hits.get(this.scannedProject + '\n' + f.rel) || 0) + wn + (st ? st.mods || 0 : 0);
    },

    hotBucket(f) {
      const v = this.hotScore(f);
      return v >= 10 ? '高频' : v >= 4 ? '中频' : '低频';
    },

    sortVal(f) {
      return f.lines != null ? f.lines : f.size || 0;
    },

    fileGroups() {
      const list = this.visibleFiles();
      const map = new Map();
      list.forEach((f) => {
        const key = this.mode === 'type' ? f.ext || '无扩展名' : this.hotBucket(f);
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(f);
      });
      let order = Array.from(map.keys());
      if (this.mode === 'hot') order = ['高频', '中频', '低频'].filter((k) => map.has(k));
      if (this.mode === 'hot') order.forEach((k) => map.get(k).sort((a, b) => this.hotScore(b) - this.hotScore(a)));
      if (this.sortDesc) order.forEach((k) => map.get(k).sort((a, b) => this.sortVal(b) - this.sortVal(a)));
      return order.map((k) => [k, map.get(k)]);
    },

    visibleFiles() {
      const q = this.query.trim().toLowerCase();
      return (this.files || []).filter((f) => !q || f.name.toLowerCase().includes(q) || f.rel.toLowerCase().includes(q));
    },

    /** 目录模式：按相对路径搭出真实文件夹树，根节点是工程名，子目录只显示文件夹名。 */
    treeHtml() {
      const list = this.visibleFiles();
      if (!list.length) return '<div class="ftree-empty">没有匹配的工程文件</div>';
      const root = { dirs: new Map(), files: [] };
      list.forEach((f) => {
        const rel = String(f.rel || ((f.dir && f.dir !== '.' ? f.dir + '/' : '') + (f.name || ''))).replace(/\\/g, '/');
        const parts = rel.split('/').filter(Boolean);
        parts.pop();
        let node = root;
        let path = '';
        parts.forEach((part) => {
          path = path ? path + '/' + part : part;
          if (!node.dirs.has(part)) node.dirs.set(part, { path, dirs: new Map(), files: [] });
          node = node.dirs.get(part);
        });
        node.files.push(f);
      });
      const proj = this.activeProject();
      const domName = String((($('#projName') || {}).textContent) || '').trim();
      const rootLabel = (domName && domName !== '未打开项目') ? domName : ((proj && proj.name) || '工程根目录');
      const domPath = String((($('#projPath') || {}).textContent) || '').trim();
      const rootTitle = (proj && proj.root) || domPath || rootLabel;
      return '<div class="ftree">' + this.treeFolder(root, rootLabel, '.', 0, rootTitle) + '</div>';
    },

    treeFolder(node, label, relPath, depth, title) {
      const all = [];
      const collect = (n) => {
        n.files.forEach((f) => all.push(f));
        n.dirs.forEach((c) => collect(c));
      };
      collect(node);
      const foldKey = 'dir:' + relPath;
      const fold = this.folded.has(foldKey);
      const writing = all.filter((f) => this.statusOf(f).cls === 'writing').length;
      const kids = [];
      node.dirs.forEach((child) => {
        const name = child.path.split('/').pop();
        kids.push(this.treeFolder(child, name, child.path, depth + 1, child.path));
      });
      node.files.forEach((f) => kids.push(this.fileRow(f, depth + 1)));
      return '<div class="chap ft-dir' + (depth === 0 ? ' ft-root' : '') + (fold ? ' fold' : '') + '" data-ch="' + SC.esc(foldKey) + '" data-dir="' + SC.esc(relPath) + '">' +
        '<div class="chap-h" title="' + SC.esc(title) + '" style="--dp:' + depth + '">' +
        SC.ic('chev', 'i s chv') +
        '<span class="fico" aria-hidden="true">' + SC.ic('folder', 'i s') + '</span>' +
        '<span class="t">' + SC.esc(label) + '</span>' +
        '<span class="meta">' + (writing ? '<span class="act">' + writing + '</span>' : '') + this.chapterMeta(all) + '</span>' +
        '</div><div class="rows">' + kids.join('') + '</div></div>';
    },

    chapterMeta(list) {
      if (list.length && list.every((f) => f.lines != null)) {
        return list.length + ' · ' + SC.fmtCount(list.reduce((s, f) => s + f.lines, 0));
      }
      return list.length + ' · ' + SC.fmtBytes(list.reduce((s, f) => s + (f.size || 0), 0));
    },

    fileRow(f, depth) {
      const st = this.statusOf(f);
      const xc = EXT_COLOR[f.ext] || KIND_COLOR[f.kind] || 'var(--ink4)';
      const shown = this.mode === 'hot' ? this.hotScore(f) + '×' : f.lines != null ? String(f.lines) : SC.fmtBytes(f.size);
      const hasDir = this.mode !== 'dir' && f.dir && f.dir !== '.';
      const heat = this.mode === 'hot' ? '<span class="heat" title="热度 ' + this.hotScore(f) + '"><i style="width:' + Math.min(100, this.hotScore(f) * 3.2) + '%"></i></span>' : '';
      const writers = this.writersOf(f.rel);
      const wrs = writers.length > 1 || (writers.length === 1 && !st.by)
        ? '<span class="wrs" title="' + SC.esc(writers.map((w) => w.name + ' ×' + w.count).join('，')) + '">' +
          writers.slice(0, 3).map((w) => '<i style="--wc:' + SC.esc(w.color) + '"></i>').join('') +
          (writers.length > 3 ? '<em>+' + (writers.length - 3) + '</em>' : '') + '</span>'
        : '';
      const tip = [f.rel || f.name, f.lines != null ? f.lines + '行' : SC.fmtBytes(f.size), st.by ? '写入：' + st.by : ''].filter(Boolean).join(' · ');
      const indent = depth != null ? '--dp:' + depth + ';' : '';
      return '<div class="f ' + st.cls + (hasDir ? ' two' : '') + (this.selectedRel === f.rel ? ' sel' : '') + '" data-rel="' + SC.esc(f.rel) + '" title="' + SC.esc(tip) + '" style="' + indent + '--xc:' + xc + ';--ac:' + (st.color || 'var(--cobalt)') + '">' +
        (st.cls === 'writing' ? '<i class="bl warn run"></i>' : '') +
        '<span class="x">' + SC.esc(f.ext ? f.ext.slice(0, 4) : '·') + '</span>' +
        '<span class="nm"><b class="fn">' + SC.esc(f.name) + '</b>' + (hasDir ? '<em class="pd">' + SC.esc(f.dir) + '</em>' : '') + '</span>' +
        (st.by ? '<span class="who" title="正在写入：' + SC.esc(st.by) + '">' + SC.esc(trunc(st.by, 4)) + '</span>' : '') + wrs + heat +
        '<span class="ln">' + SC.esc(shown) + '</span>' +
        '<span class="stt">' + (st.lamp ? '<i class="ml ' + st.lamp + '"></i>' : '') + '</span></div>';
    },

    docRow(f, st) {
      const xc = EXT_COLOR[f.ext] || KIND_COLOR[f.kind] || 'var(--ink4)';
      const names = st.by ? [st.by] : this.writersOf(f.rel).map((w) => w.name);
      const who = names.map((n) => (this.demo && SC.demo.AG && SC.demo.AG[n] ? SC.demo.AG[n].n : n)).filter(Boolean).join(' · ');
      const hasDir = f.dir && f.dir !== '.';
      const label = st.cls === 'writing' ? '正在改动' : st.cls === 'conflict' ? '冲突' : st.cls === 'added' ? '新增' : '已经改动';
      const tip = [f.rel || f.name, label, who ? '写入：' + who : ''].filter(Boolean).join(' · ');
      return '<div class="f doc-row ' + st.cls + (hasDir ? ' two' : '') + (this.selectedRel === f.rel ? ' sel' : '') + '" data-rel="' + SC.esc(f.rel) + '" title="' + SC.esc(tip) + '" style="--xc:' + xc + ';--ac:' + (st.color || 'var(--cobalt)') + '">' +
        (st.cls === 'writing' ? '<i class="bl warn run"></i>' : '') +
        '<span class="x">' + SC.esc(f.ext ? f.ext.slice(0, 4) : '·') + '</span>' +
        '<span class="nm"><b class="fn">' + SC.esc(f.name) + '</b>' + (hasDir ? '<em class="pd">' + SC.esc(f.dir) + '</em>' : '') + '</span>' +
        (who ? '<span class="who" title="写入：' + SC.esc(who) + '">' + SC.esc(trunc(who, 4)) + '</span>' : '') +
        '<span class="ln">' + SC.esc(f.lines != null ? String(f.lines) : SC.fmtBytes(f.size || 0)) + '</span>' +
        '<span class="stt">' + (st.lamp ? '<i class="ml ' + st.lamp + '"></i>' : '') + '</span></div>';
    },

    renderDocDrawer() {
      const box = $('#docList');
      if (!box) return;
      const rank = { writing: 0, conflict: 1, changed: 2, added: 3 };
      const rows = (this.files || []).map((f) => ({ f, st: this.statusOf(f) })).filter((x) => Object.prototype.hasOwnProperty.call(rank, x.st.cls));
      rows.sort((a, b) => (rank[a.st.cls] - rank[b.st.cls]) || String(a.f.rel || a.f.name || '').localeCompare(String(b.f.rel || b.f.name || '')));
      // 文档抽屉：单区「并行改动」——所有被 Agent / 用户改过的文件（正在写的排最前，带呼吸灯）。
      // 不再单独放「正在改动」大区块；正在改写的实时列表移到「工程文件」面板底部。
      box.innerHTML = '<div class="doc-sec doc-par"><div class="doc-sec-h"><span class="par-t"><i class="par-ic"></i>并行改动</span><b>' + rows.length + '</b></div>' +
        (rows.length
          ? '<div class="rows">' + rows.map((x) => this.docRow(x.f, x.st)).join('') + '</div>'
          : '<div class="doc-empty">暂无并行改动</div>') + '</div>';
      const n = $('#docN');
      if (n) n.textContent = String(rows.length);
      // 工程文件面板底部：正在改动（实时），文件多时上下滑动。
      this.renderLiveRegion();
    },

    /** 工程文件面板底部的「正在改动」实时区（独立渲染，文档抽屉停在版本面板时也能刷新）。 */
    renderLiveRegion() {
      const liveBox = $('#fcLiveList');
      if (!liveBox) return;
      const rank = { writing: 0, conflict: 1, changed: 2, added: 3 };
      const writing = (this.files || [])
        .map((f) => ({ f, st: this.statusOf(f) }))
        .filter((x) => x.st.cls === 'writing' && Object.prototype.hasOwnProperty.call(rank, x.st.cls))
        .sort((a, b) => String(a.f.rel || a.f.name || '').localeCompare(String(b.f.rel || b.f.name || '')));
      liveBox.innerHTML = writing.length
        ? '<div class="rows">' + writing.map((x) => this.docRow(x.f, x.st)).join('') + '</div>'
        : '<div class="doc-empty fc-live-empty">暂无正在改写的文件</div>';
      const ln = $('#fcLiveN');
      if (ln) ln.textContent = String(writing.length);
      const liveSec = $('#fcLive');
      if (liveSec) liveSec.classList.toggle('empty', !writing.length);
    },

    markSelected(rel) {
      this.selectedRel = rel || '';
      $$('#files .f, #docList .f, #fcLiveList .f').forEach((x) => x.classList.toggle('sel', !!rel && x.dataset.rel === rel));
    },

    renderFiles() {
      const box = $('#files');
      if (!box) return;
      const tree = this.mode === 'dir';
      box.classList.toggle('tree', tree);
      if (tree) {
        box.innerHTML = this.treeHtml();
      } else {
        const groups = this.fileGroups();
        box.innerHTML = groups.map(([key, list], i) => {
          const writing = list.filter((f) => this.statusOf(f).cls === 'writing').length;
          const foldKey = this.mode + ':' + key;
          const fold = this.folded.has(foldKey);
          return '<div class="chap' + (fold ? ' fold' : '') + '" data-ch="' + SC.esc(foldKey) + '">' +
            '<div class="chap-h" title="' + SC.esc(key) + '">' + SC.ic('chev', 'i s chv') + '<span class="no">' + String(i + 1).padStart(2, '0') + '</span>' +
            '<span class="t">' + SC.esc(key) + '</span>' +
            '<span class="meta">' + (writing ? '<span class="act">' + writing + '</span>' : '') + this.chapterMeta(list) + '</span></div>' +
            '<div class="rows">' + list.map((f) => this.fileRow(f)).join('') + '</div></div>';
        }).join('');
      }
      const fn = $('#fN');
      if (fn) fn.textContent = String((this.files || []).length);
      this.renderFoot();
      this.observeRows();
      if (SC.code && typeof SC.code.refreshDocDrawer === 'function') SC.code.refreshDocDrawer();
      else this.renderDocDrawer();
    },

    renderFoot() {
      let writing = 0;
      let changed = 0;
      let conflict = 0;
      (this.files || []).forEach((f) => {
        const cls = this.statusOf(f).cls;
        if (cls === 'writing') writing += 1;
        else if (cls === 'changed') changed += 1;
        else if (cls === 'conflict') conflict += 1;
      });
      const set = (id, n) => { const el = $('#' + id); if (el) el.textContent = String(n); };
      set('fw', writing);
      set('fc', changed);
      set('fx', conflict);
    },

    setSideMode(mode) {
      const side = $('#side');
      if (!side) return;
      const cur = side.classList.contains('min') ? 'min' : side.classList.contains('full') ? 'full' : 'normal';
      if (mode === 'min') {
        if (cur !== 'min') this._sideRestore = cur;
      } else {
        this._sideRestore = mode === 'full' ? 'full' : 'normal';
      }
      const full = mode === 'full';
      const min = mode === 'min';
      side.classList.toggle('full', full);
      side.classList.toggle('min', min);
      this.syncSideButtons(full, min);
    },

    syncSideButtons(full, min) {
      const fullBtn = $('#fullBtn');
      if (fullBtn) {
        fullBtn.innerHTML = SC.ic(full ? 'collapse' : 'expand', 'i s');
        fullBtn.classList.toggle('on', full);
        fullBtn.title = full ? '还原' : '铺满';
        fullBtn.setAttribute('aria-pressed', full ? 'true' : 'false');
        fullBtn.setAttribute('aria-label', full ? '还原工程文件' : '铺满工程文件');
      }
      const minBtn = $('#minBtn');
      if (minBtn) {
        minBtn.classList.toggle('on', false);
        minBtn.setAttribute('aria-pressed', min ? 'true' : 'false');
      }
    },

    observeRows() {
      const root = $('#files');
      if (!root || typeof IntersectionObserver === 'undefined') return;
      if (this.io) this.io.disconnect();
      this.io = new IntersectionObserver((entries) => {
        entries.forEach((e) => e.target.classList.toggle('vis', e.isIntersecting));
      }, { root, threshold: 0.01 });
      $$('.f', root).forEach((el) => this.io.observe(el));
    },

    /* ── 演示数据 ─────────────────────────────────────── */
    renderDemo() {
      const D = SC.demo;
      this.groups = this.withCustomGroups((D.groups || []).map((g) => ({
        name: g.n,
        color: g.c,
        lamp: g.s,
        windows: (g.w || []).map((w, i) => {
          const ag = D.AG[w[1]] || {};
          return { id: 'demo-' + g.n + '-' + i, name: w[0], color: ag.c || g.c, online: !!w[2], label: ag.n || w[1], lamp: w[4] || (g.s === 'done' ? 'done' : 'off'), agentKey: w[1] || '' };
        }),
      })));
      this.groupState = { open: {}, cur: '', sel: '' };
      (D.groups || []).forEach((g) => {
        this.groupState.open[g.n] = !!g.open;
        if (g.cur) this.groupState.cur = g.n;
      });
      this.renderGroups();

      this.cards = (D.ais || []).map((a) => {
        const ag = D.AG[a.k] || {};
        const perms = {};
        PM.forEach(([zh]) => { perms[zh] = a.p && a.p[zh] ? 1 : 0; });
        return {
          name: ag.n || a.k,
          color: ag.c || 'var(--cobalt)',
          online: !!a.on,
          writes: a.w,
          last: a.t || '',
          lamp: a.s || (a.on ? 'done' : 'off'),
          perms,
          permArgs: {},
          peerId: '',
          agentName: ag.n || a.k,
          demo: a,
        };
      });
      this.renderAis();

      this.files = (D.FILES || []).map((f) => ({
        rel: (f.d === '.' ? '' : f.d + '/') + f.n,
        name: f.n,
        dir: f.d,
        ext: f.x,
        size: (f.l || 0) * 40,
        lines: f.l,
        kind: 'source',
        archive: false,
        demo: f,
      }));
      this.scan = null;
      this.demoProject = D.project || { name: '', path: '' };
      const name = $('#projName');
      const path = $('#projPath');
      if (name) name.textContent = this.demoProject.name || '未打开项目';
      if (path) path.textContent = this.demoProject.path || '';
      this.endpoint = (D.wb('state') || {}).endpoint || {};
      this.uiApplied = true;
      this.renderFiles();
    },

    /* ── 交互绑定 ─────────────────────────────────────── */
    bind() {
      const groups = $('#groups');
      if (groups) groups.addEventListener('click', (e) => {
        const x = e.target.closest('[data-wnd-close]');
        if (x) {
          e.stopPropagation();
          const w = x.closest('.wnd');
          if (w) this.closeWindow(w.dataset.peer);
          return;
        }
        const m = e.target.closest('[data-wnd-menu]');
        if (m) {
          e.stopPropagation();
          const w = m.closest('.wnd');
          if (w) this.openWndMenu(w);
          return;
        }
        const fold = e.target.closest('[data-wnd-fold]');
        if (fold) {
          e.stopPropagation();
          const node = fold.closest('.wt-node');
          if (node && node.dataset.node) this.toggleTreeCollapsed(node.dataset.node);
          return;
        }
        const h = e.target.closest('.grp-h');
        if (h) {
          if (e.target.closest('.gnm-edit')) return;
          this.onGroupClick(h.parentNode.dataset.g);
          return;
        }
        const w = e.target.closest('.wnd');
        if (w) this.openPeerChat(w.dataset.peer);
      });
      if (groups) {
        groups.addEventListener('dblclick', (e) => {
          const nm = e.target.closest('.gnm');
          if (!nm) return;
          e.preventDefault();
          e.stopPropagation();
          this.startRenameGrp(nm.closest('.grp'));
        });
        // 右键项目团标题：与标题栏「⋯」同一套菜单（新建 / 重命名 / 折叠）
        groups.addEventListener('contextmenu', (e) => {
          const h = e.target.closest('.grp-h');
          if (h) {
            e.preventDefault();
            e.stopPropagation();
            this.openGroupMore(h, e.clientX, e.clientY, h.parentNode && h.parentNode.dataset.g);
            return;
          }
          const w = e.target.closest('.wnd');
          if (!w || !w.dataset.peer) return;
          e.preventDefault();
          this.openWndCtx(w.dataset.peer, e.clientX, e.clientY, w);
        });
        this.bindGroupDrag();
        this.bindWndDrag();
      }
      const gMore = $('#groupMore');
      if (gMore) gMore.addEventListener('click', (e) => { e.stopPropagation(); this.openGroupMore(gMore); });
      const wAdd = $('#wndAdd');
      if (wAdd) wAdd.addEventListener('click', (e) => { e.stopPropagation(); this.createWindowNow(); });
      const sideMini = $('#sideMini');
      if (sideMini) sideMini.addEventListener('click', (e) => { e.stopPropagation(); this.toggleMini(); });
      this.restoreMini();

      // 窗口搜索：输入即过滤，Esc 先清空再失焦，× 一键清空
      const wndSearch = $('#wndSearch');
      if (wndSearch && !wndSearch._bound) {
        wndSearch._bound = true;
        wndSearch.addEventListener('input', () => {
          this.winQuery = wndSearch.value || '';
          const x = $('#wndSearchX');
          if (x) x.hidden = !this.winQuery;
          this.renderGroups();
        });
        wndSearch.addEventListener('keydown', (e) => {
          if (e.key !== 'Escape') return;
          e.stopPropagation();
          if (wndSearch.value) {
            wndSearch.value = '';
            wndSearch.dispatchEvent(new Event('input'));
          } else {
            wndSearch.blur();
          }
        });
      }
      const wndSearchX = $('#wndSearchX');
      if (wndSearchX && !wndSearchX._bound) {
        wndSearchX._bound = true;
        wndSearchX.addEventListener('click', (e) => {
          e.stopPropagation();
          const inp = $('#wndSearch');
          if (!inp) return;
          inp.value = '';
          inp.dispatchEvent(new Event('input'));
          inp.focus();
        });
      }

      const aisBtn = $('#aisBtn');
      if (aisBtn) aisBtn.addEventListener('click', (e) => { e.stopPropagation(); this.toggleAis(); });

      const ais = $('#ais');
      if (ais) ais.addEventListener('click', (e) => {
        const w = e.target.closest('.aiw');
        if (w) {
          this.openPeerChat(w.dataset.peer);
          this.renderAis();
          return;
        }
        const tg = e.target.closest('[data-tooltoggle]');
        if (tg && !e.target.closest('.pi')) {
          const host = tg.closest('.ai');
          const tool = host && host.dataset.tool;
          if (tool) {
            if (!this.toolOpen) this.toolOpen = {};
            this.toolOpen[tool] = !this.isToolOpen(tool);
            this.renderAis();
          }
          return;
        }
        const head = e.target.closest('.ai-r');
        if (head && !e.target.closest('.pi')) {
          const host = head.closest('.ai');
          const card = host ? this.cards[+host.dataset.i] : null;
          if (card && card.peerId) { this.openPeerChat(card.peerId); return; }
        }
        const b = e.target.closest('.pi');
        if (!b) return;
        if (b.dataset.preset) this.openPresetMenu(b);
        else if (b.dataset.p) this.onPermClick(b);
      });

      const mcpBtn = $('#mcpBtn');
      if (mcpBtn) mcpBtn.addEventListener('click', (e) => { e.stopPropagation(); this.toggleMcp(); });
      const mcpPop = $('#mcpPop');
      if (mcpPop) mcpPop.addEventListener('click', (e) => {
        const eco = e.target.closest('[data-eco]');
        if (eco) { this.selectEco(eco.dataset.eco); return; }
        if (e.target.closest('#mcpCopySnip')) { this.copy($('#mcpSnippet').textContent); return; }
        const c = e.target.closest('[data-copy]');
        if (c) {
          const t = document.getElementById(c.dataset.copy);
          if (t) this.copy(t.textContent);
          return;
        }
        if (e.target.closest('#mcpCopyCfg')) this.copyConfig();
      });

      const projBtn = $('#projBtn');
      if (projBtn) projBtn.addEventListener('click', (e) => { e.stopPropagation(); this.toggleProjPop(projBtn); });
      const importBtn = $('#importBtn');
      if (importBtn) importBtn.addEventListener('click', () => this.importProject());

      const fmode = $('#fmode');
      if (fmode) fmode.addEventListener('click', (e) => {
        const b = e.target.closest('button');
        if (!b) return;
        this.mode = ['dir', 'type', 'hot'].includes(b.dataset.m) ? b.dataset.m : 'dir';
        $$('#fmode button').forEach((x) => x.classList.toggle('on', x === b));
        this.persistUi();
        this.renderFiles();
      });

      const fq = $('#fq');
      if (fq) fq.addEventListener('input', () => { this.query = fq.value; this.renderFiles(); });

      const sortBtn = $('#sortBtn');
      if (sortBtn) sortBtn.addEventListener('click', () => {
        this.sortDesc = !this.sortDesc;
        sortBtn.classList.toggle('on', this.sortDesc);
        this.persistUi();
        this.renderFiles();
      });

      const files = $('#files');
      if (files) files.addEventListener('click', (e) => {
        const h = e.target.closest('.chap-h');
        if (h) {
          const chap = h.parentNode;
          const key = chap.dataset.ch;
          if (this.folded.has(key)) this.folded.delete(key);
          else this.folded.add(key);
          chap.classList.toggle('fold');
          return;
        }
        const row = e.target.closest('.f');
        if (!row) return;
        this.markSelected(row.dataset.rel);
        SC.emit('file-open', { rel: row.dataset.rel });
      });

      const openChangeRow = (e) => {
        const row = e.target.closest('.f');
        if (!row) return;
        this.markSelected(row.dataset.rel);
        SC.emit('file-open', { rel: row.dataset.rel });
      };
      const docList = $('#docList');
      if (docList) docList.addEventListener('click', openChangeRow);
      const liveList = $('#fcLiveList');
      if (liveList) liveList.addEventListener('click', openChangeRow);
      // 工程文件面板已移至右侧抽屉，由「工程文件」轨键控制展开。
      document.addEventListener('click', (e) => {
        if (!e.target.closest('#mcpPop') && !e.target.closest('#mcpBtn')) $('#mcpPop')?.classList.remove('show');
        if (!e.target.closest('#projPop') && !e.target.closest('#projBtn')) $('#projPop')?.classList.remove('show');
        if (!e.target.closest('#permMenu') && !e.target.closest('.pset')) $('#permMenu')?.classList.remove('show');
        if (!e.target.closest('#groupAddPop') && !e.target.closest('#groupMore')) $('#groupAddPop')?.classList.remove('show');
        if (!e.target.closest('#groupMorePop') && !e.target.closest('#groupMore')) $('#groupMorePop')?.classList.remove('show');
        if (!e.target.closest('#wndMenu') && !e.target.closest('[data-wnd-menu]')) $('#wndMenu')?.classList.remove('show');
        if (!e.target.closest('#wndCtx')) $('#wndCtx')?.classList.remove('show');
        // 底部面板：点面板与按钮之外的地方收起（窗口列表、其它区域都算“外面”）
        if (this.aisOpen() && !e.target.closest('#aisPanel') && !e.target.closest('#aisBtn')) this.toggleAis(false);
      });
    },

    /* ── 项目切换 / 导入 ─────────────────────────────── */
    projects() {
      if (this.demo) return ((SC.demo.wb('state') || {}).projects) || [];
      return (this.wb && this.wb.projects) || [];
    },

    activeId() {
      if (this.demo) return (SC.demo.wb('state') || {}).active || '';
      return (this.wb && this.wb.active) || '';
    },

    toggleProjPop(anchor) {
      let pop = $('#projPop');
      if (!pop) {
        pop = SC.el('div', { id: 'projPop', class: 'pop glass', style: 'width:280px;padding:8px' });
        document.body.appendChild(pop);
        pop.addEventListener('click', (e) => {
          const b = e.target.closest('[data-proj]');
          if (b) this.setProject(b.dataset.proj);
        });
      }
      if (pop.classList.contains('show')) {
        pop.classList.remove('show');
        return;
      }
      const active = this.activeId();
      const list = this.projects();
      pop.innerHTML = list.map((p) =>
        '<button class="pj-row' + (p.id === active ? ' on' : '') + '" data-proj="' + SC.esc(p.id) + '">' +
        '<i class="recess"></i><span class="pj-n">' + SC.esc(p.name) + '</span>' +
        '<span class="pj-p">' + SC.esc(p.root || '') + '</span>' +
        (p.id === active ? SC.ic('check') : '') + '</button>').join('') || '<div class="pj-row">--</div>';
      const r = anchor.getBoundingClientRect();
      const w = pop.offsetWidth || 280;
      const h = pop.offsetHeight || 40;
      pop.style.left = Math.round(Math.max(8, Math.min(r.left, window.innerWidth - w - 12))) + 'px';
      pop.style.top = Math.round(Math.min(r.bottom + 6, window.innerHeight - h - 12)) + 'px';
      pop.classList.add('show');
    },

    setProject(id) {
      $('#projPop')?.classList.remove('show');
      if (!id || this.demo) return;
      // 编辑未保存时切换工程会触发 project-changed 清空草稿：直接拒绝并提示先保存/取消。
      if (SC.code && typeof SC.code.isEditing === 'function' && SC.code.isEditing()) {
        SC.toast('正在编辑，请先保存或取消（Esc）');
        return;
      }
      SC.api.wb('setActive', { id }).then(() => {
        SC.store.refreshWb();
        SC.emit('project-changed', id);
      }).catch((err) => SC.toast((err && err.message) || '切换失败', 'x'));
    },

    importProject() {
      if (this.demo || !SC.api.available) return;
      let input = $('#projImportInput');
      if (!input) {
        input = SC.el('input', { id: 'projImportInput', type: 'file', webkitdirectory: '', style: 'display:none' });
        document.body.appendChild(input);
        input.addEventListener('change', async () => {
          const f = input.files && input.files[0];
          input.value = '';
          if (!f) return;
          const full = String(SC.api.pathForFile(f) || '').replace(/\\/g, '/');
          const rel = String(f.webkitRelativePath || '').replace(/\\/g, '/');
          if (!full || !rel || full.length <= rel.length) return;
          const root = full.slice(0, full.length - rel.length).replace(/\/+$/, '');
          if (!root) return;
          try {
            await SC.api.wb('addProject', { root });
            const st = await SC.store.refreshWb();
            SC.emit('project-changed', (st && st.active) || '');
          } catch (err) {
            SC.toast((err && err.message) || '导入失败', 'x');
          }
        });
      }
      input.click();
    },
  };

  SC.sidebar = sidebar;
})();
