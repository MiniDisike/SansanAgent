import fs from "node:fs";
import path from "node:path";
import { Kernel } from "./kernel.js";
import { Profiles } from "./profiles.js";
import { interlock, gateHit } from "./interlock.js";
import { reconcile, presentGate, renderReport } from "./reconcile.js";
import { findQuote } from "./voice.js";
import { atomicWrite } from "./journal.js";
import { Denied, normPath, clip, isInside } from "./util.js";

const DEFAULT_CFG = { defaultEnforce: false, agents: {} };

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function rolesProjectRoot(stateDir) {
  const base = process.env.OPENCLAW_STATE_DIR ? path.resolve(process.env.OPENCLAW_STATE_DIR) : path.dirname(path.resolve(stateDir));
  const st = readJson(path.join(base, "sansan-roles", "projects.json"));
  const cur = st && Array.isArray(st.projects) ? st.projects.find((p) => p.id === st.currentId) : null;
  return cur && cur.path ? path.resolve(cur.path) : null;
}

// 并发/冲突类错误统一映射为 409；未识别且没有机器码的异常按 500，不能一律 400。
function collabErrorStatus(code, existing) {
  const c = typeof code === "string" ? code : "";
  const cur = Number(existing);
  const hasCurrent = Number.isFinite(cur) && cur >= 400 && cur <= 599;
  if (c === "unit.not_found" || c === "file.not_found") return 404;
  if (c === "occupancy.map_corrupt") return 500;
  if (c === "occupancy.lock_timeout") return 409;
  if (c === "collab.unavailable" || c === "occupancy.unavailable") return 503;
  if (c === "gate.file") return 403;
  if (
    c.startsWith("occupancy.") ||
    c.startsWith("unit.") ||
    c.startsWith("line.") ||
    c.startsWith("LINE_") ||
    c.startsWith("merge.") ||
    c === "UNITS_ACTIVE" ||
    c === "briefing.stale" ||
    c === "comments.stale"
  ) return 409;
  if (c.startsWith("patch.") && c !== "patch.cmd") return 409;
  if (hasCurrent) return cur;
  if (c && c !== "collab.error") return 400;
  return 500;
}

function occupancyDefaultActions(code) {
  if (code === "occupancy.map_corrupt") {
    return [
      "占位图 map.json 损坏：先保留现场并备份/修复或重建 map.json 后再重试",
      "修复前不要继续写入，以免并发冲突保护失效",
      "检查占位目录 map.json 与可用的 .bak 备份",
    ];
  }
  return [
    "稍后重试该操作",
    "检查占位目录下是否有残留的 .lock 文件，确认没有进程持有时再清理重试",
  ];
}

/** 给 occupancy 抛出的异常补机器码/状态/重试建议；其它错误也统一 status 映射。 */
function enrichCollabError(err, occupancyContext = false) {
  const out = err && (typeof err === "object" || typeof err === "function") ? err : new Error(String(err));
  let msg = out.message || String(out);
  let code = typeof out.code === "string" && out.code ? out.code : null;
  let occupancyLike = Boolean(code && code.startsWith("occupancy."));
  if (!code) {
    if (out.name === "SyntaxError" || /Expected property name|Unexpected token|Unexpected end of JSON|JSON at position/i.test(msg)) {
      code = "occupancy.map_corrupt";
      occupancyLike = true;
    } else if (/lock timeout/i.test(msg) && (occupancyContext || /occupancy|map\.json/i.test(msg))) {
      code = "occupancy.lock_timeout";
      occupancyLike = true;
    }
  }
  if (code && out.code !== code) {
    try { out.code = code; } catch { /* ignore readonly */ }
  }
  const status = collabErrorStatus(code || out.code, out.status);
  try { out.status = status; } catch { /* ignore readonly */ }
  if (occupancyLike) {
    if (code === "occupancy.map_corrupt" && out.name === "SyntaxError" && !/占位图/.test(msg)) {
      msg = "占位图 map.json 损坏，无法解析：" + msg;
      try { out.message = msg; } catch { /* ignore readonly */ }
    }
    if (out.retryable == null) out.retryable = code !== "occupancy.map_corrupt";
    if (!Array.isArray(out.nextActions) || !out.nextActions.length) out.nextActions = occupancyDefaultActions(code);
    out.occupancy_error = {
      code: code || "occupancy.error",
      status,
      message: msg,
      retryable: Boolean(out.retryable),
      nextActions: Array.isArray(out.nextActions) ? out.nextActions.slice() : [],
    };
  }
  return out;
}

function scopedOccupancyFromSnapshot(snapshot, root) {
  if (!snapshot) return null;
  const index = snapshot.index || {};
  const out = {};
  for (const [key, unit] of Object.entries(index)) {
    if (!unit || !unit.file || isInside(unit.file, root)) out[key] = unit;
  }
  return out;
}

/** 占位图只返回当前工程根内的单元，避免把别的工程的行号混进 context；失败必须显式抛出。 */
function scopedOccupancy(occupancy, root) {
  if (!occupancy || typeof occupancy.snapshot !== "function") return null;
  let snapshot;
  try {
    snapshot = occupancy.snapshot({ gcRoot: root });
  } catch (err) {
    throw enrichCollabError(err, true);
  }
  return scopedOccupancyFromSnapshot(snapshot, root);
}

function resolveRootInfo(stateDir, body, resolveRoot) {
  const requestRoot = body && typeof body.root === "string" && body.root.trim() ? body.root.trim() : null;
  const rolesRoot = rolesProjectRoot(stateDir);
  const envRoot = process.env.SANSAN_WORKSPACE_DIR && process.env.SANSAN_WORKSPACE_DIR.trim() ? process.env.SANSAN_WORKSPACE_DIR.trim() : null;
  let root;
  let rootSource;
  if (requestRoot) {
    root = path.resolve(requestRoot);
    rootSource = "request";
  } else if (rolesRoot) {
    root = rolesRoot;
    rootSource = "roles";
  } else if (envRoot) {
    root = path.resolve(envRoot);
    rootSource = "env";
  } else {
    root = path.resolve(resolveRoot(body));
    rootSource = "resolver";
  }
  if (rootSource === "request" || rootSource === "env") {
    let isDir = false;
    try {
      isDir = fs.statSync(root).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      throw Object.assign(new Error("工程根不存在或不是目录：" + root), { code: "root.not_found", status: 400, retryable: false, nextActions: ["确认 root 路径存在且是目录，或先在 Sansan 界面选择项目"] });
    }
  }
  const rootMismatch =
    requestRoot && rolesRoot && normPath(requestRoot) !== normPath(rolesRoot)
      ? { code: "root.mismatch", message: "请求 root 与 roles 当前项目不一致：已按请求 root 执行", requested: path.resolve(requestRoot), rolesProject: rolesRoot }
      : null;
  return { root, rootSource, rootMismatch };
}

function failureBody(err) {
  if (err instanceof Denied) {
    return {
      ok: false, code: err.code, message: err.message, error: err.message, reasons: err.reasons,
      retryable: err.retryable ?? false, nextActions: err.nextActions || [], briefingRev: null,
    };
  }
  const message = err?.message || String(err);
  const body = {
    ok: false, code: err?.code || "collab.error", message, error: message,
    retryable: err?.retryable ?? false, nextActions: err?.nextActions || [], briefingRev: null,
  };
  if (err?.details !== undefined) {
    if (err.details && typeof err.details === "object") {
      for (const [k, v] of Object.entries(err.details)) if (!(k in body)) body[k] = v;
    }
    body.details = err.details;
  }
  if (err?.detail !== undefined) body.detail = err.detail;
  return body;
}

function fail(status, code, message, extra = {}) {
  return { status, body: { ok: false, code, message, error: message, retryable: false, nextActions: [], briefingRev: null, ...extra } };
}

function anchorError(code, message, details, retryable) {
  return {
    status: 400,
    body: {
      ok: false, code, message, error: message, retryable,
      nextActions: code === "anchor.ambiguous"
        ? ["在 claim 里加 occurrence 指定第几处", "或改用 {vid,start,end} 显式偏移"]
        : ["核对原话全文后改用逐字引文", "或改用 {vid,start,end} 显式偏移"],
      ...details,
    },
  };
}

function normalizeClaim(k, input) {
  const it = { ...(input || {}) };
  const v = it.vid != null ? k.state().voices.get(String(it.vid)) : null;
  if (!v) return { claim: it };
  const text = v.text;
  const hasStart = it.start !== undefined && it.start !== null;
  const hasEnd = it.end !== undefined && it.end !== null;
  if (hasStart || hasEnd) {
    const start = Number(it.start);
    const end = Number(it.end);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > text.length || start >= end) {
      return { error: anchorError("anchor.not_found", "偏移越界：" + v.vid + " 长度 " + text.length + "，收到 start=" + it.start + " end=" + it.end, { vid: v.vid, start: it.start ?? null, end: it.end ?? null, textLength: text.length }, false) };
    }
    const quote = text.slice(start, end);
    it.quote = quote;
    const hits = findQuote(text, quote);
    const idx = hits.findIndex((h) => h.start === start && h.end === end);
    if (idx >= 0) it.occurrence = idx;
    return { claim: it };
  }
  if (it.quote != null && String(it.quote).trim()) {
    const hits = findQuote(text, it.quote);
    if (!hits.length) {
      return { error: anchorError("anchor.not_found", "引文在原话 " + v.vid + " 中逐字找不到：「" + clip(it.quote, 40) + "」", { vid: v.vid, quote: it.quote, text }, false) };
    }
    if (it.occurrence != null) {
      const pick = hits[Number(it.occurrence)];
      if (!pick) return { error: anchorError("anchor.not_found", "occurrence 超出范围（共 " + hits.length + " 处）", { vid: v.vid, quote: it.quote, occurrences: hits.length }, true) };
      return { claim: it };
    }
    if (hits.length > 1) {
      return {
        error: anchorError("anchor.ambiguous", "引文在原话 " + v.vid + " 中出现 " + hits.length + " 次：加 occurrence 或改用 {vid,start,end}", {
          vid: v.vid, quote: it.quote, candidates: hits.map((h) => ({ start: h.start, end: h.end, text: text.slice(h.start, h.end) })),
        }, true),
      };
    }
  }
  return { claim: it };
}

function structuredSummary(k) {
  const st = k.state();
  const voices = [];
  for (const vid of st.voiceOrder) {
    const v = st.voices.get(vid);
    if (!v || v.source === "legacy") continue;
    const cov = k.voiceStatus(v);
    voices.push({
      vid, text: v.text, gaps: cov.gaps, settled: cov.settled,
      claims: k.claimsFor(vid).map((c) => ({ cid: c.cid, kind: c.kind, start: c.start, end: c.end, quote: c.quote, ref: c.ref || null, why: c.why || "", by: c.by || null })),
    });
  }
  const requirements = [...st.reqs.values()].map((q) => ({ rid: q.rid, title: q.title, state: q.state, version: q.version }));
  return {
    voices,
    requirements,
    counts: { voices: voices.length, settled: voices.filter((v) => v.settled).length, unsettled: voices.filter((v) => !v.settled).length, requirements: requirements.length },
  };
}

function nextActionsFor({ k, root, actorKey, al, mode, occupancy, occupancySnapshot }) {
  const out = [];
  const chat = mode === "chat";
  const st = k.state();
  if (!al.pack.empty && !al.ok) out.push({ action: "ack", reason: "长期简报有更新（最新 " + al.pack.rev + "）" + (chat ? "；对话模式不拦" : "，先读再确认") });
  const un = k.unsettled({ sessionKey: actorKey });
  if (un.length) out.push({ action: "claim", reason: "有 " + un.length + " 条未结清原话" + (chat ? "（对话模式不拦，可顺手认领）" : "") });
  const reqs = [...st.reqs.values()];
  const drafts = reqs.filter((q) => q.state === "draft");
  const active = reqs.filter((q) => !["satisfied", "withdrawn", "waived"].includes(q.state));
  const captured = [...st.voices.values()].filter((v) => v.source !== "legacy").length;
  if (drafts.length) out.push({ action: "require", reason: drafts.map((q) => q.rid).join("、") + " 还是草稿：补齐后用 require cmd=amend 冻结" });
  else if (!reqs.length && captured) out.push({ action: "require", reason: "已有 " + captured + " 条用户原话但还没有需求：require 立项（带 quotes 自动认领）" });
  let units = {};
  if (occupancySnapshot && occupancySnapshot.units) {
    units = occupancySnapshot.units;
  } else if (occupancy && typeof occupancy.snapshot === "function") {
    // 不能把占位图读取失败吞成“没有人在写”；显式抛出交给 context/status 错误响应。
    try {
      units = occupancy.snapshot().units || {};
    } catch (err) {
      throw enrichCollabError(err, true);
    }
  }
  const mine = Object.values(units).filter((u) => u.agent === actorKey && u.status === "occupied" && (!u.file || !root || isInside(u.file, root)));
  if (occupancy && !mine.length) out.push({ action: "occupy", reason: "当前没有你的写单元：occupy 占位后开始改文件" });
  if (reqs.length && !active.length && !un.length) {
    const rep = reconcile(k);
    if (!rep.blocking.length) out.push({ action: "present", reason: "对账单无阻断且需求都已收口：present 交付" });
  }
  if (!out.length) out.push({ action: "none", reason: "当前没有需要处理的动作" });
  return out;
}

export function collabConfigPath(stateDir) {
  return path.join(stateDir, "collab.json");
}

export function loadCollabConfig(stateDir) {
  const f = collabConfigPath(stateDir);
  if (!fs.existsSync(f)) return { ...DEFAULT_CFG, agents: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(f, "utf8"));
    return { defaultEnforce: !!raw.defaultEnforce, agents: raw.agents && typeof raw.agents === "object" ? { ...raw.agents } : {} };
  } catch {
    return { ...DEFAULT_CFG, agents: {} };
  }
}

export function isEnforced(stateDir, agentId) {
  const cfg = loadCollabConfig(stateDir);
  if (agentId && Object.prototype.hasOwnProperty.call(cfg.agents, agentId)) return !!cfg.agents[agentId];
  return !!cfg.defaultEnforce;
}

/** 只有用户（桌面端/操作台）能改开关；改完落盘，下一次请求立即生效（热切换）。 */
export function setEnforce(stateDir, { agentId = null, enforce, defaultEnforce }, actor) {
  if (!actor || actor.kind !== "human") throw new Denied("collab.human_only", "外部 AI 约束开关只能由用户在 Sansan 里勾选或取消");
  const cfg = loadCollabConfig(stateDir);
  if (defaultEnforce !== undefined) cfg.defaultEnforce = !!defaultEnforce;
  if (agentId != null) {
    if (enforce === null) delete cfg.agents[agentId];
    else cfg.agents[agentId] = !!enforce;
  }
  atomicWrite(collabConfigPath(stateDir), JSON.stringify(cfg, null, 2));
  return cfg;
}



export function createCollab({ stateDir, resolveRoot, occupancy, pluginRoots = [], rosterText = () => "", forms = null }) {
  const formsNow = () => {
    try {
      return forms && typeof forms.current === "function" ? forms.current() : null;
    } catch {
      return null;
    }
  };
  if (!stateDir) throw new Error("collab: stateDir 必填");
  if (!resolveRoot) throw new Error("collab: resolveRoot 必填");
  const kernels = new Map();
  const profilesMap = new Map();

  function ctxFor(body = {}) {
    const info = resolveRootInfo(stateDir, body, resolveRoot);
    const root = info.root;
    let k = kernels.get(root);
    if (!k) {
      k = new Kernel({ root, stateDir });
      kernels.set(root, k);
    }
    let p = profilesMap.get(root);
    if (!p) {
      p = new Profiles({ stateDir, root });
      profilesMap.set(root, p);
    }
    return { ...info, k, p };
  }

  const actorKeyOf = (agentId) => "ext:" + String(agentId || "unknown");

  /** 外部 AI 发来用户原话（由 other-ai-hub.js 的 sendUserMessage 宿主自动调，不暴露给外部 AI 自造） */
  function captureExternalVoice({ agentId, text, root, messageId }) {
    const { k } = ctxFor({ root });
    return k.captureVoice({ sessionKey: actorKeyOf(agentId), messageId, text, source: "host:other-ai-hub" }, { kind: "host", id: "other-ai-hub" });
  }

  

  async function handle({ agentId, action, body = {} }) {
    if (!agentId) return fail(400, "collab.agent", "缺少 agentId");
    let ctx;
    try {
      ctx = ctxFor(body);
    } catch (err) {
      return { status: err?.status || 400, body: failureBody(err) };
    }
    const { root, rootSource, rootMismatch, k, p } = ctx;
    const actorKey = actorKeyOf(agentId);
    const enforced = isEnforced(stateDir, agentId);
    const actor = { kind: "model", sessionKey: actorKey, external: true };
    const roster = rosterText ? rosterText() : "";
    const packNow = () => p.pack(actorKey, { kernel: k, roster, forms: formsNow() });

    function staleResponse(pk, why) {
      const message = why + "。请先阅读 briefing，再带 briefingRev=\"" + pk.rev + "\" 重试。";
      return {
        status: 409,
        body: {
          ok: false, code: "briefing.stale", message, error: message,
          retryable: true, retryWith: { briefingRev: pk.rev }, briefingRev: pk.rev,
          nextActions: ["阅读简报后带 briefingRev 重试"],
          briefing: { rev: pk.rev, digest: pk.digest, empty: pk.empty, text: pk.text, identity: pk.identity, notes: pk.notes, standing: pk.standing, reqs: pk.reqs, changes: pk.changes },
        },
      };
    }

    async function dispatch() {
      const pack = packNow();

      if (action === "context") {
        const al = p.aligned(actorKey, { kernel: k, roster, forms: formsNow() });
        const mode = k.mode();
        let snapshot = null;
        let scoped = null;
        if (occupancy && typeof occupancy.snapshot === "function") {
          try {
            snapshot = occupancy.snapshot({ gcRoot: root });
          } catch (err) {
            throw enrichCollabError(err, true);
          }
          scoped = scopedOccupancyFromSnapshot(snapshot, root);
        }
        const nextActions = nextActionsFor({ k, root, actorKey, al, mode, occupancy, occupancySnapshot: snapshot });
        if (!pack.empty) p.ack(actorKey, { rev: pack.rev, digest: pack.digest, via: "collab:context" });
        return {
          status: 200,
          body: {
            ok: true, agentId, actorKey, root, rootSource, rootMismatch: rootMismatch || null, mode, policyMode: mode, effectiveMode: enforced ? mode : "parallel", enforced,
            briefing: { rev: pack.rev, digest: pack.digest, empty: pack.empty, text: pack.text, identity: pack.identity, notes: pack.notes, standing: pack.standing, reqs: pack.reqs, changes: pack.changes },
            occupancy: scoped,
            reconcile: enforced ? reconcile(k) : null,
            nextActions,
          },
        };
      }

      if (action === "status") {
        const al = p.aligned(actorKey, { kernel: k, roster, forms: formsNow() });
        if (occupancy && typeof occupancy.snapshot === "function") {
          try {
            scopedOccupancy(occupancy, root);
          } catch (err) {
            throw enrichCollabError(err, true);
          }
        }
        return { status: 200, body: { ok: true, agentId, actorKey, root, enforced, briefingAligned: al.ok, briefingRev: al.pack.rev, delivered: al.delivered || null } };
      }

      if (action === "ack") {
        if (body.rev && body.rev !== pack.rev) return staleResponse(pack, "你确认的是 " + body.rev + "，当前已是 " + pack.rev);
        const d = p.ack(actorKey, { rev: pack.rev, digest: pack.digest, via: "collab:ack" });
        return { status: 200, body: { ok: true, rev: pack.rev, digest: pack.digest, delivered: d || null } };
      }

      // 2) 写操作前：长期简报版本对齐（无论是否开启 Sansan 约束闸门，身份/注意事项/长期需求都必须对齐）
      const READ_ONLY = new Set(["check"]);
      if (!READ_ONLY.has(action)) {
        const al = p.aligned(actorKey, { kernel: k, roster, forms: formsNow() });
        const clientRev = body.briefingRev;
        const revMismatch = !al.pack.empty && (!al.ok || (clientRev != null && clientRev !== al.pack.rev));
        if (revMismatch) {
          p.ack(actorKey, { rev: al.pack.rev, digest: al.pack.digest, via: "collab:409" });
          return staleResponse(al.pack, "长期身份/注意事项/需求简报已更新（你上次拿到 " + (clientRev || al.delivered?.rev || "无") + "，最新 " + al.pack.rev + "）");
        }
      }

      // 3) 并行文档 / 写单元动作（默认放行，但仍守：闸文件、合流工位锁、写单元互斥、封板行数守恒）
      const checkParallelAndGate = (toolName, filePath) => {
        const abs = filePath ? (path.isAbsolute(filePath) ? path.normalize(filePath) : path.resolve(root, filePath)) : null;
        if (abs) {
          const g = gateHit(k, abs, pluginRoots);
          if (g) return fail(403, "gate.file", "闸文件不可写：" + g, { enforced });
          const lock = k.readMergeLock();
          if (lock && lock.until > Date.now() && (lock.files || []).map(normPath).includes(normPath(abs))) {
            return fail(409, "merge.locked", "文件正在被工单 " + lock.wid + " 合流/验证，稍后重试", { enforced, retryable: true });
          }
        }
        // 只有勾选了「遵守 Sansan 约定」（enforced=true）才过完整的原话认领/策略总闸
        if (enforced) {
          const blk = interlock(k, { toolName, params: body, paths: abs ? [abs] : [], sessionKey: actorKey, pluginRoots, profiles: p, actorKey, roster, forms: formsNow() });
          if (blk) {
            const out = { ok: false, code: blk.code, message: blk.blockReason, error: blk.blockReason, enforced: true, retryable: blk.code === "briefing.stale", nextActions: [] };
            if (blk.code === "briefing.stale") {
              const pk = packNow();
              out.retryable = true;
              out.retryWith = { briefingRev: pk.rev };
              out.briefingRev = pk.rev;
              out.nextActions = ["阅读简报后带 briefingRev 重试"];
              out.briefing = { rev: pk.rev, digest: pk.digest, empty: pk.empty, text: pk.text, identity: pk.identity, notes: pk.notes, standing: pk.standing, reqs: pk.reqs, changes: pk.changes };
            }
            return { status: 403, body: out };
          }
        }
        return null;
      };

      if (action === "occupy") {
        if (!occupancy) return fail(501, "occupancy.unavailable", "occupancy 未挂载");
        const abs = occupancy.resolveFile(body.file, root, { explicitRoot: rootSource === "request" });
        const blk = checkParallelAndGate("occupy", abs);
        if (blk) return blk;
        const sa = body.start_anchor !== undefined ? body.start_anchor : body.startAnchor;
        const ea = body.end_anchor !== undefined ? body.end_anchor : body.endAnchor;
        if (typeof sa !== "string" || !sa.trim()) return fail(400, "invalid_param", "start_anchor 必须是非空字符串（当前为 " + (sa === undefined || sa === null ? String(sa) : Array.isArray(sa) ? "array" : typeof sa) + "）", { param: "start_anchor", nextActions: ["把 start_anchor 作为单个字符串传入，例如文件中唯一的一行文本"] });
        if (ea !== undefined && ea !== null && typeof ea !== "string") return fail(400, "invalid_param", "end_anchor 若提供必须是字符串（当前为 " + (Array.isArray(ea) ? "array" : typeof ea) + "）", { param: "end_anchor", nextActions: ["把 end_anchor 作为单个字符串传入，或去掉 end_anchor"] });
        const endInclusiveRaw = body.end_inclusive !== undefined ? body.end_inclusive : body.endInclusive;
        const endExclusiveRaw = body.end_exclusive !== undefined ? body.end_exclusive : body.endExclusive;
        if (endInclusiveRaw !== undefined && endInclusiveRaw !== null && typeof endInclusiveRaw !== "boolean") {
          return fail(400, "invalid_param", "end_inclusive 必须是布尔值（当前为 " + (Array.isArray(endInclusiveRaw) ? "array" : typeof endInclusiveRaw) + "）", { param: "end_inclusive", nextActions: ["end_inclusive 传 true（默认，包含 end_anchor 整行）或 false（不包含 end_anchor 所在行）"] });
        }
        if (endExclusiveRaw !== undefined && endExclusiveRaw !== null && typeof endExclusiveRaw !== "boolean") {
          return fail(400, "invalid_param", "end_exclusive 必须是布尔值（当前为 " + (Array.isArray(endExclusiveRaw) ? "array" : typeof endExclusiveRaw) + "）", { param: "end_exclusive", nextActions: ["end_exclusive 传 true（不包含 end_anchor 所在行）或 false（默认，包含整行）"] });
        }
        if (endInclusiveRaw != null && endExclusiveRaw != null && endInclusiveRaw === endExclusiveRaw) {
          return fail(400, "invalid_param", "end_inclusive 与 end_exclusive 冲突：两者语义相反（end_inclusive:true 等价于 end_exclusive:false）", {
            param: "end_inclusive/end_exclusive",
            end_inclusive: endInclusiveRaw,
            end_exclusive: endExclusiveRaw,
            nextActions: ["只传一个：end_inclusive:false 或 end_exclusive:true 表示不包含 end_anchor 所在行", "或改成一致语义：end_inclusive:true + end_exclusive:false"],
          });
        }
        const endExclusive = endExclusiveRaw != null ? endExclusiveRaw === true : endInclusiveRaw === false;
        if (endExclusive && !ea) {
          return fail(400, "invalid_param", "exclusive 结束位置需要同时提供 end_anchor（end_inclusive:false / end_exclusive:true 只对 end_anchor 生效）", {
            param: "end_anchor",
            reason: "end_anchor_required",
            nextActions: ["同时传 end_anchor", "或去掉 end_inclusive:false / end_exclusive:true，按默认范围规则结束"],
          });
        }
        const r = occupancy.occupy({
          agent: actorKey,
          file: abs,
          startAnchor: sa,
          endAnchor: ea,
          endInclusive: endInclusiveRaw == null ? undefined : endInclusiveRaw === true,
          endExclusive: endExclusiveRaw == null ? undefined : endExclusiveRaw === true,
          leaseMs: body.lease_ms,
          workspaceDir: root,
          explicitRoot: rootSource === "request",
        });
        return { status: 200, body: { ok: true, enforced, ...r } };
      }

      if (action === "write") {
        if (!occupancy) return fail(501, "occupancy.unavailable", "occupancy 未挂载");
        const unit = occupancy.snapshot().units?.[body.unit_id || body.unitId];
        const blk = checkParallelAndGate("write_unit", unit?.file);
        if (blk) return blk;
        const r = occupancy.writeUnit({ agent: actorKey, unitId: body.unit_id || body.unitId, content: body.content });
        return { status: 200, body: { ok: true, enforced, ...r } };
      }

      if (action === "write_patch") {
        if (!occupancy) return fail(501, "occupancy.unavailable", "occupancy 未挂载");
        const unit = occupancy.snapshot().units?.[body.unit_id || body.unitId];
        const blk = checkParallelAndGate("write_unit", unit?.file);
        if (blk) return blk;
        const r = occupancy.writePatch({ agent: actorKey, unitId: body.unit_id || body.unitId, patch: body.patch, partial: body.partial === true });
        return { status: 200, body: { ok: true, enforced, ...r } };
      }

      if (action === "commit") {
        if (!occupancy) return fail(501, "occupancy.unavailable", "occupancy 未挂载");
        const unit = occupancy.snapshot().units?.[body.unit_id || body.unitId];
        const blk = checkParallelAndGate("commit_unit", unit?.file);
        if (blk) return blk;
        const r = occupancy.commitUnit({ agent: actorKey, unitId: body.unit_id || body.unitId, conserve: body.conserve, overwrite: body.overwrite === true });
        return { status: 200, body: { ok: true, enforced, ...r } };
      }

      if (action === "seal") {
        if (!occupancy) return fail(501, "occupancy.unavailable", "occupancy 未挂载");
        const unit = occupancy.snapshot().units?.[body.unit_id || body.unitId];
        const blk = checkParallelAndGate("seal_unit", unit?.file);
        if (blk) return blk;
        const r = occupancy.sealUnit({ agent: actorKey, unitId: body.unit_id || body.unitId, handoverTo: body.handover_to || body.handoverTo, note: body.note, overwrite: body.overwrite === true });
        return { status: 200, body: { ok: true, enforced, ...r } };
      }

      if (action === "takeover") {
        if (!occupancy) return fail(501, "occupancy.unavailable", "occupancy 未挂载");
        const unit = occupancy.snapshot().units?.[body.unit_id || body.unitId];
        const blk = checkParallelAndGate("takeover_unit", unit?.file);
        if (blk) return blk;
        const r = occupancy.takeoverUnit({ agent: actorKey, unitId: body.unit_id || body.unitId, leaseMs: body.lease_ms });
        return { status: 200, body: { ok: true, enforced, ...r } };
      }

      if (action === "cleanup_pads") {
        if (!occupancy) return fail(501, "occupancy.unavailable", "occupancy 未挂载");
        if (typeof occupancy.cleanupPads !== "function") return fail(501, "occupancy.cleanup_unavailable", "occupancy 版本不支持 cleanup_pads");
        const abs = occupancy.resolveFile(body.file, root, { explicitRoot: rootSource === "request" });
        const blk = checkParallelAndGate("cleanup_pads", abs);
        if (blk) return blk;
        const r = occupancy.cleanupPads({ file: abs, workspaceDir: root, explicitRoot: rootSource === "request" });
        return { status: 200, body: { ok: true, enforced, ...r } };
      }

      if (action === "read_comments") {
        if (!occupancy) return fail(501, "occupancy.unavailable", "occupancy 未挂载");
        if (typeof occupancy.readComments !== "function") return fail(501, "occupancy.read_comments_unavailable", "occupancy 版本不支持 read_comments");
        const abs = occupancy.resolveFile(body.file, root, { explicitRoot: rootSource === "request" });
        const r = occupancy.readComments({ file: abs, mode: body.mode, workspaceDir: root, explicitRoot: rootSource === "request" });
        return { status: 200, body: { ok: true, enforced, ...r } };
      }

      if (action === "drop_comments") {
        if (!occupancy) return fail(501, "occupancy.unavailable", "occupancy 未挂载");
        if (typeof occupancy.dropComments !== "function") return fail(501, "occupancy.drop_comments_unavailable", "occupancy 版本不支持 drop_comments");
        const abs = occupancy.resolveFile(body.file, root, { explicitRoot: rootSource === "request" });
        const blk = checkParallelAndGate("drop_comments", abs);
        if (blk) return blk;
        const r = occupancy.dropComments({
          agent: actorKey,
          file: abs,
          commentIds: body.comment_ids !== undefined ? body.comment_ids : body.commentIds,
          ranges: body.ranges,
          kinds: body.kinds,
          commentsRev: body.commentsRev !== undefined ? body.commentsRev : body.comments_rev,
          ledger: body.ledger,
          workspaceDir: root,
          explicitRoot: rootSource === "request",
        });
        return { status: 200, body: { ok: true, enforced, ...r } };
      }

      // 4) Sansan 工序内核动作（无论开关状态，外部 AI 主动想走认领/立项/工单/对账都可以调）
      if (action === "release" || action === "abandon") {
        if (!occupancy) return fail(501, "occupancy.unavailable", "occupancy 未挂载");
        if (typeof occupancy.releaseUnit !== "function") return fail(501, "occupancy.release_unavailable", "occupancy 版本不支持 release");
        const unitId = body.unit_id || body.unitId;
        if (typeof unitId !== "string" || !unitId.trim()) return fail(400, "invalid_param", "unit_id 必须是非空字符串", { param: "unit_id" });
        const r = occupancy.releaseUnit({ agent: actorKey, unitId });
        return { status: 200, body: { ok: true, enforced, ...r } };
      }

      if (action === "claim") {
        const raw = body.claims || body;
        const normalized = [];
        for (const it of Array.isArray(raw) ? raw : [raw]) {
          const r = normalizeClaim(k, it);
          if (r.error) return r.error;
          normalized.push(r.claim);
        }
        const out = k.claim(normalized, actor);
        return { status: 200, body: { ...out, resolved: (out.claims || []).map((c) => ({ vid: c.vid, start: c.start, end: c.end })) } };
      }
      if (action === "require") return { status: 200, body: body.cmd === "amend" ? k.amend(body, actor) : k.propose(body, actor) };
      if (action === "record") return { status: 200, body: k.record(body, actor) };
      if (action === "check") {
        const report = reconcile(k);
        return { status: 200, body: { ok: true, enforced, report, text: renderReport(report), ...structuredSummary(k) } };
      }
      if (action === "present") {
        const g = presentGate(k, { summary: body.summary || "", extras: body.extras || [] });
        return { status: g.ok || !enforced ? 200 : 409, body: { ...g, enforced } };
      }
      if (action === "patch") {
        const cmd = body.cmd;
        if (cmd === "begin") return { status: 200, body: k.begin(body, actor) };
        if (cmd === "submit") return { status: 200, body: k.submit(body, actor) };
        if (cmd === "diff") return { status: 200, body: k.diff(body) };
        if (cmd === "verify") return { status: 200, body: await k.verify(body, actor) };
        if (cmd === "apply") return { status: 200, body: k.apply(body, actor) };
        if (cmd === "rollback") return { status: 200, body: k.rollback(body, actor) };
        if (cmd === "abandon") return { status: 200, body: k.abandon(body, actor) };
        return fail(400, "patch.cmd", "未知 patch cmd：" + cmd);
      }

      return fail(400, "collab.action", "未知 collab action：" + action);
    }

    let res;
    try {
      res = await dispatch();
    } catch (err) {
      const norm = enrichCollabError(err, action === "context" || action === "status");
      res = { status: norm?.status || 400, body: failureBody(norm) };
      if (norm?.occupancy_error) res.body.occupancy_error = norm.occupancy_error;
    }
    try {
      res.body.briefingRev = packNow().rev;
    } catch {
      res.body.briefingRev = p.delivered(actorKey)?.rev ?? null;
    }
    if (res && res.body && typeof res.body === "object" && res.body.root === undefined) res.body.root = root;
    return res;
  }

  return {
    handle,
    captureExternalVoice,
    isEnforced: (agentId) => isEnforced(stateDir, agentId),
    setEnforce: (opts, actor) => setEnforce(stateDir, opts, actor),
    config: () => loadCollabConfig(stateDir),
    profiles: (root) => ctxFor({ root }).p,
    kernel: (root) => ctxFor({ root }).k,
    rootFor: (body = {}) => resolveRootInfo(stateDir, body && typeof body === "object" ? body : {}, resolveRoot).root,
    occupancySnapshot: (root) => {
      if (!occupancy || typeof occupancy.snapshot !== "function") return null;
      try {
        const info = resolveRootInfo(stateDir, { root }, resolveRoot);
        const snap = occupancy.snapshot({ gcRoot: info.root });
        const units = {};
        for (const [id, unit] of Object.entries(snap.units || {})) {
          if (!unit || !unit.file || !isInside(unit.file, info.root)) continue;
          if (!["occupied", "committed", "sealed"].includes(unit.status)) continue;
          units[id] = unit;
        }
        return { root: info.root, units };
      } catch {
        return null;
      }
    },
  };
}
