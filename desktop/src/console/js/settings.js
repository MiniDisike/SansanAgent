'use strict';

/* 设置：模型与 API / 智能体 / 技能 / 插件 / 通道 / 会话 / 权限 / 网关 / 外观 */
(function () {
  const SC = window.SansanConsole;
  const api = SC.api;
  const $ = SC.$;
  const $$ = SC.$$;
  const esc = SC.esc;
  const ic = SC.ic;

  const NAV = [
    ['model', '模型与 API', 'box'],
    ['agents', '智能体', 'branch'],
    ['skills', '技能', 'wrench'],
    ['plugins', '插件', 'plug'],
    ['channels', '通道', 'note'],
    ['sessions', '会话', 'clock'],
    ['permissions', '权限', 'lock'],
    ['gateway', '网关', 'act'],
    ['appearance', '外观', 'colr'],
  ];
  const PERM_KEY = 'sansan-permission-full';
  const MANAGED_DENY = ['write', 'edit', 'apply_patch'];

  const S = {
    open: false,
    tab: 'model',
    data: {},
    loading: {},
    errors: {},
    stale: {},
    notice: null,
    form: { provider: '', apiKey: '', savedMask: '', modelId: '', modelSearch: '', baseUrl: '' },
    formInit: false,
    providerSearch: '',
    probeModels: [],
    probeFor: '',
    probing: false,
    saving: false,
    restarting: false,
    gwTick: 0,
    pluginBusy: '',
    delSkill: '',
    permissionFull: loadPerm(),
    permOpen: false,
    permAck: false,
    permSaving: false,
    ms: null,
    auth: null,
    models: [],
    secretMasks: {},
    reloadTimer: 0,
    built: false,
  };

  function errMsg(err) {
    return err && err.message ? err.message : String(err || '未知错误');
  }

  function loadPerm() {
    try { return localStorage.getItem(PERM_KEY) === '1'; } catch (_) { return false; }
  }
  function savePerm(full) {
    try { localStorage.setItem(PERM_KEY, full ? '1' : '0'); } catch (_) { /* ignore */ }
  }

  function normPath(v) {
    return String(v || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  }

  function fmtTokens(n) {
    const v = Number(n || 0);
    if (!v) return '';
    if (v >= 1000000) return (Math.round(v / 100000) / 10).toString().replace(/\.0$/, '') + 'M';
    if (v >= 1000) return Math.round(v / 1000) + 'K';
    return String(v);
  }

  function fmtWhen(v) {
    if (!v) return '';
    const n = typeof v === 'number' ? v : /^\d+$/.test(String(v)) ? Number(v) : Date.parse(v);
    if (!Number.isFinite(n)) return String(v);
    const d = new Date(n);
    return SC.pad2(d.getMonth() + 1) + '-' + SC.pad2(d.getDate()) + ' ' + SC.pad2(d.getHours()) + ':' + SC.pad2(d.getMinutes());
  }

  function gwStateText(state) {
    const map = { ready: '已连接', external: '已连接（沿用已有网关）', starting: '连接中' };
    return map[state] || '未连接';
  }

  function durText(ms) {
    const s = Math.max(0, Math.round(Number(ms || 0) / 1000));
    if (s < 60) return s + ' 秒';
    const m = Math.floor(s / 60);
    return m + ' 分 ' + (s % 60) + ' 秒';
  }

  /* 启动中时每秒重绘一次「已等待」，让等待可见而不是像卡死；离开该页自动停。 */
  function armGatewayTick() {
    if (S.gwTick) return;
    S.gwTick = setTimeout(() => {
      S.gwTick = 0;
      if (!S.open || S.tab !== 'gateway') return;
      const live = SC.store.gateway || {};
      if (live.state !== 'starting') return;
      renderBody();
    }, 1000);
  }

  function demoToast() {
    SC.toast('演示模式');
  }

  /* ── 目录 ─────────────────────────────────────────── */

  function catalog() {
    return (SC.catalog && SC.catalog.providers) || [];
  }
  function catalogEntry(id) {
    return catalog().find((p) => p && p.id === id) || null;
  }
  function catalogByConfig(id) {
    return catalog().find((p) => p && p.mode !== 'builtin' && (p.configId || p.id) === id) || null;
  }
  function effectiveProvider(p) {
    if (!p) return '';
    return p.mode === 'builtin' ? p.id : p.configId || p.id || 'custom';
  }
  function parsedProviders() {
    const ms = S.ms;
    const parsed = (ms && ms.parsed) || {};
    return (parsed.models && parsed.models.providers) || {};
  }
  function providerDisplayName(id) {
    const p = catalogEntry(id) || catalogByConfig(id);
    if (p) return p.name;
    const caps = (S.auth && S.auth.providerCapabilities) || [];
    const c = caps.find((x) => x && x.provider === id);
    return (c && (c.quickApiKeyGroupLabel || c.provider)) || id;
  }
  function providerConfigured(p) {
    const ms = S.ms;
    if (!ms || !p) return false;
    if (p.mode === 'builtin') return (ms.authProviders || []).includes(p.id);
    return (ms.customProviders || []).includes(p.configId || p.id);
  }
  function isCurrentProvider(p) {
    const ms = S.ms;
    return !!(ms && ms.provider && p && effectiveProvider(p) === ms.provider);
  }
  function modelRowsFor(p) {
    const rows = [];
    const seen = new Set();
    const add = (row) => {
      if (!row || !row[0] || seen.has(row[0])) return;
      seen.add(row[0]);
      rows.push(row);
    };
    if (!p) return rows;
    const catalogById = new Map((p.models || []).map((row) => [row[0], row]));
    if (S.probeFor && S.probeFor === probeKey(p)) {
      for (const id of S.probeModels || []) add(catalogById.get(id) || [id, id, 0, 0, 0, 0, 0]);
    }
    for (const row of p.models || []) add(row);
    if (p.mode === 'builtin') {
      for (const m of S.models || []) {
        if (!m || m.provider !== p.id) continue;
        add([m.id, m.name || m.id, Number(m.contextWindow || 0), 0, m.reasoning ? 1 : 0, 1, 0]);
      }
    }
    return rows;
  }
  function canProbeModels(p) {
    return !!p && (p.mode === 'local' || p.id === '__custom__') && (p.api || 'openai-completions') === 'openai-completions';
  }
  function probeKey(p) {
    const base = String(S.form.baseUrl || '').trim().replace(/\/+$/, '');
    return base + '|' + effectiveProvider(p);
  }

  /* ── 通用界面片段 ─────────────────────────────────── */

  function noticeHtml() {
    const n = S.notice;
    if (!n || !n.text) return '';
    return '<div class="st-notice ' + esc(n.kind || '') + '">' + esc(n.text) + '</div>';
  }

  function loadingLine() {
    return '<div class="st-line"><i class="ml info run"></i>正在读取…</div>';
  }
  function errLine(msg) {
    return '<div class="st-line err">' + esc(msg || '读取失败') + '</div>';
  }
  function emptyLine(msg) {
    return '<div class="st-line">' + esc(msg || '暂无内容') + '</div>';
  }

  function pane(title, inner) {
    return '<div class="st-pane"><div class="st-pane-h">' + esc(title) + '</div>' + inner + '</div>';
  }

  function card(title, inner, cls) {
    return '<div class="panel st-card' + (cls ? ' ' + cls : '') + '">' +
      (title ? '<div class="st-card-h">' + title + '</div>' : '') + inner + '</div>';
  }

  function kv(label, value, warn) {
    return '<div class="st-kv"><span>' + esc(label) + '</span><b' + (warn ? ' class="warn"' : '') + '>' + esc(value == null ? '' : value) + '</b></div>';
  }

  function refreshBtn(label) {
    return '<button class="btn sm" data-st-act="refresh">' + ic('restore') + esc(label || '刷新') + '</button>';
  }

  function tag(text, kind) {
    return '<span class="st-tag' + (kind ? ' ' + kind : '') + '">' + esc(text) + '</span>';
  }

  /* ── 模型与 API ───────────────────────────────────── */

  function maskOf(providerKey) {
    return (S.secretMasks && S.secretMasks[providerKey]) || '';
  }

  function modelRowHtml(row, selectedId) {
    const id = row[0];
    const name = row[1] || id;
    return '<button class="st-cand' + (id === selectedId ? ' on' : '') + '" data-st-act="pick-model" data-model-id="' + esc(id) + '" data-search="' + esc((id + ' ' + name).toLowerCase()) + '" title="' + esc(id) + '">' +
      '<span class="st-cand-name">' + esc(name) + '</span>' +
      (name !== id ? '<span class="st-cand-id">' + esc(id) + '</span>' : '') + '</button>';
  }

  function initModelForm() {
    if (!S.ms) return;
    const list = catalog();
    const ids = list.map((p) => p.id);
    const ms = S.ms;
    const parsed = parsedProviders();
    if (!S.formInit) {
      let target = null;
      if (ms.provider) {
        target = list.find((p) => p.mode === 'builtin' && p.id === ms.provider) ||
          list.find((p) => p.mode !== 'builtin' && (p.configId || p.id) === ms.provider) || null;
      }
      if (!target) target = list.find((p) => p.id === 'opencode-go') || list[0] || null;
      S.form.apiKey = '';
      S.form.modelSearch = '';
      if (target) {
        S.form.provider = target.id;
        const key = effectiveProvider(target);
        S.form.modelId = ms.provider && ms.provider === key ? ms.model || '' : '';
        const cfg = target.mode !== 'builtin' ? parsed[key] : null;
        S.form.baseUrl = target.mode === 'builtin' ? '' : (cfg && cfg.baseUrl) || target.baseUrl || '';
        S.form.savedMask = maskOf(key);
      }
      S.probeModels = [];
      S.probeFor = '';
      S.formInit = true;
    } else if (!ids.includes(S.form.provider)) {
      S.form.provider = ids[0] || 'opencode-go';
    }
  }

  function pickProvider(id) {
    const p = catalogEntry(id);
    if (!p) return;
    const ms = S.ms || {};
    const parsed = parsedProviders();
    const key = effectiveProvider(p);
    const cfg = p.mode !== 'builtin' ? parsed[key] : null;
    S.form.provider = p.id;
    S.form.apiKey = '';
    S.form.savedMask = maskOf(key);
    S.form.baseUrl = p.mode === 'builtin' ? '' : (cfg && cfg.baseUrl) || p.baseUrl || '';
    S.form.modelId = ms.provider && ms.provider === key ? ms.model || '' : '';
    S.form.modelSearch = '';
    S.probeModels = [];
    S.probeFor = '';
    S.probing = false;
    S.notice = null;
    renderBody();
  }

  function pickModel(id) {
    S.form.modelId = id || '';
    const input = $('#stModelId');
    if (input) input.value = S.form.modelId;
    $$('#stModelCands .st-cand').forEach((el) => el.classList.toggle('on', el.dataset.modelId === S.form.modelId));
  }

  function applyProviderFilter() {
    const grid = $('#stProviderList');
    if (!grid) return;
    const q = String(S.providerSearch || '').trim().toLowerCase();
    let shown = 0;
    grid.querySelectorAll('.st-prov').forEach((el) => {
      const show = !q || (el.dataset.search || '').includes(q);
      el.hidden = !show;
      if (show) shown += 1;
    });
    const empty = $('#stProviderEmpty');
    if (empty) empty.hidden = shown > 0;
    const count = $('#stProviderCount');
    if (count) count.textContent = '显示 ' + shown + ' / ' + catalog().length + ' 家';
  }

  function applyModelFilter() {
    const list = $('#stModelCands');
    if (!list) return;
    const q = String(S.form.modelSearch || '').trim().toLowerCase();
    let shown = 0;
    list.querySelectorAll('.st-cand').forEach((el) => {
      const show = !q || (el.dataset.search || '').includes(q);
      el.hidden = !show;
      if (show) shown += 1;
    });
    const empty = $('#stModelEmpty');
    if (empty) empty.hidden = shown > 0;
  }

  function renderModel() {
    const ms = S.ms;
    const gwState = (SC.store.gateway && SC.store.gateway.state) || '';
    const primary = (ms && ms.primary) || '';
    const gwOn = gwState === 'ready' || gwState === 'external';
    const statusCard = card('',
      '<div class="st-status">' +
        '<div class="st-status-main"><span>默认模型</span><b class="mono' + (primary ? '' : ' warn') + '">' + esc(primary || '尚未选择') + '</b></div>' +
        '<span class="st-tag ' + (gwOn ? 'ok' : 'off') + '">' + esc('网关 · ' + gwStateText(gwState)) + '</span>' +
      '</div>');
    const stateLine = S.errors.model ? errLine(S.errors.model) : S.loading.model && !S.ms ? loadingLine() : '';

    initModelForm();
    const list = catalog();
    const p = catalogEntry(S.form.provider) || list[0] || null;
    if (!p) return pane('模型与 API', noticeHtml() + stateLine + statusCard + emptyLine('模型目录为空'));

    const cards = list.map((item) => {
      const on = item.id === p.id;
      const configured = providerConfigured(item);
      const search = [item.id, item.name, item.configId || ''].concat((item.models || []).map((r) => r[0] + ' ' + r[1])).join(' ').toLowerCase();
      return '<button class="st-prov' + (on ? ' on' : '') + '" data-st-act="pick-provider" data-provider-id="' + esc(item.id) + '" data-search="' + esc(search) + '" title="' + esc(item.id) + '">' +
        '<span class="st-prov-name">' + esc(item.name) + '</span>' + (configured ? tag('已配置', 'ok') : '') + '</button>';
    }).join('');
    const catalogCard = card('服务商 <span class="n" id="stProviderCount"></span>',
      '<div class="st-prov-tools"><div class="flt st-search">' + ic('search') + '<input id="stProviderSearch" data-st-search type="search" value="' + esc(S.providerSearch || '') + '" placeholder="搜索服务商或模型" autocomplete="off" spellcheck="false"></div></div>' +
      '<div class="st-prov-grid" id="stProviderList">' + cards + '<div class="st-prov-empty" id="stProviderEmpty" hidden>没有匹配的服务商。</div></div>');

    const isBuiltin = p.mode === 'builtin';
    const providerKey = effectiveProvider(p);
    const parsed = parsedProviders();
    const existingCfg = !isBuiltin ? parsed[providerKey] || null : null;
    const configured = providerConfigured(p);
    const isCurrent = isCurrentProvider(p);
    const savedMask = maskOf(providerKey);
    const hasSavedKey = isBuiltin ? (configured || !!savedMask) : !!(existingCfg && existingCfg.apiKey) || !!savedMask;
    const rows = modelRowsFor(p);
    const selectedModel = String(S.form.modelId || '').trim();
    const datalist = '<datalist id="stModelList">' + rows.map((r) => '<option value="' + esc(r[0]) + '">' + esc((r[1] || r[0]) + (r[1] && r[1] !== r[0] ? ' · ' + r[0] : '')) + '</option>').join('') + '</datalist>';
    const candidates = rows.length
      ? '<div class="st-field st-model-pick"><span class="st-label">选择模型</span>' +
        '<div class="flt st-search st-model-search">' + ic('search') + '<input id="stModelSearch" type="search" value="' + esc(S.form.modelSearch || '') + '" placeholder="搜索模型" autocomplete="off" spellcheck="false"></div>' +
        '<div class="st-cands scroll" id="stModelCands">' + rows.slice(0, 240).map((r) => modelRowHtml(r, selectedModel)).join('') + '<div class="st-cand-empty" id="stModelEmpty" hidden>没有匹配的模型</div></div></div>'
      : '';
    const placeholder = (p.models && p.models[0] && p.models[0][0]) || (p.mode === 'local' ? '服务端显示的模型 ID' : '例如 gpt-4.1');
    const usingSavedMask = !S.form.apiKey && !!savedMask;
    const keyValue = S.form.apiKey || savedMask;
    const keyPlaceholder = hasSavedKey
      ? (savedMask ? savedMask : '已保存 · 输入新 Key 可替换')
      : p.mode === 'local' || p.id === '__custom__' ? '可留空（不发送鉴权）' : '粘贴 ' + p.name + ' 的 API Key';
    const canProbe = canProbeModels(p);
    const formCard = card('',
      '<div class="st-config-head">' +
        '<div class="st-config-title"><span>' + esc(p.name) + '</span>' + (configured ? tag('已配置', 'ok') : '') + (isCurrent ? tag('当前默认', 'ok') : '') + '</div>' +
        (p.doc ? '<button class="ib" data-st-act="open-doc" data-url="' + esc(p.doc) + '" title="使用文档">' + ic('out') + '</button>' : '') +
      '</div>' +
      '<label class="st-field"><span class="st-label">API Key</span><input class="st-inp groove' + (usingSavedMask ? ' masked' : '') + '" id="stApiKey" type="' + (usingSavedMask ? 'text' : 'password') + '" data-st-field="apiKey"' + (usingSavedMask ? ' data-masked="1"' : '') + ' value="' + esc(keyValue) + '" placeholder="' + esc(keyPlaceholder) + '" autocomplete="off" spellcheck="false"' + (usingSavedMask ? ' title="已保存的 API Key（仅显示首尾）"' : '') + '></label>' +
      (isBuiltin ? '' : '<div class="st-field"><span class="st-label">Base URL</span><div class="st-inline"><input class="st-inp groove" id="stBaseUrl" type="text" data-st-field="baseUrl" value="' + esc(S.form.baseUrl || '') + '" placeholder="' + esc(p.baseUrl || 'http://127.0.0.1:11434/v1') + '" spellcheck="false">' +
        (canProbe ? '<button class="btn sm" data-st-act="probe-models" ' + (S.probing ? 'disabled' : '') + '>' + ic('act') + (S.probing ? '读取中…' : '读取模型列表') + '</button>' : '') + '</div></div>') +
      '<label class="st-field"><span class="st-label">模型 ID</span><input class="st-inp groove" id="stModelId" type="text" list="stModelList" data-st-field="modelId" value="' + esc(S.form.modelId || '') + '" placeholder="' + esc(placeholder) + '" autocomplete="off" spellcheck="false">' + datalist + '</label>' +
      candidates +
      '<div class="st-actions"><button class="btn pri" data-st-act="save-model" ' + (S.saving ? 'disabled' : '') + '>' + (S.saving ? '正在保存…' : '保存并设为默认') + '</button><button class="btn sm" data-st-act="refresh" title="刷新状态">' + ic('restore') + '</button></div>');

    return pane('模型与 API', noticeHtml() + stateLine + statusCard + catalogCard + formCard);
  }

  /* ── 智能体 ──────────────────────────────────────── */

  function renderAgents() {
    if (S.loading.agents && !S.data.agents) return pane('智能体', loadingLine());
    if (S.errors.agents) return pane('智能体', noticeHtml() + errLine(S.errors.agents));
    if (!S.data.agents) return pane('智能体', loadingLine());
    const data = S.data.agents || { agents: [] };
    const items = (data.agents || []).map((a) => {
      const ident = a.identity || {};
      const model = a.model && (a.model.primary || (typeof a.model === 'string' ? a.model : ''));
      const subs = a.subagents && Array.isArray(a.subagents.allowAgents) && a.subagents.allowAgents.length ? a.subagents.allowAgents.join('、') : '';
      return '<div class="st-item"><div class="st-item-main">' +
        '<div class="st-item-h">' + esc(ident.name || a.name || a.id) + tag(a.id, 'off') + (a.id === data.defaultId ? tag('默认', 'ok') : '') + '</div>' +
        '<div class="st-item-sub">' + esc(model || '默认模型') + (subs ? ' · 委派：' + esc(subs) : ' · 不可委派') + (a.workspace ? ' · ' + esc(a.workspace) : '') + '</div>' +
        '</div></div>';
    }).join('');
    return pane('智能体', noticeHtml() + '<div class="st-actions">' + refreshBtn() + '</div>' + (items ? '<div class="st-list">' + items + '</div>' : emptyLine('暂无智能体')));
  }

  /* ── 技能 ───────────────────────────────────────── */

  function renderSkills() {
    if (S.loading.skills && !S.data.skills) return pane('技能', loadingLine());
    if (S.errors.skills) return pane('技能', noticeHtml() + errLine(S.errors.skills));
    if (!S.data.skills) return pane('技能', loadingLine());
    const d = S.data.skills || {};
    const list = ((d.status && d.status.skills) || []).slice();
    const ready = list.filter((s) => s.eligible && !s.disabled && !s.blockedByAllowlist).length;
    const aiInfo = d.ai || null;
    const aiDir = normPath(aiInfo && aiInfo.dir);
    const aiListed = Array.isArray(aiInfo && aiInfo.skills) ? aiInfo.skills : [];
    const aiMade = list.filter((s) => aiDir && normPath(s.filePath).startsWith(aiDir + '\\'));
    const aiRows = [];
    aiListed.forEach((x) => {
      const name = typeof x === 'string' ? x : x && (x.name || x.skillKey);
      if (name && !aiRows.some((r) => r.name === name)) aiRows.push({ name, desc: (x && x.description) || '' });
    });
    aiMade.forEach((s) => {
      const name = s.name || s.skillKey;
      if (!name) return;
      if (!aiRows.some((r) => r.name === name)) aiRows.push({ name, desc: s.description || '' });
    });
    const aiCard = aiRows.length
      ? card('AI 自造 <span class="n">' + aiRows.length + '</span>', '<div class="st-list">' + aiRows.map((r) =>
        '<div class="st-item"><div class="st-item-main"><div class="st-item-h">' + esc(r.name) + tag('AI 自造', 'ok') + '</div>' +
        (r.desc ? '<div class="st-item-sub">' + esc(String(r.desc).slice(0, 96)) + '</div>' : '') + '</div>' +
        '<button class="btn sm" data-st-act="delete-ai-skill" data-name="' + esc(r.name) + '" ' + (S.delSkill ? 'disabled' : '') + '>' + (S.delSkill === r.name ? '删除中…' : '删除') + '</button></div>').join('') + '</div>')
      : '';
    const summary = card('', kv('技能总数', list.length) + kv('当前可用', ready));
    const sorted = list.slice().sort((a, b) => Number(!!b.eligible) - Number(!!a.eligible) || String(a.name || '').localeCompare(String(b.name || '')));
    const items = sorted.slice(0, 160).map((s) => {
      const m = s.missing || {};
      const miss = [];
      for (const k of ['bins', 'anyBins', 'env', 'config', 'os']) if (Array.isArray(m[k]) && m[k].length) miss.push(...m[k]);
      let badge = tag('可用', 'ok');
      if (s.blockedByAllowlist) badge = tag('未在允许清单', 'off');
      else if (s.disabled) badge = tag('已停用', 'off');
      else if (!s.eligible) badge = tag('未就绪', 'warn');
      const name = s.name || s.skillKey || 'skill';
      const ai = aiRows.some((r) => r.name === name);
      return '<div class="st-item"><div class="st-item-main">' +
        '<div class="st-item-h">' + esc(name) + badge + (s.bundled ? tag('内置') : '') + (ai ? tag('AI 自造', 'ok') : '') + (miss.length ? tag('缺 ' + miss.slice(0, 4).join('、'), 'off') : '') + '</div>' +
        (s.description ? '<div class="st-item-sub">' + esc(String(s.description).slice(0, 96)) + '</div>' : '') +
        '</div></div>';
    }).join('');
    const more = list.length > 160 ? '<div class="st-tip">另有 ' + (list.length - 160) + ' 项未展开</div>' : '';
    return pane('技能', noticeHtml() + '<div class="st-actions">' + refreshBtn() + '</div>' + aiCard + summary + (items ? '<div class="st-list">' + items + '</div>' : emptyLine('暂无技能')) + more);
  }

  /* ── 插件 ───────────────────────────────────────── */

  function renderPlugins() {
    if (S.loading.plugins && !S.data.plugins) return pane('插件', loadingLine());
    if (S.errors.plugins) return pane('插件', noticeHtml() + errLine(S.errors.plugins));
    if (!S.data.plugins) return pane('插件', loadingLine());
    const all = (S.data.plugins && S.data.plugins.plugins) || [];
    const core = new Set(['occupancy', 'task-warden', 'sansan-roles']);
    const installed = all.filter((p) => p && (p.installed || p.enabled || (p.runtime && p.runtime.state && p.runtime.state !== 'unloaded')));
    installed.sort((a, b) => Number(core.has(b.id)) - Number(core.has(a.id)) || Number(!!b.enabled) - Number(!!a.enabled) || String(a.name || a.id).localeCompare(String(b.name || b.id)));
    const enabledCount = installed.filter((p) => p.enabled).length;
    const summary = card('', kv('已安装', installed.length) + kv('已启用', enabledCount));
    const items = installed.slice(0, 140).map((p) => {
      const enabled = !!p.enabled;
      const stateText = enabled ? '已启用' : p.state === 'disabled' ? '已停用' : p.state || '未启用';
      const busy = S.pluginBusy === p.id;
      return '<div class="st-item"><div class="st-item-main">' +
        '<div class="st-item-h">' + esc(p.name || p.id) + tag(p.id, 'off') + (core.has(p.id) ? tag('核心', 'ok') : '') + tag(stateText, enabled ? 'ok' : 'off') + (p.version ? tag('v' + p.version, 'off') : '') + '</div>' +
        (p.description ? '<div class="st-item-sub">' + esc(String(p.description).slice(0, 88)) + '</div>' : '') +
        '</div><button class="btn sm" data-st-act="toggle-plugin" data-id="' + esc(p.id) + '" data-enable="' + (enabled ? '0' : '1') + '" ' + (S.pluginBusy ? 'disabled' : '') + '>' + (busy ? '处理中…' : enabled ? '停用' : '启用') + '</button></div>';
    }).join('');
    return pane('插件', noticeHtml() + '<div class="st-actions">' + refreshBtn() + '<span class="st-tip inline">启用或停用后重启网关生效</span></div>' + summary + (items ? '<div class="st-list">' + items + '</div>' : emptyLine('暂无插件')));
  }

  /* ── 通道 ───────────────────────────────────────── */

  function renderChannels() {
    if (S.loading.channels && !S.data.channels) return pane('通道', loadingLine());
    if (S.errors.channels) return pane('通道', noticeHtml() + errLine(S.errors.channels));
    if (!S.data.channels) return pane('通道', loadingLine());
    const data = S.data.channels || {};
    const labels = data.channelLabels || {};
    const order = Array.isArray(data.channelOrder) && data.channelOrder.length ? data.channelOrder.slice() : Object.keys(data.channels || {});
    const accounts = data.channelAccounts || {};
    for (const id of Object.keys(accounts)) if (!order.includes(id)) order.push(id);
    const rows = [];
    for (const id of order) {
      const acc = accounts[id];
      const list = Array.isArray(acc) ? acc : acc && typeof acc === 'object' ? Object.values(acc) : [];
      const label = labels[id] || id;
      rows.push('<div class="st-group-h"><span>' + esc(label) + '</span><span class="n mono">' + esc(id + ' · ' + list.length) + '</span></div>');
      if (!list.length) {
        rows.push('<div class="st-item"><div class="st-item-main"><div class="st-item-h">' + esc(label) + tag('未连接', 'off') + '</div></div></div>');
        continue;
      }
      for (const a of list) {
        const name = a.name || a.label || a.accountId || a.id || '账号';
        const connected = a.connected === true || a.status === 'connected' || (a.probe && a.probe.ok === true);
        rows.push('<div class="st-item"><div class="st-item-main"><div class="st-item-h">' + esc(label) + ' · ' + esc(name) + tag(connected ? '已连接' : '未连接', connected ? 'ok' : 'off') + '</div>' +
          '<div class="st-item-sub">' + esc(a.status || a.mode || '') + (a.lastInboundAt ? ' · 最近接收 ' + esc(fmtWhen(a.lastInboundAt)) : '') + '</div></div></div>');
      }
    }
    return pane('通道', noticeHtml() +
      '<div class="st-actions">' + refreshBtn() +
      '<button class="btn sm" data-st-act="open-path" data-kind="state">' + ic('folder') + '配置目录</button>' +
      '<button class="btn sm" data-st-act="open-path" data-kind="logs">' + ic('doc') + '日志目录</button></div>' +
      (rows.length ? rows.join('') : emptyLine('暂无通道')));
  }

  /* ── 会话 ───────────────────────────────────────── */

  function renderSessions() {
    if (S.loading.sessions && !S.data.sessions) return pane('会话', loadingLine());
    if (S.errors.sessions) return pane('会话', noticeHtml() + errLine(S.errors.sessions));
    if (!S.data.sessions) return pane('会话', loadingLine());
    const data = S.data.sessions || { sessions: [] };
    const list = (data.sessions || []).slice(0, 60);
    const items = list.map((s) => {
      const model = (s.modelProvider ? s.modelProvider + '/' : '') + (s.model || s.modelDisplayName || '');
      const titleText = s.label || s.title || (s.isMain ? '主会话 · ' + s.agentId : s.key);
      const count = s.messageCount != null ? s.messageCount : s.totalMessages != null ? s.totalMessages : '';
      return '<div class="st-item"><div class="st-item-main">' +
        '<div class="st-item-h">' + esc(titleText) + (s.agentId ? tag(s.agentId, 'off') : '') + (s.isMain ? tag('主会话', 'ok') : '') + '</div>' +
        '<div class="st-item-sub mono">' + esc(s.key || '') + '</div>' +
        '<div class="st-item-sub">' + (s.updatedAt ? '更新于 ' + esc(fmtWhen(s.updatedAt)) : '') + (model ? ' · 模型 ' + esc(model) : '') + (count !== '' ? ' · ' + esc(String(count)) + ' 条消息' : '') + '</div>' +
        (s.lastMessagePreview ? '<div class="st-item-sub">' + esc(String(s.lastMessagePreview).replace(/\s+/g, ' ').slice(0, 120)) + '</div>' : '') +
        '</div></div>';
    }).join('');
    return pane('会话', noticeHtml() + '<div class="st-actions">' + refreshBtn() + '<span class="st-tip inline">共 ' + esc(String(data.totalCount != null ? data.totalCount : list.length)) + ' 个会话</span></div>' +
      (items ? '<div class="st-list">' + items + '</div>' : emptyLine('暂无会话')));
  }

  /* ── 权限 ───────────────────────────────────────── */

  const WARN_SVG = '<svg class="i st-warn-ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.1L14.3 13.2H1.7z"/><path d="M8 6.2v3.2M8 11.5h.01"/></svg>';

  function renderPermissions() {
    const full = !!S.permissionFull;
    const busy = !!S.permSaving;
    return pane('权限', noticeHtml() +
      '<div class="panel st-card"><div class="st-perm-row">' +
        '<div class="st-perm-main"><div class="st-perm-title">' + ic('lock') + '完全权限 ' + tag(full ? '已启用' : '默认关闭', full ? 'warn' : 'ok') + '</div>' +
        '<div class="st-perm-note">' + (full ? '已放开 write / edit / apply_patch，可随时关闭。' : 'write / edit / apply_patch 受限，敏感操作需确认。') + '</div></div>' +
        '<button class="toggle' + (full ? ' on' : '') + '" role="switch" aria-checked="' + (full ? 'true' : 'false') + '" data-st-act="perm-switch" title="完全权限默认关闭；开启前需确认风险" ' + (busy ? 'disabled' : '') + '></button>' +
      '</div></div>');
  }

  function renderPerm() {
    const host = $('#stPermHost');
    if (!host) return;
    const busy = !!S.permSaving;
    host.innerHTML = '<div class="st-mask" id="stPermMask" ' + (S.permOpen ? '' : 'hidden') + '>' +
      '<div class="st-dialog glass" role="dialog" aria-modal="true" aria-labelledby="stPermTitle">' +
        '<div class="st-dialog-h"><span class="st-warn">' + WARN_SVG + '</span><div class="st-dialog-title" id="stPermTitle">确认启用完全权限？</div>' +
        '<button class="ib st-dialog-x" data-st-perm-act="cancel" title="取消" ' + (busy ? 'disabled' : '') + '>' + ic('x') + '</button></div>' +
        '<div class="st-dialog-body">启用完全权限后，新会话将减少确认步骤，并且可以直接执行更多操作，包括敏感操作、文件修改或外部命令。仅建议在你信任后续任务时使用。</div>' +
        '<label class="st-ack"><input type="checkbox" id="stPermAck" ' + (S.permAck ? 'checked' : '') + ' ' + (busy ? 'disabled' : '') + '><span>我已了解风险，并愿意继续</span></label>' +
        '<div class="st-dialog-actions"><button class="btn" data-st-perm-act="cancel" ' + (busy ? 'disabled' : '') + '>取消</button>' +
        '<button class="btn pri" data-st-perm-act="enable" ' + (S.permOpen && S.permAck && !busy ? '' : 'disabled') + '>' + (busy ? '正在启用…' : '启用完全权限') + '</button></div>' +
      '</div></div>';
  }

  function openPerm() {
    S.permOpen = true;
    S.permAck = false;
    renderPerm();
    const ack = $('#stPermAck');
    if (ack) { try { ack.focus(); } catch (_) { /* ignore */ } }
  }

  function closePerm() {
    if (S.permSaving) return;
    S.permOpen = false;
    S.permAck = false;
    renderPerm();
  }

  async function setPermission(full) {
    if (S.permSaving) return;
    const next = !!full;
    S.permSaving = true;
    if (next) { S.permOpen = true; S.permAck = true; }
    renderBody();
    try {
      if (!SC.demo.on) {
        const cfg = await api.rpc('config.get', {});
        const cur = ((((cfg && cfg.parsed) || {}).tools || {}).deny || []).map((x) => String(x));
        const base = cur.filter((x) => !MANAGED_DENY.includes(x));
        const nextDeny = next ? base : base.concat(MANAGED_DENY);
        await api.rpc('config.patch', { raw: JSON.stringify({ tools: { deny: nextDeny } }), baseHash: cfg && cfg.hash, replacePaths: ['tools.deny'] }, { timeoutMs: 30000 });
      }
      S.permissionFull = next;
      savePerm(next);
      S.notice = { kind: 'ok', text: next ? '已启用完全权限。' : '已关闭完全权限，恢复标准权限。' };
    } catch (err) {
      S.notice = { kind: 'err', text: '权限设置失败：' + errMsg(err) };
    }
    S.permSaving = false;
    S.permOpen = false;
    S.permAck = false;
    renderBody();
  }

  /* ── 网关 ───────────────────────────────────────── */

  function pathRow(label, kind, value) {
    return '<div class="st-path"><span class="st-path-l">' + esc(label) + '</span><code class="st-path-v mono">' + esc(value || '--') + '</code>' +
      '<button class="ib" data-st-act="open-path" data-kind="' + esc(kind) + '" title="打开" ' + (value ? '' : 'disabled') + '>' + ic('folder') + '</button></div>';
  }

  function renderGateway() {
    if (S.loading.gateway && !S.data.gateway) return pane('网关', loadingLine());
    if (S.errors.gateway) return pane('网关', noticeHtml() + errLine(S.errors.gateway));
    if (!S.data.gateway) return pane('网关', loadingLine());
    const d = S.data.gateway || {};
    const info = d.info || {};
    const gw = info.gateway || {};
    const live = SC.store.gateway || {};
    const state = live.state && live.state !== 'unknown' ? live.state : gw.state || 'unknown';
    const rpcReady = !!(live.rpcReady || gw.rpcReady);
    const loaded = d.health && d.health.plugins && Array.isArray(d.health.plugins.loaded) ? d.health.plugins.loaded : null;
    const userData = gw.userData || '';
    const logDir = gw.logPath ? String(gw.logPath).replace(/[\\/][^\\/]+$/, '') : userData ? userData + '\\logs' : '';
    const workspace = gw.agentHome ? String(gw.agentHome).replace(/[\\/]+$/, '') + '\\workspace' : '';
    const logs = (d.logs && (d.logs.lines || d.logs.logs || d.logs.text)) || '';
    const logText = Array.isArray(logs) ? logs.join('\n') : typeof logs === 'string' ? logs : '';
    const canRestart = state !== 'external' && (gw.pid || state === 'ready' || state === 'starting');
    const since = Number(live.since) || 0;
    const waiting = state === 'starting' && since ? ' · 已等待 ' + durText(Date.now() - since) : '';
    const kvCard = card('',
      kv('运行状态', gwStateText(state) + (gw.detail ? ' · ' + gw.detail : '') + waiting, state !== 'ready' && state !== 'external') +
      kv('RPC', rpcReady ? '已连接' : '未连接', !rpcReady) +
      (loaded ? kv('已加载插件', loaded.length + ' 个') : '') +
      kv('应用版本', (info.version || '--') + (info.packaged ? '' : '（开发）')));
    const pathsCard = card('路径',
      pathRow('状态', 'state', gw.stateDir) +
      pathRow('日志', 'logs', logDir) +
      pathRow('用户数据', 'userData', userData) +
      pathRow('工作区', 'workspace', workspace));
    const actions = '<div class="st-actions">' +
      '<button class="btn pri" data-st-act="restart-gateway" ' + (S.restarting || !canRestart ? 'disabled' : '') + '>' + (S.restarting ? '正在重启…' : '重启网关') + '</button>' +
      refreshBtn() + '</div>';
    const errs = [d.healthError ? '健康检查：' + d.healthError : '', d.logsError ? '日志读取：' + d.logsError : ''].filter(Boolean);
    const logCard = card('最近日志', logText ? '<pre class="st-pre scroll">' + esc(logText) + '</pre>' : emptyLine('暂无日志' + (d.logsError ? '：' + d.logsError : '')));
    if (state === 'starting') armGatewayTick();
    return pane('网关', noticeHtml() + (errs.length ? '<div class="st-notice warn">' + esc(errs.join('；')) + '</div>' : '') + kvCard + pathsCard + actions + logCard);
  }

  /* ── 外观 ───────────────────────────────────────── */

  function renderAppearance() {
    const cur = SC.theme.current;
    const rows = [
      ['light', '暖纸浅色', 'sw-light'],
      ['iron', '工业青铁', 'sw-iron'],
      ['postal', '军邮橄榄', 'sw-postal'],
      ['dark', '熏黑暗色', 'sw-dark'],
    ].map(([id, label, sw]) => '<button class="tr' + (cur === id ? ' on' : '') + '" data-th="' + id + '"><i class="' + sw + '"></i>' + esc(label) + '<span class="ml done"></span></button>').join('');
    const ringOn = !!(SC.ring && SC.ring.enabled);
    const ringRow = '<div class="tr st-ring-row' + (ringOn ? '' : ' off') + '"><i class="st-ring-ic"></i>外圈包边' +
      '<button class="toggle' + (ringOn ? ' on' : '') + '" role="switch" aria-checked="' + (ringOn ? 'true' : 'false') + '" data-st-act="ring-toggle"></button></div>';
    const stay = S.stay;
    const stayRow = (act, label, on) => '<div class="tr st-ring-row' + (on ? '' : ' off') + '"><i class="st-row-ic">' + ic(act === 'tray-toggle' ? 'min' : 'power') + '</i>' + esc(label) +
      '<button class="toggle' + (on ? ' on' : '') + '" role="switch" aria-checked="' + (on ? 'true' : 'false') + '" data-st-act="' + act + '"></button></div>';
    // 语言：默认英文，切回中文直接由源码渲染（i18n.js 负责还原原文）
    const langCur = (window.SansanLang && window.SansanLang.lang) || 'en';
    const langRow = '<div class="tr st-ring-row"><i class="st-row-ic">' + ic('colr') + '</i>语言 Language' +
      '<span class="wm-row" style="margin-left:auto;gap:6px">' +
      '<button class="wm-chip' + (langCur === 'en' ? ' on' : '') + '" data-st-act="lang-en">English</button>' +
      '<button class="wm-chip' + (langCur === 'zh' ? ' on' : '') + '" data-st-act="lang-zh">中文</button></span></div>';
    const stayCard = stay
      ? '<div class="panel st-card st-themes"><div class="st-card-h">常驻与启动</div>' +
        stayRow('tray-toggle', '关闭窗口最小化到托盘', stay.closeToTray) +
        stayRow('autostart-toggle', '开机后台常驻（预热网关，窗口不自动弹出）', stay.autoStart) + '</div>'
      : '';
    return pane('外观', '<div class="panel st-card st-themes"><div class="st-card-h">主题</div>' + rows + ringRow + langRow + '</div>' + stayCard);
  }

  async function loadStay() {
    const bridge = window.sansanDesktop;
    if (!bridge || !bridge.uiSettings || !bridge.autostart) { S.stay = null; return; }
    try {
      const [ui, auto] = await Promise.all([bridge.uiSettings.get(), bridge.autostart.get()]);
      S.stay = {
        closeToTray: !!(ui && ui.settings && ui.settings.closeToTray),
        autoStart: !!(auto && auto.enabled),
      };
    } catch (_) {
      S.stay = null;
    }
  }

  async function toggleStay(key) {
    const bridge = window.sansanDesktop;
    if (!bridge || !S.stay || S.stayBusy) return;
    S.stayBusy = key;
    try {
      if (key === 'closeToTray') {
        const r = await bridge.uiSettings.set({ closeToTray: !S.stay.closeToTray });
        if (r && r.ok) S.stay.closeToTray = !!(r.settings && r.settings.closeToTray);
      } else {
        const r = await bridge.autostart.set(!S.stay.autoStart);
        if (r && r.ok) S.stay.autoStart = !!r.enabled;
        else S.notice = { kind: 'err', text: '开机自启设置失败：' + ((r && r.error) || '未知错误') };
      }
    } catch (err) {
      S.notice = { kind: 'err', text: '设置失败：' + errMsg(err) };
    }
    S.stayBusy = '';
    renderBody();
  }

  /* ── 渲染 ───────────────────────────────────────── */

  function tabHtml() {
    switch (S.tab) {
      case 'model': return renderModel();
      case 'agents': return renderAgents();
      case 'skills': return renderSkills();
      case 'plugins': return renderPlugins();
      case 'channels': return renderChannels();
      case 'sessions': return renderSessions();
      case 'permissions': return renderPermissions();
      case 'gateway': return renderGateway();
      default: return renderAppearance();
    }
  }

  function navHtml() {
    return NAV.map(([id, label, icon]) =>
      '<button data-st-tab="' + id + '" class="' + (S.tab === id ? 'on' : '') + '">' + ic(icon) + '<span>' + esc(label) + '</span></button>').join('');
  }

  function shellHtml() {
    return '<div class="st-shell">' +
      '<header class="st-head"><span class="st-title">设置</span><button class="ib st-close" data-st-close title="关闭">' + ic('x') + '</button></header>' +
      '<div class="st-main"><nav class="st-nav" aria-label="设置分类">' + navHtml() + '</nav>' +
      '<div class="st-body scroll" id="stBody" role="region" aria-label="设置内容"></div></div>' +
      '</div><div id="stPermHost"></div>';
  }

  function buildShell() {
    const pop = $('#setPop');
    if (!pop) return false;
    pop.innerHTML = shellHtml();
    S.built = true;
    return true;
  }

  function updateNav() {
    $$('#setPop [data-st-tab]').forEach((b) => b.classList.toggle('on', b.dataset.stTab === S.tab));
  }

  function renderBody(resetScroll) {
    const body = $('#stBody');
    if (!body) return;
    updateNav();
    let html;
    try {
      html = tabHtml();
    } catch (err) {
      html = '<div class="st-line err">' + esc('渲染失败：' + errMsg(err)) + '</div>';
    }
    const top = resetScroll ? 0 : body.scrollTop;
    body.innerHTML = html;
    body.scrollTop = top;
    renderPerm();
    if (S.tab === 'model') { applyProviderFilter(); applyModelFilter(); }
  }

  /* ── 演示数据 ─────────────────────────────────────── */

  function demoData(tab) {
    const now = Date.now();
    if (tab === 'agents') {
      return { defaultId: 'coordinator', agents: [
        { id: 'coordinator', identity: { name: '总调度' }, model: { primary: 'opencode-go/subq-savant-1.4-free' }, subagents: { allowAgents: ['nova', 'orbit'] } },
        { id: 'nova', identity: { name: 'Nova' }, model: { primary: 'opencode-go/kimi-k3' }, subagents: { allowAgents: [] } },
        { id: 'orbit', identity: { name: 'Orbit' }, model: { primary: 'opencode-go/deepseek-v4-pro' }, subagents: { allowAgents: ['nova'] } },
      ] };
    }
    if (tab === 'skills') {
      return {
        status: { skills: [
          { name: 'rust-refactor', description: '整理 Rust 重构步骤与验证', eligible: true, filePath: 'skills/rust-refactor/SKILL.md' },
          { name: 'code-review', description: '按 diff 做代码审查', eligible: true, bundled: true },
          { name: 'pdf-extract', description: '抽取 PDF 文本', eligible: false, missing: { bins: ['pdftotext'] } },
          { name: 'figma-sync', description: '同步设计稿', disabled: true },
        ] },
        ai: { ok: true, dir: '%APPDATA%\\Sansan\\ai-skills', skills: [{ name: 'self-check', description: '提交前自检清单' }] },
      };
    }
    if (tab === 'plugins') {
      return { plugins: [
        { id: 'task-warden', name: 'task-warden', version: '2.4.0', description: '工序内核', enabled: true, installed: true },
        { id: 'occupancy', name: 'occupancy', version: '1.8.2', description: '并行占位与行数守恒', enabled: true, installed: true },
        { id: 'workbench-mcp', name: 'workbench-mcp', version: '0.6.0', description: 'MCP 控制桥', enabled: true, installed: true },
        { id: 'figma-bridge', name: 'figma-bridge', version: '0.2.0', description: '设计稿读取', enabled: false, installed: true, state: 'disabled' },
      ] };
    }
    if (tab === 'channels') {
      return {
        channelLabels: { telegram: 'Telegram', discord: 'Discord', slack: 'Slack' },
        channelOrder: ['telegram', 'discord', 'slack'],
        channelAccounts: {
          telegram: [{ name: '@sansan_bot', connected: true, status: 'connected', lastInboundAt: now - 120000 }],
          discord: [{ name: 'Sansan 工作室', status: 'configured' }],
          slack: [],
        },
      };
    }
    if (tab === 'sessions') {
      return { totalCount: 3, sessions: [
        { key: 'agent:coordinator:main', label: '总调度', agentId: 'coordinator', isMain: true, model: 'subq-savant-1.4-free', modelProvider: 'opencode-go', updatedAt: now - 60000, messageCount: 24, lastMessagePreview: '把设置面板接进控制台' },
        { key: 'agent:coordinator:ui-nova', label: 'Nova', agentId: 'coordinator', model: 'kimi-k3', modelProvider: 'opencode-go', updatedAt: now - 300000, messageCount: 12 },
        { key: 'agent:coordinator:ui-orbit', agentId: 'coordinator', model: 'deepseek-v4-pro', modelProvider: 'opencode-go', updatedAt: now - 3600000, messageCount: 8 },
      ] };
    }
    if (tab === 'gateway') {
      return {
        info: { version: '0.7.0', packaged: false, gateway: {
          state: 'ready', rpcReady: true, pid: 4321,
          agentHome: '<安装目录>\\resources\\agent',
          stateDir: '%APPDATA%\\Sansan\\state',
          logPath: '%APPDATA%\\Sansan\\logs\\gateway.log',
          userData: '%APPDATA%\\Sansan',
        } },
        health: { plugins: { loaded: ['task-warden', 'occupancy', 'sansan-roles', 'workbench-mcp'] } },
        logs: { lines: ['[16:40:02] gateway ready · ws://127.0.0.1:18789', '[16:40:03] rpc connected · agent coordinator', '[16:41:12] config.patch agents.defaults.model.primary', '[16:42:30] plugin occupancy enabled'] },
      };
    }
    return {};
  }

  /* ── 加载 ───────────────────────────────────────── */

  async function loadTabData(tab) {
    if (tab === 'model') {
      const [cfg, auth] = await Promise.all([api.rpc('config.get', {}), api.rpc('models.authStatus', {})]);
      let models = [];
      try {
        const ml = await api.rpc('models.list', { view: 'all' });
        models = (ml && ml.models) || [];
      } catch (_) { /* 模型目录读取失败时仍可手工填写模型 ID */ }
      let secretMasks = {};
      try {
        const sm = await api.secretMasks();
        if (sm && sm.ok && sm.providers) secretMasks = sm.providers;
      } catch (_) { /* 读取不到掩码时仍可手动输入新 Key */ }
      S.auth = auth;
      S.models = models;
      S.secretMasks = secretMasks;
      applyModelStatus(cfg, auth);
      return { config: cfg, auth, models };
    }
    if (tab === 'agents') return api.rpc('agents.list', {});
    if (tab === 'skills') {
      const status = await api.rpc('skills.status', {}, { timeoutMs: 30000 });
      let ai = null;
      try { ai = await api.aiSkills.info(); } catch (_) { /* 无 AI 技能目录时忽略 */ }
      return { status, ai };
    }
    if (tab === 'plugins') return api.rpc('plugins.list', {});
    if (tab === 'channels') return api.rpc('channels.status', {});
    if (tab === 'sessions') return api.rpc('sessions.list', { limit: 50, includeLastMessage: true });
    if (tab === 'gateway') {
      let info = null;
      try { info = await api.info(); } catch (_) { /* ignore */ }
      const out = { info, health: null, logs: null, healthError: '', logsError: '' };
      try { out.health = await api.rpc('health', {}, { timeoutMs: 8000 }); } catch (err) { out.healthError = errMsg(err); }
      try { out.logs = await api.rpc('logs.tail', { limit: 80 }, { timeoutMs: 8000 }); } catch (err) { out.logsError = errMsg(err); }
      return out;
    }
    return {};
  }

  function applyModelStatus(cfg, auth) {
    const parsed = (cfg && cfg.parsed) || {};
    const defaults = (parsed.agents && parsed.agents.defaults) || {};
    let primary = '';
    if (typeof defaults.model === 'string') primary = defaults.model;
    else if (defaults.model && typeof defaults.model.primary === 'string') primary = defaults.model.primary;
    const parts = primary.includes('/') ? primary.split('/') : ['', primary];
    const provider = parts.shift();
    const model = parts.join('/');
    const authProviders = ((auth && auth.providers) || []).map((p) => p.provider).filter(Boolean);
    const customProviders = Object.keys(((parsed.models && parsed.models.providers) || {}));
    const providers = Array.from(new Set(authProviders.concat(customProviders)));
    S.ms = { primary, provider, model, providers, authProviders, customProviders, parsed };
  }

  async function ensureTab(tab, force) {
    if (!tab) tab = S.tab;
    if (SC.demo.on) {
      if (!S.data[tab]) S.data[tab] = demoData(tab);
      if (S.open && S.tab === tab) renderBody();
      return;
    }
    if (S.loading[tab]) return;
    if (!force && S.data[tab] && !S.stale[tab]) {
      if (S.open && S.tab === tab) renderBody();
      return;
    }
    S.loading[tab] = true;
    delete S.errors[tab];
    if (S.open && S.tab === tab) renderBody();
    try {
      const data = await loadTabData(tab);
      S.data[tab] = data;
      delete S.stale[tab];
    } catch (err) {
      S.errors[tab] = errMsg(err);
    }
    S.loading[tab] = false;
    if (S.open && S.tab === tab) renderBody();
  }

  function markStale(tab) {
    delete S.data[tab];
    S.stale[tab] = true;
    if (!S.open || S.tab !== tab) return;
    if (S.reloadTimer) clearTimeout(S.reloadTimer);
    S.reloadTimer = setTimeout(() => {
      S.reloadTimer = 0;
      if (!S.open || S.tab !== tab) return;
      const active = document.activeElement;
      if (active && active.closest && active.closest('#setPop') && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) return;
      ensureTab(tab, true);
    }, 500);
  }

  function switchTab(tab) {
    if (!NAV.some((n) => n[0] === tab)) return;
    if (S.tab === tab) { ensureTab(tab); return; }
    S.tab = tab;
    S.notice = null;
    renderBody(true);
    ensureTab(tab);
  }

  /* ── 操作 ───────────────────────────────────────── */

  async function patchConfig(patch) {
    const cfg = await api.rpc('config.get', {});
    return api.rpc('config.patch', { raw: JSON.stringify(patch), baseHash: cfg && cfg.hash }, { timeoutMs: 30000 });
  }

  async function probeModels() {
    if (S.probing) return;
    if (SC.demo.on) return demoToast();
    const p = catalogEntry(S.form.provider);
    if (!p || p.mode === 'builtin') return;
    const rawBase = String(S.form.baseUrl || '').trim();
    if (!rawBase) {
      S.notice = { kind: 'err', text: '请先填写 Base URL' };
      renderBody();
      return;
    }
    S.probing = true;
    S.notice = { kind: '', text: '正在读取 ' + rawBase + ' 的模型列表…' };
    renderBody();
    try {
      const res = await api.probeModels(rawBase);
      if (!res || !res.ok) throw new Error((res && res.error) || '读取失败');
      const models = Array.isArray(res.models) ? res.models.filter((x) => typeof x === 'string' && x.trim()) : [];
      S.probeModels = Array.from(new Set(models)).slice(0, 200);
      S.probeFor = probeKey(p);
      let picked = '';
      if (!String(S.form.modelId || '').trim() && S.probeModels.length) {
        S.form.modelId = S.probeModels[0];
        picked = S.probeModels[0];
      }
      S.notice = { kind: 'ok', text: S.probeModels.length ? '已读取 ' + S.probeModels.length + ' 个模型' + (picked ? '，已填入 ' + picked : '') : '服务已响应，但没有返回模型列表' };
    } catch (err) {
      const msg = errMsg(err);
      S.notice = { kind: 'err', text: '读取模型列表失败：' + (/aborted|timeout|abort|超时/i.test(msg) ? '连接超时' : msg) };
    }
    S.probing = false;
    renderBody();
  }

  async function saveModel() {
    if (S.saving) return;
    if (SC.demo.on) return demoToast();
    const p = catalogEntry(S.form.provider);
    const ms = S.ms || {};
    const parsed = ms.parsed || {};
    const parsedMap = (parsed.models && parsed.models.providers) || {};
    const isBuiltin = !!p && p.mode === 'builtin';
    const providerKey = p ? effectiveProvider(p) : String(S.form.provider || '');
    const typedKey = String(S.form.apiKey || '').trim();
    const savedMask = String(S.form.savedMask || maskOf(providerKey));
    const apiKey = typedKey && typedKey !== savedMask ? typedKey : '';
    const modelId = String(S.form.modelId || '').trim();
    const rawBase = isBuiltin ? '' : String(S.form.baseUrl || '').trim() || (p && p.baseUrl) || '';
    const baseUrl = rawBase.replace(/\/+$/, '');
    const existingCfg = !isBuiltin ? parsedMap[providerKey] || null : null;
    const hasExistingKey = !!(existingCfg && existingCfg.apiKey) || !!maskOf(providerKey);
    const builtinConfigured = isBuiltin && ((ms.authProviders || []).includes(providerKey) || !!maskOf(providerKey));
    const errs = [];
    if (!p) errs.push('请选择服务商');
    if (!modelId) errs.push('请填写或选择模型 ID');
    if (isBuiltin && !apiKey && !builtinConfigured) errs.push('请填写 API Key');
    if (p && !isBuiltin && p.mode !== 'local' && p.id !== '__custom__' && !apiKey && !hasExistingKey) errs.push('请填写 API Key');
    if (p && !isBuiltin) {
      if (!baseUrl) errs.push('请填写 Base URL');
      else {
        try {
          const u = new URL(baseUrl);
          if (u.protocol !== 'http:' && u.protocol !== 'https:') errs.push('Base URL 只支持 http/https');
        } catch (_) {
          errs.push('Base URL 格式不正确');
        }
      }
    }
    if (errs.length) {
      S.notice = { kind: 'err', text: errs.join('；') };
      renderBody();
      return;
    }
    S.saving = true;
    S.notice = { kind: '', text: '正在保存配置…' };
    renderBody();
    try {
      let primary = '';
      if (isBuiltin) {
        if (apiKey) await api.rpc('models.authSetApiKey', { provider: providerKey, apiKey, agentId: 'coordinator' }, { timeoutMs: 120000 });
        await patchConfig({ agents: { defaults: { model: { primary: providerKey + '/' + modelId } } } });
        primary = providerKey + '/' + modelId;
      } else {
        const existingModels = existingCfg && Array.isArray(existingCfg.models) ? existingCfg.models.slice() : [];
        const rows = modelRowsFor(p);
        const row = rows.find((r) => r[0] === modelId);
        const prevEntry = existingModels.find((m) => m && m.id === modelId) || null;
        const entry = {
          id: modelId,
          name: (row && row[1]) || (prevEntry && prevEntry.name) || modelId,
          contextWindow: (row && Number(row[2])) || (prevEntry && Number(prevEntry.contextWindow)) || 128000,
          maxTokens: (row && Number(row[3])) || (prevEntry && Number(prevEntry.maxTokens)) || 8192,
        };
        if ((row && row[4]) || (prevEntry && prevEntry.reasoning)) entry.reasoning = true;
        if ((row && row[6]) || (prevEntry && prevEntry.input)) entry.input = ['text', 'image'];
        const merged = [entry].concat(existingModels.filter((m) => m && m.id !== modelId)).slice(0, 40);
        const providerCfg = Object.assign({}, existingCfg || {}, {
          name: p.id === '__custom__' ? '自定义兼容接口' : p.name,
          baseUrl,
          api: p.api || 'openai-completions',
          models: merged,
        });
        if (apiKey) { providerCfg.apiKey = apiKey; providerCfg.auth = 'api-key'; }
        else if (existingCfg && existingCfg.apiKey) { providerCfg.apiKey = existingCfg.apiKey; providerCfg.auth = 'api-key'; }
        else { delete providerCfg.apiKey; providerCfg.auth = 'none'; }
        await patchConfig({ models: { providers: { [providerKey]: providerCfg } }, agents: { defaults: { model: { primary: providerKey + '/' + modelId } } } });
        primary = providerKey + '/' + modelId;
      }
      S.form.apiKey = '';
      S.form.savedMask = '';
      S.form.modelSearch = '';
      S.notice = { kind: 'ok', text: '已保存。默认模型：' + primary };
      S.formInit = false;
      S.saving = false;
      await ensureTab('model', true);
    } catch (err) {
      S.notice = { kind: 'err', text: '保存失败：' + errMsg(err) };
      S.saving = false;
    }
    renderBody();
  }

  async function togglePlugin(id, enable) {
    if (!id || S.pluginBusy) return;
    if (SC.demo.on) return demoToast();
    S.pluginBusy = id;
    S.notice = { kind: '', text: (enable ? '正在启用 ' : '正在停用 ') + id + '…' };
    renderBody();
    try {
      const res = await api.rpc('plugins.setEnabled', { pluginId: id, enabled: enable }, { timeoutMs: 30000 });
      S.notice = { kind: 'ok', text: (enable ? '已启用 ' : '已停用 ') + id + (res && res.restartRequired ? ' · 需重启网关' : '') };
    } catch (err) {
      S.notice = { kind: 'err', text: '切换插件失败：' + errMsg(err) };
    }
    S.pluginBusy = '';
    S.stale.plugins = true;
    await ensureTab('plugins', true);
  }

  async function deleteAiSkill(name) {
    if (!name || S.delSkill) return;
    if (SC.demo.on) return demoToast();
    S.delSkill = name;
    renderBody();
    try {
      const res = await api.aiSkills.remove(name);
      if (res && res.ok === false) throw new Error(res.error || '删除失败');
      S.notice = { kind: 'ok', text: '已删除 ' + name };
    } catch (err) {
      S.notice = { kind: 'err', text: '删除技能失败：' + errMsg(err) };
    }
    S.delSkill = '';
    S.stale.skills = true;
    await ensureTab('skills', true);
  }

  async function openPath(kind) {
    if (SC.demo.on) return demoToast();
    const res = await api.openAppPath(kind || 'state');
    if (!res || res.ok === false) {
      S.notice = { kind: 'err', text: '打开目录失败：' + ((res && res.error) || '桌面桥不可用') };
      renderBody();
    }
  }

  async function openDoc(url) {
    if (!url) return;
    if (SC.demo.on) return demoToast();
    const res = await api.openExternal(url);
    if (res && res.ok === false) {
      S.notice = { kind: 'err', text: '打开文档失败：' + (res.error || '未知错误') };
      renderBody();
    }
  }

  async function restartGateway() {
    if (S.restarting) return;
    if (SC.demo.on) return demoToast();
    S.restarting = true;
    S.notice = { kind: '', text: '正在重启网关…' };
    renderBody();
    try {
      const res = await api.restartGateway();
      if (res && res.ok) S.notice = { kind: 'ok', text: '已请求重启。' };
      else S.notice = { kind: 'err', text: '重启失败：' + ((res && res.error) || '未知错误') };
    } catch (err) {
      S.notice = { kind: 'err', text: '重启失败：' + errMsg(err) };
    }
    S.restarting = false;
    delete S.data.gateway;
    S.stale.gateway = true;
    renderBody();
  }

  function handleAction(act, ds) {
    if (act === 'refresh') {
      S.notice = null;
      ensureTab(S.tab, true);
      return;
    }
    if (act === 'pick-provider') { pickProvider(ds.providerId || ''); return; }
    if (act === 'pick-model') { pickModel(ds.modelId || ''); return; }
    if (act === 'probe-models') { probeModels(); return; }
    if (act === 'save-model') { saveModel(); return; }
    if (act === 'open-doc') { openDoc(ds.url || ''); return; }
    if (act === 'toggle-plugin') { togglePlugin(ds.id || '', ds.enable === '1'); return; }
    if (act === 'delete-ai-skill') { deleteAiSkill(ds.name || ''); return; }
    if (act === 'restart-gateway') { restartGateway(); return; }
    if (act === 'open-path') { openPath(ds.kind || 'state'); return; }
    if (act === 'ring-toggle') {
      if (!SC.ring) return;
      SC.ring.set(!SC.ring.enabled);
      const btn = $('#setPop [data-st-act="ring-toggle"]');
      if (btn) {
        btn.classList.toggle('on', !!SC.ring.enabled);
        btn.setAttribute('aria-checked', SC.ring.enabled ? 'true' : 'false');
        const row = btn.closest('.st-ring-row');
        if (row) row.classList.toggle('off', !SC.ring.enabled);
      }
      return;
    }
    if (act === 'tray-toggle') { toggleStay('closeToTray'); return; }
    if (act === 'autostart-toggle') { toggleStay('autoStart'); return; }
    if (act === 'lang-en' || act === 'lang-zh') {
      const next = act.slice(5);
      if (window.SansanLang) window.SansanLang.setLang(next);
      renderBody();
      // 重绘出来的是源码中文，英文态立刻再翻一次，避免闪一下中文
      if (window.SansanLang && window.SansanLang.lang === 'en') window.SansanLang.translateRoot(document.body);
      return;
    }
    if (act === 'perm-switch') {
      if (S.permissionFull) setPermission(false);
      else openPerm();
    }
  }

  /* ── 事件 ───────────────────────────────────────── */

  function onClick(e) {
    e.stopPropagation();
    const t = e.target;
    const permAct = t.closest('[data-st-perm-act]');
    if (permAct) {
      const act = permAct.dataset.stPermAct || '';
      if (act === 'cancel') closePerm();
      else if (act === 'enable') { if (S.permAck && !S.permSaving) setPermission(true); }
      return;
    }
    if (t.id === 'stPermMask') { closePerm(); return; }
    if (t.closest('[data-st-close]')) { close(); return; }
    const th = t.closest('[data-th]');
    if (th) { SC.theme.apply(th.dataset.th); return; }
    const tab = t.closest('[data-st-tab]');
    if (tab) { switchTab(tab.dataset.stTab); return; }
    const act = t.closest('[data-st-act]');
    if (act) handleAction(act.dataset.stAct, act.dataset);
  }

  function onInput(e) {
    const t = e.target;
    if (t.matches('[data-st-search]')) {
      S.providerSearch = t.value;
      applyProviderFilter();
      return;
    }
    if (t.id === 'stModelSearch') {
      S.form.modelSearch = t.value;
      applyModelFilter();
      return;
    }
    if (t.id === 'stApiKey') {
      // 掩码只做显示：聚焦时已清空，这里再兜底防止把首尾掩码串当成新 Key 保存。
      const savedMask = String(S.form.savedMask || '');
      if (savedMask && t.value === savedMask) t.value = '';
      if (t.dataset.masked === '1') {
        delete t.dataset.masked;
        t.type = 'password';
        t.classList.remove('masked');
        t.removeAttribute('title');
      }
      S.form.apiKey = t.value;
      return;
    }
    const f = t.closest('[data-st-field]');
    if (f) S.form[f.dataset.stField] = f.value;
  }

  function onFocusIn(e) {
    const t = e.target;
    if (t && t.id === 'stApiKey' && t.dataset.masked === '1') {
      // 已保存 Key 的掩码仅用于展示：进入编辑立即清空，输入框变成密码框，避免掩码串被当作新 Key 保存。
      const mask = String(S.form.savedMask || t.value || '');
      delete t.dataset.masked;
      t.type = 'password';
      t.value = '';
      t.classList.remove('masked');
      t.removeAttribute('title');
      if (mask) t.placeholder = mask;
      S.form.apiKey = '';
    }
  }

  function onChange(e) {
    const t = e.target;
    if (t.id === 'stPermAck') {
      S.permAck = !!t.checked;
      const btn = $('#setPop [data-st-perm-act="enable"]');
      if (btn) btn.disabled = !(S.permOpen && S.permAck) || S.permSaving;
    }
  }

  function onKey(e) {
    if (e.key !== 'Escape') return;
    if (S.permOpen) {
      e.stopPropagation();
      closePerm();
      return;
    }
    const pop = $('#setPop');
    if (pop && pop.classList.contains('show')) {
      pop.classList.remove('show');
      S.open = false;
    }
  }

  /* ── 生命周期 ─────────────────────────────────────── */

  async function openPanel() {
    S.open = true;
    S.notice = null;
    if (!S.built) buildShell();
    await loadStay();
    renderBody(true);
    ensureTab(S.tab);
  }

  function open(tab) {
    if (tab && NAV.some((n) => n[0] === tab)) S.tab = tab;
    const pop = $('#setPop');
    if (!pop) return;
    if (!pop.classList.contains('show')) pop.classList.add('show');
    if (!S.open) openPanel();
    else { renderBody(true); ensureTab(S.tab); }
  }

  function close() {
    const pop = $('#setPop');
    if (pop) pop.classList.remove('show');
    S.open = false;
    S.permOpen = false;
    S.permAck = false;
  }

  function watch() {
    const pop = $('#setPop');
    if (!pop || typeof MutationObserver !== 'function') return;
    const mo = new MutationObserver(() => {
      const shown = pop.classList.contains('show');
      if (shown && !S.open) openPanel();
      else if (!shown && S.open) S.open = false;
    });
    mo.observe(pop, { attributes: true, attributeFilter: ['class'] });
  }

  const settings = {
    init() {
      const pop = $('#setPop');
      if (!pop) return;
      pop.addEventListener('click', onClick);
      pop.addEventListener('input', onInput);
      pop.addEventListener('change', onChange);
      pop.addEventListener('focusin', onFocusIn);
      document.addEventListener('keydown', onKey);
      // Esc 分层：风险确认弹窗在最上，其次是设置面板
      SC.overlay.add({ id: 'perm-modal', z: 100, isOpen: () => !!S.permOpen, close: () => closePerm() });
      SC.overlay.add({ id: 'settings', z: 80, isOpen: () => { const p = $('#setPop'); return !!(p && p.classList.contains('show')); }, close: () => close() });
      SC.on('open-settings', () => open());
      watch();
      SC.on('gateway-event', (ev) => {
        const name = ev && ev.event;
        if (!name) return;
        if (name === 'config.changed' || name === 'models.snapshot') markStale('model');
        else if (name === 'plugins.changed') markStale('plugins');
        else if (name === 'skills.changed') markStale('skills');
      });
      SC.on('gateway', () => { if (S.data.gateway) markStale('gateway'); });
      if (SC.demo.on) {
        S.ms = { primary: 'opencode-go/subq-savant-1.4-free', provider: 'opencode-go', model: 'subq-savant-1.4-free', providers: ['opencode-go'], authProviders: ['opencode-go'], customProviders: [], parsed: {} };
        S.auth = { providers: [{ provider: 'opencode-go' }] };
        S.data.model = { config: { parsed: {} }, auth: S.auth, models: [] };
      }
    },
    open,
    close,
    refresh(tab) { return ensureTab(tab || S.tab, true); },
  };

  SC.settings = settings;
})();
