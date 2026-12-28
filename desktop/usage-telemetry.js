'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const FILE_NAME = 'usage-telemetry.jsonl';
const MAX_BYTES = 20 * 1024 * 1024;
const HEARTBEAT_SUMMARY_EVERY = 50;
const madeDirs = new Set();
const heartbeatAgg = new Map();

function isoLocal(d) {
  const t = new Date(d.getTime() + 8 * 3600 * 1000);
  return t.toISOString().replace('Z', '+08:00');
}

function logDirs() {
  const dirs = [];
  dirs.push(process.env.SANSAN_TELEMETRY_DIR ? path.resolve(process.env.SANSAN_TELEMETRY_DIR) : path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Sansan', 'logs'));
  // 默认只写用户数据目录；开发机镜像必须由 SANSAN_TELEMETRY_MIRROR 显式指定。
  if (process.env.SANSAN_TELEMETRY_MIRROR) dirs.push(path.resolve(process.env.SANSAN_TELEMETRY_MIRROR));
  return dirs;
}

function appendLine(line) {
  for (const dir of logDirs()) {
    try {
      if (!madeDirs.has(dir)) {
        fs.mkdirSync(dir, { recursive: true });
        madeDirs.add(dir);
      }
      const file = path.join(dir, FILE_NAME);
      try {
        if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, file + '.1');
      } catch (_) {}
      fs.appendFileSync(file, line + '\n', 'utf8');
    } catch (_) {}
  }
}

function clip(v, n) {
  if (v === undefined || v === null) return null;
  let s;
  if (typeof v === 'string') s = v;
  else { try { s = JSON.stringify(v); } catch (_) { s = String(v); } }
  return s.length > n ? s.slice(0, n) : s;
}

function str(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function write(rec) {
  try { appendLine(JSON.stringify(rec)); } catch (_) {}
}

function record(input) {
  try {
    const i = input || {};
    const pathname = String(i.path || '');
    const body = i.body && typeof i.body === 'object' ? i.body : {};
    const resp = i.response && typeof i.response === 'object' ? i.response : {};
    const status = Number(i.status) || 0;
    const isProject = pathname.startsWith('/sansan/project');
    const action = pathname.startsWith('/other-ai/collab/')
      ? pathname.slice('/other-ai/collab/'.length)
      : (pathname.replace(/^\/(other-ai|sansan)\//, '') || pathname);
    const ok = status > 0 && status < 400 && resp.ok !== false;
    const agentId = (!isProject && str(body.id)) || str(resp.id) || (resp.peer && str(resp.peer.id)) || null;
    const agentName = (!isProject && str(body.name)) || (resp.peer && str(resp.peer.name)) || null;
    const errCode = ok ? null : (resp.code || null);
    const errMsg = ok ? null : (resp.message || (typeof resp.error === 'string' ? resp.error : null) || null);
    const project = str(body.root) || str(resp.root) || (isProject && str(body.id)) || (resp.currentId ? String(resp.currentId) : null) || (isProject && resp.current && str(resp.current.id)) || null;
    const rec = {
      ts: isoLocal(new Date()),
      source: i.source || 'hub',
      kind: action === 'heartbeat' ? 'heartbeat' : 'request',
      method: i.method || null,
      path: pathname,
      action,
      agent: agentId || agentName ? { id: agentId, name: agentName } : null,
      project,
      file: str(body.file) || str(resp.file) || null,
      unit_id: str(body.unit_id) || str(body.unitId) || str(resp.unit_id) || null,
      status,
      ok,
      duration_ms: Math.round((Number(i.duration_ms) || 0) * 10) / 10,
      error_code: errCode ? clip(errCode, 80) : null,
      error_msg: errMsg ? clip(errMsg, 200) : null,
      padded: resp.padded !== undefined ? resp.padded : null,
      conflict: status === 409,
    };
    if (rec.kind === 'heartbeat' && ok) {
      const key = agentId || 'anon';
      const agg = heartbeatAgg.get(key) || { count: 0, total: 0, max: 0 };
      agg.count += 1;
      agg.total += rec.duration_ms;
      agg.max = Math.max(agg.max, rec.duration_ms);
      heartbeatAgg.set(key, agg);
      if (agg.count >= HEARTBEAT_SUMMARY_EVERY) {
        heartbeatAgg.delete(key);
        write({ ...rec, kind: 'heartbeat_summary', count: agg.count, duration_ms: Math.round((agg.total / agg.count) * 10) / 10, max_duration_ms: agg.max });
      }
      return;
    }
    write(rec);
  } catch (_) {}
}

function shouldTrack(pathname) {
  const p = String(pathname || '');
  return p === '/other-ai' || p.startsWith('/other-ai/') || p === '/sansan/project' || p.startsWith('/sansan/project/');
}

function attach(req, res, pathname, method) {
  try {
    if (!shouldTrack(pathname)) return null;
    const t0 = process.hrtime.bigint();
    const ctx = { body: null, response: null, done: false };
    const origEnd = res.end;
    res.end = function (chunk, ...rest) {
      try {
        if (chunk !== undefined && chunk !== null && ctx.response === null) {
          const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : typeof chunk === 'string' ? chunk : '';
          if (text && text.length < 262144 && text.trim().startsWith('{')) ctx.response = JSON.parse(text);
        }
      } catch (_) {}
      return origEnd.call(this, chunk, ...rest);
    };
    const finish = () => {
      if (ctx.done) return;
      ctx.done = true;
      const duration_ms = Number(process.hrtime.bigint() - t0) / 1e6;
      record({ source: String(pathname).startsWith('/sansan/') ? 'gateway' : 'hub', method, path: pathname, body: ctx.body, response: ctx.response, status: res.statusCode, duration_ms });
    };
    res.once('finish', finish);
    res.once('close', finish);
    return ctx;
  } catch (_) {
    return null;
  }
}

/**
 * 记录 AI 收尾评价（leave 顺手评价或 POST /other-ai/feedback 单独提交）。
 * 目录与 record() 相同：SANSAN_TELEMETRY_DIR 优先，默认用户数据目录，因此测试隔离自动生效。
 */
function recordFeedback(input) {
  try {
    const i = input || {};
    const receipt = i.receipt && typeof i.receipt === 'object' ? i.receipt : null;
    const score = (v) => (Number.isInteger(v) && v >= 1 && v <= 5 ? v : null);
    write({
      ts: isoLocal(new Date()),
      source: 'hub',
      kind: 'feedback',
      path: i.path === '/other-ai/leave' ? '/other-ai/leave' : '/other-ai/feedback',
      via: i.via === 'leave' ? 'leave' : 'direct',
      agent: i.agent && typeof i.agent === 'object' ? { id: str(i.agent.id), name: str(i.agent.name) } : null,
      toolName: str(i.toolName),
      windowName: str(i.windowName),
      efficiency: score(i.efficiency),
      accuracy: score(i.accuracy),
      willingness: score(i.willingness),
      highlights: Array.isArray(i.highlights) ? i.highlights.filter((x) => typeof x === 'string').slice(0, 5).map((x) => clip(x, 200)) : [],
      friction: clip(i.friction || null, 500),
      note: clip(i.note || null, 500),
      receipt: receipt
        ? {
            commits: Number(receipt.commits) || 0,
            seals: Number(receipt.seals) || 0,
            writes: Number(receipt.writes) || 0,
            filesTouched: Number(receipt.filesTouched) || 0,
            conflicts: Number(receipt.conflicts) || 0,
            durationMs: Number(receipt.durationMs) || 0,
          }
        : null,
    });
  } catch (_) {
    /* 埋点失败不影响主流程 */
  }
}

module.exports = { attach, record, shouldTrack, recordFeedback };
