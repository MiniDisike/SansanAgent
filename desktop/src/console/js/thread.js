'use strict';

/* 调度页 · 会话线程与真实对话（子代理 B1 实现） */
(function () {
  const SC = window.SansanConsole;
  const SESSION_KEY = 'agent:coordinator:main';
  const MAX_MESSAGES = 200;
  const PHASE_TEXT = {
    queued: '正在排队…',
    preparing_workspace: '正在准备工作区…',
    preparing_context: '正在整理上下文…',
    starting_model: '正在连接模型…',
    running: '正在思考…',
    tool: '正在调用工具…',
  };
  const SKIP_STREAMS = new Set(['assistant', 'lifecycle', 'run_status', 'usage']);

  const state = {
    demo: false,
    demoRun: false,
    demoStartedAt: 0,
    tab: 'exec',
    title: '',
    messages: [],
    changes: null,
    active: null,
    error: '',
    target: { id: '', name: '总调度', color: '' },
    file: '',
    gateway: null,
    config: null,
    configLoading: false,
    historyLoaded: false,
    historyLoading: false,
    historyRetry: 0,
    historyRetryTimer: 0,
    stick: true,
  };

  let els = {};
  let fileInput = null;
  let configTimer = 0;

  /* ---------- 启动 ---------- */

  function init() {
    els = {
      threadEl: SC.$('.thread'),
      title: SC.$('#thTitle'),
      chip: SC.$('#thChip'),
      avatars: SC.$('#thAvatars'),
      meta: SC.$('#thMeta'),
      tabs: SC.$$('.th-tabs [data-thtab]'),
      diffN: SC.$('#thDiffN'),
      body: SC.$('#thBody'),
      input: SC.$('#compInput'),
      send: SC.$('#compSend'),
      target: SC.$('#compTarget'),
      targetName: SC.$('#compTargetName'),
      mode: SC.$('#compMode'),
      modeName: SC.$('#compModeName'),
      clip: SC.$('#compClip'),
    };
    if (!els.body || !els.input) return;

    els.elapsed = SC.el('span', { id: 'thElapsed', class: 'tm mono' });
    if (els.meta && els.meta.parentNode) els.meta.parentNode.insertBefore(els.elapsed, els.meta.nextSibling);

    state.demo = !!(SC.demo && SC.demo.on);
    if (state.demo) {
      state.demoRun = true;
      state.demoStartedAt = Date.now() - 760000;
      state.stick = false;
    }

    bind();
    subscribe();

    if (state.demo) {
      renderAll();
    } else {
      loadConfig();
      maybeLoadHistory();
      renderAll();
    }
  }

  function bind() {
    els.tabs.forEach((tab) => tab.addEventListener('click', () => setTab(tab.dataset.thtab)));
    els.input.addEventListener('keydown', onComposerKey);
    els.send.addEventListener('click', () => {
      if (state.active) abort();
      else send();
    });
    els.target.addEventListener('click', toggleTargetPop);
    if (!(SC.mode && typeof SC.mode.togglePop === 'function')) els.mode.addEventListener('click', toggleMode);
    els.clip.addEventListener('click', () => {
      if (fileInput) fileInput.click();
    });
    // 聊天栏也能设当前窗口的项目文件夹 / 模型：直接开侧栏同一套右键菜单（不另造一套）
    const winBtn = SC.$('#compWin');
    if (winBtn) winBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const sb = SC.sidebar;
      const pid = (sb && sb.groupState && sb.groupState.sel) || '';
      if (!pid || !sb || typeof sb.peerById !== 'function' || !sb.peerById(pid)) {
        SC.toast('先在左侧选中一个窗口，再在这里设置它的项目文件夹 / 模型', 'x');
        return;
      }
      const r = winBtn.getBoundingClientRect();
      sb.openWndCtx(pid, Math.round(r.left), Math.round(Math.min(r.bottom + 6, window.innerHeight - 220)), null, 46);
    });
    els.body.addEventListener('scroll', () => {
      state.stick = els.body.scrollHeight - els.body.scrollTop - els.body.clientHeight < 48;
    });
    els.body.addEventListener('click', onBodyClick);
    document.addEventListener('click', (e) => {
      const pop = SC.$('#thTargetPop');
      if (!pop || !pop.classList.contains('show')) return;
      const hit = closestOf(e, '#thTargetPop') || closestOf(e, '#compTarget');
      if (!hit) pop.classList.remove('show');
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const pop = SC.$('#thTargetPop');
      if (pop) pop.classList.remove('show');
    });
    SC.overlay.add({ id: 'target-pop', z: 30, isOpen: () => { const p = SC.$('#thTargetPop'); return !!(p && p.classList.contains('show')); }, close: () => { const p = SC.$('#thTargetPop'); if (p) p.classList.remove('show'); } });

    fileInput = SC.el('input', { type: 'file', style: 'display:none' });
    document.body.appendChild(fileInput);
    fileInput.addEventListener('change', onFilePick);

    setInterval(updateClock, 1000);
  }

  function subscribe() {
    SC.on('hub', () => renderHeader());
    SC.on('wb', () => renderHeader());
    SC.on('gateway', (g) => onGateway(g));
    SC.on('gateway-event', onGatewayEvent);
    SC.on('mode', (m) => {
      if (m && els.modeName) els.modeName.textContent = m.short || m.label || '';
      if (state.tab === 'env') renderBody();
    });
    SC.on('project-changed', () => renderHeader());
    SC.on('dispatch-active', onTitleEvent);
    SC.on('thread-title', onTitleEvent);
    SC.on('code-changes', (list) => {
      state.changes = Array.isArray(list) ? list : null;
      renderHeader();
      if (state.tab === 'diff') renderBody();
    });
  }

  function onTitleEvent(d) {
    const next = typeof d === 'string' ? d : d && (d.title || d.name);
    if (!next) return;
    state.title = String(next);
    renderHeader();
  }

  /* ---------- 网关 / 历史 / 配置 ---------- */

  function onGateway(g) {
    state.gateway = g || null;
    renderHeader();
    if (state.tab === 'env') renderBody();
    if (state.demo) return;
    maybeLoadHistory();
    if (isGatewayReady() && !state.config) loadConfig();
  }

  function gatewayState() {
    return (SC.store.gateway && SC.store.gateway.state) || (state.gateway && state.gateway.state) || 'unknown';
  }

  function isGatewayReady() {
    const st = gatewayState();
    return st === 'ready' || st === 'external';
  }

  function onGatewayEvent(ev) {
    if (!ev) return;
    if (ev.event === 'chat') onChat(ev.payload || {});
    else if (ev.event === 'agent') onAgent(ev.payload || {});
    else if (ev.event === 'config.changed' || ev.event === 'models.snapshot') scheduleConfig();
  }

  function scheduleConfig() {
    clearTimeout(configTimer);
    configTimer = setTimeout(loadConfig, 600);
  }

  async function loadConfig() {
    if (state.demo || !SC.api.gateway || state.configLoading) return;
    state.configLoading = true;
    try {
      state.config = await SC.api.rpc('config.get', {}, { timeoutMs: 12000 });
    } catch (_) {
      state.config = null;
    } finally {
      state.configLoading = false;
    }
    if (state.tab === 'env') renderBody();
  }

  async function maybeLoadHistory(force) {
    if (state.demo || !SC.api.gateway || state.historyLoading) return;
    if (state.historyLoaded && !force) return;
    if (!isGatewayReady()) return;
    state.historyLoading = true;
    try {
      const hist = await SC.api.rpc('chat.history', { sessionKey: SESSION_KEY, limit: 100 }, { timeoutMs: 15000 });
      if (state.messages.some((m) => m.pending)) return;
      state.messages = ((hist && hist.messages) || []).map(mapHistoryMessage).filter(Boolean).slice(-MAX_MESSAGES);
      state.historyLoaded = true;
      state.historyRetry = 0;
      state.historyWait = false;
      clearTimeout(state.historyRetryTimer);
      state.error = '';
      renderAll();
    } catch (err) {
      const msg = shortErr(err);
      if (/startup inspection|UNAVAILABLE|not ready|starting|未就绪|启动/i.test(msg) && state.historyRetry < 60) {
        state.historyRetry += 1;
        state.error = '';
        state.historyWait = true;
        clearTimeout(state.historyRetryTimer);
        state.historyRetryTimer = setTimeout(() => maybeLoadHistory(true), Math.min(10000, 2000 + state.historyRetry * 500));
      } else {
        state.historyWait = false;
        state.error = '历史读取失败：' + msg;
      }
      renderBody();
    } finally {
      state.historyLoading = false;
    }
  }

  function mapHistoryMessage(msg) {
    if (!msg) return null;
    const text = messageText(msg).trim();
    if (!text) return null;
    const at = messageTime(msg);
    if (msg.role === 'user') return { id: uid(), role: 'user', text: stripInjection(text), at };
    if (msg.role === 'assistant') return { id: uid(), role: 'agent', text, at };
    return null;
  }

  /* ---------- 对话事件 ---------- */

  function onChat(p) {
    if (!p) return;
    if (p.sessionKey && p.sessionKey !== SESSION_KEY) return;
    const m = findRunMessage(p.runId);
    if (!m || m.done) return;
    if (p.state === 'status') {
      m.phase = p.phase || m.phase;
      if (m.placeholder) {
        m.text = PHASE_TEXT[p.phase] || '正在思考…';
        updateStreaming(m);
      }
      return;
    }
    if (p.state === 'delta') {
      if (m.placeholder) {
        m.placeholder = false;
        m.text = '';
      }
      m.pending = true;
      m.streaming = true;
      m.text = (m.text || '') + (p.deltaText || '');
      updateStreaming(m);
      return;
    }
    if (p.state === 'final') {
      const text = messageText(p.message);
      if (text) m.text = text;
      finish(m, 'done');
      return;
    }
    if (p.state === 'error') {
      finish(m, 'error', p.errorMessage);
      return;
    }
    if (p.state === 'aborted') finish(m, 'aborted');
  }

  function findRunMessage(runId) {
    const list = state.messages;
    if (runId) {
      for (let i = list.length - 1; i >= 0; i--) {
        const m = list[i];
        if (m.role === 'agent' && m.runId === runId) return m;
      }
    }
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (m.role !== 'agent' || !m.pending || !m.streaming || m.done) continue;
      if (runId && !m.runId) m.runId = runId;
      if (!runId || m.runId === runId) return m;
    }
    return null;
  }

  function finish(m, kind, reason) {
    m.done = true;
    m.pending = false;
    m.streaming = false;
    m.placeholder = false;
    const duration = Date.now() - (m.startedAt || Date.now());
    (m.steps || []).forEach((s) => {
      if (!s.endedAt) s.endedAt = Date.now();
      s.status = 'done';
      (s.tools || []).forEach((t) => { t.status = 'done'; });
    });
    if (kind === 'error') {
      m.error = true;
      m.text = '出错：' + shortErr(reason || '未知错误');
    } else if (kind === 'aborted') {
      if (!m.text) m.text = '已中止';
      m.result = { kind: 'aborted', duration };
    } else {
      m.result = { kind: 'done', duration };
    }
    if (state.active && state.active.messageId === m.id) state.active = null;
    renderAll();
  }

  function onAgent(p) {
    if (!p || !p.runId) return;
    if (p.sessionKey && p.sessionKey !== SESSION_KEY) return;
    if (SKIP_STREAMS.has(String(p.stream || ''))) return;
    const m = findRunMessage(p.runId);
    if (!m) return;
    const data = p.data || {};
    const call = data.toolCall || data.call || {};
    const stream = String(p.stream || '');
    const name = String(pick(data.toolName, data.name, data.tool, data.title, call.name, call.tool) || '');
    const callId = String(pick(data.toolCallId, data.callId, data.id, call.id) || '');
    const isResult = /result|output|end/i.test(stream) || data.result != null || data.output != null || data.stdout != null;
    const args = brief(pick(data.args, data.input, data.arguments, data.params, data.command, data.query, data.pattern, data.path, data.file, call.args, call.input, call.arguments));
    const result = brief(pick(data.result, data.output, data.content, data.text, data.stdout, data.error, data.message));
    const progress = Number(pick(data.progress, data.percent));

    if (isResult) {
      let row = null;
      if (callId) {
        for (const s of m.steps) {
          for (const t of s.tools) {
            if (!row && t.callId && t.callId === callId && !t.result) row = t;
          }
        }
      }
      if (!row) {
        for (let i = m.steps.length - 1; i >= 0 && !row; i--) {
          const tools = m.steps[i].tools;
          for (let j = tools.length - 1; j >= 0; j--) {
            if (!tools[j].result) { row = tools[j]; break; }
          }
        }
      }
      if (row) {
        row.result = result;
        row.status = 'done';
      }
      m.steps.forEach((s) => {
        if (s.tools.length && s.tools.every((t) => t.result || t.status === 'done')) {
          if (s.status !== 'done') { s.status = 'done'; s.endedAt = Date.now(); }
        }
      });
    } else {
      if (m.done) return;
      let step = m.steps.length ? m.steps[m.steps.length - 1] : null;
      if (!step || step.status === 'done') {
        step = { id: uid(), title: '工具活动', status: 'run', startedAt: Date.now(), endedAt: 0, tools: [], progress: null };
        m.steps.push(step);
      }
      step.tools.push({ op: name || 'tool', args, result: '', callId, status: 'run' });
      if (Number.isFinite(progress)) step.progress = SC.clamp(progress, 0, 100);
    }
    renderBody();
  }

  /* ---------- 发送 / 停止 ---------- */

  function onComposerKey(e) {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    if (state.active) return;
    send();
  }

  async function send() {
    if (!els.input || state.active) return;
    const raw = els.input.value.trim();
    if (!raw) return;

    if (state.demo) {
      push({ id: uid(), role: 'user', text: raw, at: Date.now() });
      els.input.value = '';
      renderAll();
      return;
    }
    if (!SC.api.gateway) {
      setError('发送失败：网关未连接');
      return;
    }

    const pending = {
      id: uid(), role: 'agent', text: '', placeholder: true, pending: true, streaming: true,
      startedAt: Date.now(), steps: [], runId: '', phase: '',
    };
    push({ id: uid(), role: 'user', text: raw, at: Date.now() });
    push(pending);
    state.error = '';
    state.active = { messageId: pending.id, startedAt: pending.startedAt, runId: '' };
    els.input.value = '';
    state.stick = true;
    renderAll();

    try {
      const res = await SC.api.rpc('chat.send', {
        sessionKey: SESSION_KEY,
        message: outbound(raw),
        idempotencyKey: uuid(),
      }, { timeoutMs: 20000 });
      const runId = (res && res.runId) || '';
      if (state.active && state.active.messageId === pending.id) state.active.runId = runId;
      if (!pending.done) pending.runId = runId;
    } catch (err) {
      if (!pending.done) {
        removeMessage(pending.id);
        state.active = null;
        setError('发送失败：' + shortErr(err));
      }
    }
    renderAll();
  }

  function outbound(text) {
    const t = state.target;
    return t && t.id ? '@' + t.name + ' ' + text : text;
  }

  async function abort() {
    const active = state.active;
    if (!active) return;
    const msg = state.messages.find((m) => m.id === active.messageId);
    try {
      await SC.api.rpc('sessions.abort', Object.assign(
        { key: SESSION_KEY, agentId: 'coordinator', userInitiated: true },
        active.runId ? { runId: active.runId } : {}
      ), { timeoutMs: 10000 });
      if (msg && !msg.done) {
        msg.stopRequested = true;
        if (msg.placeholder) msg.text = '正在停止…';
      }
    } catch (err) {
      if (msg && !msg.done) {
        msg.pending = false;
        msg.streaming = false;
        msg.placeholder = false;
      }
      state.active = null;
      setError('停止失败：' + shortErr(err));
    }
    renderAll();
  }

  /* ---------- 渲染 ---------- */

  function renderAll() {
    renderHeader();
    renderBody();
  }

  function renderHeader() {
    if (!els.title) return;
    els.title.textContent = headerTitle();
    renderAvatars();
    if (els.meta) els.meta.textContent = headerMetaText();
    updateClock();
    if (els.chip) els.chip.hidden = !runStartedAt();
    if (els.diffN) els.diffN.textContent = String(diffItems().length);
    syncSend();
  }

  function updateClock() {
    if (!els.elapsed) return;
    const started = runStartedAt();
    els.elapsed.hidden = !started;
    if (started) els.elapsed.textContent = fmtDur(Date.now() - started);
  }

  function runStartedAt() {
    if (state.active) return state.active.startedAt;
    if (state.demoRun) return state.demoStartedAt;
    return 0;
  }

  function syncSend() {
    if (!els.send) return;
    const active = !!state.active;
    els.send.classList.toggle('stop', active);
    els.send.title = active ? '停止' : '发送';
    els.send.innerHTML = SC.ic(active ? 'x' : 'up');
  }

  function renderBody() {
    if (!els.body) return;
    let html = '';
    if (state.tab === 'exec') html = execHtml();
    else if (state.tab === 'voice') html = voiceHtml();
    else if (state.tab === 'diff') html = diffHtml();
    else html = envHtml();
    els.body.innerHTML = html;
    if (state.tab === 'exec') scrollBottom();
  }

  function scrollBottom() {
    if (!state.stick || !els.body) return;
    els.body.scrollTop = els.body.scrollHeight;
  }

  function setTab(tab) {
    if (!['exec', 'diff', 'voice', 'env'].includes(tab)) tab = 'exec';
    state.tab = tab;
    els.tabs.forEach((t) => t.classList.toggle('on', t.dataset.thtab === tab));
    state.stick = true;
    renderBody();
  }

  function updateStreaming(m) {
    if (state.tab !== 'exec' || state.demo) {
      renderBody();
      return;
    }
    const node = els.body.querySelector('[data-mid="' + m.id + '"] .abub');
    if (!node) {
      renderBody();
      return;
    }
    node.classList.toggle('think', !!m.placeholder);
    node.classList.toggle('err', !!m.error);
    node.innerHTML = m.error ? SC.esc(m.text || '') : renderMarkdown(m.text || '');
    scrollBottom();
  }

  function execHtml() {
    const out = [];
    if (state.demo && SC.demo && SC.demo.THREAD) out.push(demoThreadHtml());
    state.messages.forEach((m) => out.push(messageHtml(m)));
    if (state.error) out.push('<div class="th-err">' + SC.esc(state.error) + '</div>');
    else if (state.historyWait) out.push('<div class="th-empty">网关正在完成启动检查，历史记录稍后自动载入…</div>');
    const html = out.join('');
    return html || onboardingHtml() || '<div class="th-empty">暂无对话</div>';
  }

  function activeProjectId() {
    const wb = SC.store.wb;
    return (wb && wb.active) || '';
  }

  /** 冷启动引导：没有对话时显示三步上手；项目和文件都打开后自动让位。 */
  function onboardingHtml() {
    if (state.messages.length || state.demo) return '';
    const hasProject = !!activeProjectId();
    const hasFile = !!(SC.code && SC.code.state && SC.code.state.cur);
    if (hasProject && hasFile) return '';
    const hasAi = peerEntries().length > 0;
    const step = (n, key, title, desc, done, cta) =>
      '<div class="onb-step' + (done ? ' done' : '') + '">' +
        '<span class="onb-n">' + (done ? SC.ic('check') : String(n)) + '</span>' +
        '<div class="onb-tx"><b>' + title + '</b><small>' + desc + '</small></div>' +
        (done ? '' : '<button type="button" class="btn sm" data-onb="' + key + '">' + cta + '</button>') +
      '</div>';
    return '<div class="onb">' +
      '<div class="onb-h">快速上手<span>三步开始多 AI 并行</span></div>' +
      step(1, 'project', '打开项目文件夹', hasProject ? '已打开：' + SC.esc(activeProjectName()) : '选择或添加一个本地工程目录', hasProject, '打开项目') +
      step(2, 'mcp', '接入 AI 工具', hasAi ? '已有 ' + peerEntries().length + ' 个 AI 在线' : '复制 MCP 接入地址，或在「其它 AI 抽屉」手动登记', hasAi, '查看接入') +
      step(3, 'drawer', '查看并确认多 AI 并行修改', '块号占位 + 确认门：提交前先看清谁改了哪一段', false, '打开抽屉') +
      '</div>';
  }

  function messageHtml(m) {
    if (m.role === 'user') {
      return '<div class="msg-u" data-mid="' + SC.esc(m.id) + '"><div class="me"></div><div class="bub">' + SC.esc(m.text || '') + '</div></div>';
    }
    return agentHtml(m);
  }

  function agentHtml(m) {
    const showBubble = m.text || m.placeholder || m.error;
    const body = m.error ? SC.esc(m.text || '') : renderMarkdown(m.text || (m.placeholder ? (PHASE_TEXT[m.phase] || '正在思考…') : ''));
    const bubble = showBubble
      ? '<div class="abub' + (m.placeholder ? ' think' : '') + (m.error ? ' err' : '') + '">' + body + '</div>'
      : '';
    const steps = (m.steps || []).map(stepHtml).join('');
    const result = m.result ? resultHtml(m.result) : '';
    return '<div class="msg-a" data-mid="' + SC.esc(m.id) + '"><div class="aa">✦</div><div class="acol">' + bubble + steps + result + '</div></div>';
  }

  function stepHtml(s) {
    const done = s.status === 'done';
    const started = s.startedAt || Date.now();
    const dur = s.endedAt ? fmtDur(s.endedAt - started) : fmtDur(Date.now() - started);
    const tools = (s.tools || []).map(toolHtml).join('');
    const prog = s.progress != null
      ? '<div class="prog"><i style="--w:' + SC.clamp(Number(s.progress) || 0, 0, 100) + '%"></i></div>'
      : '';
    return '<div class="step ' + (done ? 'done' : 'run') + '"><div class="sdot">' + (done ? SC.ic('check') : '') + '</div><div class="sbody"><div class="st1">' + SC.esc(s.title || '工具活动') + '<span class="tm">' + SC.esc(dur) + '</span></div>' + (tools ? '<div class="tool">' + tools + '</div>' : '') + prog + '</div></div>';
  }

  function toolHtml(t) {
    return '<div class="tr"><span class="op">' + SC.esc(t.op || 'tool') + '</span><span class="ar">' + SC.esc(t.args || '') + '</span>' + (t.result ? '<span class="rs">' + SC.esc(t.result) + '</span>' : '') + '</div>';
  }

  function resultHtml(r) {
    const kind = r.kind || 'done';
    const cls = kind === 'done' ? '' : kind === 'error' ? 'err' : kind;
    const icon = kind === 'done' ? 'check' : 'x';
    const label = kind === 'done' ? '本轮完成' : kind === 'aborted' ? '已中止' : '出错';
    const dur = r.duration ? '<span class="m">' + SC.esc(fmtDur(r.duration)) + '</span>' : '';
    return '<div class="result ' + cls + '">' + SC.ic(icon) + '<span>' + label + '</span>' + dur + '</div>';
  }

  function voiceHtml() {
    const items = [];
    if (state.demo && SC.demo && SC.demo.THREAD) items.push({ text: SC.demo.THREAD.user, at: 0 });
    state.messages.filter((m) => m.role === 'user').forEach((m) => items.push({ text: m.text, at: m.at }));
    if (!items.length) return '<div class="th-empty">暂无原话</div>';
    return items.map((it) =>
      '<div class="msg-u"><div class="me"></div><div class="bub">' +
      (it.at ? '<span class="tm">' + SC.esc(SC.fmtTime(it.at)) + '</span>' : '') +
      SC.esc(it.text || '') + '</div></div>').join('');
  }

  function diffItems() {
    const ext = state.changes || (SC.code && (Array.isArray(SC.code.changes) ? SC.code.changes : Array.isArray(SC.code.threadChanges) ? SC.code.threadChanges : null));
    if (Array.isArray(ext)) return ext.map(normalizeChange).filter(Boolean);
    const items = [];
    state.messages.forEach((m) => {
      if (m.role !== 'agent' || !m.text) return;
      const re = /```([^\n`]*)\n([\s\S]*?)```/g;
      let hit = re.exec(m.text);
      while (hit) {
        const code = hit[2].replace(/\n$/, '');
        items.push({ lang: (hit[1] || 'text').trim(), text: code, lines: code ? code.split('\n').length : 0 });
        hit = re.exec(m.text);
      }
    });
    return items;
  }

  function normalizeChange(item) {
    if (item == null) return null;
    if (typeof item === 'string') return { lang: '', text: item, lines: item.split('\n').length };
    if (typeof item !== 'object') return null;
    const text = String(item.text || item.code || item.preview || item.body || '');
    return {
      lang: String(item.lang || item.language || item.file || item.title || ''),
      text,
      lines: Number(item.lines) || (text ? text.split('\n').length : 0),
    };
  }

  function diffHtml() {
    const items = diffItems();
    if (!items.length) return '<div class="th-empty">暂无变更</div>';
    return '<div class="th-diff">' + items.map((it) => {
      const first = (it.text || '').split('\n').find((l) => l.trim()) || '';
      return '<div class="dr"><span class="lg mono">' + SC.esc(it.lang || 'code') + '</span><span class="ar mono">' + SC.esc(first.trim()) + '</span><span class="n mono">' + (it.lines || 0) + '</span></div>';
    }).join('') + '</div>';
  }

  function envHtml() {
    const model = configModel();
    const modeInfo = SC.mode && SC.mode.MODES && SC.mode.MODES[SC.mode.current];
    const project = activeProjectName();
    const rows = [
      ['网关', gatewayText()],
      model ? ['模型', model] : null,
      ['会话', SESSION_KEY],
      modeInfo ? ['模式', modeInfo.label || modeInfo.short || SC.mode.current] : null,
      project ? ['工作区', project] : null,
    ].filter(Boolean);
    return '<div class="th-env">' + rows.map(([k, v]) =>
      '<div class="er"><span>' + SC.esc(k) + '</span><b class="mono">' + SC.esc(v) + '</b></div>').join('') + '</div>';
  }

  function gatewayText() {
    if (state.demo) {
      const g = SC.demo && SC.demo.gateways;
      return g && g.state === 'ready' ? '已连接' : '未连接';
    }
    const st = gatewayState();
    if (st === 'ready' || st === 'external') return '已连接';
    if (st === 'starting') return '连接中';
    return '未连接';
  }

  function configModel() {
    const cfg = state.config;
    const parsed = (cfg && cfg.parsed) || cfg || {};
    const defaults = (parsed.agents && parsed.agents.defaults) || {};
    const model = defaults.model;
    if (typeof model === 'string') return model;
    if (model && typeof model.primary === 'string') return model.primary;
    return '';
  }

  function activeProjectName() {
    const wb = SC.store.wb;
    const active = wb && (wb.projects || []).find((p) => p.id === wb.active);
    return (active && active.name) || '';
  }

  function headerTitle() {
    // 顶栏固定为产品名：不再显示当前项目名（真实项目名不外露，项目名只在工作区下拉里看）
    return 'SanSan Project Team';
  }

  function peerEntries() {
    if (state.demo && SC.demo) {
      const ag = SC.demo.AG || {};
      return (SC.demo.ais || []).filter((a) => a && a.on).map((a) => {
        const meta = ag[a.k] || {};
        return { id: 'demo-' + a.k, name: meta.n || a.k, color: meta.c || '', kind: '演示', key: a.k };
      });
    }
    const hub = SC.store.hub;
    if (hub && Array.isArray(hub.peers)) {
      const online = hub.peers.filter((p) => p && p.online);
      if (online.length) {
        return online.map((p) => ({
          id: p.id || p.name, name: p.name || p.id || 'AI', color: p.color || '',
          kind: p.kind || '', key: p.name || p.id,
        }));
      }
    }
    const wb = SC.store.wb;
    const agents = wb && Array.isArray(wb.agents) ? wb.agents.filter((a) => a && a.online) : [];
    return agents.map((a) => ({
      id: a.peerId || a.key || a.name, name: a.name || a.key || 'AI', color: a.color || '',
      kind: a.client || a.kind || '', key: a.key || a.name,
    }));
  }

  function connectedText() {
    if (state.demo) return peerEntries().length ? '已连接' : '演示';
    const st = gatewayState();
    if (st === 'ready' || st === 'external') return '网关已连';
    if (st === 'starting') return '连接中';
    return '本地调度就绪';
  }

  function headerMetaText() {
    const n = peerEntries().length;
    const st = state.demo ? 'ready' : gatewayState();
    const gw = st === 'ready' || st === 'external';
    if (n > 0 && gw) return n + ' 个 AI 并行 · 网关已连';
    if (n > 0) return n + ' 个 AI 在线 · 本地调度就绪';
    if (gw) return '网关已连 · 等待 AI 接入';
    return '暂无 AI 接入 · 点击左侧 MCP 或下方「其它 AI」接入';
  }

  function renderAvatars() {
    if (!els.avatars) return;
    els.avatars.innerHTML = peerEntries().slice(0, 5).map((p) =>
      '<span class="av" style="background:' + safeColor(p.color) + '" title="' + SC.esc(p.name) + '">' + SC.esc(initialOf(p)) + '</span>').join('');
  }

  function initialOf(p) {
    const s = String(p.key || p.name || '?').trim();
    return (s.charAt(0) || '?').toUpperCase();
  }

  /* ---------- 演示 ---------- */

  function demoThreadHtml() {
    const d = SC.demo && SC.demo.THREAD;
    if (!d) return '';
    const out = [];
    if (d.user) out.push('<div class="msg-u"><div class="me"></div><div class="bub">' + SC.esc(d.user) + '</div></div>');
    const inner = [];
    (d.steps || []).forEach((s) => inner.push(demoStepHtml(s)));
    if (d.result) {
      const plus = d.result.plus ? '<span class="plus">' + SC.esc(d.result.plus) + '</span>' : '';
      const minus = d.result.minus ? '<span class="minus">' + SC.esc(d.result.minus) + '</span>' : '';
      inner.push('<div class="result">' + SC.ic('check') + '<span>' + SC.esc(d.result.text || '') + '</span><span class="m">' + plus + ' ' + minus + '</span></div>');
    }
    if (inner.length) out.push('<div class="msg-a"><div class="aa">✦</div><div class="acol">' + inner.join('') + '</div></div>');
    return out.join('');
  }

  function demoStepHtml(step) {
    const kind = step.kind === 'run' ? 'run' : step.kind === 'done' ? 'done' : 'wait';
    const segColor = { S1: 'var(--violet)', S2: 'var(--cobalt)', S3: 'var(--green)' };
    const tools = (step.tools || []).map((t) => {
      let third = SC.esc(t[2] || '');
      const delta = String(t[2] || '').match(/^\+(\d+)\s+[−-](\d+)$/);
      if (delta) third = '<span class="plus">+' + delta[1] + '</span> <span class="minus">−' + delta[2] + '</span>';
      else if (t[2] === '守恒') third = '<span style="color:var(--green)">守恒</span>';
      const color = segColor[t[0]] ? ' style="color:' + segColor[t[0]] + '"' : '';
      return '<div class="tr"><span class="op"' + color + '>' + SC.esc(t[0] || '') + '</span><span class="ar">' + SC.esc(t[1] || '') + '</span>' + (third ? '<span class="rs">' + third + '</span>' : '') + '</div>';
    }).join('');
    const prog = step.progress != null ? '<div class="prog"><i style="--w:' + SC.clamp(Number(step.progress) || 0, 0, 100) + '%"></i></div>' : '';
    return '<div class="step ' + kind + '"><div class="sdot">' + (kind === 'done' ? SC.ic('check') : '') + '</div><div class="sbody"><div class="st1">' + SC.esc(step.title || '') + (step.time ? '<span class="tm">' + SC.esc(step.time) + '</span>' : '') + '</div>' + (tools ? '<div class="tool">' + tools + '</div>' : '') + prog + '</div></div>';
  }

  /* ---------- 输入区 ---------- */

  function toggleTargetPop(e) {
    e.stopPropagation();
    let pop = SC.$('#thTargetPop');
    if (!pop) {
      pop = SC.el('div', { id: 'thTargetPop', class: 'pop glass', style: 'position:fixed;width:220px;padding:6px;z-index:60' });
      document.body.appendChild(pop);
    }
    if (pop.classList.contains('show')) {
      pop.classList.remove('show');
      return;
    }
    const rows = [{ id: '', name: '总调度', color: 'var(--violet)', kind: '调度' }].concat(
      peerEntries().map((p) => ({ id: p.id, name: p.name, color: p.color, kind: p.kind || '' }))
    );
    pop.innerHTML = rows.map((r) =>
      '<button type="button" class="trow' + (r.id === state.target.id ? ' on' : '') + '" data-tid="' + SC.esc(r.id) + '"><i style="--c:' + safeColor(r.color) + '"></i><span>' + SC.esc(r.name) + '</span><span class="k">' + SC.esc(r.kind) + '</span></button>').join('');
    pop.querySelectorAll('.trow').forEach((b) => b.addEventListener('click', () => {
      const row = rows.find((r) => r.id === b.dataset.tid);
      if (row) setTarget(row);
      pop.classList.remove('show');
    }));
    const rect = els.target.getBoundingClientRect();
    pop.style.left = Math.round(Math.max(8, Math.min(rect.left, window.innerWidth - 232))) + 'px';
    pop.style.top = 'auto';
    pop.style.bottom = Math.round(window.innerHeight - rect.top + 6) + 'px';
    pop.classList.add('show');
  }

  function setTarget(row) {
    state.target = { id: row.id || '', name: row.name, color: row.color || '' };
    if (els.targetName) els.targetName.textContent = row.name;
    const dot = els.target && els.target.querySelector('i');
    if (dot) dot.style.background = row.color ? safeColor(row.color) : '';
  }

  function toggleMode() {
    if (!SC.mode) return;
    const next = SC.mode.current === 'chat' ? 'pipeline' : 'chat';
    SC.mode.set(next);
    const info = SC.mode.MODES && SC.mode.MODES[next];
    if (info && els.modeName) els.modeName.textContent = info.short || info.label || '';
  }

  function onFilePick() {
    const f = fileInput && fileInput.files && fileInput.files[0];
    if (!f) return;
    state.file = f.name;
    renderFileChip();
  }

  function renderFileChip() {
    if (!els.clip) return;
    const old = SC.$('.filechip', els.threadEl || document);
    if (old) old.remove();
    if (!state.file) return;
    const chip = SC.el('span', { class: 'chip n filechip' });
    chip.innerHTML = '<span class="fn">' + SC.esc(state.file) + '</span><button type="button" class="fx" aria-label="移除">×</button>';
    chip.querySelector('.fx').addEventListener('click', () => {
      state.file = '';
      if (fileInput) fileInput.value = '';
      renderFileChip();
    });
    els.clip.insertAdjacentElement('afterend', chip);
  }

  /* ---------- 工具 ---------- */

  function uid() {
    return SC.uid('m');
  }

  function uuid() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    } catch (_) { /* ignore */ }
    return 'th-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function push(m) {
    state.messages.push(m);
    if (state.messages.length > MAX_MESSAGES) state.messages = state.messages.slice(-MAX_MESSAGES);
  }

  function removeMessage(id) {
    const i = state.messages.findIndex((m) => m.id === id);
    if (i >= 0) state.messages.splice(i, 1);
  }

  function setError(text) {
    state.error = String(text || '');
    renderBody();
  }

  function shortErr(v) {
    let raw = v;
    if (raw && typeof raw === 'object') raw = raw.message || raw.error || raw.reason || '';
    const s = String(raw == null ? '' : raw).split('\n')[0].replace(/\s+/g, ' ').trim();
    return s.length > 140 ? s.slice(0, 139) + '…' : (s || '未知错误');
  }

  function pick(...vals) {
    for (const v of vals) if (v != null && v !== '') return v;
    return '';
  }

  function brief(v, max) {
    if (v == null || v === '') return '';
    let s;
    if (typeof v === 'string') s = v;
    else {
      try { s = JSON.stringify(v); } catch (_) { s = String(v); }
    }
    s = String(s).replace(/\s+/g, ' ').trim();
    const lim = max || 84;
    return s.length > lim ? s.slice(0, lim - 1) + '…' : s;
  }

  function closestOf(e, sel) {
    const t = e && e.target;
    return t && typeof t.closest === 'function' ? t.closest(sel) : null;
  }

  function onBodyClick(e) {
    const onb = closestOf(e, '[data-onb]');
    if (onb) {
      const key = onb.dataset.onb;
      if (key === 'project') { const b = SC.$('#projBtn'); if (b) b.click(); }
      else if (key === 'mcp') { const b = SC.$('#mcpBtn'); if (b) b.click(); }
      else if (key === 'drawer' && SC.otherAi) SC.otherAi.open();
      return;
    }
    const a = closestOf(e, 'a[data-ext-link]');
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute('href') || '';
    if (/^https?:\/\//i.test(href)) SC.api.openExternal(href);
  }

  function safeColor(c) {
    const s = String(c || '').trim();
    if (/^#[0-9a-f]{3,8}$/i.test(s)) return s;
    if (/^rgba?\(\s*[\d.%\s,]+\)$/i.test(s)) return s;
    if (/^hsla?\(\s*[\d.%\s,]+\)$/i.test(s)) return s;
    if (/^var\(--[a-z0-9-]+\)$/i.test(s)) return s;
    if (/^[a-z]+$/i.test(s)) return s;
    return 'var(--violet)';
  }

  function fmtDur(ms) {
    const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h) return h + 'h ' + SC.pad2(m) + 'm';
    if (m) return m + 'm ' + SC.pad2(s) + 's';
    return s + 's';
  }

  function messageText(msg) {
    if (msg == null) return '';
    if (typeof msg === 'string') return msg;
    if (typeof msg.content === 'string') return msg.content;
    if (Array.isArray(msg.content)) {
      return msg.content.map((c) => {
        if (!c) return '';
        if (typeof c === 'string') return c;
        if (c.type === 'text') return c.text || '';
        if (c.type === 'toolCall') return '\n〔调用工具：' + (c.name || 'tool') + '〕\n';
        if (c.type === 'toolResult' || c.type === 'tool_result') return '\n〔工具返回〕\n';
        return '';
      }).join('');
    }
    if (typeof msg.text === 'string') return msg.text;
    return '';
  }

  function messageTime(msg) {
    const v = msg.timestamp || msg.at || msg.createdAt || msg.time || (msg.meta && msg.meta.time);
    if (typeof v === 'number') return v;
    if (typeof v === 'string') {
      const t = Date.parse(v);
      return Number.isFinite(t) ? t : 0;
    }
    return 0;
  }

  function stripInjection(text) {
    const marker = '【本轮用户消息】\n';
    const i = String(text || '').lastIndexOf(marker);
    return i >= 0 ? String(text).slice(i + marker.length) : String(text || '');
  }

  function renderMarkdown(text) {
    const src = String(text == null ? '' : text);
    const blocks = [];
    let work = src.replace(/```([^\n`]*)\n([\s\S]*?)```/g, (_m, _lang, code) => {
      blocks.push('<pre class="md-pre"><code>' + SC.esc(code.replace(/\n$/, '')) + '</code></pre>');
      return '\u0000THCODE' + (blocks.length - 1) + '\u0000';
    });
    work = SC.esc(work);
    work = work.replace(/`([^`\n]+)`/g, '<code class="md-code">$1</code>');
    work = work.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
    work = work.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" data-ext-link="1">$1</a>');
    work = work.replace(/\u0000THCODE(\d+)\u0000/g, (_m, n) => blocks[Number(n)] || '');
    return work;
  }

  const thread = {
    sessionKey: SESSION_KEY,
    init,
    refresh: renderAll,
    setTitle(t) {
      state.title = String(t || '');
      renderHeader();
    },
    setTab,
  };

  SC.thread = thread;
})();
