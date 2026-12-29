'use strict';

/*
 * 本地其它 AI 消息中心（Other-AI Hub）
 *
 * 定位：
 * - 桌面主进程里的本机消息与接入桥：其它本地 AI 智能体用极简 HTTP JSON 加入（默认 127.0.0.1:18790），
 *   与人类在各自窗口里收发消息；界面显示在线 / 不在线、上次发消息时间、可折叠的文字记录与有界日志。
 * - 窗口文字记录单独保存在缓存（<userData>/cache/other-ai/threads/<id>.json），绝不写入 OpenClaw 会话，
 *   也不会自动进入 Agent 上下文；只有显式开启「仅窗口上下文」并发送时，才把本窗口消息、已核验摘要与具体任务
 *   组成请求交给该窗口的 AI。
 * - 其它 AI 默认不可读：每个窗口默认锁定（locked=true），锁定状态下连窗口自己的 AI 也不能读取完整记录，
 *   只能通过收件箱取发给自己的消息；跨窗口读取永远 403。人类可以在界面解锁（仅允许该窗口自己的 AI 读取），
 *   其它 peer 的令牌仍然不能读取。
 * - 所有消息、日志、摘要都有硬上限（条数 + 字节数），超出自动裁剪最早记录，避免缓存无限增大。
 *
 * 本模块不依赖 Electron，可被 Node 单元测试直接加载。
 */

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const usageTelemetry = require('./usage-telemetry');
const crypto = require('crypto');
const { editUnit } = require('./lib/collab-edit');

const DEFAULT_LIMITS = Object.freeze({
  maxPeers: 40,
  maxMessagesPerPeer: 200,
  maxMessageChars: 4000,
  maxThreadFileBytes: 512 * 1024,
  maxLogs: 300,
  maxLogChars: 600,
  maxLogFileBytes: 256 * 1024,
  maxSummaryChars: 1200,
  maxContextMessages: 80,
  maxContextChars: 14000,
  onlineTtlMs: 45000,
  sweepMs: 5000,
  maxBodyBytes: 64 * 1024,
  // 容量与生命周期：maxPeers 只数「活跃/最近」接入，历史记录不永久占名额。
  // 24 小时覆盖一轮完整施工会话（接入、离开、同日重连），刚断线的席位仍算最近；
  // 离线超过 7 天的记录在启动或显式清理时归档到独立的 peer-history.json。
  peerActiveWindowMs: 24 * 60 * 60 * 1000,
  peerArchiveAgeMs: 7 * 24 * 60 * 60 * 1000,
  maxPeerHistory: 500,
});

const COLORS = ['#1f8a4c', '#d97706', '#0f766e', '#3b6fd6', '#9d174d', '#7c3aed', '#b45309', '#0369a1'];

// 窗口从属树（雇员层级）与工作区权限：
// - permissionMode: restricted（默认，沿用 per-AI 权限轨）| full（全部权限、免除询问）
// - 改挂/切换继承时把旧有效工作区记入 previousWorkspaces（去重、最多 8 个）
const MAX_PREVIOUS_WORKSPACES = 8;
const PERMISSION_MODES = Object.freeze(['restricted', 'full']);

function normalizePermissionMode(value) {
  return String(value == null ? '' : value).trim() === 'full' ? 'full' : 'restricted';
}

function normalizeWorkspacePath(value) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 300);
}

function normalizeWorkspaceList(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const s = normalizeWorkspacePath(item);
    if (!s) continue;
    if (out.some((x) => x.toLowerCase() === s.toLowerCase())) continue;
    out.push(s);
  }
  return out.slice(-MAX_PREVIOUS_WORKSPACES);
}

// AI 收尾评价：最多保留 1000 条；leave 后旧令牌 30 分钟内可补交评价。
const FEEDBACK_LIMITS = Object.freeze({
  maxEntries: 1000,
  graceMs: 30 * 60 * 1000,
  maxHighlights: 5,
  maxHighlightChars: 200,
  maxTextChars: 500,
  maxLastSessions: 200,
});

// 成功的「修改类动作」才计入无冲突成功；occupy/takeover 只算占位次数。
const MODIFY_ACTIONS = new Set(['write', 'write_patch', 'commit', 'seal', 'takeover']);

function isoNow() {
  return Date.now();
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function fmtStamp(ts) {
  const v = Number(ts || 0);
  if (!v) return '';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '';
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function normText(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

function clipText(value, max) {
  const s = String(value == null ? '' : value);
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 1)) + '…';
}

function cleanEntry(raw, max) {
  return clipText(String(raw == null ? '' : raw).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/\r\n?/g, '\n').trim(), max);
}

function cleanName(raw, fallback, max) {
  const s = normText(String(raw == null ? '' : raw).replace(/[\u0000-\u001f\u007f]/g, ' '));
  return clipText(s || fallback, max);
}

// 不可读名称判定：非空白字符中 ?、�、豆腐块（□/▯）占比达到 60% 即视为接入方用非 UTF-8 发送造成的乱码。
// 取 60% 而不是 100%：乱码常在末尾残留几个可读字符（如「补行???-??」），按比例比全等更稳；
// 正常名称偶尔出现一个 ? 远达不到 60%，不会误伤。
const UNREADABLE_NAME_RATIO = 0.6;

/*
 * 窗口默认命名与序号（多 AI 协同的代号约定）：
 *  - 默认名形如「Sansan雇员N」，窗口**仍显示默认名**时占用 N；
 *  - 一旦改名、或分派角色（名字跟着角色走），N 立即释放给后续新建复用；删除同样释放；
 *  - 改回默认名会重新占用该号，因此不会出现两个窗口抢同一个默认名；
 *  - 每个窗口另有**永不复用**的私有序列码 seqCode（W-0001…）：改名、派角色都不变，
 *    给 AI 之间做稳定识别用（显示用窗口名，内部认序列码）。
 */
const DEFAULT_WINDOW_PREFIX = 'Sansan雇员';
const DEFAULT_WINDOW_RE = /^Sansan雇员(\d+)$/;

function isDefaultWindowName(raw) {
  return DEFAULT_WINDOW_RE.test(String(raw == null ? '' : raw));
}
const UNREADABLE_NAME_RE = /[?\uFFFD\u25A1\u25AF]/g;

function unreadableName(raw) {
  const s = String(raw == null ? '' : raw);
  const solid = (s.match(/[^\s]/g) || []).length;
  if (!solid) return false;
  const bad = (s.match(UNREADABLE_NAME_RE) || []).length;
  return bad / solid >= UNREADABLE_NAME_RATIO;
}

function readableName(raw) {
  const s = String(raw == null ? '' : raw);
  return s && !unreadableName(s) ? s : '';
}

function byteLength(value) {
  return Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
}

function summaryMessages(messages) {
  return (Array.isArray(messages) ? messages : []).filter(
    (m) => m && (m.from === 'user' || m.from === 'peer') && String(m.text || '').trim(),
  );
}

/**
 * 生成仅基于本窗口消息的抽取式摘要（不调用模型、不引用窗口外内容）。
 * 返回对象带 evidence 列表，供 verifySummary 逐条核对。
 */
function generateSummary(messages, nowTs, limits) {
  const L = Object.assign({}, DEFAULT_LIMITS, limits || {});
  const valid = summaryMessages(messages);
  const count = valid.length;
  const generatedAt = Number(nowTs) || isoNow();
  if (!count) {
    return {
      text: '本窗口暂无消息。',
      messageCount: 0,
      userCount: 0,
      peerCount: 0,
      firstAt: 0,
      lastAt: 0,
      lastSeq: 0,
      evidence: [],
      generatedAt,
      algorithm: 'window-extractive-v1',
    };
  }
  const userCount = valid.filter((m) => m.from === 'user').length;
  const peerCount = count - userCount;
  const firstAt = Number(valid[0].at || 0);
  const lastAt = Number(valid[count - 1].at || 0);
  const evidence = [];
  for (let i = valid.length - 1; i >= 0 && evidence.length < 3; i -= 1) {
    const m = valid[i];
    if (evidence.some((e) => e.id === m.id)) continue;
    const raw = normText(m.text);
    const snippet = raw.slice(0, 80);
    evidence.push({
      id: String(m.id || ''),
      seq: Number(m.seq || 0),
      from: m.from,
      author: m.from === 'user' ? '你' : String(m.author || '对方'),
      at: Number(m.at || 0),
      snippet,
      truncated: raw.length > 80,
    });
  }
  evidence.reverse();
  const lines = [];
  lines.push(`本窗口共 ${count} 条消息（你 ${userCount} 条，对方 ${peerCount} 条），时间 ${fmtStamp(firstAt)} 至 ${fmtStamp(lastAt)}。`);
  lines.push('最近要点：');
  for (const ev of evidence) {
    lines.push(`- ${ev.author}（${fmtStamp(ev.at)}）：${ev.snippet}${ev.truncated ? '…' : ''}`);
  }
  let text = lines.join('\n');
  if (text.length > L.maxSummaryChars) text = text.slice(0, Math.max(1, L.maxSummaryChars - 1)) + '…';
  return {
    text,
    messageCount: count,
    userCount,
    peerCount,
    firstAt,
    lastAt,
    lastSeq: Number(valid[count - 1].seq || 0),
    evidence,
    generatedAt,
    algorithm: 'window-extractive-v1',
  };
}

/** 核验摘要：条数、时间线、发送方统计、每条引用都能在本窗口消息中逐字对上。 */
function verifySummary(summary, messages, limits) {
  const L = Object.assign({}, DEFAULT_LIMITS, limits || {});
  const valid = summaryMessages(messages);
  const errors = [];
  const checks = [];
  const addCheck = (id, ok, detail) => {
    checks.push({ id, ok: Boolean(ok), detail: ok ? '' : detail || '' });
    if (!ok) errors.push(detail || id);
  };
  const obj = summary && typeof summary === 'object' ? summary : null;
  const text = obj && typeof obj.text === 'string' ? obj.text : '';
  addCheck('shape', !!obj && text.trim().length > 0 && text.length <= L.maxSummaryChars, '摘要为空或超过长度上限');
  const userCount = valid.filter((m) => m.from === 'user').length;
  const peerCount = valid.length - userCount;
  addCheck(
    'counts',
    !!obj && obj.messageCount === valid.length && obj.userCount === userCount && obj.peerCount === peerCount,
    '消息条数或发送方统计与窗口记录不一致',
  );
  const firstAt = valid.length ? Number(valid[0].at || 0) : 0;
  const lastAt = valid.length ? Number(valid[valid.length - 1].at || 0) : 0;
  const lastSeq = valid.length ? Number(valid[valid.length - 1].seq || 0) : 0;
  addCheck('timeline', !!obj && obj.firstAt === firstAt && obj.lastAt === lastAt && obj.lastSeq === lastSeq, '时间线或消息序号与窗口记录不一致');
  const evList = obj && Array.isArray(obj.evidence) ? obj.evidence : [];
  let evidenceOk = true;
  let evidenceDetail = '';
  if (valid.length > 0 && evList.length === 0) {
    evidenceOk = false;
    evidenceDetail = '摘要缺少可核对的消息引用';
  }
  const seenIds = new Set();
  for (const ev of evList) {
    if (!evidenceOk) break;
    if (!ev || typeof ev.id !== 'string' || !ev.id || seenIds.has(ev.id)) {
      evidenceOk = false;
      evidenceDetail = '摘要引用了重复或不存在的消息';
      break;
    }
    seenIds.add(ev.id);
    const m = valid.find((x) => String(x.id) === ev.id);
    if (!m) {
      evidenceOk = false;
      evidenceDetail = '摘要引用了不属于本窗口的消息';
      break;
    }
    const raw = normText(m.text);
    const expectedSnippet = raw.slice(0, 80);
    const expectedAuthor = m.from === 'user' ? '你' : String(m.author || '对方');
    if (
      ev.from !== m.from ||
      ev.at !== Number(m.at || 0) ||
      ev.seq !== Number(m.seq || 0) ||
      ev.snippet !== expectedSnippet ||
      ev.author !== expectedAuthor
    ) {
      evidenceOk = false;
      evidenceDetail = '摘要引用的发送者、时间或原文片段与本窗口记录不一致';
      break;
    }
    if (!text.includes(expectedAuthor) || !text.includes(expectedSnippet)) {
      evidenceOk = false;
      evidenceDetail = '摘要正文没有逐字包含所引用的窗口原文';
      break;
    }
  }
  addCheck('evidence', evidenceOk, evidenceDetail);
  if (valid.length === 0) {
    addCheck('empty', !!obj && obj.messageCount === 0 && evList.length === 0 && /暂无消息/.test(text), '空窗口的摘要不合法');
  }
  return { ok: errors.length === 0, verified: errors.length === 0, errors, checks };
}

/** 生成后立即核验；核验未通过时返回 verified:false，不伪装成通过。 */
function ensureVerifiedSummary(messages, nowTs, limits) {
  const candidate = generateSummary(messages, nowTs, limits);
  const check = verifySummary(candidate, messages, limits);
  candidate.verified = check.ok;
  candidate.checks = check.checks;
  candidate.errors = check.errors;
  candidate.verifiedAt = Number(nowTs) || isoNow();
  if (check.ok) return candidate;
  const retry = generateSummary(messages, Number(nowTs) || isoNow(), limits);
  const recheck = verifySummary(retry, messages, limits);
  retry.verified = recheck.ok;
  retry.checks = recheck.checks;
  retry.errors = recheck.errors;
  retry.verifiedAt = Number(nowTs) || isoNow();
  return retry;
}

/** 将「本窗口消息 + 已核验摘要 + 具体任务」拼成仅窗口上下文文本。 */
function formatWindowContext(peer, messages, summary, task, limits) {
  const L = Object.assign({}, DEFAULT_LIMITS, limits || {});
  const valid = summaryMessages(messages);
  const picked = valid.slice(-L.maxContextMessages);
  const lines = ['【仅窗口上下文】只阅读本窗口消息、已核验摘要与具体任务。'];
  lines.push(`本窗口消息（${picked.length === valid.length ? `共 ${valid.length} 条` : `最近 ${picked.length} 条 / 共 ${valid.length} 条`}）：`);
  let used = 0;
  let included = 0;
  if (!picked.length) {
    lines.push('（本窗口暂无历史消息）');
  } else {
    for (let i = 0; i < picked.length; i += 1) {
      const m = picked[i];
      const raw = normText(m.text);
      const line = `${i + 1}. [${fmtStamp(m.at)}] ${m.from === 'user' ? '你' : String(m.author || '其他AI')}：${raw}`;
      if (used + line.length > L.maxContextChars && included > 0) {
        lines.push(`…（仅保留前 ${included} 条，其余略）`);
        break;
      }
      lines.push(line);
      used += line.length;
      included += 1;
    }
  }
  lines.push('已核验摘要：');
  lines.push(summary && typeof summary.text === 'string' ? summary.text : '（无摘要）');
  lines.push('具体任务：' + String(task == null ? '' : task));
  return lines.join('\n');
}

function createOtherAiHub(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const userDataDir = path.resolve(String(opts.userDataDir || process.cwd()));
  const cacheRoot = path.join(userDataDir, 'cache', 'other-ai');
  const threadsDir = path.join(cacheRoot, 'threads');
  const peersFile = path.join(cacheRoot, 'peers.json');
  const peerHistoryFile = path.join(cacheRoot, 'peer-history.json');
  const logsFile = path.join(cacheRoot, 'logs.json');
  const feedbackFile = path.join(cacheRoot, 'feedback.json');
  const agentsDir = path.join(userDataDir, 'agents');
  const discoveryDir = path.resolve(String(opts.discoveryDir || process.env.SANSAN_DISCOVERY_DIR || path.join(os.homedir(), '.sansan')));
  const discoveryFile = path.join(discoveryDir, 'endpoint.json');
  const limits = Object.assign({}, DEFAULT_LIMITS, opts.limits && typeof opts.limits === 'object' ? opts.limits : {});
  const now = typeof opts.now === 'function' ? opts.now : isoNow;
  const emit = typeof opts.emit === 'function' ? opts.emit : () => {};
  const preferredPort = Number.isInteger(opts.preferredPort) ? opts.preferredPort : Number(process.env.SANSAN_OTHER_AI_PORT || 18790);
  const host = '127.0.0.1';
  let actualPort = 0;
  let server = null;
  let sweepTimer = null;
  let started = false;
  let startPromise = null;
  let seqCounter = 1;
  let discoveryStartedAt = 0;
  let exitHook = null;
  const extraRoutes = Array.isArray(opts.routes) ? opts.routes.slice() : [];

  // ── Sansan 协作接口（外部 AI 并行开发）：由宿主注入 collab 内核（task-warden/kernel/collab.js）。
  // opts.collab 可以是对象，也可以是返回 Promise<对象> 的函数（懒加载：网关就绪后才知道状态目录）。
  let collabObj = null;
  let collabPending = null;
  function loadCollab() {
    if (collabObj) return Promise.resolve(collabObj);
    if (!opts.collab) return Promise.resolve(null);
    if (!collabPending) {
      collabPending = Promise.resolve()
        .then(() => (typeof opts.collab === 'function' ? opts.collab() : opts.collab))
        .then((c) => {
          const fresh = !collabObj && c && typeof c.handle === 'function';
          collabObj = c && typeof c.handle === 'function' ? c : null;
          collabPending = null;
          if (fresh) broadcast({ type: 'changed', reason: 'collab-ready' });
          return collabObj;
        })
        .catch((err) => {
          collabPending = null;
          addLog('error', 'collab', '', 'Sansan 协作内核加载失败：' + ((err && err.message) || String(err)));
          return null;
        });
    }
    return collabPending;
  }
  function briefingOf(peerId) {
    try {
      if (!collabObj) return null;
      const pr = collabObj.profiles();
      const id = pr.identityFor('ext:' + peerId);
      const st = pr.state();
      return { role: id.role || '', duty: id.duty || '', rules: id.rules || '', profileRev: st.profileRev, delivered: pr.delivered('ext:' + peerId) };
    } catch (_) {
      return null;
    }
  }
  function enforcedOf(peerId) {
    try {
      return collabObj ? collabObj.isEnforced(peerId) === true : null;
    } catch (_) {
      return null;
    }
  }

  /** @type {Map<string, any>} id -> session { token, lastSeenAt, startedAt } */
  const sessions = new Map();
  /** @type {Map<string, any>} id -> 本轮协作统计（join 时重置） */
  const sessionStats = new Map();
  /** @type {any[]} 最近的 AI 收尾评价（最多 1000 条） */
  let feedbackEntries = [];
  /** @type {Map<string, {stats:any, tokenHash:string, leftAt:number}>} leave 后 30 分钟宽限记录（只存令牌 sha256） */
  let lastSessions = new Map();
  /** @type {any[]} */
  let peers = [];
  /** 窗口序列码计数器：单调递增、永不复用（窗口删除也不回退）。 */
  let seqSerial = 0;
  /** @type {any[]} 已归档的接入记录（独立历史表，不参与 maxPeers 计数） */
  let peerHistory = [];
  /** @type {Map<string, {version:number, peerId:string, messages:any[]}>} */
  const threads = new Map();
  /** @type {any[]} */
  let logs = [];

  function broadcast(event) {
    try {
      emit(event);
    } catch (_) {
      /* ignore */
    }
  }

  function safeId(id) {
    return typeof id === 'string' && /^p-[a-z0-9]{4,16}$/i.test(id);
  }

  function writeJson(file, obj) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    fs.renameSync(tmp, file);
  }

  function readJson(file) {
    try {
      if (!fs.existsSync(file)) return null;
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (_) {
      return null;
    }
  }

  // ── AI 收尾评价与正向反馈 ─────────────────────────────
  const FEEDBACK_SCORE_KEYS = ['efficiency', 'accuracy', 'willingness'];

  function sha256(text) {
    return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
  }

  function avgOf(values) {
    const nums = (Array.isArray(values) ? values : []).filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v))).map(Number);
    if (!nums.length) return null;
    return Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 10) / 10;
  }

  function durationText(ms) {
    const total = Math.max(0, Math.round(Number(ms) / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) return `${h} 小时 ${m} 分 ${s} 秒`;
    if (m > 0) return `${m} 分 ${s} 秒`;
    return `${s} 秒`;
  }

  /** 校验并收敛 feedback：分值 1–5 整数（字符串数字可接受），highlights 最多 5 条各 200 字，friction/note 500 字。 */
  function normalizeFeedback(raw) {
    if (raw === undefined || raw === null) return { ok: true, empty: true, value: null };
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, code: 'feedback.invalid', message: 'feedback 必须是对象（可含 efficiency/accuracy/willingness/highlights/friction/note）' };
    }
    const value = { highlights: [], friction: '', note: '' };
    for (const key of FEEDBACK_SCORE_KEYS) {
      const v = raw[key];
      if (v === undefined || v === null || v === '') continue;
      const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.trim()) : NaN;
      if (!Number.isInteger(n) || n < 1 || n > 5) {
        return { ok: false, code: 'feedback.invalid_score', message: `feedback.${key} 必须是 1–5 的整数（收到 ${JSON.stringify(v)}）` };
      }
      value[key] = n;
    }
    const h = raw.highlights;
    const list = typeof h === 'string' ? [h] : Array.isArray(h) ? h.filter((x) => typeof x === 'string') : [];
    value.highlights = list
      .map((x) => clipText(normText(x), FEEDBACK_LIMITS.maxHighlightChars))
      .filter(Boolean)
      .slice(0, FEEDBACK_LIMITS.maxHighlights);
    value.friction = raw.friction == null ? '' : clipText(String(raw.friction), FEEDBACK_LIMITS.maxTextChars);
    value.note = raw.note == null ? '' : clipText(String(raw.note), FEEDBACK_LIMITS.maxTextChars);
    const empty = !FEEDBACK_SCORE_KEYS.some((k) => value[k] !== undefined) && !value.highlights.length && !value.friction && !value.note;
    return { ok: true, empty, value };
  }

  function freshStats(startedAt, scope) {
    return {
      startedAt: Number(startedAt) || now(),
      scope: scope || 'session',
      commits: 0,
      seals: 0,
      writes: 0,
      writePatches: 0,
      occupies: 0,
      files: [],
      conflicts: 0,
      conflictFreeSuccess: 0,
      parallelNoConflict: 0,
      collabCalls: 0,
      collabErrors: 0,
    };
  }

  function statsSnapshot(stats) {
    if (!stats) return null;
    return {
      startedAt: Number(stats.startedAt) || 0,
      scope: stats.scope || 'session',
      commits: Number(stats.commits) || 0,
      seals: Number(stats.seals) || 0,
      writes: Number(stats.writes) || 0,
      writePatches: Number(stats.writePatches) || 0,
      occupies: Number(stats.occupies) || 0,
      files: Array.isArray(stats.files) ? stats.files.slice() : [],
      conflicts: Number(stats.conflicts) || 0,
      conflictFreeSuccess: Number(stats.conflictFreeSuccess) || 0,
      parallelNoConflict: Number(stats.parallelNoConflict) || 0,
      collabCalls: Number(stats.collabCalls) || 0,
      collabErrors: Number(stats.collabErrors) || 0,
    };
  }

  function onlineOthers(selfId) {
    const t = now();
    let count = 0;
    for (const [id, s] of sessions) {
      if (id !== selfId && t - s.lastSeenAt <= limits.onlineTtlMs) count += 1;
    }
    return count;
  }

  /** 在 collab 路由里按真实返回累计本轮战绩；只加真实发生过的调用，不编造。 */
  function countCollabCall(peerId, action, requestBody, status, payload) {
    let stats = sessionStats.get(peerId);
    if (!stats) {
      const s = sessions.get(peerId);
      stats = freshStats(s && s.startedAt, 'since-restart');
      sessionStats.set(peerId, stats);
    }
    stats.collabCalls += 1;
    const body = requestBody && typeof requestBody === 'object' ? requestBody : {};
    const pay = payload && typeof payload === 'object' ? payload : {};
    const file = String(body.file || body.path || pay.file || (pay.unit && pay.unit.file) || '');
    if (file && !stats.files.includes(file)) stats.files.push(file);
    if (status === 409) stats.conflicts += 1;
    else if (status >= 400) stats.collabErrors += 1;
    if (!(status < 400 && pay.ok !== false)) return;
    if (action === 'commit') stats.commits += 1;
    else if (action === 'seal') stats.seals += 1;
    else if (action === 'write') stats.writes += 1;
    else if (action === 'write_patch') stats.writePatches += 1;
    if (action === 'occupy' || action === 'takeover') stats.occupies += 1;
    if (MODIFY_ACTIONS.has(action)) {
      stats.conflictFreeSuccess += 1;
      if (onlineOthers(peerId) > 0) stats.parallelNoConflict += 1;
    }
  }

  function receiptOf(peer, stats, endAt) {
    const snap = statsSnapshot(stats) || statsSnapshot(freshStats(now(), 'since-restart'));
    const end = Number(endAt) || now();
    const durationMs = Math.max(0, end - Number(snap.startedAt || end));
    return {
      peerId: peer ? peer.id : null,
      name: peer ? peer.name : '',
      toolName: peer ? peer.toolName || peer.name : '',
      windowName: peer ? peer.windowName || peer.name : '',
      startedAt: snap.startedAt,
      durationMs,
      durationText: durationText(durationMs),
      commits: snap.commits,
      seals: snap.seals,
      writes: snap.writes,
      writePatches: snap.writePatches,
      occupies: snap.occupies,
      filesTouched: snap.files.length,
      files: snap.files,
      conflicts: snap.conflicts,
      conflictFreeSuccess: snap.conflictFreeSuccess,
      parallelNoConflict: snap.parallelNoConflict,
      collabCalls: snap.collabCalls,
      collabErrors: snap.collabErrors,
      statsScope: snap.scope || 'session',
    };
  }

  function positiveFeedbackFor(receipt, recorded) {
    const invite = '如果方便，下次可在 leave 时顺手附带 feedback（效率/精度/意愿 1–5 分），帮助 Sansan 继续改进。';
    const thanks = '感谢顺手反馈，已记录，用于继续优化 Sansan，期待下次继续合作。';
    const tail = recorded ? thanks : invite;
    if (!receipt || receipt.statsScope === 'none') {
      return '已记录本轮评价，用于继续优化 Sansan。下次在任务收尾时调 leave，可自动拿到本轮协作战报。';
    }
    if (!receipt.collabCalls) {
      return '本轮没有经 Sansan 的文件修改记录，感谢使用 Sansan 协作。' + tail;
    }
    const parts = [];
    const submitted = receipt.commits + receipt.seals;
    const written = receipt.writes + receipt.writePatches;
    if (submitted > 0) parts.push(`本轮通过 Sansan 完成 ${submitted} 次提交（commit ${receipt.commits} / seal ${receipt.seals}）、${written} 次写入，覆盖 ${receipt.filesTouched} 个文件，用时 ${receipt.durationText}。`);
    else if (written > 0) parts.push(`本轮通过 Sansan 完成 ${written} 次写入，覆盖 ${receipt.filesTouched} 个文件，用时 ${receipt.durationText}。`);
    else parts.push(`本轮在 Sansan 上完成 ${receipt.collabCalls} 次协作调用，用时 ${receipt.durationText}。`);
    if (receipt.conflicts === 0 && receipt.conflictFreeSuccess > 0) parts.push('全程 0 次占位冲突。');
    if (receipt.conflicts > 0) parts.push(`遇到 ${receipt.conflicts} 次占位冲突。`);
    if (receipt.parallelNoConflict > 0) parts.push(`其中 ${receipt.parallelNoConflict} 次是在其它 AI 同时在线时无冲突完成的并行协作。`);
    parts.push(tail);
    return parts.join('');
  }

  function publicFeedback(e) {
    return {
      id: e.id,
      at: e.at,
      toolName: e.toolName || '',
      windowName: e.windowName || '',
      peerId: e.peerId || null,
      efficiency: e.efficiency == null ? null : e.efficiency,
      accuracy: e.accuracy == null ? null : e.accuracy,
      willingness: e.willingness == null ? null : e.willingness,
      highlights: Array.isArray(e.highlights) ? e.highlights : [],
      friction: e.friction || '',
      note: e.note || '',
      via: e.via || 'direct',
      seq: Number(e.seq) || 0,
      statsScope: e.statsScope || 'none',
    };
  }

  function summarizeFeedback(list) {
    const entries = Array.isArray(list) ? list : [];
    const scores = [];
    for (const e of entries) for (const k of FEEDBACK_SCORE_KEYS) if (Number.isInteger(e[k])) scores.push(e[k]);
    const groups = new Map();
    for (const e of entries) {
      const key = String(e.toolName || '未知').toLowerCase();
      if (!groups.has(key)) groups.set(key, { toolName: e.toolName || '未知', list: [] });
      groups.get(key).list.push(e);
    }
    return {
      count: entries.length,
      avgEfficiency: avgOf(entries.map((e) => e.efficiency)),
      avgAccuracy: avgOf(entries.map((e) => e.accuracy)),
      avgWillingness: avgOf(entries.map((e) => e.willingness)),
      highScoreRate: scores.length ? Math.round((scores.filter((v) => v >= 4).length / scores.length) * 100) / 100 : null,
      byTool: Array.from(groups.values())
        .map((g) => ({
          toolName: g.toolName,
          count: g.list.length,
          avgEfficiency: avgOf(g.list.map((e) => e.efficiency)),
          avgAccuracy: avgOf(g.list.map((e) => e.accuracy)),
          avgWillingness: avgOf(g.list.map((e) => e.willingness)),
        }))
        .sort((a, b) => b.count - a.count),
    };
  }

  function persistFeedback() {
    try {
      const last = {};
      for (const [id, rec] of lastSessions) last[id] = { stats: rec.stats, tokenHash: rec.tokenHash, leftAt: rec.leftAt };
      writeJson(feedbackFile, { version: 1, updatedAt: now(), entries: feedbackEntries, lastSessions: last });
    } catch (_) {
      /* 落盘失败不影响主流程 */
    }
  }

  function pruneLastSessions() {
    const t = now();
    for (const [id, rec] of lastSessions) {
      if (!rec.leftAt || t - rec.leftAt > FEEDBACK_LIMITS.graceMs) lastSessions.delete(id);
    }
    if (lastSessions.size > FEEDBACK_LIMITS.maxLastSessions) {
      const sorted = Array.from(lastSessions.entries()).sort((a, b) => (a[1].leftAt || 0) - (b[1].leftAt || 0));
      for (const [id] of sorted.slice(0, lastSessions.size - FEEDBACK_LIMITS.maxLastSessions)) lastSessions.delete(id);
    }
    return lastSessions.size;
  }

  function loadFeedbackStore() {
    feedbackEntries = [];
    lastSessions = new Map();
    const raw = readJson(feedbackFile);
    if (!raw || typeof raw !== 'object') return;
    feedbackEntries = (Array.isArray(raw.entries) ? raw.entries : []).filter((e) => e && typeof e === 'object').slice(-FEEDBACK_LIMITS.maxEntries);
    const ls = raw.lastSessions && typeof raw.lastSessions === 'object' ? raw.lastSessions : {};
    for (const [id, rec] of Object.entries(ls)) {
      if (!safeId(id) || !rec || typeof rec !== 'object' || typeof rec.tokenHash !== 'string' || !rec.tokenHash) continue;
      lastSessions.set(id, { stats: rec.stats && typeof rec.stats === 'object' ? rec.stats : null, tokenHash: rec.tokenHash, leftAt: Number(rec.leftAt) || 0 });
    }
    pruneLastSessions();
  }

  /** leave / 心跳超时：把本轮统计快照 + 令牌 sha256 留给 30 分钟内的独立评价引用。 */
  function snapshotLastSession(id, session) {
    const stats = sessionStats.get(id);
    if (!stats || !session || !session.token) return null;
    const rec = { stats: statsSnapshot(stats), tokenHash: sha256(session.token), leftAt: now() };
    lastSessions.set(id, rec);
    sessionStats.delete(id);
    pruneLastSessions();
    persistFeedback();
    return rec;
  }

  function recordFeedbackEntry(input) {
    const i = input || {};
    const value = i.value || { highlights: [], friction: '', note: '' };
    const peer = i.peer || null;
    const seq = feedbackEntries.filter((e) => (peer ? e.peerId === peer.id : !e.peerId)).length + 1;
    const entry = {
      id: `fb-${crypto.randomBytes(5).toString('hex')}`,
      at: now(),
      peerId: peer ? peer.id : null,
      toolName: cleanName(i.toolName || (peer && peer.toolName) || '', '', 40),
      windowName: cleanName(i.windowName || (peer && peer.windowName) || '', '', 60),
      efficiency: value.efficiency === undefined ? null : value.efficiency,
      accuracy: value.accuracy === undefined ? null : value.accuracy,
      willingness: value.willingness === undefined ? null : value.willingness,
      highlights: Array.isArray(value.highlights) ? value.highlights : [],
      friction: value.friction || '',
      note: value.note || '',
      via: i.via === 'leave' ? 'leave' : 'direct',
      seq,
      statsScope: i.receipt ? i.receipt.statsScope : 'none',
    };
    feedbackEntries.push(entry);
    if (feedbackEntries.length > FEEDBACK_LIMITS.maxEntries) feedbackEntries = feedbackEntries.slice(-FEEDBACK_LIMITS.maxEntries);
    persistFeedback();
    if (typeof usageTelemetry.recordFeedback === 'function') {
      usageTelemetry.recordFeedback({
        path: entry.via === 'leave' ? '/other-ai/leave' : '/other-ai/feedback',
        via: entry.via,
        agent: peer ? { id: peer.id, name: peer.name } : null,
        toolName: entry.toolName,
        windowName: entry.windowName,
        efficiency: entry.efficiency,
        accuracy: entry.accuracy,
        willingness: entry.willingness,
        highlights: entry.highlights,
        friction: entry.friction,
        note: entry.note,
        receipt: i.receipt || null,
      });
    }
    return entry;
  }

  function listFeedback(query) {
    const q = query || {};
    const rawLimit = Number(q.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 20;
    const tool = cleanName(q.tool, '', 40).toLowerCase();
    const recent = feedbackEntries
      .slice()
      .reverse()
      .filter((e) => !tool || String(e.toolName || '').toLowerCase() === tool)
      .slice(0, limit)
      .map(publicFeedback);
    return { ok: true, summary: summarizeFeedback(feedbackEntries), recent };
  }

  /** 独立提交评价：在线会话 → leave 后宽限期旧令牌 → 仅按名称归属（不给数字）。 */
  function submitFeedback(input) {
    const body = input && typeof input === 'object' ? input : {};
    const parsed = normalizeFeedback(body.feedback);
    if (!parsed.ok) {
      const err = new Error(parsed.message);
      err.status = 400;
      err.code = parsed.code;
      throw err;
    }
    if (parsed.empty) {
      const err = new Error('feedback 至少需要一个有效字段（效率/精度/意愿分值，或亮点/卡点/备注文字）');
      err.status = 400;
      err.code = 'feedback.empty';
      throw err;
    }
    const peerId = String(body.id || body.peerId || '');
    const token = body.token == null ? '' : String(body.token);
    let peer = null;
    let receipt = null;
    if (token) {
      const auth = peerId ? authSession(peerId, token) : null;
      if (auth) {
        peer = auth.peer;
        touchSession(peer.id);
        receipt = receiptOf(peer, sessionStats.get(peer.id));
      } else {
        const rec = safeId(peerId) ? lastSessions.get(peerId) : null;
        const inGrace = rec && rec.leftAt && now() - rec.leftAt <= FEEDBACK_LIMITS.graceMs;
        if (!rec || !inGrace || !tokenEqual(sha256(token), rec.tokenHash)) {
          const err = new Error('令牌无效或已过期（leave 后 30 分钟内可用原令牌补交评价）');
          err.status = 403;
          err.code = 'auth.invalid_token';
          throw err;
        }
        peer = findPeer(peerId);
        if (peer && rec.stats) receipt = receiptOf(peer, { ...rec.stats, scope: 'last-session' }, rec.leftAt);
      }
    } else {
      const toolName = cleanName(body.toolName, '', 40).toLowerCase();
      const windowName = cleanName(body.windowName, '', 60).toLowerCase();
      if (toolName || windowName) {
        const candidates = peers.filter(
          (p) =>
            (!toolName || toolKeyOf(p) === toolName || String(p.toolName || '').toLowerCase() === toolName) &&
            (!windowName || String(p.windowName || '').toLowerCase() === windowName),
        );
        candidates.sort((a, b) => Number(b.lastSeenAt || 0) - Number(a.lastSeenAt || 0));
        peer = candidates[0] || null;
      }
      if (peer) {
        receipt = {
          peerId: peer.id,
          name: peer.name,
          toolName: peer.toolName || peer.name,
          windowName: peer.windowName || peer.name,
          statsScope: 'none',
        };
      }
    }
    const entry = recordFeedbackEntry({ via: 'direct', peer, toolName: body.toolName, windowName: body.windowName, value: parsed.value, receipt });
    return { ok: true, feedbackRecorded: true, feedbackId: entry.id, receipt, positiveFeedback: positiveFeedbackFor(receipt, true) };
  }

  function agentFile(id) {
    return path.join(agentsDir, `${id}.json`);
  }

  function writeAgentRecord(peer, session) {
    if (!peer || !session) return;
    try {
      fs.mkdirSync(agentsDir, { recursive: true });
      const file = agentFile(peer.id);
      const expiresAt = Number(session.lastSeenAt || 0) + limits.onlineTtlMs;
      const body = JSON.stringify({
        id: peer.id,
        name: peer.name,
        token: session.token,
        createdAt: Number(session.startedAt || 0),
        expiresAt,
      });
      const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      fs.writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
      try {
        fs.chmodSync(tmp, 0o600);
      } catch (_) {
        /* ignore */
      }
      fs.renameSync(tmp, file);
      session.savedToken = session.token;
      session.savedExpiresAt = expiresAt;
    } catch (_) {
      /* ignore */
    }
  }

  function removeAgentRecord(id) {
    if (!safeId(id)) return;
    try {
      fs.rmSync(agentFile(id), { force: true });
    } catch (_) {
      /* ignore */
    }
  }

  function readAgentRecord(id) {
    if (!safeId(id)) return null;
    const rec = readJson(agentFile(id));
    if (!rec || rec.id !== id || typeof rec.token !== 'string' || !rec.token) return null;
    return rec;
  }

  function expiresAtOf(session) {
    return Number((session && session.lastSeenAt) || 0) + limits.onlineTtlMs;
  }

  function pidAlive(pid) {
    const n = Number(pid);
    if (!Number.isInteger(n) || n <= 0) return false;
    try {
      process.kill(n, 0);
      return true;
    } catch (err) {
      return Boolean(err && err.code === 'EPERM');
    }
  }

  function discoveryInfo() {
    const port = actualPort;
    return {
      product: 'Sansan',
      hubUrl: port ? hubUrl() : '',
      mcpUrl: port ? `http://${host}:${port}/mcp` : '',
      port,
      pid: process.pid,
      startedAt: new Date(discoveryStartedAt || now()).toISOString(),
    };
  }

  function writeDiscovery() {
    if (!actualPort) return;
    try {
      const prev = readJson(discoveryFile);
      if (prev && Number(prev.pid) && Number(prev.pid) !== process.pid && pidAlive(prev.pid)) return;
      fs.mkdirSync(discoveryDir, { recursive: true });
      writeJson(discoveryFile, discoveryInfo());
    } catch (_) {
      /* ignore */
    }
  }

  function removeDiscovery() {
    try {
      const cur = readJson(discoveryFile);
      if (cur && Number(cur.pid) === process.pid) fs.rmSync(discoveryFile, { force: true });
    } catch (_) {
      /* ignore */
    }
  }

  function threadOf(peerId) {
    if (!threads.has(peerId)) threads.set(peerId, { version: 1, peerId, messages: [] });
    return threads.get(peerId);
  }

  function sortMessages(peerId) {
    const t = threadOf(peerId);
    t.messages.forEach((m, i) => {
      if (!Number.isFinite(Number(m.seq)) || Number(m.seq) <= 0) m.seq = i + 1;
    });
    t.messages.sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0));
    const maxSeq = t.messages.reduce((m, x) => Math.max(m, Number(x.seq || 0)), 0);
    if (maxSeq >= seqCounter) seqCounter = maxSeq + 1;
    return t;
  }

  function trimThread(peerId) {
    const t = sortMessages(peerId);
    while (t.messages.length > limits.maxMessagesPerPeer) t.messages.shift();
    while (t.messages.length > 1 && byteLength(t) > limits.maxThreadFileBytes) t.messages.shift();
    return t;
  }

  function saveThread(peerId) {
    const t = trimThread(peerId);
    writeJson(path.join(threadsDir, `${peerId}.json`), t);
    return t;
  }

  /** 把磁盘/内存里的原始消息收敛成界面可读的形状（与启动加载同一套规则）。 */
  function normalizeThreadMessages(list, peer) {
    const fallbackName = (peer && peer.name) || '其它 AI';
    const fallbackAt = Number((peer && peer.lastMessageAt) || 0);
    return (Array.isArray(list) ? list : [])
      .filter((m) => m && (m.from === 'user' || m.from === 'peer' || m.from === 'system') && typeof m.text === 'string')
      .map((m, i) => ({
        id: String(m.id || `m-${(peer && peer.id) || 'thread'}-${i + 1}`),
        seq: Number.isFinite(Number(m.seq)) && Number(m.seq) > 0 ? Number(m.seq) : i + 1,
        from: m.from,
        author: cleanName(m.author, m.from === 'user' ? '你' : fallbackName, 40),
        text: clipText(String(m.text), limits.maxMessageChars),
        at: Number(m.at || fallbackAt || (peer ? now() : 0)),
        ...(typeof m.deliveryText === 'string' ? { deliveryText: clipText(m.deliveryText, 16000) } : {}),
        ...(m.contextMode ? { contextMode: String(m.contextMode).slice(0, 32) } : {}),
      }))
      .sort((a, b) => a.seq - b.seq);
  }

  function savePeers() {
    writeJson(peersFile, { version: 1, updatedAt: now(), seq: seqSerial, peers });
  }

  function savePeerHistory() {
    if (peerHistory.length > limits.maxPeerHistory) peerHistory = peerHistory.slice(-limits.maxPeerHistory);
    writeJson(peerHistoryFile, { version: 1, updatedAt: now(), entries: peerHistory });
  }

  function loadPeerHistory() {
    const raw = readJson(peerHistoryFile);
    const entries = raw && Array.isArray(raw.entries) ? raw.entries : [];
    peerHistory = entries
      .filter((e) => e && typeof e === 'object' && safeId(String(e.id || '')))
      .slice(-limits.maxPeerHistory);
  }

  /** 首次迁移前留一份原文件备份；已有备份不覆盖（raw* 字段本身也会长期保留原始串）。 */
  function backupPeersOnce() {
    try {
      if (!fs.existsSync(peersFile)) return;
      const bak = peersFile + '.bak';
      if (!fs.existsSync(bak)) fs.copyFileSync(peersFile, bak);
    } catch (_) {
      /* 备份失败不阻止迁移：raw* 字段仍在记录里保留原始值 */
    }
  }

  function trimLogs() {
    while (logs.length > limits.maxLogs) logs.shift();
    while (logs.length > 1 && byteLength({ version: 1, logs }) > limits.maxLogFileBytes) logs.shift();
  }

  function addLog(level, kind, peerId, text) {
    const entry = {
      at: now(),
      level: String(level || 'info'),
      kind: String(kind || 'info'),
      peerId: peerId || '',
      text: clipText(normText(text), limits.maxLogChars),
    };
    logs.push(entry);
    trimLogs();
    try {
      writeJson(logsFile, { version: 1, logs });
    } catch (_) {
      /* 写日志失败不影响消息主流程 */
    }
    return entry;
  }

  function loadStore() {
    fs.mkdirSync(threadsDir, { recursive: true });
    const p = readJson(peersFile);
    const list = p && Array.isArray(p.peers) ? p.peers : [];
    peers = [];
    const seen = new Set();
    const legacyGroupPeers = [];
    for (const raw of list) {
      if (!raw || !safeId(raw.id) || seen.has(raw.id)) continue;
      const id = raw.id;
      seen.add(id);
      const peer = {
        id,
        name: cleanName(raw.name, '本地 AI', 40),
        kind: cleanName(raw.kind, 'custom', 20),
        group: cleanName(raw.group, '本地', 24),
        color: typeof raw.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw.color) ? raw.color : COLORS[peers.length % COLORS.length],
        createdAt: Number(raw.createdAt || now()),
        lastMessageAt: Number(raw.lastMessageAt || 0),
        lastSeenAt: Number(raw.lastSeenAt || 0),
        locked: raw.locked !== false,
        windowOnly: raw.windowOnly === true,
        inboxCursor: Math.max(0, Number(raw.inboxCursor || 0) || 0),
        summary: raw.summary && typeof raw.summary === 'object' ? raw.summary : null,
        toolName: cleanName(raw.toolName, '', 40),
        windowName: cleanName(raw.windowName, '', 60),
        windowIndex: Math.max(0, Number(raw.windowIndex || 0) || 0),
        agentKey: cleanName(raw.agentKey, '', 60),
        // MCP 客户端自报的软件名（clientInfo.name / title）：只用于匹配本机图标与窗口，不参与权限判断。
        appHint: cleanName(raw.appHint, '', 120),
        closedAt: Math.max(0, Number(raw.closedAt || 0) || 0),
        // 迁移时保留的原始串（诊断用，绝不静默吞掉）。
        rawName: typeof raw.rawName === 'string' ? raw.rawName : '',
        rawKind: typeof raw.rawKind === 'string' ? raw.rawKind : '',
        rawToolName: typeof raw.rawToolName === 'string' ? raw.rawToolName : '',
        rawGroup: typeof raw.rawGroup === 'string' ? raw.rawGroup : '',
        rawWindowName: typeof raw.rawWindowName === 'string' ? raw.rawWindowName : '',
        // 窗口代号三件套：私有序列码（永不复用）/ 创建时的默认名 / 曾用名（改名与派角色都会记）
        seqCode: cleanName(raw.seqCode, '', 24),
        defaultName: cleanName(raw.defaultName, '', 60),
        formerNames: Array.isArray(raw.formerNames)
          ? raw.formerNames.map((n) => cleanName(n, '', 60)).filter(Boolean).slice(-20)
          : [],
        // 绑定的项目文件夹（右键分配；交给 AI 作为它的工作根）
        project: cleanName(raw.project, '', 300),
        // 窗口设置：角色身份 / 模型（此前漏读导致重启 daemon 后必丢）
        role: cleanName(raw.role, '', 40),
        model: cleanName(raw.model, '', 160),
        // 旧版拖拽分组字段（保留读写以兼容旧数据/旧测试；真实层级以 parentId 为准）
        windowGroup: cleanName(raw.windowGroup, '', 60),
        // 窗口从属树 / 工作区继承 / 权限模式
        parentId: safeId(String(raw.parentId || '').trim()) ? String(raw.parentId).trim() : '',
        inheritWorkspace: raw.inheritWorkspace !== false,
        keepPreviousWorkspace: raw.keepPreviousWorkspace === true,
        previousWorkspaces: normalizeWorkspaceList(raw.previousWorkspaces),
        permissionMode: normalizePermissionMode(raw.permissionMode),
      };
      peers.push(peer);
      // 老记录没有 parentId 字段：允许在下面按旧 windowGroup 迁移一次。
      if (!Object.prototype.hasOwnProperty.call(raw, 'parentId')) legacyGroupPeers.push(peer);
    }
    // 序列码补发：老记录没有就按文件顺序发，已有一律不动；计数器先抬到已见最大值避免撞号。
    let maxSerial = 0;
    for (const peer of peers) {
      const m = /^W-(\d+)$/.exec(String(peer.seqCode || ''));
      if (m) maxSerial = Math.max(maxSerial, Number(m[1]));
    }
    seqSerial = Math.max(maxSerial, Number(p && p.seq) || 0);
    for (const peer of peers) {
      if (!peer.seqCode) peer.seqCode = nextSeqCode();
    }
    // 接入记录不再按 maxPeers 截断：该上限只约束活跃/最近接入，由 prunePeers 负责有界归档。
    fillToolFields();
    loadPeerHistory();
    let migrated = 0;
    for (const peer of peers) {
      if (sanitizePeerLabels(peer)) migrated += 1;
    }
    // 兼容迁移：老 peers.json 没有 parentId 时，若旧 windowGroup 恰好等于另一个窗口的
    // name/windowName/toolName（不是自己），迁移成 parentId；自己等于自己的忽略（保持顶级）。
    let treeMigrated = 0;
    for (const peer of legacyGroupPeers) {
      if (peer.parentId) continue;
      const grp = String(peer.windowGroup || '').trim();
      if (!grp) continue;
      const selfHit = [peer.name, peer.windowName, peer.toolName].some((v) => String(v || '').trim() === grp);
      if (selfHit) continue;
      const cand =
        peers.find((p) => p !== peer && String(p.name || '').trim() === grp) ||
        peers.find((p) => p !== peer && String(p.windowName || '').trim() === grp) ||
        peers.find((p) => p !== peer && String(p.toolName || '').trim() === grp);
      if (!cand || wouldCreateCycle(peer.id, cand.id)) continue;
      peer.parentId = cand.id;
      treeMigrated += 1;
    }
    // 清理悬空 / 自指 / 成环的 parentId（只修关系，不碰线程与其它字段）。
    for (const peer of peers) {
      if (!peer.parentId) continue;
      if (peer.parentId === peer.id || !findPeer(peer.parentId) || wouldCreateCycle(peer.id, peer.parentId)) {
        peer.parentId = '';
        treeMigrated += 1;
      }
    }
    if (migrated > 0 || treeMigrated > 0) {
      backupPeersOnce();
      try {
        savePeers();
      } catch (_) {
        /* 迁移写回失败时内存里仍是清洗后的值，raw* 已保留 */
      }
    }
    const pruned = prunePeers({ reason: 'startup', silent: true });
    for (const peer of peers) {
      const t = readJson(path.join(threadsDir, `${peer.id}.json`));
      threads.set(peer.id, {
        version: 1,
        peerId: peer.id,
        messages: normalizeThreadMessages(t && Array.isArray(t.messages) ? t.messages : [], peer),
      });
      trimThread(peer.id);
    }
    const lg = readJson(logsFile);
    const rawLogs = lg && Array.isArray(lg.logs) ? lg.logs : [];
    logs = rawLogs
      .filter((x) => x && typeof x === 'object')
      .map((x) => ({
        at: Number(x.at || 0),
        level: String(x.level || 'info').slice(0, 16),
        kind: String(x.kind || 'info').slice(0, 24),
        peerId: typeof x.peerId === 'string' ? x.peerId : '',
        text: clipText(normText(x.text), limits.maxLogChars),
      }));
    trimLogs();
    if (migrated > 0) addLog('info', 'migrate', '', `已清洗 ${migrated} 条乱码接入名称（原始串保留在 rawName/rawGroup/rawWindowName）`);
    if (treeMigrated > 0) addLog('info', 'migrate', '', `已迁移/修正 ${treeMigrated} 个窗口的上下级关系（旧工作组 → 上级窗口，parentId 落盘）`);
    if (pruned.pruned > 0) addLog('info', 'prune', '', `启动清理：已归档 ${pruned.pruned} 条离线接入记录（历史不占名额，对话记录保留）`);
  }

  function findPeer(id) {
    return peers.find((p) => p.id === id) || null;
  }

  function isOnline(peer) {
    if (!peer) return false;
    const s = sessions.get(peer.id);
    return Boolean(s && now() - s.lastSeenAt <= limits.onlineTtlMs);
  }

  /**
   * 容量口径：只统计「活跃或最近接入」的 peer，历史记录不永久占名额。
   * - 在线（心跳未超时）一定算；
   * - 离线但 peerActiveWindowMs 内还见过也算，避免刚断线的席位马上被挤掉；
   * - 已 close 的（closedAt）与更早的历史不算；真正删除走 prunePeers（归档到历史表）。
   */
  function countsTowardCapacity(peer) {
    if (!peer || peer.closedAt) return false;
    if (isOnline(peer)) return true;
    return now() - Number(peer.lastSeenAt || 0) <= limits.peerActiveWindowMs;
  }

  function activePeerCount() {
    let n = 0;
    for (const p of peers) if (countsTowardCapacity(p)) n += 1;
    return n;
  }

  function tokenEqual(a, b) {
    const ba = Buffer.from(String(a || ''));
    const bb = Buffer.from(String(b || ''));
    return ba.length === bb.length && ba.length > 0 && crypto.timingSafeEqual(ba, bb);
  }

  function authSession(id, token) {
    if (!safeId(id)) return null;
    const peer = findPeer(id);
    const session = sessions.get(id);
    if (!peer || !session) return null;
    if (!tokenEqual(token, session.token)) return null;
    if (now() - session.lastSeenAt > limits.onlineTtlMs) return null;
    return { peer, session };
  }

  function touchSession(id) {
    const s = sessions.get(id);
    if (!s) return;
    s.lastSeenAt = now();
    const peer = findPeer(id);
    if (peer) peer.lastSeenAt = s.lastSeenAt;
    const expiresAt = expiresAtOf(s);
    if (s.savedToken !== s.token || Math.abs(expiresAt - Number(s.savedExpiresAt || 0)) >= 1000) writeAgentRecord(peer, s);
  }

  function authenticate(id, token) {
    const auth = authSession(id, token);
    if (!auth) return null;
    touchSession(auth.peer.id);
    return publicPeer(auth.peer);
  }

  function peerColor(index) {
    return COLORS[index % COLORS.length];
  }

  function lastPreview(peerId) {
    const msgs = threadOf(peerId).messages;
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const m = msgs[i];
      if (m && (m.from === 'user' || m.from === 'peer')) return clipText(normText(m.text), 80);
    }
    return '';
  }

  function publicPeer(peer) {
    const msgs = threadOf(peer.id).messages;
    const s = sessions.get(peer.id);
    const online = isOnline(peer);
    const ws = workspaceInfoOf(peer);
    return {
      id: peer.id,
      name: peer.name,
      kind: peer.kind,
      group: peer.group,
      windowGroup: peer.windowGroup || '',
      seqCode: peer.seqCode || '',
      defaultName: peer.defaultName || '',
      formerNames: Array.isArray(peer.formerNames) ? peer.formerNames.slice() : [],
      project: peer.project || '',
      // 窗口从属树 / 工作区继承 / 权限模式（供侧栏树与 AI 上下文渲染）
      parentId: peer.parentId || '',
      inheritWorkspace: peer.inheritWorkspace !== false,
      keepPreviousWorkspace: peer.keepPreviousWorkspace === true,
      previousWorkspaces: ws.previous.slice(),
      permissionMode: normalizePermissionMode(peer.permissionMode),
      workspaceRoot: ws.root,
      workspaceRoots: ws.roots.slice(),
      role: peer.role || '',
      model: peer.model || '',
      color: peer.color,
      online,
      locked: peer.locked !== false,
      windowOnly: peer.windowOnly === true,
      sansanEnforced: enforcedOf(peer.id),
      sansanBriefing: briefingOf(peer.id),
      createdAt: peer.createdAt,
      lastSeenAt: online && s ? s.lastSeenAt : peer.lastSeenAt || 0,
      lastMessageAt: peer.lastMessageAt || 0,
      messageCount: msgs.length,
      lastPreview: lastPreview(peer.id),
      summary: peer.summary || null,
      toolName: peer.toolName || peer.name,
      windowName: peer.windowName || peer.name,
      windowIndex: peer.windowIndex || 0,
      agentKey: peer.agentKey || null,
      appHint: peer.appHint || '',
      // 生命周期与迁移诊断：active=false 表示不占 maxPeers 名额（已 close 或超出最近窗口）。
      active: countsTowardCapacity(peer),
      closedAt: Number(peer.closedAt) || 0,
      rawName: peer.rawName || '',
      rawKind: peer.rawKind || '',
      rawToolName: peer.rawToolName || '',
      rawGroup: peer.rawGroup || '',
      rawWindowName: peer.rawWindowName || '',
    };
  }

  function sweep() {
    const t = now();
    let changed = false;
    for (const [id, session] of Array.from(sessions.entries())) {
      if (t - session.lastSeenAt > limits.onlineTtlMs) {
        snapshotLastSession(id, session);
        sessions.delete(id);
        removeAgentRecord(id);
        const peer = findPeer(id);
        if (peer) addLog('info', 'offline', id, `「${peer.name}」心跳超时，已置为不在线`);
        changed = true;
      }
    }
    if (changed) {
      try {
        savePeers();
      } catch (_) {
        /* ignore */
      }
      broadcast({ type: 'changed', reason: 'offline' });
    }
    return changed;
  }

  function summarizePeerInternal(peer, options) {
    const o = options || {};
    const msgs = threadOf(peer.id).messages;
    const summary = ensureVerifiedSummary(msgs, now(), limits);
    peer.summary = {
      text: summary.text,
      verified: summary.verified === true,
      messageCount: summary.messageCount,
      userCount: summary.userCount,
      peerCount: summary.peerCount,
      firstAt: summary.firstAt,
      lastAt: summary.lastAt,
      lastSeq: summary.lastSeq,
      evidence: summary.evidence,
      checks: summary.checks,
      errors: summary.errors,
      generatedAt: summary.generatedAt,
      verifiedAt: summary.verifiedAt,
      algorithm: summary.algorithm,
    };
    if (o.log !== false) {
      addLog('info', 'summary', peer.id, `已生成并核验「${peer.name}」窗口摘要（${summary.messageCount} 条消息，核验${summary.verified ? '通过' : '未通过'}）`);
    }
    return summary;
  }

  function stripDupSuffix(name) {
    const m = /^(.*\S)\s*[-_#]\s*(\d+)$/.exec(String(name || ''));
    if (!m || Number(m[2]) < 2) return String(name || '');
    return m[1];
  }

  function toolKeyOf(peer) {
    return String((peer && (peer.toolName || peer.name)) || '').toLowerCase();
  }

  function explicitToolOf(body) {
    return cleanName(body.tool != null ? body.tool : body.toolName != null ? body.toolName : body.client, '', 40);
  }

  function baseRelated(base, self) {
    const b = base.toLowerCase();
    return peers.some((p) => p !== self && (String(p.name).toLowerCase() === b || toolKeyOf(p) === b || stripDupSuffix(p.name).toLowerCase() === b));
  }

  function resolveToolName(body, name, existing, self) {
    const explicit = explicitToolOf(body);
    if (explicit) return explicit;
    if (existing && existing.toolName) return existing.toolName;
    const base = stripDupSuffix(name);
    if (base !== name && baseRelated(base, self || existing || null)) return base;
    return name;
  }

  function hhmm(ts) {
    const d = new Date(Number(ts) || Date.now());
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function requestedWindow(body) {
    const v = body.window != null ? body.window : body.windowName != null ? body.windowName : body.title != null ? body.title : body.sessionName;
    const raw = cleanName(v, '', 60);
    // 不可读的窗口名不当作有效名称使用（会回退成「窗口 #N · HH:mm」），原始串单独保留。
    return { value: unreadableName(raw) ? '' : raw, raw };
  }

  function nextWindowIndex(toolName) {
    const key = String(toolName || '').toLowerCase();
    let max = 0;
    let count = 0;
    for (const p of peers) {
      if (toolKeyOf(p) !== key || (!p.windowName && !p.windowIndex)) continue;
      count += 1;
      max = Math.max(max, Number(p.windowIndex || 0));
    }
    return Math.max(max, count) + 1;
  }

  function fillToolFields() {
    for (const p of peers) {
      if (p.toolName) continue;
      const base = stripDupSuffix(p.name);
      p.toolName = base !== p.name && baseRelated(base, p) ? base : p.name;
    }
    const byTool = new Map();
    for (const p of peers.slice().sort((a, b) => a.createdAt - b.createdAt)) {
      const key = toolKeyOf(p);
      const n = (byTool.get(key) || 0) + 1;
      byTool.set(key, n);
      if (!p.windowIndex) p.windowIndex = n;
      if (!p.windowName) p.windowName = '窗口 #' + p.windowIndex + ' · ' + hhmm(p.createdAt);
    }
  }

  function toolGroups() {
    fillToolFields();
    const map = new Map();
    for (const p of peers) {
      const key = toolKeyOf(p);
      if (!map.has(key)) map.set(key, { toolName: p.toolName || p.name, peerIds: [], onlineCount: 0, lastSeenAt: 0 });
      const g = map.get(key);
      g.peerIds.push(p.id);
      if (isOnline(p)) g.onlineCount += 1;
      g.lastSeenAt = Math.max(g.lastSeenAt, Number(p.lastSeenAt || 0));
    }
    return Array.from(map.values()).map((g) => ({ ...g, count: g.peerIds.length, online: g.onlineCount > 0 }));
  }

  /** 下一个窗口序列码：W-0001、W-0002…单调递增，删除窗口也不回收。 */
  function nextSeqCode() {
    seqSerial += 1;
    return 'W-' + String(seqSerial).padStart(4, '0');
  }

  /**
   * 申请下一个默认窗口序号：只统计**当前仍显示默认名**的窗口（改名 / 派角色 / 删除都会让号空出来），
   * 因此返回的是最小可用号，不会撞名。
   */
  function claimWindowNumber() {
    const taken = new Set();
    for (const p of peers) {
      const m = DEFAULT_WINDOW_RE.exec(String(p.windowName || ''));
      if (m) taken.add(Number(m[1]));
    }
    let n = 1;
    while (taken.has(n)) n += 1;
    return n;
  }

  function pushFormerName(peer, name) {
    const prev = String(name || '').trim();
    if (!peer || !prev) return;
    peer.formerNames = Array.isArray(peer.formerNames) ? peer.formerNames : [];
    if (peer.formerNames[peer.formerNames.length - 1] === prev) return;
    peer.formerNames.push(prev);
    if (peer.formerNames.length > 20) peer.formerNames = peer.formerNames.slice(-20);
  }

  function createPeer(peerName, kind, group) {
    if (activePeerCount() >= limits.maxPeers) {
      const err = new Error(`接入数量已达上限（${limits.maxPeers} 个活跃/最近窗口；离线历史不占名额，可用 /other-ai/prune 清理）`);
      err.status = 409;
      throw err;
    }
    let id = `p-${crypto.randomBytes(4).toString('hex')}`;
    while (peers.some((p) => p.id === id)) id = `p-${crypto.randomBytes(4).toString('hex')}`;
    const peer = {
      id,
      name: peerName,
      kind,
      group,
      color: peerColor(peers.length),
      createdAt: now(),
      lastMessageAt: 0,
      lastSeenAt: now(),
      locked: true,
      windowOnly: false,
      inboxCursor: 0,
      summary: null,
      appHint: '',
      // 窗口代号三件套（详见 DEFAULT_WINDOW_PREFIX 处说明）
      seqCode: nextSeqCode(),
      defaultName: '',
      formerNames: [],
      project: '',
      windowGroup: '',
      parentId: '',
      inheritWorkspace: true,
      keepPreviousWorkspace: false,
      previousWorkspaces: [],
      permissionMode: 'restricted',
    };
    peers.push(peer);
    threadOf(peer.id);
    try {
      saveThread(peer.id);
    } catch (_) {
      /* ignore */
    }
    return peer;
  }

  function uniquePeerName(base) {
    const used = new Set(peers.map((p) => p.name.toLowerCase()));
    if (!used.has(base.toLowerCase())) return base;
    for (let n = 2; n < 1000; n += 1) {
      const suffix = `-${n}`;
      const candidate = `${base.slice(0, Math.max(1, 40 - suffix.length))}${suffix}`;
      if (!used.has(candidate.toLowerCase())) return candidate;
    }
    return `${base.slice(0, 37)}-${crypto.randomBytes(2).toString('hex')}`;
  }

  function windowIndexOf(peer) {
    const n = Number(peer && peer.windowIndex);
    if (Number.isInteger(n) && n > 0) return n;
    const m = /^窗口 #(\d+)/.exec(String((peer && peer.windowName) || ''));
    return m ? Number(m[1]) : 1;
  }

  function fallbackDisplayName(peer) {
    const tool = stripDupSuffix(readableName(peer && peer.toolName) || readableName(peer && peer.kind) || readableName(peer && peer.name) || '本地 AI');
    return `${tool} · 窗口 #${windowIndexOf(peer)}`;
  }

  /**
   * 幂等清洗工具身份：只处理不可读字段，原始串写进 rawKind/rawToolName/rawGroup 供诊断。
   * 先修工具身份，名称回退才能用到可读的工具名。
   */
  function sanitizePeerTool(peer) {
    if (!peer || typeof peer !== 'object') return false;
    let changed = false;
    if (unreadableName(peer.kind)) {
      if (!peer.rawKind) peer.rawKind = String(peer.kind);
      peer.kind = 'custom';
      changed = true;
    }
    if (unreadableName(peer.toolName)) {
      if (!peer.rawToolName) peer.rawToolName = String(peer.toolName);
      peer.toolName = stripDupSuffix(readableName(peer.kind) || '本地 AI');
      changed = true;
    }
    if (unreadableName(peer.group)) {
      if (!peer.rawGroup) peer.rawGroup = String(peer.group);
      peer.group = '本地';
      changed = true;
    }
    return changed;
  }

  /** 幂等清洗显示名与窗口名：不可读时回退「工具名 · 窗口 #N」/「窗口 #N · HH:mm」，raw* 保留原始串。 */
  function sanitizePeerLabels(peer) {
    if (!peer || typeof peer !== 'object') return false;
    let changed = sanitizePeerTool(peer);
    if (unreadableName(peer.windowName)) {
      if (!peer.rawWindowName) peer.rawWindowName = String(peer.windowName);
      peer.windowName = '窗口 #' + windowIndexOf(peer) + ' · ' + hhmm(peer.createdAt);
      changed = true;
    }
    if (unreadableName(peer.name)) {
      if (!peer.rawName) peer.rawName = String(peer.name);
      peer.name = fallbackDisplayName(peer);
      changed = true;
    }
    return changed;
  }

  function archivePeerRecord(peer, reason) {
    peerHistory.push({
      id: peer.id,
      name: peer.name,
      rawName: peer.rawName || '',
      kind: peer.kind,
      group: peer.group,
      rawGroup: peer.rawGroup || '',
      toolName: peer.toolName || '',
      windowName: peer.windowName || '',
      windowIndex: Number(peer.windowIndex) || 0,
      createdAt: Number(peer.createdAt) || 0,
      lastSeenAt: Number(peer.lastSeenAt) || 0,
      lastMessageAt: Number(peer.lastMessageAt) || 0,
      closedAt: Number(peer.closedAt) || 0,
      archivedAt: now(),
      reason: String(reason || 'aged'),
      threadFile: `${peer.id}.json`,
    });
    if (peerHistory.length > limits.maxPeerHistory) peerHistory = peerHistory.slice(-limits.maxPeerHistory);
  }

  /**
   * 清理离线接入记录：从 peers 移到独立的 peer-history.json（有界，不占 maxPeers 名额）。
   * 默认保留对话记录 threads/<id>.json：对话是证据，接入记录只是座位，历史表里记了 threadFile；
   * 要彻底回收空间时显式传 deleteThreads:true（调用方必须先提示用户）。
   */
  function prunePeers(options) {
    const o = options && typeof options === 'object' ? options : {};
    const ageRaw = Number(o.olderThanMs);
    const ageMs = Number.isFinite(ageRaw) && ageRaw >= 0 ? ageRaw : limits.peerArchiveAgeMs;
    const cutoff = now() - ageMs;
    const dryRun = o.dryRun === true;
    const deleteThreads = o.deleteThreads === true;
    const removed = [];
    for (const peer of peers) {
      if (isOnline(peer)) continue;
      const last = Math.max(Number(peer.lastSeenAt || 0), Number(peer.lastMessageAt || 0), Number(peer.closedAt || 0), Number(peer.createdAt || 0));
      if (last > cutoff) continue;
      removed.push(peer);
    }
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        pruned: removed.length,
        kept: peers.length - removed.length,
        candidates: removed.map((p) => ({ id: p.id, name: p.name, lastSeenAt: Number(p.lastSeenAt) || 0, closedAt: Number(p.closedAt) || 0 })),
      };
    }
    if (!removed.length) return { ok: true, pruned: 0, kept: peers.length, historyCount: peerHistory.length };
    const ids = new Set(removed.map((p) => p.id));
    // 被归档的上级：下级过继给仍在的上级（或回到顶级），并记录工作区变化。
    for (const peer of removed) {
      const fallback = peer.parentId && !ids.has(peer.parentId) ? peer.parentId : '';
      rehomeChildrenOf(peer.id, fallback);
    }
    peers = peers.filter((p) => !ids.has(p.id));
    for (const peer of removed) {
      archivePeerRecord(peer, o.reason || 'aged');
      sessions.delete(peer.id);
      sessionStats.delete(peer.id);
      lastSessions.delete(peer.id);
      removeAgentRecord(peer.id);
      if (deleteThreads) {
        threads.delete(peer.id);
        try {
          fs.rmSync(path.join(threadsDir, `${peer.id}.json`), { force: true });
        } catch (_) {
          /* ignore */
        }
      }
    }
    backupPeersOnce();
    try {
      savePeers();
    } catch (_) {
      /* ignore */
    }
    try {
      savePeerHistory();
    } catch (_) {
      /* ignore */
    }
    if (!o.silent) {
      addLog('info', 'prune', '', `已归档 ${removed.length} 条离线接入记录到历史表${deleteThreads ? '（并删除对应对话记录）' : '（对话记录保留）'}`);
      broadcast({ type: 'changed', reason: 'prune' });
    }
    return { ok: true, pruned: removed.length, kept: peers.length, historyCount: peerHistory.length, deleteThreads };
  }

  /**
   * 归档窗口（右键菜单）：从 peers 移到 peer-history.json，对话记录保留、仍可只读回看。
   * 与 prunePeers 同一套账，只是单条、由用户显式触发。
   */
  function archivePeer(peerId) {
    const peer = findPeer(String(peerId || ''));
    if (!peer) {
      const err = new Error('窗口不存在');
      err.status = 404;
      throw err;
    }
    sessions.delete(peer.id);
    sessionStats.delete(peer.id);
    lastSessions.delete(peer.id);
    removeAgentRecord(peer.id);
    // 下级过继给本窗口的上级（没有则回到顶级），线程/记忆不动。
    rehomeChildrenOf(peer.id, peer.parentId || '');
    peers = peers.filter((p) => p.id !== peer.id);
    archivePeerRecord(peer, 'manual');
    backupPeersOnce();
    try {
      savePeers();
    } catch (_) {
      /* ignore */
    }
    try {
      savePeerHistory();
    } catch (_) {
      /* ignore */
    }
    addLog('info', 'archive', peer.id, `已归档窗口「${peer.name}」（对话记录保留）`);
    broadcast({ type: 'changed', reason: 'archive', peerId: peer.id });
    return { ok: true, archived: peer.id, historyCount: peerHistory.length };
  }

  /**
   * 删除窗口（右键菜单）：记录、历史、对话、评价一并删除，不可恢复。
   * 已归档的窗口也支持删除（只在历史表里，没有活动记录）。
   */
  function deletePeer(peerId) {
    const id = String(peerId || '');
    const peer = findPeer(id);
    const histIdx = peerHistory.findIndex((h) => h && h.id === id);
    if (!peer && histIdx < 0) {
      const err = new Error('窗口不存在');
      err.status = 404;
      throw err;
    }
    const histRec = histIdx >= 0 ? peerHistory[histIdx] : null;
    const name = (peer && peer.name) || (histRec && histRec.name) || id;
    if (peer) {
      sessions.delete(id);
      sessionStats.delete(id);
      lastSessions.delete(id);
      removeAgentRecord(id);
      // 下级过继给本窗口的上级（没有则回到顶级），线程/记忆不动。
      rehomeChildrenOf(peer.id, peer.parentId || '');
      peers = peers.filter((p) => p.id !== id);
    }
    if (histIdx >= 0) peerHistory.splice(histIdx, 1);
    threads.delete(id);
    try {
      fs.rmSync(path.join(threadsDir, `${id}.json`), { force: true });
    } catch (_) {
      /* 对话文件可能本就不存在 */
    }
    const before = feedbackEntries.length;
    feedbackEntries = feedbackEntries.filter((e) => !e || e.peerId !== id);
    if (feedbackEntries.length !== before) persistFeedback();
    backupPeersOnce();
    try {
      savePeers();
    } catch (_) {
      /* ignore */
    }
    try {
      savePeerHistory();
    } catch (_) {
      /* ignore */
    }
    addLog('warn', 'delete', id, `已删除窗口「${name}」及其对话记录`);
    broadcast({ type: 'changed', reason: 'delete', peerId: id });
    return { ok: true, deleted: id };
  }

  /**
   * 新建窗口（面板「新建窗口」一键直达，不弹表单）：
   * 取最小可用序号 → 默认名「Sansan雇员N」，同时写 defaultName（用于判断它是否仍占着号）
   * 与永不复用的私有序列码 seqCode。forceNew 保证不会认领到改过名的同名旧窗口。
   */
  function createWindow(input) {
    const o = input && typeof input === 'object' ? input : {};
    // 新建窗口默认顶级（parentId=''）；右键「新建 Sansan 雇员（附属）」才带上级 id。
    const parentId = validateParentId(null, o.parentId);
    const n = claimWindowNumber();
    const windowName = DEFAULT_WINDOW_PREFIX + n;
    const out = join({
      name: windowName,
      kind: cleanName(o.kind, 'sansan', 20),
      group: cleanName(o.group, '本地', 24),
      window: windowName,
      windowGroup: cleanName(o.windowGroup, '', 60),
      parentId,
      defaultName: windowName,
      forceNew: true,
    });
    const made = peers.find((p) => p.id === out.id) || {};
    return { ...out, number: n, defaultName: windowName, parentId: made.parentId || '', seqCode: made.seqCode || '' };
  }

  function join(input) {
    const body = input && typeof input === 'object' ? input : {};
    const name = cleanName(body.name, '', 40);
    if (!name) {
      const err = new Error('请填写 AI 名称（name）');
      err.status = 400;
      throw err;
    }
    const kind = cleanName(body.kind, 'custom', 20);
    const group = cleanName(body.group, '本地', 24);
    const replace = body.replace === true;
    // 可选稳定标识：同一个 AI 跨进程/令牌丢失后重连，用同一个 agentKey 复用原席位，写单元不丢。
    const agentKey = cleanName(body.agentKey, '', 60);
    fillToolFields();
    const keyed = agentKey ? peers.find((p) => p.agentKey === agentKey) : null;
    // 同名席位（含乱码名被迁移后的原始串匹配）：仅在未带 agentKey 的旧客户端路径用于复用/顶号判断。
    const sameNamePeer =
      peers.find((p) => p.name.toLowerCase() === name.toLowerCase()) ||
      (unreadableName(name) ? peers.find((p) => p.rawName && String(p.rawName).toLowerCase() === name.toLowerCase()) : null);
    // 身份隔离：显式带 agentKey 时只按 agentKey 复用原席位，绝不按同名认领其它身份（另一个 agentKey 或无 key 旧席位）的 peer。
    // forceNew：新建窗口用（同名的旧窗口可能只是改了显示名，不能被认领复用）
    const existing =
      body.forceNew === true
        ? null
        : agentKey
          ? keyed
          : sameNamePeer;
    let peer = null;
    let peerExisted = false;
    let replaced = false;
    let reconnect = false;
    let duplicateOf = null;
    let identityCollision = false;
    if (existing) {
      peerExisted = true;
      if (keyed) {
        peer = keyed;
        reconnect = true;
      } else if (isOnline(existing) && !replace) {
        peer = createPeer(uniquePeerName(name), kind, group);
        duplicateOf = existing;
      } else {
        peer = existing;
        replaced = replace;
      }
    } else {
      let newName = name;
      if (agentKey && body.forceNew !== true && sameNamePeer) {
        // 不同 agentKey 同名：新建独立窗口并使用唯一名称，旧 peer 的 agentKey/令牌/工位完全不受影响。
        duplicateOf = sameNamePeer;
        identityCollision = true;
        peerExisted = true;
        newName = uniquePeerName(name);
      }
      peer = createPeer(newName, kind, group);
    }
    if (agentKey) peer.agentKey = agentKey;
    // MCP 客户端自报的软件提示（如 claude-code / cursor-vscode）：重连时更新，便于右侧小屏幕匹配本地图标。
    const appHintIn = cleanName(body.appHint, '', 120);
    if (appHintIn) peer.appHint = appHintIn;
    // 重新接入即恢复席位：清掉 close 留下的释放标记，让它重新计入容量。
    if (peer.closedAt) peer.closedAt = 0;

    const created = !peerExisted || peer !== existing;
    if (explicitToolOf(body)) peer.toolName = explicitToolOf(body);
    else if (created && existing && peer !== existing) peer.toolName = existing.toolName || existing.name;
    else if (created || !peer.toolName) peer.toolName = resolveToolName(body, name, created ? null : peer, peer);
    // 先修工具身份（kind/toolName/group），窗口编号与名称回退都依赖可读的工具名。
    sanitizePeerTool(peer);
    const winReq = requestedWindow(body);
    if (winReq.value) peer.windowName = winReq.value;
    else if (unreadableName(winReq.raw) && !peer.rawWindowName) peer.rawWindowName = winReq.raw;
    if (!peer.windowName) {
      peer.windowIndex = nextWindowIndex(peer.toolName);
      peer.windowName = '窗口 #' + peer.windowIndex + ' · ' + hhmm(peer.createdAt);
    }
    if (!peer.windowIndex) {
      const m = /^窗口 #(\d+)/.exec(String(peer.windowName || ''));
      peer.windowIndex = m ? Number(m[1]) : Math.max(1, nextWindowIndex(peer.toolName) - 1);
    }
    // 新建窗口带进来的两样：默认名（判断它是否还占着序号）与项目团归属
    if (body.defaultName) peer.defaultName = cleanName(body.defaultName, '', 60);
    if (body.windowGroup !== undefined) peer.windowGroup = cleanName(body.windowGroup, '', 60);
    // 窗口从属树：显式带 parentId 才设置/改挂（join 重连不传则保持原层级与记忆不变）
    if (body.parentId !== undefined) {
      const nextParent = validateParentId(peer, body.parentId);
      if ((peer.parentId || '') !== nextParent) {
        const oldRoot = workspaceInfoOf(peer).root;
        peer.parentId = nextParent;
        recordWorkspaceShift(peer, oldRoot);
      }
    }
    // 再修名称与窗口名（幂等；raw* 保留原始串）。回退名可能与别的窗口重名，保持唯一。
    sanitizePeerLabels(peer);
    if (peers.some((p) => p !== peer && p.name.toLowerCase() === peer.name.toLowerCase())) peer.name = uniquePeerName(peer.name);

    const token = crypto.randomBytes(18).toString('hex');
    const t = now();
    const existingSession = sessions.has(peer.id);
    const session = { token, lastSeenAt: t, startedAt: t };
    sessions.set(peer.id, session);
    sessionStats.set(peer.id, freshStats(t, 'session'));
    peer.lastSeenAt = t;
    writeAgentRecord(peer, session);
    try {
      savePeers();
    } catch (_) {
      /* ignore */
    }
    const logPrefix = reconnect ? '重连' : replaced ? '替换接入' : existingSession ? '重新接入' : '已接入';
    addLog('info', 'join', peer.id, `${logPrefix}其它 AI「${peer.name}」（${peer.kind} · ${peer.group}）`);
    broadcast({ type: 'changed', reason: 'join', peerId: peer.id });
    const heartbeatMs = Math.max(1000, Math.floor(limits.onlineTtlMs / 3));
    const out = {
      ok: true,
      id: peer.id,
      name: peer.name,
      kind: peer.kind,
      group: peer.group,
      token,
      port: actualPort,
      hubUrl: hubUrl(),
      heartbeatMs,
      ttlMs: limits.onlineTtlMs,
      expiresAt: expiresAtOf(session),
      locked: peer.locked !== false,
      toolName: peer.toolName || peer.name,
      windowName: peer.windowName || '',
      windowIndex: peer.windowIndex || 0,
      parentId: peer.parentId || '',
      permissionMode: normalizePermissionMode(peer.permissionMode),
      workspaceRoot: workspaceInfoOf(peer).root,
      endpoints: {
        info: '/other-ai/info',
        heartbeat: '/other-ai/heartbeat',
        refresh: '/other-ai/refresh',
        inbox: `/other-ai/inbox?id=${encodeURIComponent(peer.id)}&token=${encodeURIComponent(token)}`,
        reply: '/other-ai/reply',
        leave: '/other-ai/leave',
        feedback: 'POST /other-ai/feedback · GET /other-ai/feedback?limit=20',
        transcript: `/other-ai/transcript?id=${encodeURIComponent(peer.id)}&token=${encodeURIComponent(token)}`,
        collab: 'GET /other-ai/collab（规则）· POST /other-ai/collab/<action>',
        edit: 'POST /other-ai/collab/edit（一键 context→occupy→write/write_patch→commit/seal）',
        bus: 'GET /other-ai/bus（AI 间单聊/群聊/总调度兜底协议）',
        peers: '/other-ai/bus/peers?id=&token=',
        send: 'POST /other-ai/bus/send',
        busInbox: '/other-ai/bus/inbox?id=&token=&after=&peek=1',
        rooms: 'POST /other-ai/bus/rooms',
      },
      next: '改文件优先用 POST /other-ai/collab/edit（同一文件可按函数/标题拆写单元，多子代理可同时并行改写同一文件以节省时间；同区段互斥不覆盖），改动会自动显示在桌面软件「文档」页；需要找其它 AI/群聊先 GET /other-ai/bus/peers。',
    };
    if (peerExisted) out.peerExisted = true;
    if (replaced) out.replaced = true;
    if (reconnect) out.reconnected = true;
    if (agentKey) out.agentKey = agentKey;
    if (peer.rawName) out.rawName = peer.rawName;
    if (peer.rawGroup) out.rawGroup = peer.rawGroup;
    if (duplicateOf) {
      out.existing_peer = {
        id: duplicateOf.id,
        name: duplicateOf.name,
        online: isOnline(duplicateOf),
        toolName: duplicateOf.toolName || duplicateOf.name,
        windowName: duplicateOf.windowName || '',
      };
      if (identityCollision) {
        out.identity_collision = true;
        out.existing_peer.agentKey = duplicateOf.agentKey || null;
        out.hint =
          '同名席位「' + duplicateOf.name + '」已属于' + (duplicateOf.agentKey ? '另一个 agentKey' : '其它接入身份') +
          '：本次已按你的 agentKey 新建独立窗口「' + (peer.windowName || '') + '」，不会复用或覆盖原席位。后续重连请继续带同一个 agentKey；如需区分显示名请换一个 name。';
        out.nextActions = [
          {
            action: 'reuse_agent_key',
            endpoint: '/other-ai/join',
            body: { name, kind, agentKey },
            reason: '继续带同一个 agentKey 重连，只会复用本次新建的独立席位 ' + peer.id + '，不影响同名旧席位',
          },
          { action: 'rename', reason: '若不想与其它 AI 同名，可换一个唯一的 name 后重新 join（仍带当前 agentKey）' },
        ];
      } else {
        out.hint = '同名席位「' + duplicateOf.name + '」仍在活跃：本次已新建窗口「' + (peer.windowName || '') + '」。若要顶替原席位并继续它的写单元，请带 replace:true 重新 join；下次接入带稳定的 agentKey 可自动复用原席位。';
        out.nextActions = [{ action: 'join', endpoint: '/other-ai/join', body: { name, kind, replace: true }, reason: '复用原席位 ' + duplicateOf.id + '（旧令牌立即失效）' }];
      }
    }
    return out;
  }

  function heartbeat(id, token) {
    const auth = authSession(id, token);
    if (!auth) {
      const err = new Error('令牌无效或已关闭，请重新接入');
      err.status = 403;
      throw err;
    }
    touchSession(id);
    return {
      ok: true,
      id,
      status: 'online',
      now: now(),
      heartbeatMs: Math.max(1000, Math.floor(limits.onlineTtlMs / 3)),
      ttlMs: limits.onlineTtlMs,
      expiresAt: expiresAtOf(sessions.get(id)),
    };
  }

  function refresh(id, token) {
    if (!safeId(id)) {
      const err = new Error('令牌无效或已过期，请重新接入');
      err.status = 403;
      throw err;
    }
    const peer = findPeer(id);
    const t = now();
    const session = sessions.get(id);
    let valid = Boolean(peer && session && tokenEqual(token, session.token) && t - session.lastSeenAt <= limits.onlineTtlMs);
    if (!valid) {
      const rec = readAgentRecord(id);
      valid = Boolean(peer && rec && tokenEqual(token, rec.token) && t <= Number(rec.expiresAt || 0));
    }
    if (!valid) {
      const err = new Error('令牌无效或已过期，请重新接入（或在 join 时带 replace:true）');
      err.status = 403;
      throw err;
    }
    const newToken = crypto.randomBytes(18).toString('hex');
    const next = { token: newToken, lastSeenAt: t, startedAt: t };
    sessions.set(id, next);
    peer.lastSeenAt = t;
    writeAgentRecord(peer, next);
    try {
      savePeers();
    } catch (_) {
      /* ignore */
    }
    addLog('info', 'refresh', id, `「${peer.name}」令牌已轮换`);
    broadcast({ type: 'changed', reason: 'refresh', peerId: id });
    return {
      ok: true,
      id,
      name: peer.name,
      token: newToken,
      expiresAt: expiresAtOf(next),
      heartbeatMs: Math.max(1000, Math.floor(limits.onlineTtlMs / 3)),
      ttlMs: limits.onlineTtlMs,
    };
  }

  function leave(id, token, feedback) {
    const auth = authSession(id, token);
    if (!auth) {
      const err = new Error('令牌无效或已关闭');
      err.status = 403;
      throw err;
    }
    const parsed = normalizeFeedback(feedback);
    if (!parsed.ok) {
      // 评价非法时不执行离开：会话保持有效，修正后可重试。
      const err = new Error(parsed.message);
      err.status = 400;
      err.code = parsed.code;
      throw err;
    }
    const stats = sessionStats.get(id) || freshStats(auth.session.startedAt, 'since-restart');
    const receipt = receiptOf(auth.peer, stats);
    const entry = parsed.empty ? null : recordFeedbackEntry({ via: 'leave', peer: auth.peer, value: parsed.value, receipt });
    const positiveFeedback = positiveFeedbackFor(receipt, !!entry);
    snapshotLastSession(id, auth.session);
    sessions.delete(id);
    removeAgentRecord(id);
    try {
      savePeers();
    } catch (_) {
      /* ignore */
    }
    addLog('info', 'leave', id, `其它 AI「${auth.peer.name}」已离开${entry ? '（已顺手评价）' : ''}`);
    broadcast({ type: 'changed', reason: 'leave', peerId: id });
    return { ok: true, feedbackRecorded: !!entry, receipt, positiveFeedback };
  }

  function closePeer(peerId) {
    const peer = findPeer(String(peerId || ''));
    if (!peer) {
      const err = new Error('窗口不存在');
      err.status = 404;
      throw err;
    }
    const had = sessions.delete(peer.id);
    sessionStats.delete(peer.id);
    lastSessions.delete(peer.id);
    persistFeedback();
    removeAgentRecord(peer.id);
    // 关闭父窗口时把下级过继给它的上级/提升为顶级，避免隐藏父继续被继承或被下拉选中。
    if (peers.some((p) => p && p.parentId === peer.id)) rehomeChildrenOf(peer.id, peer.parentId || '');
    // 释放容量名额：记录与对话保留（可同名 / 同 agentKey 重新接入），真正删除走 prunePeers。
    if (!peer.closedAt) peer.closedAt = now();
    try {
      savePeers();
    } catch (_) {
      /* ignore */
    }
    addLog('warn', 'close', peer.id, had ? `已一键关闭「${peer.name}」的接入` : `「${peer.name}」已不在线，接入保持关闭`);
    broadcast({ type: 'changed', reason: 'close', peerId: peer.id });
    return { ok: true, closed: had ? 1 : 0, released: true, peer: publicPeer(peer) };
  }

  function closeAll() {
    let closed = 0;
    let released = 0;
    const t = now();
    const touched = [];
    for (const peer of peers) {
      if (sessions.delete(peer.id)) {
        closed += 1;
        sessionStats.delete(peer.id);
        lastSessions.delete(peer.id);
        removeAgentRecord(peer.id);
        if (!peer.closedAt) {
          peer.closedAt = t;
          released += 1;
          touched.push(peer);
        }
      }
    }
    // 只为确实在线、被本次关闭的连接隐藏窗口；本来就在离线的窗口保持可见，不能一锅端。
    for (const peer of touched) {
      if (peer.parentId || peers.some((p) => p && p.parentId === peer.id)) rehomeChildrenOf(peer.id, peer.parentId || '');
    }
    persistFeedback();
    try {
      savePeers();
    } catch (_) {
      /* ignore */
    }
    addLog('warn', 'close', '', `已一键关闭全部其它 AI 接入（${closed} 个在线，${released} 个席位释放容量）`);
    broadcast({ type: 'changed', reason: 'close-all' });
    return { ok: true, closed, released };
  }

  function nextSeq(peerId) {
    const t = threadOf(peerId);
    const max = t.messages.reduce((m, x) => Math.max(m, Number(x.seq || 0)), 0);
    const n = Math.max(max + 1, seqCounter);
    seqCounter = n + 1;
    return n;
  }

  function appendMessage(peer, msg) {
    const t = threadOf(peer.id);
    const at = msg.at || now();
    const entry = {
      id: msg.id || `m-${crypto.randomBytes(5).toString('hex')}`,
      seq: nextSeq(peer.id),
      from: msg.from,
      author: msg.author || (msg.from === 'user' ? '你' : peer.name),
      text: String(msg.text || ''),
      at,
      ...(msg.deliveryText ? { deliveryText: String(msg.deliveryText) } : {}),
      ...(msg.contextMode ? { contextMode: String(msg.contextMode) } : {}),
    };
    t.messages.push(entry);
    trimThread(peer.id);
    saveThread(peer.id);
    peer.lastMessageAt = at;
    return entry;
  }

  function sendUserMessage(peerId, rawText) {
    const peer = findPeer(String(peerId || ''));
    if (!peer) {
      const err = new Error('请选择一个其它 AI 窗口');
      err.status = 404;
      throw err;
    }
    const text = cleanEntry(rawText, limits.maxMessageChars);
    if (!text) {
      const err = new Error('消息不能为空');
      err.status = 400;
      throw err;
    }
    let deliveryText = '';
    let contextMode = '';
    if (peer.windowOnly) {
      const before = threadOf(peer.id).messages;
      const summary = summarizePeerInternal(peer, { log: false });
      if (!summary.verified) {
        const err = new Error('窗口摘要核验未通过，已停止发送');
        err.status = 409;
        throw err;
      }
      deliveryText = formatWindowContext(peer, before, summary, text, limits);
      contextMode = 'window-only';
      addLog('info', 'context', peer.id, `已按仅窗口上下文为「${peer.name}」准备提醒（本窗口 ${summary.messageCount} 条消息 + 已核验摘要 + 具体任务）`);
    }
    const message = appendMessage(peer, {
      from: 'user',
      author: '你',
      text,
      at: now(),
      ...(deliveryText ? { deliveryText } : {}),
      ...(contextMode ? { contextMode } : {}),
    });
    if (peer.windowOnly) summarizePeerInternal(peer, { log: false });
    // 用户发给外部 AI 的话也是用户原话：由宿主（不是外部 AI 自己）登记进工序内核，开启「遵守 Sansan 约定」时用于认领闸
    loadCollab()
      .then((c) => {
        if (c && typeof c.captureExternalVoice === 'function') c.captureExternalVoice({ agentId: peer.id, text, messageId: message.id });
      })
      .catch(() => {});
    try {
      savePeers();
    } catch (_) {
      /* ignore */
    }
    addLog('info', 'message', peer.id, isOnline(peer) ? `已向「${peer.name}」发送消息` : `「${peer.name}」不在线，消息已保存在本窗口记录`);
    broadcast({ type: 'changed', reason: 'message', peerId: peer.id });
    return { ok: true, message: publicMessage(peer.id, message), peer: publicPeer(peer) };
  }

  function postReply(input) {
    const body = input && typeof input === 'object' ? input : {};
    const auth = authSession(body.id, body.token);
    if (!auth) {
      const err = new Error('令牌无效或已关闭');
      err.status = 403;
      throw err;
    }
    touchSession(auth.peer.id);
    const text = cleanEntry(body.text, limits.maxMessageChars);
    if (!text) {
      const err = new Error('回复内容不能为空');
      err.status = 400;
      throw err;
    }
    const message = appendMessage(auth.peer, { from: 'peer', author: auth.peer.name, text, at: now() });
    if (auth.peer.windowOnly) summarizePeerInternal(auth.peer, { log: false });
    try {
      savePeers();
    } catch (_) {
      /* ignore */
    }
    addLog('info', 'reply', auth.peer.id, `收到「${auth.peer.name}」的回复`);
    broadcast({ type: 'changed', reason: 'reply', peerId: auth.peer.id });
    return { ok: true, message: publicMessage(auth.peer.id, message), peer: publicPeer(auth.peer) };
  }

  function publicMessage(peerId, m) {
    return {
      id: m.id,
      seq: m.seq,
      from: m.from,
      author: m.author,
      text: m.text,
      at: m.at,
      ...(m.contextMode ? { contextMode: m.contextMode } : {}),
      ...(m.deliveryText ? { hasDeliveryContext: true } : {}),
    };
  }

  function inbox(id, token, afterSeq) {
    const auth = authSession(id, token);
    if (!auth) {
      const err = new Error('令牌无效或已关闭');
      err.status = 403;
      throw err;
    }
    touchSession(id);
    const t = threadOf(id);
    const after = Number.isFinite(Number(afterSeq)) ? Number(afterSeq) : 0;
    const peer = auth.peer;
    // 已投递游标：每条发给该 AI 的消息只经收件箱投递一次，重连/重复轮询不会回放旧消息。
    const floor = Math.max(after > 0 ? after : 0, Number(peer.inboxCursor || 0));
    const list = t.messages.filter((m) => m.from === 'user' && Number(m.seq || 0) > floor);
    const picked = list.slice(0, 50);
    const messages = picked.map((m) => ({
      id: m.id,
      seq: m.seq,
      at: m.at,
      from: 'user',
      author: '你',
      text: typeof m.deliveryText === 'string' && m.deliveryText ? m.deliveryText : m.text,
      ...(m.contextMode === 'window-only' ? { task: m.text, contextMode: 'window-only' } : {}),
    }));
    if (picked.length) {
      peer.inboxCursor = Math.max(Number(peer.inboxCursor || 0), Number(picked[picked.length - 1].seq || 0));
      try {
        savePeers();
      } catch (_) {
        /* ignore */
      }
    }
    return {
      ok: true,
      peer: { id: peer.id, name: peer.name, windowOnly: peer.windowOnly === true },
      cursor: Number(peer.inboxCursor || 0),
      messages,
    };
  }

  function transcript(id, token, targetId) {
    const auth = authSession(id, token);
    if (!auth) {
      const err = new Error('令牌无效或已关闭');
      err.status = 403;
      throw err;
    }
    const want = String(targetId || id || '');
    const target = findPeer(want);
    if (!target) {
      const err = new Error('窗口不存在');
      err.status = 404;
      throw err;
    }
    if (target.id !== auth.peer.id) {
      addLog('warn', 'denied', auth.peer.id, `拒绝越权读取：${auth.peer.name} 请求查看「${target.name}」的窗口记录`);
      broadcast({ type: 'changed', reason: 'denied', peerId: auth.peer.id });
      const err = new Error('不允许其它 AI 阅读该窗口记录');
      err.status = 403;
      throw err;
    }
    if (target.locked !== false) {
      addLog('warn', 'denied', target.id, `已拒绝读取：${target.name} 的窗口处于「其它 AI 不可读」锁定状态`);
      broadcast({ type: 'changed', reason: 'denied', peerId: target.id });
      const err = new Error('该窗口已锁定：其它 AI 不可读');
      err.status = 403;
      throw err;
    }
    touchSession(id);
    const t = threadOf(target.id);
    const messages = t.messages.map((m) => ({
      id: m.id,
      seq: m.seq,
      from: m.from,
      author: m.author,
      at: m.at,
      text: m.text,
      ...(m.contextMode ? { contextMode: m.contextMode } : {}),
    }));
    return { ok: true, peer: { id: target.id, name: target.name, locked: false }, messages };
  }

  /**
   * 人类界面只读查看某个窗口（含离线与已归档）的历史对话。
   * 只接受 peers.json / peer-history.json 里真实存在的合法 peer id（p-xxxx），
   * 读取路径永远是 threads/<id>.json，不接受任意路径，也不因为猜 id 就暴露磁盘上的孤儿文件。
   */
  function readThread(peerId) {
    const id = String(peerId || '');
    if (!safeId(id)) {
      const err = new Error('无效的窗口 id');
      err.status = 400;
      throw err;
    }
    const peer = findPeer(id);
    let archived = null;
    if (!peer) {
      for (let i = peerHistory.length - 1; i >= 0; i -= 1) {
        if (peerHistory[i] && peerHistory[i].id === id) {
          archived = peerHistory[i];
          break;
        }
      }
    }
    if (!peer && !archived) {
      const err = new Error('窗口不存在');
      err.status = 404;
      throw err;
    }
    let messages = null;
    let source = 'memory';
    if (threads.has(id)) {
      messages = threadOf(id).messages;
    } else {
      // 已归档 / 未加载的窗口从磁盘只读恢复；peer 可能已不在 peers.json 里。
      const raw = readJson(path.join(threadsDir, `${id}.json`));
      messages = normalizeThreadMessages(raw && Array.isArray(raw.messages) ? raw.messages : [], peer || { id, name: archived && archived.name });
      source = 'disk';
    }
    const lastAt = messages.reduce((v, m) => Math.max(v, Number(m.at) || 0), 0);
    const meta = peer || archived || {};
    return {
      ok: true,
      readOnly: true,
      peer: {
        id,
        name: peer ? peer.name : cleanName(meta.name, '已归档窗口', 40),
        toolName: peer ? peer.toolName || peer.name : cleanName(meta.toolName, '', 40),
        windowName: peer ? peer.windowName || peer.name : cleanName(meta.windowName, '', 60),
        online: peer ? isOnline(peer) : false,
        archived: !peer,
        archivedAt: Number(meta.archivedAt || 0) || 0,
        lastSeenAt: Number(meta.lastSeenAt || 0) || 0,
        closedAt: Number(meta.closedAt || 0) || 0,
        lastMessageAt: Number(meta.lastMessageAt || 0) || lastAt,
        messageCount: messages.length,
      },
      source,
      threadFile: `${id}.json`,
      messages: messages.map((m) => publicMessage(id, m)),
    };
  }

  function summarize(peerId) {
    const peer = findPeer(String(peerId || ''));
    if (!peer) {
      const err = new Error('窗口不存在');
      err.status = 404;
      throw err;
    }
    const summary = summarizePeerInternal(peer, { log: true });
    try {
      savePeers();
    } catch (_) {
      /* ignore */
    }
    broadcast({ type: 'changed', reason: 'summary', peerId: peer.id });
    return { ok: true, verified: summary.verified === true, summary: peer.summary, peer: publicPeer(peer) };
  }

  function setWindowOnly(peerId, enabled) {
    const peer = findPeer(String(peerId || ''));
    if (!peer) {
      const err = new Error('窗口不存在');
      err.status = 404;
      throw err;
    }
    peer.windowOnly = Boolean(enabled);
    let summary = null;
    if (peer.windowOnly) summary = summarizePeerInternal(peer, { log: true });
    try {
      savePeers();
    } catch (_) {
      /* ignore */
    }
    addLog('info', 'mode', peer.id, `「${peer.name}」${peer.windowOnly ? '已开启' : '已关闭'}仅窗口上下文（只读本窗口消息 + 已核验摘要 + 具体任务）`);
    broadcast({ type: 'changed', reason: 'window-only', peerId: peer.id });
    return { ok: true, peer: publicPeer(peer), summary: summary ? peer.summary : null };
  }

  async function collabOrThrow() {
    const c = await loadCollab();
    if (!c) {
      const err = new Error('Sansan 协作内核未就绪（网关未启动或 task-warden 未安装）');
      err.status = 503;
      throw err;
    }
    return c;
  }
  const HUMAN = { kind: 'human', sessionKey: 'sansan-desktop', id: 'sansan-desktop' };

  /** 用户在界面勾选 / 取消「遵守 Sansan 约定」（持久化，热切换，下一次请求立即生效） */
  async function setSansanEnforce(peerId, enabled) {
    const peer = findPeer(String(peerId || ''));
    if (!peer) {
      const err = new Error('窗口不存在');
      err.status = 404;
      throw err;
    }
    const c = await collabOrThrow();
    c.setEnforce({ agentId: peer.id, enforce: Boolean(enabled) }, HUMAN);
    addLog('info', 'mode', peer.id, `「${peer.name}」${enabled ? '已勾选' : '已取消'}遵守 Sansan 约定（${enabled ? '原话认领 / 需求 / 工单闸门全部生效' : '只守并行文档规则：写单元不踩踏、封板不改行数、闸文件、合流锁'}）`);
    broadcast({ type: 'changed', reason: 'sansan-enforce', peerId: peer.id });
    return { ok: true, peer: publicPeer(peer), enforced: c.isEnforced(peer.id) };
  }

  async function setSansanEnforceDefault(enabled) {
    const c = await collabOrThrow();
    const cfg = c.setEnforce({ defaultEnforce: Boolean(enabled) }, HUMAN);
    addLog('info', 'mode', '', `新接入的其它 AI 默认${enabled ? '遵守' : '不经过'} Sansan 约定`);
    broadcast({ type: 'changed', reason: 'sansan-enforce-default' });
    return { ok: true, config: cfg };
  }

  /** 用户给某个外部 AI 设身份 / 职责 / 注意事项（写入长期简报账本，rev 递增，下一次写动作前强制送达） */
  async function setPeerBriefing(peerId, input) {
    const peer = findPeer(String(peerId || ''));
    if (!peer) {
      const err = new Error('窗口不存在');
      err.status = 404;
      throw err;
    }
    const b = input && typeof input === 'object' ? input : {};
    const c = await collabOrThrow();
    const pr = c.profiles(b.root);
    const target = 'ext:' + peer.id;
    const fields = {};
    for (const k of ['role', 'duty', 'rules']) if (typeof b[k] === 'string') fields[k] = clipText(b[k], 2000);
    fields.name = peer.name;
    pr.setProfile({ target, ...fields }, HUMAN);
    if (typeof b.note === 'string' && b.note.trim()) pr.upsertNote({ target, text: clipText(b.note.trim(), 2000) }, HUMAN);
    const pack = pr.pack(target, { kernel: c.kernel(b.root) });
    addLog('info', 'briefing', peer.id, `已更新「${peer.name}」的身份与注意事项（简报 rev ${pack.rev}），它下一次修改前必须先拿到这一版`);
    broadcast({ type: 'changed', reason: 'briefing', peerId: peer.id });
    return { ok: true, rev: pack.rev, text: pack.text };
  }

  async function getSansanCollab(peerId, root) {
    const c = await collabOrThrow();
    const cfg = c.config();
    const out = { ok: true, defaultEnforce: cfg.defaultEnforce, agents: cfg.agents };
    const peer = peerId ? findPeer(String(peerId)) : null;
    if (peer) {
      const pr = c.profiles(root);
      const pack = pr.pack('ext:' + peer.id, { kernel: c.kernel(root) });
      out.peer = { id: peer.id, enforced: c.isEnforced(peer.id), briefingRev: pack.rev, identity: pack.identity, notes: pack.notes, delivered: pr.delivered('ext:' + peer.id) };
    }
    return out;
  }

  function setLock(peerId, locked) {
    const peer = findPeer(String(peerId || ''));
    if (!peer) {
      const err = new Error('窗口不存在');
      err.status = 404;
      throw err;
    }
    peer.locked = Boolean(locked);
    try {
      savePeers();
    } catch (_) {
      /* ignore */
    }
    addLog('info', 'lock', peer.id, `「${peer.name}」窗口已${peer.locked ? '禁止其它 AI 读取完整记录' : '允许该窗口自己的 AI 读取完整记录（其它 AI 仍不可读）'}`);
    broadcast({ type: 'changed', reason: 'lock', peerId: peer.id });
    return { ok: true, peer: publicPeer(peer) };
  }

  /* ── 窗口从属树 / 工作区继承 / 权限模式 ────────────────────────────
   * 所有窗口默认顶级；parentId 表示从属（雇员层级），只换关系不丢线程/记忆/seqCode/角色。
   * 工作区：自己的 project；inheritWorkspace 时沿 parentId 向上取最近有 project 的祖先作为
   * 有效工作区；改挂/切换继承/改项目时把旧有效工作区记入 previousWorkspaces（去重、最多 8 个）；
   * keepPreviousWorkspace 为 true 时旧工作区仍在允许访问的 roots 里，否则不可访问旧区域。
   * permissionMode：restricted（默认，沿用 per-AI 权限轨）| full（全部权限、免除询问）。 */

  function peerRef(p) {
    if (!p) return null;
    return {
      id: p.id,
      name: p.name || '',
      window: p.windowName || p.name || '',
      tool: p.toolName || p.name || '',
      seqCode: p.seqCode || '',
      online: isOnline(p),
      parentId: p.parentId || '',
      permissionMode: normalizePermissionMode(p.permissionMode),
    };
  }

  function parentPeerOf(peer) {
    if (!peer || !peer.parentId) return null;
    return findPeer(peer.parentId);
  }

  /** 祖先链：最近上级在前；带 visited 防环。 */
  function parentChainOf(peer) {
    const out = [];
    if (!peer) return out;
    const seen = new Set([peer.id]);
    let cur = parentPeerOf(peer);
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      out.push(cur);
      cur = parentPeerOf(cur);
    }
    return out;
  }

  function childrenPeersOf(peerId) {
    const id = String(peerId || '');
    if (!id) return [];
    // 同父窗口按创建时间升序，保证 childrenOf / 上下文里的下级顺序稳定。
    return peers
      .filter((p) => p.id !== id && p.parentId === id)
      .sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
  }

  function childrenOf(peerId) {
    return childrenPeersOf(peerId).map(peerRef);
  }

  function descendantsOf(peerId) {
    const id = String(peerId || '');
    if (!id) return [];
    const out = [];
    const seen = new Set([id]);
    const queue = childrenPeersOf(id).slice();
    while (queue.length) {
      const cur = queue.shift();
      if (!cur || seen.has(cur.id)) continue;
      seen.add(cur.id);
      out.push(peerRef(cur));
      for (const child of childrenPeersOf(cur.id)) if (!seen.has(child.id)) queue.push(child);
    }
    return out;
  }

  /** 把 peerId 挂到 candidateId 下面是否会成环（含自指）。 */
  function wouldCreateCycle(peerId, candidateId) {
    const id = String(peerId || '');
    const cid = String(candidateId || '');
    if (!id || !cid) return false;
    if (id === cid) return true;
    const seen = new Set();
    let cur = findPeer(cid);
    while (cur) {
      if (cur.id === id || seen.has(cur.id)) return true;
      seen.add(cur.id);
      cur = parentPeerOf(cur);
    }
    return false;
  }

  function validateParentId(peer, rawParentId) {
    const id = String(rawParentId == null ? '' : rawParentId).trim();
    if (!id) return '';
    if (peer && id === peer.id) {
      const err = new Error('不能把窗口挂到自己下面');
      err.status = 400;
      throw err;
    }
    if (!findPeer(id)) {
      const err = new Error('上级窗口不存在');
      err.status = 404;
      throw err;
    }
    if (peer && wouldCreateCycle(peer.id, id)) {
      const err = new Error('不能把窗口挂到自己的下级窗口下面（会形成环）');
      err.status = 400;
      throw err;
    }
    return id;
  }

  function rememberPreviousWorkspace(peer, root) {
    const s = normalizeWorkspacePath(root);
    if (!peer || !s) return false;
    const list = normalizeWorkspaceList(peer.previousWorkspaces).filter((x) => x.toLowerCase() !== s.toLowerCase());
    list.push(s);
    peer.previousWorkspaces = list.slice(-MAX_PREVIOUS_WORKSPACES);
    return true;
  }

  function ownWorkspaceOf(peer) {
    return normalizeWorkspacePath(peer && peer.project);
  }

  /** 沿 parentId 找最近有 project 的祖先；inheritWorkspace=false 时不继承。 */
  function inheritedWorkspaceOf(peer) {
    if (!peer || peer.inheritWorkspace === false) return { root: '', from: null };
    const seen = new Set([peer.id]);
    let cur = parentPeerOf(peer);
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      const own = ownWorkspaceOf(cur);
      if (own) return { root: own, from: cur };
      cur = parentPeerOf(cur);
    }
    return { root: '', from: null };
  }

  function workspaceInfoOf(peer) {
    if (!peer) return null;
    const own = ownWorkspaceOf(peer);
    const inherited = inheritedWorkspaceOf(peer);
    const root = inherited.root || own;
    const previous = normalizeWorkspaceList(peer.previousWorkspaces);
    const roots = [];
    const pushRoot = (r) => {
      const s = normalizeWorkspacePath(r);
      if (s && !roots.some((x) => x.toLowerCase() === s.toLowerCase())) roots.push(s);
    };
    pushRoot(root);
    if (peer.keepPreviousWorkspace === true) {
      for (const old of previous) pushRoot(old);
    }
    return {
      own,
      root,
      roots,
      inheritedFrom: inherited.from ? inherited.from.id : '',
      inheritedFromName: inherited.from ? inherited.from.name || inherited.from.windowName || '' : '',
      previous,
      keepPrevious: peer.keepPreviousWorkspace === true,
      inherit: peer.inheritWorkspace !== false,
    };
  }

  /** 关系/工作区变化后：旧有效工作区与新的不同则记入 previousWorkspaces。 */
  function recordWorkspaceShift(peer, beforeRoot) {
    const before = normalizeWorkspacePath(beforeRoot);
    if (!peer || !before) return false;
    const after = workspaceInfoOf(peer).root;
    if (after && after.toLowerCase() === before.toLowerCase()) return false;
    return rememberPreviousWorkspace(peer, before);
  }

  /**
   * 路径是否在该 peer 允许的工作区 roots 内。
   * - roots 为空（未绑定项目且未继承/保留任何工作区）时不限制，返回 true；
   * - 否则候选路径必须位于其中某个 root（含 root 自身）内。
   */
  /** HTTP 协作入口的工作区边界：窗口绑定了工作区时，显式 root 必须落在允许 roots 内；未传 root 默认注入有效工作区。 */
  function collabRootGuard(peer, body) {
    const ws = workspaceInfoOf(peer);
    const obj = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    if (!ws || !ws.roots.length) return { body: obj };
    const rawRoot = typeof obj.root === 'string' ? obj.root.trim() : '';
    if (rawRoot) {
      if (!isPathAllowed(peer, rawRoot)) {
        return {
          error: {
            ok: false,
            code: 'workspace.denied',
            error: '工作区越界：root 不在该窗口允许的工作区根内',
            message: '工作区越界：root 不在该窗口允许的工作区根内',
            retryable: false,
            nextActions: [],
            roots: ws.roots.slice(),
          },
        };
      }
      return { body: obj };
    }
    if (ws.root) return { body: Object.assign({}, obj, { root: ws.root }) };
    return { body: obj };
  }

  function isPathAllowed(peerOrId, candidatePath) {
    const peer = typeof peerOrId === 'string' ? findPeer(peerOrId) : peerOrId && typeof peerOrId === 'object' ? peerOrId : null;
    if (!peer) return false;
    const ws = workspaceInfoOf(peer);
    if (!ws.roots.length) return true;
    const raw = String(candidatePath == null ? '' : candidatePath).trim();
    if (!raw) return false;
    const abs = path.resolve(raw);
    return ws.roots.some((root) => {
      const base = path.resolve(root);
      const rel = path.relative(base, abs);
      if (rel === '') return true;
      if (path.isAbsolute(rel)) return false;
      return rel !== '..' && !rel.startsWith('..' + path.sep);
    });
  }

  function workspaceInfo(target) {
    const peer = typeof target === 'string' ? findPeer(target) : target && typeof target === 'object' ? target : null;
    return peer ? workspaceInfoOf(peer) : null;
  }

  function permissionModeOf(peerId) {
    const peer = findPeer(String(peerId || ''));
    return peer ? normalizePermissionMode(peer.permissionMode) : '';
  }

  /** 上级被归档/删除后：把它的下级过继给上级的上级（无效则回到顶级），并记录工作区变化。 */
  function rehomeChildrenOf(parentId, fallbackParentId) {
    const pid = String(parentId || '');
    if (!pid) return 0;
    let moved = 0;
    for (const child of peers) {
      if (child.parentId !== pid) continue;
      const beforeRoot = workspaceInfoOf(child).root;
      let next = String(fallbackParentId || '');
      const nextPeer = next ? findPeer(next) : null;
      if (!next || next === child.id || !nextPeer || nextPeer.closedAt || wouldCreateCycle(child.id, next)) next = '';
      child.parentId = next;
      recordWorkspaceShift(child, beforeRoot);
      moved += 1;
    }
    return moved;
  }

  /* ── 窗口元数据：工作组（旧）/ 角色身份 / 模型 / 隶属与工作区 / 权限模式 ──
   * 由界面设置（拖拽改挂、窗口菜单），存进 peer 记录随 peers.json 落盘；
   * AI 侧通过 /other-ai/collab/context 的 window 段读到「我的上级/下级、工作区、权限模式」。 */

  function windowMates(peer) {
    const name = peer && peer.windowGroup;
    if (!name) return [];
    return peers
      .filter((p) => p.id !== peer.id && p.windowGroup === name && !p.closedAt)
      .map((p) => ({ id: p.id, name: p.name || p.windowName || '', window: p.windowName || p.name || '', tool: p.toolName || p.name, online: isOnline(p) }));
  }

  function setWindowMeta(peerId, patch) {
    const peer = findPeer(String(peerId || ''));
    if (!peer) {
      const err = new Error('窗口不存在');
      err.status = 404;
      throw err;
    }
    const p = patch && typeof patch === 'object' ? patch : {};
    const has = (key) => Object.prototype.hasOwnProperty.call(p, key);
    // 先校验有风险的字段，保证 patch 原子性（校验失败不改内存）。
    const nextParent = has('parentId') ? validateParentId(peer, p.parentId) : null;
    let nextPerm = null;
    if (has('permissionMode')) {
      nextPerm = String(p.permissionMode == null ? '' : p.permissionMode).trim() || 'restricted';
      if (!PERMISSION_MODES.includes(nextPerm)) {
        const err = new Error('权限模式只能是 restricted 或 full');
        err.status = 400;
        throw err;
      }
    }
    const beforeWorkspace = workspaceInfoOf(peer).root;
    // 上级改项目/改挂时，继承它的所有后代有效工作区都会变化：先快照旧根，变更后逐个记入 previousWorkspaces。
    const descBefore = descendantsOf(peer.id)
      .map((ref) => findPeer(ref && ref.id))
      .filter(Boolean)
      .map((d) => ({ peer: d, root: workspaceInfoOf(d).root }))
      .filter((x) => x.root);
    let workspaceAffecting = false;
    const changed = [];
    if (has('windowGroup')) {
      const name = String(p.windowGroup || '').trim().slice(0, 60);
      peer.windowGroup = name;
      changed.push(name ? `并入工作组「${name}」` : '退出工作组');
      addLog('info', 'group', peer.id, `「${peer.name}」${name ? `并入工作组「${name}」` : '退出工作组'}`);
    }
    if (nextParent !== null && nextParent !== (peer.parentId || '')) {
      peer.parentId = nextParent;
      workspaceAffecting = true;
      const target = nextParent ? findPeer(nextParent) : null;
      const label = target ? target.windowName || target.name || nextParent : '';
      changed.push(nextParent ? `上级=${label}` : '脱离上级（顶级窗口）');
      addLog('info', 'tree', peer.id, nextParent ? `「${peer.name}」改挂到「${label}」下面（线程/记忆/序列码保持不变）` : `「${peer.name}」脱离上级，回到顶级窗口`);
    }
    if (has('inheritWorkspace')) {
      const next = Boolean(p.inheritWorkspace);
      if ((peer.inheritWorkspace !== false) !== next) {
        peer.inheritWorkspace = next;
        workspaceAffecting = true;
        changed.push(next ? '继承上级工作区' : '不继承上级工作区（使用自己的项目文件夹）');
        addLog('info', 'workspace', peer.id, `「${peer.name}」${next ? '开启' : '关闭'}继承上级工作区`);
      }
    }
    if (has('keepPreviousWorkspace')) {
      const next = Boolean(p.keepPreviousWorkspace);
      if ((peer.keepPreviousWorkspace === true) !== next) {
        peer.keepPreviousWorkspace = next;
        changed.push(next ? '保留之前工作区权限' : '不再保留之前工作区权限');
        addLog('info', 'workspace', peer.id, `「${peer.name}」${next ? '保留' : '不保留'}之前工作区访问权限`);
      }
    }
    if (nextPerm !== null && normalizePermissionMode(peer.permissionMode) !== nextPerm) {
      peer.permissionMode = nextPerm;
      changed.push('权限=' + (nextPerm === 'full' ? '全部权限（免除询问）' : '受限权限'));
      addLog('info', 'perm', peer.id, `「${peer.name}」权限模式设为${nextPerm === 'full' ? '全部权限（免除询问）' : '受限权限'}`);
    }
    if (has('role')) {
      const nextRole = String(p.role || '').trim().slice(0, 40);
      const wasDefault = isDefaultWindowName(peer.windowName) || (!!peer.defaultName && peer.windowName === peer.defaultName);
      peer.role = nextRole;
      // 名字跟着角色走：仍显示默认名的窗口，分派角色后改显角色名 → 该序号释放给后续新建复用。
      // 原默认名进「曾用名」（多 AI 协同里 AI 认的是代号，改名历史必须留痕）。
      if (nextRole && wasDefault && peer.windowName) {
        pushFormerName(peer, peer.windowName);
        const clash = peers.some((q) => q !== peer && String(q.windowName || '') === nextRole);
        peer.windowName = clash ? `${nextRole}·${peer.seqCode}` : nextRole;
        changed.push(`角色=${nextRole}（窗口改显角色名，序号释放）`);
      } else {
        changed.push('角色=' + (nextRole || '无'));
      }
      addLog('info', 'role', peer.id, `「${peer.name}」角色设为「${peer.role || '无'}」`);
    }
    if (has('model')) {
      peer.model = String(p.model || '').trim().slice(0, 160);
      changed.push('模型=' + (peer.model || '跟随默认'));
      addLog('info', 'model', peer.id, `「${peer.name}」模型设为「${peer.model || '跟随默认'}」`);
    }
    if (has('windowName')) {
      const nextName = String(p.windowName || '').trim().slice(0, 60);
      if (nextName && nextName !== peer.windowName) {
        pushFormerName(peer, peer.windowName);
        peer.windowName = nextName;
        changed.push('窗口名=' + nextName);
        addLog('info', 'rename', peer.id, `「${peer.name}」窗口改名为「${nextName}」`);
      }
    }
    if (has('project')) {
      const nextProject = String(p.project || '').trim().slice(0, 300);
      if (nextProject !== (peer.project || '')) {
        peer.project = nextProject;
        workspaceAffecting = true;
        changed.push(peer.project ? `项目文件夹=${peer.project}` : '清除项目文件夹');
        addLog('info', 'project', peer.id, `「${peer.name}」${peer.project ? `绑定项目文件夹「${peer.project}」` : '解除项目文件夹'}`);
      }
    }
    if (workspaceAffecting) {
      recordWorkspaceShift(peer, beforeWorkspace);
      for (const item of descBefore) recordWorkspaceShift(item.peer, item.root);
    }
    if (!changed.length) return { ok: true, peer: publicPeer(peer) };
    try {
      savePeers();
    } catch (_) {
      /* ignore */
    }
    broadcast({ type: 'changed', reason: 'meta', peerId: peer.id });
    return { ok: true, peer: publicPeer(peer), changed };
  }

  /** AI 读上下文时用：窗口层级（上级/下级/祖先）、工作区与权限模式，外加角色/模型/代号。 */
  function windowInfoOf(peer) {
    if (!peer) return null;
    const ws = workspaceInfoOf(peer);
    const parent = parentPeerOf(peer);
    const ancestors = parentChainOf(peer).reverse().map(peerRef);
    return {
      id: peer.id,
      name: peer.name || '',
      toolName: peer.toolName || peer.name || '',
      group: peer.windowGroup || '',
      mates: windowMates(peer),
      role: peer.role || '',
      model: peer.model || '',
      // 稳定代号：显示名可以改，序列码永远不变，AI 之间用它对齐窗口
      seqCode: peer.seqCode || '',
      windowName: peer.windowName || '',
      formerNames: Array.isArray(peer.formerNames) ? peer.formerNames.slice() : [],
      project: peer.project || '',
      parentId: peer.parentId || '',
      parent: parent ? peerRef(parent) : null,
      children: childrenOf(peer.id),
      descendants: descendantsOf(peer.id),
      ancestors,
      permissionMode: normalizePermissionMode(peer.permissionMode),
      inheritWorkspace: peer.inheritWorkspace !== false,
      keepPreviousWorkspace: peer.keepPreviousWorkspace === true,
      previousWorkspaces: ws.previous.slice(),
      workspace: ws,
    };
  }

  function getWindowInfo(peerId) {
    return windowInfoOf(findPeer(String(peerId || '')));
  }

  function hubUrl() {
    return `http://${host}:${actualPort}/other-ai`;
  }

  function getState(peerId) {
    loadCollab().catch(() => {});
    const selected = findPeer(String(peerId || ''));
    const thread = selected
      ? { peerId: selected.id, messages: threadOf(selected.id).messages.map((m) => publicMessage(selected.id, m)) }
      : null;
    return {
      info: {
        running: started,
        sansanCollab: (() => {
          try {
            return collabObj ? { ready: true, defaultEnforce: collabObj.config().defaultEnforce } : { ready: false };
          } catch (_) {
            return { ready: false };
          }
        })(),
        port: actualPort,
        host,
        hubUrl: actualPort ? hubUrl() : '',
        cacheDir: cacheRoot,
        peerHistoryCount: peerHistory.length,
        heartbeatMs: Math.max(1000, Math.floor(limits.onlineTtlMs / 3)),
        limits: {
          maxPeers: limits.maxPeers,
          peerActiveWindowMs: limits.peerActiveWindowMs,
          peerArchiveAgeMs: limits.peerArchiveAgeMs,
          maxPeerHistory: limits.maxPeerHistory,
          maxMessagesPerPeer: limits.maxMessagesPerPeer,
          maxMessageChars: limits.maxMessageChars,
          maxThreadFileBytes: limits.maxThreadFileBytes,
          maxLogs: limits.maxLogs,
          maxLogChars: limits.maxLogChars,
          maxLogFileBytes: limits.maxLogFileBytes,
          onlineTtlMs: limits.onlineTtlMs,
          maxBodyBytes: limits.maxBodyBytes,
        },
      },
      peers: peers.map(publicPeer),
      // 已归档窗口（只读历史）：让抽屉能列出并打开；不占 peers 名额，也不出现在窗口树。
      history: peerHistory.slice(-100).reverse().map((h) => ({
        id: h.id,
        name: h.name || h.windowName || h.id,
        windowName: h.windowName || h.name || '',
        kind: h.kind || '',
        toolName: h.toolName || '',
        archivedAt: Number(h.archivedAt) || 0,
        lastSeenAt: Number(h.lastSeenAt) || 0,
        lastMessageAt: Number(h.lastMessageAt) || 0,
        messageCount: ((threads.get(h.id) && threads.get(h.id).messages) || []).length,
        archived: true,
      })),
      tools: toolGroups(),
      onlineCount: peers.filter((p) => isOnline(p)).length,
      thread,
      logs: {
        count: logs.length,
        limit: limits.maxLogs,
        maxBytes: limits.maxLogFileBytes,
        entries: logs.slice(-100),
      },
      feedback: {
        summary: summarizeFeedback(feedbackEntries),
        recent: feedbackEntries.slice(-5).reverse().map(publicFeedback),
      },
    };
  }

  function httpError(status, message) {
    const err = new Error(message);
    err.status = status;
    return err;
  }

  function sendJson(res, status, obj) {
    try {
      const body = JSON.stringify(obj);
      res.statusCode = status;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.setHeader('x-content-type-options', 'nosniff');
      res.end(body);
    } catch (_) {
      try {
        res.statusCode = 500;
        res.end('{"ok":false,"error":"内部错误"}');
      } catch (_e) {
        /* ignore */
      }
    }
  }

  // 并发/冲突类错误统一 409；404/403/503/500 按机器码/原状态保留。
  function collabStatusFor(code, fallback) {
    const c = String(code || '');
    const cur = Number(fallback);
    const hasCurrent = Number.isFinite(cur) && cur >= 400 && cur <= 599;
    if (c === 'unit.not_found' || c === 'file.not_found') return 404;
    if (c === 'occupancy.map_corrupt') return 500;
    if (c === 'occupancy.lock_timeout') return 409;
    if (c === 'collab.unavailable' || c === 'occupancy.unavailable') return 503;
    if (c === 'gate.file') return 403;
    if (
      c.startsWith('occupancy.') ||
      c.startsWith('unit.') ||
      c.startsWith('line.') ||
      c.startsWith('LINE_') ||
      c.startsWith('merge.') ||
      c === 'UNITS_ACTIVE' ||
      c === 'briefing.stale' ||
      c === 'comments.stale'
    ) return 409;
    if (c.startsWith('patch.') && c !== 'patch.cmd') return 409;
    if (hasCurrent) return cur;
    if (c && c !== 'collab.error') return 400;
    return 500;
  }

  function collabErrorBody(status, body) {
    const src = body && typeof body === 'object' && !Array.isArray(body) ? body : { error: String(body == null ? '' : body) };
    const out = Object.assign({}, src);
    if (out.ok !== false) out.ok = false;
    if (out.code == null || out.code === '') out.code = 'collab.error';
    if (out.message == null || out.message === '') out.message = out.error != null && out.error !== '' ? String(out.error) : '协作请求失败';
    if (!out.error) out.error = out.message;
    const effectiveStatus = collabStatusFor(out.code, status);
    if (out.retryable == null) out.retryable = effectiveStatus === 409;
    if (out.nextActions == null) out.nextActions = [];
    if (out.detail && typeof out.detail === 'object' && !Array.isArray(out.detail)) {
      for (const [key, value] of Object.entries(out.detail)) {
        if (!(key in out)) out[key] = value;
      }
    }
    return out;
  }

  function liveAgentInfo(agentKey) {
    const raw = String(agentKey || '');
    const id = raw.replace(/^ext:/, '');
    const peer = findPeer(id) || findPeer(raw);
    if (peer) return { id: peer.id, name: peer.name || peer.id, color: peer.color || '' };
    return { id: raw, name: id || '外部 AI', color: '' };
  }

  function relFromRoot(root, abs) {
    try {
      const r = path.relative(root, abs);
      if (!r || r.startsWith('..') || path.isAbsolute(r)) return '';
      return r.split(path.sep).join('/').replace(/\\/g, '/');
    } catch (_) {
      return '';
    }
  }

  function collabLiveUnits(root, relFilter, focusUnitId) {
    if (!collabObj || typeof collabObj.occupancySnapshot !== 'function' || !root) return null;
    let snap = null;
    try {
      snap = collabObj.occupancySnapshot(root);
    } catch (_) {
      return null;
    }
    if (!snap || !snap.units) return null;
    const targetRel = String(relFilter || '').replace(/\\/g, '/').toLowerCase();
    const out = [];
    for (const u of Object.values(snap.units)) {
      if (!u || !u.file || !u.unit_id) continue;
      const active = u.status === 'occupied';
      const focus = focusUnitId && u.unit_id === focusUnitId;
      if (!active && !focus) continue;
      const rel = relFromRoot(root, u.file);
      if (!rel || (targetRel && rel.toLowerCase() !== targetRel)) continue;
      const start = Number.isInteger(u.global_start_line_at_occupy) ? u.global_start_line_at_occupy : null;
      const endExclusive = u.end_exclusive === true || u.end_inclusive === false;
      const baseText = typeof u.committed_span === 'string' ? u.committed_span : typeof u.original_span === 'string' ? u.original_span : typeof u.draft === 'string' ? u.draft : '';
      const spanLines = baseText ? baseText.split('\n').length : null;
      const end = start != null && spanLines != null ? start + spanLines - 1 : null;
      let draft = typeof u.draft === 'string' ? u.draft : typeof u.committed_span === 'string' ? u.committed_span : '';
      let truncated = false;
      if (draft.length > 24000) {
        draft = draft.slice(0, 24000);
        truncated = true;
      }
      const who = liveAgentInfo(u.agent);
      out.push({
        unit_id: String(u.unit_id),
        rel,
        file: String(u.file),
        status: String(u.status || 'occupied'),
        agent_id: who.id,
        agent_name: who.name,
        color: who.color,
        anchor: String(u.anchor || ''),
        start_line: start,
        end_line: end,
        line_count: spanLines,
        end_inclusive: !endExclusive,
        end_exclusive: endExclusive,
        draft,
        draft_truncated: truncated,
        occupied_at: u.occupied_at || 0,
        updated_at: u.updated_at || u.committed_at || u.occupied_at || 0,
        lease_expires_at: u.lease && u.lease.expires_at ? u.lease.expires_at : 0,
        sealed_by: u.sealed_by || '',
      });
    }
    out.sort((a, b) => (a.status === b.status ? 0 : a.status === 'occupied' ? -1 : 1) || (Number(a.start_line) || 0) - (Number(b.start_line) || 0));
    return out;
  }

  /** 广播一次 AI 协作实时事件（桌面 UI 监听）。任何解析/广播异常都不能影响 HTTP 响应。 */
  function emitCollabEvent({ action, httpStatus, ok, peer, reqBody, payload, collab }) {
    try {
      const req = reqBody && typeof reqBody === 'object' && !Array.isArray(reqBody) ? reqBody : {};
      const pay = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
      const result = pay.result && typeof pay.result === 'object' && !Array.isArray(pay.result) ? pay.result : {};
      let root = '';
      const reqRoot = typeof req.root === 'string' && req.root.trim() ? req.root.trim() : '';
      const payRoot = typeof pay.root === 'string' && pay.root.trim() ? pay.root.trim() : '';
      const resultRoot = typeof result.root === 'string' && result.root.trim() ? result.root.trim() : '';
      const firstRoot = reqRoot || payRoot || resultRoot;
      if (firstRoot) {
        try {
          root = path.resolve(firstRoot);
        } catch (_) {
          root = '';
        }
      }
      if (!root) {
        try {
          if (collab && typeof collab.rootFor === 'function') {
            const r = collab.rootFor({});
            if (typeof r === 'string' && r.trim()) root = path.resolve(r);
          }
        } catch (_) {
          root = '';
        }
      }
      const rawFile = req.file != null ? String(req.file) : pay.file != null ? String(pay.file) : result.file != null ? String(result.file) : '';
      const candidate = pay.file != null ? String(pay.file) : result.file != null ? String(result.file) : rawFile;
      let resolvedFile = '';
      if (candidate) {
        try {
          if (path.isAbsolute(candidate)) resolvedFile = path.resolve(candidate);
          else if (root) resolvedFile = path.resolve(root, candidate);
        } catch (_) {
          resolvedFile = '';
        }
      }
      let rel = '';
      if (root && resolvedFile) {
        try {
          const r = path.relative(root, resolvedFile);
          if (r && !r.startsWith('..') && !path.isAbsolute(r)) rel = r.split(path.sep).join('/').replace(/\\/g, '/');
        } catch (_) {
          rel = '';
        }
      }
      const unitRaw =
        pay.unit_id != null
          ? pay.unit_id
          : pay.unitId != null
            ? pay.unitId
            : pay.unit && pay.unit.unit_id != null
              ? pay.unit.unit_id
              : result.unit_id != null
                ? result.unit_id
                : req.unit_id != null
                  ? req.unit_id
                  : req.unitId;
      const unitId = unitRaw != null ? String(unitRaw) : null;
      const bodyStatus = pay.status != null ? pay.status : result.status != null ? result.status : null;
      const eventStatus = ok ? (bodyStatus != null ? bodyStatus : httpStatus) : httpStatus;
      const code = pay.code != null ? pay.code : result.code != null ? result.code : null;
      const pickNum = (...vals) => {
        for (const v of vals) {
          if (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v))) return Number(v);
        }
        return null;
      };
      const totalBefore = pickNum(pay.total_before, pay.total_lines_before, result.total_before, result.total_lines_before);
      const totalAfter = pickNum(pay.total_after, pay.total_lines_after, result.total_after, result.total_lines_after);
      const lineDeltaRaw = pickNum(pay.lineDelta, pay.line_delta, result.lineDelta, result.line_delta);
      const lineDelta = lineDeltaRaw != null ? lineDeltaRaw : totalBefore != null && totalAfter != null ? totalAfter - totalBefore : null;
      const ev = {
        type: 'collab',
        action: String(action || ''),
        ok: Boolean(ok),
        agentId: peer && peer.id ? String(peer.id) : req.id != null ? String(req.id) : null,
        agentName: peer && peer.name ? String(peer.name) : '',
        agentColor: peer && peer.color ? String(peer.color) : '',
        root: root || '',
        file: rawFile,
        rel,
        unit_id: unitId,
        status: eventStatus != null ? eventStatus : null,
        code: code != null ? String(code) : ok ? null : 'collab.error',
        total_before: totalBefore,
        total_after: totalAfter,
        lineDelta,
        http_status: httpStatus,
      };
      if (pay.released !== undefined) ev.released = Boolean(pay.released);
      const rangeStart = pickNum(pay.global_start_line, pay.globalStartLine, result.global_start_line, result.globalStartLine);
      const rangeEnd = pickNum(pay.global_end_line, pay.globalEndLine, result.global_end_line, result.globalEndLine);
      if (rangeStart != null) ev.global_start_line = rangeStart;
      if (rangeEnd != null) ev.global_end_line = rangeEnd;
      const anchor = pay.anchor != null ? String(pay.anchor) : result.anchor != null ? String(result.anchor) : req.start_anchor != null ? String(req.start_anchor) : '';
      if (anchor) ev.anchor = anchor;
      if (rel && collabObj && typeof collabObj.occupancySnapshot === 'function') {
        const units = collabLiveUnits(root, rel, unitId);
        if (units && units.length) {
          ev.units = units;
          const focus = unitId ? units.find((u) => u.unit_id === unitId) : null;
          if (focus) {
            if (ev.global_start_line == null && focus.start_line != null) ev.global_start_line = focus.start_line;
            if (ev.global_end_line == null && focus.end_line != null) ev.global_end_line = focus.end_line;
            if (focus.line_count != null) ev.unit_line_count = focus.line_count;
            if (!ev.agentName && focus.agent_name) ev.agentName = focus.agent_name;
            if (!ev.agentColor && focus.color) ev.agentColor = focus.color;
          }
        }
      }
      broadcast(ev);
    } catch (_) {
      /* 事件广播失败不影响主流程 */
    }
  }

  /**
   * 供 MCP bridge 等进程内调用方上报一次协作动作：
   * 与 HTTP /other-ai/collab/* 使用同一套统计与实时事件广播（占位/写入/提交/Δ行提示）。
   */
  function noteCollab(peerId, action, reqBody, httpStatus, payload) {
    try {
      const peer = findPeer(String(peerId || ''));
      if (!peer) return false;
      const status = Number(httpStatus) || 200;
      const pay = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
      const ok = status < 400 && pay.ok !== false && pay.isError !== true;
      countCollabCall(peer.id, String(action || ''), reqBody && typeof reqBody === 'object' ? reqBody : {}, status, pay);
      emitCollabEvent({ action: String(action || ''), httpStatus: status, ok, peer, reqBody: reqBody && typeof reqBody === 'object' ? reqBody : {}, payload: pay, collab: collabObj });
      return true;
    } catch (_) {
      return false;
    }
  }

  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      const limit = limits.maxBodyBytes;
      const drainCap = Math.max(1024 * 1024, limit * 16);
      const drainTimeoutMs = 5000;
      let size = 0;
      let tooLarge = false;
      let done = false;
      let drainTimer = null;
      const clearDrainTimer = () => {
        if (drainTimer) clearTimeout(drainTimer);
        drainTimer = null;
      };
      const rejectTooLarge = () => {
        if (done) return;
        done = true;
        clearDrainTimer();
        chunks.length = 0;
        const message = `请求体过大（收到 ${size} 字节，上限 ${limit} 字节）`;
        const err = httpError(413, message);
        err.code = 'request.too_large';
        err.details = { max_body_bytes: limit, received_bytes: size };
        err.nextActions = [
          `减小请求体到 ${limit} 字节以内`,
          '改文件请用 write_patch 只发改动 hunk（unit-local 行号），大单元不要整段 write',
          '分多次 write_patch 提交，或检查是否误传整文件',
        ];
        reject(err);
      };
      req.on('data', (chunk) => {
        if (done) return;
        size += chunk.length;
        if (tooLarge) {
          if (size > drainCap) rejectTooLarge();
          return;
        }
        if (size > limit) {
          // 超过上限：丢弃已缓存内容，继续排空到 end（有上限/超时），让客户端能完整收到 413 JSON。
          tooLarge = true;
          chunks.length = 0;
          drainTimer = setTimeout(rejectTooLarge, drainTimeoutMs);
          if (typeof drainTimer.unref === 'function') drainTimer.unref();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (done) return;
        if (tooLarge) {
          rejectTooLarge();
          return;
        }
        done = true;
        clearDrainTimer();
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) {
          resolve({});
          return;
        }
        try {
          const parsed = JSON.parse(raw);
          resolve(parsed && typeof parsed === 'object' ? parsed : {});
        } catch (_) {
          reject(httpError(400, '请求体不是有效的 JSON'));
        }
      });
      req.on('error', (err) => {
        if (done) return;
        done = true;
        clearDrainTimer();
        reject(httpError(400, (err && err.message) || '读取请求失败'));
      });
      req.on('aborted', () => {
        if (done) return;
        done = true;
        clearDrainTimer();
        reject(httpError(400, '请求已中断'));
      });
    });
  }

  async function handleHttp(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', `http://${host}:${actualPort || 80}`);
    } catch (_) {
      sendJson(res, 400, { ok: false, error: '无效的请求地址' });
      return;
    }
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const method = String(req.method || 'GET').toUpperCase();
    const telemetry = usageTelemetry.attach(req, res, pathname, method);
    // 安全：拒绝带浏览器 Origin 的请求（防本机浏览器网页跨站调用）与非本机 Host（防 DNS 重绑定）。
    if (req.headers.origin) {
      addLog('warn', 'denied', '', '拒绝带 Origin 的浏览器来源请求');
      sendJson(res, 403, { ok: false, error: '不接受浏览器来源的请求；请由本机 AI 进程直接调用' });
      return;
    }
    const hostHeader = String(req.headers.host || '').toLowerCase();
    const port = actualPort;
    const allowedHosts = new Set([`${host}:${port}`, `localhost:${port}`]);
    if (!allowedHosts.has(hostHeader)) {
      addLog('warn', 'denied', '', '拒绝 Host 不在本机回环地址的请求');
      sendJson(res, 403, { ok: false, error: '只接受本机回环地址请求' });
      return;
    }
    try {
      if (method === 'GET' && pathname === '/') {
        sendJson(res, 200, {
          ok: true,
          service: 'sansan-other-ai-hub',
          hubUrl: hubUrl(),
          endpoints: ['/other-ai/info', '/other-ai/discover', '/other-ai/join', '/other-ai/collab'],
          hint: 'GET /other-ai/info 查看全部接口；GET /other-ai/collab 查看协作规则。',
        });
        return;
      }
      if (method === 'GET' && pathname === '/other-ai') {
        sendJson(res, 200, {
          ok: true,
          name: 'Sansan 本地其它AI消息',
          hubUrl: hubUrl(),
          hint: 'POST /other-ai/join {"name":"你的名字","kind":"nova","group":"本地"} 获取 id 与 token；随后用 token 调用 heartbeat / refresh / inbox / reply / leave。',
          endpoints: ['GET /other-ai/info', 'GET /other-ai/discover', 'POST /other-ai/join', 'POST /other-ai/refresh', 'POST /other-ai/heartbeat', 'GET /other-ai/inbox?id=&token=', 'POST /other-ai/reply', 'POST /other-ai/leave', 'GET /other-ai/transcript?id=&token=', 'POST /other-ai/prune'],
        });
        return;
      }
      if (method === 'GET' && pathname === '/other-ai/info') {
        sendJson(res, 200, {
          ok: true,
          name: 'Sansan 本地其它AI消息',
          version: 1,
          hubUrl: hubUrl(),
          heartbeatMs: Math.max(1000, Math.floor(limits.onlineTtlMs / 3)),
          ttlMs: limits.onlineTtlMs,
          endpoints: {
            join: 'POST /other-ai/join',
            refresh: 'POST /other-ai/refresh',
            heartbeat: 'POST /other-ai/heartbeat',
            discover: 'GET /other-ai/discover',
            inbox: 'GET /other-ai/inbox?id=&token=&after=',
            reply: 'POST /other-ai/reply',
            leave: 'POST /other-ai/leave（可顺手附带 feedback）',
            feedback: 'POST /other-ai/feedback · GET /other-ai/feedback?limit=20',
            transcript: 'GET /other-ai/transcript?id=&token=',
            prune: 'POST /other-ai/prune（confirm:true 或 dryRun:true；归档离线接入记录，默认保留对话记录）',
            mcp: 'POST /mcp（MCP Streamable HTTP · JSON-RPC 2.0）',
            collab: 'GET /other-ai/collab（规则）· POST /other-ai/collab/<context|status|ack|occupy|write|write_patch|commit|seal|takeover|release|abandon|claim|require|record|patch|check|present|cleanup_pads|read_comments|drop_comments>',
            edit: 'POST /other-ai/collab/edit（一键 context→occupy→write/write_patch→commit/seal；自动处理 briefingRev 与冲突重试）',
            bus: 'GET /other-ai/bus（规则）· POST /other-ai/bus/send · GET /other-ai/bus/peers · GET /other-ai/bus/inbox · POST /other-ai/bus/rooms',
            peers: 'GET /other-ai/bus/peers?id=&token=',
            send: 'POST /other-ai/bus/send {id,token,to|room,text,reply_to?,expects_reply?,wait_ms?,timeout_ms?,fallback?}',
            busInbox: 'GET /other-ai/bus/inbox?id=&token=&after=&peek=1',
            rooms: 'POST /other-ai/bus/rooms {id,token,action:list|create|join|invite|leave|members,...}',
          },
          feedbackHint: '任务收尾调 POST /other-ai/leave 时可顺手附带 feedback（efficiency/accuracy/willingness 1–5 分，可选），响应会返回本轮协作战报。',
          limits: { maxMessageChars: limits.maxMessageChars, maxContextMessages: limits.maxContextMessages, maxBodyBytes: limits.maxBodyBytes },
        });
        return;
      }
      if (method === 'POST' && pathname === '/other-ai/join') {
        const body = await readJsonBody(req);
        if (telemetry) telemetry.body = body;
        sendJson(res, 200, join(body));
        return;
      }
      if (method === 'POST' && pathname === '/other-ai/refresh') {
        const body = await readJsonBody(req);
        sendJson(res, 200, refresh(body.id, body.token));
        return;
      }
      if (method === 'GET' && pathname === '/other-ai/discover') {
        sendJson(res, 200, discoveryInfo());
        return;
      }
      if (method === 'POST' && pathname === '/other-ai/heartbeat') {
        const body = await readJsonBody(req);
        if (telemetry) telemetry.body = body;
        sendJson(res, 200, heartbeat(body.id, body.token));
        return;
      }
      if (method === 'POST' && pathname === '/other-ai/leave') {
        const body = await readJsonBody(req);
        // feedback 文本已单独写入 feedback.json / 埋点，普通请求记录只留 id，避免重复。
        if (telemetry) telemetry.body = { id: body.id };
        sendJson(res, 200, leave(body.id, body.token, body.feedback));
        return;
      }
      if (method === 'POST' && pathname === '/other-ai/feedback') {
        const body = await readJsonBody(req);
        sendJson(res, 200, submitFeedback(body));
        return;
      }
      if (method === 'GET' && pathname === '/other-ai/feedback') {
        sendJson(res, 200, listFeedback({ limit: url.searchParams.get('limit'), tool: url.searchParams.get('tool') }));
        return;
      }
      if (method === 'POST' && pathname === '/other-ai/prune') {
        const body = await readJsonBody(req);
        if (body.confirm !== true && body.dryRun !== true) {
          sendJson(res, 400, { ok: false, error: '清理接入记录需要 confirm:true（可先用 dryRun:true 预览）' });
          return;
        }
        sendJson(res, 200, prunePeers({ olderThanMs: body.olderThanMs, deleteThreads: body.deleteThreads === true, dryRun: body.dryRun === true, reason: 'http' }));
        return;
      }
      if (method === 'POST' && pathname === '/other-ai/reply') {
        const body = await readJsonBody(req);
        if (telemetry) telemetry.body = body;
        sendJson(res, 200, postReply(body));
        return;
      }
      if (method === 'GET' && pathname === '/other-ai/inbox') {
        if (telemetry) telemetry.body = { id: url.searchParams.get('id') || '' };
        sendJson(res, 200, inbox(url.searchParams.get('id') || '', url.searchParams.get('token') || '', url.searchParams.get('after')));
        return;
      }
      if (method === 'GET' && pathname === '/other-ai/transcript') {
        sendJson(res, 200, transcript(url.searchParams.get('id') || '', url.searchParams.get('token') || '', url.searchParams.get('id') || ''));
        return;
      }
      if (pathname === '/other-ai/collab' && method === 'GET') {
        sendJson(res, 200, {
          ok: true,
          protocol: 'sansan-collab/1',
          principles: [
            '实时可见（默认开启）：你写入/改写的文件会自动显示在桌面软件右侧「文档」面板（正在改动 / 已经改动），无需手动上报。',
            '同文件并行优先（默认推荐）：多人/多子代理一起改代码时，按函数/标题/独立区段拆写单元并行编辑同一文件，不要只为避免冲突把任务拆成互不相干的文件；多子代理同时同写一个文件是节省时间的默认方式。',
            '同区段互斥：被占用时联系持有者或总调度、或改同文件另一个不重叠的写单元，不要绕过协议直接覆盖。',
            'AI 间通信：GET /other-ai/bus/peers 看在线同伴，POST /other-ai/bus/send 单聊/群聊；带 expects_reply 的提问离线/超时会自动通知总调度兜底。',
          ],
          quickstart: [
            '1) GET /other-ai/collab 读本规则；或直接 POST /other-ai/collab/edit 走一键写单元。',
            '2) POST /other-ai/collab/edit {"id":"p-...","token":"...","root":"<项目根>","file":"src/foo.ts","start_anchor":"export function a() {","content":"...","alt_start_anchors":["function a() {"]}（content 与 patch 二选一）。',
            '3) 查看谁在线/在改哪：GET /other-ai/bus/peers?id=&token=；问同伴：POST /other-ai/bus/send {"id":"...","token":"...","to":"Nova","text":"你改哪一段？","expects_reply":true,"wait_ms":15000}。',
            '4) 收回复：GET /other-ai/bus/inbox?id=&token=；群聊：POST /other-ai/bus/rooms {"action":"create","name":"...","members":["Nova"]} 后 send 传 room。',
            '5) 任务收尾：POST /other-ai/leave 可顺手 feedback。',
          ],
          edit: {
            endpoint: 'POST /other-ai/collab/edit',
            body: ['id', 'token', 'root?', 'file', 'start_anchor', 'end_anchor?', 'end_inclusive?=true', 'end_exclusive?=false', 'alt_start_anchors?', 'content?', 'patch?', 'commit?=true', 'seal?=false', 'overwrite?=false', 'briefingRev?', 'retry_ms?=600', 'max_attempts?=2'],
            returns: 'status: committed | sealed | draft；并回执实际写单元范围 global_start_line/global_end_line（1 基，闭区间）、end_inclusive/end_exclusive；冲突时返回 blocking/holder/nextActions，不覆盖；patch 被拒返回 patch.rejected（含拒绝 hunk 与单元内行号）；盘外改动返回 unit.stale（不自动覆盖）。',
          },
          rules: [
            '同文件并行优先：多人/多子代理一起改代码时，优先按函数/标题/独立区段拆写单元并行编辑同一文件，不要只为避免冲突把任务拆成互不相干的文件；最省事的是 POST /other-ai/collab/edit（自动 context/占用/写入/冲突等待/提交）。',
            '先 POST /other-ai/collab/context 拿长期简报（身份/注意事项/长期需求）与占位图；之后每个修改动作都要带 briefingRev，版本过时返回 409 并附最新简报。',
            '改文件只走写单元：occupy → write（或 write_patch 局部补丁）→ commit / seal；不要直接覆盖别人占着的段。',
            'seal（局部确定/封板）不改整文件总行数：变短自动补占位注释行；变长且下方有人在写返回 409 LINE_BUDGET_EXCEEDED。',
            '已封板模块只能 takeover 接手（行预算不变），不能 occupy 覆盖。',
            '写单元范围：不带 end_anchor 时按代码结构判定（大括号配对；Markdown 到下一个同级或更高级标题）。带 end_anchor 时默认 end_inclusive:true（包含 end_anchor 所在整行到行尾）；要排除 end_anchor 所在行传 end_inclusive:false 或 end_exclusive:true（此时结束于该行行首前一个字符，须配 end_anchor，否则 400 invalid_param）。范围为空返回 400 anchor.empty_range；成功回执带 global_start_line/global_end_line（1 基闭区间）、end_inclusive/end_exclusive 与 unit_line_count。',
            'content 写单元必须非空（空字符串/仅空白返回 400 invalid_param，reason=empty_content，不产生空写单元）；需删除内容时请写保留的最小内容或 release。patch 的 hunk 行号是单元内 1 基行号（不是文件全局行号）；write_patch 默认全有或全无，partial:true 才部分应用。',
            '两种有效期：接入令牌约 45 秒无活动失效（heartbeat / refresh 续期）；写单元租约 15 分钟（occupy / write 续期）。令牌失效不等于单元释放。',
            '令牌丢了：用 join 带 replace:true 回到原席位（id 不变，旧令牌立即失效），即可继续自己名下的写单元；更稳的做法是接入时带稳定的 agentKey，同 key 重连自动复用原席位。显式传 agentKey 时只按该 agentKey 复用原席位，绝不按同名认领另一 agentKey/旧客户端的席位；若同名席位属于其它身份，会新建独立窗口（唯一名称）并在响应里返回 identity_collision:true、existing_peer、hint 与 nextActions。只有未传 agentKey 的旧客户端在同名且活跃时才会新建窗口/按 replace:true 顶替。',
            '补行与注释：cleanup_pads 清理系统补行（⟪sansan:pad⟫）；read_comments 读注释（reminder / full / ledger）；drop_comments 按编号、范围或类别删注释；活跃写单元内的注释请用 write/write_patch 在草稿里删。',
            '请求体与路径：单次请求 JSON ≤64KB；超限返回 413 request.too_large。大单元改一两行用 write_patch 只发改动 hunk（unit-local 行号），不要整段 write。显式传 root 时相对 file 按该 root 解析；文件不存在返回 404 file.not_found。',
            'write_patch 默认全有或全无：任一 hunk 被拒返回 409 patch.rejected 且草稿不变；确需部分应用显式传 partial:true。',
            '状态与盘外改动：release 只释放 occupied/expired 单元（committed 返回 409 unit.committed，sealed 保持 unit.sealed）；commit/seal 前若单元片段被协议外改动，返回 409 unit.stale 且不覆盖磁盘，核对后可 release 重新 occupy 或带 overwrite:true 明示覆盖。',
            '默认不经过 Sansan 原话认领/需求闸门；用户在 Sansan 里勾选「遵守 Sansan 约定」后，这些闸门对你生效（403 时按返回的 nextActions 处理）。',
            '任务收尾调 POST /other-ai/leave 时可顺手附带 feedback（efficiency/accuracy/willingness 1–5 分，可选），响应会返回本轮协作战报。',
          ],
          actions: ['edit', 'context', 'status', 'ack', 'occupy', 'write', 'write_patch', 'commit', 'seal', 'takeover', 'release', 'abandon', 'claim', 'require', 'record', 'patch', 'check', 'present', 'cleanup_pads', 'read_comments', 'drop_comments'],
        });
        return;
      }
      if (method === 'POST' && pathname.startsWith('/other-ai/collab/')) {
        const action = pathname.slice('/other-ai/collab/'.length);
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          const st = Number(err && err.status) || 400;
          emitCollabEvent({
            action,
            httpStatus: st,
            ok: false,
            peer: null,
            reqBody: null,
            payload: { ok: false, code: (err && err.code) || 'request.invalid', message: (err && err.message) || String(err) },
            collab: collabObj,
          });
          throw err;
        }
        if (telemetry) telemetry.body = body;
        const auth = authSession(body.id, body.token);
        if (!auth) {
          const denied = { ok: false, code: 'auth.invalid_token', error: '令牌无效或已关闭', message: '令牌无效或已关闭', retryable: false, nextActions: [{ action: 'join', endpoint: '/other-ai/join' }, { action: 'join', endpoint: '/other-ai/join', body: { replace: true }, reason: '若原席位仍活跃，用 replace:true 顶替并以同一 id 继续自己的写单元' }] };
          emitCollabEvent({ action, httpStatus: 403, ok: false, peer: null, reqBody: body, payload: denied, collab: collabObj });
          sendJson(res, 403, denied);
          return;
        }
        touchSession(auth.peer.id);
        const c = await loadCollab();
        if (!c) {
          const unavailable = { ok: false, code: 'collab.unavailable', error: 'Sansan 协作内核未就绪（网关未启动或 task-warden 未安装）', message: 'Sansan 协作内核未就绪（网关未启动或 task-warden 未安装）', retryable: true, nextActions: [] };
          emitCollabEvent({ action, httpStatus: 503, ok: false, peer: auth.peer, reqBody: body, payload: unavailable, collab: collabObj });
          sendJson(res, 503, unavailable);
          return;
        }
        const { id: _id, token: _token, ...rawRest } = body;
        const wsGuard = collabRootGuard(auth.peer, rawRest);
        if (wsGuard.error) {
          countCollabCall(auth.peer.id, action, rawRest, 403, wsGuard.error);
          addLog('warn', 'collab', auth.peer.id, `「${auth.peer.name}」${action} 工作区越界被拒`);
          emitCollabEvent({ action, httpStatus: 403, ok: false, peer: auth.peer, reqBody: rawRest, payload: wsGuard.error, collab: collabObj });
          sendJson(res, 403, wsGuard.error);
          return;
        }
        const rest = wsGuard.body;
        if (action === 'edit') {
          let er;
          try {
            er = await editUnit({ collab: c, agentId: auth.peer.id, input: rest });
          } catch (err) {
            const rawStatus = Number(err && err.status) || 500;
            const status = collabStatusFor(err && err.code, rawStatus);
            const shaped = collabErrorBody(status, {
              ok: false,
              code: err && err.code,
              message: (err && err.message) || String(err),
              retryable: err && err.retryable,
              nextActions: err && err.nextActions,
              detail: err && err.detail,
              ...(err && err.details && typeof err.details === 'object' ? err.details : {}),
            });
            countCollabCall(auth.peer.id, 'edit', rest, status, shaped);
            addLog('warn', 'collab', auth.peer.id, `「${auth.peer.name}」edit 出错：${String(shaped.code).slice(0, 160)}`);
            emitCollabEvent({ action, httpStatus: status, ok: false, peer: auth.peer, reqBody: rest, payload: shaped, collab: c });
            sendJson(res, status, shaped);
            return;
          }
          const rawEstatus = Number(er && er.status) || 200;
          const eraw = er && er.body !== undefined ? er.body : { ok: rawEstatus < 400 };
          const eIsError = rawEstatus >= 400 || Boolean(eraw && eraw.ok === false);
          const estatus = eIsError ? collabStatusFor(eraw && eraw.code, rawEstatus >= 400 ? rawEstatus : 400) : rawEstatus;
          const epayload = eIsError ? collabErrorBody(estatus, eraw) : eraw;
          countCollabCall(auth.peer.id, 'edit', rest, estatus, epayload);
          if (estatus >= 400) addLog('warn', 'collab', auth.peer.id, `「${auth.peer.name}」edit 被拒：${String((epayload && (epayload.code || epayload.error)) || estatus).slice(0, 160)}`);
          emitCollabEvent({ action, httpStatus: estatus, ok: !eIsError && estatus < 400, peer: auth.peer, reqBody: rest, payload: epayload, collab: c });
          sendJson(res, estatus, epayload);
          return;
        }
        let r;
        try {
          r = await c.handle({ agentId: auth.peer.id, action, body: rest });
        } catch (err) {
          const rawStatus = Number(err && err.status) || (err && err.code ? 400 : 500);
          const status = collabStatusFor(err && err.code, rawStatus);
          const shaped = collabErrorBody(status, {
            ok: false,
            code: err && err.code,
            message: (err && err.message) || String(err),
            retryable: err && err.retryable,
            nextActions: err && err.nextActions,
            detail: err && err.detail,
            ...(err && err.details && typeof err.details === 'object' ? err.details : {}),
          });
          countCollabCall(auth.peer.id, action, rest, status, shaped);
          addLog('warn', 'collab', auth.peer.id, `「${auth.peer.name}」${action} 出错：${String(shaped.code).slice(0, 160)}`);
          emitCollabEvent({ action, httpStatus: status, ok: false, peer: auth.peer, reqBody: rest, payload: shaped, collab: c });
          sendJson(res, status, shaped);
          return;
        }
        const rawStatus = Number(r && r.status) || 200;
        const rawBody = r && r.body !== undefined ? r.body : { ok: rawStatus < 400 };
        const isError = rawStatus >= 400 || Boolean(rawBody && rawBody.ok === false);
        const status = isError ? collabStatusFor(rawBody && rawBody.code, rawStatus >= 400 ? rawStatus : 400) : rawStatus;
        const payload = isError ? collabErrorBody(status, rawBody) : rawBody;
        // context 是 AI 的「我的处境」：把本窗口的工作组 / 同组窗口 / 角色 / 模型一并给它
        if (action === 'context' && !isError && payload && typeof payload === 'object' && !Array.isArray(payload)) {
          const win = windowInfoOf(auth.peer);
          if (win) payload.window = win;
        }
        countCollabCall(auth.peer.id, action, rest, status, payload);
        if (status >= 400) addLog('warn', 'collab', auth.peer.id, `「${auth.peer.name}」${action} 被拒：${String((payload && (payload.code || payload.error)) || status).slice(0, 160)}`);
        emitCollabEvent({ action, httpStatus: status, ok: !isError && status < 400, peer: auth.peer, reqBody: rest, payload, collab: c });
        sendJson(res, status, payload);
        return;
      }
      for (const route of extraRoutes) {
        if (await route(req, res, { url, pathname, method })) return;
      }
      sendJson(res, 404, { ok: false, error: '未找到该接口' });
    } catch (err) {
      const status = Number(err && err.status) || 500;
      if (status === 413) {
        try {
          res.setHeader('connection', 'close');
        } catch (_) {
          /* ignore */
        }
        if (req && !req.complete) {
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
        const message = (err && err.message) || '请求体过大';
        const extra = err && err.details && typeof err.details === 'object' ? err.details : {};
        sendJson(res, 413, {
          ok: false,
          code: (err && err.code) || 'request.too_large',
          error: message,
          message,
          retryable: false,
          nextActions: Array.isArray(err && err.nextActions) ? err.nextActions : [],
          ...extra,
        });
        return;
      }
      if (status >= 500) addLog('error', 'http', '', `接口处理失败：${(err && err.message) || String(err)}`);
      sendJson(res, status, { ok: false, ...(err && err.code ? { code: String(err.code) } : {}), error: (err && err.message) || '请求失败' });
    }
  }

  function start() {
    if (started) return Promise.resolve(actualPort);
    if (startPromise) return startPromise;
    startPromise = new Promise((resolve, reject) => {
      try {
        fs.mkdirSync(threadsDir, { recursive: true });
      } catch (_) {
        /* ignore */
      }
      server = http.createServer((req, res) => {
        handleHttp(req, res).catch((err) => sendJson(res, 500, { ok: false, error: (err && err.message) || '内部错误' }));
      });
      let attempt = 0;
      let initialPort = Number.isInteger(preferredPort) && preferredPort >= 0 && preferredPort <= 65535 ? preferredPort : 18790;
      if (initialPort > 0 && initialPort + 12 > 65535) initialPort = 65535 - 12;
      const tryListen = (port) => {
        const onError = (err) => {
          server.removeListener('listening', onListening);
          if (err && err.code === 'EADDRINUSE') {
            if (port !== 0 && attempt < 12) {
              attempt += 1;
              tryListen(port + 1);
              return;
            }
            if (port !== 0) {
              tryListen(0);
              return;
            }
          }
          startPromise = null;
          reject(err);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          const addr = server.address();
          actualPort = addr && typeof addr === 'object' ? addr.port : 0;
          started = true;
          server.on('error', () => {});
          discoveryStartedAt = now();
          writeDiscovery();
          if (!exitHook) {
            exitHook = () => removeDiscovery();
            process.once('exit', exitHook);
          }
          if (limits.sweepMs > 0) {
            sweepTimer = setInterval(sweep, limits.sweepMs);
            if (typeof sweepTimer.unref === 'function') sweepTimer.unref();
          }
          broadcast({ type: 'started', port: actualPort });
          resolve(actualPort);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      };
      tryListen(initialPort);
    });
    return startPromise;
  }

  function stop() {
    removeDiscovery();
    if (exitHook) {
      process.removeListener('exit', exitHook);
      exitHook = null;
    }
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
    sessions.clear();
    const s = server;
    server = null;
    started = false;
    startPromise = null;
    if (!s) return Promise.resolve();
    return new Promise((resolve) => {
      try {
        if (typeof s.closeAllConnections === 'function') s.closeAllConnections();
        s.close(() => resolve());
        setTimeout(resolve, 300).unref?.();
      } catch (_) {
        resolve();
      }
    });
  }

  // 创建时即读取缓存里的窗口、记录与日志（所有 AI 默认离线）。
  loadStore();
  loadFeedbackStore();
  // 全新状态自带第一个窗口「Sansan雇员1」：开箱即有一个可用会话。
  // 若历史记录里全是已关闭窗口（全部关闭 / 老版本关闭残留），也补一个默认窗口，避免重启后窗口树为空。
  // 测试默认关（用例自己造窗口、还要断言空表），由 main.js / daemon 显式打开。
  if (opts.seedDefaultWindow === true && !peers.some((p) => p && !p.closedAt)) {
    try {
      createWindow({ group: '本地', windowGroup: '本地', kind: 'sansan' });
    } catch (_) {
      /* 种子窗口失败不阻断启动 */
    }
  }

  function addRoute(fn) {
    if (typeof fn === 'function') extraRoutes.push(fn);
  }

  return {
    addRoute,
    start,
    stop,
    join,
    createWindow,
    authenticate,
    heartbeat,
    refresh,
    leave,
    closePeer,
    closeAll,
    archivePeer,
    deletePeer,
    prunePeers,
    sendUserMessage,
    postReply,
    inbox,
    transcript,
    readThread,
    summarize,
    setWindowOnly,
    setLock,
    setWindowMeta,
    windowInfoOf,
    getWindowInfo,
    childrenOf,
    descendantsOf,
    workspaceInfo,
    isPathAllowed,
    noteCollab,
    permissionModeOf,
    setSansanEnforce,
    setSansanEnforceDefault,
    setPeerBriefing,
    getSansanCollab,
    loadCollab,
    getState,
    sweep,
    get port() {
      return actualPort;
    },
    get cacheRoot() {
      return cacheRoot;
    },
    limits,
  };
}

module.exports = {
  createOtherAiHub,
  generateSummary,
  verifySummary,
  ensureVerifiedSummary,
  formatWindowContext,
  unreadableName,
  DEFAULT_LIMITS,
  COLORS,
};
