// task-warden 适配层：OpenClaw 钩子/工具 ⇄ 工序内核。纯函数 + 少量状态，不依赖插件 SDK，可直接单测。
// 原则：宿主采集事实（原话、文件、工具调用），内核折叠状态，守卫函数裁决，模型只能提案。
// 写入/交付类动作 fail-closed：内核出异常就拦，不放行。
import fs from "node:fs";
import path from "node:path";
import { Kernel, defaultStateDir } from "./kernel/kernel.js";
import { interlock } from "./kernel/interlock.js";
import { reconcile, presentGate, renderReport, contextCard } from "./kernel/reconcile.js";
import { userTextFromEvent, assistantTextFrom } from "./kernel/voice.js";
import { Profiles } from "./kernel/profiles.js";
import { Denied } from "./kernel/util.js";
import { MUTATING_TOOLS } from "./kernel/policy.js";
import { mutateDebtReason, snapshotHandover, writeHandover, markDirty, handoverPath } from "./handover.js";

const HOST = { kind: "host", id: "openclaw-gateway" };
const OPERATOR = { kind: "human", sessionKey: "operator", id: "sansan-desktop" };

export function createAdapter({ stateDir = defaultStateDir(), pluginRoots = [], occupancyMapFile = null, roster = null, forms = null, log = () => {} } = {}) {
  const kernels = new Map();
  const profiles = new Map();
  let lastRoot = null;

  function rootOf(input) {
    const cand = (typeof input === "string" ? input : input?.root || input?.workspaceDir) || process.env.SANSAN_WORKSPACE_DIR || lastRoot;
    if (!cand) throw new Denied("root.unknown", "不知道当前工程根：调用方必须给 workspaceDir/root（不再用写死的 /agent/sand 路径）");
    // 工程根 = 宿主给的 workspaceDir 本身，不向上猜（向上猜会把 G:\SansanAgent 仓库当工程根、把账本写进公共仓库）
    const dir = path.resolve(cand);
    if (typeof input !== "string") lastRoot = dir;
    return dir;
  }

  function kernelOf(input) {
    const root = rootOf(input);
    let k = kernels.get(root);
    if (!k) {
      k = new Kernel({ root, stateDir });
      kernels.set(root, k);
    }
    return k;
  }

  function profilesOf(input) {
    const root = rootOf(input);
    let p = profiles.get(root);
    if (!p) {
      p = new Profiles({ stateDir, root });
      profiles.set(root, p);
    }
    return p;
  }

  function rosterLine(sessionKey) {
    try {
      if (!roster) return "";
      const w = roster.bySession?.(sessionKey);
      if (!w) return "";
      return "窗口：" + w.serial + " " + (w.label || "") + " 角色=[" + (w.roles || []).join(",") + "]";
    } catch {
      return "";
    }
  }

  /** roles 常设表单 → { hash, text }；拿不到就 null（不影响其它简报内容） */
  function formsOf() {
    try {
      return forms && typeof forms.current === "function" ? forms.current() : null;
    } catch {
      return null;
    }
  }

  function unitFile(unitId) {
    try {
      const f = occupancyMapFile || path.join(process.env.OPENCLAW_STATE_DIR || path.join(process.env.HOME || process.env.USERPROFILE || ".", ".openclaw"), "occupancy", "map.json");
      if (!unitId || !fs.existsSync(f)) return null;
      return JSON.parse(fs.readFileSync(f, "utf8")).units?.[unitId]?.file || null;
    } catch {
      return null;
    }
  }

  function pathsOf(toolName, params = {}, derivedPaths = [], root) {
    const out = [];
    const add = (p) => {
      if (typeof p === "string" && p.trim()) out.push(path.isAbsolute(p) ? path.normalize(p) : path.resolve(root, p));
    };
    for (const key of ["path", "file", "file_path", "filePath", "target"]) add(params[key]);
    if (Array.isArray(params.paths)) params.paths.forEach(add);
    if (Array.isArray(derivedPaths)) derivedPaths.forEach(add);
    if (typeof params.patch === "string" || typeof params.input === "string") {
      const body = String(params.patch || params.input);
      for (const m of body.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) add(m[1].trim());
    }
    if (["commit_unit", "seal_unit", "write_unit", "takeover_unit"].includes(toolName)) add(unitFile(params.unit_id || params.unitId));
    return [...new Set(out)];
  }

  // ───────── before_tool_call：总闸（fail-closed） ─────────
  function beforeTool(event, ctx = {}) {
    const toolName = event.toolName;
    if (!MUTATING_TOOLS.has(toolName)) return null;
    try {
      const k = kernelOf(ctx);
      const sessionKey = ctx.sessionKey || (ctx.agentId ? "agent:" + ctx.agentId : null);
      const paths = pathsOf(toolName, event.params || {}, event.derivedPaths, k.root);
      const r = interlock(k, { toolName, params: event.params || {}, paths, sessionKey, pluginRoots, profiles: profilesOf(ctx), roster: rosterLine(sessionKey), forms: formsOf() });
      return r ? { block: true, blockReason: r.blockReason, code: r.code } : null;
    } catch (err) {
      log("before_tool_call 异常（fail-closed）：" + (err?.message || err));
      return { block: true, code: "kernel.error", blockReason: "【内核异常，已按 fail-closed 拦截写入】" + (err?.message || err) + "——只读工具不受影响；请把这条报给用户" };
    }
  }

  function afterTool(event, ctx = {}) {
    try {
      if (event.isError || !MUTATING_TOOLS.has(event.toolName)) return;
      if (event.toolName === "exec" || event.toolName === "occupy" || event.toolName === "write_unit") return;
      const k = kernelOf(ctx);
      for (const p of pathsOf(event.toolName, event.params || {}, event.derivedPaths, k.root)) markDirty(k.root, p);
    } catch (err) {
      log("after_tool_call: " + (err?.message || err));
    }
  }

  // ───────── before_prompt_build：宿主捕获原话 + 状态卡 + 长期简报 ─────────
  function beforePrompt(event = {}, ctx = {}) {
    const k = kernelOf(ctx);
    const chat = k.policy().mode === "chat";
    const sessionKey = ctx.sessionKey || "agent:main:main";
    const out = [];
    const isUser = ctx.trigger != null ? ctx.trigger === "user" : event.currentUserMessage != null;
    if (isUser && !chat) {
      const text = userTextFromEvent(event);
      if (text) {
        try {
          k.captureVoice({ sessionKey, messageId: event.currentUserMessageId, text, assistantText: assistantTextFrom(event.messages || []) }, HOST);
        } catch (err) {
          out.push("【原话捕获失败】" + (err?.message || err) + "（本轮落盘类动作会被内核拦截，直到账本恢复）");
        }
      }
    }
    const p = profilesOf(ctx);
    const pack = p.pack(sessionKey, { kernel: k, roster: rosterLine(sessionKey), forms: formsOf() });
    if (!pack.empty) {
      const d = p.delivered(sessionKey);
      if (!d || d.rev !== pack.rev || d.digest !== pack.digest) {
        out.push(pack.text);
        p.ack(sessionKey, { rev: pack.rev, digest: pack.digest, via: "before_prompt_build" });
      } else {
        const id = pack.identity;
        out.push("【Sansan 长期简报 rev " + pack.rev + " 已对齐】" + (id.name || id.role ? "你是：" + [id.name, id.role].filter(Boolean).join(" / ") + "；" : "") + "长期需求 " + pack.standing.length + " 条、注意事项 " + pack.notes.length + " 条（全文：warden_brief）");
      }
    }
    if (!chat) out.push(contextCard(k, sessionKey));
    const debt = mutateDebtReason(k.root);
    if (debt) out.push("【交接待写】本工程改过文件还没写交接（不拦开发，交付 present 前必须写）：warden_handover --note \"…\"");
    return { appendContext: out.filter(Boolean).join("\n\n") };
  }

  function onSessionStart(event = {}, ctx = {}) {
    const key = ctx.sessionKey || event.sessionKey;
    if (!key) return;
    try {
      profilesOf(ctx).reset(key, "session_start");
    } catch (err) {
      log("session_start: " + err.message);
    }
  }

  function onCompaction(event = {}, ctx = {}) {
    const key = ctx.sessionKey || event.sessionKey;
    try {
      const p = profilesOf(ctx);
      if (key) p.reset(key, "after_compaction");
      else for (const ak of p.state().deliveries.keys()) if (!ak.startsWith("ext:")) p.reset(ak, "after_compaction(all)");
    } catch (err) {
      log("after_compaction: " + err.message);
    }
  }

  // ───────── 模型工具 ─────────
  const modelActor = (ctx) => ({ kind: "model", sessionKey: ctx.sessionKey || (ctx.agentId ? "agent:" + ctx.agentId : "agent:main:main") });
  const list = (v) => (Array.isArray(v) ? v : v == null || v === "" ? [] : String(v).split(/[,，;；\s]+/).filter(Boolean));

  const tools = {
    warden_check: (_p, ctx) => {
      const k = kernelOf(ctx);
      const rep = reconcile(k);
      return { ok: rep.blocking.length === 0, text: renderReport(rep), report: rep };
    },
    warden_claim: (p, ctx) => kernelOf(ctx).claim(Array.isArray(p.claims) ? p.claims : [p], modelActor(ctx)),
    warden_require: (p, ctx) => {
      const k = kernelOf(ctx);
      if (p.cmd === "amend") return k.amend({ rid: p.rid, changes: p.changes || {}, basis: p.basis, basisQuote: p.basisQuote }, modelActor(ctx));
      return k.propose({ rid: p.rid, title: p.title, quotes: p.quotes || [], must: p.must, mustNot: p.mustNot, items: p.items, acceptance: p.acceptance }, modelActor(ctx));
    },
    warden_record: (p, ctx) => kernelOf(ctx).record({ ...p, rid: p.rid || p.req }, modelActor(ctx)),
    verify_run: (p, ctx) => kernelOf(ctx).verifyRun({ checkId: p.check || p.checkId, files: list(p.files) }, modelActor(ctx)),
    warden_review: (p, ctx) => kernelOf(ctx).review({ wid: p.wid, verdict: p.verdict, findings: p.findings, hunks: list(p.hunks), role: p.role }, modelActor(ctx)),
    patch_pipeline: async (p, ctx) => {
      const k = kernelOf(ctx);
      const a = modelActor(ctx);
      const wid = p.wid || p.id;
      switch (p.cmd) {
        case "begin":
          return k.begin({ wid, files: list(p.files), rids: list(p.rids || p.req) }, a);
        case "submit":
        case "dispatch":
          return k.submit({ wid }, a);
        case "diff":
          return k.diff({ wid });
        case "verify":
          return k.verify({ wid }, a);
        case "apply":
          return k.apply({ wid }, a);
        case "rollback":
          return k.rollback({ wid, why: p.why }, a);
        case "abandon":
          return k.abandon({ wid, why: p.why }, a);
        case "status":
        default: {
          const st = k.state();
          return { ok: true, work: [...st.work.values()].map((w) => ({ wid: w.wid, state: w.state, files: w.files.map((f) => f.path), rids: w.rids })), lock: k.readMergeLock() };
        }
      }
    },
    warden_present: (p, ctx) => {
      const k = kernelOf(ctx);
      const g = presentGate(k, { summary: p.summary || "", extras: p.extras || [] });
      const debt = mutateDebtReason(k.root);
      if (debt) g.reasons.push(debt);
      if (g.reasons.length) throw new Denied("present.denied", g.reasons, ["warden_check", "warden_handover", "warden_record"]);
      return { ok: true, presented: p.summary, report: renderReport(g.report) };
    },
    warden_handover: (p, ctx) => {
      const r = writeHandover(kernelOf(ctx).root, p.note);
      if (!r.ok) throw new Denied("handover.empty", r.error);
      return r;
    },
    warden_brief: (_p, ctx) => {
      const k = kernelOf(ctx);
      const sk = modelActor(ctx).sessionKey;
      const pr = profilesOf(ctx);
      const pack = pr.pack(sk, { kernel: k, roster: rosterLine(sk), forms: formsOf() });
      if (!pack.empty) pr.ack(sk, { rev: pack.rev, digest: pack.digest, via: "warden_brief" });
      return { ok: true, rev: pack.rev, text: pack.text };
    },
    warden_voice: () => {
      throw new Denied("voice.host-only", "warden_voice 已停用：用户原话由宿主在 before_prompt_build 自动逐字捕获，模型不能写原话（防止自造需求/洗白归属）。");
    },
  };

  const PIPELINE_ONLY = new Set(["warden_claim", "warden_require", "warden_record", "verify_run", "warden_review", "patch_pipeline", "warden_present"]);

  async function runTool(name, params, ctx) {
    const fn = tools[name];
    if (!fn) throw new Error("unknown tool " + name);
    if (PIPELINE_ONLY.has(name) && kernelOf(ctx).policy().mode === "chat") {
      throw new Denied("mode.chat", "当前是普通对话模式（chat）：" + name + " 只在九月项目团流水线模式可用。要恢复工序约束，请让人类在桌面端把模式切回「流水线」（warden.mode.set）。");
    }
    return fn(params || {}, ctx || {});
  }

  // ───────── 操作台（人类）方法：只经 Gateway operator scope / 桌面端 IPC ─────────
  const operator = {
    "warden.status": (p) => {
      const k = kernelOf(p);
      return { report: reconcile(k), handover: snapshotHandover(k.root), card: contextCard(k, p.sessionKey || "") };
    },
    "warden.mode.get": (p) => ({ mode: kernelOf(p).mode() }),
    "warden.mode.set": (p) => kernelOf(p).setMode(p.mode, OPERATOR),
    "warden.voice.ingest": (p) => kernelOf(p).captureVoice({ sessionKey: p.sessionKey || "operator", text: p.text, messageId: p.messageId, source: "human:operator" }, OPERATOR),
    "warden.watermark.reset": (p) => kernelOf(p).resetWatermark(OPERATOR),
    "warden.hunks.decide": (p) => kernelOf(p).decideHunk({ wid: p.wid, file: p.file, hunk: p.hunk, decision: p.decision }, OPERATOR),
    "warden.waive": (p) => kernelOf(p).waive({ rid: p.rid, why: p.why }, OPERATOR),
    "warden.signoff": (p) => kernelOf(p).signoff({ rid: p.rid, note: p.note }, OPERATOR),
    "warden.checks.confirm": (p) => kernelOf(p).confirmChecks(OPERATOR),
    "warden.wo.release": (p) => kernelOf(p).release({ wid: p.wid, note: p.note }, OPERATOR),
    "sansan.profiles.get": (p) => {
      const pr = profilesOf(p);
      const st = pr.state();
      return { profileRev: st.profileRev, profiles: [...st.profiles.values()], notes: [...st.notes.values()], standing: [...st.standing.values()], deliveries: Object.fromEntries(st.deliveries), changes: st.changes.slice(-30) };
    },
    "sansan.profiles.set": (p) => profilesOf(p).setProfile(p, OPERATOR),
    "sansan.profiles.remove": (p) => profilesOf(p).removeProfile(p, OPERATOR),
    "sansan.profiles.note": (p) => profilesOf(p).upsertNote(p, OPERATOR),
    "sansan.profiles.standing": (p) => profilesOf(p).upsertStanding(p, OPERATOR),
    "sansan.profiles.preview": (p) => profilesOf(p).pack(p.target || p.actorKey, { kernel: kernelOf(p) }),
  };

  return { beforeTool, afterTool, beforePrompt, onSessionStart, onCompaction, runTool, tools, operator, kernelOf, profilesOf, rootOf, pathsOf, OPERATOR, handoverPath };
}
