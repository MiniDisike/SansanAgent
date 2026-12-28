'use strict';

/* 总调度台 · 本电脑其它 Agent 消息抽屉（接入、对话、摘要、日志、仅窗口上下文） */
(function () {
  const SC = window.SansanConsole;
  const api = SC.api;
  const $ = SC.$;
  const FALLBACK = ['var(--violet)', 'var(--cobalt)', 'var(--green)', 'var(--amber)', 'var(--teal)', 'var(--coral)'];

  const S = {
    open: false,
    selectedId: '',
    tab: 'chat',
    collapsed: { online: false, offline: false },
    expanded: new Set(),
    busy: {},
    error: '',
    token: null,
    drafts: new Map(),
    threads: new Map(),
    demo: false,
    demoPeers: null,
    demoT: new Map(),
    demoLogs: [],
    demoInfo: null,
    scrollBottom: false,
    refreshTimer: 0,
    gen: 0,
    pick: true,
    demoSeq: 0,
    transientPeer: null,
  };

  const busy = (k) => !!S.busy[k];
  const errMsg = (e) => (e && e.message ? String(e.message) : String(e || '操作失败'));
  const esc = (v) => SC.esc(v);

  function clip(text, max) {
    const s = String(text == null ? '' : text);
    const chars = Array.from(s);
    return chars.length <= max ? s : chars.slice(0, Math.max(0, max - 1)).join('') + '…';
  }

  // 接入方用非 UTF-8 发送时，名字会变成一串 ? / �；显示时回退到工具名，原始值仍留在 title 里。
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
  function peerDisplayName(p) {
    const name = usableName(p && p.name);
    if (name) return name;
    const tool = usableName(p && p.toolName) || usableName(p && p.kind) || '本地 AI';
    return tool + ' · 窗口 #' + ((p && p.windowIndex) || 1);
  }
  function peerWindowLabel(p, wi) {
    const win = usableName(p && p.windowName);
    if (win) return win;
    return peerDisplayName(p) || ('窗口 #' + ((p && p.windowIndex) || ((wi || 0) + 1)));
  }

  function safeColor(c, i) {
    const s = String(c || '');
    if (/^#[0-9a-f]{3,8}$/i.test(s) || /^var\(--[a-z0-9-]+\)$/i.test(s) || /^rgba?\([^)]*\)$/i.test(s)) return s;
    return FALLBACK[(i || 0) % FALLBACK.length];
  }

  /* ── 数据 ─────────────────────────────────────────── */

  function hubState() {
    return S.demo ? demoState() : SC.store.hub || null;
  }

  function rememberThread(h) {
    if (h && h.thread && h.thread.peerId && Array.isArray(h.thread.messages)) S.threads.set(h.thread.peerId, h.thread.messages);
  }

  function threadFor(id, h) {
    const s = h || hubState();
    if (s && s.thread && s.thread.peerId === id && Array.isArray(s.thread.messages)) return s.thread.messages;
    if (S.demo) return S.demoT.get(id) || [];
    return S.threads.get(id) || [];
  }

  function peerById(id) {
    const h = hubState();
    return ((h && h.peers) || []).find((p) => p.id === id) || null;
  }

  /** 本机窗口或「已归档」临时条目（只读历史用）。 */
  function peerFor(id, h) {
    const s = h || hubState();
    const peer = ((s && s.peers) || []).find((p) => p.id === id);
    if (peer) return peer;
    return S.transientPeer && S.transientPeer.id === id ? S.transientPeer : null;
  }

  function lastAtOf(peer, msgs) {
    const fromPeer = Number((peer && peer.lastMessageAt) || 0);
    if (fromPeer) return fromPeer;
    return (msgs || []).reduce((v, m) => Math.max(v, Number((m && m.at) || 0)), 0);
  }

  function syncSelection(h) {
    if (!S.pick) return;
    if (S.transientPeer && S.selectedId === S.transientPeer.id) return;
    const peers = (h && h.peers) || [];
    if (peers.some((p) => p.id === S.selectedId)) return;
    // 没有当前选中时，优先跳到有未读消息的会话（打开抽屉就能看到刚来的回复），其次在线，再次第一个。
    const unread = S.unread || {};
    const pick = peers.find((p) => Number(unread[p.id]) > 0) || peers.find((p) => p.online) || peers[0];
    S.selectedId = pick ? pick.id : '';
  }

  async function load() {
    if (S.demo) { render(); return; }
    if (!api.available) { S.error = '桌面接口不可用'; render(); return; }
    const gen = ++S.gen;
    let h = null;
    try {
      h = await SC.store.refreshHub(S.selectedId || '');
    } catch (e) {
      if (gen === S.gen) { S.error = '读取失败：' + errMsg(e); render(); }
      return;
    }
    if (gen !== S.gen) return;
    if (!h) { S.error = '读取失败'; render(); return; }
    rememberThread(h);
    const prev = S.selectedId;
    syncSelection(h);
    if (S.selectedId !== prev) {
      try { h = (await SC.store.refreshHub(S.selectedId)) || h; } catch (_) { /* keep */ }
      if (gen !== S.gen) return;
      rememberThread(h);
    }
    // 只清除当前选中会话的未读，其它会话的未读徽标保留。
    if (S.selectedId) clearUnread(S.selectedId);
    render();
  }

  async function act(key, fn) {
    if (busy(key)) return null;
    if (!api.available && !S.demo) { S.error = '桌面接口不可用'; render(); return null; }
    S.busy[key] = true;
    S.error = '';
    render();
    let res = null;
    try {
      res = await fn();
      if (res && res.ok === false) throw new Error(res.error || '操作失败');
    } catch (e) {
      const msg = errMsg(e);
      delete S.busy[key];
      S.error = msg;
      render();
      if (api.available && !S.demo) { await load(); S.error = msg; render(); }
      return null;
    }
    delete S.busy[key];
    await load();
    return res;
  }

  /* ── 操作 ─────────────────────────────────────────── */

  function selectPeer(id) {
    if (!id) return;
    S.pick = true;
    S.selectedId = id;
    S.transientPeer = null;
    S.tab = 'chat';
    S.scrollBottom = true;
    clearUnread(id);
    load();
  }

  /** 供左栏浮层等入口打开指定窗口（含未连接窗口的历史；已归档窗口经只读 API 读取）。 */
  async function openPeer(id) {
    if (!id) { open(); return; }
    S.pick = true;
    S.selectedId = id;
    S.transientPeer = null;
    S.tab = 'chat';
    S.scrollBottom = true;
    clearUnread(id);
    const desk = api.desk;
    // 已归档 / 不在 peers 里的历史记录：先取回只读线程并设为 transientPeer，再打开抽屉加载，避免选中被 syncSelection 切走。
    if (!S.demo && !peerById(id) && desk && desk.otherAi && typeof desk.otherAi.thread === 'function') {
      try {
        const res = await desk.otherAi.thread(id);
        if (res && res.ok && res.peer) {
          S.transientPeer = Object.assign({}, res.peer, { color: 'var(--cobalt)', locked: true, windowOnly: false, summary: null });
          S.threads.set(id, Array.isArray(res.messages) ? res.messages : []);
        }
      } catch (e) {
        S.error = errMsg(e);
      }
    }
    if (!S.open) open();
    else if (S.transientPeer) render();
    load();
  }

  function togglePeer(id) {
    if (!id) return;
    if (S.expanded.has(id)) S.expanded.delete(id); else S.expanded.add(id);
    selectPeer(id);
  }

  async function setLock(id) {
    const peer = peerById(id);
    if (!peer) return;
    if (S.demo) { peer.locked = !peer.locked; render(); return; }
    await act('lock', () => api.otherAi.setLock(id, !peer.locked));
  }

  async function setWindowOnly(id) {
    const peer = peerById(id);
    if (!peer) return;
    if (S.demo) {
      peer.windowOnly = !peer.windowOnly;
      if (peer.windowOnly && !peer.summary) peer.summary = demoSummary(peer);
      render();
      return;
    }
    await act('window', () => api.otherAi.setWindowOnly(id, !peer.windowOnly));
  }

  async function summarize(id) {
    const peer = peerById(id);
    if (!peer) return;
    if (S.demo) { peer.summary = demoSummary(peer); render(); return; }
    const res = await act('summary', () => api.otherAi.summarize(id));
    if (res && res.verified === false) { S.error = '摘要核验未通过'; render(); }
  }

  async function closePeer(id) {
    if (!id) return;
    if (S.demo) {
      const p = peerById(id);
      if (p) p.online = false;
      if (S.token && S.token.peerId === id) S.token = null;
      render();
      return;
    }
    const res = await act('close', () => api.otherAi.close(id));
    if (res && S.token && S.token.peerId === id) { S.token = null; renderToken(); }
  }

  async function closeAll() {
    if (S.demo) {
      (S.demoPeers || []).forEach((p) => { p.online = false; });
      S.selectedId = '';
      S.token = null;
      render();
      return;
    }
    S.pick = false;
    const res = await act('closeAll', async () => {
      const r = await api.otherAi.closeAll();
      if (r && r.ok) { S.selectedId = ''; S.token = null; }
      return r;
    });
    if (!res) S.pick = true;
  }

  async function send() {
    const peer = peerById(S.selectedId);
    if (!peer) return;
    const ta = $('#oaiDraft');
    const text = String(ta ? ta.value : S.drafts.get(peer.id) || '').trim();
    if (!text) return;
    if (S.demo) {
      const msgs = S.demoT.get(peer.id) || [];
      const msg = { id: 'demo-m-' + (++S.demoSeq), seq: msgs.length + 1, from: 'user', author: '你', text, at: new Date().toISOString() };
      if (peer.windowOnly) msg.contextMode = 'window-only';
      msgs.push(msg);
      S.demoT.set(peer.id, msgs);
      peer.messageCount = msgs.length;
      peer.lastMessageAt = msg.at;
      peer.lastPreview = clip(text, 80);
      S.drafts.delete(peer.id);
      S.scrollBottom = true;
      render();
      return;
    }
    await act('send', async () => {
      const res = await api.otherAi.send(peer.id, text);
      if (res && res.ok) { S.drafts.delete(peer.id); S.scrollBottom = true; }
      return res;
    });
  }

  async function join() {
    const nameEl = $('#oaiJoinName');
    const kindEl = $('#oaiJoinKind');
    const name = String(nameEl ? nameEl.value : '').trim();
    const kind = String(kindEl ? kindEl.value : '').trim();
    if (!name) { S.error = '请填写名称'; render(); return; }
    if (S.demo) {
      let peer = (S.demoPeers || []).find((p) => p.name.toLowerCase() === name.toLowerCase());
      if (!peer) {
        peer = {
          id: 'demo-' + name.replace(/[^\w\u4e00-\u9fa5-]+/g, '-') + '-' + Date.now().toString(36), name, kind: kind || 'custom', group: '本地',
          color: FALLBACK[(S.demoPeers || []).length % FALLBACK.length], online: true, locked: true,
          windowOnly: false, sansanEnforced: false, sansanBriefing: null,
          createdAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(),
          lastMessageAt: 0, messageCount: 0, lastPreview: '', summary: null,
        };
        S.demoPeers.push(peer);
        S.demoT.set(peer.id, []);
      } else {
        peer.online = true;
      }
      S.token = { peerId: peer.id, name: peer.name, id: peer.id, token: 'demo-' + Math.random().toString(16).slice(2, 18), masked: false };
      S.selectedId = peer.id;
      S.tab = 'chat';
      S.pick = true;
      if (nameEl) nameEl.value = '';
      if (kindEl) kindEl.value = '';
      render();
      return;
    }
    await act('join', async () => {
      const res = await api.otherAi.join({ name, kind: kind || 'custom', group: '本地' });
      if (res && res.ok) {
        S.token = { peerId: res.id, name: res.name || name, id: res.id, token: res.token || '', masked: false };
        S.selectedId = res.id;
        S.tab = 'chat';
        S.pick = true;
        if (nameEl) nameEl.value = '';
        if (kindEl) kindEl.value = '';
      }
      return res;
    });
  }

  async function copyToken() {
    const t = S.token;
    if (!t || t.masked) return;
    const h = hubState() || {};
    const hub = (h.info && h.info.hubUrl) || 'http://127.0.0.1:18790/other-ai';
    const text = [
      '接入地址：' + hub,
      '窗口 id：' + t.id,
      '令牌：' + t.token,
      'POST ' + hub + '/heartbeat {"id":"' + t.id + '","token":"' + t.token + '"}',
      'GET ' + hub + '/inbox?id=' + encodeURIComponent(t.id) + '&token=' + encodeURIComponent(t.token),
      'POST ' + hub + '/reply {"id":"' + t.id + '","token":"' + t.token + '","text":"…"}',
    ].join('\n');
    const ok = await SC.copy(text);
    if (!ok) { S.error = '复制失败'; render(); return; }
    t.masked = true;
    renderToken();
  }

  async function copyEndpoint() {
    const h = hubState() || {};
    const hub = (h.info && h.info.hubUrl) || 'http://127.0.0.1:18790/other-ai';
    const url = hub.replace(/\/+$/, '') + '/info';
    const ok = await SC.copy(url);
    if (!ok) { S.error = '复制接入地址失败'; render(); return; }
    SC.toast('已复制接入地址：' + url, 'check');
  }

  async function openCache() {
    if (S.demo) return;
    try {
      const r = await api.openAppPath('other-ai');
      if (r && r.ok === false) throw new Error(r.error || '打开失败');
    } catch (e) {
      S.error = '打开缓存目录失败：' + errMsg(e);
      render();
    }
  }

  /* ── 演示数据 ─────────────────────────────────────── */

  function atOf(v) {
    if (v === null || v === undefined || v === '') return 0;
    const n = typeof v === 'number' ? v : Date.parse(String(v));
    return Number.isFinite(n) ? n : 0;
  }

  /** 左栏浮层在演示模式下按 agent 键（H/G/O/C）查演示窗口的历史条数与最后活动。 */
  function demoHistory(agentKey) {
    if (!S.demo) return null;
    const id = 'demo-' + String(agentKey || '');
    const peer = (S.demoPeers || []).find((p) => p.id === id);
    if (!peer) return null;
    const msgs = S.demoT.get(id) || [];
    const lastAt = msgs.reduce((v, m) => Math.max(v, atOf(m && m.at)), 0);
    return { id, name: peer.name, online: !!peer.online, messageCount: msgs.length, lastMessageAt: atOf(peer.lastMessageAt) || lastAt };
  }

  function demoSummary(peer) {
    const msgs = (S.demoT.get(peer.id) || []).filter((m) => m.from === 'user' || m.from === 'peer');
    const last = msgs[msgs.length - 1];
    return {
      text: '本窗口 ' + msgs.length + ' 条消息：' + clip(last ? last.text : '暂无内容', 56),
      verified: true,
      messageCount: msgs.length,
      userCount: msgs.filter((m) => m.from === 'user').length,
      peerCount: msgs.filter((m) => m.from === 'peer').length,
      checks: [{ id: 'count', ok: true }, { id: 'evidence', ok: true }, { id: 'seq', ok: true }],
      errors: [],
      generatedAt: new Date().toISOString(),
      lastSeq: msgs.length,
    };
  }

  function buildDemo() {
    if (!SC.demo || S.demoPeers) return;
    const AG = SC.demo.AG || {};
    const now = Date.now();
    const t = (min) => new Date(now - min * 60000).toISOString();
    S.demoInfo = {
      running: true, port: 18790, hubUrl: 'http://127.0.0.1:18790/other-ai', heartbeatMs: 15000,
      cacheDir: '%APPDATA%\\Sansan\\cache\\other-ai',
      limits: { maxPeers: 8, maxMessagesPerPeer: 200, maxMessageChars: 4000, maxThreadFileBytes: 1048576, maxLogs: 300, maxLogChars: 2000, maxLogFileBytes: 262144, onlineTtlMs: 45000 },
    };
    S.demoPeers = (SC.demo.ais || []).map((a, i) => {
      const g = AG[a.k] || {};
      return {
        id: 'demo-' + (a.k || i),
        name: g.n || 'AI ' + (i + 1),
        kind: a.k === 'H' ? 'nova' : a.k === 'O' ? 'orbit' : a.k === 'C' ? 'codex' : 'custom',
        group: '本地',
        color: g.c || FALLBACK[i % FALLBACK.length],
        online: a.on === 1,
        locked: true,
        windowOnly: i === 0,
        sansanEnforced: !!(a.p && a.p['约']),
        sansanBriefing: null,
        createdAt: t(1440 * (i + 1)),
        lastSeenAt: a.on === 1 ? t(1) : t(3000),
        lastMessageAt: 0,
        messageCount: 0,
        lastPreview: '',
        summary: null,
      };
    });
    const threads = [
      [
        { from: 'system', author: '系统', text: '本机 Hub 已接受接入', at: t(48) },
        { from: 'user', author: '你', text: '多选边界那个改动怎么样了？', at: t(42), contextMode: 'window-only' },
        { from: 'peer', author: 'Nova', text: 'S3 已封板，多选路径没有越界；ime.rs 留给 Orbit。', at: t(38) },
        { from: 'peer', author: 'Nova', text: '收到。', at: t(36) },
      ],
      [
        { from: 'user', author: '你', text: 'render.rs 的 diff 我放在块历史里了。', at: t(24) },
        { from: 'peer', author: 'Grok Bot', text: '看到了，+11 −2，行数守恒。', at: t(20) },
      ],
      [
        { from: 'system', author: '系统', text: '简报 v12 已对齐', at: t(16) },
        { from: 'peer', author: 'Orbit', text: 'tests/multi_select.rs 全过。', at: t(12) },
      ],
      [
        { from: 'user', author: '你', text: '下次接入后先读简报。', at: t(3000) },
        { from: 'peer', author: 'Codex CLI', text: '明白。', at: t(2990) },
      ],
    ];
    S.demoPeers.forEach((p, i) => {
      const msgs = (threads[i] || []).map((m, j) => Object.assign({ id: 'demo-' + p.id + '-' + j, seq: j + 1 }, m));
      S.demoT.set(p.id, msgs);
      p.messageCount = msgs.length;
      const last = msgs[msgs.length - 1];
      p.lastMessageAt = last ? last.at : '';
      const lp = msgs.slice().reverse().find((m) => m.from === 'user' || m.from === 'peer');
      p.lastPreview = lp ? clip(lp.text, 80) : '';
      if (p.windowOnly) p.summary = demoSummary(p);
    });
    S.demoLogs = [
      { at: t(0.5), level: 'info', kind: 'join', peerId: 'demo-H', text: '「Nova」接入本地 Hub（端口 18790）' },
      { at: t(1), level: 'info', kind: 'reply', peerId: 'demo-H', text: '收到「Nova」的回复' },
      { at: t(2), level: 'warn', kind: 'offline', peerId: 'demo-C', text: '「Codex CLI」心跳超时，已置为不在线' },
      { at: t(3), level: 'info', kind: 'summary', peerId: 'demo-H', text: '已生成并核验「Nova」窗口摘要（4 条消息，核验通过）' },
    ];
  }

  function demoState() {
    const peers = S.demoPeers || [];
    const peer = peers.find((p) => p.id === S.selectedId) || null;
    const info = S.demoInfo || {};
    return {
      info,
      peers,
      onlineCount: peers.filter((p) => p.online).length,
      thread: peer ? { peerId: peer.id, messages: (S.demoT.get(peer.id) || []).slice() } : null,
      logs: {
        count: S.demoLogs.length,
        limit: (info.limits && info.limits.maxLogs) || 300,
        maxBytes: (info.limits && info.limits.maxLogFileBytes) || 262144,
        entries: S.demoLogs.slice(-100),
      },
    };
  }

  /* ── 构建 ─────────────────────────────────────────── */

  function buildEntry() {
    const slot = $('#oaiSlot');
    const ais = $('#ais');
    if ((!slot && !ais) || $('#oaiEntry')) return;
    const btn = SC.el('button', { id: 'oaiEntry', class: 'oai-entry', type: 'button', title: '其它 AI 抽屉：消息 / 日志 / AI 评价', 'aria-label': '其它 AI 抽屉', 'aria-expanded': 'false' });
    btn.innerHTML = '<i class="oai-entry-ic">' + SC.ic('layers') + '</i><span class="oai-entry-tx">其它 AI 抽屉</span><span class="oai-entry-u" id="oaiEntryU" hidden title="未读消息">0</span><span class="oai-entry-n" id="oaiEntryN">0</span><span class="oai-entry-fb" id="oaiEntryFb" hidden>0</span><i class="oai-entry-ch">' + SC.ic('chevr') + '</i>';
    // 默认挂在侧栏底部面板里；旧结构（#ais 直接在滚动区）保持原行为
    if (slot) slot.appendChild(btn);
    else ais.insertAdjacentElement('afterend', btn);
  }

  function buildDrawer() {
    const win = $('.win');
    if (!win || $('#oaiDrawer')) return;
    const d = SC.el('section', { id: 'oaiDrawer', class: 'oai-drawer', role: 'dialog', 'aria-label': '本电脑其它Agent消息', 'aria-hidden': 'true' });
    d.innerHTML =
      '<header class="oai-h">' +
        '<span class="oai-title">本机其它 AI 调度与消息</span>' +
        '<span id="oaiChip"></span>' +
        '<span class="oai-sp"></span>' +
        '<button type="button" class="ib" id="oaiCopyEndpoint" data-act="copy-endpoint" title="复制接入地址（其它 AI 用 HTTP 接入本机 Sansan）">' + SC.ic('copy') + '</button>' +
        '<button type="button" class="ib" id="oaiCloseAll" data-act="close-all" title="全部关闭">' + SC.ic('power') + '</button>' +
        '<button type="button" class="ib" id="oaiClose" data-act="close" title="关闭">' + SC.ic('x') + '</button>' +
      '</header>' +
      '<div class="oai-err" id="oaiErr" hidden></div>' +
      '<div class="oai-body">' +
        '<aside class="oai-list">' +
          '<div class="oai-list-scroll scroll" id="oaiList"></div>' +
          '<div id="oaiToken"></div>' +
          '<form class="oai-join" id="oaiJoin" autocomplete="off">' +
            '<input class="oai-in" id="oaiJoinName" maxlength="40" placeholder="手动登记 AI 名称" title="手动登记一个 AI 窗口：填写名称后点 +" autocomplete="off" />' +
            '<input class="oai-in" id="oaiJoinKind" maxlength="20" placeholder="类型（可选）" title="AI 类型，例如 nova / orbit / custom" autocomplete="off" />' +
            '<button type="submit" class="ib" id="oaiJoinBtn" title="接入并生成令牌">' + SC.ic('plus') + '</button>' +
          '</form>' +
        '</aside>' +
        '<div class="oai-thread" id="oaiThread"></div>' +
      '</div>';
    win.appendChild(d);
    d.toggleAttribute('inert', true);
  }

  /* ── 渲染 ─────────────────────────────────────────── */

  function captureFocus() {
    const el = document.activeElement;
    if (!el || !el.id || !el.closest || !el.closest('#oaiDrawer')) return null;
    return { id: el.id, start: el.selectionStart, end: el.selectionEnd };
  }

  function restoreFocus(f) {
    if (!f) return;
    const el = document.getElementById(f.id);
    if (!el) return;
    try {
      el.focus({ preventScroll: true });
      if (f.start != null && typeof el.setSelectionRange === 'function') el.setSelectionRange(f.start, f.end == null ? f.start : f.end);
    } catch (_) { /* ignore */ }
  }

  function render() {
    if (!S.open) return;
    const f = captureFocus();
    const h = hubState();
    if (h && !S.demo) rememberThread(h);
    renderChip(h);
    renderEntryBadges(h);
    renderError();
    renderList(h);
    renderToken();
    renderThread(h);
    renderControls(h);
    restoreFocus(f);
  }

  function renderChip(h) {
    const chip = $('#oaiChip');
    if (!chip) return;
    const peers = (h && h.peers) || [];
    const online = h && h.onlineCount != null ? Number(h.onlineCount) : peers.filter((p) => p.online).length;
    chip.innerHTML = '<span class="chip ' + (online ? 'g' : 'n') + '"><i class="ml ' + (online ? 'done' : 'off') + '"></i><span class="oai-chip-tx">已连接 ' + esc(online) + '/<span class="oai-chip-all">' + esc(peers.length) + '</span></span></span>';
  }

  function renderEntryBadges(h) {
    const peers = (h && h.peers) || [];
    const online = h && h.onlineCount != null ? Number(h.onlineCount) : peers.filter((p) => p.online).length;
    const n = $('#oaiEntryN');
    if (n) {
      n.textContent = String(online);
      n.classList.toggle('zero', !online);
      n.title = online + ' 个 AI 在线';
    }
    const fb = $('#oaiEntryFb');
    if (fb) {
      const count = h && h.feedback && h.feedback.summary ? Number(h.feedback.summary.count) || 0 : 0;
      fb.hidden = !count;
      fb.textContent = String(count);
      fb.title = count + ' 条 AI 评价';
    }
  }

  /** 打开抽屉时自动展开有在线窗口的工具组（尤其只有一个窗口的工具）。 */
  function autoExpandOnline() {
    const h = hubState() || {};
    const peers = h.peers || [];
    const map = S.toolOpen || (S.toolOpen = {});
    peers.filter((p) => p.online).forEach((p) => {
      const key = String(toolOf(p, peers) || p.name || '').toLowerCase();
      if (key) map[key] = true;
    });
  }

  function renderError() {
    const box = $('#oaiErr');
    if (!box) return;
    box.hidden = !S.error;
    box.innerHTML = S.error ? SC.ic('x') + '<span>' + esc(S.error) + '</span>' : '';
  }

  function renderControls(h) {
    const peers = (h && h.peers) || [];
    const online = h && h.onlineCount != null ? Number(h.onlineCount) : peers.filter((p) => p.online).length;
    const ca = $('#oaiCloseAll');
    if (ca) ca.disabled = !online || busy('closeAll');
    const jb = $('#oaiJoinBtn');
    if (jb) jb.disabled = busy('join');
    const jn = $('#oaiJoinName');
    const jk = $('#oaiJoinKind');
    if (jn) jn.disabled = busy('join');
    if (jk) jk.disabled = busy('join');
  }

  function groupHtml(key, label, list, h) {
    const folded = !!S.collapsed[key];
    const head = '<button type="button" class="oai-grp-h' + (folded ? ' fold' : '') + '" data-act="toggle-group" data-group="' + key + '" aria-expanded="' + (!folded) + '">' +
      SC.ic('chev') + '<span>' + label + '</span><span class="oai-badge">' + list.length + '</span></button>';
    if (folded || !list.length) return head;
    return head + list.map((p) => peerHtml(p, h)).join('');
  }

  function stripDup(name) {
    const m = /^(.*\S)\s*[-_#]\s*(\d+)$/.exec(String(name || ''));
    if (!m || Number(m[2]) < 2) return String(name || '');
    return m[1];
  }

  function toolOf(p, all) {
    if (!p) return '';
    const direct = usableName(p.toolName);
    if (direct) return direct;
    const name = String(p.name || '');
    const base = stripDup(name);
    if (base !== name) {
      const b = base.toLowerCase();
      if ((all || []).some((o) => o !== p && (String(o.name || '').toLowerCase() === b || String(o.toolName || '').toLowerCase() === b || stripDup(o.name).toLowerCase() === b))) return usableName(base) || usableName(p.kind) || '本地 AI';
    }
    return usableName(name) || usableName(p.kind) || '本地 AI';
  }

  function isRecentPeer(p) {
    const t = Number((p && p.lastSeenAt) || 0);
    return !!(p && !p.online && t && Date.now() - t < 1800000);
  }

  function toolList(peers) {
    const map = new Map();
    peers.forEach((p) => {
      const tool = toolOf(p, peers) || p.name || '';
      const key = tool.toLowerCase();
      if (!map.has(key)) map.set(key, { key, tool, members: [] });
      map.get(key).members.push(p);
    });
    const out = Array.from(map.values());
    out.forEach((g) => {
      g.members.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
      g.online = g.members.filter((p) => p.online).length;
      g.recent = g.members.filter((p) => isRecentPeer(p)).length;
      g.lastSeenAt = Math.max(0, ...g.members.map((p) => Number(p.lastSeenAt || 0)));
      g.rank = g.online ? 0 : g.recent ? 1 : 2;
    });
    out.sort((a, b) => a.rank - b.rank || b.lastSeenAt - a.lastSeenAt);
    return out;
  }

  function toolHtml(g, h) {
    const openMap = S.toolOpen || (S.toolOpen = {});
    const hasSel = g.members.some((p) => p.id === S.selectedId);
    const open = Object.prototype.hasOwnProperty.call(openMap, g.key) ? !!openMap[g.key] : true;
    const status = g.online ? '已连接 ' + g.online + '/' + g.members.length : g.recent ? '最近活跃 · ' + SC.relTime(g.lastSeenAt) : '未连接';
    const lamp = g.online ? 'done' : g.recent ? 'warn' : 'off';
    const color = safeColor((g.members.find((p) => p.online) || g.members[0] || {}).color);
    const head = '<button type="button" class="oai-tool-h' + (open ? ' open' : '') + (hasSel ? ' on' : '') + '" data-act="toggle-tool" data-tool="' + esc(g.key) + '" aria-expanded="' + open + '" style="--c:' + esc(color) + '" title="' + esc(g.tool + ' · ' + status) + '">' +
      SC.ic('chev') + '<i class="oai-tool-dot"></i><span class="oai-tool-name">' + esc(g.tool) + '</span>' +
      '<i class="ml ' + lamp + '"></i><span class="oai-tool-st">' + esc(status) + '</span><span class="oai-badge">' + g.members.length + '</span></button>';
    if (!open) return '<div class="oai-tool">' + head + '</div>';
    return '<div class="oai-tool open">' + head + '<div class="oai-tool-b">' + g.members.map((p, i) => peerHtml(p, h, i)).join('') + '</div></div>';
  }

  function renderList(h) {
    const box = $('#oaiList');
    if (!box) return;
    const top = box.scrollTop;
    const peers = (h && h.peers) || [];
    const tools = toolList(peers);
    const sections = [['online', '已连接', 0], ['recent', '最近活跃', 1], ['offline', '未连接', 2]];
    let html = '';
    sections.forEach(([key, label, rank]) => {
      const list = tools.filter((g) => g.rank === rank);
      if (!list.length && key === 'recent') return;
      const folded = !!S.collapsed[key];
      const count = list.reduce((s, g) => s + g.members.length, 0);
      html += '<button type="button" class="oai-grp-h' + (folded ? ' fold' : '') + '" data-act="toggle-group" data-group="' + key + '" aria-expanded="' + (!folded) + '">' +
        SC.ic('chev') + '<span>' + label + '</span><span class="oai-badge">' + count + '</span></button>';
      if (!folded) html += list.map((g) => toolHtml(g, h)).join('');
    });
    html += archivedHtml(h);
    const histN = Array.isArray(h && h.history) ? h.history.length : 0;
    if (!peers.length && !histN) html += '<div class="oai-empty">' + (h ? '暂无消息' : '读取中…') + '</div>';
    box.innerHTML = html;
    box.scrollTop = top;
  }

  function archivedHtml(h) {
    const list = Array.isArray(h && h.history) ? h.history : [];
    if (!list.length) return '';
    const key = 'archived';
    const folded = !!S.collapsed[key];
    let html = '<button type="button" class="oai-grp-h' + (folded ? ' fold' : '') + '" data-act="toggle-group" data-group="' + key + '" aria-expanded="' + (!folded) + '">' +
      SC.ic('chev') + '<span>已归档</span><span class="oai-badge">' + list.length + '</span></button>';
    if (folded) return html;
    html += list.map((p) => {
      const sel = p.id === S.selectedId;
      const nm = p.windowName || p.name || p.id;
      const stamp = p.archivedAt ? SC.fmtStamp(p.archivedAt) : '';
      const meta = '已归档 · 只读历史' + (p.messageCount ? ' · ' + p.messageCount + ' 条' : '');
      return '<div class="oai-peer' + (sel ? ' on' : '') + ' off" data-peer="' + esc(p.id) + '" style="--c:var(--ink4)">' +
        '<i class="oai-strip"></i>' +
        '<div class="oai-peer-r">' +
          '<button type="button" class="oai-peer-main" data-act="open-archived" data-peer="' + esc(p.id) + '" aria-pressed="' + sel + '" title="已归档窗口 · 只读历史 · ' + esc(p.id) + '">' +
            '<span class="oai-peer-line"><span class="oai-peer-name">' + esc(nm) + '</span><i class="ml off"></i>' +
            (stamp ? '<span class="oai-peer-time mono">' + esc(stamp) + '</span>' : '') + '</span>' +
            '<span class="oai-peer-sub">' + esc(meta) + '</span>' +
          '</button>' +
        '</div></div>';
    }).join('');
    return html;
  }

  function peerHtml(p, h, wi) {
    const sel = p.id === S.selectedId;
    const exp = S.expanded.has(p.id);
    const msgs = threadFor(p.id, h);
    const records = msgs.filter((m) => m && (m.from === 'user' || m.from === 'peer')).slice(-5);
    const recentP = (() => { const t = Number(p.lastSeenAt || 0); return !p.online && t && Date.now() - t < 1800000; })();
    const status = (p.online ? '已连接' : recentP ? '最近活跃 · ' + SC.relTime(p.lastSeenAt) : (/^probe/i.test(String(p.kind || p.name || '')) ? '探测残留 · 未连接' : '未连接')) + ' · ' + (Number(p.messageCount) || 0) + ' 条';
    const rawWin = [p.rawName, p.rawWindowName, p.windowName].find((v) => v && unreadableName(v)) || '';
    const peerTitle = [p.name || '', p.id || '', status, rawWin ? '原名「' + rawWin + '」含替换字符（接入方需按 UTF-8 发送）' : ''].filter(Boolean).join(' · ');
    const rel = p.lastMessageAt ? SC.relTime(p.lastMessageAt) : '';
    const stamp = p.lastMessageAt ? SC.fmtStamp(p.lastMessageAt) : '';
    const timeText = rel || (p.online ? '刚接入' : '');
    let recHtml = '';
    if (exp) {
      recHtml = '<div class="oai-records">' + (records.length
        ? records.map((m) => '<div class="oai-rec"><span class="oai-rec-t mono">' + esc(SC.fmtStamp(m.at)) + '</span><b>' + esc(m.from === 'user' ? '你' : m.author || peerDisplayName(p)) + '</b><span class="oai-rec-x" title="' + esc(m.text) + '">' + esc(clip(m.text, 140)) + '</span></div>').join('')
        : '<div class="oai-rec oai-rec-empty">暂无记录</div>') + '</div>';
    }
    return '<div class="oai-peer' + (sel ? ' on' : '') + (p.online ? '' : ' off') + '" style="--c:' + esc(safeColor(p.color)) + '">' +
      '<i class="oai-strip"></i>' +
      '<div class="oai-peer-r">' +
        '<button type="button" class="oai-peer-main" data-act="select-peer" data-peer="' + esc(p.id) + '" aria-pressed="' + sel + '" title="' + esc(peerTitle) + '">' +
          '<span class="oai-peer-line"><span class="oai-peer-name">' + esc(peerWindowLabel(p, wi)) + '</span><i class="ml ' + (p.online ? 'done' : recentP ? 'warn' : 'off') + '"></i>' +
          (timeText ? '<span class="oai-peer-time mono" title="' + esc(stamp) + '">' + esc(timeText) + '</span>' : '') + '</span>' +
          '<span class="oai-peer-sub">' + esc(status + ' · ' + String(p.id || '').slice(-4)) + '</span>' +
        '</button>' +
        '<button type="button" class="oai-fold" data-act="toggle-peer" data-peer="' + esc(p.id) + '" aria-expanded="' + exp + '" title="文字记录">' + SC.ic('chev') + '</button>' +
      '</div>' + recHtml + '</div>';
  }

  function renderToken() {
    const box = $('#oaiToken');
    if (!box) return;
    const t = S.token;
    if (!t) { box.innerHTML = ''; return; }
    box.innerHTML = '<div class="oai-token">' +
      '<div class="oai-token-h"><span>接入令牌</span><span class="oai-token-n">' + esc(t.name) + '</span>' +
      '<button type="button" class="ib" data-act="copy-token" title="复制接入信息"' + (t.masked ? ' disabled' : '') + '>' + SC.ic('copy') + '</button>' +
      '<button type="button" class="ib" data-act="dismiss-token" title="收起">' + SC.ic('x') + '</button></div>' +
      '<div class="oai-token-id mono" title="' + esc(t.id) + '">' + esc(t.id) + '</div>' +
      '<div class="oai-token-k mono">' + esc(t.masked ? '••••••••' : t.token) + '</div></div>';
  }

  function renderThread(h) {
    const box = $('#oaiThread');
    if (!box) return;
    const oldMsgs = box.querySelector('#oaiMsgs');
    const stick = S.scrollBottom || !oldMsgs || (oldMsgs.scrollHeight - oldMsgs.scrollTop - oldMsgs.clientHeight < 60);
    const peers = (h && h.peers) || [];
    const peer = peerFor(S.selectedId, h);
    const fb = (h && h.feedback) || null;
    const fbCount = fb && fb.summary ? Number(fb.summary.count) || 0 : 0;
    if (!peer) {
      box.innerHTML = '<div class="oai-th">' + tabsHtml(null, 0, fbCount) + '<div class="oai-pane">' + feedbackHtml(fb) + '</div></div>';
      S.scrollBottom = false;
      return;
    }
    const msgs = threadFor(peer.id, h);
    const readOnly = peer.online !== true;
    const lastAt = lastAtOf(peer, msgs);
    const logs = (h && h.logs) || { entries: [], count: 0 };
    const tab = S.tab;
    const header =
      '<div class="oai-th-h">' +
        '<i class="oai-th-dot" style="--c:' + esc(safeColor(peer.color)) + '"></i>' +
        '<span class="oai-th-name" title="' + esc(peer.name + (() => { const raw = [peer.rawName, peer.rawWindowName, peer.name].find((v) => v && unreadableName(v)); return raw ? '（原名「' + raw + '」含替换字符，接入方需按 UTF-8 发送）' : ''; })()) + '">' + esc(peerDisplayName(peer)) + '</span>' +
        '<span class="oai-th-state"><i class="ml ' + (peer.online ? 'done' : 'off') + '"></i>' + (peer.online ? '已连接' : '未连接') + '</span>' +
        (readOnly ? '<span class="oai-ctx-tag" title="该窗口未连接：历史记录只读，不能发送新消息">只读历史</span>' : '') +
        '<span class="oai-th-time mono" title="上次发消息时间">' + (lastAt ? '上次 ' + esc(SC.fmtStamp(lastAt)) : '暂无消息') + '</span>' +
        '<div class="oai-th-acts">' +
          (peer.archived ? '' : '<button type="button" class="oai-lock' + (peer.locked ? '' : ' open') + '" data-act="lock" title="' + esc(peer.locked ? '点击允许该窗口自己的 Agent 读取完整记录（其它 Agent 仍不可读）' : '点击恢复其它 Agent 不可读') + '"' + (busy('lock') ? ' disabled' : '') + '>' +
            SC.ic('lock') + (peer.locked ? '其它AI不可读' : '该AI可读') + '</button>') +
          '<button type="button" class="ib" data-act="close-peer" title="关闭该 Agent 接入并吊销令牌"' + (!peer.online || peer.archived || busy('close') ? ' disabled' : '') + '>' + SC.ic('power') + '</button>' +
        '</div>' +
      '</div>';
    const tabs = tabsHtml(peer, Number(logs.count) || 0, fbCount);
    const pane = tab === 'logs' ? logsHtml(h, peers, logs) : tab === 'feedback' ? feedbackHtml(fb) : chatHtml(peer, msgs, h);
    const foot = tab === 'chat' ? (readOnly ? readOnlyFootHtml(peer) : footHtml(peer)) : '';
    box.innerHTML = '<div class="oai-th">' + header + tabs + '<div class="oai-pane">' + pane + '</div>' + foot + '</div>';
    const msgsEl = box.querySelector('#oaiMsgs');
    if (msgsEl && stick) msgsEl.scrollTop = msgsEl.scrollHeight;
    S.scrollBottom = false;
  }

  function tabsHtml(peer, logCount, fbCount) {
    const tab = S.tab;
    const btn = (key, label, count) =>
      '<button type="button" class="oai-tab' + (tab === key ? ' on' : '') + '" data-act="tab" data-tab="' + key + '" aria-selected="' + (tab === key) + '">' + label + '<b>' + esc(count) + '</b></button>';
    return '<div class="oai-tabs">' +
      (peer ? btn('chat', '对话', Number(peer.messageCount) || 0) + btn('logs', '日志', logCount) : '') +
      btn('feedback', 'AI 评价', fbCount) +
      '</div>';
  }

  function chatHtml(peer, msgs, h) {
    if (!msgs.length && peer && peer.online !== true) {
      const cache = (h && h.info && h.info.cacheDir) || 'cache\\other-ai';
      const archived = peer.archived ? '这条接入记录已归档到 peer-history.json。' : '';
      return '<div class="oai-msgs scroll" id="oaiMsgs"><div class="oai-empty">' +
        '<div>该窗口没有留下对话记录。</div>' +
        '<div>' + esc(archived + '从未写过消息，或记录已按上限裁剪；对话文件为 ' + cache + '\\threads\\' + peer.id + '.json。') + '</div>' +
        '</div></div>';
    }
    const inner = msgs.length ? msgs.map((m) => msgHtml(m, peer)).join('') : '<div class="oai-empty">暂无消息</div>';
    return '<div class="oai-msgs scroll" id="oaiMsgs">' + inner + '</div>';
  }

  function msgHtml(m, peer) {
    const from = m.from === 'user' ? 'user' : m.from === 'system' ? 'system' : 'peer';
    const author = from === 'user' ? '你' : m.author || (from === 'system' ? '系统' : peerDisplayName(peer));
    const tag = m.contextMode
      ? '<span class="oai-ctx-tag" title="' + esc(m.contextMode) + '">' + (m.contextMode === 'window-only' ? '仅窗口上下文' : esc(m.contextMode)) + '</span>'
      : '';
    const meta = '<div class="oai-msg-meta"><b>' + esc(author) + '</b><span class="mono">' + esc(SC.fmtTime(m.at)) + '</span>' + tag + '</div>';
    return '<div class="oai-msg ' + from + '">' + meta + '<div class="oai-msg-text">' + esc(m.text) + '</div></div>';
  }

  function summaryHtml(peer, sum) {
    const verified = !!(sum && sum.verified === true);
    const checks = sum && Array.isArray(sum.checks) ? sum.checks.map((c) => (c.ok ? '✓' : '✗') + c.id).join(' · ') : '';
    const counts = sum
      ? (Number(sum.messageCount) || 0) + ' 条（你 ' + (Number(sum.userCount) || 0) + ' · AI ' + (Number(sum.peerCount) || 0) + '）'
      : '0 条';
    const errs = sum && Array.isArray(sum.errors) && sum.errors.length ? ' · 错误：' + sum.errors.join('；') : '';
    const title = '摘要覆盖 ' + counts + (checks ? ' · 核验项 ' + checks : '') + errs;
    return '<div class="oai-sum">' +
      '<div class="oai-sum-h"><span>窗口摘要</span>' +
        '<span class="chip ' + (verified ? 'g' : 'a') + '" title="' + esc(title) + '">' + (verified ? '引用已核验' : '未核验') + '</span>' +
        '<span class="chip n" title="' + esc(title) + '">' + esc(sum ? Number(sum.messageCount) || 0 : 0) + ' 条</span>' +
        '<button type="button" class="btn sm" data-act="summary"' + (busy('summary') ? ' disabled' : '') + '>' + (busy('summary') ? '核验中…' : '重新核验') + '</button>' +
      '</div>' +
      '<div class="oai-sum-b">' + esc(sum && sum.text ? sum.text : '尚未生成摘要') + '</div></div>';
  }

  function footHtml(peer) {
    const draft = S.drafts.get(peer.id) || '';
    const ph = peer.windowOnly ? '具体任务…' : '给 ' + peerDisplayName(peer) + ' 发消息…';
    return '<div class="oai-foot">' +
      (peer.windowOnly ? summaryHtml(peer, peer.summary) : '') +
      '<div class="oai-ctxrow"><span>仅窗口上下文</span><button type="button" class="toggle' + (peer.windowOnly ? ' on' : '') + '" data-act="window-only" role="switch" aria-checked="' + !!peer.windowOnly + '"' + (busy('window') ? ' disabled' : '') + ' title="开启后 AI 只阅读本窗口消息 + 已核验摘要 + 具体任务"></button></div>' +
      '<div class="oai-comp"><textarea id="oaiDraft" maxlength="4000" placeholder="' + esc(ph) + '" spellcheck="false">' + esc(draft) + '</textarea>' +
      '<button type="button" class="oai-send" data-act="send" title="发送"' + (busy('send') ? ' disabled' : '') + '>' + SC.ic('send') + '</button></div>' +
    '</div>';
  }

  /** 未连接 / 已归档窗口：只读历史，不提供发送框。 */
  function readOnlyFootHtml(peer) {
    const why = peer.archived ? '该窗口的接入记录已归档，' : '该窗口未连接，';
    return '<div class="oai-foot"><div class="oai-empty" style="place-items:start;min-height:0;text-align:left;line-height:1.6">' +
      '<div><b>只读历史</b> · ' + esc(why) + '不能发送新消息。</div>' +
      '<div>记录来自本机缓存，只在这里查看，不会被别的 AI 读取。</div>' +
      '</div></div>';
  }

  function logsHtml(h, peers, logs) {
    const info = (h && h.info) || {};
    const cache = info.cacheDir || '';
    const kb = Math.round(Number(logs.maxBytes || 0) / 1024);
    const bar = '<div class="oai-logbar" title="' + esc(cache) + '">' +
      '<span class="mono">缓存 · 最多保留 ' + esc(Number(logs.limit) || 0) + ' 条 / ' + esc(kb) + ' KB · 当前 ' + esc(Number(logs.count) || 0) + ' 条</span>' +
      '<button type="button" class="ib" data-act="open-cache" title="打开缓存目录"' + (S.demo ? ' disabled' : '') + '>' + SC.ic('folder') + '</button></div>';
    const entries = (logs.entries || []).slice().reverse();
    const rows = entries.length ? entries.map((e) => {
      const lv = e.level === 'error' ? 'error' : e.level === 'warn' ? 'warn' : 'info';
      const p = peers.find((x) => x.id === e.peerId);
      return '<div class="oai-log ' + lv + '">' +
        '<span class="oai-log-t mono">' + esc(SC.fmtStamp(e.at)) + '</span>' +
        '<span class="oai-log-lv">' + esc(e.level || 'info') + '</span>' +
        '<span class="oai-log-p" title="' + esc(e.peerId || '') + '">' + esc(p ? peerDisplayName(p) : e.peerId || '·') + '</span>' +
        '<span class="oai-log-x">' + esc(e.text || '') + '</span></div>';
    }).join('') : '<div class="oai-empty">暂无记录</div>';
    return bar + '<div class="oai-logs scroll">' + rows + '</div>';
  }

  function feedbackScore(v) {
    return v === null || v === undefined ? '–' : String(v);
  }

  function feedbackHtml(fb) {
    const summary = (fb && fb.summary) || null;
    const recent = fb && Array.isArray(fb.recent) ? fb.recent : [];
    if (!summary || !Number(summary.count)) {
      return '<div class="oai-fb"><div class="oai-empty">暂无 AI 评价 · AI 收尾 leave 时可顺手打分</div></div>';
    }
    const high = summary.highScoreRate === null || summary.highScoreRate === undefined ? '' : ' · 高分 ' + Math.round(Number(summary.highScoreRate) * 100) + '%';
    const block = (v, label, sub) => '<div class="oai-fb-stat"><b>' + esc(feedbackScore(v)) + '</b><span>' + esc(label + (sub || '')) + '</span></div>';
    const stats = '<div class="oai-fb-stats">' +
      block(summary.avgEfficiency, '平均效率') +
      block(summary.avgAccuracy, '平均精度') +
      block(summary.avgWillingness, '复用意愿') +
      block(summary.count, '评价条数', high) +
      '</div>';
    const items = recent.length ? recent.map((e) => {
      const scores = [['效', e.efficiency], ['精', e.accuracy], ['愿', e.willingness]]
        .filter(([, v]) => v !== null && v !== undefined)
        .map(([k, v]) => k + ' ' + v)
        .join(' · ');
      const hl = Array.isArray(e.highlights) && e.highlights.length ? e.highlights.map((x) => '<div class="oai-fb-hl">' + esc(x) + '</div>').join('') : '';
      const fr = e.friction ? '<div class="oai-fb-fr">卡点：' + esc(e.friction) + '</div>' : '';
      const note = e.note ? '<div class="oai-fb-note">' + esc(e.note) + '</div>' : '';
      return '<div class="oai-fb-item">' +
        '<div class="oai-fb-head">' +
          '<span class="oai-fb-t mono">' + esc(SC.fmtStamp(e.at)) + '</span>' +
          '<b class="oai-fb-tool">' + esc(e.toolName || '未知工具') + '</b>' +
          '<span class="oai-fb-win" title="' + esc(e.windowName || '') + '">' + esc(e.windowName || '') + '</span>' +
          (scores ? '<span class="oai-fb-scores">' + esc(scores) + '</span>' : '') +
        '</div>' + hl + fr + note + '</div>';
    }).join('') : '<div class="oai-empty">暂无最近评价</div>';
    return '<div class="oai-fb scroll">' + stats + '<div class="oai-fb-list">' + items + '</div></div>';
  }

  /* ── 打开 / 关闭 ─────────────────────────────────── */

  function open() {
    if (S.open) return;
    S.open = true;
    S.pick = true;
    S.error = '';
    autoExpandOnline();
    // 只清除当前选中会话的未读，其它会话的未读保留。
    if (S.selectedId) clearUnread(S.selectedId);
    const d = $('#oaiDrawer');
    const en = $('#oaiEntry');
    if (d) {
      d.classList.add('show');
      d.setAttribute('aria-hidden', 'false');
      d.toggleAttribute('inert', false);
    }
    if (en) {
      en.classList.add('on');
      en.setAttribute('aria-expanded', 'true');
    }
    if (S.demo) {
      render();
    } else {
      const h = SC.store.hub;
      if (h) rememberThread(h);
      render();
      load();
    }
  }

  function close() {
    if (!S.open) return;
    S.open = false;
    const d = $('#oaiDrawer');
    const en = $('#oaiEntry');
    if (d) {
      d.classList.remove('show');
      d.setAttribute('aria-hidden', 'true');
      d.toggleAttribute('inert', true);
    }
    if (en) {
      en.classList.remove('on');
      en.setAttribute('aria-expanded', 'false');
      try { en.focus({ preventScroll: true }); } catch (_) { en.focus(); }
    }
  }

  /* ── 事件 ─────────────────────────────────────────── */

  function onClick(e) {
    const btn = e.target.closest('[data-act]');
    if (!btn || btn.disabled) return;
    const act = btn.dataset.act;
    const peerId = btn.dataset.peer || S.selectedId;
    if (act === 'close') close();
    else if (act === 'close-all') closeAll();
    else if (act === 'toggle-group') {
      const g = ['offline', 'recent', 'archived'].includes(btn.dataset.group) ? btn.dataset.group : 'online';
      S.collapsed[g] = !S.collapsed[g];
      render();
    }
    else if (act === 'toggle-tool') {
      const k = btn.dataset.tool || '';
      const openMap = S.toolOpen || (S.toolOpen = {});
      openMap[k] = btn.getAttribute('aria-expanded') !== 'true';
      render();
    }
    else if (act === 'select-peer') selectPeer(peerId);
    else if (act === 'open-archived') openPeer(peerId);
    else if (act === 'toggle-peer') togglePeer(peerId);
    else if (act === 'tab') { S.tab = ['logs', 'feedback'].includes(btn.dataset.tab) ? btn.dataset.tab : 'chat'; render(); }
    else if (act === 'lock') setLock(peerId);
    else if (act === 'close-peer') closePeer(peerId);
    else if (act === 'summary') summarize(peerId);
    else if (act === 'window-only') setWindowOnly(peerId);
    else if (act === 'send') send();
    else if (act === 'copy-token') copyToken();
    else if (act === 'copy-endpoint') copyEndpoint();
    else if (act === 'dismiss-token') { S.token = null; renderToken(); }
    else if (act === 'open-cache') openCache();
  }

  function onInput(e) {
    const el = e.target;
    if (!el || !el.id) return;
    if (el.id === 'oaiDraft') S.drafts.set(S.selectedId, el.value);
  }

  function onKeydown(e) {
    if (e.key !== 'Enter' || e.shiftKey) return;
    if (!e.target || e.target.id !== 'oaiDraft') return;
    if (e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    send();
  }

  function onHub() {
    const h = SC.store.hub;
    renderEntryBadges(h);
    if (!S.open || S.demo) return;
    if (h) rememberThread(h);
    render();
  }

  function onHubEvent(ev) {
    // 其它 AI 回话：抽屉没开也要在前台留下可见痕迹（未读徽标 + 提示 + 任务栏闪烁）
    if (ev && ev.type === 'changed' && ev.reason === 'reply' && (!S.open || ev.peerId !== S.selectedId)) noteUnread(ev.peerId);
    if (!S.open || S.demo) return;
    clearTimeout(S.refreshTimer);
    S.refreshTimer = setTimeout(() => { load(); }, 90);
  }

  function peerName(id) {
    const h = SC.store.hub;
    const list = (h && h.peers) || [];
    const p = list.find((x) => x.id === id);
    return p ? p.name || p.toolName || id || '' : id || '其它 AI';
  }

  function renderUnread() {
    const box = $('#oaiEntryU');
    const map = S.unread || {};
    const total = Object.keys(map).reduce((n, k) => n + (map[k] || 0), 0);
    if (box) {
      box.hidden = !total;
      box.textContent = total > 99 ? '99+' : String(total);
      box.title = total + ' 条未读消息';
      const entry = $('#oaiEntry');
      if (entry) entry.classList.toggle('has-unread', !!total);
    }
    // 未读同步到侧栏底部按钮：面板收起时也能看见
    const foot = $('#footUnread');
    if (foot) {
      foot.hidden = !total;
      foot.textContent = total > 99 ? '99+' : String(total);
      foot.title = total + ' 条未读消息';
    }
    SC.emit('unread', { total, byPeer: Object.assign({}, map) });
  }

  function noteUnread(peerId) {
    if (!peerId) return;
    S.unread = S.unread || {};
    S.unread[peerId] = (S.unread[peerId] || 0) + 1;
    renderUnread();
    SC.toast(peerName(peerId) + ' 发来消息');
    // 不抢焦点、不改路由：只让任务栏按钮闪几下（“告知不劫持”）
    try {
      if (typeof document.hasFocus === 'function' && !document.hasFocus() && api.available) {
        Promise.resolve(api.win('attention')).catch(() => {});
      }
    } catch (_) {
      /* ignore */
    }
  }

  function clearUnread(peerId) {
    if (!S.unread || !Object.keys(S.unread).length) { renderUnread(); return; }
    if (peerId) delete S.unread[peerId];
    else S.unread = {};
    renderUnread();
  }

  function bind() {
    const entry = $('#oaiEntry');
    const drawer = $('#oaiDrawer');
    if (entry) entry.addEventListener('click', () => (S.open ? close() : open()));
    const lampNum = $('#kOn');
    const lamp = lampNum && lampNum.closest('.lamp');
    if (lamp) {
      lamp.classList.add('lamp-btn');
      lamp.setAttribute('role', 'button');
      lamp.setAttribute('tabindex', '0');
      if (!lamp.title) lamp.title = '点击打开其它 AI 抽屉（消息 / 日志 / AI 评价）';
      const toggle = () => (S.open ? close() : open());
      lamp.addEventListener('click', toggle);
      lamp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
      });
    }
    if (drawer) {
      drawer.addEventListener('click', onClick);
      drawer.addEventListener('input', onInput);
      drawer.addEventListener('keydown', onKeydown);
      // 右键窗口行：与调度分组共用同一套菜单（窗口设置 / 关闭 / 归档 / 删除）
      drawer.addEventListener('contextmenu', (e) => {
        const row = e.target.closest ? e.target.closest('[data-peer]') : null;
        if (!row || !row.dataset.peer) return;
        e.preventDefault();
        if (SC.sidebar && typeof SC.sidebar.openWndCtx === 'function') {
          // 抽屉的 overlay 层级是 60，菜单要更高 Esc 才先关菜单；行内名字用于已归档记录（不在 hub.peers 里）
          const host = row.closest('.oai-peer');
          const nameEl = host && host.querySelector('.oai-peer-name');
          SC.sidebar.openWndCtx(row.dataset.peer, e.clientX, e.clientY, null, 65, nameEl ? nameEl.textContent : '');
        }
      });
    }
    const form = $('#oaiJoin');
    if (form) form.addEventListener('submit', (e) => { e.preventDefault(); join(); });
    // Esc：交给统一分发器（抽屉在其它弹层之下）；这里保留兜底
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !S.open) return;
      close();
    });
    SC.overlay.add({ id: 'other-ai-drawer', z: 60, isOpen: () => !!S.open, close: () => close() });
    // 点抽屉外面关闭（底部抽屉的常规行为），点入口与顶部连接灯不算“外面”
    document.addEventListener('pointerdown', (e) => {
      if (!S.open) return;
      const t = e.target;
      if (!t || !t.closest) return;
      if (t.closest('#oaiDrawer') || t.closest('#oaiEntry') || t.closest('.lamp')) return;
      // 窗口右键菜单 / 设置浮层挂在 body 上：点它们不应被当成“抽屉外面”而关闭抽屉。
      if (t.closest('.wnd-ctx, .wnd-menu, .ra-menu, .pop')) return;
      close();
    }, true);
    SC.on('hub', onHub);
    SC.on('hub-event', onHubEvent);
  }

  function init() {
    S.demo = !!(SC.demo && SC.demo.on && !api.available);
    if (S.demo) buildDemo();
    buildEntry();
    buildDrawer();
    bind();
    renderUnread();
  }

  SC.otherAi = { init, open, close, openPeer, demoHistory };
})();
