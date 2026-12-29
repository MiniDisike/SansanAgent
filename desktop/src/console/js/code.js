'use strict';

/* 调度页 · 代码工作区 / 版本抽屉 / 竖排标签 / 功能轨（子代理 B2 实现） */
(function () {
  const SC = window.SansanConsole;
  const api = SC.api;
  const $ = SC.$;
  const $$ = SC.$$;
  const esc = SC.esc;
  const ic = SC.ic;
  const DEMO = () => !!(SC.demo && SC.demo.on);
  const THREAD_KEY = 'sansan-console-thread-w';
  const LAYOUT_KEY = 'sansan-console-layout-v2';
  const DRAWER_KEY = 'sansan-console-drawer';
  const SEAM_DEF = { form: [['must', '必读'], ['rule', '规矩']], ledger: [['need', '需求'], ['result', '结果']] };
  const NOTE_DEF = [['base', '基础注释', 'var(--cobalt)'], ['work', '施工注释', 'var(--amber)'], ['alert', '强提醒', 'var(--coral)']];
  const EXT_COLOR = {
    rs: 'var(--coral)', ts: 'var(--cobalt)', tsx: 'var(--cobalt)', js: 'var(--cobalt)', mjs: 'var(--cobalt)', cjs: 'var(--cobalt)',
    css: 'var(--cobalt)', scss: 'var(--cobalt)', less: 'var(--cobalt)', json: 'var(--amber)', jsonl: 'var(--amber)',
    md: 'var(--teal)', markdown: 'var(--teal)', png: 'var(--amber)', jpg: 'var(--amber)', jpeg: 'var(--amber)', gif: 'var(--amber)',
    wgsl: 'var(--green)', toml: 'var(--violet)', yaml: 'var(--violet)', yml: 'var(--violet)', html: 'var(--coral)', htm: 'var(--coral)',
    py: 'var(--cobalt)', go: 'var(--teal)', c: 'var(--cobalt)', h: 'var(--cobalt)', cpp: 'var(--cobalt)', java: 'var(--coral)',
    sh: 'var(--green)', ps1: 'var(--cobalt)', sql: 'var(--amber)', svg: 'var(--violet)', txt: 'var(--ink4)',
  };
  const KW = new Set(('as async await break case catch class const continue def default delete do elif else enum export extends false finally fn for from function if impl import in interface let loop match mod mut new None not null or pass print pub raise return self Self static struct super switch this throw trait true try type typeof use var void where while with yield').split(' '));

  const state = {
    seam: 'file',
    drawer: '',
    tab: 'editor',
    cur: '',
    docBlock: '',
    docModules: [],
    docVersionData: null,
    docVersionsSeq: 0,
    docs: new Map(),
    line: -1,
    findQ: '',
    proj: false,
    noteTab: 'base',
    noteOpen: false,
    notes: null,
    notesLoaded: false,
    events: [],
    activity: new Map(),
    liveUnits: new Map(),
    expandedGaps: new Set(),
    dr: null,
    openSeq: 0,
    lastOpen: null,
    lastConfirmed: [],
    countHint: false,
    edit: null,
    pendingLive: null,
    lastChange: null,
  };

  let renderTimer = 0;
  let reopenTimer = 0;
  let liveTimer = 0;

  /* ── 小工具 ───────────────────────────────────────── */

  function basename(rel) { return String(rel || '').split(/[\\/]/).pop(); }
  function extOf(name) {
    const m = /\.([A-Za-z0-9]+)$/.exec(String(name || ''));
    if (m) return m[1].toLowerCase();
    return /^readme/i.test(String(name || '')) ? 'md' : '';
  }
  function extColor(ext) { return EXT_COLOR[ext] || 'var(--ink4)'; }
  function clock(ts) {
    const d = new Date(ts || Date.now());
    if (Number.isNaN(d.getTime())) return '';
    return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
  }
  function shortName(name) { return String(name || '').split(/\s+/)[0] || ''; }
  function safeColor(c) {
    const s = String(c || '');
    if (/^#[0-9a-f]{3,8}$/i.test(s)) return s;
    if (/^var\(--[\w-]+\)$/.test(s)) return s;
    if (/^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*[\d.]+)?\s*\)$/.test(s)) return s;
    return 'var(--ink3)';
  }
  function activeProject() {
    const wb = SC.store.wb;
    if (!wb) return null;
    return (wb.projects || []).find((p) => p.id === wb.active) || (wb.projects || [])[0] || null;
  }
  function agentByKey(key) {
    if (DEMO() && SC.demo.AG[key]) return { key, name: SC.demo.AG[key].n, color: safeColor(SC.demo.AG[key].c) };
    const hit = ((SC.store.wb && SC.store.wb.agents) || []).find((a) => a.key === key);
    if (hit) return { key, name: hit.name, color: safeColor(hit.color) };
    return { key: key || '', name: key || '外部', color: 'var(--ink3)' };
  }
  function agentByName(name) {
    if (name === '用户') return { key: 'user', name: '用户', color: 'var(--amber)' };
    const hit = ((SC.store.wb && SC.store.wb.agents) || []).find((a) => a.name === name || a.key === name);
    if (hit) return { key: hit.key, name: hit.name, color: safeColor(hit.color) };
    if (DEMO()) {
      const k = Object.keys(SC.demo.AG).find((x) => SC.demo.AG[x].n === name || x === name);
      if (k) return { key: k, name: SC.demo.AG[k].n, color: safeColor(SC.demo.AG[k].c) };
    }
    return { key: '', name: name || '外部', color: 'var(--ink3)' };
  }
  function recentActivity(rel) {
    const a = state.activity.get(rel);
    if (!a) return null;
    if (Date.now() - a.at > (a.ttl || 8000)) { state.activity.delete(rel); return null; }
    return a;
  }
  function writersOf(b) {
    const w = b && b.writers;
    if (!w || typeof w !== 'object' || Array.isArray(w)) return {};
    return w;
  }
  function topWriter(b) {
    const w = writersOf(b);
    const keys = Object.keys(w);
    if (!keys.length) return '';
    keys.sort((a, c) => (w[c] || 0) - (w[a] || 0));
    return keys[0];
  }

  /* ── 实时联动小工具 ─────────────────────────────────── */

  function isArchiveRel(rel) { return /(^|\/)\.sansan-archive(\/|$)/.test(String(rel || '')); }
  function normPath(p) { return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(); }
  function activeRoot() {
    if (DEMO()) return SC.demo && SC.demo.project ? SC.demo.project.path || '' : '';
    const p = activeProject();
    return p ? p.root || '' : '';
  }
  function liveColorOf(u) {
    const raw = u && u.color ? safeColor(u.color) : '';
    if (raw) return raw;
    const peers = (SC.store && SC.store.hub && SC.store.hub.peers) || [];
    const id = u && u.agentId ? String(u.agentId) : '';
    const name = u && u.agentName ? String(u.agentName) : '';
    const p = peers.find((x) => x && ((id && x.id === id) || (name && (x.name === name || x.windowName === name))));
    if (p && p.color) return safeColor(p.color);
    const a = agentByName(name || '外部 AI');
    return a && a.color ? a.color : 'var(--cobalt)';
  }
  function normalizeLiveUnit(raw, relFallback, now) {
    if (!raw || !raw.unit_id) return null;
    const rel = String(raw.rel || relFallback || '').replace(/\\/g, '/');
    if (relFallback && rel && rel !== relFallback) return null;
    let start = Number(raw.start_line);
    if (!Number.isFinite(start) || start < 1) start = 0;
    let end = Number(raw.end_line);
    if (!Number.isFinite(end) || end < start) end = start;
    let draft = typeof raw.draft === 'string' ? raw.draft.replace(/\r\n?/g, '\n') : '';
    if (draft.endsWith('\n')) draft = draft.slice(0, -1);
    return {
      unitId: String(raw.unit_id),
      rel,
      status: String(raw.status || 'occupied'),
      agentId: raw.agent_id != null ? String(raw.agent_id) : raw.agentId != null ? String(raw.agentId) : '',
      agentName: String(raw.agent_name || raw.agentName || '外部 AI'),
      color: raw.color || '',
      anchor: String(raw.anchor || ''),
      startLine: start,
      endLine: end,
      lines: draft ? draft.split('\n') : [],
      draftTruncated: !!raw.draft_truncated,
      expiresAt: Number(raw.lease_expires_at || raw.leaseExpiresAt || 0) || 0,
      at: now,
    };
  }
  function updateLiveUnits(ev, rel) {
    if (!ev || !rel) return;
    const now = Date.now();
    if (Array.isArray(ev.units)) {
      const map = new Map();
      ev.units.forEach((raw) => {
        const u = normalizeLiveUnit(raw, rel, now);
        if (u) map.set(u.unitId, u);
      });
      if (map.size) state.liveUnits.set(rel, map);
      else state.liveUnits.delete(rel);
      return;
    }
    const map = new Map(state.liveUnits.get(rel) || []);
    const action = String(ev.action || '');
    const start = Number(ev.global_start_line);
    const end = Number(ev.global_end_line);
    if (start >= 1 && end >= start) {
      const id = String(ev.unit_id || ('unit-range-' + start + '-' + end));
      const u = normalizeLiveUnit({
        unit_id: id,
        status: action === 'commit' || action === 'seal' ? 'committed' : 'occupied',
        agent_id: ev.agentId,
        agent_name: ev.agentName,
        color: ev.agentColor,
        anchor: ev.anchor,
        start_line: start,
        end_line: end,
      }, rel, now);
      if (u) map.set(id, u);
      if (map.size) state.liveUnits.set(rel, map);
      return;
    }
    if ((action === 'release' || action === 'abandon') && ev.unit_id) {
      map.delete(String(ev.unit_id));
      if (map.size) state.liveUnits.set(rel, map);
      else state.liveUnits.delete(rel);
    }
  }
  function activeLiveUnits(rel) {
    const map = state.liveUnits.get(rel);
    if (!map || !map.size) return [];
    const now = Date.now();
    const out = [];
    map.forEach((u) => {
      if (u.status === 'occupied') {
        if ((u.expiresAt && now > u.expiresAt) || now - u.at > 20 * 60000) {
          map.delete(u.unitId);
          return;
        }
        out.push(u);
      } else if (now - u.at < 600000) {
        out.push(u);
      } else {
        map.delete(u.unitId);
      }
    });
    if (!map.size) state.liveUnits.delete(rel);
    return out;
  }
  function liveTitle(u) {
    const src = u && Array.isArray(u.lines) ? u.lines : [];
    for (let i = 0; i < Math.min(src.length, 6); i += 1) {
      const m = /(?:pub\s+)?(?:async\s+)?(?:fn|function|def|class|interface|struct|enum|impl|func|type)\s+([A-Za-z_$][\w$]*)/.exec(src[i] || '');
      if (m) return m[1];
    }
    const anchor = String((u && u.anchor) || '').trim().split(/\r?\n/)[0];
    if (anchor) return anchor.length > 52 ? anchor.slice(0, 52) + '…' : anchor;
    return u && u.unitId ? u.unitId : '';
  }
  function diffLiveRows(oldLines, newLines) {
    const a = oldLines || [];
    const b = newLines || [];
    if (!b.length) return a.map((text) => ({ text, mark: '' }));
    if (!a.length) return b.map((text) => ({ text, mark: '+' }));
    if (a.length * b.length > 60000) {
      return b.map((text, i) => ({ text, mark: i < a.length && a[i] === text ? '' : '~' }));
    }
    const n = a.length;
    const m = b.length;
    const dp = Array.from({ length: n + 1 }, () => new Int16Array(m + 1));
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const raw = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) { raw.push({ text: b[j], mark: '' }); i += 1; j += 1; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { raw.push({ text: a[i], mark: '-' }); i += 1; }
      else { raw.push({ text: b[j], mark: '+' }); j += 1; }
    }
    while (i < n) { raw.push({ text: a[i], mark: '-' }); i += 1; }
    while (j < m) { raw.push({ text: b[j], mark: '+' }); j += 1; }
    const out = [];
    let k = 0;
    while (k < raw.length) {
      if (raw[k].mark === '-') {
        let de = k;
        while (de < raw.length && raw[de].mark === '-') de += 1;
        let ae = de;
        while (ae < raw.length && raw[ae].mark === '+') ae += 1;
        const dels = raw.slice(k, de);
        const adds = raw.slice(de, ae);
        const paired = Math.min(dels.length, adds.length);
        for (let x = 0; x < paired; x += 1) out.push({ text: adds[x].text, mark: '~' });
        for (let x = paired; x < dels.length; x += 1) out.push(dels[x]);
        for (let x = paired; x < adds.length; x += 1) out.push(adds[x]);
        k = ae;
      } else {
        out.push(raw[k]);
        k += 1;
      }
    }
    return out;
  }
  function resolveLiveUnits(lines) {
    const out = [];
    const hot = activeLiveUnits(state.cur);
    hot.forEach((u) => {
      let start = u.startLine;
      let end = u.endLine;
      if ((!start || start < 1) && u.anchor) {
        const hit = lines.findIndex((line) => String(line || '').includes(u.anchor));
        if (hit >= 0) start = hit + 1;
      }
      if (!start || start < 1) return;
      start = Math.min(lines.length, Math.max(1, start));
      if (!end || end < start) end = start;
      end = Math.min(lines.length, Math.max(start, end));
      out.push(Object.assign({}, u, { start, end }));
    });
    out.sort((a, b) => a.start - b.start || a.unitId.localeCompare(b.unitId));
    return out;
  }
  function liveSegHead(u, idx, lineCount, color) {
    const writing = u.status === 'occupied';
    const sealed = u.status === 'sealed';
    const cls = writing ? 'writing' : sealed ? 'sealed' : 'done';
    const lamp = writing ? 'warn run' : sealed ? 'done' : 'warn';
    const stat = writing ? '改写中 · ' + lineCount + ' 行' : sealed ? '已封板 · ' + lineCount + ' 行' : '已改写 · ' + lineCount + ' 行';
    return '<div class="seg-h live-unit ' + cls + '" data-unit="' + esc(u.unitId) + '" data-block="' + esc(u.unitId) + '" style="--c:' + esc(color) + '"><i class="bl ' + lamp + '"></i><span class="sid">S' + idx + '</span><b>' + esc(liveTitle(u)) + '</b><span class="rg">' + esc(u.agentName || '外部 AI') + ' · L' + u.start + '–' + u.end + '</span><span class="stat">' + esc(stat) + '</span><span class="sp">' + (writing ? '<span class="wbar"></span>' : sealed ? ic('lock') : '') + '</span></div>';
  }
  function scrollToLiveUnit(rel, unitId) {
    if (!rel || state.cur !== rel) return;
    const box = $('#editor');
    if (!box) return;
    const heads = $$('.seg-h.live-unit', box);
    if (!heads.length) return;
    const target = (unitId && heads.find((el) => el.dataset.unit === String(unitId))) || heads[0];
    if (!target) return;
    try {
      const boxRect = box.getBoundingClientRect();
      const r = target.getBoundingClientRect();
      if (r.top < boxRect.top + 8 || r.top > boxRect.bottom - 120) {
        box.scrollTop += (r.top - boxRect.top) - 18;
      }
    } catch (_) {}
  }
  function liveActionText(action, kind) {
    const a = String(action || '');
    const map = {
      saveUserEdit: '用户编辑', write: '写文件', write_patch: '正在改块', propose: '新提案', proposeVersion: '新提案',
      confirm: '确认', addBlock: '新块', add: '新建', unlink: '删除', applyVersion: '切版本', restore: '恢复',
      bumpVersion: '升版本', autoTag: '自动标记', drop_comments: '去注释', change: '外部改动',
    };
    if (map[a]) return map[a];
    if (a.startsWith('collab:')) return liveActionText(a.slice(7), kind);
    return kind || a || '改动';
  }

  /* ── 着色 ─────────────────────────────────────────── */

  function commentPrefix(ext) {
    if (['py', 'sh', 'bash', 'zsh', 'ps1', 'yaml', 'yml', 'toml', 'rb', 'r', 'pl', 'ex', 'exs'].includes(ext)) return '#';
    if (['sql', 'lua', 'hs', 'elm', 'ada'].includes(ext)) return '--';
    if (['md', 'markdown', 'html', 'htm', 'xml', 'svg'].includes(ext)) return '<!--';
    if (['css', 'scss', 'less', 'json', 'jsonc'].includes(ext)) return '/*';
    return '//';
  }

  function isCommentLine(text, ext) {
    const t = String(text || '').trimStart();
    const p = commentPrefix(ext);
    if (p === '//') return t.startsWith('//');
    if (p === '#') return t.startsWith('#') && !t.startsWith('#[');
    if (p === '--') return t.startsWith('--');
    if (p === '/*') return t.startsWith('/*') || t.startsWith('*');
    if (p === '<!--') return t.startsWith('<!--') || t.startsWith('*');
    return false;
  }

  function hl(text, ext) {
    const src = String(text == null ? '' : text);
    const prefix = commentPrefix(ext);
    const cAlt = prefix === '//' ? '\\/\\/[^\\n]*' : prefix === '#' ? '#[^\\n]*' : prefix === '--' ? '--[^\\n]*' : prefix === '/*' ? '\\/\\*[^\\n]*' : '<!--[^\\n]*';
    const re = new RegExp(cAlt + '|"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\'|`(?:\\\\.|[^`\\\\])*`|\\b\\d[\\w.]*\\b|[A-Za-z_$][\\w$]*!?', 'g');
    let out = '';
    let i = 0;
    let m;
    while ((m = re.exec(src))) {
      out += esc(src.slice(i, m.index));
      const t = m[0];
      let cls = '';
      if (t.startsWith('//') || t.startsWith('--') || (t.startsWith('#') && !t.startsWith('#[')) || t.startsWith('/*') || t.startsWith('<!--')) cls = 'cm';
      else if (t[0] === '"' || t[0] === "'" || t[0] === '`') cls = 's';
      else if (/^\d/.test(t)) cls = 'nu';
      else if (t.endsWith('!')) cls = 'mc';
      else if (KW.has(t)) cls = 'k';
      else if (/^[A-Z]/.test(t)) cls = 'ty';
      else if (src[m.index + t.length] === '(') cls = 'fn';
      out += cls ? '<span class="' + cls + '">' + esc(t) + '</span>' : esc(t);
      i = m.index + t.length;
    }
    out += esc(src.slice(i));
    return out;
  }

  /* ── 文档头 ─────────────────────────────────────── */

  function hasDoc() { return DEMO() ? !!(SC.demo && SC.demo.FTABS && SC.demo.FTABS.length) : !!state.cur; }

  function demoTabInfo() {
    if (!SC.demo || !SC.demo.FTABS || !SC.demo.FTABS.length) return null;
    const t = SC.demo.FTABS.find((x) => x[0] === state.tab) || SC.demo.FTABS[0];
    const label = t[1];
    const f = (SC.demo.FILES || []).find((x) => x.n === label) || (SC.demo.FILES || []).find((x) => x.n === label + '.md');
    const dir = /^readme/i.test(label) ? '' : f ? f.d : '';
    return { id: t[0], label, agent: t[2] || '', dir, ext: extOf(label) };
  }

  function renderDocName() {
    const box = $('#docName');
    if (!box) return;
    let info = null;
    if (DEMO()) info = demoTabInfo();
    else if (state.cur) {
      const d = state.docs.get(state.cur);
      const rel = d && d.file ? d.file : state.cur;
      info = { label: rel, dir: '', ext: extOf(basename(rel)) };
    }
    if (!info) {
      box.innerHTML = '<span class="x" style="--xc:var(--ink4)">--</span>未打开文件';
      box.title = '';
      return;
    }
    const path = DEMO() ? (info.dir && info.dir !== '.' ? info.dir + '/' + info.label : info.label) : info.label;
    box.innerHTML = '<span class="x" style="--xc:' + extColor(info.ext) + '">' + esc((info.ext || 'txt').slice(0, 4)) + '</span><span class="dpath">' + esc(path) + '</span>';
    box.title = path;
  }

  function pendingCount() {
    if (DEMO()) return Object.keys(SC.demo.SEGS || {}).filter((k) => SC.demo.SEGS[k].st === 'done').length;
    const d = state.cur ? state.docs.get(state.cur) : null;
    return d ? (d.blocks || []).filter((b) => b.status === 'pending').length : 0;
  }

  function canConfirm() {
    if (state.round) return false;
    if (DEMO()) {
      const S = SC.demo.SEGS || {};
      const keys = Object.keys(S);
      if (keys.some((k) => S[k].st === 'writing')) return false;
      return keys.some((k) => S[k].st === 'done');
    }
    const d = state.cur ? state.docs.get(state.cur) : null;
    return !!(d && (d.blocks || []).some((b) => b.status === 'pending'));
  }

  function updateDocButtons() {
    const on = hasDoc();
    const ro = !!state.round;
    const editing = !!state.edit;
    const saving = !!(editing && state.edit.saving);
    ['noteBtn', 'findBtn', 'projectBtn', 'openBtn'].forEach((id) => { const b = $('#' + id); if (b) b.disabled = !on || editing; });
    const add = $('#addFnBtn');
    if (add) add.disabled = !on || ro || editing;
    const cfm = $('#confirmBtn');
    if (cfm) cfm.disabled = !canConfirm() || editing;
    const del = $('#deleteFileBtn');
    if (del) {
      del.disabled = !DEMO() || !on || editing;
      del.title = DEMO() ? '删除当前的演示文件' : '只删除演示文件';
    }
    const edit = $('#editBtn');
    if (edit) {
      edit.disabled = !on || ro || editing || !editAllowed();
      edit.classList.toggle('on', editing);
      edit.title = editing ? '正在编辑当前文件' : '编辑当前文件（用户编辑）';
    }
    const sv = $('#saveEditBtn');
    if (sv) { sv.hidden = !editing; sv.disabled = !editing || saving; sv.classList.toggle('on', editing); }
    const cc = $('#cancelEditBtn');
    if (cc) { cc.hidden = !editing; cc.disabled = !editing || saving; }
  }

  /* ── 编辑器 · 真实文档 ───────────────────────────── */

  function fnName(lines, b) {
    const to = Math.min(b.end == null ? b.line + 4 : b.end, b.line + 4);
    for (let i = b.line + 1; i < to; i += 1) {
      const m = /(?:fn|function|def|class|interface|struct|enum|impl|func|type)\s+([A-Za-z_$][\w$]*)/.exec(lines[i] || '');
      if (m) return m[1];
    }
    return '';
  }

  function segHeadReal(b, sid, lines) {
    const pending = b.status === 'pending';
    const last = topWriter(b);
    const who = pending ? (b.pendingBy || '外部') : last;
    const started = pending || !!last || (b.mod || 0) > 0;
    const c = pending ? 'var(--amber)' : started ? 'var(--green)' : 'var(--ink4)';
    const lamp = pending ? 'warn' : started ? 'done' : 'off';
    const fn = fnName(lines, b) || b.id;
    let stat;
    if (pending) stat = '已完成 · ' + who + ' · 等确认';
    else if (!started) stat = '未开始';
    else stat = '已确认 · ' + (who || '—');
    const cls = pending ? 'done' : started ? 'sealed' : 'idle';
    return '<div class="seg-h ' + cls + '" data-block="' + esc(b.id) + '" style="--c:' + c + '"><i class="bl ' + lamp + '"></i><span class="sid">' + esc(sid) + '</span><b>' + esc(fn) + '</b><span class="rg">' + esc(b.label || b.id) + '</span><span class="stat">' + esc(stat) + '</span><span class="sp">' +
      (pending ? '<span class="wbar"></span>' : '') +
      '<button class="btn sm" data-start="' + esc(b.id) + '" data-sid="' + esc(sid) + '" title="后端没有开始写接口，写入指令">开始写</button>' +
      '<button class="btn sm" data-done="' + esc(b.id) + '" data-sid="' + esc(sid) + '" title="后端没有标成完成接口，写入指令">标成完成</button></span></div>';
  }

  function fnpReal(b, fnNo) {
    return '<button class="fnp" data-fn="' + esc(fnNo) + '" data-id="' + esc(b.id) + '" title="修改功能 ' + esc(fnNo) + '">功能 ' + esc(fnNo) + '</button>';
  }

  function markerHtml(text, ext, blocks) {
    const re = /(\/\/|#|--|<!--|\/\*)\s*([A-Z]{2}\d{3,})-(\d+)-(\d+)/;
    const m = re.exec(text);
    if (!m) return '';
    const id = m[2];
    const b = (blocks || []).find((x) => x.id === id);
    const before = text.slice(0, m.index);
    const after = text.slice(m.index + m[0].length);
    const ver = b ? b.ver : m[3];
    const mod = b ? b.mod : m[4];
    const bid = '<i class="bid" data-id="' + esc(id) + '" title="' + esc(b ? b.label : id) + '">' + esc(m[1]) + esc(id) + '-' + esc(ver) + '-<span class="cnt">' + esc(mod) + '</span></i>';
    return hl(before, ext) + bid + hl(after, ext);
  }

  function liveBlock(b) { return !!(b && b.status === 'pending'); }

  function modelReal(doc) {
    const text = String(doc.text == null ? '' : doc.text);
    const lines = text.split(/\r?\n/);
    const blocks = (doc.blocks || []).slice().sort((a, b) => (a.line || 0) - (b.line || 0));
    const byLine = new Map();
    blocks.forEach((b) => byLine.set(b.line, b));
    const owner = new Array(lines.length).fill(null);
    blocks.forEach((b) => {
      for (let i = Math.max(0, b.start || 0); i < Math.min(lines.length, b.end == null ? 0 : b.end); i += 1) owner[i] = b;
    });
    const segIdx = new Map();
    const fnNo = new Map();
    blocks.forEach((b, i) => { segIdx.set(b.id, 'S' + i); fnNo.set(b.id, i + 1); });
    const mainNo = new Array(lines.length).fill(null);
    const innerNo = new Array(lines.length).fill(null);
    const liveAt = new Array(lines.length).fill(false);
    let nextMain = 0;
    let bi = 0;
    let cur = null;
    for (let i = 0; i < lines.length; i += 1) {
      const b = bi < blocks.length ? blocks[bi] : null;
      if (b && i === b.line) {
        nextMain += 1;
        mainNo[i] = nextMain;
        cur = { b, n: 0 };
        bi += 1;
        continue;
      }
      const start = cur ? (cur.b.start == null ? cur.b.line + 1 : cur.b.start) : 0;
      const end = cur ? (cur.b.end == null ? lines.length : cur.b.end) : 0;
      if (cur && i >= start && i < end) {
        cur.n += 1;
        innerNo[i] = cur.n;
        liveAt[i] = liveBlock(cur.b);
        continue;
      }
      nextMain += 1;
      mainNo[i] = nextMain;
      cur = null;
    }
    const info = lines.map((lineText, i) => {
      const mk = byLine.get(i) || null;
      const o = owner[i] || mk;
      const hot = liveAt[i];
      return {
        text: lineText, file: mainNo[i], owner: o ? o.id : '', mk: mk ? mk.id : '',
        label: mk ? mk.label || mk.id : '', inner: innerNo[i], live: hot,
        color: hot && o ? agentByName(o.pendingBy || topWriter(o)).color : '',
      };
    });
    return { lines, blocks, byLine, owner, segIdx, fnNo, info };
  }

  function renderRealEditor() {
    const box = $('#editor');
    if (!box) return;
    if (state.round) { const snap = roundSnap(); if (snap) { renderRoundReplay(snap); return; } }
    const doc = state.cur ? state.docs.get(state.cur) : null;
    if (!doc) { box.innerHTML = ''; return; }
    const m = modelReal(doc);
    const ext = extOf(doc.file || state.cur);
    const q = state.findQ.trim();
    let hits = 0;
    const out = [];
    const total = m.lines.length;
    const units = resolveLiveUnits(m.lines);
    const unitAt = new Map();
    units.forEach((u, idx) => {
      for (let i = u.start - 1; i < u.end; i += 1) if (!unitAt.has(i)) unitAt.set(i, { u, idx });
    });
    const keep = new Uint8Array(total);
    const CONTEXT = 2;
    units.forEach((u) => {
      const a = Math.max(0, u.start - 1 - CONTEXT);
      const b = Math.min(total, u.end + CONTEXT);
      for (let i = a; i < b; i += 1) keep[i] = 1;
    });
    const pushNormal = (i) => {
      const l = m.info[i];
      const mk = m.byLine.get(i);
      if (mk) out.push(segHeadReal(mk, m.segIdx.get(mk.id), m.lines));
      const marker = markerHtml(l.text, ext, m.blocks);
      const tx = marker || hl(l.text, ext);
      const isc = !marker && isCommentLine(l.text, ext) ? ' cmt' : '';
      const hit = q && l.text.indexOf(q) >= 0;
      if (hit) hits += 1;
      const hot = !!l.live;
      const gm = hot ? '~' : '';
      const fileTxt = l.file == null ? '' : String(l.file);
      const innerTxt = l.inner == null ? '' : String(l.inner);
      const naTitle = l.file != null ? '主行第 ' + l.file + ' 行' : (l.inner != null ? '内部第 ' + l.inner + ' 行' : '');
      out.push('<div class="ln' + (hot ? ' hot' : '') + isc + (hit ? ' findhit' : '') + (i === state.line ? ' cur' : '') + '" data-i="' + i + '" data-file="' + fileTxt + '" data-inner="' + innerTxt + '"' + (hot ? ' style="--hot:' + l.color + '"' : '') + '>' +
        '<span class="na" title="' + naTitle + '">' + fileTxt + '</span>' +
        '<span class="nb"' + (hot ? ' style="color:' + l.color + '"' : '') + '>' + innerTxt + '</span>' +
        '<span class="gm">' + gm + '</span><span class="tx">' + tx + '</span>' + (mk ? fnpReal(mk, m.fnNo.get(mk.id)) : '') + '</div>');
    };
    const pushUnit = (u, idx) => {
      const oldLines = m.lines.slice(u.start - 1, u.end);
      const rows = u.lines.length ? diffLiveRows(oldLines, u.lines) : oldLines.map((text) => ({ text, mark: '' }));
      const color = liveColorOf(u);
      out.push(liveSegHead(u, idx, rows.length, color));
      rows.forEach((row, k) => {
        const lineNo = u.start + k;
        const srcIdx = Math.min(total - 1, u.start - 1 + Math.min(k, Math.max(0, u.end - u.start)));
        const marker = markerHtml(row.text, ext, m.blocks);
        const tx = marker || hl(row.text, ext);
        const isc = !marker && isCommentLine(row.text, ext) ? ' cmt' : '';
        const hit = q && row.text.indexOf(q) >= 0;
        if (hit) hits += 1;
        const markCls = row.mark === '+' ? ' add' : row.mark === '-' ? ' del' : '';
        out.push('<div class="ln hot live-unit' + markCls + isc + (hit ? ' findhit' : '') + '" data-i="' + srcIdx + '" data-unit="' + esc(u.unitId) + '" data-file="" data-inner="' + (k + 1) + '" style="--hot:' + esc(color) + '">' +
          '<span class="na" title="写单元内第 ' + (k + 1) + ' 行（原文件 L' + u.start + '–' + u.end + '）"></span>' +
          '<span class="nb" title="写单元内第 ' + (k + 1) + ' 行">' + (k + 1) + '</span>' +
          '<span class="gm">' + esc(row.mark || '') + '</span><span class="tx">' + tx + '</span></div>');
      });
    };
    const FOLD_MIN = 6;
    let i = 0;
    while (i < total) {
      const hit = unitAt.get(i);
      if (hit && i === hit.u.start - 1) {
        pushUnit(hit.u, hit.idx);
        i = hit.u.end;
        continue;
      }
      if (hit) { i += 1; continue; }
      if (units.length && !keep[i]) {
        let j = i;
        while (j < total && !keep[j] && !unitAt.has(j)) j += 1;
        const gap = j - i;
        const key = state.cur + '|' + i + '-' + j;
        if (gap >= FOLD_MIN) {
          if (!state.expandedGaps.has(key)) {
            out.push('<div class="ln-fold" data-fold="' + esc(key) + '" title="点击展开中间未改动行"><span>⋯ 中间 ' + gap + ' 行未改动 · 点击展开 ⋯</span></div>');
            i = j;
            continue;
          }
          while (i < j) {
            pushNormal(i);
            i += 1;
          }
          continue;
        }
      }
      pushNormal(i);
      i += 1;
    }
    box.innerHTML = out.join('');
    const fn = $('#findN');
    if (fn) fn.textContent = q ? hits + ' 处' : '';
  }

  function snapshotReal() {
    const doc = state.cur ? state.docs.get(state.cur) : null;
    if (!doc) return null;
    const m = modelReal(doc);
    return { lines: m.info.map((l) => ({ text: l.text, file: l.file, inner: l.inner, color: l.color, block: l.mk, label: l.label })) };
  }

  /* ── 编辑器 · 演示文档 ───────────────────────────── */

  function demoBlock(id) { return (SC.demo.BLOCKS || {})[id]; }

  function bidDemo(id) {
    const b = demoBlock(id);
    if (!b) return esc(id);
    return '<i class="bid" data-id="' + esc(id) + '">//' + esc(id) + '-' + b.v + '-<span class="cnt">' + b.c + '</span></i>';
  }

  function fnpDemo(id, fnNo) {
    return '<button class="fnp" data-fn="' + esc(fnNo) + '" data-id="' + esc(id) + '" title="修改功能 ' + esc(fnNo) + '">功能 ' + esc(fnNo) + '</button>';
  }

  function segStatDemo(s) {
    const a = SC.demo.AG[s.w];
    const who = a ? a.n : '';
    if (s.st === 'idle') return '未开始';
    if (s.st === 'writing') return '正在写 · ' + who + ' · 文件行 ' + (s.a || 1) + ' 起，内部从 1';
    if (s.st === 'done') return '已完成 · ' + who + ' · 等确认';
    return '已确认 · ' + who;
  }

  function segHeadDemo(id, anchor) {
    const SEGS = SC.demo.SEGS;
    const s = SEGS[id];
    if (!s) return '';
    if (anchor) s.a = anchor;
    const a = SC.demo.AG[s.w];
    const c = s.st === 'idle' ? 'var(--ink4)' : s.st === 'sealed' ? 'var(--green)' : s.st === 'done' ? 'var(--amber)' : (a ? a.c : 'var(--ink3)');
    const lamp = { writing: 'warn run', done: 'warn', sealed: 'done', idle: 'off' }[s.st] || 'off';
    return '<div class="seg-h ' + s.st + '" data-block="' + esc(s.b) + '" style="--c:' + c + '"><i class="bl ' + lamp + '"></i><span class="sid">' + esc(id) + '</span><b>' + esc(s.t) + '</b><span class="stat">' + esc(segStatDemo(s)) + '</span><span class="sp">' +
      (s.st === 'writing' ? '<span class="wbar"></span>' : '') + (s.st === 'sealed' ? ic('lock') : '') +
      '<button class="btn sm" data-start="' + esc(id) + '"' + (s.st === 'idle' ? '' : ' disabled') + '>开始写</button>' +
      '<button class="btn sm" data-done="' + esc(id) + '"' + (s.st === 'writing' ? '' : ' disabled') + '>标成完成</button></span></div>';
  }

  function demoRows() {
    const src = (SC.demo && SC.demo.LINES) || [];
    const out = [];
    let i = 0;
    while (i < src.length) {
      const L = src[i];
      const cls = L[1] || '';
      if (cls.indexOf('del') >= 0) {
        const dels = [];
        while (i < src.length && (src[i][1] || '').indexOf('del') >= 0) { dels.push(src[i]); i += 1; }
        const adds = [];
        while (i < src.length && (src[i][1] || '').indexOf('add') >= 0) { adds.push(src[i]); i += 1; }
        const n = Math.max(dels.length, adds.length);
        for (let k = 0; k < n; k += 1) {
          const base = dels[k] || adds[k];
          const add = adds[k];
          out.push({
            seg: base[0] || '',
            text: add ? add[2] : base[2],
            mark: add ? (dels[k] ? '~' : '+') : '−',
            fresh: !!(add && (add[1] || '').indexOf('fresh') >= 0),
            deny: (base[1] || '').indexOf('deny') >= 0 || !!(add && (add[1] || '').indexOf('deny') >= 0),
          });
        }
      } else {
        out.push({
          seg: L[0] || '',
          text: L[2] || '',
          mark: cls.indexOf('add') >= 0 ? '+' : cls.indexOf('mod') >= 0 ? '~' : '',
          fresh: cls.indexOf('fresh') >= 0,
          deny: cls.indexOf('deny') >= 0,
        });
        i += 1;
      }
    }
    return out;
  }

  function demoDocRows() {
    const base = demoRows();
    const SEGS = (SC.demo && SC.demo.SEGS) || {};
    const live = {};
    Object.keys(SEGS).forEach((k) => {
      const s = SEGS[k];
      if (!s || (s.st !== 'writing' && s.st !== 'done') || !Array.isArray(s.body) || !s.rangeLen || !s.rangeStart) return;
      live[s.rangeStart - 1] = { key: k, s };
    });
    const out = [];
    let i = 0;
    while (i < base.length) {
      const hit = live[i];
      if (hit) {
        const s = hit.s;
        for (let k = 0; k < s.body.length; k += 1) {
          out.push({
            seg: hit.key,
            text: s.body[k],
            mark: (s.marks && s.marks[k]) || '',
            deny: false,
            fresh: false,
          });
        }
        i += s.rangeLen;
        continue;
      }
      out.push(Object.assign({}, base[i]));
      i += 1;
    }
    return out;
  }

  function demoInfo() {
    const rows = demoDocRows();
    const SEGS = (SC.demo && SC.demo.SEGS) || {};
    const AG = (SC.demo && SC.demo.AG) || {};
    const BLOCKS = (SC.demo && SC.demo.BLOCKS) || {};
    const first = {};
    const info = [];
    let mainNo = 0;
    let curSeg = '';
    let curBlock = null;
    let innerNo = 0;
    rows.forEach((r, i) => {
      const s = r.seg ? SEGS[r.seg] : null;
      const marker = !!(r.seg && /^\s*\/\/#/.test(r.text || ''));
      let file = null;
      let inner = null;
      if (marker) {
        mainNo += 1;
        file = mainNo;
        curSeg = r.seg;
        curBlock = s || null;
        innerNo = 0;
      } else if (r.seg && r.seg === curSeg && curBlock) {
        innerNo += 1;
        inner = innerNo;
      } else {
        mainNo += 1;
        file = mainNo;
        curSeg = '';
        curBlock = null;
      }
      if (r.seg && first[r.seg] == null) first[r.seg] = i;
      const live = !!(inner != null && curBlock && (curBlock.st === 'writing' || curBlock.st === 'done'));
      const a = curBlock ? AG[curBlock.w] : null;
      const b = curBlock ? BLOCKS[curBlock.b] : null;
      const isFirst = r.seg && first[r.seg] === i;
      info.push(Object.assign({}, r, {
        file, inner, live,
        color: live && a ? a.c : '',
        block: isFirst && curBlock ? curBlock.b : '',
        label: isFirst && b ? curBlock.b + '-' + b.v + '-' + b.c : '',
      }));
    });
    return { rows: info, SEGS, AG, first };
  }

  function renderDemoEditor() {
    const box = $('#editor');
    if (!box || !SC.demo || !SC.demo.LINES) return;
    if (!SC.demo.FTABS || !SC.demo.FTABS.length) { box.innerHTML = ''; return; }
    if (state.round) { const snap = roundSnap(); if (snap) { renderRoundReplay(snap); return; } }
    const m = demoInfo();
    const SEGS = m.SEGS;
    const q = state.findQ.trim();
    let caretIdx = state.line >= 0 ? state.line : -1;
    if (caretIdx < 0) {
      const w = Object.keys(SEGS).find((k) => SEGS[k].st === 'writing');
      if (w && m.first[w] != null) caretIdx = m.first[w];
    }
    let hits = 0;
    const out = [];
    m.rows.forEach((l, i) => {
      const s = l.seg ? SEGS[l.seg] : null;
      if (l.seg && m.first[l.seg] === i) out.push(segHeadDemo(l.seg, i + 1));
      const mm = /^\s*\/\/#(\w+)/.exec(l.text);
      let tx = mm ? esc(l.text.replace(/\/\/#\w+/, '')) + bidDemo(mm[1]) : hl(l.text, 'rs');
      if (i === caretIdx) tx += '<span class="caret"></span>';
      const hit = q && l.text.indexOf(q) >= 0;
      if (hit) hits += 1;
      const isc = !mm && /^\s*\/\/(?!#)/.test(l.text) ? ' cmt' : '';
      const fnb = l.seg && m.first[l.seg] === i && s ? fnpDemo(s.b, s.fn) : '';
      const fileTxt = l.file == null ? '' : String(l.file);
      const innerTxt = l.inner == null ? '' : String(l.inner);
      const naTitle = l.file != null ? '主行第 ' + l.file + ' 行' : (l.inner != null ? '内部第 ' + l.inner + ' 行' : '');
      out.push('<div class="ln' + (l.live ? ' hot' : '') + (l.deny ? ' deny' : '') + isc + (hit ? ' findhit' : '') + (i === state.line ? ' cur' : '') + (l.fresh ? ' fresh' : '') + '" data-i="' + i + '" data-file="' + fileTxt + '" data-inner="' + innerTxt + '"' + (l.live ? ' style="--hot:' + l.color + '"' : '') + (l.deny ? ' title="人类可以看，AI禁读"' : '') + '>' +
        '<span class="na" title="' + naTitle + '">' + fileTxt + '</span>' +
        '<span class="nb"' + (l.live ? ' style="color:' + l.color + '"' : '') + '>' + innerTxt + '</span>' +
        '<span class="gm">' + esc(l.mark || '') + '</span><span class="tx">' + tx + '</span>' + fnb + '</div>');
    });
    box.innerHTML = out.join('');
    const fn = $('#findN');
    if (fn) fn.textContent = q ? hits + ' 处' : '';
  }

  function snapshotDemo() {
    const m = demoInfo();
    return { lines: m.rows.map((l) => ({ text: l.text, file: l.file, inner: l.inner, color: l.color, block: l.block, label: l.label })) };
  }

  function renderEditor() {
    if (state.edit) { renderEditEditor(); return; }
    const box = $('#editor');
    if (box) box.classList.remove('editing');
    if (DEMO()) renderDemoEditor();
    else renderRealEditor();
  }

  /* ── 用户编辑态：在编辑器里直接改正文，保存时按块生成新版本（旧版本保留） ── */

  function editAllowed() {
    if (!hasDoc() || state.round) return false;
    if (state.seam !== 'file') return false;
    if (DEMO() && state.tab === 'readme') return false;
    return true;
  }

  function currentEditText() {
    if (DEMO()) return demoInfo().rows.map((r) => String(r.text == null ? '' : r.text)).join('\n');
    const doc = state.cur ? state.docs.get(state.cur) : null;
    return doc ? String(doc.text == null ? '' : doc.text) : '';
  }

  function renderEditBanner() {
    const b = $('#editBanner');
    const ed = state.edit;
    if (!b || !ed) return;
    const ext = ed.external
      ? ' · 外部改动：' + (ed.external.by || '外部') + '（' + liveActionText(ed.external.action, '') + '），保存前请留意'
      : '';
    b.className = 'edit-banner' + (ed.external ? ' warn' : '');
    b.innerHTML = '<i></i><span>' + esc((ed.saving ? '正在保存 · ' : '用户编辑 · ') + ed.rel + (ed.dirty ? ' · 未保存' : ' · 未改动') + ext) + '</span><em>Ctrl+S 保存 · Esc 取消</em>';
  }

  function renderEditEditor() {
    const box = $('#editor');
    const ed = state.edit;
    if (!box || !ed) return;
    let ta = box.querySelector('#editorEdit');
    if (!ta || ta.dataset.rel !== ed.rel) {
      box.classList.add('editing');
      box.innerHTML = '<div class="edit-banner" id="editBanner"></div><textarea id="editorEdit" class="editor-edit" spellcheck="false" autocomplete="off" autocapitalize="off" wrap="off" aria-label="编辑当前文件"></textarea>';
      ta = box.querySelector('#editorEdit');
      ta.dataset.rel = ed.rel;
      ta.value = ed.text;
      ta.addEventListener('input', onEditInput);
      ta.addEventListener('keydown', onEditKeydown);
    } else {
      box.classList.add('editing');
      if (ta.value !== ed.text) ta.value = ed.text;
    }
    renderEditBanner();
  }

  function onEditInput(e) {
    const ed = state.edit;
    if (!ed) return;
    ed.text = String((e && e.target && e.target.value) != null ? e.target.value : '');
    ed.dirty = ed.text !== ed.original;
    renderEditBanner();
    updateDocButtons();
  }

  function onEditKeydown(e) {
    if (e.key !== 'Tab' || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    const ta = e.target;
    const s = ta.selectionStart;
    const t = ta.selectionEnd;
    ta.value = ta.value.slice(0, s) + '  ' + ta.value.slice(t);
    ta.selectionStart = ta.selectionEnd = s + 2;
    onEditInput({ target: ta });
  }

  function startEdit() {
    if (state.edit) { const cur = $('#editorEdit'); if (cur) cur.focus(); return; }
    if (!editAllowed()) return;
    if (!DEMO() && !api.available) { SC.toast('桌面桥不可用', 'x'); return; }
    const rel = state.cur || (DEMO() ? 'src/editor.rs' : '');
    if (!rel) return;
    const original = currentEditText();
    state.edit = { rel, original, text: original, dirty: false, saving: false, external: null, demo: DEMO() };
    state.lastOpen = null;
    updateDocButtons();
    renderEditor();
    const ta = $('#editorEdit');
    if (ta) {
      ta.focus();
      try { ta.setSelectionRange(0, 0); ta.scrollTop = 0; } catch (_) {}
    }
  }

  function afterEditEnded(rel, skipReopen) {
    const pend = state.pendingLive;
    if (pend) {
      state.pendingLive = null;
      clearTimeout(liveTimer);
      liveTimer = 0;
      // 编辑期间别的 Agent 改写了文件：结束编辑后同样自动展开右侧文档页，再载入它改的文件。
      autoOpenDocDrawer();
      scheduleLiveOpen(pend);
      return;
    }
    if (skipReopen) return;
    if (!DEMO() && rel && state.cur === rel) {
      reopen(rel, { keepDoc: true }).then(() => {
        if (state.drawer === 'doc') refreshDocData().catch(() => {});
      }).catch(() => {});
    }
  }

  async function saveEdit() {
    const ed = state.edit;
    if (!ed || ed.saving) return;
    const rel = ed.rel;
    const text = ed.text;
    const proj = activeProject();
    const pid = (proj && proj.id) || (DEMO() ? 'como' : undefined);
    ed.saving = true;
    updateDocButtons();
    renderEditBanner();
    let res;
    try {
      res = await api.wb('saveUserEdit', { project: pid, rel, text, oldText: ed.original });
      if (res && res.ok === false) throw Object.assign(new Error(res.error || res.message || '保存失败'), { code: res.code });
    } catch (err) {
      if (state.edit === ed) { ed.saving = false; updateDocButtons(); renderEditBanner(); }
      SC.toast('保存失败：' + (err && err.message ? err.message : String(err)), 'x');
      return;
    }
    if (state.edit !== ed) return;
    const changed = res && Array.isArray(res.changed) ? res.changed : [];
    const created = res && Array.isArray(res.created) ? res.created : [];
    const ids = changed.concat(created);
    state.edit = null;
    updateDocButtons();
    if (ids.length) autoOpenDocDrawer();
    SC.toast(ids.length ? '用户编辑已保存 · ' + ids.join('、') : '没有改动');
    if (DEMO()) {
      if (SC.sidebar && typeof SC.sidebar.noteEdit === 'function') {
        SC.sidebar.noteEdit({ rel, by: '用户', action: 'saveUserEdit', kind: '用户编辑', at: Date.now(), block: ids[0] || '' });
        if (typeof SC.sidebar.renderFiles === 'function') SC.sidebar.renderFiles();
      }
      renderAll();
      resetCursor();
      pulseBlock(ids[0] || '');
      if (state.drawer === 'doc') refreshDocData().catch(() => {});
    } else {
      await reopen(rel, { keepDoc: true });
      pulseBlock(ids[0] || '');
      if (state.drawer === 'doc') refreshDocData().catch(() => {});
    }
    afterEditEnded(rel, true);
  }

  function cancelEdit() {
    const ed = state.edit;
    if (!ed || ed.saving) return;
    const dirty = ed.dirty;
    const rel = ed.rel;
    state.edit = null;
    updateDocButtons();
    renderAll();
    resetCursor();
    if (dirty) SC.toast('已取消编辑');
    afterEditEnded(rel);
  }

  /* ── 上一轮记录 ─────────────────────────────────── */

  const ROUNDS_KEY = 'sansan-code-rounds';

  function loadRoundStore() {
    try {
      const raw = localStorage.getItem(ROUNDS_KEY);
      const d = raw ? JSON.parse(raw) : null;
      return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
    } catch (_) { return {}; }
  }

  function saveRoundStore() {
    try {
      let json = JSON.stringify(state.roundStore || {});
      while (json.length > 1500000) {
        let key = '';
        let at = Infinity;
        Object.keys(state.roundStore).forEach((k) => {
          const list = state.roundStore[k];
          if (!list || !list.length) return;
          const last = list[list.length - 1];
          if ((last.at || 0) < at) { at = last.at || 0; key = k; }
        });
        if (!key) break;
        state.roundStore[key].pop();
        if (!state.roundStore[key].length) delete state.roundStore[key];
        json = JSON.stringify(state.roundStore);
      }
      localStorage.setItem(ROUNDS_KEY, json);
    } catch (_) {}
  }

  function roundsKey() {
    if (DEMO()) {
      const info = demoTabInfo();
      return info ? (SC.demo.project ? SC.demo.project.name : 'demo') + ':' + info.label : '';
    }
    const p = activeProject();
    const doc = state.cur ? state.docs.get(state.cur) : null;
    return doc ? (p ? p.id : '') + ':' + doc.file : '';
  }

  function roundsFor() {
    const key = roundsKey();
    if (!key) return [];
    return (state.roundStore && state.roundStore[key]) || [];
  }

  function roundSnap() {
    if (!state.round) return null;
    return roundsFor().find((r) => r.index === state.round) || null;
  }

  function storeRound(snap) {
    if (!snap || !snap.lines || !snap.lines.length) return;
    const key = roundsKey();
    if (!key) return;
    if (!state.roundStore) state.roundStore = {};
    const list = state.roundStore[key] || (state.roundStore[key] = []);
    const index = list.length ? (list[0].index || 0) + 1 : 1;
    list.unshift({ index, at: Date.now(), lines: snap.lines });
    if (list.length > 20) list.length = 20;
    saveRoundStore();
  }

  function populateRoundPick() {
    const pick = $('#roundPick');
    if (!pick) return;
    const list = roundsFor();
    if (state.round && !list.some((r) => r.index === state.round)) state.round = 0;
    pick.innerHTML = '<option value="">当前</option>' + list.map((r) => '<option value="' + r.index + '">第 ' + r.index + ' 轮</option>').join('');
    pick.disabled = !list.length || !!state.edit;
    pick.value = state.round ? String(state.round) : '';
    pick.title = list.length ? '上一轮记录' : '暂无可回放的轮次';
  }

  function renderRoundReplay(snap) {
    const box = $('#editor');
    if (!box) return;
    let ext = '';
    if (DEMO()) { const info = demoTabInfo(); ext = info ? info.ext : ''; }
    else ext = extOf(state.cur);
    const synthetic = snap.lines.filter((l) => l.block).map((l) => {
      const p = String(l.label || '').split('-');
      return { id: l.block, ver: p[1] || '', mod: p[2] || '', label: l.label || l.block };
    });
    const q = state.findQ.trim();
    let hits = 0;
    box.innerHTML = snap.lines.map((l, i) => {
      const marker = markerHtml(l.text, ext, synthetic);
      const tx = marker || hl(l.text, ext);
      const hit = q && l.text.indexOf(q) >= 0;
      if (hit) hits += 1;
      const fileTxt = l.file == null ? '' : String(l.file);
      const innerTxt = l.inner == null ? '' : String(l.inner);
      return '<div class="ln ro' + (hit ? ' findhit' : '') + '" data-i="' + i + '" data-file="' + fileTxt + '" data-inner="' + innerTxt + '">' +
        '<span class="na" title="' + (l.file != null ? '主行第 ' + l.file + ' 行' : (l.inner != null ? '内部第 ' + l.inner + ' 行' : '')) + '">' + fileTxt + '</span>' +
        '<span class="nb"' + (l.color ? ' style="color:' + safeColor(l.color) + '"' : '') + '>' + innerTxt + '</span>' +
        '<span class="gm"></span><span class="tx">' + tx + '</span></div>';
    }).join('');
    const fn = $('#findN');
    if (fn) fn.textContent = q ? hits + ' 处' : '';
  }

  function renderHintRound(snap) {
    const h = $('#hint');
    if (!h) return;
    h.className = 'hintbar ro';
    h.innerHTML = ic('clock') + '<b>上一轮 R' + snap.index + '</b><span>· 只读</span><span class="mono" style="margin-left:auto">' + esc(SC.fmtStamp(new Date(snap.at).toISOString())) + '</span>';
  }

  /* ── 提示行 ─────────────────────────────────────── */

  function crumb() { return '<span class="crumb">' + ic('branch') + ' main</span>'; }

  function renderHintDemo() {
    const h = $('#hint');
    if (!h) return;
    h.className = 'hintbar';
    const SEGS = SC.demo.SEGS || {};
    const AG = SC.demo.AG || {};
    const keys = Object.keys(SEGS);
    const w = keys.filter((k) => SEGS[k].st === 'writing');
    const d = keys.filter((k) => SEGS[k].st === 'done');
    h.innerHTML = keys.map((k) => {
      const s = SEGS[k];
      const c = s.st === 'sealed' ? 'var(--green)' : s.st === 'done' ? 'var(--amber)' : s.st === 'idle' ? 'var(--ink4)' : (AG[s.w] ? AG[s.w].c : 'var(--ink3)');
      const who = s.st === 'idle' ? '—' : (AG[s.w] ? AG[s.w].n.split(' ')[0] : '');
      return '<span class="lane" style="--c:' + c + '"><i></i>' + esc(k) + ' ' + esc(who) + '</span>';
    }).join('') +
      '<span style="margin-left:auto">' + (w.length ? '<b>' + w.map((k) => esc(AG[SEGS[k].w] ? AG[SEGS[k].w].n : '') + ' · ' + esc(SEGS[k].b)).join('、') + '</b> 正在写' : '') +
      (d.length ? '<span style="color:var(--amber);margin-left:10px">' + d.length + ' 段等确认</span>' : '') + liveBadgeHtml() + '</span>' + crumb();
  }

  function renderHintReal() {
    const h = $('#hint');
    if (!h) return;
    h.className = 'hintbar';
    const doc = state.cur ? state.docs.get(state.cur) : null;
    if (!doc) { h.innerHTML = crumb(); return; }
    const blocks = (doc.blocks || []).slice().sort((a, b) => (a.line || 0) - (b.line || 0));
    const act = recentActivity(state.cur);
    const pend = blocks.filter((b) => b.status === 'pending');
    const lanes = blocks.map((b, i) => {
      const pending = b.status === 'pending';
      const last = topWriter(b);
      const who = pending ? (b.pendingBy || '') : last;
      const c = pending ? 'var(--amber)' : (last || b.mod) ? 'var(--green)' : 'var(--ink4)';
      return '<span class="lane" style="--c:' + c + '"><i></i>S' + i + ' ' + esc(who ? shortName(who) : '未写') + '</span>';
    }).join('');
    let right = '';
    if (act && act.by) {
      const hit = pend.find((b) => b.pendingBy === act.by);
      right += '<b>' + esc(act.by) + (hit ? ' · ' + esc(hit.id) : '') + ' 正在写</b>';
    }
    if (pend.length) right += '<span style="color:var(--amber);margin-left:10px">' + pend.length + ' 段等确认</span>';
    right += liveBadgeHtml();
    h.innerHTML = lanes + '<span style="margin-left:auto">' + right + '</span>' + crumb();
  }

  function renderHint() {
    if (state.round) {
      const snap = roundSnap();
      if (snap) { renderHintRound(snap); return; }
    }
    if (DEMO()) renderHintDemo();
    else renderHintReal();
    // 顶栏「待确」灯：由真实待确认段数驱动（此前是死灯）
    if (!DEMO()) SC.emit('pending', pendingCount());
    if (state.countHint) {
      const h = $('#hint');
      if (h) h.insertAdjacentHTML('beforeend', '<span class="count-hint">行数变化 · 待确认后重排</span>');
    }
  }

  /* ── 右侧抽屉：文档 / 工程文件 ───────────────────── */

  function syncDrawer() {
    const kind = state.drawer === 'doc' || state.drawer === 'files' ? state.drawer : '';
    try { if (localStorage.getItem(DRAWER_KEY) !== kind) localStorage.setItem(DRAWER_KEY, kind); } catch (_) {}
    const code = $('#codeArea');
    const doc = $('#docDrawer');
    const files = $('#filesDrawer');
    if (doc) {
      doc.classList.toggle('show', kind === 'doc');
      doc.setAttribute('aria-hidden', kind === 'doc' ? 'false' : 'true');
    }
    if (files) {
      files.classList.toggle('show', kind === 'files');
      files.setAttribute('aria-hidden', kind === 'files' ? 'false' : 'true');
    }
    if (code) code.classList.toggle('has-drawer', !!kind);
    if (kind === 'doc') renderDocPanel();
    const docoff = $('#v-dispatch')?.classList.contains('docoff');
    $$('#rail [data-rail]').forEach((b) => {
      const k = b.dataset.rail;
      let on = false;
      if (k === 'doc') on = kind === 'doc';
      else if (k === 'file') on = kind === 'files';
      else if (k === 'form' || k === 'ledger') on = state.seam === k && !docoff && !kind;
      b.classList.toggle('on', on);
      if (k === 'doc' || k === 'file') {
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
        b.setAttribute('aria-expanded', on ? 'true' : 'false');
      }
    });
  }

  function toggleDrawer(kind) {
    state.drawer = state.drawer === kind ? '' : kind;
    if (kind === 'files') {
      clearDocSelection();
      const view = $('#v-dispatch');
      if (view) view.classList.remove('docoff');
      state.seam = 'file';
      state.tab = DEMO() ? state.tab : state.cur;
      renderAll();
      return;
    }
    if (kind === 'doc') {
      const view = $('#v-dispatch');
      // 之前用文档头「收起」隐藏了整个代码区（docoff）：再点右侧「文档」轨键时必须恢复代码区，否则抽屉和编辑器都不显示。
      if (view && view.classList.contains('docoff')) view.classList.remove('docoff');
      if (state.drawer !== 'doc') clearDocSelection();
    }
    renderSeam();
    if (kind === 'doc' && state.drawer === 'doc') refreshDocData().catch(() => {});
  }

  /**
   * 有文件写入/改写时，默认展开右侧「文档」页显示并行改动。
   * opts.live=true（其它 Agent / 盘外写入）时，若当前停在某个代码块的版本面板，则切回默认的「并行改动」列表。
   */
  function autoOpenDocDrawer(opts) {
    const live = !!(opts && opts.live);
    const view = $('#v-dispatch');
    if (view && view.classList.contains('docoff')) view.classList.remove('docoff');
    if (live && state.docBlock) clearDocSelection();
    const changed = state.drawer !== 'doc';
    const seamChanged = state.seam !== 'file';
    state.drawer = 'doc';
    if (seamChanged) {
      state.seam = 'file';
      state.tab = DEMO() ? state.tab : state.cur;
    }
    if (changed || seamChanged) renderAll();
    else {
      renderSeam();
      if (live && !state.docBlock) {
        renderDocPanel();
        if (SC.sidebar && typeof SC.sidebar.renderDocDrawer === 'function') SC.sidebar.renderDocDrawer();
      }
    }
    refreshDocData().catch(() => {});
  }

  /* ── 竖排标签 / 表单 / 对账 / 功能轨 ─────────────── */

  function seamTabs() {
    if (state.seam === 'file') {
      if (DEMO()) return ((SC.demo && SC.demo.FTABS) || []).map((t) => ({ id: t[0], label: t[1], agent: t[2] || '' }));
      return Array.from(state.docs.keys()).map((rel) => ({ id: rel, label: /^readme/i.test(basename(rel)) ? 'README' : basename(rel), agent: '' }));
    }
    const list = (DEMO() && SC.demo.SEAMS ? SC.demo.SEAMS[state.seam] : null) || SEAM_DEF[state.seam] || [];
    return list.map((t) => ({ id: t[0], label: t[1], agent: '' }));
  }

  function activeTabId() {
    if (state.seam === 'file') return DEMO() ? state.tab : state.cur;
    return state.tab;
  }

  function normalizeTab() {
    if (state.seam === 'file') {
      if (DEMO() && SC.demo && SC.demo.FTABS && !SC.demo.FTABS.some((t) => t[0] === state.tab)) state.tab = SC.demo.FTABS[0] ? SC.demo.FTABS[0][0] : '';
      return;
    }
    const list = (DEMO() && SC.demo.SEAMS ? SC.demo.SEAMS[state.seam] : null) || SEAM_DEF[state.seam] || [];
    if (!list.some((t) => t[0] === state.tab)) state.tab = list[0] ? list[0][0] : '';
  }

  function renderSeam() {
    const seam = $('#seam');
    if (!seam) return;
    normalizeTab();
    const tabs = seamTabs();
    const active = activeTabId();
    seam.innerHTML = tabs.map((t) => {
      const a = t.agent ? agentByKey(t.agent) : null;
      return '<button class="vtab' + (t.id === active ? ' on' : '') + (a ? ' writing' : '') + '" data-tab="' + esc(t.id) + '"' + (a ? ' style="--ac:' + a.color + '"' : '') + '>' + esc(t.label) + '</button>';
    }).join('');
    syncDrawer();
    fitThreadToDrawer();
    const altMode = state.seam !== 'file' || (DEMO() && state.tab === 'readme');
    const ed = $('#editor');
    if (ed) ed.style.display = altMode ? 'none' : '';
    const alt = $('#alt');
    if (alt) alt.classList.toggle('show', altMode);
    if (altMode) renderAlt();
  }

  function frow(label, value) { return '<div class="frow"><span>' + esc(label) + '</span><span>' + esc(value) + '</span></div>'; }

  /* ── 常驻表单（roles 插件真实数据）：需求行 / 规矩 / 注入状态 / 项目进度 ── */
  const stCache = { data: null, at: 0 };
  const KIND_LABEL = { file: '文件', note: '说明', rule: '规矩', action: '动作' };

  async function loadSansanState(force) {
    if (DEMO() || !SC.api.available) return null;
    if (!force && stCache.data && Date.now() - stCache.at < 4000) return stCache.data;
    try {
      const st = await SC.api.rpc('sansan.state', {}, { timeoutMs: 15000 });
      if (st && st.forms) {
        stCache.data = st;
        stCache.at = Date.now();
      }
    } catch (_) {
      /* 网关未就绪时保留上一次数据 */
    }
    return stCache.data;
  }

  function projectProgress() {
    let total = 0;
    let done = 0;
    state.docs.forEach((d) => {
      (d.blocks || []).forEach((b) => {
        total += 1;
        if (b.status !== 'pending') done += 1;
      });
    });
    return { total, done, pct: total ? Math.round((done / total) * 100) : 0 };
  }

  function progressHtml() {
    const p = projectProgress();
    return '<div class="fm-prog" title="已确认段 / 全部段">' +
      '<div class="fp-bar"><i style="width:' + p.pct + '%"></i></div>' +
      '<span class="fp-tx mono">' + p.done + '/' + p.total + ' 段 · ' + p.pct + '%</span></div>';
  }

  function injectHtml(forms) {
    const log = (forms && forms.injectLog) || [];
    const last = log[log.length - 1];
    if (!last) return '';
    const at = last.at || last.time || '';
    const label = { task_start: '任务开始', form_change: '表单变更', drift: '简报漂移', compact: '压缩后', explicit: '手动' }[last.reason] || last.reason || '注入';
    const when = at ? SC.fmtTime(new Date(at).toISOString ? new Date(at).toISOString() : at) : '';
    return '<div class="fm-inject mono" title="上下文注入：常驻表单按事件发给 AI，不每回合重复">上次注入 · ' + esc(label) + (when ? ' · ' + esc(when) : '') + '</div>';
  }

  function formRowsHtml(form, key) {
    const rows = (form && form.rows) || [];
    if (!rows.length) return '<div class="fm-empty">暂无行</div>';
    return rows.map((r, i) => {
      const id = r.id || String(i);
      const k = KIND_LABEL[r.kind] ? r.kind : 'note';
      return '<div class="fm-row" data-form="' + esc(key) + '" data-row="' + esc(id) + '">' +
        '<span class="fm-kind k-' + esc(k) + '">' + esc(KIND_LABEL[k] || k) + '</span>' +
        '<span class="fm-tx" data-fedit="1" title="点击编辑">' + esc(r.text || '') + '</span>' +
        '<button type="button" class="fm-x" data-fdel="1" title="删除该行" aria-label="删除该行">×</button></div>';
    }).join('');
  }

  function addRowHtml(key) {
    return '<div class="fm-add"><input data-fadd="' + esc(key) + '" maxlength="400" placeholder="新增一行（回车）" /></div>';
  }

  async function formsAction(fn) {
    try {
      const r = await fn();
      stCache.data = null;
      stCache.at = 0;
      const st = await loadSansanState(true);
      if (st) state._formHash = st.forms && st.forms.hash;
      renderAlt();
      return r;
    } catch (err) {
      SC.toast('表单操作失败：' + ((err && err.message) || err));
      return null;
    }
  }

  function formMust() {
    if (DEMO()) return '<h3>必读</h3>' + frow('身份', '本机用户') + frow('要求', '非必要不注释；界面不放说明文字') + frow('守恒', '并行写入保持文件总行数不变');
    const st = stCache.data;
    const f1 = (st && st.forms && st.forms.form1) || null;
    const n = f1 ? ((f1.rows || []).length) : 0;
    return '<h3>必读<span class="cnt">' + n + ' 行</span><span class="sp"><button type="button" class="ib" data-frefresh="1" title="刷新表单">' + SC.ic('restore', 'i s') + '</button></span></h3>' +
      progressHtml() + injectHtml(st && st.forms) +
      (f1 ? formRowsHtml(f1, 'form1') : '<div class="fm-empty">网关未就绪</div>') +
      addRowHtml('form1');
  }

  function formRule() {
    if (DEMO()) return '<h3>规矩</h3>' + frow('标号', '分类 + 序号 - 版本 - 次数') + frow('确认', '有待定修改时才能确认；确认后次数 +1') + frow('归档', '.sansan-archive') + frow('红线', 'runtime 不改动 · 不 commit / push');
    const st = stCache.data;
    const f2 = (st && st.forms && st.forms.form2) || null;
    const n = f2 ? ((f2.rows || []).length) : 0;
    const extras = (st && st.forms && st.forms.extras) || [];
    let html = '<h3>规矩<span class="cnt">' + n + ' 行</span><span class="sp"><button type="button" class="ib" data-frefresh="1" title="刷新表单">' + SC.ic('restore', 'i s') + '</button></span></h3>' +
      progressHtml() + injectHtml(st && st.forms) +
      (f2 ? formRowsHtml(f2, 'form2') : '<div class="fm-empty">网关未就绪</div>') +
      addRowHtml('form2');
    extras.forEach((x) => {
      if (!x || !x.title) return;
      html += '<h3>' + esc(x.title) + '<span class="cnt">' + ((x.rows || []).length) + ' 行</span></h3>' + formRowsHtml(x, x.id);
    });
    return html;
  }

  function ledgerNeed() {
    if (DEMO()) return '<h3>需求</h3>' + frow('原话', '多选时的编辑行为和单选保持一致，视图跟随更新') + frow('认领', 'S1 Nova · S2 Grok Bot · S3 Orbit');
    const d = state.cur ? state.docs.get(state.cur) : null;
    const p = activeProject();
    return '<h3>需求</h3>' + frow('文件', d ? d.file : '未打开') + frow('待确认', pendingCount() + ' 段') + frow('分类', p ? p.cat : '--');
  }

  function ledgerResult() {
    if (DEMO()) return '<h3>结果</h3><div class="cols"><div class="want">要：多选与单选一致</div><div class="gave">给：AA012 统一路径 +4 −3</div><div class="want">要：视图跟随</div><div class="gave">给：ensure_selection_visible</div></div>';
    const d = state.cur ? state.docs.get(state.cur) : null;
    const blocks = d ? d.blocks || [] : [];
    const ok = blocks.filter((b) => b.status !== 'pending').length;
    return '<h3>结果</h3><div class="cols"><div class="want">已确认</div><div class="gave">' + ok + ' 段</div><div class="want">待确认</div><div class="gave">' + (blocks.length - ok) + ' 段</div><div class="want">最近确认</div><div class="gave">' + esc(state.lastConfirmed.join(' · ') || '--') + '</div></div>';
  }

  function renderAlt() {
    const box = $('#alt');
    if (!box) return;
    if (DEMO() && state.seam === 'file' && state.tab === 'readme') { box.innerHTML = '<h3>README.md</h3>' + frow('como', '多选编辑器 · Rust'); return; }
    if (state.seam === 'form') box.innerHTML = state.tab === 'rule' ? formRule() : formMust();
    else if (state.seam === 'ledger') box.innerHTML = state.tab === 'result' ? ledgerResult() : ledgerNeed();
    else { box.innerHTML = ''; return; }
    bindAltBox(box);
    // 表单 / 对账页签：拉一次真实数据，哈希变了再重绘（不每帧请求）
    if (!DEMO() && SC.api.available && (state.seam === 'form' || state.seam === 'ledger')) {
      loadSansanState().then((st) => {
        if (!st || !box.isConnected) return;
        const hash = (st.forms && st.forms.hash) || '';
        if (hash !== state._formHash) {
          state._formHash = hash;
          renderAlt();
        }
      });
    }
  }

  function bindAltBox(box) {
    if (box._altBound) return;
    box._altBound = true;
    box.addEventListener('click', async (e) => {
      const del = e.target.closest('[data-fdel]');
      if (del) {
        const row = del.closest('.fm-row');
        if (row && row.dataset.form && row.dataset.row) {
          await formsAction(() => SC.api.rpc('sansan.removeRow', { form: row.dataset.form, id: row.dataset.row }));
        }
        return;
      }
      const rf = e.target.closest('[data-frefresh]');
      if (rf) {
        const st = await loadSansanState(true);
        state._formHash = (st && st.forms && st.forms.hash) || '';
        renderAlt();
        return;
      }
      const tx = e.target.closest('[data-fedit]');
      if (tx && !tx.querySelector('input')) startRowEdit(tx);
    });
    box.addEventListener('keydown', async (e) => {
      const inp = e.target.closest('[data-fadd]');
      if (!inp || e.key !== 'Enter') return;
      e.preventDefault();
      const text = inp.value.trim();
      if (!text) return;
      const key = inp.dataset.fadd;
      const kind = key === 'form2' ? 'rule' : 'note';
      await formsAction(() => SC.api.rpc('sansan.appendRow', { form: key, kind, text }));
    });
  }

  function startRowEdit(span) {
    const row = span.closest('.fm-row');
    if (!row) return;
    const key = row.dataset.form;
    const id = row.dataset.row;
    const old = span.textContent;
    const inp = document.createElement('input');
    inp.className = 'fm-inp';
    inp.value = old;
    inp.maxLength = 400;
    span.replaceWith(inp);
    inp.focus();
    try { inp.setSelectionRange(inp.value.length, inp.value.length); } catch (_) { /* ignore */ }
    let done = false;
    const commit = async (save) => {
      if (done) return;
      done = true;
      const val = inp.value.trim();
      if (save && val && val !== old) {
        const st = await loadSansanState(true);
        const forms = st && st.forms;
        if (forms && (key === 'form1' || key === 'form2') && forms[key]) {
          const rows = ((forms[key].rows) || []).map((r) => (r.id === id ? { id: r.id, kind: r.kind, text: val } : r));
          await formsAction(() => SC.api.rpc('sansan.saveForms', { [key]: { rows } }));
          return;
        }
        if (forms && Array.isArray(forms.extras)) {
          const extras = forms.extras.map((x) => (x && x.id === key
            ? { ...x, rows: ((x.rows) || []).map((r) => (r.id === id ? { id: r.id, kind: r.kind, text: val } : r)) }
            : x));
          await formsAction(() => SC.api.rpc('sansan.saveForms', { extras }));
          return;
        }
      }
      renderAlt();
    };
    inp.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') { ev.preventDefault(); commit(true); }
      else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); commit(false); }
    });
    inp.addEventListener('blur', () => commit(true));
  }

  /* ── 注释弹层 ───────────────────────────────────── */

  function noteMeta(k) {
    const d = NOTE_DEF.find((x) => x[0] === k) || NOTE_DEF[0];
    return { l: d[1], c: d[2] };
  }

  function ensureNotes() {
    if (DEMO() || state.notesLoaded) return;
    const ui = (SC.store.wb && SC.store.wb.ui) || {};
    const saved = ui.code && ui.code.notes ? ui.code.notes : {};
    state.notes = {};
    NOTE_DEF.forEach(([k]) => {
      const s = saved[k] || {};
      state.notes[k] = { ai: s.ai !== false, t: typeof s.text === 'string' ? s.text : typeof s.t === 'string' ? s.t : '' };
    });
    state.notesLoaded = true;
  }

  function noteOf(k) {
    const meta = noteMeta(k);
    if (DEMO()) {
      const n = (SC.demo.NOTES || {})[k] || {};
      return { l: n.l || meta.l, c: n.c || meta.c, t: n.t || '', ai: n.ai !== 0 && n.ai !== false };
    }
    ensureNotes();
    const n = state.notes[k] || { t: '', ai: true };
    return { l: meta.l, c: meta.c, t: n.t, ai: n.ai };
  }

  const saveNotes = SC.debounce(function () {
    if (DEMO() || !state.notes) return;
    const notes = {};
    NOTE_DEF.forEach(([k]) => { notes[k] = { ai: !!state.notes[k].ai, text: state.notes[k].t || '' }; });
    api.wbSafe('setUi', { patch: { code: { notes } } }).then((ui) => {
      if (ui && SC.store.wb) SC.store.wb.ui = ui;
    });
  }, 450);

  function setNoteText(k, t) {
    if (DEMO()) { if (SC.demo.NOTES && SC.demo.NOTES[k]) SC.demo.NOTES[k].t = t; return; }
    ensureNotes();
    state.notes[k].t = t;
    saveNotes();
  }

  function setNoteAi(k, ai) {
    if (DEMO()) { if (SC.demo.NOTES && SC.demo.NOTES[k]) SC.demo.NOTES[k].ai = ai ? 1 : 0; return; }
    ensureNotes();
    state.notes[k].ai = !!ai;
    saveNotes();
  }

  function renderNote() {
    const tabs = $('#noteTabs');
    const box = $('#noteBox');
    if (!tabs || !box) return;
    const tab = state.noteTab;
    const note = noteOf(tab);
    tabs.innerHTML = NOTE_DEF.map(([k, l]) => '<button class="ntab' + (k === tab ? ' on' : '') + '" data-nt="' + k + '" style="--c:' + noteMeta(k).c + '">' + esc(l) + '</button>').join('') +
      '<span class="nai">AI<button class="toggle' + (note.ai ? ' on' : '') + '" id="noteAi" title="' + (note.ai ? '允许 AI 读取' : '禁止 AI 读取') + '"></button></span>';
    box.style.setProperty('--c', note.c);
    box.className = 'nsheet' + (note.ai ? '' : ' stamp');
    if (document.activeElement !== box && box.innerText !== String(note.t || '')) box.innerText = String(note.t || '');
  }

  function closeNote() {
    state.noteOpen = false;
    $('#notePop')?.classList.remove('show');
    $('#noteBtn')?.classList.remove('on');
  }

  /* ── 活动流 ─────────────────────────────────────── */

  function evHtml(e, isNew) {
    const diff = String(e.diff || '');
    let d;
    if (/^[+\-−]/.test(diff)) {
      d = diff.split(/\s+/).map((x) => (x[0] === '+' ? '<span class="plus">' + esc(x) + '</span>' : x[0] === '-' || x[0] === '−' ? '<span class="minus">' + esc(x) + '</span>' : esc(x))).join(' ');
    } else d = esc(diff);
    return '<div class="ev' + (isNew ? ' new' : '') + '" style="--c:' + safeColor(e.color) + '"><span class="t">' + esc(e.time || '') + '</span><span class="a">' + esc(e.agent || '') + '</span><span class="p">' + esc(e.path || '') + '</span><span class="d">' + d + '</span><span class="b"><i style="width:' + SC.clamp(e.pct == null ? 100 : e.pct, 0, 100) + '%"></i></span></div>';
  }

  function renderStream(mark) {
    const box = $('#stream');
    if (!box) return;
    box.innerHTML = state.events.map((e, i) => evHtml(e, !!mark && i === 0)).join('');
  }

  function pushStream(e) {
    state.events.unshift(e);
    if (state.events.length > 12) state.events.length = 12;
    renderStream(true);
  }

  function initStream() {
    state.events = [];
    if (DEMO() && SC.demo.EVENTS) {
      const AG = SC.demo.AG || {};
      state.events = SC.demo.EVENTS.map(([t, k, path, diff, pct]) => ({ time: t, agent: AG[k] ? AG[k].n : k, color: AG[k] ? AG[k].c : 'var(--ink3)', path, diff, pct }));
    }
    renderStream(false);
  }

  function pushWbEvent(ev) {
    const a = agentByName(ev.by || '');
    const act = String(ev.action || ev.event || '');
    let diff = ev.by ? '~' : '';
    if (act === 'add' || act === 'addBlock') diff = '+';
    else if (act === 'unlink') diff = '−';
    else if (act === 'saveUserEdit') diff = '用户编辑';
    else if (act === 'write_patch') diff = '改块';
    else if (act === 'confirm') diff = '确认';
    else if (act === 'applyVersion' || act === 'restore' || act === 'bumpVersion') diff = '版本';
    else if (act === 'write') diff = '写文件';
    else if (act === 'propose' || act === 'proposeVersion') diff = '提案';
    else if (act === 'autoTag') diff = '自动标记';
    if (ev.added != null || ev.removed != null) diff = (diff || '改') + ' +' + (Number(ev.added) || 0) + ' −' + (Number(ev.removed) || 0);
    pushStream({ time: clock(ev.at || Date.now()), agent: ev.by || '外部', color: a.color, path: ev.rel || '', diff, pct: ev.by ? 65 : 100 });
  }

  /* ── 打开文档 ───────────────────────────────────── */

  // 文档一律在主编辑区打开：若代码区被「文档」键收起、或当前不在调度页，先恢复到可见状态。
  function revealDocArea() {
    const view = $('#v-dispatch');
    if (view) view.classList.remove('docoff');
    if (SC.shell && SC.shell.view !== 'dispatch') SC.shell.go('dispatch');
  }

  function openDemo(rel) {
    if (!SC.demo || !SC.demo.FTABS) return;
    const name = basename(rel);
    let tab = SC.demo.FTABS.find((t) => t[1] === name || t[1] === name.replace(/\.md$/i, ''));
    if (/^readme/i.test(name)) {
      if (!SC.demo.FTABS.some((t) => t[0] === 'readme')) SC.demo.FTABS.unshift(['readme', 'README', '']);
      tab = SC.demo.FTABS.find((t) => t[0] === 'readme');
    }
    if (!tab) {
      const id = name.replace(/[^\w.-]+/g, '-').toLowerCase() || 'file';
      tab = [id, name, ''];
      SC.demo.FTABS.push(tab);
    }
    state.tab = tab[0];
    state.cur = rel;
    clearDocSelection();
    state.seam = 'file';
    state.line = -1;
    state.round = 0;
    state.countHint = false;
    revealDocArea();
    renderAll();
    resetCursor();
  }

  async function openDoc(rel, opts) {
    if (!rel) return;
    if (state.edit) { SC.toast('正在编辑，请先保存或取消（Esc）'); return; }
    if (DEMO()) { openDemo(rel); return; }
    if (!api.available) { SC.toast('桌面桥不可用'); return; }
    const force = !!(opts && opts.force);
    const now = Date.now();
    if (!force && state.lastOpen && state.lastOpen.rel === rel && now - state.lastOpen.at < 200) return;
    state.lastOpen = { rel, at: now };
    const seq = ++state.openSeq;
    let res;
    try {
      res = await api.wb('read', { rel });
    } catch (err) {
      SC.toast('打开失败：' + (err && err.message ? err.message : String(err)));
      return;
    }
    if (seq !== state.openSeq) return;
    const key = res.file || rel;
    state.docs.set(key, res);
    state.cur = key;
    state.line = -1;
    state.round = 0;
    state.countHint = false;
    state.seam = 'file';
    state.tab = key;
    if (!(opts && opts.keepDoc)) clearDocSelection();
    if (res.fixes && res.fixes.length) SC.toast(res.fixes.map((f) => f.from + ' → ' + f.to).join('  '));
    revealDocArea();
    renderAll();
    resetCursor();
  }

  function reopen(rel, opts) { return openDoc(rel, Object.assign({ force: true }, opts || {})); }

  function scheduleRender() {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(() => renderAll(), 180);
  }

  function scheduleLiveRead(force) {
    if (force) {
      clearTimeout(reopenTimer);
      reopenTimer = setTimeout(() => { reopenTimer = 0; liveRead(true); }, 80);
      return;
    }
    if (reopenTimer) return;
    reopenTimer = setTimeout(() => { reopenTimer = 0; liveRead(); }, 500);
  }

  async function liveRead(force) {
    if (DEMO() || !state.cur || state.round || state.edit) return;
    const rel = state.cur;
    const cur = state.docs.get(rel);
    if (!cur) return;
    let res;
    try { res = await api.wb('read', { rel }); } catch (_) { return; }
    if (state.cur !== rel || state.round || state.edit) return;
    const oldN = String(cur.text == null ? '' : cur.text).split(/\r?\n/).length;
    const newN = String(res.text == null ? '' : res.text).split(/\r?\n/).length;
    const countChanged = oldN !== newN;
    if (countChanged && !force) { state.countHint = true; renderHint(); return; }
    state.countHint = countChanged;
    const ed = $('#editor');
    const top = ed ? ed.scrollTop : 0;
    const left = ed ? ed.scrollLeft : 0;
    state.docs.set(rel, res);
    renderAll();
    if (ed) { ed.scrollTop = top; ed.scrollLeft = left; }
  }

  /* ── 实时联动：AI / 协作 / 外部写入自动打开目标文件、刷新块并高亮 ── */

  function pulseBlock(id) {
    const key = String(id || '').trim();
    if (!key) return;
    const safe = key.replace(/[^\w-]/g, '');
    if (!safe) return;
    let hit = null;
    $$('#editor .bid').forEach((el) => { if (el.dataset.id === safe) hit = hit || el; });
    const seg = $$('#editor .seg-h').filter((el) => el.dataset.block === safe);
    const targets = (hit ? [hit, hit.closest('.ln') || hit] : []).concat(seg);
    targets.forEach((el) => {
      if (!el) return;
      el.classList.remove('pulse');
      void el.offsetWidth;
      el.classList.add('pulse');
      if (hit && el === hit.closest('.ln')) { try { el.scrollIntoView({ block: 'nearest' }); } catch (_) {} }
      setTimeout(() => el.classList.remove('pulse'), 1600);
    });
  }

  function flashDoc() {
    const area = $('#codeArea');
    if (area) {
      area.classList.remove('live-flash');
      void area.offsetWidth;
      area.classList.add('live-flash');
      setTimeout(() => area.classList.remove('live-flash'), 1100);
    }
    const dn = $('#docName');
    if (dn) {
      dn.classList.remove('live-pulse');
      void dn.offsetWidth;
      dn.classList.add('live-pulse');
      setTimeout(() => dn.classList.remove('live-pulse'), 1100);
    }
  }

  function liveBadgeHtml() {
    if (state.edit) {
      const ext = state.edit.external;
      return '<span class="live-badge edit" id="liveBadge"><i></i>编辑中 · ' + esc(basename(state.edit.rel)) + (ext ? ' · 外部改动：' + esc(ext.by || '外部') : '') + '</span>';
    }
    const ch = state.lastChange;
    if (!ch || Date.now() - (ch.at || 0) > 12000) return '';
    const a = agentByName(ch.by || '');
    const ok = ch.ok !== false;
    return '<span class="live-badge" id="liveBadge" style="--c:' + esc(ok ? a.color : 'var(--coral)') + '"><i></i>' + esc(shortName(ch.by || '外部')) + ' · ' + esc(ok ? liveActionText(ch.action, ch.kind) : '写入失败') + ' ' + esc(basename(ch.rel || '')) + (ch.block ? ' · ' + esc(ch.block) : '') + '</span>';
  }

  function scheduleLiveOpen(ev) {
    if (!ev || !ev.rel) return;
    const cur = state.pendingLive;
    if (!cur || (Number(ev.at) || 0) >= (Number(cur.at) || 0)) state.pendingLive = ev;
    clearTimeout(liveTimer);
    liveTimer = setTimeout(() => { liveTimer = 0; flushLiveOpen(); }, 140);
  }

  async function flushLiveOpen() {
    const ev = state.pendingLive;
    if (!ev) return;
    if (state.edit) return;
    state.pendingLive = null;
    const rel = ev.rel;
    state.round = 0;
    state.countHint = false;
    if (DEMO()) {
      openDemo(rel);
      state.lastOpen = null;
      pulseBlock(ev.block);
      flashDoc();
      return;
    }
    try {
      if (rel !== state.cur) {
        await openDoc(rel, { force: true });
        if (state.edit) { if (!state.pendingLive) state.pendingLive = ev; return; }
      } else {
        await liveRead(true);
        if (state.drawer === 'doc') refreshDocData().catch(() => {});
      }
    } catch (_) {}
    if (state.cur === rel) {
      pulseBlock(ev.block);
      flashDoc();
      scrollToLiveUnit(rel, ev.unitId || ev.unit_id || ev.block);
    }
  }

  function markLiveChange(ev) {
    if (!ev || !ev.rel || isArchiveRel(ev.rel)) return;
    const norm = Object.assign({ at: Date.now(), ok: true }, ev);
    // 自己保存触发的 wb 事件不算「外部改动」，避免把正在编辑的用户误报为冲突
    if (state.edit && state.edit.saving && state.edit.rel === norm.rel && norm.by === '用户') return;
    // 记住最近一次「有署名的 Agent 改动」：随后文件监听器发出的无署名外部事件不覆盖作者与块高亮。
    if (norm.by && norm.by !== '外部') state.lastAttr = { rel: norm.rel, by: norm.by, at: Date.now() };
    state.lastChange = norm;
    renderHint();
    if (state.edit) {
      if (norm.rel === state.edit.rel) {
        if (norm.ok) state.edit.external = { by: norm.by || '外部', action: norm.action || '', at: Date.now() };
        renderEditBanner();
        renderHint();
      } else if (norm.ok && norm.by) {
        if (!state.pendingLive || state.pendingLive.rel !== norm.rel) SC.toast(norm.by + ' 正在改 ' + basename(norm.rel) + '，保存或取消后查看');
        state.pendingLive = norm;
      }
      return;
    }
    if (!norm.ok) return;
    autoOpenDocDrawer({ live: true });
    if (norm.auto === false) { if (norm.rel === state.cur) scheduleLiveRead(true); return; }
    scheduleLiveOpen(norm);
  }

  /** 当前窗口用户操作（保存编辑 / 切版本 / 升版本）产生的 wb 回声：界面方法自己已处理刷新与提示。 */
  function isOwnUiEcho(ev) {
    if (!ev || ev.by !== '用户') return false;
    const act = String(ev.action || '');
    return act === 'saveUserEdit' || act === 'applyVersion' || act === 'bumpVersion';
  }

  function pushCollabEvent(ev, rel, by) {
    const a = agentByName(by || '');
    const ok = ev.ok !== false;
    let diff = ok ? liveActionText(ev.action, '') : '✕ ' + (ev.status || ev.code || '失败');
    if (ok && ev.lineDelta != null && Number(ev.lineDelta) !== 0) diff += ' Δ' + (Number(ev.lineDelta) > 0 ? '+' : '') + ev.lineDelta;
    pushStream({ time: clock(Date.now()), agent: by || '外部 AI', color: ok ? a.color : 'var(--coral)', path: rel || ev.file || '', diff, pct: ok ? 100 : 40 });
  }

  function handleCollabEvent(ev) {
    if (!ev || ev.type !== 'collab') return;
    const root = activeRoot();
    if (ev.root && root && normPath(ev.root) !== normPath(root)) return;
    let rel = String(ev.rel || '').replace(/\\/g, '/');
    if (!rel && ev.file) {
      const r = normPath(ev.root || root);
      const f = normPath(ev.file);
      if (r && f.indexOf(r + '/') === 0) rel = String(ev.file).replace(/\\/g, '/').slice(r.length + 1);
    }
    if (!rel || isArchiveRel(rel)) return;
    const by = ev.agentName || ev.agentId || '外部 AI';
    const ok = ev.ok !== false;
    if (ok || Array.isArray(ev.units)) updateLiveUnits(ev, rel);
    pushCollabEvent(ev, rel, by);
    markLiveChange({ rel, by, action: ev.action || 'collab', kind: 'AI协作', block: ev.unit_id || '', unitId: ev.unit_id || '', ok, status: ev.status, code: ev.code, delta: ev.lineDelta });
    if (!ok) {
      const code = ev.code || (ev.status ? 'HTTP ' + ev.status : '失败');
      SC.toast('协作写入失败：' + by + ' · ' + basename(rel) + ' · ' + code, 'x');
    }
  }

  /* ── 文档版本面板（行模块资料库 → 主行 / 内部行版本流）──────── */

  async function wbCall(op, args) {
    if (DEMO()) return SC.demo.wb(op, args || {});
    return api.wb(op, args || {});
  }

  function clearDocSelection() {
    state.docBlock = '';
    state.docModules = [];
    state.docVersionData = null;
    state.docVersionsSeq += 1;
  }

  function resetDocPanel() {
    clearDocSelection();
    if (state.drawer === 'doc') renderDocPanel();
  }

  async function loadDocModules() {
    if (!state.cur) { state.docModules = []; return []; }
    try {
      const res = await wbCall('versions', { rel: state.cur });
      state.docModules = res && Array.isArray(res.modules) ? res.modules : [];
    } catch (_) {
      state.docModules = [];
    }
    return state.docModules;
  }

  async function loadDocModuleVersions(id) {
    if (!state.cur || !id) { state.docVersionData = null; return null; }
    const seq = ++state.docVersionsSeq;
    try {
      const res = await wbCall('versions', { rel: state.cur, id });
      if (seq !== state.docVersionsSeq) return null;
      state.docVersionData = res && typeof res === 'object' ? res : null;
    } catch (_) {
      if (seq !== state.docVersionsSeq) return null;
      state.docVersionData = null;
    }
    return state.docVersionData;
  }

  async function refreshDocData() {
    await loadDocModules();
    if (state.docBlock) await loadDocModuleVersions(state.docBlock);
    if (state.drawer === 'doc') renderDocPanel();
  }

  function versionKindText(v, active) {
    if (active) return '正文运行中';
    if (v.kind === '用户') return '用户编辑';
    if (v.kind === '提案') return '提案';
    if (v.kind === 'baseline') return '初始';
    if (v.kind === 'version') return '版本';
    return '历史';
  }

  function renderDocPanel() {
    const drawer = $('#docDrawer');
    const list = $('#docList');
    const head = $('#verHead');
    if (!drawer || !list || !head) return;
    if (state.drawer !== 'doc') return;
    if (!state.docBlock) {
      head.hidden = true;
      list.classList.remove('vfeed');
      if (SC.sidebar && typeof SC.sidebar.renderDocDrawer === 'function') SC.sidebar.renderDocDrawer();
      return;
    }
    head.hidden = false;
    list.classList.add('vfeed');
    const data = state.docVersionData;
    const modId = state.docBlock;
    const mods = state.docModules || [];
    const blockTape = $('#blockTape');
    if (blockTape) {
      blockTape.innerHTML = mods.length ? mods.map((m, i) => {
        const on = m.id === modId;
        const cnt = m.count == null ? 0 : Number(m.count);
        const key = m.sid || ('S' + i);
        return '<button type="button" class="bseg' + (on ? ' on' : '') + '" data-block="' + esc(m.id) + '" title="' + esc(m.id + ' · ' + cnt + ' 个版本') + '" aria-pressed="' + (on ? 'true' : 'false') + '"><em>' + esc(key) + '</em><b>' + esc(String(cnt)) + '</b></button>';
      }).join('') : '<span class="bseg on"><b>' + esc(modId) + '</b></span>';
    }
    const versions = data && Array.isArray(data.versions) ? data.versions : [];
    const activeId = data ? data.activeVersion : '';
    const active = versions.find((v) => v.id === activeId) || null;
    const tape = $('#verTape');
    if (tape) {
      tape.innerHTML = versions.length ? versions.map((v) => {
        const on = v.id === activeId;
        return '<button type="button" class="vseg' + (on ? ' on' : '') + '" data-vid="' + esc(v.id) + '" title="' + esc('版本 ' + v.n + (on ? ' · 正文里准备运行' : ' · ' + (v.by || '外部'))) + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(String(v.n)) + '</button>';
      }).join('') : '<span class="vseg">0</span>';
    }
    const n = $('#docN');
    if (n) n.textContent = String(versions.length || 0);
    if (!data) {
      list.innerHTML = '<div class="doc-empty">读取版本资料库…</div>';
      return;
    }
    if (!versions.length) {
      list.innerHTML = '<div class="doc-empty">这个代码块还没有版本</div>';
      return;
    }
    const others = versions.filter((v) => v.id !== activeId).sort((a, b) => (b.n - a.n));
    const ordered = active ? [active].concat(others) : others;
    const ext = extOf(basename(data.file || state.cur || ''));
    const card = (v) => {
      const on = v.id === activeId;
      const a0 = agentByName(v.by || '外部');
      const a = { name: a0.name || v.by || '外部', color: safeColor(a0.color || 'var(--ink3)') };
      const isUser = v.by === '用户' || v.kind === '用户';
      const bodyLines = String(v.body == null ? '' : v.body).split('\n');
      if (bodyLines.length > 1 && bodyLines[bodyLines.length - 1] === '') bodyLines.pop();
      const linesHtml = bodyLines.map((l, i) => '<div class="vln"><span class="vna">' + (i + 1) + '</span><span class="vtx">' + hl(l, ext) + '</span></div>').join('');
      const mainLine = v.mainLine || ('//' + (data.label || data.id || modId));
      return '<article class="vcard' + (on ? ' on' : '') + '" data-vid="' + esc(v.id) + '" role="button" tabindex="0" aria-current="' + (on ? 'true' : 'false') + '">' +
        '<div class="vcard-h"><span class="vno">#' + esc(String(v.n)) + '</span><span class="vst">' + esc(versionKindText(v, on)) + '</span>' +
        '<span class="vby" style="--c:' + esc(isUser ? 'var(--amber)' : a.color) + '" title="' + esc(isUser ? '用户编辑' : a.name) + '"><i class="vd"></i>' + esc(isUser ? '用户编辑' : shortName(a.name)) + '</span>' +
        '<time>' + esc(SC.fmtStamp(v.at) || '') + '</time></div>' +
        '<div class="vmain" title="' + esc(mainLine) + '">' + esc(mainLine) + '</div>' +
        '<div class="vcode">' + (linesHtml || '<div class="vln"><span class="vna">·</span><span class="vtx"></span></div>') + '</div>' +
        '<div class="vcard-f"><span>' + bodyLines.length + ' 行内部行</span>' +
        (on ? '<b class="vrun">正文</b>' : '<button type="button" class="vpick" data-vid="' + esc(v.id) + '">选入正文</button>') +
        '</div></article>';
    };
    list.innerHTML = ordered.map(card).join('');
    list.scrollTop = 0;
  }

  async function selectDocBlock(id) {
    if (!id) return;
    state.docBlock = id;
    state.docVersionData = null;
    const was = state.drawer === 'doc';
    state.drawer = 'doc';
    if (!was) syncDrawer();
    else renderDocPanel();
    await refreshDocData();
  }

  async function applyDocVersion(vid) {
    const id = state.docBlock;
    if (!id || !vid) return;
    if (state.edit) { SC.toast('正在编辑，请先保存或取消（Esc）'); return; }
    if (state.docVersionData && state.docVersionData.activeVersion === vid) return;
    if (state.verBusy) return; // 上一版还在应用/重读中：忽略连点，避免两次切版本的回包乱序
    state.verBusy = true;
    try {
      const res = await wbCall('applyVersion', { rel: state.cur, id, version: vid, by: '用户' });
      if (res && res.ok === false) throw new Error(res.error || '版本切换失败');
      await loadDocModuleVersions(id);
      renderDocPanel();
      if (DEMO()) renderAll();
      else await reopenCurrent(true);
      await loadDocModules();
      if (state.drawer === 'doc') renderDocPanel();
    } catch (err) {
      SC.toast((err && err.message) || '版本切换失败', 'x');
    } finally {
      state.verBusy = false;
    }
  }

  /* ── 版本抽屉 ───────────────────────────────────── */

  function demoCurrentBody(id) {
    const L = (SC.demo && SC.demo.LINES) || [];
    const re = new RegExp('^\\s*//#\\s*' + String(id).replace(/[^\w]/g, '') + '\\b');
    const start = L.findIndex((l) => re.test(l[2] || ''));
    if (start < 0) return '';
    let end = start + 1;
    while (end < L.length && !/^\s*\/\/#/.test(L[end][2] || '')) end += 1;
    return L.slice(start, end).map((l) => l[2] || '').join('\n');
  }

  function currentBodyOf(d) {
    if (typeof d.current === 'string') return d.current;
    return DEMO() ? demoCurrentBody(d.id) : '';
  }

  function diffLines(oldText, curText) {
    const a = String(oldText || '').split('\n');
    const b = String(curText || '').split('\n');
    const bs = new Set(b);
    const as = new Set(a);
    const out = [];
    a.forEach((l) => { if (!bs.has(l)) out.push(['d', l]); });
    b.forEach((l) => { out.push([as.has(l) ? 'c' : 'a', l]); });
    return out.slice(0, 600);
  }

  function renderDrawer() {
    const box = $('#drawer');
    if (!box) return;
    const dr = state.dr;
    if (!dr) { box.innerHTML = ''; return; }
    const d = dr.data;
    if (!d) {
      box.innerHTML = '<div class="dr-h"><div class="dr-id"><span class="big">//' + esc(dr.id) + '</span><span class="chip n mono">读取中</span><button class="ib" style="margin-left:auto" id="drX">' + ic('x', 'i') + '</button></div></div>';
      return;
    }
    const all = d.entries || [];
    const aiList = Array.from(new Set(all.map((e) => e.by).filter(Boolean)));
    const entries = all.filter((e) => dr.ai === 'all' || e.by === dr.ai);
    if (dr.sel != null && !entries.some((e) => e.index === dr.sel)) { dr.sel = null; dr.body = null; }
    const label = String(d.label || d.id);
    const parts = label.split('-');
    const mod = parts.length > 1 ? parts.pop() : d.mod;
    const ver = parts.length > 1 ? parts.pop() : d.ver;
    const id = parts.join('-') || d.id;
    const curBody = currentBodyOf(d);
    const vers = entries.map((e, i) => {
      const a = agentByName(e.by);
      const sel = dr.sel === e.index;
      const head = i === 0;
      let diffHtml = '';
      if (sel && dr.body && dr.diff) {
        diffHtml = '<div class="vdiff">' + diffLines(dr.body.body, curBody).map(([k, l]) => '<div class="' + (k === 'a' ? 'a' : k === 'd' ? 'd' : 'c') + '">' + (k === 'a' ? '+' : k === 'd' ? '-' : ' ') + ' ' + esc(l) + '</div>').join('') + '</div>';
      }
      const what = e.kind === 'version' ? '升版本' : (e.by || '修改');
      return '<div class="ver' + (head ? ' head' : '') + (sel ? ' sel' : '') + '" data-i="' + e.index + '" style="--c:' + a.color + '"><i class="vd"></i><div><div class="vt">' + esc(id) + '<em>-' + esc(ver) + '-</em>' + esc(e.mod) + '</div><div class="vs">' + esc(what) + ' · ' + esc(e.kind === 'version' ? 'v' + e.ver : (e.lines || 0) + ' 行') + '</div></div><div class="vm">' + esc(SC.fmtStamp(e.at) || '--') + '<br><span style="color:' + a.color + '">' + esc(a.name) + '</span></div>' + diffHtml + '</div>';
    }).join('') || '<div style="padding:14px;color:var(--ink3);font-size:12px">没有记录</div>';
    const ai = ['<button data-ai="all" class="' + (dr.ai === 'all' ? 'on' : '') + '">全部</button>'].concat(aiList.map((n) => '<button data-ai="' + esc(n) + '" class="' + (dr.ai === n ? 'on' : '') + '">' + esc(shortName(n)) + '</button>')).join('');
    const arch = dr.archive != null
      ? '<div class="dr-arch-h"><span class="mono">block-history/' + esc(d.id) + '.jsonl</span><button class="ib" id="drArchX" style="margin-left:auto">' + ic('x', 'i s') + '</button></div><div class="dr-arch scroll">' + esc(dr.archive) + '</div>'
      : '';
    const prevScroll = box.querySelector('.vers') ? box.querySelector('.vers').scrollTop : 0;
    box.classList.toggle('diff', !!dr.diff);
    box.innerHTML = '<div class="dr-h"><div class="dr-id"><span class="big">//' + esc(id) + '<em>-</em>' + esc(ver) + '<em>-</em><b>' + esc(mod) + '</b></span><span class="chip n mono">' + esc(d.file || '') + '</span><button class="ib" style="margin-left:auto" id="drX">' + ic('x', 'i') + '</button></div>' +
      '<div class="dr-meta"><div><span>分类</span><b>' + esc(String(d.id || '').slice(0, 2)) + '</b></div><div><span>序号</span><b>' + esc(String(d.id || '').slice(2)) + '</b></div><div><span>版本</span><b>v' + esc(d.ver) + '</b></div><div><span>改动</span><b style="color:var(--amber)">' + esc(d.mod) + '</b></div></div></div>' +
      '<div class="dr-ctl"><div class="seg sm">' + ai + '</div><span style="margin-left:auto;font-size:11.5px;color:var(--ink3)">差异</span><button class="toggle' + (dr.diff ? ' on' : '') + '" id="dfT"></button></div>' +
      '<div class="vers scroll">' + vers + '</div>' + arch +
      '<div class="dr-f"><button class="btn" id="drOpen">' + ic('out') + '打开存档</button><button class="btn" id="drBump">' + ic('bump') + '升版本</button><button class="btn pri" style="margin-left:auto" id="drRestore"' + (dr.body ? '' : ' disabled') + '>' + ic('restore') + (dr.armed ? '再点一次' : '恢复此版本') + '</button></div>';
    const nv = box.querySelector('.vers');
    if (nv) nv.scrollTop = prevScroll;
  }

  async function openDrawer(id) {
    if (!id) return;
    state.dr = { id, data: null, sel: null, body: null, ai: 'all', diff: false, archive: null, armed: 0 };
    $('#drawer')?.classList.add('show');
    $('#scrim')?.classList.add('show');
    renderDrawer();
    let data = null;
    try { data = await api.wb('history', { id }); } catch (err) { SC.toast('版本历史读取失败：' + (err && err.message ? err.message : err)); closeDrawer(); return; }
    if (!state.dr || state.dr.id !== id) return;
    state.dr.data = data;
    renderDrawer();
  }

  function closeDrawer() {
    state.dr = null;
    $('#drawer')?.classList.remove('show');
    $('#scrim')?.classList.remove('show');
  }

  async function refreshDrawer() {
    const dr = state.dr;
    if (!dr) return;
    const data = await api.wbSafe('history', { id: dr.id });
    if (!state.dr || state.dr.id !== dr.id || !data) return;
    state.dr.data = data;
    state.dr.body = null;
    state.dr.sel = null;
    state.dr.archive = null;
    renderDrawer();
  }

  async function reopenCurrent(keepDoc) {
    if (state.edit) return;
    if (!DEMO() && state.cur) await reopen(state.cur, keepDoc ? { keepDoc: true } : null);
    else renderAll();
  }

  async function drawerBump() {
    const dr = state.dr;
    if (!dr || !dr.data) return;
    try {
      if (DEMO()) {
        const b = SC.demo.BLOCKS[dr.id];
        if (b) { b.v += 1; b.c = 0; }
        (SC.demo.HIST[dr.id] = SC.demo.HIST[dr.id] || []).unshift({ c: 0, s: '升版本', a: 'H', t: '刚刚', d: [] });
      } else {
        await api.wb('bumpVersion', { id: dr.id });
      }
      SC.toast(dr.id + ' 已升版本');
      await refreshDrawer();
      await reopenCurrent();
    } catch (err) { SC.toast(err && err.message ? err.message : String(err)); }
  }

  async function drawerRestore() {
    const dr = state.dr;
    if (!dr || !dr.body) return;
    if (!dr.armed) {
      dr.armed = Date.now();
      renderDrawer();
      const mine = dr;
      setTimeout(() => {
        if (state.dr === mine && mine.armed && Date.now() - mine.armed >= 2900) { mine.armed = 0; renderDrawer(); }
      }, 3000);
      return;
    }
    dr.armed = 0;
    try {
      if (DEMO()) {
        const entry = (SC.demo.HIST[dr.id] || [])[dr.sel];
        const b = SC.demo.BLOCKS[dr.id];
        if (entry && b) b.c = entry.c;
      } else {
        await api.wb('restore', { id: dr.id, index: dr.sel });
      }
      SC.toast('已恢复 ' + dr.id + ' 版本 #' + dr.sel);
      await refreshDrawer();
      await reopenCurrent();
    } catch (err) { SC.toast(err && err.message ? err.message : String(err)); }
  }

  async function drawerArchive() {
    const dr = state.dr;
    if (!dr) return;
    try {
      const res = await api.wb('archiveRead', { path: 'block-history/' + dr.id + '.jsonl' });
      if (res && typeof res.text === 'string') { dr.archive = res.text; renderDrawer(); }
      else SC.toast('没有存档');
    } catch (err) { SC.toast(err && err.message ? err.message : String(err)); }
  }

  /* ── 确认 / 新功能 ──────────────────────────────── */

  function pulse(ids) {
    (ids || []).forEach((id) => {
      $$('[data-id="' + id + '"]').forEach((el) => {
        el.classList.add('pulse');
        setTimeout(() => el.classList.remove('pulse'), 1000);
      });
    });
  }

  async function confirmDoc() {
    if (!canConfirm()) return;
    if (DEMO()) {
      const SEGS = SC.demo.SEGS;
      const done = Object.keys(SEGS).filter((k) => SEGS[k].st === 'done');
      if (!done.length) return;
      const snap = snapshotDemo();
      const rows = demoRows().map((r) => ({ seg: r.seg, text: r.text }));
      done
        .filter((k) => Array.isArray(SEGS[k].body) && SEGS[k].rangeStart && SEGS[k].rangeLen)
        .sort((a, b) => SEGS[b].rangeStart - SEGS[a].rangeStart)
        .forEach((k) => {
          const s = SEGS[k];
          rows.splice(s.rangeStart - 1, s.rangeLen, ...s.body.map((t) => ({ seg: k, text: t })));
        });
      SC.demo.LINES = rows.map((r) => [r.seg || '', '', r.text]);
      done.forEach((k) => {
        const s = SEGS[k];
        s.st = 'sealed';
        delete s.body;
        delete s.rangeStart;
        delete s.rangeLen;
        delete s.marks;
        if (SC.demo.BLOCKS[s.b]) SC.demo.BLOCKS[s.b].c += 1;
      });
      storeRound(snap);
      state.round = 0;
      renderAll();
      pulse(done.map((k) => SEGS[k].b));
      if (done.length) SC.toast(done.map((k) => { const b = SC.demo.BLOCKS[SEGS[k].b]; return b ? '//' + SEGS[k].b + '-' + b.v + '-' + b.c : ''; }).join(' · '));
      return;
    }
    if (!state.cur) return;
    const doc = state.docs.get(state.cur);
    const ids = ((doc && doc.blocks) || []).filter((b) => b.status === 'pending').map((b) => b.id);
    if (!ids.length) return;
    const snap = snapshotReal();
    try {
      const res = await api.wb('confirm', { rel: state.cur, ids });
      const labels = (res && res.confirmed) || [];
      state.lastConfirmed = labels.slice();
      if (snap) storeRound(snap);
      SC.toast(labels.join(' · ') || '已确认');
      await reopen(state.cur);
      pulse(ids);
    } catch (err) { SC.toast('确认失败：' + (err && err.message ? err.message : String(err))); }
  }

  function addFnDemo() {
    const SEGS = SC.demo.SEGS;
    const BLOCKS = SC.demo.BLOCKS;
    const LINES = SC.demo.LINES;
    const n = Object.keys(SEGS).length;
    const id = 'S' + n;
    const fnNo = Math.max.apply(null, Object.keys(SEGS).map((k) => SEGS[k].fn).concat([0])) + 1;
    const num = Math.max.apply(null, Object.keys(BLOCKS).filter((x) => x.slice(0, 2) === 'AA').map((x) => +x.slice(2)).concat([0])) + 1;
    const k = 'AA' + String(num).padStart(3, '0');
    BLOCKS[k] = { v: 1, c: 0, f: 'editor.rs', d: 'part' + fnNo };
    SEGS[id] = { t: 'part' + fnNo, fn: fnNo, st: 'idle', w: 'H', b: k };
    const at = state.line >= 0 ? Math.min(state.line, LINES.length - 1) : LINES.length - 1;
    LINES.splice(at, 0, [id, '', '    //#' + k], [id, '', '    fn part' + fnNo + '(&self) {'], [id, '', '    }']);
    state.tab = 'editor';
    renderAll();
    SC.toast(k + '-1-0');
  }

  async function addFn() {
    if (!hasDoc()) return;
    if (DEMO()) return addFnDemo();
    if (!state.cur) return;
    const p = activeProject();
    const doc = state.docs.get(state.cur);
    const firstCat = doc && (doc.blocks || [])[0] ? doc.blocks[0].cat : '';
    const cat = (p && p.cat) || firstCat || 'AA';
    try {
      const res = await api.wb('addBlock', { rel: state.cur, line: state.line >= 0 ? state.line : undefined, cat });
      if (res && res.created) SC.toast(res.created);
      await reopen(state.cur);
    } catch (err) { SC.toast('新功能失败：' + (err && err.message ? err.message : String(err))); }
  }

  /* ── 复制指令（真实后端没有开始写 / 标成完成接口） ── */

  function insertCmd(text) {
    const input = $('#compInput');
    if (!input) return;
    const cur = String(input.value || '').trim();
    input.value = cur ? cur + ' ' + text : text;
    input.focus();
    try { input.setSelectionRange(input.value.length, input.value.length); } catch (_) {}
    SC.toast('已写入指令');
  }

  async function copyText(text) {
    if (await SC.copy(text)) return true;
    try {
      const ta = document.createElement('textarea');
      ta.value = String(text == null ? '' : text);
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return !!ok;
    } catch (_) { return false; }
  }

  /* ── 文档头按钮 ─────────────────────────────────── */

  async function openFolder() {
    if (DEMO()) { SC.toast((SC.demo.project && SC.demo.project.path) || '演示工程'); return; }
    if (!api.available) { SC.toast('桌面桥不可用'); return; }
    try {
      const picked = await api.wb('pick', { kind: 'directory' });
      if (!picked || picked.canceled || !picked.paths || !picked.paths.length) return;
      const res = await api.wb('addProject', { root: picked.paths[0] });
      if (res && res.state) { SC.store.wb = res.state; SC.emit('wb', res.state); }
      state.docs.clear();
      state.cur = '';
      state.line = -1;
      state.round = 0;
      state.activity.clear();
      state.liveUnits.clear();
      state.expandedGaps.clear();
      state.edit = null;
      state.pendingLive = null;
      state.lastChange = null;
      clearTimeout(liveTimer);
      liveTimer = 0;
      renderAll();
      await api.wbSafe('scan', {});
      SC.toast('已打开 ' + (res && res.project ? res.project.name : picked.paths[0]));
    } catch (err) { SC.toast('打开失败：' + (err && err.message ? err.message : String(err))); }
  }

  function deleteDemoFile() {
    if (!DEMO()) return;
    const idx = SC.demo.FTABS.findIndex((t) => t[0] === state.tab);
    if (idx >= 0) SC.demo.FTABS.splice(idx, 1);
    state.tab = SC.demo.FTABS[0] ? SC.demo.FTABS[0][0] : '';
    state.line = -1;
    state.round = 0;
    SC.toast('已删除演示文件');
    renderAll();
    resetCursor();
  }

  /* ── 查找 ───────────────────────────────────────── */

  function openFind() {
    if (!hasDoc()) return;
    $('#findBar')?.classList.add('show');
    const q = $('#findQ');
    if (q) setTimeout(() => q.focus(), 0);
  }

  function closeFind() {
    $('#findBar')?.classList.remove('show');
    state.findQ = '';
    const q = $('#findQ');
    if (q) q.value = '';
    renderEditor();
  }

  /* ── 行光标 ─────────────────────────────────────── */

  function setPosCursor(fileNo, inner) {
    const pos = $('#pos');
    if (pos) pos.textContent = '文件行 ' + fileNo + ' · 内部 ' + inner;
    SC.emit('cursor', { file: fileNo, inner, col: 1 });
  }

  function selectLine(ln) {
    const i = Number(ln.dataset.i);
    state.line = i;
    $$('#editor .ln.cur').forEach((x) => x.classList.remove('cur'));
    ln.classList.add('cur');
    const fileNo = Number(ln.dataset.file) || i + 1;
    const inner = Number(ln.dataset.inner) || 1;
    setPosCursor(fileNo, inner);
  }

  function resetCursor() {
    if (state.line >= 0) return;
    const seg = $('#editor .seg-h');
    let ln = seg && seg.nextElementSibling && seg.nextElementSibling.classList.contains('ln') ? seg.nextElementSibling : null;
    if (!ln) ln = $('#editor .ln');
    const fileNo = ln ? Number(ln.dataset.file) || 1 : 1;
    setPosCursor(fileNo, 1);
  }

  /* ── 汇总渲染 ───────────────────────────────────── */

  function renderAll() {
    renderDocName();
    updateDocButtons();
    renderEditor();
    renderHint();
    renderSeam();
    populateRoundPick();
    if (state.noteOpen) renderNote();
  }

  /* ── 事件绑定 ───────────────────────────────────── */

  function rightChromeW() {
    const dock = $('#dock');
    const grip = $('#dgrip');
    const dockW = dock ? dock.getBoundingClientRect().width : 56;
    const gripW = grip ? grip.getBoundingClientRect().width : 13;
    return dockW + gripW;
  }

  function clampThreadW(w) {
    const view = $('#v-dispatch');
    const total = view ? view.getBoundingClientRect().width : 0;
    // 调度页隐藏（用户正在总览/插件/归档页）时拿不到真实宽度：保留原值，不能把会话列误压到最小。
    if (!(total > 10)) return Math.max(180, Math.round(Number(w) || 360));
    const chromeW = rightChromeW();
    const drawerOpen = state.drawer === 'doc' || state.drawer === 'files';
    const drawerW = drawerOpen ? docWidthPx() : 0;
    // 抽屉打开时还要给主编辑区留出最小可用宽度，否则编辑器会被抽屉完全挤成 0 宽。
    const minCode = drawerOpen ? 300 : 260;
    const max = Math.max(180, Math.floor(total - chromeW - drawerW - minCode));
    const min = Math.max(180, Math.min(260, max));
    return Math.round(Math.max(min, Math.min(max, Number(w) || 0)));
  }

  /** 抽屉/文件标签出现使右侧 dock 变宽时，自动把会话区收一点，保证右侧抽屉完整可见、轨键不溢出。 */
  function fitThreadToDrawer() {
    const thread = $('.thread');
    if (!thread) return;
    const view = $('#v-dispatch');
    if (!view || !(view.getBoundingClientRect().width > 10)) return;
    const cur = parseInt(thread.style.width, 10);
    if (!Number.isFinite(cur)) return;
    const next = clampThreadW(cur);
    if (next !== cur) setThreadW(next, false);
  }

  /** 右侧文档抽屉的像素宽度（与 CSS --doc-w 的 clamp(260px, 23vw, 430px) 保持一致）。 */
  function docWidthPx() {
    return Math.min(430, Math.max(260, Math.round(window.innerWidth * 0.23)));
  }

  /** 初次使用的默认份额：左侧栏 300px，中间会话区与主编辑区并列，右侧文档抽屉约 23vw 并默认展开。 */
  function defaultThreadW() {
    const view = $('#v-dispatch');
    const total = view ? view.getBoundingClientRect().width : 0;
    if (!(total > 10)) return 360;
    return clampThreadW(total - rightChromeW() - docWidthPx() - 300);
  }

  function setThreadW(w, persist) {
    const thread = $('.thread');
    if (!thread) return;
    const next = clampThreadW(w);
    thread.style.width = next + 'px';
    if (persist) { try { localStorage.setItem(THREAD_KEY, String(next)); } catch (_) {} }
  }

  function initLayout() {
    let fresh = false;
    try { fresh = !localStorage.getItem(LAYOUT_KEY); } catch (_) { fresh = false; }
    if (fresh) {
      state.drawer = 'doc';
      state.seam = 'file';
      try {
        localStorage.setItem(LAYOUT_KEY, '1');
        localStorage.setItem(DRAWER_KEY, 'doc');
      } catch (_) { /* ignore */ }
      return true;
    }
    try {
      const savedDrawer = localStorage.getItem(DRAWER_KEY) || '';
      state.drawer = savedDrawer === 'doc' || savedDrawer === 'files' ? savedDrawer : '';
    } catch (_) { /* ignore */ }
    return false;
  }

  function restoreThreadW(forceDefault) {
    if (forceDefault) {
      setThreadW(defaultThreadW(), true);
      return;
    }
    let saved = NaN;
    try { saved = parseInt(localStorage.getItem(THREAD_KEY) || '', 10); } catch (_) {}
    if (Number.isFinite(saved)) setThreadW(saved, false);
    else setThreadW(defaultThreadW(), true);
  }

  function bindThreadSplit() {
    const h = $('#tsplit');
    if (!h) return;
    let dragging = false;
    const end = (e) => {
      if (!dragging) return;
      dragging = false;
      h.classList.remove('drag');
      document.body.classList.remove('col-resize');
      try { if (e) h.releasePointerCapture(e.pointerId); } catch (_) {}
      const thread = $('.thread');
      if (thread && thread.style.width) {
        try { localStorage.setItem(THREAD_KEY, String(parseInt(thread.style.width, 10))); } catch (_) {}
      }
    };
    h.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      dragging = true;
      h.classList.add('drag');
      document.body.classList.add('col-resize');
      try { h.setPointerCapture(e.pointerId); } catch (_) {}
    });
    h.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const thread = $('.thread');
      if (!thread) return;
      setThreadW(e.clientX - thread.getBoundingClientRect().left, false);
    });
    h.addEventListener('pointerup', end);
    h.addEventListener('pointercancel', end);
    window.addEventListener('resize', () => {
      const thread = $('.thread');
      if (thread && thread.style.width) setThreadW(parseInt(thread.style.width, 10), false);
    });
  }

  function bind() {
    bindThreadSplit();
    SC.on('view', (v) => { if (v === 'dispatch') fitThreadToDrawer(); });
    $('#openBtn')?.addEventListener('click', openFolder);
    $('#projectBtn')?.addEventListener('click', function () {
      state.proj = !state.proj;
      this.classList.toggle('on', state.proj);
      $('#editor')?.classList.toggle('proj', state.proj);
    });
    $('#noteBtn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      state.noteOpen = !state.noteOpen;
      $('#noteBtn').classList.toggle('on', state.noteOpen);
      $('#notePop')?.classList.toggle('show', state.noteOpen);
      if (state.noteOpen) renderNote();
    });
    $('#noteTabs')?.addEventListener('click', (e) => {
      const t = e.target.closest('[data-nt]');
      if (t) { state.noteTab = t.dataset.nt; renderNote(); return; }
      if (e.target.closest('#noteAi')) { setNoteAi(state.noteTab, !noteOf(state.noteTab).ai); renderNote(); }
    });
    $('#noteBox')?.addEventListener('input', function () { setNoteText(state.noteTab, this.innerText); });
    $('#addFnBtn')?.addEventListener('click', addFn);
    $('#editBtn')?.addEventListener('click', startEdit);
    $('#saveEditBtn')?.addEventListener('click', saveEdit);
    $('#cancelEditBtn')?.addEventListener('click', cancelEdit);
    $('#confirmBtn')?.addEventListener('click', confirmDoc);
    $('#findBtn')?.addEventListener('click', openFind);
    $('#findQ')?.addEventListener('input', function () { state.findQ = this.value; renderEditor(); });
    $('#findX')?.addEventListener('click', closeFind);
    $('#deleteFileBtn')?.addEventListener('click', deleteDemoFile);
    $('#roundPick')?.addEventListener('change', function () {
      state.round = Number(this.value) || 0;
      state.countHint = false;
      renderAll();
      if (state.round) {
        const snap = roundSnap();
        const first = snap && snap.lines.find((l) => l.inner != null);
        setPosCursor(first ? first.file : 1, 1);
      }
    });
    $('#closeDoc')?.addEventListener('click', () => { state.drawer = ''; clearDocSelection(); $('#v-dispatch')?.classList.add('docoff'); renderSeam(); });
    $('#docClose')?.addEventListener('click', () => { state.drawer = ''; clearDocSelection(); renderSeam(); });
    $('#filesClose')?.addEventListener('click', () => { state.drawer = ''; renderSeam(); });

    $('#editor')?.addEventListener('click', (e) => {
      const fold = e.target.closest('.ln-fold');
      if (fold) {
        const key = fold.dataset.fold || '';
        if (key) {
          const ed = $('#editor');
          const top = ed ? ed.scrollTop : 0;
          if (state.expandedGaps.has(key)) state.expandedGaps.delete(key);
          else state.expandedGaps.add(key);
          renderEditor();
          if (ed) ed.scrollTop = top;
        }
        return;
      }
      const fnb = e.target.closest('.fnp');
      if (fnb) { insertCmd('修改功能 ' + fnb.dataset.fn); return; }
      const bid = e.target.closest('.bid');
      if (bid) { selectDocBlock(bid.dataset.id); return; }
      const st = e.target.closest('[data-start]');
      if (st) {
        if (DEMO()) { const s = SC.demo.SEGS[st.dataset.start]; if (s && s.st === 'idle') { s.st = 'writing'; renderAll(); } }
        else insertCmd('开始写 ' + (st.dataset.sid || st.dataset.start));
        return;
      }
      const dn = e.target.closest('[data-done]');
      if (dn) {
        if (DEMO()) { const s = SC.demo.SEGS[dn.dataset.done]; if (s && s.st === 'writing') { s.st = 'done'; renderAll(); } }
        else insertCmd('标成完成 ' + (dn.dataset.sid || dn.dataset.done));
        return;
      }
      const seg = e.target.closest('.seg-h');
      if (seg && seg.classList.contains('live-unit')) return;
      if (seg && seg.dataset.block && !e.target.closest('button')) { selectDocBlock(seg.dataset.block); return; }
      const ln = e.target.closest('.ln');
      if (ln) selectLine(ln);
    });

    $('#seam')?.addEventListener('click', (e) => {
      if (e.target === $('#seam')) { $('#v-dispatch')?.classList.toggle('tabsoff'); return; }
      const t = e.target.closest('[data-tab]');
      if (!t) return;
      // 编辑未保存时禁止切换当前文件，否则文本域还在编辑 A、文档头却切到 B。
      if (state.edit && state.seam === 'file' && t.dataset.tab !== state.cur) {
        SC.toast('正在编辑，请先保存或取消（Esc）');
        return;
      }
      if (state.seam === 'file') {
        if (DEMO()) state.tab = t.dataset.tab;
        else state.cur = t.dataset.tab;
        state.line = -1;
        state.round = 0;
      } else state.tab = t.dataset.tab;
      renderAll();
      if (state.seam === 'file') resetCursor();
    });

    $('#rail')?.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-rail]');
      if (!b) return;
      const k = b.dataset.rail;
      const view = $('#v-dispatch');
      if (k === 'doc') { toggleDrawer('doc'); return; }
      if (k === 'file') { toggleDrawer('files'); return; }
      if ((k === 'form' || k === 'ledger' || k === 'find') && state.edit) {
        SC.toast('正在编辑，请先保存或取消（Esc）');
        return;
      }
      if (k === 'form' || k === 'ledger') {
        view.classList.remove('docoff');
        state.drawer = '';
        state.seam = k;
        state.tab = (seamTabs()[0] || {}).id || '';
        renderAll();
        return;
      }
      if (k === 'find') {
        view.classList.remove('docoff');
        state.drawer = '';
        state.seam = 'file';
        if (DEMO()) state.tab = state.tab || 'editor';
        renderAll();
        openFind();
        return;
      }
      if (k === 'export') {
        let text = '';
        if (state.seam !== 'file') text = $('#alt') ? $('#alt').innerText : '';
        else if (DEMO()) text = (SC.demo.LINES || []).map((l) => l[2]).join('\n');
        else { const d = state.cur ? state.docs.get(state.cur) : null; text = d ? String(d.text || '') : ''; }
        const ok = await copyText(text);
        SC.toast(ok ? '已复制到剪贴板' : '复制失败');
        return;
      }
      if (k === 'set') $('#setPop')?.classList.toggle('show');
    });

    $('#dgrip')?.addEventListener('click', () => $('#v-dispatch')?.classList.toggle('dockoff'));
    $('#sgrip')?.addEventListener('click', () => $('#v-dispatch')?.classList.toggle('tabsoff'));

    $('#blockTape')?.addEventListener('click', (e) => {
      const b = e.target.closest('[data-block]');
      if (!b || !b.dataset.block) return;
      if (b.dataset.block === state.docBlock) return;
      selectDocBlock(b.dataset.block);
    });
    $('#verTape')?.addEventListener('click', (e) => {
      const b = e.target.closest('[data-vid]');
      if (!b || !b.dataset.vid) return;
      applyDocVersion(b.dataset.vid);
    });
    $('#docList')?.addEventListener('click', (e) => {
      const el = e.target.closest('[data-vid]');
      if (!el || !el.dataset.vid) return;
      applyDocVersion(el.dataset.vid);
    });
    $('#docList')?.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const el = e.target.closest('.vcard[data-vid]');
      if (!el || !el.dataset.vid) return;
      e.preventDefault();
      applyDocVersion(el.dataset.vid);
    });

    $('#scrim')?.addEventListener('click', closeDrawer);

    $('#drawer')?.addEventListener('click', async (e) => {
      const t = e.target;
      const dr = state.dr;
      if (!dr || !dr.data) return;
      if (t.closest('#drX')) return closeDrawer();
      if (t.closest('#dfT')) { dr.diff = !dr.diff; return renderDrawer(); }
      const ai = t.closest('[data-ai]');
      if (ai) { dr.ai = ai.dataset.ai; return renderDrawer(); }
      const v = t.closest('.ver');
      if (v && v.dataset.i !== undefined) {
        const index = Number(v.dataset.i);
        dr.sel = index;
        dr.body = null;
        renderDrawer();
        try {
          const body = await api.wb('historyBody', { id: dr.id, index });
          if (!state.dr || state.dr.id !== dr.id || state.dr.sel !== index) return;
          dr.body = body;
          renderDrawer();
        } catch (err) { SC.toast('历史正文读取失败：' + (err && err.message ? err.message : err)); }
        return;
      }
      if (t.closest('#drOpen')) return drawerArchive();
      if (t.closest('#drBump')) return drawerBump();
      if (t.closest('#drRestore')) return drawerRestore();
      if (t.closest('#drArchX')) { dr.archive = null; return renderDrawer(); }
    });

    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && state.edit) {
        e.preventDefault();
        saveEdit();
        return;
      }
      if (e.key === 'Escape' && state.edit) {
        e.preventDefault();
        cancelEdit();
        return;
      }
      if (e.key === 'Escape') {
        if (state.dr) { closeDrawer(); return; }
        if ($('#findBar')?.classList.contains('show')) { closeFind(); return; }
        if (state.noteOpen) { closeNote(); return; }
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && !e.target.closest('textarea,input,[contenteditable]')) {
        if ($('#v-dispatch')?.classList.contains('on')) { e.preventDefault(); openFind(); }
      }
    });

    // Esc 分层：编辑态最上，其后是版本抽屉 / 注释浮层 / 查找条 / 文档与工程文件抽屉
    SC.overlay.add({ id: 'edit-mode', z: 95, isOpen: () => !!state.edit, close: () => cancelEdit() });
    SC.overlay.add({ id: 'version-drawer', z: 70, isOpen: () => !!state.dr, close: () => closeDrawer() });
    SC.overlay.add({ id: 'note-pop', z: 56, isOpen: () => !!state.noteOpen, close: () => closeNote() });
    SC.overlay.add({ id: 'find-bar', z: 54, isOpen: () => !!($('#findBar') && $('#findBar').classList.contains('show')), close: () => closeFind() });
    SC.overlay.add({ id: 'code-drawer', z: 52, isOpen: () => !!state.drawer, close: () => { if (state.drawer) toggleDrawer(state.drawer); } });

    document.addEventListener('click', (e) => {
      if (!e.target.closest('#notePop') && !e.target.closest('#noteBtn')) closeNote();
    });

    SC.on('file-open', (p) => {
      const rel = typeof p === 'string' ? p : p && (p.rel || p.file || p.path);
      if (rel) openDoc(rel);
    });

    SC.on('wb-event', (ev) => {
      if (!ev) return;
      if (!ev.by && ev.rel && isArchiveRel(ev.rel)) return;
      // 其它工程的活动事件不污染当前工程的文档页 / 正在改动列表。
      const curProj = activeProject();
      if ((ev.type === 'activity' || ev.type === 'blocks') && ev.project && curProj && curProj.id && String(ev.project) !== String(curProj.id)) return;
      if (ev.type === 'activity') {
        if (ev.by) state.activity.set(ev.rel, { by: ev.by, at: ev.at || Date.now(), ttl: ev.ttl || 8000 });
        pushWbEvent(ev);
        if (ev.rel && ev.by) {
          // 当前窗口用户自己点保存 / 切版本触发的回声：saveEdit / applyDocVersion 已自行刷新并补放待刷新事件，
          // 不再用这条回声去覆盖 pendingLive 或重复弹提示。
          if (isOwnUiEcho(ev)) return;
          markLiveChange({ rel: ev.rel, by: ev.by, action: ev.action || ev.event || '', kind: ev.kind || '', block: ev.block || '', at: ev.at || Date.now(), project: ev.project || '' });
        } else if (ev.rel && !isArchiveRel(ev.rel)) {
          // 外部工具直接写盘（没有 by）也会由项目监听发出 activity：
          // 自动展开右侧文档页，并把正在改写的文件载入编辑器（就绪后可直接查看）。
          // 同一文件刚收到有署名的 Agent 改动（如 MCP / collab 事件）时，忽略这条重复的盘外回声，
          // 保留作者名与块号高亮。
          const recent = state.lastAttr && state.lastAttr.rel === ev.rel && Date.now() - Number(state.lastAttr.at || 0) < 1800;
          if (recent) {
            if (ev.rel === state.cur && !state.edit) scheduleRender();
            return;
          }
          markLiveChange({ rel: ev.rel, by: '外部', action: ev.action || ev.event || 'change', kind: ev.kind || '外部', block: ev.block || '', at: ev.at || Date.now(), project: ev.project || '' });
          if (ev.rel === state.cur && !state.edit) {
            scheduleRender();
            scheduleLiveRead();
          }
        }
        return;
      }
      if (ev.type === 'blocks' && ev.rel) {
        pushWbEvent(ev);
        if (isOwnUiEcho(ev)) return;
        markLiveChange({ rel: ev.rel, by: ev.by || '', action: ev.action || 'change', kind: ev.kind || '', block: ev.block || '', at: ev.at || Date.now(), project: ev.project || '' });
      }
    });

    SC.on('hub-event', (ev) => {
      if (!ev) return;
      if (ev.type === 'collab') handleCollabEvent(ev);
    });

    SC.on('gateway-event', (ev) => {
      if (!ev || ev.event !== 'agent') return;
      const p = ev.payload || {};
      if (!p.runId) return;
      if (['assistant', 'lifecycle', 'run_status', 'usage'].includes(p.stream)) return;
      const data = p.data || {};
      const name = data.toolName || data.name || data.tool || data.title || (data.toolCall && data.toolCall.name) || (data.call && data.call.name) || p.stream || 'tool';
      pushStream({ time: clock(), agent: p.agentName || p.agent || 'AI', color: 'var(--violet)', path: name, diff: p.stream || 'tool', pct: /result/.test(p.stream || '') ? 100 : 55 });
    });

    SC.on('project-changed', () => {
      state.docs.clear();
      state.cur = '';
      state.line = -1;
      state.round = 0;
      state.countHint = false;
      state.activity.clear();
      state.liveUnits.clear();
      state.expandedGaps.clear();
      state.edit = null;
      state.pendingLive = null;
      state.lastChange = null;
      clearTimeout(liveTimer);
      liveTimer = 0;
      clearDocSelection();
      renderAll();
    });

    SC.on('wb', (d) => {
      if (!d || state.notesLoaded) return;
      ensureNotes();
      if (state.noteOpen) renderNote();
    });
  }

  /* ── 入口 ───────────────────────────────────────── */

  const code = {
    state,
    init() {
      bind();
      state.roundStore = loadRoundStore();
      initStream();
      if (DEMO()) {
        state.seam = 'file';
        state.tab = 'editor';
        state.cur = 'src/editor.rs';
      }
      const freshLayout = initLayout();
      renderAll();
      restoreThreadW(freshLayout);
      resetCursor();
      if (state.drawer === 'doc') refreshDocData().catch(() => {});
    },
    refresh() { renderAll(); },
    refreshDocDrawer() {
      if (state.drawer === 'doc') {
        renderDocPanel();
        if (state.docBlock && SC.sidebar && typeof SC.sidebar.renderLiveRegion === 'function') SC.sidebar.renderLiveRegion();
        return;
      }
      // 文档抽屉收起 / 打开的是工程文件抽屉时，也要刷新文档列表与工程文件底部「正在改动」实时区。
      if (SC.sidebar && typeof SC.sidebar.renderDocDrawer === 'function') SC.sidebar.renderDocDrawer();
    },
    open(rel) { return openDoc(rel); },
    openDrawer(kind) {
      const want = kind === 'files' || kind === 'file' ? 'files' : kind === 'doc' ? 'doc' : '';
      if (!want || state.drawer === want) return;
      toggleDrawer(want);
    },
    closeDrawer() { if (state.drawer) toggleDrawer(state.drawer); },
    drawer: () => state.drawer,
    startEdit() { startEdit(); },
    saveEdit() { return saveEdit(); },
    cancelEdit() { cancelEdit(); },
    isEditing() { return !!state.edit; },
  };

  SC.code = code;
})();
