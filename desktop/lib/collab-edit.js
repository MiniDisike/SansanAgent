'use strict';

const DEFAULT_RETRY_MS = 600;
const DEFAULT_MAX_ATTEMPTS = 2;

const ANCHOR_RETRY_CODES = new Set([
  'anchor.not_found',
  'anchor.ambiguous',
  'anchor.not_unique',
  'occupancy.anchor_not_found',
  'occupancy.anchor_ambiguous',
]);

function cleanStr(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isStale(res) {
  const b = res && res.body ? res.body : {};
  return Number(res && res.status) === 409 && (b.code === 'briefing.stale' || (b.retryWith && b.retryWith.briefingRev != null));
}

function freshRev(res) {
  const b = res && res.body ? res.body : {};
  if (b.briefingRev != null) return b.briefingRev;
  if (b.retryWith && b.retryWith.briefingRev != null) return b.retryWith.briefingRev;
  if (b.briefing && b.briefing.rev != null) return b.briefing.rev;
  return null;
}

function okResult(res) {
  return Boolean(res && Number(res.status) < 400 && res.body && res.body.ok !== false);
}

function fail(status, code, message, extra) {
  return {
    status,
    body: Object.assign({ ok: false, code, message, error: message, retryable: false, nextActions: [] }, extra || {}),
  };
}

// 与 collab.js / other-ai-hub.js 保持同一套 HTTP 语义：并发/冲突类统一 409。
function errorStatus(code, existing) {
  const c = String(code || '');
  const cur = Number(existing);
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
  if (c && c !== 'collab.error' && c !== 'edit.failed') return 400;
  return 500;
}

function normalizeResponse(r) {
  if (!r || typeof r !== 'object') return fail(500, 'edit.invalid_response', 'collab.handle 返回无效');
  const status = Number(r.status) || 200;
  const body = r.body && typeof r.body === 'object' && !Array.isArray(r.body) ? Object.assign({}, r.body) : { ok: status < 400, value: r.body };
  return { status, body };
}

function shapeError(res, extra) {
  const b = res && res.body ? res.body : {};
  const x = extra || {};
  const code = x.code || b.code || 'edit.failed';
  const rawStatus = Number(res && res.status) >= 400 ? Number(res.status) : 400;
  const status = errorStatus(code, rawStatus);
  const out = Object.assign({}, b, x);
  if (out.ok !== false) out.ok = false;
  if (!out.code) out.code = 'edit.failed';
  if (!out.message) out.message = out.error || '编辑失败';
  if (!out.error) out.error = out.message;
  if (!Array.isArray(out.nextActions)) out.nextActions = [];
  if (out.retryable == null) out.retryable = status === 409;
  return { status, body: out };
}

function isAnchorRetryable(res) {
  const b = res && res.body ? res.body : {};
  if (ANCHOR_RETRY_CODES.has(b.code)) return true;
  if (b.code === 'invalid_param' && /start_anchor|anchor|锚点/i.test(String(b.message || ''))) return true;
  return false;
}

function blockingOf(body) {
  if (!body) return [];
  if (Array.isArray(body.blocking_units) && body.blocking_units.length) return body.blocking_units;
  if (Array.isArray(body.blocking) && body.blocking.some((x) => x && typeof x === 'object')) return body.blocking;
  if (body.holder && typeof body.holder === 'object') return [body.holder];
  if (body.detail && Array.isArray(body.detail.blocking_units)) return body.detail.blocking_units;
  if (body.detail && Array.isArray(body.detail.blocking)) return body.detail.blocking;
  if (Array.isArray(body.blocking)) return body.blocking.map((id) => (id && typeof id === 'object' ? id : { unit_id: id }));
  return [];
}

function shapeConflict(res, { agentId, anchor, file, root, input }) {
  const b = res && res.body ? res.body : {};
  const blocking = blockingOf(b);
  const first = blocking[0] || null;
  const holderAgent = first && (first.agent || first.holder || first.owner);
  const holderId = holderAgent ? String(holderAgent).replace(/^ext:/, '') : null;
  const selfConflict = Boolean(holderId && agentId && holderId === String(agentId));
  const nextActions = Array.isArray(b.nextActions) ? b.nextActions.slice() : [];
  if (selfConflict) {
    // 占用者就是自己（常见于上次失败的草稿或此前 commit:false 保留的草稿）：给出可执行的释放/重试路径，不再发消息给自己。
    if (first && first.unit_id) {
      nextActions.push({
        action: 'release_own',
        unit_id: first.unit_id,
        endpoint: 'POST /other-ai/collab/release',
        reason: '占用者是你自己的另一个写单元（可能上次失败残留）；先释放它再重试同一锚点',
      });
    }
    nextActions.push({ action: 'retry', reason: '释放自己的旧单元后重试；若旧单元是你有意保留的草稿，可继续写它并 commit/seal' });
    nextActions.push({ action: 'read_file', reason: '改占同文件中另一个不重叠的函数/标题，不要拆文件' });
  } else {
    if (holderId) {
      nextActions.push({
        action: 'ask_holder',
        tool: 'sansan_send',
        to: holderId,
        text: `你占着 ${file} 的写单元${first.unit_id ? ' ' + first.unit_id : ''}（${anchor}），我需要改这一段；能否尽快提交/释放，或告诉我该用哪个不重叠的锚点？`,
        expects_reply: true,
        wait_ms: 15000,
        reason: '同区段互斥：先和持有者协调，不要绕过协议覆盖',
      });
    }
    nextActions.push({ action: 'retry', reason: '等持有者提交/释放或租约到期后重试同一锚点' });
    nextActions.push({ action: 'read_file', reason: '改占同文件中另一个不重叠的函数/标题，不要拆文件' });
  }
  return shapeError(res, {
    code: b.code || 'occupancy.conflict',
    file,
    root: root || b.root || null,
    anchor,
    blocking,
    holder: holderId ? { id: holderId, raw: holderAgent, unit_id: first.unit_id || null, start_anchor: first.start_anchor || first.anchor || null } : null,
    self_conflict: selfConflict,
    nextActions,
    retryable: true,
  });
}

function anchorText(v) {
  // 锚点按原文精确匹配：保留多行锚点/首行缩进/内部空白，只拒绝空或纯空白。
  if (typeof v !== 'string' || !v.trim()) return '';
  return v;
}

function anchorsOf(input) {
  const out = [];
  const add = (v) => {
    const s = anchorText(v);
    if (s && !out.includes(s)) out.push(s);
  };
  add(input.start_anchor);
  if (Array.isArray(input.alt_start_anchors)) {
    for (const x of input.alt_start_anchors) {
      add(x);
      if (out.length >= 8) break;
    }
  }
  return out;
}

async function editUnit({ collab, agentId, input, sleepImpl }) {
  if (!collab || typeof collab.handle !== 'function') return fail(503, 'edit.unavailable', '协作内核不可用');
  if (!agentId) return fail(400, 'edit.agent_required', '缺少 agentId');
  const inp = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const file = cleanStr(inp.file);
  if (!file) return fail(400, 'edit.file_required', '缺少 file');
  const candidates = anchorsOf(inp);
  if (!candidates.length) return fail(400, 'edit.anchor_required', '缺少 start_anchor（字符串）');
  const contentProvided = inp.content !== undefined;
  if (contentProvided) {
    if (typeof inp.content !== 'string') {
      return fail(400, 'invalid_param', 'content 必须是字符串（当前为 ' + (Array.isArray(inp.content) ? 'array' : inp.content === null ? 'null' : typeof inp.content) + '）', {
        param: 'content',
        reason: 'invalid_type',
        nextActions: ['传完整单元文本字符串作为 content', '或改用 patch 传局部改动'],
      });
    }
    if (!inp.content.replace(/\r\n?/g, '\n').trim()) {
      return fail(400, 'edit.content_empty', 'content 不能为空字符串或仅换行/空白', {
        param: 'content',
        reason: 'empty_content',
        nextActions: ['传完整的非空单元文本作为 content', '或改用 patch 传局部改动'],
      });
    }
  }
  const hasContent = contentProvided && typeof inp.content === 'string' && inp.content.length > 0;
  const hasPatch = (typeof inp.patch === 'string' && inp.patch.trim().length > 0) || (Array.isArray(inp.patch) && inp.patch.length > 0);
  if (hasContent === hasPatch) return fail(400, 'edit.content_required', 'content 与 patch 必须且只能传一个');
  const commit = inp.commit !== false;
  const seal = inp.seal === true;
  const overwrite = inp.overwrite === true;
  const retryMs = clampInt(inp.retry_ms, 0, 5000, DEFAULT_RETRY_MS);
  const maxAttempts = clampInt(inp.max_attempts, 1, 5, DEFAULT_MAX_ATTEMPTS);
  const wait = typeof sleepImpl === 'function' ? sleepImpl : sleep;

  let root = cleanStr(inp.root) || null;
  let rev = inp.briefingRev != null && inp.briefingRev !== '' ? inp.briefingRev : null;
  let contextBody = null;

  async function rawCall(action, body) {
    const payload = Object.assign({}, body || {});
    if (root && payload.root === undefined) payload.root = root;
    if (action !== 'context' && action !== 'check' && rev != null && payload.briefingRev === undefined) payload.briefingRev = rev;
    let r;
    try {
      r = await collab.handle({ agentId, action, body: payload });
    } catch (err) {
      const code = err && err.code ? String(err.code) : 'collab.error';
      const status = errorStatus(code, Number(err && err.status) || 0);
      return { status, body: Object.assign({ ok: false, code, message: (err && err.message) || String(err), error: (err && err.message) || String(err), retryable: Boolean(err && err.retryable), nextActions: Array.isArray(err && err.nextActions) ? err.nextActions : [] }, err && err.details && typeof err.details === 'object' ? err.details : {}) };
    }
    return normalizeResponse(r);
  }

  async function fetchContext() {
    const r = await rawCall('context', root ? { root } : {});
    if (okResult(r)) {
      contextBody = r.body;
      if (r.body.root) root = r.body.root;
      const nr = freshRev(r);
      if (nr != null) rev = nr;
    }
    return r;
  }

  async function callFresh(action, body) {
    let r = await rawCall(action, body);
    if (!isStale(r)) return r;
    const refreshed = await fetchContext();
    if (!okResult(refreshed)) return refreshed;
    const payload = Object.assign({}, body || {});
    if (rev != null) payload.briefingRev = rev;
    r = await rawCall(action, payload);
    return r;
  }

  async function releaseUnit(unitId) {
    if (!unitId) return false;
    try {
      const r = await callFresh('release', { unit_id: unitId });
      return okResult(r);
    } catch (_) {
      return false;
    }
  }

  const initialCtx = await rawCall('context', root ? { root } : {});
  if (!okResult(initialCtx)) return shapeError(initialCtx);
  contextBody = initialCtx.body;
  if (initialCtx.body.root) root = initialCtx.body.root;
  if (rev == null) rev = freshRev(initialCtx);

  let occ = null;
  let unitId = null;
  let usedAnchor = null;
  let anchorFailure = null;
  for (const anchor of candidates) {
    let stopCandidates = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const body = { file, start_anchor: anchor };
      if (inp.end_anchor !== undefined && inp.end_anchor !== null) body.end_anchor = inp.end_anchor;
      if (inp.end_inclusive !== undefined && inp.end_inclusive !== null) body.end_inclusive = inp.end_inclusive;
      if (inp.end_exclusive !== undefined && inp.end_exclusive !== null) body.end_exclusive = inp.end_exclusive;
      if (inp.lease_ms !== undefined && inp.lease_ms !== null) body.lease_ms = inp.lease_ms;
      const r = await callFresh('occupy', body);
      if (okResult(r)) {
        const uid = r.body.unit_id || r.body.unitId || (r.body.unit && r.body.unit.unit_id) || null;
        if (uid) {
          occ = r;
          unitId = uid;
          usedAnchor = anchor;
          break;
        }
        anchorFailure = shapeError(r, { code: 'edit.occupy_no_unit', file, anchor });
        stopCandidates = true;
        break;
      }
      const b = r.body || {};
      if (b.code === 'occupancy.conflict' || Array.isArray(b.blocking) || b.code === 'unit.sealed' || b.code === 'merge.locked') {
        if (b.code === 'occupancy.conflict' && attempt < maxAttempts && retryMs > 0) {
          await wait(retryMs);
          continue;
        }
        return shapeConflict(r, { agentId, anchor, file, root, input: inp });
      }
      if (isAnchorRetryable(r)) {
        anchorFailure = shapeError(r, { file, anchor: anchor });
        break;
      }
      return shapeError(r, { file, anchor });
    }
    if (unitId || stopCandidates) break;
  }
  if (!unitId) {
    if (anchorFailure) {
      anchorFailure.body.nextActions = Array.isArray(anchorFailure.body.nextActions) ? anchorFailure.body.nextActions.slice() : [];
      anchorFailure.body.nextActions.push({ action: 'read_file', reason: '核对文件里准确且唯一的锚点后重试；可传 alt_start_anchors 给备选写法' });
      return anchorFailure;
    }
    return fail(400, 'edit.occupy_failed', '占用写单元失败');
  }

  const occBody = occ.body || {};
  const rangeFields = {
    global_start_line: occBody.global_start_line != null ? occBody.global_start_line : null,
    global_end_line: occBody.global_end_line != null ? occBody.global_end_line : null,
    end_inclusive: occBody.end_inclusive !== false,
    end_exclusive: occBody.end_exclusive === true,
  };

  const writeAction = hasContent ? 'write' : 'write_patch';
  const writeBody = hasContent ? { unit_id: unitId, content: inp.content } : { unit_id: unitId, patch: inp.patch };
  if (!hasContent && inp.partial === true) writeBody.partial = true;
  const wr = await callFresh(writeAction, writeBody);
  const wb = wr.body || {};
  const rejectedCount = Number(wb.rejected) || (Array.isArray(wb.rejected_hunks) ? wb.rejected_hunks.length : 0);
  const noApply = !hasContent && okResult(wr) && rejectedCount === 0 && wb.applied != null && Number(wb.applied) === 0;
  const writeOk = okResult(wr) && rejectedCount === 0 && wb.code !== 'patch.rejected' && !noApply;
  if (!writeOk) {
    const released = await releaseUnit(unitId);
    let shaped;
    if (!hasContent && (wb.code === 'patch.rejected' || rejectedCount > 0 || noApply)) {
      shaped = shapeError(wr, {
        status: Number(wr.status) >= 400 ? Number(wr.status) : 409,
        code: noApply && wb.code !== 'patch.rejected' ? 'patch.not_applied' : 'patch.rejected',
        file,
        root,
        unit_id: unitId,
        ...rangeFields,
        applied: wb.applied,
        rejected: rejectedCount || wb.rejected,
        rejected_hunks: wb.rejected_hunks || wb.hunks || [],
        released,
        retryable: true,
      });
    } else {
      shaped = shapeError(wr, { file, root, unit_id: unitId, ...rangeFields, released });
    }
    if (Array.isArray(shaped.body.nextActions)) shaped.body.nextActions = shaped.body.nextActions.slice();
    shaped.body.nextActions.push({ action: hasContent ? 'retry' : 'write_patch', reason: '草稿未提交；按最新文件调整补丁/内容后重试整段编辑' });
    return shaped;
  }

  if (!commit) {
    return {
      status: 200,
      body: Object.assign({
        ok: true,
        action: 'edit',
        status: 'draft',
        file,
        root,
        unit_id: unitId,
        anchor: usedAnchor,
        unit_line_count: occBody.unit_line_count != null ? occBody.unit_line_count : null,
        write: { applied: wb.applied != null ? wb.applied : null, rejected: rejectedCount },
      }, rangeFields, {
        nextActions: [{ action: seal ? 'seal' : 'commit', unit_id: unitId, reason: '草稿已写好，尚未落盘' }],
      }),
    };
  }

  const finishAction = seal ? 'seal' : 'commit';
  const finishBody = { unit_id: unitId };
  if (overwrite) finishBody.overwrite = true;
  const cr = await callFresh(finishAction, finishBody);
  if (!okResult(cr)) {
    const cb = cr.body || {};
    const failCode = String(cb.code || '');
    // 本次 edit 新建的草稿单元在 commit/seal 失败后必须释放，否则会挡住自己的重试并让补行永不 GC。
    // 例外：unit.stale 保留草稿供核对/overwrite（既有 E8 契约）；已提交/已封板/非本人单元不误释放。
    const keepDraft =
      failCode === 'unit.stale' ||
      failCode === 'unit.committed' ||
      failCode === 'unit.sealed' ||
      failCode === 'unit.not_owner';
    let released = false;
    if (!keepDraft) released = await releaseUnit(unitId);
    const out = shapeError(cr, {
      file,
      root,
      unit_id: unitId,
      anchor: usedAnchor,
      ...rangeFields,
      released,
      write: { applied: wb.applied != null ? wb.applied : null, rejected: rejectedCount },
    });
    if (Array.isArray(out.body.nextActions)) out.body.nextActions = out.body.nextActions.slice();
    else out.body.nextActions = [];
    if (released) {
      let reason = '草稿单元已释放（released:true），未落盘；按错误提示调整后重新调用 /other-ai/collab/edit';
      if (failCode === 'LINE_BUDGET_EXCEEDED' || failCode === 'line.budget') {
        reason = '草稿单元已释放（released:true），未落盘；把内容精简到预算行数以内，或等下方单元提交/释放后重新调用 edit';
      } else if (failCode === 'line.pad_unsupported' || failCode === 'LINE_PAD_UNSUPPORTED') {
        reason = '草稿单元已释放（released:true），未落盘；该文件格式不能插入补行占位注释，请把内容调整为恰好原单元行数后重试';
      }
      out.body.nextActions.push({ action: 'retry', reason });
    } else if (failCode === 'unit.stale') {
      out.body.nextActions.push({ action: 'inspect', unit_id: unitId, reason: '写单元仍保留草稿；核对冲突后重试 commit/seal，或 release 后重新 occupy（不要直接改盘覆盖）' });
    } else if (failCode === 'unit.committed' || failCode === 'unit.sealed') {
      out.body.nextActions.push({ action: 'occupy', reason: '该单元已提交或封板，不再自动释放；继续修改请重新 occupy，已封板模块用 takeover 接手' });
    } else if (out.status === 409) {
      out.body.nextActions.push({ action: 'release', unit_id: unitId, reason: '草稿单元未能自动释放；手动 release 后重新 occupy（不要直接改盘覆盖）' });
    }
    return out;
  }
  const finalBody = cr.body || {};
  return {
    status: 200,
    body: Object.assign({
      ok: true,
      action: 'edit',
      status: seal ? 'sealed' : 'committed',
      file,
      root,
      unit_id: unitId,
      anchor: usedAnchor,
      unit_line_count: occBody.unit_line_count != null ? occBody.unit_line_count : null,
      write: { applied: wb.applied != null ? wb.applied : null, rejected: rejectedCount },
      content_rev: finalBody.content_rev != null ? finalBody.content_rev : wb.content_rev,
      file_rev: finalBody.file_rev,
      total_before: finalBody.total_before,
      total_after: finalBody.total_after,
    }, rangeFields, {
      result: finalBody,
      nextActions: Array.isArray(finalBody.nextActions) ? finalBody.nextActions : [],
    }),
  };
}

module.exports = { editUnit };
