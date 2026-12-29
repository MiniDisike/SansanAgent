'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { editUnit } = require('../lib/collab-edit');

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_BODY = 8 * 1024 * 1024;
const INSTRUCTIONS = [
  'Sansan 已连接（本地多 Agent 共用工作台，MCP 工具 sansan_*）。',
  '默认实时可见：你写入/改写的文件会自动显示在桌面软件的「文档」面板（正在改动 / 已经改动），并自动载入对应文件；正常改文件即可，无需额外上报或手动刷新。',
  '改文件优先用 sansan_collab_edit：自动完成 context→occupy→write/write_patch→commit/seal，自动处理 briefingRev 与同区段冲突重试；需要先看占位图用 sansan_collab_context 或通用 collab 的 context。',
  '默认允许多人/多子代理同时改写同一个文件：按函数/标题/独立区段拆写单元并行编辑同一文件，这是推荐做法（可明显节省时间），不要只为避免冲突把任务拆成互不相干的文件；同区段互斥，被占用时联系持有者或总调度，冲突返回 holder/nextActions 且绝不覆盖。',
  '找其它 AI/问下一步任务：sansan_peers 看在线同伴，sansan_send 单聊（to）或群聊（room）；提问带 expects_reply:true 与 wait_ms 可等回复，稍后用 sansan_inbox 收回复。目标离线或超时（默认 60s）会自动发 [Sansan 协作兜底] 给总调度。',
  'Sansan 同时是你的超级外部工具/技能库：用 sansan_extensions 查看已安装的原生插件与技能（含从 Claude Code / Codex / OpenCode / Hermes 等市场桥接导入的技能），用 sansan_skill 读取某个技能的 SKILL.md 正文后按说明执行。',
  'workbench 的 read_file/write_file 等仍受当前窗口权限控制（窗口可设为“全部权限（免除询问）”）；collab / bus 工具随本 MCP 会话直接可用，默认落点为本窗口有效工作区。',
].join('\n');

const P = (props, required) => ({ type: 'object', properties: props, required: required || [], additionalProperties: false });
const S = (d) => ({ type: 'string', description: d });
const B = (d) => ({ type: 'boolean', description: d });
const I = (d) => ({ type: 'integer', description: d });
const A = (items, d) => ({ type: 'array', items, description: d });

const TOOLS = [
  { name: 'sansan_status', description: 'Your Sansan permissions, dev mode, and imported projects.', inputSchema: P({}) },
  { name: 'list_projects', description: 'Projects imported into the Sansan workbench.', inputSchema: P({}) },
  { name: 'list_files', description: 'List project files. Needs read permission.', inputSchema: P({ project: S('project id or name; default active'), dir: S('optional sub folder') }) },
  { name: 'read_file', description: 'Read a project file. Needs read; comments are hidden unless notes permission is granted. Block ID lines are kept.', inputSchema: P({ project: S('project id or name'), path: S('relative path') }, ['path']) },
  { name: 'read_annotations', description: 'Read separated comments/annotations of a file. Needs notes permission.', inputSchema: P({ project: S('project id or name'), path: S('relative path') }, ['path']) },
  { name: 'write_file', description: 'Write a whole project file. Needs write; files of the Sansan software itself also need software permission and dev mode. Keep block ID lines; write <prefix>XX+ on its own line to open a new block.', inputSchema: P({ project: S('project id or name'), path: S('relative path'), content: S('full new content') }, ['path', 'content']) },
  { name: 'edit_block', description: 'Propose a new immutable version for one code block (e.g. AA012). Needs write. Does not touch the project file; multiple AIs can propose in parallel, and the user picks/replaces in the 文档 version panel before confirming.', inputSchema: P({ project: S('project id or name'), id: S('block id like AA012'), body: S('new block body without the ID line') }, ['id', 'body']) },
  { name: 'list_blocks', description: 'List code block IDs in a file with status. Needs read.', inputSchema: P({ project: S('project id or name'), path: S('relative path') }, ['path']) },
  { name: 'block_history', description: 'Version history of a code block. Needs notes permission.', inputSchema: P({ project: S('project id or name'), id: S('block id like AA012') }, ['id']) },
  { name: 'post_message', description: 'Send a message to the Sansan user (not to other AIs; use sansan_send for peers/rooms).', inputSchema: P({ text: S('message text') }, ['text']) },
  {
    name: 'collab',
    description: 'Sansan parallel-collaboration kernel action. action: context | status | ack | occupy | write | write_patch | commit | seal | takeover | release | abandon | claim | require | record | patch | check | present | cleanup_pads | read_comments | drop_comments. body: action payload (root, file, start_anchor, end_anchor?, end_inclusive?/end_exclusive?, unit_id, content, patch, briefingRev, ...). end_anchor 默认包含该行整行（end_inclusive:true）；end_inclusive:false 或 end_exclusive:true 排除该行（必须配 end_anchor）。write 请求体 JSON ≤64KB、content 不可为空；write_patch hunk 为单元内 1 基行号（默认全有或全无，可 partial:true）；release 只释放 occupied/expired；commit/seal 遇盘外改动返回 unit.stale（可 overwrite:true）。成功/错误回执带 global_start_line/global_end_line/end_inclusive/end_exclusive。多人同改一个文件时优先用 sansan_collab_edit。',
    inputSchema: P({ action: S('collab action'), body: { type: 'object', description: 'action payload' } }, ['action']),
  },
  {
    name: 'sansan_collab_context',
    description: '读取当前项目的协作简报、占位图与 nextActions。多人同改一个文件前先看哪些写单元已占用。',
    inputSchema: P({ root: S('project root; optional') }),
  },
  {
    name: 'sansan_collab_edit',
    description: '一键并行写单元编辑（首选）：自动 context→occupy→write（传 content，必须非空）或 write_patch（传 patch，hunk 为单元内 1 基行号）→commit（或 seal:true）。同一文件中不同函数/标题可各占写单元并行，不要为此拆文件；end_anchor 默认包含整行，end_inclusive:false/end_exclusive:true 排除该行；回执带 global_start_line/global_end_line/end_inclusive/end_exclusive；同区段冲突返回 blocking/holder/nextActions（绝不覆盖）；briefingRev 过期与短暂冲突自动重试；patch 被拒返回 patch.rejected 且不落盘；盘外改动返回 unit.stale，不自动覆盖（确需覆盖显式 overwrite:true）。',
    inputSchema: P({
      file: S('relative path (resolved against root) or absolute path'),
      root: S('project root; optional but recommended with relative file'),
      start_anchor: S('unique substring at the start of the unit, e.g. export function greet() {'),
      end_anchor: S('optional unique substring on the last line; by default the whole end_anchor line is included'),
      end_inclusive: B('default true: include the whole end_anchor line; false excludes the end_anchor line'),
      end_exclusive: B('default false; true excludes the end_anchor line (equivalent to end_inclusive:false)'),
      alt_start_anchors: A({ type: 'string' }, 'optional fallback anchors tried in order when the anchor is not found/ambiguous'),
      content: S('full unit text (mutually exclusive with patch)'),
      patch: { description: 'unified diff string or [{start, lines, delete?}] hunks (unit-local lines); mutually exclusive with content', anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'object' } }] },
      commit: B('commit after write; default true'),
      seal: B('seal instead of commit; default false'),
      overwrite: B('explicitly overwrite disk changes on commit/seal when unit.stale; default false'),
      briefingRev: S('optional; omit to use fresh context automatically'),
      lease_ms: I('optional occupancy lease ms'),
      retry_ms: I('conflict retry wait ms; default 600'),
      max_attempts: I('conflict occupy attempts; default 2'),
    }, ['file', 'start_anchor']),
  },
  {
    name: 'sansan_peers',
    description: '列出同一 Sansan 协作总线上的所有 AI（外部工具、MCP 会话、内部总调度与子代理）的在线状态、群聊和未读数。要找人协作或问下一步任务先调用。',
    inputSchema: P({ include_rooms: B('include rooms; default true') }),
  },
  {
    name: 'sansan_send',
    description: '给另一个 AI 发消息：单聊传 to（peer id/名称；总调度传 "coordinator"），群聊传 room（id 或名称），二选一。回复别人时把其 message id 或 request id 放进 reply_to。提问设 expects_reply:true 并带 wait_ms（≤30000）可直接等回复；目标离线或超时（timeout_ms 默认 60000）且 fallback 未关闭时，总线会自动通知总调度兜底。',
    inputSchema: P({
      to: S('target peer id / name / agentKey, or "coordinator"'),
      room: S('room id or name; mutually exclusive with to'),
      text: S('message text'),
      expects_reply: B('ask and require a reply; default false'),
      wait_ms: I('wait this long for reply before returning; 0..30000'),
      timeout_ms: I('fallback after this long without reply; default 60000'),
      reply_to: S('message id or request id (req-xxx) being replied to'),
      fallback: B('notify coordinator on offline/timeout; default true'),
    }, ['text']),
  },
  {
    name: 'sansan_inbox',
    description: '读取协作总线发给你的消息（单聊、群聊、总调度回复）并推进游标；peek:true 只预览不推进。',
    inputSchema: P({ after: I('only messages with seq > after'), peek: B('peek without advancing cursor'), limit: I('max messages (<=50)') }),
  },
  {
    name: 'sansan_rooms',
    description: '群聊管理：list | create | join | invite | leave | members。create 自动加入创建者并把 members 拉入；join 加入开放群聊；invite 需已在群内。',
    inputSchema: P({
      action: { type: 'string', enum: ['list', 'create', 'join', 'invite', 'leave', 'members'], description: 'room action' },
      room_id: S('room id'),
      room: S('room id or name'),
      name: S('room name for create'),
      purpose: S('room purpose'),
      members: A({ type: 'string' }, 'member ids/names for create/invite'),
      member: S('single member for invite'),
      open: B('allow self-service join; default true'),
    }, ['action']),
  },
  {
    name: 'sansan_extensions',
    description: '列出 Sansan 这个“超级外部工具”已安装/可用的插件与技能：OpenClaw 原生插件与技能、从 Claude Code / Codex / OpenCode / Hermes 市场适配导入的技能、运行时技能计数。其它 Agent 可据此发现可复用能力。',
    inputSchema: P({}),
  },
  {
    name: 'sansan_skill',
    description: '读取 Sansan 已安装技能的 SKILL.md 正文（先调用 sansan_extensions 查 id/name）。',
    inputSchema: P({ id: S('skill id 或 name') }, ['id']),
  },
];

function createMcpBridge(options) {
  const opts = options || {};
  const hub = opts.hub;
  const wb = opts.workbench;
  const bus = opts.bus || null;
  const sessions = new Map();
  const log = typeof opts.log === 'function' ? opts.log : () => {};

  const maxBodyBytes = Number.isInteger(opts.maxBodyBytes) && opts.maxBodyBytes > 0 ? opts.maxBodyBytes : MAX_BODY;

  const FULL_PERMS = ['read', 'notes', 'write', 'software'];
  const FILE_TOOL_METHODS = {
    list_files: 'listFiles',
    read_file: 'read',
    read_annotations: 'annotations',
    write_file: 'write',
    edit_block: 'editBlock',
    list_blocks: 'blocks',
    block_history: 'history',
  };

  /** 该 MCP 会话对应 peer 的窗口信息（层级 / 工作区 / 权限模式）；无则 null。 */
  function peerWindow(s) {
    if (!hub || !s || !s.peerId) return null;
    try {
      if (typeof hub.getWindowInfo === 'function') return hub.getWindowInfo(s.peerId);
    } catch (_) {}
    return null;
  }

  function clearSessionTimer(s) {
    if (s && s.timer) {
      try { clearInterval(s.timer); } catch (_) { /* ignore */ }
      s.timer = null;
    }
  }

  /** MCP 会话绑定的 hub 连接是否仍有效：关闭/归档/删除/过期后必须立即阻断旧 Mcp-Session-Id。 */
  function sessionAlive(s) {
    if (!hub) return true;
    if (!s || !s.peerId || !s.token) return false;
    try {
      if (typeof hub.authenticate === 'function') return !!hub.authenticate(s.peerId, s.token);
      if (typeof hub.heartbeat === 'function') return !!hub.heartbeat(s.peerId, s.token);
      return true;
    } catch (_) {
      return false;
    }
  }

  function assertSessionAlive(s) {
    if (sessionAlive(s)) return;
    clearSessionTimer(s);
    if (s && s.sid) sessions.delete(s.sid);
    throw toolError(401, { code: 'session.expired', message: '连接已关闭或过期，当前接入已阻断；请在客户端重新连接 Sansan MCP' });
  }

  /**
   * permissionMode==='full'：自动给该 peer 在 workbench 的全部权限（read/notes/write/software），
   * 免除逐项询问；切回 restricted 时恢复进入 full 之前的权限轨（工作台的 software 仍遵守 devMode）。
   */
  function syncPeerPermissions(s) {
    const win = peerWindow(s);
    const full = !!(win && win.permissionMode === 'full');
    const perms = wb && wb.perms;
    if (!perms || typeof wb.call !== 'function' || !s) return win;
    if (full) {
      if (!s.fullGrant) {
        let cur = null;
        try { cur = typeof perms.get === 'function' ? perms.get(s.name) : null; } catch (_) { cur = null; }
        const prev = {};
        for (const perm of FULL_PERMS) prev[perm] = !!(cur && cur.perms && cur.perms[perm]);
        s.fullGrant = { prev };
      }
      // 每次调用都确保 full 权限确实为 true（其它会话/界面手动改动后也能立刻补回）。
      let cur = null;
      try { cur = typeof perms.get === 'function' ? perms.get(s.name) : null; } catch (_) { cur = null; }
      for (const perm of FULL_PERMS) {
        if (cur && cur.perms && cur.perms[perm]) continue;
        try { wb.call('setPerm', { name: s.name, perm, on: true }); } catch (_) {}
      }
    } else if (s.fullGrant) {
      const prev = s.fullGrant.prev || {};
      for (const perm of FULL_PERMS) {
        try {
          const cur = typeof perms.get === 'function' ? perms.get(s.name) : null;
          if (cur && cur.perms && !!cur.perms[perm] !== !!prev[perm]) {
            wb.call('setPerm', { name: s.name, perm, on: !!prev[perm] });
          }
        } catch (_) {}
      }
      s.fullGrant = null;
    }
    return win;
  }

  function workspaceRootsOf(win) {
    const ws = win && win.workspace;
    return ws && Array.isArray(ws.roots) ? ws.roots.filter((r) => typeof r === 'string' && r.trim()) : [];
  }

  /** 越界工作区根：当该 peer 有有效 workspace roots 时，目标 root 必须落在 roots 内。 */
  function assertAllowedPath(s, candidate, label) {
    const win = peerWindow(s);
    // 窗口已关闭/被归档/删除（拿不到窗口信息）时绝不 fail-open，直接拒绝。
    if (hub && typeof hub.getWindowInfo === 'function' && !win) {
      throw toolError(403, { code: 'workspace.denied', message: '窗口已关闭或不存在，禁止访问工作区与协作写入' });
    }
    if (!workspaceRootsOf(win).length) return true;
    let ok = false;
    if (hub && typeof hub.isPathAllowed === 'function') {
      try { ok = hub.isPathAllowed(s.peerId, candidate) === true; } catch (_) { ok = false; }
    }
    if (!ok) {
      throw toolError(403, {
        code: 'workspace.denied',
        message: '工作区越界：' + (label || '目标路径') + ' 不在该窗口允许的工作区根内',
        roots: workspaceRootsOf(win),
      });
    }
    return true;
  }

  function workbenchProjectList() {
    try {
      if (wb && wb.agent && typeof wb.agent.projects === 'function') return wb.agent.projects() || [];
    } catch (_) {}
    return [];
  }

  function workbenchProjectByRef(ref) {
    const list = workbenchProjectList();
    if (!ref) {
      let activeId = '';
      try {
        const st = typeof wb.state === 'function' ? wb.state() : null;
        activeId = (st && st.active) || '';
      } catch (_) {}
      return list.find((p) => p && p.id === activeId) || list[0] || null;
    }
    const s = String(ref);
    const low = s.toLowerCase();
    return (
      list.find((p) => p && p.id === s) ||
      list.find((p) => p && String(p.name || '').toLowerCase() === low) ||
      list.find((p) => {
        if (!p || !p.root) return false;
        try { return path.resolve(String(p.root)).toLowerCase() === path.resolve(s).toLowerCase(); } catch (_) { return false; }
      }) ||
      null
    );
  }

  function callFileTool(s, win, name, args) {
    const fn = FILE_TOOL_METHODS[name];
    if (!fn || !wb || !wb.agent || typeof wb.agent[fn] !== 'function') throw Object.assign(new Error('unknown tool: ' + name), { status: 404, rpc: -32602 });
    const ws = win && win.workspace;
    const a = Object.assign({}, args);
    let proj = workbenchProjectByRef(a.project);
    // 未显式指定 project 且窗口有有效工作区时，优先落到该工作区对应的已导入工程。
    if (!a.project && ws && ws.root) {
      const hit = workbenchProjectList().find((p) => p && String(p.root || '').toLowerCase() === String(ws.root).toLowerCase());
      if (hit) {
        a.project = hit.id;
        proj = hit;
      }
    }
    if (proj && proj.root && workspaceRootsOf(win).length) assertAllowedPath(s, proj.root, a.project || proj.root);
    return wb.agent[fn](s.name, a);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      const drainCap = Math.max(1024 * 1024, maxBodyBytes * 16);
      let size = 0;
      let tooLarge = false;
      let done = false;
      let timer = null;
      const clearTimer = () => {
        if (timer) clearTimeout(timer);
        timer = null;
      };
      const rejectTooLarge = () => {
        if (done) return;
        done = true;
        clearTimer();
        chunks.length = 0;
        const message = `Request body too large（收到 ${size} 字节，上限 ${maxBodyBytes} 字节）`;
        reject(Object.assign(new Error(message), { status: 413, code: 'request.too_large', maxBodyBytes, receivedBytes: size }));
      };
      req.on('data', (c) => {
        if (done) return;
        size += c.length;
        if (tooLarge) {
          if (size > drainCap) rejectTooLarge();
          return;
        }
        if (size > maxBodyBytes) {
          tooLarge = true;
          chunks.length = 0;
          timer = setTimeout(rejectTooLarge, 5000);
          if (typeof timer.unref === 'function') timer.unref();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (done) return;
        if (tooLarge) {
          rejectTooLarge();
          return;
        }
        done = true;
        clearTimer();
        resolve(Buffer.concat(chunks).toString('utf8'));
      });
      req.on('error', (err) => {
        if (done) return;
        done = true;
        clearTimer();
        reject(err);
      });
    });
  }

  function send(res, status, obj, headers) {
    const h = Object.assign({ 'Cache-Control': 'no-store' }, headers || {});
    if (obj === undefined) {
      res.writeHead(status, h);
      res.end();
      return;
    }
    const body = JSON.stringify(obj);
    res.writeHead(status, Object.assign(h, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) }));
    res.end(body);
  }

  function rpcError(id, code, message, data) {
    return { jsonrpc: '2.0', id: id == null ? null : id, error: Object.assign({ code, message }, data ? { data } : {}) };
  }

  function text(obj) {
    return { content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }], structuredContent: typeof obj === 'object' ? obj : undefined };
  }

  function initialize(msg) {
    const params = msg.params || {};
    const info = params.clientInfo || {};
    const name = String(info.name || 'mcp-client').trim().slice(0, 40) || 'mcp-client';
    const appHint = [info.title, info.name].map((v) => String(v == null ? '' : v).trim()).filter(Boolean).join(' ').slice(0, 120);
    const meta = params._meta && typeof params._meta === 'object' ? params._meta : {};
    const agentKey = typeof meta.sansanAgentKey === 'string' ? meta.sansanAgentKey.trim().slice(0, 60) : '';
    let peer = null;
    try {
      peer = hub ? hub.join(Object.assign({ name, kind: 'mcp', group: 'MCP' }, appHint ? { appHint } : {}, agentKey ? { agentKey } : {})) : null;
    } catch (err) {
      log('mcp-join-failed', err.message);
      // 接入失败（如达到上限/名称不合法）不能静默发一个没有 peer 的会话，直接让客户端收到错误并重试。
      throw toolError(Number(err && err.status) || 400, { code: (err && err.code) || 'join.failed', message: '接入 Sansan 失败：' + ((err && err.message) || String(err)) });
    }
    if (hub && !peer) throw toolError(503, { code: 'join.failed', message: '接入 Sansan 失败：未建立连接记录' });
    const agent = wb.agent.register(name, { kind: 'mcp', peerId: peer ? peer.id : '', client: [info.name, info.version].filter(Boolean).join(' ') });
    const sid = crypto.randomBytes(16).toString('hex');
    const sessObj = { sid, name: agent.name, peerId: peer ? peer.id : '', token: peer ? peer.token : '', startedAt: Date.now(), timer: null };
    // 保持 MCP 连接存活：思考/空转超过 hub TTL 时不再掉线消失；关闭/归档/删除后心跳失败则自动清理会话。
    if (hub && peer && typeof hub.heartbeat === 'function') {
      const ttl = Number(hub.limits && hub.limits.onlineTtlMs) || 45000;
      const hbMs = Math.max(5000, Math.min(15000, Math.floor(ttl / 3)));
      sessObj.timer = setInterval(() => {
        try {
          hub.heartbeat(peer.id, peer.token);
        } catch (_) {
          clearSessionTimer(sessObj);
          sessions.delete(sid);
        }
      }, hbMs);
      if (sessObj.timer && typeof sessObj.timer.unref === 'function') sessObj.timer.unref();
    }
    sessions.set(sid, sessObj);
    const version = PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0];
    return {
      sid,
      result: {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'sansan-workbench', title: 'Sansan', version: '1.0.0' },
        instructions: INSTRUCTIONS,
      },
    };
  }

  function heartbeat(s) {
    if (!hub || !s.peerId) return;
    try {
      hub.heartbeat(s.peerId, s.token);
    } catch (_) {}
  }

  function toolError(status, data, fallback) {
    const body = data && typeof data === 'object' && !Array.isArray(data) ? Object.assign({}, data) : {};
    if (body.ok !== false) body.ok = false;
    if (!body.message) body.message = body.error || fallback || 'tool failed';
    if (!body.error) body.error = body.message;
    if (!body.code) body.code = 'tool.error';
    const err = new Error(body.message);
    err.status = Number(status) >= 400 ? Number(status) : 400;
    err.code = body.code;
    err.data = body;
    return err;
  }

  async function collabKernel() {
    const c = hub && typeof hub.loadCollab === 'function' ? await hub.loadCollab() : null;
    if (!c) throw toolError(503, { code: 'collab.unavailable', message: 'collab kernel not ready' });
    return c;
  }

  async function collabCall(s, action, body) {
    const c = await collabKernel();
    // 未显式带 root 时落到该窗口的有效工作区（继承上级/保留旧工作区由 Hub 计算）；
    // 带了 root 则校验不越出该窗口允许的 workspace roots。
    const win = peerWindow(s);
    const ws = win && win.workspace;
    const payload = body && typeof body === 'object' ? Object.assign({}, body) : {};
    let targetRoot = payload.root;
    if ((typeof targetRoot !== 'string' || !targetRoot.trim()) && ws && ws.root) targetRoot = ws.root;
    if (typeof targetRoot === 'string' && targetRoot.trim()) {
      assertAllowedPath(s, targetRoot, 'root');
      payload.root = targetRoot;
    }
    let r;
    try {
      r = await c.handle({ agentId: s.peerId, action: String(action || ''), body: payload });
    } catch (err) {
      const status = Number(err && err.status) || (err && err.code === 'LINE_BUDGET_EXCEEDED' ? 409 : 500);
      throw toolError(status, Object.assign({
        code: (err && err.code) || 'collab.error',
        message: (err && err.message) || String(err),
        retryable: Boolean(err && err.retryable),
        nextActions: Array.isArray(err && err.nextActions) ? err.nextActions : [],
      }, err && err.details && typeof err.details === 'object' ? err.details : {}));
    }
    const status = Number(r && r.status) || 200;
    const rb = r && r.body !== undefined ? r.body : { ok: status < 400 };
    if (status >= 400 || (rb && rb.ok === false)) throw toolError(status >= 400 ? status : 400, rb);
    return rb;
  }

  function requireBus() {
    if (!bus) throw toolError(503, { code: 'bus.unavailable', message: '协作总线未就绪（peer bus 未挂载）' });
    return bus;
  }

  async function callTool(s, name, args) {
    const a = args && typeof args === 'object' ? args : {};
    // 每次调用都校验连接仍然有效：关闭连接 / 关闭窗口 / 归档 / 删除后旧 MCP 会话立即被阻断。
    assertSessionAlive(s);
    // 每次工具调用先按窗口 permissionMode 同步 workbench 权限（full 自动全开，restricted 恢复原轨）。
    const win = syncPeerPermissions(s);
    if (hub && typeof hub.getWindowInfo === 'function' && !win) {
      throw toolError(403, { code: 'workspace.denied', message: '窗口已关闭或不存在，禁止访问工程与协作工具' });
    }
    switch (name) {
      case 'sansan_status':
        return wb.agent.status(s.name);
      case 'list_projects':
        return { projects: wb.agent.projects() };
      case 'list_files':
      case 'read_file':
      case 'read_annotations':
      case 'write_file':
      case 'edit_block':
      case 'list_blocks':
      case 'block_history':
        return callFileTool(s, win, name, a);
      case 'post_message': {
        if (!hub || !s.peerId) throw Object.assign(new Error('message hub unavailable'), { status: 503 });
        const r = hub.postReply({ id: s.peerId, token: s.token, text: String(a.text || '') });
        return { ok: true, seq: r.message && r.message.seq };
      }
      case 'collab': {
        const reqBody = a.body && typeof a.body === 'object' && !Array.isArray(a.body) ? a.body : {};
        try {
          const out = await collabCall(s, a.action, a.body);
          if (hub && s.peerId && typeof hub.noteCollab === 'function') {
            try { hub.noteCollab(s.peerId, a.action, reqBody, Number(out && out.status) || 200, out); } catch (_) {}
          }
          return out;
        } catch (err) {
          if (hub && s.peerId && typeof hub.noteCollab === 'function') {
            try { hub.noteCollab(s.peerId, a.action, reqBody, Number(err && err.status) || 400, err && err.data ? err.data : { ok: false, code: err && err.code, message: err && err.message }); } catch (_) {}
          }
          throw err;
        }
      }
      case 'sansan_collab_context':
        return collabCall(s, 'context', a.root ? { root: a.root } : {});
      case 'sansan_collab_edit': {
        const c = await collabKernel();
        const input = Object.assign({}, a);
        const ws = win && win.workspace;
        let targetRoot = input.root;
        if ((typeof targetRoot !== 'string' || !targetRoot.trim()) && ws && ws.root) targetRoot = ws.root;
        if (typeof targetRoot === 'string' && targetRoot.trim()) {
          assertAllowedPath(s, targetRoot, 'root');
          input.root = targetRoot;
        }
        const editAction = a.patch != null ? 'write_patch' : 'write';
        let er = null;
        try {
          er = await editUnit({ collab: c, agentId: s.peerId, input });
        } catch (err) {
          if (hub && s.peerId && typeof hub.noteCollab === 'function') {
            try { hub.noteCollab(s.peerId, editAction, input, Number(err && err.status) || 500, err && err.details ? err.details : { ok: false, code: err && err.code, message: err && err.message }); } catch (_) {}
          }
          throw err;
        }
        if (!er || Number(er.status) >= 400 || (er.body && er.body.ok === false)) {
          const st = (er && Number(er.status)) || 400;
          const bad = er && er.body ? er.body : { code: 'edit.failed', message: 'edit failed' };
          if (hub && s.peerId && typeof hub.noteCollab === 'function') {
            try { hub.noteCollab(s.peerId, editAction, input, st, bad); } catch (_) {}
          }
          throw toolError(st, bad);
        }
        if (hub && s.peerId && typeof hub.noteCollab === 'function') {
          try { hub.noteCollab(s.peerId, editAction, input, 200, er.body); } catch (_) {}
        }
        return er.body;
      }
      case 'sansan_peers': {
        const b = requireBus();
        if (!s.peerId) throw toolError(503, { code: 'bus.no_peer', message: 'MCP peer not registered' });
        return b.peersAs(s.peerId);
      }
      case 'sansan_send': {
        const b = requireBus();
        if (!s.peerId) throw toolError(503, { code: 'bus.no_peer', message: 'MCP peer not registered' });
        return b.sendAs(s.peerId, {
          to: a.to,
          room: a.room,
          text: a.text,
          expects_reply: a.expects_reply,
          wait_ms: a.wait_ms,
          timeout_ms: a.timeout_ms,
          reply_to: a.reply_to,
          fallback: a.fallback,
        });
      }
      case 'sansan_inbox': {
        const b = requireBus();
        if (!s.peerId) throw toolError(503, { code: 'bus.no_peer', message: 'MCP peer not registered' });
        return b.inboxAs(s.peerId, { after: a.after, peek: a.peek, limit: a.limit });
      }
      case 'sansan_rooms': {
        const b = requireBus();
        if (!s.peerId) throw toolError(503, { code: 'bus.no_peer', message: 'MCP peer not registered' });
        return b.roomsAs(s.peerId, a);
      }
      case 'sansan_extensions': {
        const exts = wb && wb.extensions;
        if (!exts || typeof exts.list !== 'function') throw toolError(503, { code: 'ext.unavailable', message: 'extensions registry unavailable' });
        const l = exts.list();
        return {
          ok: true,
          core: (l.core || []).map((c) => ({ id: c.id, name: c.name, description: c.description || '', tools: Array.isArray(c.tools) ? c.tools : [] })),
          plugins: (l.plugins || []).map((p) => ({ id: p.id, name: p.name, description: p.description || '', version: p.version || '', enabled: p.enabled !== false, tools: Array.isArray(p.tools) ? p.tools : [], problems: p.problems || [] })),
          skills: (l.skills || []).map((k) => ({ id: k.id, name: k.name, description: k.description || '', enabled: k.enabled !== false })),
          runtimeSkills: l.runtimeSkills || 0,
          restartNeeded: !!l.restartNeeded,
          external: (l.external || []).map((d) => ({ id: d.id, name: d.name, ecosystem: d.ecosystem, kind: d.kind, compat: d.compat, version: d.version || '', description: d.description || '', reason: d.reason || '' })),
        };
      }
      case 'sansan_skill': {
        const exts = wb && wb.extensions;
        if (!exts || typeof exts.list !== 'function') throw toolError(503, { code: 'ext.unavailable', message: 'extensions registry unavailable' });
        const want = String(a.id || '').trim().toLowerCase();
        if (!want) throw toolError(400, { code: 'skill.id_required', message: 'id is required' });
        const l = exts.list();
        const hit = (l.skills || []).find((k) => String(k.id || '').toLowerCase() === want || String(k.name || '').toLowerCase() === want);
        if (!hit) throw toolError(404, { code: 'skill.not_found', message: 'skill not found: ' + a.id });
        const file = path.join(hit.path || path.join(exts.dirs && exts.dirs.skills ? exts.dirs.skills : '', hit.id), 'SKILL.md');
        let text = '';
        try { text = fs.readFileSync(file, 'utf8'); } catch (_) { throw toolError(404, { code: 'skill.file_missing', message: 'SKILL.md not found: ' + hit.id }); }
        return { ok: true, id: hit.id, name: hit.name, description: hit.description || '', enabled: hit.enabled !== false, text: text.slice(0, 120000) };
      }
      default:
        throw Object.assign(new Error('unknown tool: ' + name), { status: 404, rpc: -32602 });
    }
  }

  async function dispatch(msg, s) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(msg && msg.id, -32600, 'Invalid Request');
    const isNote = msg.id === undefined || msg.id === null;
    if (isNote) return null;
    switch (msg.method) {
      case 'ping':
        return { jsonrpc: '2.0', id: msg.id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } };
      case 'tools/call': {
        const p = msg.params || {};
        try {
          const out = await callTool(s, String(p.name || ''), p.arguments);
          return { jsonrpc: '2.0', id: msg.id, result: text(out) };
        } catch (err) {
          if (err.rpc) return rpcError(msg.id, err.rpc, err.message);
          const data = err.data && typeof err.data === 'object' && !Array.isArray(err.data)
            ? err.data
            : { ok: false, ...(err.code ? { code: err.code } : {}), error: err.message, message: err.message };
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
              structuredContent: data,
            },
          };
        }
      }
      case 'resources/list':
        return { jsonrpc: '2.0', id: msg.id, result: { resources: [] } };
      case 'prompts/list':
        return { jsonrpc: '2.0', id: msg.id, result: { prompts: [] } };
      default:
        return rpcError(msg.id, -32601, 'Method not found: ' + msg.method);
    }
  }

  async function handle(req, res, ctx) {
    if (ctx.pathname !== '/mcp') return false;
    const method = ctx.method;
    const sidHeader = String(req.headers['mcp-session-id'] || '');
    if (method === 'GET') {
      send(res, 405, undefined, { Allow: 'POST, DELETE' });
      return true;
    }
    if (method === 'DELETE') {
      const s = sessions.get(sidHeader);
      if (s) {
        clearSessionTimer(s);
        sessions.delete(sidHeader);
        // 客户端主动断开 MCP：同步关闭对应 hub 连接并阻断令牌，避免残留“在线”图标和可用会话。
        if (hub && s.peerId && typeof hub.closePeer === 'function') {
          try { hub.closePeer(s.peerId); } catch (_) { /* 可能已关闭 */ }
        }
      }
      send(res, 204);
      return true;
    }
    if (method !== 'POST') {
      send(res, 405, undefined, { Allow: 'POST, DELETE' });
      return true;
    }
    let payload;
    try {
      payload = JSON.parse((await readBody(req)) || 'null');
    } catch (err) {
      const status = err.status || 400;
      if (status === 413) {
        if (!req.complete) {
          try {
            res.once('finish', () => {
              try {
                req.destroy();
              } catch (_e) {
                /* ignore */
              }
            });
          } catch (_e) {
            /* ignore */
          }
        }
        send(res, 413, rpcError(null, -32600, err.message || 'Request body too large', { code: 'request.too_large', max_body_bytes: err.maxBodyBytes, received_bytes: err.receivedBytes }), { Connection: 'close' });
        return true;
      }
      send(res, status, rpcError(null, -32700, 'Parse error'));
      return true;
    }
    const batch = Array.isArray(payload);
    const msgs = batch ? payload : [payload];
    const init = msgs.find((m) => m && m.method === 'initialize');
    if (init) {
      try {
        const { sid, result } = initialize(init);
        send(res, 200, { jsonrpc: '2.0', id: init.id, result }, { 'Mcp-Session-Id': sid });
      } catch (err) {
        const status = Number(err && err.status) >= 400 ? Number(err.status) : 400;
        const data = { code: (err && err.code) || 'initialize.failed', message: (err && err.message) || 'initialize failed' };
        send(res, status, rpcError(init.id == null ? null : init.id, -32000, data.message, data));
      }
      return true;
    }
    if (!sidHeader) {
      send(res, 400, rpcError(null, -32000, 'Missing Mcp-Session-Id; call initialize first'));
      return true;
    }
    const s = sessions.get(sidHeader);
    if (!s) {
      send(res, 404, rpcError(null, -32001, 'Session not found; initialize again'));
      return true;
    }
    // 连接已被关闭/归档/删除或令牌过期：立即拒绝旧 Mcp-Session-Id，客户端必须重新 initialize。
    if (hub && !sessionAlive(s)) {
      clearSessionTimer(s);
      sessions.delete(sidHeader);
      send(res, 401, rpcError(null, -32001, 'Session expired or connection closed; initialize again', { code: 'session.expired' }));
      return true;
    }
    heartbeat(s);
    const out = [];
    for (const m of msgs) {
      const r = await dispatch(m, s);
      if (r) out.push(r);
    }
    if (!out.length) send(res, 202, undefined, { 'Mcp-Session-Id': s.sid });
    else send(res, 200, batch ? out : out[0], { 'Mcp-Session-Id': s.sid });
    return true;
  }

  return { handle, sessions, tools: TOOLS };
}

module.exports = { createMcpBridge, TOOLS };
