// Sansan 工序内核门面：宿主捕获事实 → 内核归约状态 → 守卫判定 → 模型只能提议。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Journal } from "./journal.js";
import { fold, isOpenWo, hunkKey } from "./state.js";
import { RequirementMachine, WorkOrderMachine } from "./fsm.js";
import { coverage, findQuote, aiSpans, voiceSha } from "./voice.js";
import { makeHunks, applyHunks, renderHunk } from "./merge.js";
import { loadChecks, runArgv, runSyntax } from "./runner.js";
import { loadPolicy, setPolicyMode, MODES } from "./policy.js";
import { Denied, sha256, canonical, readText, atomicWrite, ensureDir, isInside, fileSha, clip, KERNEL_VERSION, isSignificant } from "./util.js";

export const CLAIM_KINDS = ["需求", "非要求", "已答过", "撤回", "采纳AI提案", "待定"];
const NEG = /(不要|不许|不能|不准|不得|禁止|别|勿|不|没有|没|无|非|只|仅)/u;

export function defaultStateDir() {
  const base = process.env.SANSAN_KERNEL_STATE || path.join(process.env.OPENCLAW_STATE_DIR || path.join(process.env.HOME || process.env.USERPROFILE || ".", ".openclaw"), "task-warden");
  return base;
}

const copyName = (rel) => crypto.createHash("sha256").update(rel).digest("hex").slice(0, 8) + "__" + path.basename(rel);

function asList(v) {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  return String(v ?? "").split(/[；;、,，|\n]/).map((s) => s.trim()).filter(Boolean);
}

export class Kernel {
  constructor({ root, stateDir = defaultStateDir(), now = () => new Date() } = {}) {
    if (!root) throw new Error("kernel: root 必填");
    this.root = path.resolve(root);
    this.stateDir = stateDir;
    this.now = now;
    this.kdir = path.join(this.root, ".warden", "kernel");
    const keyFile = path.join(stateDir, "keys", sha256(this.root.toLowerCase()).slice(0, 16) + ".key");
    this.journal = new Journal(path.join(this.kdir, "JOURNAL.jsonl"), keyFile);
    this.mergeLockFile = path.join(this.kdir, "MERGE.json");
    this._state = null;
    this._stateSeq = -1;
    if (!this.journal.records().length) {
      this.journal.append("kernel.init", { kind: "kernel" }, { watermark: this.now().toISOString(), root: this.root, version: KERNEL_VERSION });
    }
    this.recoverStaleMerge();
  }

  // ───────────────────────── 基础 ─────────────────────────
  state() {
    const recs = this.journal.records();
    const seq = recs.length ? recs[recs.length - 1].seq : 0;
    if (!this._state || this._stateSeq !== seq) {
      this._state = fold(recs, this.root);
      this._stateSeq = seq;
    }
    return this._state;
  }

  integrity() {
    return this.journal.verify();
  }

  policy() {
    return loadPolicy(this.stateDir);
  }

  mode() {
    return this.policy().mode;
  }

  setMode(mode, actor) {
    if (actor?.kind !== "human") throw new Denied("mode.human", "流水线 / 对话模式只能由人类切换；模型不能给自己放宽约束。");
    const m = String(mode || "").trim();
    if (!MODES.includes(m)) throw new Denied("mode.invalid", "mode 只能是 " + MODES.join(" / "));
    if (this.policy().corrupt) throw new Denied("mode.policy", "policy.json 损坏，无法切换模式：需人类先修复状态目录里的策略文件。");
    this.append("mode.set", actor, { mode: m, by: actor.sessionKey || actor.id || "human" });
    setPolicyMode(this.stateDir, m);
    return { ok: true, mode: m };
  }

  append(type, actor, data) {
    const v = this.integrity();
    if (!v.ok) throw new Denied("journal.broken", "账本断链（" + v.why + "，第 " + v.brokenAt + " 条）：内核拒绝继续写入。需人类在桌面端核查 .warden/kernel/JOURNAL.jsonl。");
    return this.journal.append(type, actor, data);
  }

  abs(rel) {
    return path.isAbsolute(rel) ? path.normalize(rel) : path.normalize(path.join(this.root, rel));
  }

  rel(abs) {
    return path.relative(this.root, abs).split(path.sep).join("/");
  }

  // ───────────────────────── 原话（只有宿主/人类能写） ─────────────────────────
  captureVoice({ sessionKey, messageId, text, source = "host:before_prompt_build", assistantText = "" }, actor) {
    if (!actor || (actor.kind !== "host" && actor.kind !== "human")) {
      throw new Denied("voice.host-only", "用户原话只能由宿主捕获或人类录入；模型不能写入原话。");
    }
    const t = String(text ?? "").trim();
    if (!t) return null;
    const st = this.state();
    const sha = voiceSha(t);
    for (let i = st.voiceOrder.length - 1, n = 0; i >= 0 && n < 50; i--, n++) {
      const v = st.voices.get(st.voiceOrder[i]);
      if (v.source === "legacy") continue;
      if (messageId && v.messageId === String(messageId) && v.sessionKey === sessionKey) return v;
      if (!messageId && v.sha === sha && v.sessionKey === sessionKey && Date.now() - Date.parse(v.at) < 5000) return v;
    }
    const base = {
      sessionKey: String(sessionKey || "unknown"), messageId: messageId != null ? String(messageId) : null,
      at: this.now().toISOString(), text: t, sha, source, aiSpans: aiSpans(t, assistantText),
    };
    // 编号在账本锁内分配：多窗口/多进程并发捕获不会撞号
    const written = this.append("voice.captured", actor, (records) => ({ vid: "V" + (records.filter((r) => r.type === "voice.captured").length + 1), ...base }));
    const rec = written.data;
    const vid = rec.vid;
    if (![...t].some(isSignificant)) {
      this.append("claim.added", { kind: "kernel" }, { cid: "C-" + vid, vid, start: 0, end: t.length, quote: t, kind: "非要求", why: "无有效字符（纯标点/空白），内核自动结清", by: "kernel" });
    }
    return { ...rec, binding: true };
  }

  resetWatermark(actor) {
    if (actor?.kind !== "human") throw new Denied("watermark.human", "水位线只能由人类重设");
    this.append("watermark.set", actor, { since: this.now().toISOString() });
    return { ok: true };
  }

  claimsFor(vid) {
    return this.state().claims.filter((c) => c.vid === vid);
  }

  voiceStatus(v) {
    return coverage(v, this.claimsFor(v.vid));
  }

  

  unsettled({ sessionKey, all = false } = {}) {
    const st = this.state();
    const out = [];
    for (const vid of st.voiceOrder) {
      const v = st.voices.get(vid);
      if (!v.binding || v.source === "legacy") continue;
      if (sessionKey && v.sessionKey !== sessionKey) continue;
      const claims = this.claimsFor(vid);
      const firm = claims.filter((c) => c.kind !== "待定" || this._pendingResolved(st, c));
      const cov = coverage(v, firm);
      if (cov.settled) continue;
      const withPending = coverage(v, claims);
      let level = "gap";
      if (cov.minor) level = "minor";
      else if (withPending.settled || withPending.minor) level = "pending";
      if (level !== "gap" && !all) continue;
      out.push({ vid, sessionKey: v.sessionKey, level, excerpt: clip(v.text, 60), gaps: (level === "pending" ? cov : cov).gaps, pending: claims.filter((c) => c.kind === "待定").map((c) => ({ cid: c.cid, quote: clip(c.quote, 30), why: c.why })) });
    }
    return out;
  }

  /** 「待定」被后续同一段的正式认领覆盖即视为已定 */
  _pendingResolved(st, c) {
    return st.claims.some((o) => o.vid === c.vid && o.kind !== "待定" && o.start <= c.start && o.end >= c.end);
  }

  _validateClaim(st, input, actor, pendingReqs = new Set(), pendingClaims = []) {
    const errs = [];
    const v = st.voices.get(String(input.vid || ""));
    if (!v) return { errs: ["原话 " + input.vid + " 不存在（原话编号见状态卡或 warden_check）"] };
    const kind = String(input.kind || "");
    if (!CLAIM_KINDS.includes(kind)) errs.push("kind 只能是 " + CLAIM_KINDS.join(" / "));
    let start = 0;
    let end = v.text.length;
    let quote = v.text;
    if (input.quote != null && String(input.quote).trim()) {
      const hits = findQuote(v.text, input.quote);
      if (!hits.length) {
        errs.push("引文在原话 " + v.vid + " 中逐字找不到：「" + clip(input.quote, 40) + "」——认领必须逐字摘自用户原话，不许改写");
      } else {
        const taken = [...st.claims, ...pendingClaims].filter((c) => c.vid === v.vid);
        let pick = hits[0];
        if (input.occurrence != null) pick = hits[Number(input.occurrence)] || null;
        else {
          const free = hits.find((h) => !taken.some((c) => c.start <= h.start && c.end >= h.end));
          if (free) pick = free;
        }
        if (!pick) errs.push("occurrence 超出范围（共 " + hits.length + " 处）");
        else {
          start = pick.start;
          end = pick.end;
          quote = v.text.slice(start, end);
        }
      }
    }
    const ref = input.ref != null ? String(input.ref).trim() : "";
    const why = String(input.why ?? "").trim();
    if (kind === "需求" || kind === "采纳AI提案") {
      if (!/^R\d+$/.test(ref)) errs.push(kind + " 认领必须给 ref=R#（需求号）");
      else if (!st.reqs.has(ref) && !pendingReqs.has(ref)) errs.push("需求 " + ref + " 不存在——先用 warden_require 立项（立项时带 quotes 会自动认领）");
      else if (st.reqs.get(ref)?.state === "withdrawn") errs.push("需求 " + ref + " 已撤回，不能再认领到它");
      if (kind === "需求") {
        const ai = (v.aiSpans || []).find(([s, e]) => s < end && e > start);
        if (ai) errs.push("这段原话与 AI 之前的输出逐字相同（第 " + ai[0] + "–" + ai[1] + " 字），应认领为「采纳AI提案」，不能当成用户自己提出的需求");
      }
    }
    if (kind === "待定" && why.length < 4) errs.push("「待定」必须写 why（≥4 字：还缺什么信息、等谁确认）——待定不拦开发，但交付前必须定下来");
    if (kind === "非要求" && why.length < 6) errs.push("「非要求」必须写 why（≥6 字，说明为什么不是要求：闲聊/提问/情绪/确认…）");
    if (kind === "已答过" && ref.length < 2) errs.push("「已答过」必须给 ref（指回哪条原话 V# 或哪次回答）");
    if (kind === "撤回") {
      if (!/^R\d+$/.test(ref) && !/^V\d+$/.test(ref)) errs.push("「撤回」必须给 ref=R#（撤回哪条需求）或 V#（撤回哪句话）");
    }
    return { errs, claim: { vid: v.vid, start, end, quote, kind, ref: ref || null, why, by: actor?.sessionKey || "unknown" } };
  }

  /** 批量认领：全部校验通过才一次性写入（原子）。 */
  claim(list, actor) {
    const items = Array.isArray(list) ? list : [list];
    if (!items.length) throw new Denied("claim.empty", "没有要认领的原话");
    const st = this.state();
    const pending = [];
    const errs = [];
    items.forEach((it, i) => {
      const r = this._validateClaim(st, it, actor, new Set(), pending);
      if (r.errs.length) errs.push("#" + (i + 1) + " " + (it.vid || "?") + "：" + r.errs.join("；"));
      else pending.push(r.claim);
    });
    if (errs.length) throw new Denied("claim.invalid", errs, ["warden_claim"]);
    const out = [];
    for (const c of pending) {
      const cid = "C" + (this.state().claims.length + 1);
      this.append("claim.added", actor, { cid, ...c });
      out.push({ cid, ...c });
      if (c.kind === "撤回" && /^R\d+$/.test(c.ref || "")) {
        const q = this.state().reqs.get(c.ref);
        if (q && !["withdrawn", "waived"].includes(q.state)) {
          RequirementMachine.next(q.state, "withdraw", {});
          this.append("req.status", actor, { rid: c.ref, to: "withdrawn", status: "withdrawn", basis: c.vid, by: actor?.sessionKey });
        }
      }
    }
    return { ok: true, claims: out, unsettled: this.unsettled({ sessionKey: actor?.sessionKey }) };
  }

  // ───────────────────────── 需求 BOM：立项 / 冻结 / 变更单 ─────────────────────────
  driftOf(req) {
    const warn = [];
    const st = this.state();
    const qtext = req.quotes.map((q) => st.voices.get(q.vid)?.text.slice(q.start, q.end) || "").join(" ");
    const qn = qtext.match(new RegExp(NEG.source, "gu")) || [];
    const mustText = (req.must || []).join(" ");
    const mn = mustText.match(new RegExp(NEG.source, "gu")) || [];
    if (qn.length && !(req.mustNot || []).length && !mn.length) warn.push("原话含否定/限定词「" + [...new Set(qn)].join("、") + "」，但需求既没有「不要」项、必须项里也没有对应限定——疑似否定词丢失（L9）");
    const extra = [...new Set(mn)].filter((w) => !qtext.includes(w));
    if (extra.length) warn.push("必须项里出现原话没有的否定/限定词「" + extra.join("、") + "」——疑似否定词翻转（L9）");
    return warn;
  }

  freezeProblems(req) {
    const p = [];
    if (!String(req.title || "").trim()) p.push("缺标题");
    if (!req.quotes.length) p.push("没有任何逐字原话出处");
    if (!(req.must || []).length && !(req.mustNot || []).length && !(req.acceptance || []).length) p.push("「必须」「不要」「验收」全空——这条需求无法验收");
    const known = new Set(["human", "syntax", ...loadChecks(this.root).checks.map((c) => c.id)]);
    for (const a of req.acceptance || []) if (!known.has(a)) p.push("验收项「" + a + "」不是已登记的检具（可用：" + [...known].join(" / ") + "）");
    return p;
  }

  propose(input, actor) {
    const st = this.state();
    let rid = String(input.rid || "").trim();
    if (rid) {
      if (!/^R\d+$/.test(rid)) throw new Denied("req.bad-id", "需求号必须形如 R12");
      if (st.reqs.has(rid)) throw new Denied("req.exists", rid + " 已存在；改动已冻结需求请走变更（warden_require action=amend）", ["warden_require amend"]);
    } else {
      const max = Math.max(0, ...[...st.reqs.keys()].map((k) => Number(k.slice(1)) || 0));
      rid = "R" + (max + 1);
    }
    const quotesIn = Array.isArray(input.quotes) ? input.quotes : [];
    if (!quotesIn.length) throw new Denied("req.no-quote", "立项必须带 quotes：[{vid, quote}]——需求必须指回用户逐字原话", ["warden_require"]);
    const pending = [];
    const errs = [];
    quotesIn.forEach((q, i) => {
      const r = this._validateClaim(st, { vid: q.vid, quote: q.quote, occurrence: q.occurrence, kind: q.kind === "采纳AI提案" ? "采纳AI提案" : "需求", ref: rid }, actor, new Set([rid]), pending);
      if (r.errs.length) errs.push("quotes#" + (i + 1) + "：" + r.errs.join("；"));
      else pending.push(r.claim);
    });
    if (errs.length) throw new Denied("req.quote-invalid", errs);
    const req = {
      rid, title: String(input.title || "").trim(), quotes: pending.map((c) => ({ vid: c.vid, start: c.start, end: c.end })),
      must: asList(input.must), mustNot: asList(input.mustNot ?? input.must_not), items: asList(input.items), acceptance: asList(input.acceptance),
    };
    const problems = this.freezeProblems(req);
    const drift = this.driftOf(req);
    // 先写需求，再写认领（认领引用的 R# 必须已存在）
    this.append("req.proposed", actor, (records) => {
      if (records.some((r) => r.type === "req.proposed" && r.data?.rid === rid)) throw new Denied("req.race", rid + " 刚被另一个窗口占用，请重试立项");
      return { ...req, by: actor?.sessionKey, problems, drift };
    });
    for (const c of pending) this.append("claim.added", actor, { cid: "C" + (this.state().claims.length + 1), ...c });
    let state = "draft";
    if (!problems.length) {
      RequirementMachine.next("draft", "freeze", { freezeProblems: problems });
      this.append("req.frozen", { kind: "kernel" }, { rid });
      state = "frozen";
    }
    return { ok: true, rid, state, problems, drift, unsettled: this.unsettled({ sessionKey: actor?.sessionKey }) };
  }

  amend({ rid, changes = {}, basis, basisQuote }, actor) {
    const st = this.state();
    const q = st.reqs.get(rid);
    if (!q) throw new Denied("req.unknown", "需求 " + rid + " 不存在");
    const allowed = ["title", "must", "mustNot", "items", "acceptance"];
    const ch = {};
    for (const k of Object.keys(changes)) {
      if (!allowed.includes(k)) throw new Denied("req.amend-field", "不能改字段「" + k + "」（可改：" + allowed.join(" / ") + "；原话出处只能追加，不能替换）");
      ch[k] = k === "title" ? String(changes[k]) : asList(changes[k]);
    }
    const human = actor?.kind === "human";
    const ecnProblems = [];
    let basisClaim = null;
    if (q.state !== "draft" && !human) {
      const bv = st.voices.get(String(basis || ""));
      if (!bv) ecnProblems.push("已冻结的需求只能走变更单：basis 必须是一条用户原话 V#（用户说了要改）");
      else {
        if (q.frozenSeq != null && bv.seq <= q.frozenSeq) ecnProblems.push("basis " + bv.vid + " 早于冻结时间——变更必须基于冻结之后用户的新话");
        if (bv.source === "legacy") ecnProblems.push("legacy 原话不能作为变更依据");
        const has = st.claims.some((c) => c.vid === bv.vid && c.ref === rid && (c.kind === "需求" || c.kind === "撤回"));
        if (!has) {
          if (basisQuote) {
            const r = this._validateClaim(st, { vid: bv.vid, quote: basisQuote, kind: "需求", ref: rid }, actor);
            if (r.errs.length) ecnProblems.push(...r.errs);
            else basisClaim = r.claim;
          } else ecnProblems.push("basis " + bv.vid + " 还没有认领到 " + rid + "（给 basisQuote 逐字摘出用户要求改动的那句）");
        }
      }
    }
    const next = { ...q, ...ch };
    const fp = this.freezeProblems(next);
    if (q.state !== "draft") ecnProblems.push(...fp);
    RequirementMachine.next(q.state === "draft" ? "draft" : q.state, "amend", { ecnProblems });
    if (basisClaim) this.append("claim.added", actor, { cid: "C" + (this.state().claims.length + 1), ...basisClaim });
    const drift = this.driftOf(next);
    this.append("req.amended", actor, { rid, changes: ch, basis: basis || null, by: actor?.sessionKey, human, drift });
    if (q.state === "draft" && !fp.length) this.append("req.frozen", { kind: "kernel" }, { rid });
    return { ok: true, rid, state: this.state().reqs.get(rid).state, version: this.state().reqs.get(rid).version, drift, problems: q.state === "draft" ? fp : [] };
  }

  waive({ rid, why }, actor) {
    if (actor?.kind !== "human") throw new Denied("req.waive-human", "豁免需求只能由人类操作");
    const q = this.state().reqs.get(rid);
    if (!q) throw new Denied("req.unknown", "需求 " + rid + " 不存在");
    RequirementMachine.next(q.state, "waive", {});
    this.append("req.status", actor, { rid, to: "waived", status: "waived", why: String(why || "") });
    return { ok: true, rid, state: "waived" };
  }

  signoff({ rid, note }, actor) {
    if (actor?.kind !== "human") throw new Denied("signoff.human", "人工验收只能由人类签字");
    this.append("signoff.added", actor, { rid, note: String(note || "") });
    return { ok: true };
  }

  _greenRun(checkId, afterSeq) {
    let best = null;
    for (const r of this.state().runs.values()) {
      if (r.checkId !== checkId) continue;
      if (afterSeq && r.seq <= afterSeq) continue;
      if (!best || r.seq > best.seq) best = r;
    }
    return best;
  }

  doneProblems(q, input) {
    const p = [];
    const st = this.state();
    if (String(input.evidence || "").trim().length < 4) p.push("done 必须带 evidence（指向工单/检具/文件，自称不算证据）");
    const avoided = asList(input.avoided);
    for (const it of q.mustNot || []) if (!avoided.some((a) => a === it || a.startsWith(it + "="))) p.push("「不要」项未交代：" + it + "（avoided 写成「" + it + "=怎么避开的」）");
    const covered = asList(input.covered);
    for (const it of q.items || []) if (!covered.includes(it)) p.push("子项未覆盖：" + it);
    const linked = [...st.work.values()].filter((w) => (w.rids || []).includes(q.rid));
    for (const w of linked) if (isOpenWo(w)) p.push("工单 " + w.wid + " 仍在「" + w.state + "」——没合流就不能说做完了");
    const applied = linked.filter((w) => w.state === "applied");
    const sinceSeq = Math.max(q.frozenSeq || 0, st.lastAppliedSeq || 0);
    for (const a of q.acceptance || []) {
      if (a === "human") {
        if (!st.signoffs.some((s) => s.rid === q.rid && (!q.frozenSeq || s.seq > q.frozenSeq))) p.push("验收项 human：还没有人类签字");
        continue;
      }
      const r = this._greenRun(a, sinceSeq);
      if (!r) p.push("验收项 " + a + "：最近一次改动之后没有运行记录（跑 verify_run " + a + "）");
      else if (r.exit !== 0) p.push("验收项 " + a + "：最近一次运行是红灯（exit " + r.exit + "）：" + clip(r.tail, 120));
    }
    if (!(q.acceptance || []).length && !applied.length) {
      const arts = asList(input.artifacts);
      const fresh = arts.filter((a) => {
        const f = this.abs(a);
        if (!isInside(f, this.root) || !fs.existsSync(f)) return false;
        return !q.proposedAt || fs.statSync(f).mtimeMs >= Date.parse(q.proposedAt) - 1000;
      });
      if (!fresh.length) p.push("没有已合流的工单、也没有验收检具：done 需要 artifacts（立项之后改过的真实文件路径）或人类签字（L31 证据晚于修改）");
    }
    return p;
  }

  record(input, actor) {
    const st = this.state();
    const rid = String(input.rid || input.req || "").trim();
    const q = st.reqs.get(rid);
    if (!q) throw new Denied("req.unknown", "record 拒绝：" + (rid || "(缺 req)") + " 不在需求清单里");
    const status = String(input.status || "").trim();
    if (q.state === "draft") throw new Denied("req.draft", rid + " 还没冻结（" + (q.problems || []).join("；") + "），先补齐再推进", ["warden_require amend"]);
    const ctx = {
      current: q.state,
      doneProblems: status === "done" ? this.doneProblems(q, input) : [],
      partialProblems: String(input.missing_half || "").trim() ? [] : ["partial 必须写 missing_half（哪一半没做）"],
      blockedProblems: String(input.why || "").trim() ? [] : ["blocked 必须写 why（卡在哪、要谁做什么）"],
    };
    if (!["done", "partial", "blocked", "in_progress"].includes(status)) throw new Denied("req.status", "status 只能是 done / partial / blocked / in_progress");
    const to = RequirementMachine.next(q.state, status, ctx);
    const row = {
      rid, to, status, evidence: String(input.evidence || ""), avoided: asList(input.avoided), covered: asList(input.covered),
      missing_half: String(input.missing_half || ""), why: String(input.why || ""), delivered: String(input.delivered || ""), artifacts: asList(input.artifacts), by: actor?.sessionKey,
    };
    this.append("req.status", actor, row);
    return { ok: true, rid, state: to, row };
  }

  // ───────────────────────── 工单：副本 / 提交 / 首件检验 / 合流 / 回滚 ─────────────────────────
  _patchDir(wid) {
    return path.join(this.root, ".warden", "patches", wid);
  }

  workFile(wid, f) {
    return path.join(this._patchDir(wid), "work", f.name);
  }

  begin({ wid, files, rids }, actor) {
    const st = this.state();
    // 去二极管：开工/草稿不再被原话认领卡住；落盘（apply / 直接写 / commit_unit / 写盘命令）才拦
    const list = asList(files);
    if (!list.length) throw new Denied("wo.no-files", "begin 需要 files");
    const ridList = asList(rids);
    for (const r of ridList) {
      const q = st.reqs.get(r);
      if (!q) throw new Denied("wo.req-unknown", "需求 " + r + " 不存在");
      if (q.state === "draft") throw new Denied("wo.req-draft", "需求 " + r + " 未冻结，不能开工");
      if (["withdrawn", "waived"].includes(q.state)) throw new Denied("wo.req-closed", "需求 " + r + " 已" + q.state);
    }
    const id = String(wid || "").trim() || "W" + (st.work.size + 1);
    if (!/^[\w\-]+$/.test(id)) throw new Denied("wo.bad-id", "工单号只能含字母数字-_");
    if (st.work.has(id)) throw new Denied("wo.exists", "工单 " + id + " 已存在");
    const mapped = [];
    const names = new Set();
    for (const rel0 of list) {
      const abs = this.abs(rel0);
      if (!isInside(abs, this.root)) throw new Denied("wo.outside", rel0 + " 在工程根之外");
      if (isInside(abs, path.join(this.root, ".warden"))) throw new Denied("wo.gate", rel0 + " 是内核闸文件，不能纳入工单");
      const rel = this.rel(abs);
      const name = copyName(rel);
      if (names.has(name)) throw new Denied("wo.dup", "文件重复：" + rel);
      names.add(name);
      const exists = fs.existsSync(abs);
      mapped.push({ path: rel, name, shaBefore: exists ? fileSha(abs) : null, created: !exists });
    }
    const base = this._patchDir(id);
    ensureDir(path.join(base, "orig"));
    ensureDir(path.join(base, "work"));
    for (const f of mapped) {
      const abs = this.abs(f.path);
      const body = f.created ? "" : fs.readFileSync(abs);
      fs.writeFileSync(path.join(base, "orig", f.name), body);
      fs.writeFileSync(path.join(base, "work", f.name), body);
    }
    const overlaps = [];
    for (const w of st.work.values()) {
      if (!isOpenWo(w)) continue;
      const shared = w.files.filter((f) => mapped.some((m) => m.path === f.path)).map((f) => f.path);
      if (shared.length) overlaps.push({ wid: w.wid, state: w.state, author: w.author, files: shared });
    }
    this.append("wo.begun", actor, (records) => {
      if (records.some((r) => r.type === "wo.begun" && r.data?.wid === id)) throw new Denied("wo.race", "工单号 " + id + " 刚被另一个窗口占用，请重试");
      return { wid: id, rids: ridList, files: mapped, by: actor?.sessionKey, overlaps };
    });
    return {
      ok: true, wid: id, rids: ridList,
      files: mapped.map((f) => ({ path: f.path, work: path.join(base, "work", f.name), created: f.created })),
      overlaps,
      note: (overlaps.length ? "⚠ 同文件已有在途工单（" + overlaps.map((o) => o.wid).join(",") + "）：不同区域可逐 hunk 合流，同一区域会在 verify 时显式冲突。" : "") +
        (ridList.length ? "" : "⚠ 该工单没有挂需求：合流后会在对账单列为「多给的」，交付时必须申报。"),
    };
  }

  submit({ wid }, actor) {
    const st = this.state();
    const w = st.work.get(wid);
    if (!w) throw new Denied("wo.unknown", "未知工单 " + wid);
    const hunks = {};
    let total = 0;
    for (const f of w.files) {
      const orig = readText(path.join(this._patchDir(wid), "orig", f.name));
      const workF = this.workFile(wid, f);
      if (!fs.existsSync(workF)) throw new Denied("wo.work-missing", "work 副本丢失：" + f.path);
      const hs = makeHunks(orig, readText(workF));
      hunks[f.path] = hs;
      total += hs.length;
    }
    WorkOrderMachine.next(w.state, "submit", { submitProblems: total ? [] : ["work/ 与 orig/ 一字未差——改了个寂寞，不能提交"] });
    this.append("wo.submitted", actor, { wid, hunks, by: actor?.sessionKey });
    return { ok: true, wid, hunks: Object.fromEntries(Object.entries(hunks).map(([k, v]) => [k, v.map((h) => ({ id: h.id, line: h.oldStart + 1, del: h.oldLines.length, add: h.newLines.length }))])), total };
  }

  rejectedSet(wid) {
    const d = this.state().decisions.get(wid);
    const out = new Map();
    if (!d) return out;
    for (const [k, v] of d) if (v.decision === "reject") out.set(k, v);
    return out;
  }

  decisionsSha(wid) {
    return sha256(canonical([...this.rejectedSet(wid).keys()].sort()));
  }

  /** 计算"将要落盘的确切字节"。 */
  mergedPlan(w) {
    const rejected = this.rejectedSet(w.wid);
    const plan = [];
    const conflicts = [];
    for (const f of w.files) {
      const abs = this.abs(f.path);
      const cur = fs.existsSync(abs) ? readText(abs) : "";
      const hs = w.hunks[f.path] || [];
      const skip = new Set(hs.filter((h) => rejected.has(hunkKey(f.path, h.id))).map((h) => h.id));
      const r = applyHunks(cur, hs, { skip, file: f.path });
      if (!r.ok) conflicts.push(...r.conflicts);
      else plan.push({ path: f.path, abs, current: cur, currentSha: sha256(cur), merged: r.text, mergedSha: sha256(r.text), applied: r.applied, skipped: r.skipped, created: f.created && !fs.existsSync(abs) });
    }
    const fingerprint = sha256(canonical(plan.map((p) => [p.path, p.mergedSha])));
    return { plan, conflicts, fingerprint };
  }

  readMergeLock() {
    if (!fs.existsSync(this.mergeLockFile)) return null;
    try {
      return JSON.parse(readText(this.mergeLockFile));
    } catch {
      return { corrupt: true, until: 0, files: [] };
    }
  }

  _acquireMerge(w, plan, phase, ttlMs) {
    const lock = { wid: w.wid, phase, pid: process.pid, at: Date.now(), until: Date.now() + ttlMs, files: plan.map((p) => p.abs), restore: [] };
    ensureDir(this.kdir);
    try {
      fs.writeFileSync(this.mergeLockFile, JSON.stringify(lock), { flag: "wx" });
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      this.recoverStaleMerge();
      const cur = this.readMergeLock();
      if (cur) throw new Denied("wo.busy", "合流工位被占用：工单 " + cur.wid + "（" + cur.phase + "）预计 " + new Date(cur.until).toISOString() + " 前释放——请稍后重试", ["patch_pipeline status"]);
      fs.writeFileSync(this.mergeLockFile, JSON.stringify(lock), { flag: "wx" });
    }
    return lock;
  }

  _saveLock(lock) {
    atomicWrite(this.mergeLockFile, JSON.stringify(lock));
  }

  _releaseMerge() {
    try {
      fs.unlinkSync(this.mergeLockFile);
    } catch {
      /* ignore */
    }
  }

  /** 崩溃恢复：过期的合流锁 ⇒ 若文件仍是临时放置的内容，还原。 */
  recoverStaleMerge() {
    const lock = this.readMergeLock();
    if (!lock || lock.until > Date.now()) return null;
    const restored = [];
    for (const r of lock.restore || []) {
      try {
        if (fileSha(r.abs) === r.placedSha) {
          if (r.backup && fs.existsSync(r.backup)) fs.copyFileSync(r.backup, r.abs);
          else if (r.createdByLock) fs.unlinkSync(r.abs);
          restored.push(r.abs);
        }
      } catch {
        /* 尽力而为 */
      }
    }
    this._releaseMerge();
    try {
      this.journal.append("kernel.error", { kind: "kernel" }, { what: "stale-merge-lock-recovered", wid: lock.wid, phase: lock.phase, restored });
    } catch {
      /* ignore */
    }
    return restored;
  }

  checkSet() {
    const st = this.state();
    const c = loadChecks(this.root);
    const problems = [];
    if (c.derived && c.checks.length && st.checksFrozen && st.checksFrozen.sha !== c.sha) {
      problems.push("检具（package.json scripts 的 test/lint/typecheck/build）在冻结后被改动——需人类确认（桌面端 warden.checks.confirm）后才能继续验证");
    }
    return { ...c, problems };
  }

  confirmChecks(actor) {
    if (actor?.kind !== "human") throw new Denied("checks.human", "检具校准只能由人类确认");
    const c = loadChecks(this.root);
    this.append("checks.frozen", actor, { sha: c.sha, source: c.source, checks: c.checks });
    return { ok: true, sha: c.sha };
  }

  async verify({ wid, role }, actor) {
    const st = this.state();
    const w = st.work.get(wid);
    if (!w) throw new Denied("wo.unknown", "未知工单 " + wid);
    const pol = this.policy();
    const max = Number(pol.maxRedAttempts || 3);
    WorkOrderMachine.next(w.state, "verify", { verifyProblems: [], green: true });
    const { plan, conflicts, fingerprint } = this.mergedPlan(w);
    if (conflicts.length) {
      throw new Denied("wo.conflict", conflicts.map((c) => c.file + " 第 " + c.line + " 行 [" + c.hunk + "]：" + c.why + "\n  我方：" + clip(c.ours, 80) + "\n  期望原文：" + clip(c.expected, 80) + "\n  当前：" + clip(c.theirs, 80)), ["patch_pipeline abandon 后基于最新内容重新 begin"]);
    }
    const checks = this.checkSet();
    if (checks.problems.length) throw new Denied("checks.changed", checks.problems);
    const pkgTouched = w.files.some((f) => /(^|\/)package\.json$/.test(f.path)) && checks.derived && checks.checks.length;
    if (pkgTouched) {
      const scriptsChanged = plan.some((p) => /(^|\/)package\.json$/.test(p.path) && (() => {
        try {
          const a = JSON.parse(p.current || "{}").scripts || {};
          const b = JSON.parse(p.merged || "{}").scripts || {};
          return ["test", "lint", "typecheck", "build"].some((k) => a[k] !== b[k]);
        } catch {
          return true;
        }
      })());
      if (scriptsChanged) throw new Denied("checks.self-modify", "这个工单改了检具本身（package.json 的 test/lint/typecheck/build 脚本）——自己改尺子再量自己不算数，需人类确认");
    }
    const timeout = Math.max(60000, ...checks.checks.map((c) => Number(c.timeoutMs || 600000))) * (checks.checks.length + 1) + 60000;
    const lock = this._acquireMerge(w, plan, "verify", timeout);
    const results = [];
    try {
      // 1) 放到位：把"将要落盘的确切字节"放进工作区
      for (const p of plan) {
        const backup = path.join(this._patchDir(wid), "pre-verify", copyName(p.path));
        ensureDir(path.dirname(backup));
        const existed = fs.existsSync(p.abs);
        if (existed) fs.copyFileSync(p.abs, backup);
        lock.restore.push({ abs: p.abs, backup: existed ? backup : null, createdByLock: !existed, placedSha: p.mergedSha });
        this._saveLock(lock);
        ensureDir(path.dirname(p.abs));
        fs.writeFileSync(p.abs, p.merged);
      }
      // 2) 首件检验：内置 syntax + 全部登记检具（模型不能挑子集）
      results.push(await runSyntax({ root: this.root, files: plan.map((p) => p.path) }));
      for (const c of checks.checks) results.push(await runArgv({ root: this.root, id: c.id, argv: c.argv, cwd: c.cwd, timeoutMs: Number(c.timeoutMs || 600000) }));
    } finally {
      // 3) 无论结果都还原；若期间有人写了同文件（不该发生），不覆盖并记冲突
      const clobbered = [];
      for (const r of lock.restore) {
        if (fileSha(r.abs) !== r.placedSha) {
          clobbered.push(r.abs);
          continue;
        }
        if (r.backup) fs.copyFileSync(r.backup, r.abs);
        else if (r.createdByLock) fs.unlinkSync(r.abs);
      }
      this._releaseMerge();
      if (clobbered.length) this.journal.append("kernel.error", { kind: "kernel" }, { what: "verify-restore-skipped", wid, clobbered });
    }
    if (checks.derived && checks.checks.length && !st.checksFrozen) this.append("checks.frozen", { kind: "kernel" }, { sha: checks.sha, source: checks.source, checks: checks.checks, firstUse: true });
    const runIds = [];
    for (const r of results) {
      const runId = "run-" + Date.now().toString(36) + crypto.randomBytes(2).toString("hex");
      this.append("run.done", { kind: "host" }, { runId, checkId: r.id, argv: r.argv, exit: r.exit, durationMs: r.durationMs, outSha: r.outSha, tail: r.tail, timedOut: !!r.timedOut, fingerprint, wid, files: plan.map((p) => p.path) });
      runIds.push(runId);
    }
    const green = results.every((r) => r.exit === 0);
    const red = (w.redCount || 0) + (green ? 0 : 1);
    const to = WorkOrderMachine.next(w.state, "verify", { green, quarantine: !green && red >= max });
    this.append("wo.verified", actor, { wid, to, green, fingerprint, decisionsSha: this.decisionsSha(wid), runIds, by: actor?.sessionKey, role: role || null });
    return {
      ok: green, wid, state: to, fingerprint,
      checks: results.map((r) => ({ id: r.id, exit: r.exit, ms: r.durationMs, tail: r.exit === 0 ? undefined : clip(r.tail, 600) })),
      redCount: red, maxRedAttempts: max,
      note: green ? "首件检验通过：下一步 patch_pipeline apply（落盘的就是刚验过的这些字节）" : to === "quarantined" ? "连续红灯达到上限，工单已隔离：需要人类放行（桌面端）或基于新原话变更需求" : "红灯：修 work/ 后重新 submit + verify",
    };
  }

  /** verify_run：在当前工作区真实执行一个登记检具（FR-01）；结果由宿主写账，模型不能手填。 */
  async verifyRun({ checkId, files }, actor) {
    const checks = this.checkSet();
    if (checks.problems.length) throw new Denied("checks.changed", checks.problems);
    let r;
    if (checkId === "syntax") r = await runSyntax({ root: this.root, files: asList(files) });
    else {
      const c = checks.checks.find((x) => x.id === checkId);
      if (!c) throw new Denied("run.unknown", "检具「" + checkId + "」未登记（可用：" + ["syntax", ...checks.checks.map((x) => x.id)].join(" / ") + "）。命令行由 .warden/verify.json 或 package.json scripts 决定，模型不能自带命令");
      const lock = this.readMergeLock();
      if (lock && lock.until > Date.now()) throw new Denied("wo.busy", "合流工位被占用（" + lock.wid + "），稍后再跑");
      r = await runArgv({ root: this.root, id: c.id, argv: c.argv, cwd: c.cwd, timeoutMs: Number(c.timeoutMs || 600000) });
    }
    if (checks.derived && checks.checks.length && !this.state().checksFrozen) this.append("checks.frozen", { kind: "kernel" }, { sha: checks.sha, source: checks.source, checks: checks.checks, firstUse: true });
    const runId = "run-" + Date.now().toString(36) + crypto.randomBytes(2).toString("hex");
    this.append("run.done", { kind: "host" }, { runId, checkId: r.id, argv: r.argv, exit: r.exit, durationMs: r.durationMs, outSha: r.outSha, tail: r.tail, timedOut: !!r.timedOut, by: actor?.sessionKey || null });
    return { ok: r.exit === 0, runId, checkId: r.id, exit: r.exit, ms: r.durationMs, outSha: r.outSha, tail: clip(r.tail, 1500), reproduce: (r.argv || []).join(" ") };
  }

  latestReview(w) {
    const after = w.lastVerify?.at || w.submittedAt || w.begunAt;
    const rs = this.state().reviews.filter((r) => r.wid === w.wid && String(r.at) >= String(after));
    return rs[rs.length - 1] || null;
  }

  apply({ wid }, actor) {
    const st = this.state();
    const w = st.work.get(wid);
    if (!w) throw new Denied("wo.unknown", "未知工单 " + wid);
    this.requireSettled(actor, "合流（apply）");
    const problems = [];
    if (!w.lastVerify?.green) problems.push("没有通过的首件检验（verify 绿灯）");
    const rv = w ? this.latestReview(w) : null;
    if (rv && rv.verdict === "reject") problems.push("最近一次独立审查（" + rv.by + "）判定 reject：" + clip((rv.findings || []).join("；"), 120));
    if (this.policy().requireReview && !(rv && rv.verdict === "accept")) problems.push("策略要求独立审查：需要非作者会话的 accept（warden_review）");
    const { plan, conflicts, fingerprint } = this.mergedPlan(w);
    if (conflicts.length) problems.push("当前文件与验证时的基线冲突：" + conflicts.map((c) => c.file + ":" + c.line).join(", "));
    else if (w.lastVerify && fingerprint !== w.lastVerify.fingerprint) problems.push("基线已变（别的工单先合流了同文件）：要落盘的字节与验证过的不一致——重新 verify");
    if (w.lastVerify && this.decisionsSha(wid) !== w.lastVerify.decisionsSha) problems.push("人类的 hunk 审阅决定在验证后改变了——重新 verify");
    WorkOrderMachine.next(w.state, "apply", { applyProblems: problems });
    const lock = this._acquireMerge(w, plan, "apply", 60000);
    const files = [];
    try {
      for (const p of plan) {
        const pre = path.join(this._patchDir(wid), "pre-apply", copyName(p.path));
        ensureDir(path.dirname(pre));
        if (fs.existsSync(p.abs)) fs.copyFileSync(p.abs, pre);
        atomicWrite(p.abs, p.merged);
        files.push({ path: p.path, shaBefore: p.currentSha, shaAfter: p.mergedSha, applied: p.applied, skipped: p.skipped, created: p.created });
      }
    } finally {
      this._releaseMerge();
    }
    void lock;
    this.append("wo.applied", actor, { wid, files, fingerprint, by: actor?.sessionKey });
    return { ok: true, wid, state: "applied", files };
  }

  rollback({ wid, why }, actor) {
    const st = this.state();
    const w = st.work.get(wid);
    if (!w) throw new Denied("wo.unknown", "未知工单 " + wid);
    WorkOrderMachine.next(w.state, "rollback", {});
    const conflicts = [];
    const writes = [];
    for (const f of w.applied.files) {
      const abs = this.abs(f.path);
      const cur = fs.existsSync(abs) ? readText(abs) : "";
      if (sha256(cur) === f.shaAfter) {
        const pre = path.join(this._patchDir(wid), "pre-apply", copyName(f.path));
        writes.push({ abs, body: fs.existsSync(pre) ? fs.readFileSync(pre) : null });
        continue;
      }
      const inv = (w.hunks[f.path] || []).filter((h) => (f.applied || []).includes(h.id)).map((h) => ({ ...h, oldLines: h.newLines, newLines: h.oldLines, oldStart: h.oldStart }));
      const r = applyHunks(cur, inv, { file: f.path });
      if (!r.ok) conflicts.push(...r.conflicts);
      else writes.push({ abs, body: r.text });
    }
    if (conflicts.length) throw new Denied("wo.rollback-conflict", conflicts.map((c) => c.file + ":" + c.line + " " + c.why));
    for (const x of writes) {
      if (x.body == null) fs.rmSync(x.abs, { force: true });
      else atomicWrite(x.abs, x.body);
    }
    this.append("wo.rolledback", actor, { wid, why: String(why || ""), by: actor?.sessionKey });
    return { ok: true, wid, state: "rolledback" };
  }

  abandon({ wid, why }, actor) {
    const st = this.state();
    const w = st.work.get(wid);
    if (!w) {
      const legacy = st.legacy.patches.find((p) => p.id === wid);
      if (!legacy) throw new Denied("wo.unknown", "未知工单 " + wid);
      if (String(why || "").trim().length < 4) throw new Denied("wo.why", "放弃旧补丁必须写 why");
      this.append("wo.abandoned", actor, { wid, why, legacy: true });
      return { ok: true, wid, state: "abandoned", legacy: true };
    }
    if (String(why || "").trim().length < 4) throw new Denied("wo.why", "abandon 必须写 why（≥4 字）");
    WorkOrderMachine.next(w.state, "abandon", {});
    this.append("wo.abandoned", actor, { wid, why: String(why), by: actor?.sessionKey });
    return { ok: true, wid, state: "abandoned" };
  }

  release({ wid, note }, actor) {
    if (actor?.kind !== "human") throw new Denied("wo.release-human", "解除隔离只能由人类操作");
    const w = this.state().work.get(wid);
    if (!w) throw new Denied("wo.unknown", "未知工单 " + wid);
    WorkOrderMachine.next(w.state, "release", {});
    this.append("wo.released", actor, { wid, note: String(note || "") });
    return { ok: true, wid, state: "submitted" };
  }

  decideHunk({ wid, file, hunk, decision }, actor) {
    if (actor?.kind !== "human") throw new Denied("hunk.human", "hunk 审阅只能由人类在确认门操作");
    const w = this.state().work.get(wid);
    if (!w) throw new Denied("wo.unknown", "未知工单 " + wid);
    if (!(w.hunks[file] || []).some((h) => h.id === hunk)) throw new Denied("hunk.unknown", "工单 " + wid + " 的 " + file + " 没有 hunk " + hunk);
    if (!["accept", "reject"].includes(decision)) throw new Denied("hunk.decision", "decision 只能是 accept / reject");
    this.append("hunk.decided", actor, { wid, file, hunk, decision });
    return { ok: true };
  }

  review({ wid, verdict, findings, hunks, role }, actor) {
    const w = this.state().work.get(wid);
    if (!w) throw new Denied("wo.unknown", "未知工单 " + wid);
    const p = [];
    if (actor?.kind !== "human" && actor?.sessionKey && actor.sessionKey === w.author) p.push("职责分离：工单作者不能审查自己的工单（换一个窗口/子代理来审）");
    if (!["accept", "reject"].includes(verdict)) p.push("verdict 只能是 accept / reject");
    const f = asList(findings);
    if (verdict === "reject" && !f.length) p.push("reject 必须给 findings（具体问题）");
    const cited = asList(hunks);
    const all = new Set(Object.values(w.hunks || {}).flat().map((h) => h.id));
    if (verdict === "accept" && !cited.some((h) => all.has(h))) p.push("accept 必须在 hunks 里列出你逐条看过的 hunk id（至少 1 个，来自 patch_pipeline diff）");
    if (p.length) throw new Denied("review.invalid", p);
    this.append("review.added", actor, { wid, verdict, findings: f, hunks: cited, by: actor?.sessionKey || actor?.kind, role: role || null });
    return { ok: true };
  }

  diff({ wid }) {
    const w = this.state().work.get(wid);
    if (!w) throw new Denied("wo.unknown", "未知工单 " + wid);
    const rejected = this.rejectedSet(wid);
    const out = [];
    for (const [file, hs] of Object.entries(w.hunks || {})) for (const h of hs) out.push({ file, id: h.id, rejected: rejected.has(hunkKey(file, h.id)), text: renderHunk(h, file) });
    return { ok: true, wid, state: w.state, hunks: out };
  }

  // ───────────────────────── 开工闸 ─────────────────────────
  requireSettled(actor, what) {
    if (!actor || actor.kind !== "model" || !actor.sessionKey) return;
    const un = this.unsettled({ sessionKey: actor.sessionKey });
    if (!un.length) return;
    throw new Denied(
      "claims.unsettled",
      [what + " 被拦：本窗口还有 " + un.length + " 条用户原话没有结清认领（说过的话必须先有归宿）"].concat(
        un.slice(0, 6).map((u) => u.vid + "「" + u.excerpt + "」未覆盖：" + u.gaps.map((g) => "「" + g.text + "」").join(" ")),
      ),
      ["warden_claim claims=[{vid:\"" + un[0].vid + "\", quote:\"<逐字摘句>\", kind:\"需求|非要求|已答过|撤回|采纳AI提案\", ref:\"R#\", why:\"…\"}]", "warden_require（立项时带 quotes 会自动认领）"],
    );
  }
}
