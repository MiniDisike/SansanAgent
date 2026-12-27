// 对账引擎：原话 → 认领 → 需求 → 工单 → 验证 → 结论。由内核计算，模型不能写对账。
import { isOpenWo } from "./state.js";
import { clip, sha256, canonical } from "./util.js";

const CLAIM_ALL_DONE = /(全部|全都|都已|均已|所有[^，。]{0,8})(完成|做完|搞定|实现|交付)|已全部(完成|交付)|100\s*%|all\s+done|everything\s+(is\s+)?done|fully\s+(done|complete)/i;

export function reconcile(k) {
  const st = k.state();
  const integrity = k.integrity();
  const blocking = [];
  const warnings = [];
  if (!integrity.ok) blocking.push("账本断链：" + integrity.why + "（第 " + integrity.brokenAt + " 条）");

  // 原话
  const captured = [...st.voices.values()].filter((v) => v.source !== "legacy");
  const layered = k.unsettled({ all: true });
  const unsettled = layered.filter((u) => u.level !== "minor");
  for (const u of layered) {
    if (u.level === "gap") blocking.push("原话未结清：" + u.vid + "（" + u.sessionKey + "）「" + u.excerpt + "」未覆盖：" + u.gaps.map((g) => "「" + g.text + "」").join(""));
    else if (u.level === "pending") blocking.push("原话待定未定：" + u.vid + "「" + u.excerpt + "」——" + u.pending.map((p) => "「" + p.quote + "」待定（" + p.why + "）").join("；") + "：交付前要定为 需求/非要求/已答过/撤回");
    else warnings.push("原话轻微缺口：" + u.vid + "「" + u.excerpt + "」漏了 " + u.gaps.map((g) => "「" + g.text + "」").join("") + "（≤2 字，不拦截，建议顺手补认领）");
  }
  const legacyUnclaimed = [...st.voices.values()].filter((v) => v.source === "legacy").length;
  const aiAdopted = st.claims.filter((c) => c.kind === "采纳AI提案");

  // 需求
  const reqRows = [];
  for (const q of st.reqs.values()) {
    const last = q.rounds[q.rounds.length - 1] || null;
    const wos = [...st.work.values()].filter((w) => (w.rids || []).includes(q.rid));
    const quotes = q.quotes.map((x) => {
      const v = st.voices.get(x.vid);
      return { vid: x.vid, text: v ? clip(v.text.slice(x.start, x.end), 60) : "(原话缺失)", session: v?.sessionKey };
    });
    const owners = [...new Set(st.claims.filter((c) => c.ref === q.rid).map((c) => c.by))];
    let verdict;
    const gaps = [];
    switch (q.state) {
      case "draft":
        verdict = "未冻结";
        gaps.push(...(q.problems || []));
        blocking.push(q.rid + " 未冻结：" + (q.problems || []).join("；"));
        break;
      case "satisfied":
        verdict = "已满足";
        break;
      case "partial":
        verdict = "部分完成";
        gaps.push("缺：" + (last?.missing_half || "?"));
        break;
      case "blocked":
        verdict = "受阻";
        gaps.push("卡在：" + (last?.why || "?"));
        break;
      case "withdrawn":
        verdict = "已撤回";
        break;
      case "waived":
        verdict = "人类豁免";
        break;
      default:
        verdict = last ? "进行中" : "未开工";
        if (q.origin === "legacy" && !last) {
          warnings.push(q.rid + "（旧 SPEC）未开工");
        } else {
          blocking.push(q.rid + "「" + clip(q.title, 30) + "」" + verdict + "：没有交代结论（done / partial+缺哪半 / blocked+原因）");
        }
    }
    if ((q.drift || []).length) warnings.push(q.rid + " 否定词漂移告警：" + q.drift.join("；"));
    reqRows.push({
      rid: q.rid, title: q.title, state: q.state, verdict, version: q.version, origin: q.origin, quotes, owners,
      must: q.must, mustNot: q.mustNot, items: q.items, acceptance: q.acceptance,
      workOrders: wos.map((w) => ({ wid: w.wid, state: w.state })), last: last ? { status: last.status, evidence: clip(last.evidence, 80), missing_half: last.missing_half, at: last.at } : null,
      gaps, drift: q.drift || [], ecn: (q.ecn || []).length,
    });
  }

  // 工单
  const stuck = [];
  const extras = [];
  for (const w of st.work.values()) {
    if (isOpenWo(w)) {
      const why = { begun: "开了副本还没提交", submitted: "提交了还没首件检验", verified_ok: "检验通过了还没合流（=等于没做）", verified_bad: "检验红灯、还没返工", quarantined: "连续红灯被隔离，待人类处理" }[w.state] || w.state;
      stuck.push({ wid: w.wid, state: w.state, why });
      blocking.push("工单 " + w.wid + " 卡在「" + w.state + "」：" + why);
    }
    if (w.state === "applied" && !(w.rids || []).length) extras.push(w.wid);
    if (w.state === "applied" && !k.state().reviews.some((r) => r.wid === w.wid && r.verdict === "accept")) warnings.push("工单 " + w.wid + " 未经独立审查");
  }
  for (const p of st.legacy.patches) {
    if (["copied", "verified"].includes(p.step)) blocking.push("旧补丁 " + p.id + " 停在「" + p.step + "」（新内核不再推进旧补丁：patch_pipeline abandon --id " + p.id + " --why …）");
  }
  const appliedCount = [...st.work.values()].filter((w) => w.state === "applied").length;
  if (appliedCount && !captured.length) blocking.push("本工程有 " + appliedCount + " 个工单已合流，但宿主一条用户原话都没捕获到——什么都没核对 ≠ 没问题（L11）");
  const lock = k.readMergeLock();
  if (lock) warnings.push("合流工位占用中：" + lock.wid + "（" + lock.phase + "）");

  const body = {
    root: k.root,
    journal: { ok: integrity.ok, count: integrity.count },
    voices: { captured: captured.length, unsettled: unsettled.length, legacy: legacyUnclaimed, aiAdopted: aiAdopted.length, watermark: st.watermark },
    requirements: reqRows,
    stuck,
    extras,
    blocking,
    warnings,
  };
  const hash = sha256(canonical(body)).slice(0, 16);
  return { ...body, hash, generatedAt: new Date().toISOString() };
}

/** 交付闸：返回 { ok, reasons, report }。 */
export function presentGate(k, { summary = "", extras = [] } = {}) {
  const report = reconcile(k);
  const reasons = [...report.blocking];
  const declared = new Set((Array.isArray(extras) ? extras : String(extras || "").split(/[,，\s]+/)).filter(Boolean));
  const undeclared = report.extras.filter((w) => !declared.has(w));
  if (undeclared.length) reasons.push("多给的（没挂需求的已合流工单）未申报：" + undeclared.join(", ") + "——在 present 的 extras 里列出并在 summary 里说明");
  const notDone = report.requirements.filter((r) => !["satisfied", "withdrawn", "waived"].includes(r.state));
  if (CLAIM_ALL_DONE.test(String(summary)) && notDone.length) {
    reasons.push("交付话术与对账单不一致：summary 宣称全部完成，但 " + notDone.map((r) => r.rid + "（" + r.verdict + "）").join("、") + " 并未满足——如实写部分完成");
  }
  return { ok: reasons.length === 0, reasons, report };
}

export function renderReport(rep) {
  const L = [];
  L.push("【Sansan 对账单 " + rep.hash + "】工程根：" + rep.root);
  L.push("账本：" + (rep.journal.ok ? "完整" : "断链") + "（" + rep.journal.count + " 条）｜原话：捕获 " + rep.voices.captured + "，未结清 " + rep.voices.unsettled + "，旧账原话 " + rep.voices.legacy + "（仅计数）｜采纳 AI 提案 " + rep.voices.aiAdopted);
  for (const r of rep.requirements) {
    L.push("· " + r.rid + " v" + r.version + "「" + clip(r.title, 40) + "」→ " + r.verdict + (r.quotes.length ? "｜原话 " + r.quotes.map((q) => q.vid + "「" + q.text + "」").join(" ") : "") + (r.workOrders.length ? "｜工单 " + r.workOrders.map((w) => w.wid + ":" + w.state).join(",") : "") + (r.gaps.length ? "｜" + r.gaps.join("；") : ""));
  }
  if (rep.extras.length) L.push("多给的：" + rep.extras.join(", "));
  if (rep.blocking.length) L.push("✖ 阻断（" + rep.blocking.length + "）：\n  - " + rep.blocking.join("\n  - "));
  if (rep.warnings.length) L.push("⚠ 提醒：\n  - " + rep.warnings.join("\n  - "));
  return L.join("\n");
}

/** 上下文卡片（肌肉层）：让模型少撞闸；约束本身在 interlock。 */
export function contextCard(k, sessionKey) {
  const st = k.state();
  const L = ["【Sansan 工序内核 · 本窗口状态】工程根 " + k.root];
  const all = k.unsettled({ sessionKey, all: true });
  const un = all.filter((u) => u.level === "gap");
  if (un.length) {
    L.push("未结清原话 " + un.length + " 条（可以先读、开工单、写草稿；落盘前要结清）：");
    for (const u of un.slice(0, 4)) L.push("  " + u.vid + "「" + u.excerpt + "」未覆盖 " + u.gaps.map((g) => "「" + g.text + "」").join(""));
    L.push("  → warden_claim / warden_require（立项带 quotes 自动认领）；暂时定不了的写 kind:\"待定\" + why");
  }
  const pend = all.filter((u) => u.level === "pending");
  if (pend.length) L.push("待定 " + pend.length + " 条（不拦开发，交付前要定）：" + pend.slice(0, 4).map((u) => u.vid).join(" "));
  const minor = all.filter((u) => u.level === "minor");
  if (minor.length) L.push("轻微缺口 " + minor.length + " 条（只提醒）：" + minor.slice(0, 4).map((u) => u.vid).join(" "));
  const active = [...st.reqs.values()].filter((q) => !["satisfied", "withdrawn", "waived"].includes(q.state)).slice(0, 6);
  if (active.length) L.push("在途需求：" + active.map((q) => q.rid + "(" + q.state + ")「" + clip(q.title, 16) + "」").join(" "));
  const wos = [...st.work.values()].filter(isOpenWo).slice(0, 6);
  const nextOf = { begun: "改 work/ 后 submit", submitted: "verify", verified_ok: "apply", verified_bad: "修 work/ → submit → verify", quarantined: "等人类放行" };
  if (wos.length) L.push("在途工单：" + wos.map((w) => w.wid + "(" + w.state + "→" + (nextOf[w.state] || "") + ")").join(" "));
  const s = L.join("\n");
  return s.length > 1200 ? s.slice(0, 1190) + "…" : s;
}
