'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PROTOCOL = 'sansan-bus/1';

const DEFAULT_LIMITS = Object.freeze({
  maxParticipants: 200,
  maxRooms: 100,
  maxRoomMembers: 50,
  maxMessages: 2000,
  maxRequests: 500,
  maxPendingPerRequester: 5,
  maxTextChars: 8000,
  maxInboxLimit: 50,
  maxInboxFileBytes: 512 * 1024,
  maxBodyBytes: 64 * 1024,
  internalOnlineTtlMs: 45_000,
  heartbeatMs: 15_000,
  maxHops: 8,
  waitMsMax: 30_000,
  waitMsDefault: 0,
  timeoutMsDefault: 60_000,
  timeoutMsMax: 600_000,
  sweepMs: 3000,
});

function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function hashEqual(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

function cleanName(raw, fallback, max) {
  const s = String(raw == null ? '' : raw).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  const out = s || fallback || '';
  const m = max || 60;
  return out.length > m ? out.slice(0, m) : out;
}

function cleanText(raw, max) {
  const s = String(raw == null ? '' : raw).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  if (!s) return { ok: false, code: 'bus.text_required', message: '消息不能为空' };
  if (s.length > max) return { ok: false, code: 'bus.text_too_large', message: `消息过长（${s.length} > ${max} 字符）`, max };
  return { ok: true, text: s };
}

function clampInt(value, min, max, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function busError(status, code, message, extra) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  if (extra && typeof extra === 'object') {
    for (const [k, v] of Object.entries(extra)) {
      if (k !== 'status' && k !== 'code' && k !== 'message') err[k] = v;
    }
  }
  return err;
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(file, { force: true });
    } catch (_) {
      /* ignore */
    }
    fs.renameSync(tmp, file);
  }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(busError(413, 'bus.body_too_large', `请求体超过 ${maxBytes} 字节上限`));
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(busError(400, 'bus.invalid_body', '请求体必须是 JSON 对象'));
          return;
        }
        resolve(parsed);
      } catch (_) {
        reject(busError(400, 'bus.invalid_json', '请求体不是有效 JSON'));
      }
    });
    req.on('error', (err) => reject(err));
  });
}

function createPeerBus(options) {
  const opts = options && typeof options === 'object' ? options : {};
  if (!opts.hub) throw new Error('peer-bus: hub required');
  const hub = opts.hub;
  const userDataDir = path.resolve(String(opts.userDataDir || process.cwd()));
  const busDir = path.join(userDataDir, 'cache', 'other-ai', 'bus');
  const inboxDir = path.join(busDir, 'inboxes');
  const stateFile = path.join(busDir, 'state.json');
  const limits = Object.assign({}, DEFAULT_LIMITS, opts.limits && typeof opts.limits === 'object' ? opts.limits : {});
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const coordinatorKey = cleanName(opts.coordinatorKey, 'openclaw:coordinator', 120) || 'openclaw:coordinator';
  const internalToken = String(opts.internalToken || process.env.SANSAN_INTERNAL_TOKEN || '');
  const waiters = new Map();
  const requestTimers = new Map();
  let stopped = false;
  let attached = false;

  function emptyState() {
    return { version: 1, updatedAt: now(), seq: 0, coordinatorId: '', participants: {}, rooms: {}, messages: [], requests: {} };
  }

  function normalizeState(raw) {
    const st = emptyState();
    if (!raw || typeof raw !== 'object') return st;
    st.updatedAt = Number(raw.updatedAt) || now();
    st.coordinatorId = typeof raw.coordinatorId === 'string' ? raw.coordinatorId : '';
    st.seq = Math.max(0, Number(raw.seq) || 0);
    st.participants = raw.participants && typeof raw.participants === 'object' && !Array.isArray(raw.participants) ? raw.participants : {};
    st.rooms = raw.rooms && typeof raw.rooms === 'object' && !Array.isArray(raw.rooms) ? raw.rooms : {};
    st.requests = raw.requests && typeof raw.requests === 'object' && !Array.isArray(raw.requests) ? raw.requests : {};
    st.messages = Array.isArray(raw.messages) ? raw.messages.filter((m) => m && m.id && Number.isFinite(Number(m.seq))) : [];
    if (st.messages.length > limits.maxMessages) st.messages = st.messages.slice(-limits.maxMessages);
    for (const m of st.messages) st.seq = Math.max(st.seq, Number(m.seq) || 0);
    for (const [id, rec] of Object.entries(st.participants)) {
      if (!rec || typeof rec !== 'object') {
        delete st.participants[id];
        continue;
      }
      rec.cursor = Math.max(0, Number(rec.cursor) || 0);
    }
    for (const [id, room] of Object.entries(st.rooms)) {
      if (!room || typeof room !== 'object' || !room.members || typeof room.members !== 'object') {
        delete st.rooms[id];
        continue;
      }
      for (const mem of Object.values(room.members)) {
        if (mem && typeof mem === 'object') {
          mem.joinedAt = Number(mem.joinedAt) || 0;
          mem.joinSeq = Math.max(0, Number(mem.joinSeq) || 0);
        }
      }
    }
    for (const [id, req] of Object.entries(st.requests)) {
      if (!req || typeof req !== 'object' || !req.id) delete st.requests[id];
    }
    return st;
  }

  function loadState() {
    try {
      fs.mkdirSync(inboxDir, { recursive: true });
      const raw = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null;
      return normalizeState(raw);
    } catch (err) {
      log('bus.load_failed', err && err.message ? err.message : String(err));
      return emptyState();
    }
  }

  let state = loadState();

  function save() {
    state.updatedAt = now();
    try {
      atomicWrite(stateFile, JSON.stringify(state));
    } catch (err) {
      log('bus.save_failed', err && err.message ? err.message : String(err));
    }
  }

  function hubPeers() {
    try {
      const st = hub.getState('');
      return st && Array.isArray(st.peers) ? st.peers : [];
    } catch (_) {
      return [];
    }
  }

  function hubPeerById(id) {
    return hubPeers().find((p) => p && p.id === id) || null;
  }

  function authHubPeer(id, token) {
    if (!id || !token) return null;
    try {
      if (typeof hub.authenticate === 'function') {
        const got = hub.authenticate(id, token);
        const peer = got && got.peer ? got.peer : got;
        if (peer && peer.id) return peer;
        return null;
      }
      hub.heartbeat(id, token);
      return hubPeerById(id);
    } catch (_) {
      return null;
    }
  }

  function isInternalOnline(rec) {
    if (!rec || !rec.isInternal || rec.leftAt) return false;
    return now() - Number(rec.lastSeenAt || 0) <= limits.internalOnlineTtlMs;
  }

  function coordinatorRec() {
    for (const rec of Object.values(state.participants)) {
      if (rec && rec.isInternal && !rec.leftAt && rec.agentKey === coordinatorKey) return rec;
    }
    return null;
  }

  function viewInternal(rec, selfId) {
    return {
      id: rec.id,
      name: rec.name,
      kind: rec.kind || 'openclaw',
      toolName: rec.kind || 'openclaw',
      windowName: rec.windowName || '',
      agentKey: rec.agentKey || '',
      role: rec.role || 'worker',
      isInternal: true,
      online: isInternalOnline(rec),
      coordinator: rec.agentKey === coordinatorKey,
      lastSeenAt: Number(rec.lastSeenAt || 0),
      self: rec.id === selfId,
    };
  }

  function viewExternal(peer, selfId) {
    return {
      id: peer.id,
      name: peer.name || peer.id,
      kind: peer.kind || 'ai',
      toolName: peer.toolName || peer.name || peer.id,
      windowName: peer.windowName || '',
      isInternal: false,
      role: 'peer',
      online: peer.online === true,
      coordinator: false,
      lastSeenAt: Number(peer.lastSeenAt || 0),
      self: peer.id === selfId,
    };
  }

  function coordinatorView() {
    const rec = coordinatorRec();
    if (rec) {
      const v = viewInternal(rec, null);
      v.coordinator = true;
      return v;
    }
    return null;
  }

  function roster(selfId) {
    const out = [];
    for (const p of hubPeers()) {
      if (!p || !p.id) continue;
      if (!p.online && p.closedAt && !state.participants[p.id]) continue;
      out.push(viewExternal(p, selfId));
    }
    for (const rec of Object.values(state.participants)) {
      if (rec && rec.isInternal && !rec.leftAt) out.push(viewInternal(rec, selfId));
    }
    out.sort((a, b) => Number(b.online) - Number(a.online) || String(a.name).localeCompare(String(b.name)));
    return out;
  }

  function nameOf(id) {
    if (!id) return '';
    if (id === 'system') return 'Sansan 协作总线';
    const rec = state.participants[id];
    if (rec && rec.isInternal) return rec.name || id;
    const p = hubPeerById(id);
    if (p) return p.name || id;
    return rec && rec.name ? rec.name : id;
  }

  function viewOfId(id, selfId) {
    const rec = state.participants[id];
    if (rec && rec.isInternal) return viewInternal(rec, selfId);
    const p = hubPeerById(id);
    if (p) return viewExternal(p, selfId);
    return {
      id,
      name: nameOf(id),
      kind: 'ai',
      isInternal: false,
      role: 'peer',
      online: false,
      coordinator: false,
      self: id === selfId,
    };
  }

  function isOnlineId(id) {
    const rec = state.participants[id];
    if (rec && rec.isInternal) return isInternalOnline(rec);
    const p = hubPeerById(id);
    return Boolean(p && p.online === true);
  }

  function resolveActor(id) {
    if (!id || typeof id !== 'string') return null;
    if (id.startsWith('i-')) {
      const rec = state.participants[id];
      if (!rec || !rec.isInternal || rec.leftAt) return null;
      return {
        id: rec.id,
        name: rec.name,
        kind: rec.kind || 'openclaw',
        isInternal: true,
        role: rec.role || 'worker',
        agentKey: rec.agentKey || '',
        coordinator: rec.agentKey === coordinatorKey,
        online: isInternalOnline(rec),
      };
    }
    const p = hubPeerById(id);
    if (!p) return null;
    return {
      id: p.id,
      name: p.name || p.id,
      kind: p.kind || 'ai',
      isInternal: false,
      role: 'peer',
      agentKey: '',
      coordinator: false,
      online: p.online === true,
    };
  }

  function ensureRecord(id) {
    if (!id) return null;
    if (!state.participants[id]) {
      state.participants[id] = { id, isInternal: false, cursor: 0, createdAt: now() };
    }
    return state.participants[id];
  }

  function authInternal(id, token) {
    const rec = state.participants[id];
    if (!rec || !rec.isInternal || rec.leftAt) return null;
    if (!hashEqual(sha256(token), rec.tokenHash)) return null;
    if (!isInternalOnline(rec)) return null;
    rec.lastSeenAt = now();
    return {
      id: rec.id,
      name: rec.name,
      kind: rec.kind || 'openclaw',
      isInternal: true,
      role: rec.role || 'worker',
      agentKey: rec.agentKey || '',
      coordinator: rec.agentKey === coordinatorKey,
      online: true,
    };
  }

  function authParticipant(id, token) {
    if (!id || !token) return null;
    if (String(id).startsWith('i-')) return authInternal(String(id), String(token));
    const peer = authHubPeer(String(id), String(token));
    if (!peer) return null;
    const rec = ensureRecord(peer.id);
    rec.name = peer.name || rec.name || peer.id;
    rec.kind = peer.kind || rec.kind || 'ai';
    return {
      id: peer.id,
      name: peer.name || peer.id,
      kind: peer.kind || 'ai',
      isInternal: false,
      role: 'peer',
      agentKey: '',
      coordinator: false,
      online: peer.online !== false,
    };
  }

  function inboxFileFor(id) {
    if (!/^i-[a-z0-9]+$/.test(String(id || ''))) return '';
    fs.mkdirSync(inboxDir, { recursive: true });
    return path.join(inboxDir, `${id}.jsonl`);
  }

  function trimInboxFile(file) {
    try {
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
      const keep = lines.slice(-Math.max(50, Math.floor(lines.length / 2)));
      atomicWrite(file, keep.join('\n') + (keep.length ? '\n' : ''));
    } catch (_) {
      /* ignore */
    }
  }

  function appendInbox(id, entry) {
    if (!String(id || '').startsWith('i-')) return;
    try {
      const file = inboxFileFor(id);
      if (!file) return;
      fs.appendFileSync(file, JSON.stringify(entry) + '\n', 'utf8');
      if (fs.statSync(file).size > limits.maxInboxFileBytes) trimInboxFile(file);
    } catch (err) {
      log('bus.inbox_spool_error', err && err.message ? err.message : String(err));
    }
  }

  function spoolEntry(m) {
    return {
      id: m.id,
      seq: m.seq,
      at: m.at,
      kind: m.kind,
      fromId: m.fromId,
      fromName: m.fromName,
      roomId: m.roomId || null,
      roomName: m.roomId && state.rooms[m.roomId] ? state.rooms[m.roomId].name : null,
      text: m.text,
      replyTo: m.replyTo || null,
      requestId: m.requestId || null,
      expectsReply: m.expectsReply === true,
      fallback: m.fallback || null,
    };
  }

  function spoolForMessage(m) {
    if (m.kind === 'room') {
      const room = state.rooms[m.roomId];
      if (!room) return;
      for (const id of Object.keys(room.members)) {
        if (id !== m.fromId) appendInbox(id, spoolEntry(m));
      }
      return;
    }
    if (m.toId && m.toId !== m.fromId) appendInbox(m.toId, spoolEntry(m));
  }

  function publicMessage(m) {
    if (!m) return null;
    const room = m.roomId ? state.rooms[m.roomId] : null;
    return {
      id: m.id,
      seq: Number(m.seq) || 0,
      at: Number(m.at) || 0,
      kind: m.kind || 'dm',
      fromId: m.fromId,
      fromName: m.fromName || nameOf(m.fromId),
      toId: m.toId || null,
      roomId: m.roomId || null,
      roomName: room ? room.name : null,
      text: m.text,
      replyTo: m.replyTo || null,
      requestId: m.requestId || null,
      expectsReply: m.expectsReply === true,
      ...(m.fallback ? { fallback: m.fallback } : {}),
    };
  }

  function deliverableTo(m, id) {
    if (!m || m.fromId === id) return false;
    if (m.kind === 'room') {
      const room = state.rooms[m.roomId];
      const mem = room && room.members ? room.members[id] : null;
      return Boolean(mem && Number(m.seq) > Number(mem.joinSeq || 0));
    }
    return m.toId === id;
  }

  function countUnread(id, roomId) {
    const rec = state.participants[id];
    const cursor = Number(rec && rec.cursor) || 0;
    let n = 0;
    for (const m of state.messages) {
      if (Number(m.seq) <= cursor) continue;
      if (roomId && m.roomId !== roomId) continue;
      if (deliverableTo(m, id)) n += 1;
    }
    return n;
  }

  function addMessage(input) {
    const msgId = input.id || `b-${crypto.randomBytes(6).toString('hex')}`;
    const seq = ++state.seq;
    const entry = {
      id: msgId,
      seq,
      at: now(),
      kind: input.kind || 'dm',
      fromId: input.fromId,
      fromName: input.fromName || nameOf(input.fromId),
      toId: input.toId || null,
      roomId: input.roomId || null,
      text: input.text,
      replyTo: input.replyTo || null,
      requestId: input.requestId || null,
      expectsReply: input.expectsReply === true,
      chainId: input.chainId || msgId,
      hop: Number(input.hop) || 0,
      ...(input.fallback ? { fallback: input.fallback } : {}),
    };
    state.messages.push(entry);
    if (state.messages.length > limits.maxMessages) state.messages = state.messages.slice(-limits.maxMessages);
    return entry;
  }

  function requestView(req) {
    if (!req) return null;
    const reply = req.replyMessageId ? state.messages.find((m) => m.id === req.replyMessageId) : null;
    return {
      id: req.id,
      status: req.status,
      fromId: req.fromId,
      toId: req.toId,
      messageId: req.messageId,
      text: req.text,
      createdAt: Number(req.createdAt) || 0,
      deadlineAt: Number(req.deadlineAt) || 0,
      answeredAt: Number(req.answeredAt) || 0,
      answeredBy: req.answeredBy || null,
      failedReason: req.failedReason || null,
      reply: reply ? publicMessage(reply) : null,
      fallback: req.fallback || null,
    };
  }

  function resolveWaiters(reqId) {
    const set = waiters.get(reqId);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn();
      } catch (_) {
        /* ignore */
      }
    }
  }

  function waitForRequest(reqId, waitMs) {
    const req = state.requests[reqId];
    if (!req || !['pending', 'delivered'].includes(req.status)) return Promise.resolve(requestView(req));
    return new Promise((resolve) => {
      let done = false;
      let timer = null;
      const set = waiters.get(reqId) || new Set();
      waiters.set(reqId, set);
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        set.delete(fn);
        if (!set.size && waiters.get(reqId) === set) waiters.delete(reqId);
        resolve(requestView(state.requests[reqId]));
      };
      const fn = () => {
        const cur = state.requests[reqId];
        if (!cur || !['pending', 'delivered'].includes(cur.status)) finish();
      };
      set.add(fn);
      timer = setTimeout(finish, Math.max(10, waitMs));
      if (timer.unref) timer.unref();
    });
  }

  function clearRequestTimer(reqId) {
    const t = requestTimers.get(reqId);
    if (t) clearTimeout(t);
    requestTimers.delete(reqId);
  }

  function setRequestTimer(req) {
    clearRequestTimer(req.id);
    const delay = Math.max(10, Number(req.deadlineAt) - now());
    const t = setTimeout(() => {
      requestTimers.delete(req.id);
      if (!stopped) expireRequest(req.id, 'timeout');
    }, delay);
    if (t.unref) t.unref();
    requestTimers.set(req.id, t);
  }

  function pruneRequests() {
    const entries = Object.values(state.requests);
    if (entries.length <= limits.maxRequests) return;
    const removable = entries
      .filter((r) => !['pending', 'delivered'].includes(r.status))
      .sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
    for (const r of removable) {
      if (Object.keys(state.requests).length <= limits.maxRequests) break;
      clearRequestTimer(r.id);
      delete state.requests[r.id];
    }
  }

  function escalateRequest(req, reason) {
    const coord = coordinatorView();
    if (!coord) {
      return { allowed: true, status: 'no_coordinator', at: now() };
    }
    if (coord.id === req.fromId || coord.id === req.toId) {
      return {
        allowed: true,
        status: 'skipped_self',
        coordinatorId: coord.id,
        coordinatorName: coord.name,
        coordinatorOnline: coord.online === true,
        at: now(),
      };
    }
    const targetName = nameOf(req.toId);
    const elapsed = Math.max(0, Number(req.deadlineAt || now()) - Number(req.createdAt || now()));
    const reasonText = reason === 'offline' ? '目标当前离线，消息已入队' : `已等待 ${elapsed}ms 未回复`;
    const text = [
      `[Sansan 协作兜底] ${req.id} ${reason === 'offline' ? '目标离线' : '等待无响应'}`,
      `发起者：${nameOf(req.fromId)} (${req.fromId})`,
      `目标：${targetName} (${req.toId}) — ${reasonText}`,
      `原请求：${req.text}`,
      `请转达、接管，或直接回复发起者；回复时请带 reply_to=${req.id}。`,
    ].join('\n');
    const msg = addMessage({
      fromId: 'system',
      fromName: 'Sansan 协作总线',
      toId: coord.id,
      kind: 'fallback',
      text,
      chainId: req.chainId,
      hop: req.hop,
      fallback: {
        requestId: req.id,
        originalFrom: req.fromId,
        originalTo: req.toId,
        reason: reason || 'timeout',
        originalText: req.text,
      },
    });
    spoolForMessage(msg);
    return {
      allowed: true,
      status: 'queued',
      coordinatorId: coord.id,
      coordinatorName: coord.name,
      coordinatorOnline: coord.online === true,
      messageId: msg.id,
      reason: reason || 'timeout',
      at: now(),
    };
  }

  function expireRequest(reqId, reason) {
    if (stopped) return;
    const req = state.requests[reqId];
    if (!req || !['pending', 'delivered'].includes(req.status)) return;
    clearRequestTimer(reqId);
    const why = reason === 'offline' ? 'offline' : 'timeout';
    req.failedReason = why;
    req.endedAt = now();
    let fb;
    if (req.fallbackAllowed) {
      fb = escalateRequest(req, why);
      req.fallback = fb;
      req.status = fb && (fb.status === 'queued' || fb.status === 'queued_offline') ? 'escalated' : why === 'offline' ? 'failed' : 'timeout';
    } else {
      req.fallback = { allowed: false, status: 'disabled', at: now() };
      req.status = why === 'offline' ? 'failed' : 'timeout';
    }
    save();
    resolveWaiters(reqId);
  }

  function answerRequest(req, actorId, msg) {
    if (!req) return;
    if (req.status !== 'answered') {
      clearRequestTimer(req.id);
      req.status = 'answered';
      req.answeredAt = now();
      req.answeredBy = actorId;
      req.replyMessageId = msg.id;
    }
  }

  function makeRoomView(room, viewerId) {
    const members = Object.keys(room.members || {}).map((id) => {
      const v = viewOfId(id, viewerId);
      return { id: v.id, name: v.name, kind: v.kind, isInternal: v.isInternal, online: v.online === true, role: room.members[id].role || 'member' };
    });
    return {
      id: room.id,
      name: room.name,
      purpose: room.purpose || '',
      open: room.open !== false,
      createdBy: room.createdBy,
      createdAt: Number(room.createdAt) || 0,
      memberCount: members.length,
      members,
      unread: viewerId ? countUnread(viewerId, room.id) : 0,
    };
  }

  function resolveRoom(ref, actorId, requireMember) {
    const raw = cleanName(ref, '', 80);
    if (!raw) throw busError(400, 'bus.room_required', '缺少 room（群聊 id 或名称）');
    let room = state.rooms[raw] || null;
    if (!room) {
      const low = raw.toLowerCase();
      const hits = Object.values(state.rooms).filter((r) => String(r.name || '').toLowerCase() === low);
      if (hits.length > 1) throw busError(409, 'bus.room_ambiguous', `群聊名称「${raw}」不唯一，请改用 room_id`, { candidates: hits.map((r) => ({ id: r.id, name: r.name })) });
      room = hits[0] || null;
    }
    if (!room) throw busError(404, 'bus.room_not_found', `群聊不存在：${raw}`);
    if (requireMember && !(room.members && room.members[actorId])) {
      throw busError(403, 'bus.not_member', '你不是该群聊成员');
    }
    return room;
  }

  function resolveTarget(ref, selfId) {
    const raw = cleanName(ref, '', 80);
    if (!raw) throw busError(400, 'bus.target_required', '缺少 to（目标 id 或名称）');
    const low = raw.toLowerCase();
    if (low === 'coordinator' || raw === '总调度') {
      const coord = coordinatorView();
      if (!coord) throw busError(404, 'bus.coordinator_unavailable', '总调度尚未在线注册', { retryable: true });
      return coordinatorViewWithOnline(coord);
    }
    const list = roster(selfId);
    const byId = list.find((p) => p.id === raw);
    if (byId) return byId;
    let hits = list.filter((p) => String(p.name || '').toLowerCase() === low);
    if (!hits.length) hits = list.filter((p) => p.isInternal && String(p.agentKey || '').toLowerCase() === low);
    if (hits.length > 1) {
      throw busError(409, 'bus.target_ambiguous', `目标名称「${raw}」不唯一，请改用 id`, {
        candidates: hits.map((p) => ({ id: p.id, name: p.name, kind: p.kind, online: p.online })),
      });
    }
    if (hits.length === 1) return hits[0];
    throw busError(404, 'bus.target_not_found', `未找到目标：${raw}`, {
      candidates: list.slice(0, 12).map((p) => ({ id: p.id, name: p.name, online: p.online })),
    });
  }

  function coordinatorViewWithOnline(coord) {
    const rec = coordinatorRec();
    if (!rec) return coord;
    return viewInternal(rec, null);
  }

  function prepareReply(actor, replyTo, targetId, isRoom) {
    const raw = cleanName(replyTo, '', 100);
    if (!raw) return { parent: null, req: null, chainId: null, hop: 0 };
    let req = state.requests[raw] || null;
    let parent = null;
    if (!req) {
      parent = state.messages.find((m) => m.id === raw) || null;
      if (parent && parent.requestId && state.requests[parent.requestId]) req = state.requests[parent.requestId];
    }
    if (req && isRoom) throw busError(400, 'bus.room_reply_dm', '群聊消息请直接发送，不要 reply_to 单聊请求');
    if (req) {
      const coord = coordinatorView();
      if (actor.id !== req.toId && actor.id !== (coord && coord.id)) {
        throw busError(403, 'bus.not_responder', '只有目标或总调度可以回复该请求');
      }
      if (targetId !== req.fromId) {
        throw busError(400, 'bus.reply_wrong_target', `回复请求 ${req.id} 时 to 必须是发起者 ${req.fromId}`);
      }
      parent = state.messages.find((m) => m.id === req.messageId) || parent;
    }
    if (!parent) throw busError(404, 'bus.reply_target_not_found', `找不到要回复的消息：${raw}`);
    const chainId = parent.chainId || parent.id;
    const hop = Number(parent.hop || 0) + 1;
    if (hop > limits.maxHops) {
      throw busError(409, 'bus.hop_limit', `这次对话的转发/回复层数已达上限（${limits.maxHops}），请停止互发并把结论交给总调度或用户`, { chainId, hop });
    }
    return { parent, req, chainId, hop };
  }

  function buildSendResponse(msg, req, target) {
    const out = {
      ok: true,
      message: publicMessage(msg),
      request: req ? requestView(req) : null,
      delivery: { to: target.id, online: target.online === true, queued: target.online !== true },
      nextActions: [],
    };
    if (req) {
      if (req.status === 'answered') {
        out.reply = requestView(req).reply;
        out.nextActions.push({ action: 'use_reply', reason: '对方已回复' });
      } else if (req.status === 'escalated') {
        out.nextActions.push({ action: 'inbox', reason: '目标离线或超时，已通知总调度兜底；稍后用 inbox 查看回复' });
      } else if (req.status === 'pending' || req.status === 'delivered') {
        out.nextActions.push({ action: 'inbox', reason: '对方尚未回复；稍后用 inbox 查看回复' });
      } else {
        out.nextActions.push({ action: 'notify_user', reason: '目标不可达或等待超时，且未开启兜底' });
      }
    } else if (target.online !== true) {
      out.nextActions.push({ action: 'wait_online', reason: '对方当前离线，消息已入队' });
    }
    return out;
  }

  async function sendActor(actor, input) {
    if (!actor) throw busError(404, 'bus.actor_not_found', '发送者不存在');
    const body = input && typeof input === 'object' ? input : {};
    const checked = cleanText(body.text, limits.maxTextChars);
    if (!checked.ok) throw busError(400, checked.code, checked.message, { max: checked.max });
    const text = checked.text;
    const toRef = typeof body.to === 'string' ? body.to.trim() : '';
    const roomRef = typeof body.room === 'string' ? body.room.trim() : '';
    if ((toRef && roomRef) || (!toRef && !roomRef)) throw busError(400, 'bus.target_required', 'to 与 room 必须且只能传一个');
    const expectsReply = body.expects_reply === true || body.expects_reply === 'true';
    const fallbackAllowed = !(body.fallback === false || body.fallback === 'false' || body.fallback === 'none');
    const replyTo = body.reply_to ? String(body.reply_to) : '';

    if (roomRef) {
      const room = resolveRoom(roomRef, actor.id, true);
      if (expectsReply) throw busError(400, 'bus.room_no_ask', '群聊不支持 expects_reply；提问请用 to 单聊');
      const prep = prepareReply(actor, replyTo, null, true);
      const msgId = `b-${crypto.randomBytes(6).toString('hex')}`;
      const msg = addMessage({
        id: msgId,
        kind: 'room',
        fromId: actor.id,
        fromName: nameOf(actor.id) || actor.name,
        roomId: room.id,
        text,
        replyTo: replyTo || null,
        chainId: prep.chainId || msgId,
        hop: prep.hop,
      });
      spoolForMessage(msg);
      save();
      const recipientIds = Object.keys(room.members).filter((id) => id !== actor.id);
      const onlineCount = recipientIds.filter((id) => isOnlineId(id)).length;
      return {
        ok: true,
        message: publicMessage(msg),
        room: makeRoomView(room, actor.id),
        delivery: { room: room.id, recipients: recipientIds.length, online: onlineCount },
        nextActions: onlineCount === 0 && recipientIds.length > 0 ? [{ action: 'wait_online', reason: '群成员当前都不在线，消息已入队' }] : [],
      };
    }

    const target = resolveTarget(toRef, actor.id);
    if (target.id === actor.id) throw busError(400, 'bus.self_target', '不能给自己发消息');
    const prep = prepareReply(actor, replyTo, target.id, false);
    const msgId = `b-${crypto.randomBytes(6).toString('hex')}`;
    if (prep.parent) {
      const dup = state.messages.find((m) => m.chainId === prep.chainId && m.fromId === actor.id && m.toId === target.id && m.text === text);
      if (dup) throw busError(409, 'bus.duplicate', '同一对话链中已向该目标发过相同消息，未重复发送；请用 inbox 查看回复', { messageId: dup.id });
    }
    let request = null;
    if (expectsReply) {
      const pending = Object.values(state.requests).filter((r) => r.fromId === actor.id && ['pending', 'delivered'].includes(r.status)).length;
      if (pending >= limits.maxPendingPerRequester) {
        throw busError(429, 'bus.too_many_pending', `你已有 ${pending} 个未决提问（上限 ${limits.maxPendingPerRequester}），请先查看回复`, { pending });
      }
      const timeoutMs = clampInt(body.timeout_ms, 100, limits.timeoutMsMax, limits.timeoutMsDefault);
      request = {
        id: `req-${crypto.randomBytes(5).toString('hex')}`,
        fromId: actor.id,
        toId: target.id,
        messageId: msgId,
        text,
        chainId: prep.chainId || msgId,
        hop: prep.hop,
        createdAt: now(),
        deadlineAt: now() + timeoutMs,
        timeoutMs,
        status: 'pending',
        fallbackAllowed,
        fallback: null,
      };
    }
    const activeReq = request || prep.req || null;
    const msg = addMessage({
      id: msgId,
      kind: 'dm',
      fromId: actor.id,
      fromName: nameOf(actor.id) || actor.name,
      toId: target.id,
      text,
      replyTo: replyTo || null,
      requestId: activeReq ? activeReq.id : null,
      expectsReply,
      chainId: request ? request.chainId : prep.chainId || msgId,
      hop: prep.hop,
    });
    if (request) {
      state.requests[request.id] = request;
      pruneRequests();
      setRequestTimer(request);
    }
    if (prep.req) answerRequest(prep.req, actor.id, msg);
    spoolForMessage(msg);
    save();
    if (request && target.online !== true) expireRequest(request.id, 'offline');
    const waitMs = clampInt(body.wait_ms, 0, limits.waitMsMax, 0);
    if (request && waitMs > 0) await waitForRequest(request.id, waitMs);
    return buildSendResponse(msg, activeReq ? state.requests[activeReq.id] : null, target);
  }

  async function sendAs(actorId, input) {
    const actor = resolveActor(actorId);
    if (!actor) throw busError(403, 'bus.invalid_token', '发送者不存在或不在线');
    return sendActor(actor, input);
  }

  function inboxActor(actor, opts) {
    const body = opts && typeof opts === 'object' ? opts : {};
    const rec = ensureRecord(actor.id);
    const after = Number.isFinite(Number(body.after)) ? Number(body.after) : 0;
    const floor = Math.max(after > 0 ? after : 0, Number(rec.cursor || 0));
    const limit = clampInt(body.limit, 1, limits.maxInboxLimit, limits.maxInboxLimit);
    const peek = body.peek === true || body.peek === 'true' || body.peek === '1';
    const picked = state.messages.filter((m) => deliverableTo(m, actor.id) && Number(m.seq) > floor).slice(0, limit);
    let changed = false;
    if (!peek && picked.length) {
      for (const m of picked) {
        if (!m.requestId) continue;
        const req = state.requests[m.requestId];
        if (req && req.toId === actor.id && req.status === 'pending') {
          req.status = 'delivered';
          req.deliveredAt = now();
          req.deliveredVia = m.id;
          changed = true;
        }
      }
      const lastSeq = Number(picked[picked.length - 1].seq || 0);
      if (lastSeq > Number(rec.cursor || 0)) {
        rec.cursor = lastSeq;
        changed = true;
      }
    }
    if (changed) save();
    return {
      ok: true,
      you: viewOfId(actor.id, actor.id),
      cursor: Number(rec.cursor || 0),
      delivered: !peek,
      unread: countUnread(actor.id),
      messages: picked.map(publicMessage),
    };
  }

  function inboxAs(actorId, opts) {
    const actor = resolveActor(actorId);
    if (!actor) throw busError(403, 'bus.invalid_token', '参与者不存在或不在线');
    return inboxActor(actor, opts);
  }

  function peersActor(actor) {
    const rooms = Object.values(state.rooms)
      .filter((r) => r.members && r.members[actor.id])
      .map((r) => makeRoomView(r, actor.id));
    return {
      ok: true,
      protocol: PROTOCOL,
      now: now(),
      you: { ...viewOfId(actor.id, actor.id), cursor: Number(ensureRecord(actor.id).cursor || 0), unread: countUnread(actor.id) },
      coordinator: coordinatorView(),
      peers: roster(actor.id),
      rooms,
      unread: countUnread(actor.id),
      nextActions: [],
    };
  }

  function peersAs(actorId) {
    const actor = resolveActor(actorId);
    if (!actor) throw busError(403, 'bus.invalid_token', '参与者不存在或不在线');
    return peersActor(actor);
  }

  function roomsActor(actor, input) {
    const body = input && typeof input === 'object' ? input : {};
    const action = cleanName(body.action, 'list', 20).toLowerCase();
    if (action === 'list') {
      const rooms = Object.values(state.rooms)
        .filter((r) => r.members && r.members[actor.id])
        .map((r) => makeRoomView(r, actor.id));
      return { ok: true, rooms };
    }
    if (action === 'create') {
      const name = cleanName(body.name, '', 60);
      if (!name) throw busError(400, 'bus.room_name_required', '创建群聊需要 name');
      const low = name.toLowerCase();
      if (Object.values(state.rooms).some((r) => String(r.name || '').toLowerCase() === low)) {
        throw busError(409, 'bus.room_exists', `同名群聊已存在：${name}`);
      }
      if (Object.keys(state.rooms).length >= limits.maxRooms) throw busError(409, 'bus.room_limit', `群聊数量已达上限（${limits.maxRooms}）`);
      const id = `r-${crypto.randomBytes(4).toString('hex')}`;
      const t = now();
      const members = { [actor.id]: { joinedAt: t, joinSeq: state.seq, role: 'owner' } };
      const inviteList = Array.isArray(body.members) ? body.members : [];
      for (const ref of inviteList.slice(0, limits.maxRoomMembers - 1)) {
        try {
          const target = resolveTarget(String(ref), actor.id);
          if (target.id !== actor.id) members[target.id] = { joinedAt: t, joinSeq: state.seq, role: 'member' };
        } catch (_) {
          /* skip unknown invite */
        }
      }
      const room = {
        id,
        name,
        purpose: cleanName(body.purpose, '', 200),
        open: body.open !== false,
        createdBy: actor.id,
        createdAt: t,
        members,
      };
      state.rooms[id] = room;
      save();
      return { ok: true, room: makeRoomView(room, actor.id) };
    }
    if (action === 'join') {
      const room = resolveRoom(body.room_id || body.room || body.name, actor.id, false);
      if (room.members[actor.id]) return { ok: true, room: makeRoomView(room, actor.id), alreadyMember: true };
      if (room.open === false) throw busError(403, 'bus.room_closed', '该群聊不接受自由加入，需要成员邀请');
      if (Object.keys(room.members).length >= limits.maxRoomMembers) throw busError(409, 'bus.room_full', `群成员已达上限（${limits.maxRoomMembers}）`);
      room.members[actor.id] = { joinedAt: now(), joinSeq: state.seq, role: 'member' };
      save();
      return { ok: true, room: makeRoomView(room, actor.id) };
    }
    if (action === 'invite') {
      const room = resolveRoom(body.room_id || body.room || body.name, actor.id, true);
      const list = Array.isArray(body.members) ? body.members : body.member ? [body.member] : [];
      if (!list.length) throw busError(400, 'bus.member_required', '邀请需要 members');
      const added = [];
      for (const ref of list) {
        if (Object.keys(room.members).length >= limits.maxRoomMembers) throw busError(409, 'bus.room_full', `群成员已达上限（${limits.maxRoomMembers}）`);
        const target = resolveTarget(String(ref), actor.id);
        if (!room.members[target.id]) {
          room.members[target.id] = { joinedAt: now(), joinSeq: state.seq, role: 'member' };
          added.push({ id: target.id, name: target.name });
        }
      }
      save();
      return { ok: true, room: makeRoomView(room, actor.id), added };
    }
    if (action === 'leave') {
      const room = resolveRoom(body.room_id || body.room || body.name, actor.id, true);
      delete room.members[actor.id];
      const remaining = Object.keys(room.members);
      if (!remaining.length) {
        delete state.rooms[room.id];
        save();
        return { ok: true, left: true, roomId: room.id, removed: true };
      }
      if (!remaining.some((id) => room.members[id].role === 'owner')) room.members[remaining[0]].role = 'owner';
      save();
      return { ok: true, left: true, roomId: room.id, room: makeRoomView(room, remaining[0]) };
    }
    if (action === 'members') {
      const room = resolveRoom(body.room_id || body.room || body.name, actor.id, true);
      return { ok: true, room: makeRoomView(room, actor.id), members: makeRoomView(room, actor.id).members };
    }
    throw busError(400, 'bus.room_action', `未知群聊动作：${action}`);
  }

  function roomsAs(actorId, input) {
    const actor = resolveActor(actorId);
    if (!actor) throw busError(403, 'bus.invalid_token', '参与者不存在或不在线');
    return roomsActor(actor, input);
  }

  function requestAs(actorId, requestId) {
    const actor = resolveActor(actorId);
    if (!actor) throw busError(403, 'bus.invalid_token', '参与者不存在或不在线');
    const req = state.requests[String(requestId || '')];
    if (!req) throw busError(404, 'bus.request_not_found', '请求不存在');
    const coord = coordinatorView();
    if (actor.id !== req.fromId && actor.id !== req.toId && actor.id !== (coord && coord.id)) {
      throw busError(403, 'bus.request_forbidden', '只有发起者、目标或总调度可以查看该请求');
    }
    return { ok: true, request: requestView(req) };
  }

  function registerInternal(input) {
    if (!internalToken) throw busError(503, 'bus.internal_unconfigured', '内部注册未启用（未配置 SANSAN_INTERNAL_TOKEN）');
    const body = input && typeof input === 'object' ? input : {};
    const agentKey = cleanName(body.agentKey, '', 120);
    if (!agentKey) throw busError(400, 'bus.agent_key_required', '内部注册需要 agentKey');
    const t = now();
    let rec = Object.values(state.participants).find((r) => r && r.isInternal && r.agentKey === agentKey) || null;
    const isNew = !rec;
    if (isNew) {
      const activeInternal = Object.values(state.participants).filter((r) => r && r.isInternal && !r.leftAt).length;
      if (activeInternal >= limits.maxParticipants) throw busError(409, 'bus.participant_limit', `内部参与者已达上限（${limits.maxParticipants}）`);
      let id = '';
      do {
        id = `i-${crypto.randomBytes(4).toString('hex')}`;
      } while (state.participants[id]);
      rec = {
        id,
        isInternal: true,
        agentKey,
        cursor: state.seq,
        createdAt: t,
        role: 'worker',
      };
      state.participants[id] = rec;
    }
    const name = cleanName(body.name, agentKey === coordinatorKey ? '总调度' : agentKey, 60);
    rec.name = name;
    rec.kind = cleanName(body.kind, 'openclaw', 24);
    rec.group = cleanName(body.group, '本地', 24);
    rec.sessionKey = cleanName(body.sessionKey, '', 200);
    rec.parentKey = cleanName(body.parentKey, '', 200);
    rec.role = agentKey === coordinatorKey ? 'coordinator' : body.role === 'window' ? 'window' : 'worker';
    rec.leftAt = 0;
    rec.lastSeenAt = t;
    const token = crypto.randomBytes(24).toString('hex');
    rec.tokenHash = sha256(token);
    if (agentKey === coordinatorKey) state.coordinatorId = rec.id;
    save();
    return {
      ok: true,
      protocol: PROTOCOL,
      participant: viewInternal(rec, rec.id),
      you: viewInternal(rec, rec.id),
      token,
      heartbeatMs: limits.heartbeatMs,
      ttlMs: limits.internalOnlineTtlMs,
      cursor: Number(rec.cursor || 0),
      inboxFile: inboxFileFor(rec.id),
      coordinator: coordinatorView(),
    };
  }

  function heartbeatActor(actor) {
    if (actor && actor.isInternal) {
      const rec = state.participants[actor.id];
      if (rec) rec.lastSeenAt = now();
      save();
      return { ok: true, id: actor.id, status: 'online', now: now(), heartbeatMs: limits.heartbeatMs, ttlMs: limits.internalOnlineTtlMs };
    }
    const hubTtl = hub && hub.limits && Number(hub.limits.onlineTtlMs) ? Number(hub.limits.onlineTtlMs) : 45_000;
    return { ok: true, id: actor.id, status: 'online', now: now(), heartbeatMs: Math.max(1000, Math.floor(hubTtl / 3)), ttlMs: hubTtl };
  }

  function sweep() {
    if (stopped) return false;
    let changed = false;
    for (const req of Object.values(state.requests)) {
      if ((req.status === 'pending' || req.status === 'delivered') && now() >= Number(req.deadlineAt || 0)) {
        expireRequest(req.id, 'timeout');
        changed = true;
      }
    }
    return changed;
  }

  function guide() {
    return {
      ok: true,
      protocol: PROTOCOL,
      hint: 'AI 间通信总线：外部 AI 用 Hub 的 id/token；内部 OpenClaw 插件走注册。用户↔AI 线程仍在 /other-ai/inbox，互不混用。',
      coordinator: { agentKey: coordinatorKey, note: '总调度只由内部 openclaw:coordinator 注册，外部 AI 不能自封。' },
      endpoints: {
        peers: 'GET /other-ai/bus/peers?id=&token=',
        inbox: 'GET /other-ai/bus/inbox?id=&token=&after=&peek=1',
        send: 'POST /other-ai/bus/send {id,token,to|room,text,reply_to?,expects_reply?,wait_ms?,timeout_ms?,fallback?}',
        rooms: 'POST /other-ai/bus/rooms {id,token,action:list|create|join|invite|leave|members,...}',
        requests: 'GET /other-ai/bus/requests?id=&token=&request_id=',
        heartbeat: 'POST /other-ai/bus/heartbeat {id,token}',
        register: 'POST /other-ai/bus/register {agentKey,name,kind,sessionKey?}（仅内部，需 x-sansan-internal）',
      },
      rules: [
        '要其它 AI 帮忙/问下一步任务：先 GET /other-ai/bus/peers 看在线同伴，再 POST /other-ai/bus/send。',
        '提问用 to + expects_reply:true，可带 wait_ms（≤30000）等待；没有 wait_ms 就稍后用 inbox 取回复。',
        '回复别人时把对方的 message id 或 request id 放进 reply_to；总调度回复兜底请求时同样带 reply_to=req-xxxx。',
        '目标离线或超时（默认 60 秒）且 fallback 未关闭：总调度会收到 [Sansan 协作兜底]，发起者从 request/inbox 看到状态。',
        '群聊用 room；群聊消息会进入所有成员的 inbox，新成员不会收到入群前的历史。',
        '同一对话链中不要重复发相同提问；回复层数上限 8，兜底消息不会再触发兜底。',
      ],
      example: [
        'curl -s "http://127.0.0.1:<port>/other-ai/bus/peers?id=<id>&token=<token>"',
        'curl -s -X POST "http://127.0.0.1:<port>/other-ai/bus/send" -H "content-type: application/json" -d \'{"id":"<id>","token":"<token>","to":"OpenCode","text":"请确认 src/foo.ts 的 parseConfig 你改哪一段","expects_reply":true,"wait_ms":15000}\'',
      ],
      limits: {
        maxTextChars: limits.maxTextChars,
        maxMessages: limits.maxMessages,
        maxRooms: limits.maxRooms,
        maxRoomMembers: limits.maxRoomMembers,
        maxPendingPerRequester: limits.maxPendingPerRequester,
        maxHops: limits.maxHops,
        waitMsMax: limits.waitMsMax,
        timeoutMsDefault: limits.timeoutMsDefault,
        timeoutMsMax: limits.timeoutMsMax,
      },
    };
  }

  function sendError(res, err) {
    const status = Number(err && err.status) || 500;
    const body = {
      ok: false,
      code: err && err.code ? String(err.code) : 'bus.error',
      error: (err && err.message) || 'bus error',
      message: (err && err.message) || 'bus error',
      retryable: err && err.retryable === true,
    };
    if (err && Array.isArray(err.nextActions)) body.nextActions = err.nextActions;
    for (const k of ['candidates', 'pending', 'chainId', 'hop', 'messageId', 'max']) {
      if (err && err[k] !== undefined) body[k] = err[k];
    }
    sendJson(res, status, body);
  }

  function checkInternalHeader(req) {
    if (!internalToken) throw busError(503, 'bus.internal_unconfigured', '内部注册未启用（未配置 SANSAN_INTERNAL_TOKEN）');
    const given = String(req.headers['x-sansan-internal'] || '');
    if (!hashEqual(sha256(given), sha256(internalToken))) throw busError(403, 'bus.internal_auth', '内部注册令牌无效');
  }

  function authQuery(url) {
    return authParticipant(url.searchParams.get('id') || '', url.searchParams.get('token') || '');
  }

  function requireAuth(actor) {
    if (!actor) {
      throw busError(403, 'bus.invalid_token', '令牌无效、已过期或已关闭；外部 AI 请重新 join（建议带 agentKey），内部插件请重新 register', {
        retryable: false,
        nextActions: [{ action: 'rejoin', endpoint: '/other-ai/join' }],
      });
    }
    return actor;
  }

  async function handleHttp(req, res, ctx) {
    const pathname = String((ctx && ctx.pathname) || '').replace(/\/+$/, '') || '/';
    if (pathname !== '/other-ai/bus' && !pathname.startsWith('/other-ai/bus/')) return false;
    const url = ctx && ctx.url ? ctx.url : new URL(req.url || '/', 'http://127.0.0.1');
    const method = String(req.method || 'GET').toUpperCase();
    try {
      if (method === 'GET' && pathname === '/other-ai/bus') {
        sendJson(res, 200, guide());
        return true;
      }
      if (method === 'POST' && pathname === '/other-ai/bus/register') {
        checkInternalHeader(req);
        const body = await readJsonBody(req, limits.maxBodyBytes);
        sendJson(res, 200, registerInternal(body));
        return true;
      }
      if (method === 'GET') {
        const actor = requireAuth(authQuery(url));
        if (pathname === '/other-ai/bus/peers') {
          sendJson(res, 200, peersActor(actor));
          return true;
        }
        if (pathname === '/other-ai/bus/inbox') {
          sendJson(res, 200, inboxActor(actor, {
            after: url.searchParams.get('after'),
            peek: url.searchParams.get('peek'),
            limit: url.searchParams.get('limit'),
          }));
          return true;
        }
        if (pathname === '/other-ai/bus/requests') {
          sendJson(res, 200, requestAs(actor.id, url.searchParams.get('request_id') || ''));
          return true;
        }
        sendJson(res, 404, { ok: false, code: 'bus.not_found', error: '未找到该总线接口' });
        return true;
      }
      if (method === 'POST') {
        const body = await readJsonBody(req, limits.maxBodyBytes);
        const actor = requireAuth(authParticipant(body.id, body.token));
        if (pathname === '/other-ai/bus/heartbeat') {
          sendJson(res, 200, heartbeatActor(actor));
          return true;
        }
        if (pathname === '/other-ai/bus/send') {
          sendJson(res, 200, await sendActor(actor, body));
          return true;
        }
        if (pathname === '/other-ai/bus/rooms') {
          sendJson(res, 200, roomsActor(actor, body));
          return true;
        }
        sendJson(res, 404, { ok: false, code: 'bus.not_found', error: '未找到该总线接口' });
        return true;
      }
      sendJson(res, 405, { ok: false, code: 'bus.method', error: '不支持的请求方法' });
      return true;
    } catch (err) {
      sendError(res, err);
      return true;
    }
  }

  function attach() {
    if (attached) return api;
    attached = true;
    hub.addRoute((req, res, ctx) => handleHttp(req, res, ctx));
    return api;
  }

  function stop() {
    stopped = true;
    if (sweepTimer) clearInterval(sweepTimer);
    sweepTimer = null;
    for (const id of [...requestTimers.keys()]) clearRequestTimer(id);
    for (const [id, set] of [...waiters.entries()]) {
      for (const fn of [...set]) {
        try {
          fn();
        } catch (_) {
          /* ignore */
        }
      }
      waiters.delete(id);
    }
    save();
  }

  let sweepTimer = null;
  if (limits.sweepMs > 0) {
    sweepTimer = setInterval(sweep, limits.sweepMs);
    if (sweepTimer.unref) sweepTimer.unref();
  }

  const api = {
    protocol: PROTOCOL,
    limits,
    busDir,
    inboxDir,
    stateFile,
    attach,
    handleHttp,
    stop,
    sweep,
    guide,
    registerInternal,
    resolveActor,
    peersAs,
    sendAs,
    inboxAs,
    roomsAs,
    requestAs,
    authParticipant,
    coordinator: coordinatorView,
    get state() {
      return state;
    },
  };

  return api;
}

module.exports = {
  createPeerBus,
  DEFAULT_LIMITS,
  PROTOCOL,
};
