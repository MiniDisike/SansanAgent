'use strict';

/* 演示数据：只在没有桌面桥（静态打开）或显式 ?demo 时使用。
   正式运行时不加载任何演示内容。 */
(function () {
  const SC = window.SansanConsole;
  const hasDesk = !!window.sansanDesktop;
  const explicit = /(?:\?|&|#)demo(?:=1)?(?:&|$)/.test(location.search + location.hash);

  const AG = {
    H: { n: 'Nova', c: 'var(--violet)', hex: '#7a5fc4', k: 'H' },
    G: { n: 'Grok Bot', c: 'var(--cobalt)', hex: '#3768c8', k: 'G' },
    O: { n: 'Orbit', c: 'var(--green)', hex: '#2c8a68', k: 'O' },
    C: { n: 'Codex CLI', c: 'var(--amber)', hex: '#b5832c', k: 'C' },
    用户: { n: '用户', c: 'var(--amber)', hex: '#b5832c', k: '用' },
  };

  const LINES = [
    ['S0', '', '    //#AA011'], ['S0', '', '    fn clear_selection(&mut self) {'], ['S0', '', '        self.ranges.clear();'], ['S0', '', '        self.anchor = None;'], ['S0', '', '        self.viewport.mark_dirty(Region::Selection);'], ['S0', '', '    }'], ['S0', '', ''], ['S0', '', '    // ⟪sansan:pad⟫'],
    ['S1', '', '    //#AA012'], ['S1', '', '    pub fn handle_selection(&mut self, sel: Selection) {'], ['S1', '', '        if sel.is_empty() {'], ['S1', 'cur', '            self.clear_selection();'], ['S1', '', '            return;'], ['S1', '', '        }'], ['S1', ''],
    ['S1', 'del', '        if self.multi_select && sel.range_count() > 1 {'], ['S1', 'del', '            self.update_multi_selection(sel);'], ['S1', 'del', '        }'],
    ['S1', 'add', '        if self.multi_select {'], ['S1', 'add', '            self.update_multi_selection(&sel);'], ['S1', 'add', '            self.ensure_selection_visible();'], ['S1', 'add fresh', '        }'], ['S1', ''], ['S1', '', '        self.selection = sel;'], ['S1', '', '        self.notify_selection_changed();'], ['S1', '', '    }'],
    ['S2', '', '    //#AA013'], ['S2', '', '    fn notify_selection_changed(&self) {'], ['S2', 'add', '        let count = self.selection.range_count();'], ['S2', 'deny', '        // 施工：监听器上限待定，先不做节流'], ['S2', '', '        for listener in &self.listeners {'], ['S2', 'mod', '            listener.on_selection(&self.selection, count);'], ['S2', '', '        }'], ['S2', '', '        trace!("selection changed: {} ranges", count);'], ['S2', '', '    }'],
    ['', '', ''], ['', '', '    fn ensure_selection_visible(&mut self) {'], ['', '', '        let rect = self.layout.rect_of(self.selection.primary());'], ['', '', '        self.viewport.scroll_into_view(rect, Margin::lines(3));'], ['', '', '    }'], ['', '', '}'],
  ];

  const SEGS = {
    S0: {
      t: 'clear_selection', fn: 1, st: 'writing', w: 'O', b: 'AA011',
      rangeStart: 1, rangeLen: 8,
      body: [
        '    //#AA011',
        '    fn clear_selection(&mut self) {',
        '        self.ranges.clear();',
        '        self.anchor = None;',
        '    }',
      ],
      marks: ['', '', '', '', '~'],
    },
    S1: {
      t: 'handle_selection', fn: 2, st: 'writing', w: 'H', b: 'AA012',
      rangeStart: 9, rangeLen: 15,
      body: [
        '    //#AA012',
        '    pub fn handle_selection(&mut self, sel: Selection) {',
        '        if sel.is_empty() {',
        '            self.clear_selection();',
        '            return;',
        '        }',
        '',
        '        if self.multi_select {',
        '            self.update_multi_selection(&sel);',
        '        }',
        '',
        '        self.selection = sel;',
        '        self.notify_selection_changed();',
        '    }',
        '',
      ],
      marks: ['', '', '', '', '', '', '', '', '~', '', '', '', '', '', ''],
    },
    S2: { t: 'notify_selection_changed', fn: 3, st: 'sealed', w: 'G', b: 'AA013' },
  };
  const BLOCKS = {
    AA011: { v: 1, c: 57, f: 'editor.rs', d: 'clear_selection' },
    AA012: { v: 1, c: 123, f: 'editor.rs', d: 'handle_selection' },
    AA013: { v: 2, c: 8, f: 'editor.rs', d: 'notify_selection_changed' },
    AB004: { v: 3, c: 31, f: 'selection.rs', d: 'ensure_visible' },
  };

  const FILES = [];
  function addF(dir, list) { list.forEach((x) => FILES.push({ d: dir, n: x[0], l: x[1], e: x[2] || 0, s: x[3] || '', a: x[4] || '', x: x[0].split('.').pop() })); }
  addF('src', [['app.rs', 412, 6], ['editor.rs', 1288, 31, 'writing', 'H'], ['selection.rs', 356, 14, 'writing', 'G'], ['render.rs', 904, 22, 'sealed'], ['plugin.rs', 538, 9, 'changed'], ['history.rs', 611, 12], ['buffer.rs', 780, 8], ['cursor.rs', 298, 5, 'changed'], ['viewport.rs', 344, 7], ['layout.rs', 266, 3]]);
  addF('src/input', [['keymap.rs', 402, 4], ['ime.rs', 230, 2, 'writing', 'O'], ['mouse.rs', 188, 1], ['gesture.rs', 141, 0, 'added']]);
  addF('src/gpu', [['pipeline.rs', 522, 11], ['glyph.wgsl', 96, 3], ['atlas.rs', 310, 2, 'conflict'], ['frame.rs', 204, 1]]);
  addF('plugins', [['manifest.json', 64, 2], ['host.rs', 455, 6], ['bridge.ts', 218, 4]]);
  addF('assets', [['style.css', 388, 5], ['icon.png', 0, 0], ['theme.json', 120, 1]]);
  addF('tests', [['multi_select.rs', 260, 8, 'writing', 'G'], ['render_snap.rs', 190, 3], ['fixtures.rs', 96, 0]]);
  addF('docs', [['README.md', 142, 2], ['CHANGELOG.md', 310, 6], ['ARCH.md', 204, 1]]);
  addF('.', [['Cargo.toml', 58, 3, 'changed'], ['build.rs', 44, 0], ['rustfmt.toml', 12, 0]]);

  const EVENTS = [
    ['16:44:08', 'H', 'src/editor.rs · AA012', '+4 −3', 64],
    ['16:43:51', 'G', 'src/selection.rs · AB004', '+11 −2', 38],
    ['16:43:20', 'O', 'src/render.rs · S3', '封板', 100],
    ['16:42:57', 'G', 'tests/multi_select.rs', '+22', 72],
    ['16:41:30', 'H', 'src/editor.rs · AA011', '确认', 100],
    ['16:40:02', 'O', 'src/input/ime.rs', '+6 −6', 100],
  ];

  const PLUGINS = [
    { n: 'task-warden', d: '工序内核', t: 'plugin', v: '2.4.0', src: '内置', u: '1.2k', on: 1, core: 1, c: '#23211d' },
    { n: 'occupancy', d: '并行占位与行数守恒', t: 'plugin', v: '1.8.2', src: '内置', u: '884', on: 1, core: 1, c: '#3768c8' },
    { n: 'workbench-mcp', d: 'MCP 控制桥', t: 'plugin', v: '0.6.0', src: '内置', u: '312', on: 1, core: 1, c: '#7a5fc4' },
    { n: 'rust-refactor', d: 'skills/rust-refactor', t: 'skill', v: '0.3.1', src: '本地', u: '96', on: 1, c: '#b0553a' },
    { n: 'code-review', d: 'skills/code-review', t: 'skill', v: '1.1.0', src: 'ClawHub', u: '57', on: 1, c: '#2c8a68' },
    { n: 'mokedoc-chapters', d: '墨刻章节索引', t: 'skill', v: '0.1.4', src: '本地', u: '21', on: 1, c: '#b5832c' },
    { n: 'git-guard', d: '禁止 commit / push', t: 'plugin', v: '0.9.0', src: '本地', u: '40', on: 1, c: '#cf5440' },
    { n: 'figma-bridge', d: '设计稿读取', t: 'plugin', v: '0.2.0', src: '第三方', u: '0', on: 0, c: '#8b867d' },
    { n: 'pdf-extract', d: 'skills/pdf-extract', t: 'skill', v: '1.0.2', src: 'ClawHub', u: '4', on: 0, c: '#2c7f8a' },
  ];

  const ARCHIVE = [
    { c: 'annotations', col: 'var(--teal)', items: [['editor.rs.notes.md', '4.2k'], ['selection.rs.notes.md', '1.8k'], ['render.rs.notes.md', '2.6k'], ['plugin.rs.notes.md', '0.9k']] },
    { c: 'block-history', col: 'var(--amber)', items: [['AA012.jsonl', '123'], ['AA011.jsonl', '57'], ['AB004.jsonl', '31'], ['AA013.jsonl', '8']] },
    { c: 'production-docs', col: 'var(--violet)', items: [['工作台设计.md', '18k'], ['内核重构设计.md', '26k'], ['验收清单.md', '6k'], ['参考图/', '4']] },
  ];

  const PREVIEW = {
    'block-history': ['{"id":"AA012-1-123","agent":"Nova","at":"2026-12-21T16:41:08+08:00",', '  "file":"src/editor.rs","range":[842,859],"lines":18,"pad":1,', '  "replaced":"        if self.multi_select && sel.range_count() > 1 {",', '  "with":"        if self.multi_select {"}', '{"id":"AA012-1-122","agent":"Grok Bot","at":"2026-12-21T16:12:40+08:00",', '  "file":"src/editor.rs","range":[842,859],"lines":18,"pad":2}', '{"id":"AA012-1-121","agent":"Nova","at":"2026-12-21T15:58:02+08:00",', '  "file":"src/editor.rs","range":[842,859],"lines":18,"pad":3}'],
    annotations: ['# editor.rs', '', '## AA012 handle_selection', '- 多选与单选共用 update_multi_selection 路径', '- 空选区提前返回，避免 viewport 无效刷新', '', '## AA011 clear_selection', '- 由 Orbit 封板，S0 只读', '- 行预算 8，占位 1'],
    'production-docs': ['# 工作台设计', '', '## 左栏', '上栏：调度分组 / 本地 AI 条幅', '下栏：工程文件集群，可铺满', '', '## 代码块标号', '分类 + 序号 - 版本 - 修改次数', '确认后次数 +1，新代码区自动新序号'],
  };

  const OVERVIEW = {
    kpis: [
      { label: '已连接 AI', value: '3', sub: ' / 4', color: 'var(--green)', spark: [5, 6, 4, 7, 7, 8, 6, 8, 9, 8, 9, 10] },
      { label: '并行写入', value: '4', sub: '', color: 'var(--cobalt)', spark: [2, 3, 3, 5, 4, 6, 5, 7, 6, 8, 7, 8] },
      { label: '今日改动块', value: '68', sub: '', color: 'var(--violet)', spark: [3, 4, 6, 5, 7, 8, 6, 9, 8, 10, 9, 11] },
      { label: '待确认', value: '2', sub: '', color: 'var(--amber)', spark: [1, 2, 2, 3, 2, 1, 2, 3, 2, 2, 3, 2] },
      { label: '行数守恒', value: '100%', sub: '', color: 'var(--green)', spark: [9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9] },
    ],
    tracks: [
      { k: 'H', name: 'Nova', sub: '本地 · qwen3-coder', spans: [[2, 18], [24, 30], [60, 82, 1]], file: 'editor.rs', n: '42', live: 1 },
      { k: 'G', name: 'Grok Bot', sub: '远端 · MCP', spans: [[8, 22], [36, 51], [66, 84, 1]], file: 'selection.rs', n: '17', live: 1 },
      { k: 'O', name: 'Orbit', sub: '本地 · stdio', spans: [[12, 26], [40, 58], [62, 79]], file: 'render.rs', n: '9', live: 1 },
      { k: 'C', name: 'Codex CLI', sub: '未连接', spans: [[4, 12]], file: '—', n: '0', live: 0 },
    ],
    matrixFiles: ['editor.rs', 'selection.rs', 'render.rs', 'ime.rs', 'atlas.rs', 'plugin.rs'],
    matrix: { H: ['w', '', 'c', '', '', 'c'], G: ['s', 'w', '', '', 'x', ''], O: ['', '', 's', 'c', 'x', ''], C: ['', '', '', '', '', ''] },
    projects: [
      { n: 'como', p: '%USERPROFILE%\\Work\\como', c: '#3768c8', meta: '3 窗口 · 4 写入', chip: 'g', st: '运行' },
      { n: '示例工程', p: '%USERPROFILE%\\SampleProject', c: '#2c8a68', meta: '4 窗口', chip: 'n', st: '挂起' },
      { n: '墨刻文档', p: '%USERPROFILE%\\MD墨刻', c: '#b5832c', meta: '2 窗口', chip: 'n', st: '挂起' },
      { n: 'SansanVAgent', p: '%USERPROFILE%\\SansanVAgent', c: '#7a5fc4', meta: '开发模式', chip: 'r', st: '开发' },
    ],
  };

  const THREAD = {
    title: '多选编辑一致性',
    user: '多选时的编辑行为和单选保持一致，视图跟随更新，别动 render.rs 以外的渲染逻辑。',
    steps: [
      { kind: 'done', title: '检索相关文件', time: '0:42', tools: [['grep', 'multi_select · src/**', '14'], ['read', 'src/editor.rs  L800–900', '2.1k']] },
      { kind: 'done', title: '分段派发', time: '1:05', tools: [['S1', 'editor.rs 842–859 → Nova'], ['S2', 'selection.rs 31–88 → Grok Bot'], ['S3', 'render.rs 210–244 → Orbit']] },
      { kind: 'run', title: '修改 editor.rs', time: '1:48', tools: [['patch', 'AA012 handle_selection', '+4 −3'], ['lines', '预算 18 · 占位 1', '守恒']], progress: 64 },
      { kind: 'wait', title: '运行测试' },
      { kind: 'wait', title: '确认并封板' },
    ],
    result: { text: 'S3 render.rs 已封板', plus: '+18', minus: '−6' },
  };

  /* ── 行模块版本资料库（演示）──────────────────────── */
  const DEMO_LIB = new Map();
  const demoAgo = (min) => new Date(Date.now() - Math.max(0, min) * 60000).toISOString();

  function demoLines() {
    return SC.demo && Array.isArray(SC.demo.LINES) ? SC.demo.LINES : LINES;
  }

  function demoMarkerOf(id) {
    const keys = Object.keys(SEGS);
    for (const k of keys) {
      const s = SEGS[k];
      if (s && s.b === id && Array.isArray(s.body) && /^\s*\/\/#/.test(s.body[0] || '')) return s.body[0];
    }
    const row = demoLines().find((l) => /^\s*\/\/#/.test(l[2] || '') && l[2].includes('//#' + id));
    return row ? row[2] : '//#' + id;
  }

  function demoBlockRange(id) {
    const lines = demoLines();
    const idx = lines.findIndex((l) => /^\s*\/\/#/.test(l[2] || '') && l[2].includes('//#' + id));
    if (idx < 0) return null;
    const seg = lines[idx][0];
    let end = idx + 1;
    let next = -1;
    for (let i = idx + 1; i < lines.length; i += 1) {
      if (/^\s*\/\/#/.test(lines[i][2] || '')) { next = i; break; }
    }
    if (next > idx) end = next;
    else {
      while (end < lines.length) {
        const l = lines[end];
        if (/^\s*\/\/#/.test(l[2] || '')) break;
        if (seg && l[0] !== seg) break;
        end += 1;
      }
    }
    return { idx, end, seg, lines };
  }

  function demoBlockBodyOf(id) {
    const keys = Object.keys(SEGS);
    for (const k of keys) {
      const s = SEGS[k];
      if (!s || s.b !== id) continue;
      if (Array.isArray(s.body) && s.body.length) {
        const arr = s.body.slice();
        if (/^\s*\/\/#/.test(arr[0] || '')) arr.shift();
        return arr;
      }
    }
    const range = demoBlockRange(id);
    if (!range) return ['// ' + id];
    const out = [];
    for (let i = range.idx + 1; i < range.end; i += 1) out.push(range.lines[i][2]);
    return out.length ? out : ['// ' + id];
  }

  function demoReplaceLine(arr, find, rep) {
    return arr.map((l) => (String(l).includes(find) ? String(l).replace(find, rep) : l));
  }

  function demoInsertAfter(arr, find, extra) {
    const out = [];
    arr.forEach((l) => { out.push(l); if (String(l).includes(find)) out.push(extra); });
    return out;
  }

  function demoDefs(id) {
    const cur = demoBlockBodyOf(id);
    if (id === 'AA011') {
      const base = cur.slice();
      if (!base.some((l) => l.includes('viewport.mark_dirty'))) {
        base.splice(Math.max(0, base.length - 1), 0, '        self.viewport.mark_dirty(Region::Selection);');
      }
      return [
        { by: 'Orbit', ago: 48, kind: '历史', body: base },
        { by: 'Nova', ago: 8, kind: 'active', body: cur },
        { by: 'Grok Bot', ago: 4, kind: '提案', body: demoReplaceLine(cur, 'self.ranges.clear();', 'self.ranges.truncate(0);') },
        { by: 'Codex CLI', ago: 1, kind: '提案', body: demoInsertAfter(cur, 'self.ranges.clear();', '        self.viewport.mark_dirty(Region::Selection);') },
      ];
    }
    if (id === 'AA012') {
      return [
        { by: 'Orbit', ago: 55, kind: '历史', body: demoReplaceLine(cur, 'if self.multi_select {', 'if self.multi_select && sel.range_count() > 1 {') },
        { by: 'Grok Bot', ago: 36, kind: '历史', body: demoReplaceLine(cur, 'self.update_multi_selection(&sel);', 'self.update_multi_selection(sel);') },
        { by: 'Nova', ago: 10, kind: 'active', body: cur },
        { by: 'Grok Bot', ago: 6, kind: '提案', body: demoReplaceLine(cur, 'if sel.is_empty() {', 'if sel.is_empty() || sel.range_count() == 0 {') },
        { by: 'Orbit', ago: 3, kind: '提案', body: demoInsertAfter(cur, 'self.update_multi_selection(&sel);', '            self.ensure_selection_visible();') },
        { by: 'Codex CLI', ago: 1, kind: '提案', body: demoReplaceLine(cur, 'self.notify_selection_changed();', 'self.notify_selection_changed(); // 批量通知') },
      ];
    }
    if (id === 'AA013') {
      const base = cur.filter((l) => !l.includes('施工：监听器上限待定'));
      const alt = demoReplaceLine(cur, 'trace!("selection changed: {} ranges", count);', 'trace!("selection changed: {} active ranges", count);');
      return [
        { by: 'Grok Bot', ago: 32, kind: '历史', body: base.length ? base : cur },
        { by: 'Grok Bot', ago: 9, kind: 'active', body: cur },
        { by: 'Nova', ago: 2, kind: '提案', body: alt },
      ];
    }
    return [
      { by: 'Orbit', ago: 24, kind: '历史', body: cur.concat(['        // 备用实现']) },
      { by: 'Nova', ago: 9, kind: 'active', body: cur },
      { by: 'Grok Bot', ago: 1, kind: '提案', body: cur.concat(['        // 并行提案']) },
    ];
  }

  function demoLib(id) {
    const key = String(id || '');
    if (!key) return null;
    if (DEMO_LIB.has(key)) return DEMO_LIB.get(key);
    const blk = BLOCKS[key] || { v: 1, c: 0, f: 'editor.rs' };
    const defs = demoDefs(key);
    let activeIdx = defs.findIndex((d) => d.kind === 'active');
    if (activeIdx < 0) activeIdx = defs.length - 1;
    const versions = defs.map((d, i) => ({
      id: 'demo-' + key + '-v' + (i + 1),
      module: key, n: i + 1, body: (d.body || []).join('\n'),
      hash: 'demo-' + key + '-' + (i + 1),
      by: d.by || 'AI',
      at: demoAgo(d.ago == null ? (defs.length - i) * 6 : d.ago),
      kind: d.kind === 'active' ? 'confirmed' : (d.kind === '历史' ? 'baseline' : d.kind),
      mainLine: demoMarkerOf(key), lines: (d.body || []).length,
    }));
    const st = { id: key, file: 'src/' + (blk.f || 'editor.rs'), label: key + '-' + blk.v + '-' + blk.c, marker: demoMarkerOf(key), versions, activeVersion: versions[activeIdx].id };
    DEMO_LIB.set(key, st);
    return st;
  }

  function demoPublicModule(st) {
    return {
      file: st.file, id: st.id, label: st.label, pending: false, pendingBy: '',
      activeVersion: st.activeVersion, currentBody: demoBlockBodyOf(st.id).join('\n'),
      versions: st.versions.map((v, i) => Object.assign({}, v, { n: i + 1, active: v.id === st.activeVersion })),
    };
  }

  function demoApplyBody(st, lines) {
    const segKey = Object.keys(SEGS).find((k) => SEGS[k] && SEGS[k].b === st.id);
    if (segKey) {
      const s = SEGS[segKey];
      if (!s.rangeStart || !s.rangeLen) {
        const range = demoBlockRange(st.id);
        if (range) {
          s.rangeStart = range.idx + 1;
          s.rangeLen = range.end - range.idx;
          s.marks = [];
        }
      }
      if (s.rangeStart && s.rangeLen) {
        s.body = [st.marker].concat(lines);
        s.st = 'done';
        return;
      }
    }
    const range = demoBlockRange(st.id);
    if (!range) return;
    const rows = lines.map((t) => [range.seg, '', t]);
    range.lines.splice(range.idx + 1, range.end - (range.idx + 1), ...rows);
  }

  const COLLAB = {
    version: 12,
    glob: 0,
    rows: [{ k: 'H', mode: '约定', on: 1 }, { k: 'G', mode: '免闸门', on: 0 }, { k: 'O', mode: '免闸门', on: 0 }, { k: 'C', mode: '继承', on: 0, inh: 1 }],
    acks: [['H', 12], ['G', 12], ['O', 11], ['C', 9]],
    gates: [['16:44', 'C', '409', '简报 v9 → v12'], ['16:31', 'O', '403', '原话未结清 · 写 editor.rs'], ['15:52', 'G', '200', '对齐 v12'], ['15:20', 'O', '409', '简报 v11 → v12'], ['14:08', 'H', '200', '封板 S0'], ['11:47', 'C', '403', '未授权 写']],
    brief: [
      ['身份', 'identity', '开发者 · SanSan Project Team · 中文沟通'],
      ['角色', 'role', '有码农与项目经验的开发 + 设计规划；先设计推演，再落地，交付以打包 exe 为准'],
      ['长期要求', 'standing', '<ul><li>非必要不注释</li><li>界面不放说明文字</li><li>并行写入保持文件总行数守恒，.numall / .num 不漂移</li><li>代码块标号 分类+序号-版本-次数，确认后次数 +1</li><li>生产资料与历史归档到 .sansan-archive，与成品分离</li></ul>'],
      ['注意事项', 'precautions', '<ul><li>%LOCALAPPDATA%\\Programs\\Sansan\\resources\\agent\\runtime 不改动</li><li>不执行 git commit / push</li><li>文档不放进程序目录公共仓库</li></ul>'],
      ['原话', 'voice · 待定 1', '「我要这样的质感，来重新设计我的Agent总调度台软件」'],
    ],
  };

  const demo = {
    on: explicit || !hasDesk,
    AG, LINES, SEGS, BLOCKS, FILES, EVENTS, PLUGINS, ARCHIVE, PREVIEW, OVERVIEW, THREAD, COLLAB,
    project: { name: 'como', path: '%USERPROFILE%\\Work\\como' },
    groups: [
      { n: 'CoMo · 编辑器', c: 'var(--cobalt)', s: 'warn run', cnt: 3, open: true, cur: true, w: [['多选一致性', 'H', 1, 1, 'warn run'], ['渲染管线', 'G', 1, 0, 'alert run'], ['插件加载', 'O', 0, 0, 'done']] },
      { n: '示例内核', c: 'var(--green)', s: 'done', cnt: 4, w: [['K011 平面', 'H', 0, 0], ['存储层', 'G', 0, 0], ['三维显示', 'O', 0, 0], ['回归', 'C', 0, 0]] },
      { n: '墨刻文档', c: 'var(--amber)', s: 'warn run', cnt: 2, w: [['章节组表', 'G', 0, 0], ['导出', 'H', 0, 0]] },
      { n: '九月项目团', c: 'var(--violet)', s: 'alert run', cnt: 3, w: [['排期', 'H', 0, 0], ['素材', 'G', 0, 0], ['评审', 'O', 0, 0]] },
    ],
    ais: [
      { k: 'H', on: 1, s: 'warn run', w: 42, p: { 读: 1, 注: 1, 写: 1, 软: 0, 约: 1 }, t: '现在' },
      { k: 'G', on: 1, s: 'warn run', w: 17, p: { 读: 1, 注: 1, 写: 1, 软: 1, 约: 0 }, t: '12s' },
      { k: 'O', on: 1, s: 'done', w: 9, p: { 读: 1, 注: 0, 写: 1, 软: 0, 约: 0 }, t: '2m' },
      { k: 'C', on: 0, s: 'off', w: 0, p: { 读: 0, 注: 0, 写: 0, 软: 0, 约: 0 }, t: '3d' },
    ],
    HIST: {
      AA012: [
        { c: 123, s: '多选时同步视图可见区', a: 'H', t: '16:41', d: ['-        if self.multi_select && sel.range_count() > 1 {', '+        if self.multi_select {', '+            self.ensure_selection_visible();'] },
        { c: 122, s: '传引用，避免选区拷贝', a: 'G', t: '16:12', d: ['-            self.update_multi_selection(sel);', '+            self.update_multi_selection(&sel);'] },
        { c: 121, s: '空选区提前返回', a: 'H', t: '15:58', d: ['+        if sel.is_empty() {', '+            self.clear_selection();', '+            return;', '+        }'] },
        { c: 120, s: '拆出 clear_selection', a: 'O', t: '14:20', d: ['-        self.ranges.clear(); self.anchor = None;', '+        self.clear_selection();'] },
        { c: 119, s: '多选标志位改为字段', a: 'G', t: '昨天', d: ['-        if MULTI.load(Ordering::Relaxed) {', '+        if self.multi_select {'] },
        { c: 118, s: '初版多选分支', a: 'H', t: '12-18', d: ['+        if self.multi_select && sel.range_count() > 1 {'] },
      ],
    },
    FTABS: [['editor', 'editor.rs', 'H'], ['selection', 'selection.rs', 'G'], ['render', 'render.rs', ''], ['readme', 'README', '']],
    SEAMS: { form: [['must', '必读'], ['rule', '规矩']], ledger: [['need', '需求'], ['result', '结果']] },
    NOTES: { base: { l: '基础注释', c: 'var(--cobalt)', t: '多选与单选共用 update_multi_selection 路径。\n空选区提前返回。', ai: 1 }, work: { l: '施工注释', c: 'var(--amber)', t: 'S2 · 监听器上限待定，先不做节流。', ai: 0 }, alert: { l: '强提醒', c: 'var(--coral)', t: 'render.rs 以外的渲染逻辑不许动。', ai: 1 } },
    gateways: { state: 'ready' },
    wb(op, args) {
      switch (op) {
        case 'state':
          return {
            devMode: true, flags: { devModeDefault: true },
            projects: [{ id: 'como', root: demo.project.path, name: 'como', addedAt: new Date().toISOString(), cat: 'AI' }],
            active: 'como',
            agents: demo.ais.map((a) => ({ key: a.k, name: AG[a.k].n, kind: 'mcp', color: AG[a.k].hex, peerId: 'demo-' + a.k, client: 'MCP', perms: a.p, effective: { software: !!a.p['软'] }, writes: a.w, reads: 12, denied: 0, recent: [], firstSeen: '', lastSeen: '', online: a.on === 1 })),
            endpoint: { url: 'http://127.0.0.1:47821/mcp', stdio: '%LOCALAPPDATA%\\Programs\\Sansan\\resources\\app.asar.unpacked\\workbench\\mcp-stdio.js' },
            ui: {},
          };
        case 'scan':
          return { root: demo.project.path, name: 'como', total: FILES.length, truncated: false, files: FILES.map((f) => ({ rel: f.d + '/' + f.n, name: f.n, dir: f.d, top: f.d.split('/')[0], ext: f.x, kind: 'source', archive: false, size: f.l * 40, mtime: '' })), project: { id: 'como', name: 'como', root: demo.project.path }, stats: {}, writers: {}, active: true };
        case 'read':
          return { project: 'como', file: 'src/editor.rs', text: LINES.map((l) => l[2]).join('\n'), blocks: Object.entries(BLOCKS).map(([k, b]) => ({ id: k, label: k + '-' + b.v + '-' + b.c, cat: k.slice(0, 2), ver: b.v, mod: b.c, total: b.c, line: 0, start: 0, end: 0, status: 'ok', pendingBy: '', writers: [] })), fixes: [], size: 4200, mtime: '' };
        case 'extList':
          return { core: ['task-warden', 'occupancy', 'notes'], plugins: PLUGINS.filter((p) => p.t === 'plugin' && !p.core).map((p) => ({ id: p.n, name: p.n, version: p.v, enabled: !!p.on, source: p.src, desc: p.d })), skills: PLUGINS.filter((p) => p.t === 'skill').map((p) => ({ id: p.n, name: p.n, version: p.v, enabled: !!p.on, source: p.src, desc: p.d })), runtimeSkills: [], registry: {}, dirs: { plugins: '', skills: '' }, restartNeeded: false, external: [] };
        case 'archiveList':
          return { dir: 'como/.sansan-archive', exists: true, groups: ARCHIVE.map((g) => ({ cat: g.c, files: g.items.map(([name, size]) => ({ path: g.c + '/' + name, name, size })) })), total: ARCHIVE.reduce((s, g) => s + g.items.length, 0) };
        case 'archiveRead':
          return { path: args.path || '', text: (PREVIEW[(args.path || '').split('/')[0]] || []).join('\n') };
        case 'history':
          return { id: args.id || 'AA012', label: 'AA012-1-123', file: 'editor.rs', ver: 1, mod: 123, total: 123, pending: 0, writers: ['Nova', 'Grok Bot', 'Orbit'], missing: false, current: true, entries: (demo.HIST[args.id] || demo.HIST.AA012).map((v, i) => ({ index: i, kind: 'edit', ver: 1, mod: v.c, at: v.t, by: AG[v.a].n, hash: String(i).repeat(8), lines: v.d.length })) };
        case 'historyBody':
          return { id: args.id || 'AA012', index: args.index || 0, ver: 1, mod: (demo.HIST[args.id] || demo.HIST.AA012)[args.index || 0].c, at: '', by: '', body: ((demo.HIST[args.id] || demo.HIST.AA012)[args.index || 0].d || []).join('\n') };
        case 'versions': {
          if (args.id) return demoPublicModule(demoLib(args.id));
          const ids = [];
          Object.keys(SEGS).forEach((k) => {
            const b = SEGS[k] && SEGS[k].b;
            if (b && !ids.includes(b)) ids.push(b);
          });
          Array.from(DEMO_LIB.keys()).forEach((id) => { if (!ids.includes(id)) ids.push(id); });
          const modules = ids.map((id, i) => {
            const st = demoLib(id);
            const act = st.versions.find((v) => v.id === st.activeVersion) || null;
            return { id, sid: 'S' + i, label: st.label, line: 0, count: st.versions.length, proposals: st.versions.filter((v) => v.id !== st.activeVersion && v.kind === '提案').length, activeVersion: st.activeVersion, activeBy: act ? act.by : '', activeAt: act ? act.at : '' };
          });
          return { file: args.rel || 'src/editor.rs', modules };
        }
        case 'applyVersion': {
          const st = demoLib(args.id);
          const v = st && st.versions.find((x) => x.id === args.version);
          if (!v) return { ok: false, error: '没有这个版本' };
          st.activeVersion = v.id;
          demoApplyBody(st, String(v.body || '').split('\n'));
          return Object.assign({ ok: true, applied: v.id }, demoPublicModule(st));
        }
        case 'saveUserEdit': {
          const text = typeof args.text === 'string' ? args.text : '';
          const by = args.by || '用户';
          const markRe = /^\s*\/\/(?:#(AA\d+)|(AA\d+)\+)/;
          const parseMarks = (arr) => {
            const out = [];
            let cur = null;
            arr.forEach((t, i) => {
              const m = markRe.exec(t);
              if (m) { cur = { id: m[1] || m[2], start: i, marker: t, body: [] }; out.push(cur); }
              else if (/^\s*\/\/#/.test(t)) cur = null;
              else if (cur) cur.body.push(t);
            });
            return out;
          };
          const oldRows = typeof args.oldText === 'string'
            ? args.oldText.split(/\r?\n/)
            : demoLines().map((l) => String(l[2] == null ? '' : l[2]));
          const oldById = new Map(parseMarks(oldRows).map((m) => [m.id, m]));
          const newRows = text.split(/\r?\n/);
          const newMarks = parseMarks(newRows);
          const at = new Date().toISOString();
          const changed = [];
          const created = [];
          const existing = {};
          Object.keys(SEGS).forEach((k) => { const sg = SEGS[k]; if (sg && sg.b) existing[sg.b] = k; });
          const segMap = {};
          let maxFn = 0;
          Object.keys(SEGS).forEach((k) => { maxFn = Math.max(maxFn, Number(SEGS[k].fn) || 0); });
          newMarks.forEach((mk) => {
            const key = existing[mk.id] || ('U' + mk.id);
            segMap[mk.id] = key;
            if (!SEGS[key]) {
              SEGS[key] = { t: mk.id, fn: maxFn + 1, st: 'done', w: '用户', b: mk.id };
              maxFn += 1;
            }
          });
          const indentOf = (t) => (/^(\s*)/.exec(String(t || '')) || ['', ''])[1];
          const markerOf = (id, t) => indentOf(t) + '//#' + id;
          newMarks.forEach((mk) => {
            const old = oldById.get(mk.id);
            const body = mk.body.join('\n');
            const marker = markerOf(mk.id, newRows[mk.start]);
            const segKey = segMap[mk.id];
            if (old) {
              if (old.body.join('\n') === body && String(old.marker || '').trim() === String(mk.marker || '').trim()) return;
              const st = demoLib(mk.id);
              const n = st.versions.length + 1;
              let vid = 'demo-' + mk.id + '-v' + n + '-' + Date.now().toString(36);
              while (st.versions.some((v) => v.id === vid)) vid += 'x';
              const blk = BLOCKS[mk.id] || { v: 1, c: 0, f: 'editor.rs' };
              st.versions.push({ id: vid, module: mk.id, n, body, hash: 'demo-user-' + mk.id + '-' + n, by, at, kind: '用户', mainLine: marker, lines: mk.body.length });
              st.versions.forEach((v, i) => { v.n = i + 1; });
              st.activeVersion = vid;
              st.label = mk.id + '-' + blk.v + '-' + blk.c;
              st.marker = marker;
              if (SEGS[segKey]) { SEGS[segKey].st = 'done'; SEGS[segKey].w = '用户'; }
              changed.push(mk.id);
            } else {
              const blk = BLOCKS[mk.id] || (BLOCKS[mk.id] = { v: 1, c: 0, f: 'editor.rs', d: mk.id });
              const vid = 'demo-' + mk.id + '-v1-' + Date.now().toString(36) + '-' + created.length;
              DEMO_LIB.set(mk.id, {
                id: mk.id, file: 'src/' + (blk.f || 'editor.rs'), label: mk.id + '-' + blk.v + '-' + blk.c, marker,
                versions: [{ id: vid, module: mk.id, n: 1, body, hash: 'demo-user-' + mk.id + '-1', by, at, kind: '用户', mainLine: marker, lines: mk.body.length }],
                activeVersion: vid,
              });
              if (SEGS[segKey]) { SEGS[segKey].st = 'done'; SEGS[segKey].w = '用户'; }
              created.push(mk.id);
            }
          });
          // 以新正文重建演示行；清掉旧段上的临时覆盖体，避免盖住用户编辑
          Object.keys(SEGS).forEach((k) => {
            const sg = SEGS[k];
            if (sg) { delete sg.body; delete sg.rangeStart; delete sg.rangeLen; delete sg.marks; }
          });
          const builtRows = [];
          let curSeg2 = '';
          newRows.forEach((t, i) => {
            const mk = newMarks.find((m) => m.start === i);
            if (mk) { curSeg2 = segMap[mk.id] || ''; builtRows.push([curSeg2, '', indentOf(t) + '//#' + mk.id]); }
            else if (/^\s*\/\/#/.test(t)) { curSeg2 = ''; builtRows.push([curSeg2, '', t]); }
            else builtRows.push([curSeg2, '', t]);
          });
          if (Array.isArray(SC.demo.LINES)) {
            SC.demo.LINES.length = 0;
            builtRows.forEach((r) => SC.demo.LINES.push(r));
          }
          const allIds = Object.keys(BLOCKS);
          return {
            ok: true, file: 'src/editor.rs',
            blocks: allIds.map((id) => { const b = BLOCKS[id]; return { id, label: id + '-' + b.v + '-' + b.c, status: 'pending', pendingBy: by }; }),
            changed, created, pending: changed.concat(created),
            versions: changed.concat(created).map((id) => ({ id, version: (DEMO_LIB.get(id) || {}).activeVersion || '' })),
            added: 0, removed: 0, eol: 'lf',
          };
        }
        default:
          return {};
      }
    },
    rpc(method) {
      if (method === 'health') return { ok: true };
      if (method === 'config.get') return {};
      return {};
    },
  };

  SC.demo = demo;
})();
