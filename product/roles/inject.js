import { spawn, spawnSync } from "node:child_process";
import {
  bySerial,
  bySession,
  ensureWindow,
  hardReportConfigured,
  recordReport,
  resolveTargets,
} from "./roster.js";

export function gatewayCall(method, params) {
  const result = spawnSync(
    "openclaw",
    ["gateway", "call", method, "--params", JSON.stringify(params), "--json", "--timeout", "25000"],
    { encoding: "utf8", env: process.env },
  );
  let json;
  try {
    json = JSON.parse(result.stdout || "{}");
  } catch {
    json = { raw: (result.stdout || "") + (result.stderr || ""), parseError: true };
  }
  return { status: result.status, json, stderr: result.stderr };
}

/**
 * Do not call chat.inject synchronously from a Gateway method/HTTP handler:
 * that nested RPC deadlocks the loopback Gateway. Queue it after this turn
 * of the event loop so the current RPC can finish first.
 */
const pending = [];
let flushTimer = null;

function injectNoteDetached({ sessionKey, agentId, message, label }) {
  const args = [
    "gateway",
    "call",
    "chat.inject",
    "--params",
    JSON.stringify({
      sessionKey,
      agentId: agentId || undefined,
      message,
      label: label || "sansan-report",
    }),
    "--json",
    "--timeout",
    "25000",
  ];
  const child = spawn("openclaw", args, {
    env: process.env,
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  return { pid: child.pid };
}

function flushPending() {
  flushTimer = null;
  while (pending.length) {
    const job = pending.shift();
    try {
      const inj = injectNoteDetached(job);
      job.resolve({
        serial: job.serial,
        sessionKey: job.sessionKey,
        via: job.via,
        ok: true,
        queued: true,
        pid: inj.pid,
      });
    } catch (err) {
      job.resolve({
        serial: job.serial,
        sessionKey: job.sessionKey,
        via: job.via,
        ok: false,
        result: { error: err.message },
      });
    }
  }
}

function queueInject(job) {
  return new Promise((resolve) => {
    pending.push({ ...job, resolve });
    if (!flushTimer) flushTimer = setTimeout(flushPending, 40);
  });
}

export function composeReport({ from, targets, summary, reason }) {
  const roleTxt = (from.roles || []).join("、") || "（未勾选角色）";
  const dest = targets
    .map((t) => `${t.serial}${t.via === "assigner" ? "（审核回派发窗口）" : ""}`)
    .join("、");
  return [
    `[SansanCodeAgent · 必达汇报]`,
    `${from.serial}（${from.label || from.agentId || "窗口"} · 角色 ${roleTxt}）完成本回合。`,
    `送达：${dest}`,
    summary ? `摘要：${summary}` : "摘要：（未填写，仍机械送达）",
    reason ? `触发：${reason}` : "",
    `此送达由 Gateway 机械写入，模型无法跳过。`,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * If report-to is set, inject into every target. If unset, do nothing
 * (model may choose via window_report).
 */
export function deliverHardReport({ sessionKey, serial, summary, reason }) {
  const from = serial ? bySerial(serial) : sessionKey ? bySession(sessionKey) : null;
  if (!from) {
    return { ok: false, skipped: true, error: "unknown window" };
  }
  if (!hardReportConfigured(from)) {
    return { ok: true, skipped: true, reason: "report-to unset; model may choose", serial: from.serial };
  }
  const targets = resolveTargets(from);
  if (!targets.length) {
    const missingAssigner = (from.reportTo || []).some((t) => t.kind === "assigner") && !from.assignedBy;
    return {
      ok: false,
      skipped: false,
      error: missingAssigner
        ? `${from.serial} reports to assigner, but no assigner is recorded. Use assign_task first.`
        : `${from.serial} hard report-to set but no live target windows.`,
      serial: from.serial,
    };
  }
  const message = composeReport({ from, targets, summary, reason });
  const row = recordReport({
    at: Date.now(),
    fromSerial: from.serial,
    fromSessionKey: from.sessionKey,
    summary: summary || "",
    reason: reason || "turn-complete",
    message,
    deliveries: targets.map((t) => ({ serial: t.serial, via: t.via, ok: null, queued: true })),
  });
  // Fire-and-forget after this RPC returns. Proof polls chat.history.
  setTimeout(() => {
    for (const t of targets) {
      queueInject({
        sessionKey: t.sessionKey,
        agentId: t.agentId,
        message,
        label: "sansan-report",
        serial: t.serial,
        via: t.via,
      });
    }
  }, 50);
  return {
    ok: true,
    queued: true,
    from: from.serial,
    targets: targets.map((t) => ({ serial: t.serial, via: t.via, sessionKey: t.sessionKey })),
    report: row,
  };
}

export function injectStandingForms({ message, reason, windows }) {
  const targets = (windows || []).filter((w) => w && w.sessionKey);
  if (!targets.length) return { ok: false, skipped: true, error: "no windows" };
  setTimeout(() => {
    for (const t of targets) {
      queueInject({
        sessionKey: t.sessionKey,
        agentId: t.agentId,
        message,
        label: "sansan-forms",
        serial: t.serial,
        via: reason || "forms",
      });
    }
  }, 50);
  return {
    ok: true,
    queued: true,
    reason,
    targets: targets.map((t) => ({ serial: t.serial, sessionKey: t.sessionKey })),
  };
}

export function optionalReport({ fromSerial, toSerial, summary }) {
  const from = bySerial(fromSerial);
  const to = bySerial(toSerial);
  if (!from || !to) return { ok: false, error: "unknown window" };
  if (hardReportConfigured(from)) {
    return {
      ok: false,
      error: `${from.serial} 已勾选必达汇报。回合结束由 Gateway 机械送达，不能另选目标。`,
    };
  }
  const message = [
    `[SansanCodeAgent · 自选汇报]`,
    `${from.serial} 在未勾选必达汇报时，自行写给 ${to.serial}。`,
    summary ? `摘要：${summary}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  setTimeout(() => {
    queueInject({
      sessionKey: to.sessionKey,
      agentId: to.agentId,
      message,
      label: "sansan-report",
      serial: to.serial,
      via: "optional",
    });
  }, 50);
  return { ok: true, queued: true, from: from.serial, to: to.serial, message };
}

export { ensureWindow, queueInject };
