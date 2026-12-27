// 守卫状态机：非法转移一律 Denied，不存在"默认放行"。
import { Denied } from "./util.js";



export function defineMachine(spec) {
  const table = new Map();
  for (const t of spec.transitions) {
    const froms = Array.isArray(t.from) ? t.from : [t.from];
    for (const f of froms) table.set(f + "::" + t.on, t);
  }
  function legal(state) {
    const out = [];
    for (const [k] of table) {
      const [f, on] = k.split("::");
      if (f === state || f === "*") out.push(on);
    }
    return out;
  }
  function next(state, event, ctx = {}) {
    const t = table.get(state + "::" + event) || table.get("*::" + event);
    if (!t) {
      throw new Denied(
        spec.name + ".illegal",
        spec.name + " 当前状态「" + state + "」不允许「" + event + "」",
        legal(state).map((e) => spec.name + "." + e),
      );
    }
    const reasons = t.guard ? t.guard(ctx) || [] : [];
    if (reasons.length) throw new Denied(spec.name + "." + event + ".guard", reasons, ctx.nextActions || []);
    return typeof t.to === "function" ? t.to(ctx) : t.to;
  }
  return { name: spec.name, initial: spec.initial, next, legal };
}

export const RequirementMachine = defineMachine({
  name: "req",
  initial: "draft",
  transitions: [
    { from: "draft", on: "freeze", to: "frozen", guard: (c) => c.freezeProblems || [] },
    { from: "draft", on: "amend", to: "draft" },
    { from: ["frozen", "satisfied", "partial", "blocked"], on: "amend", to: "frozen", guard: (c) => c.ecnProblems || [] },
    { from: ["frozen", "partial", "blocked"], on: "done", to: "satisfied", guard: (c) => c.doneProblems || [] },
    { from: ["frozen", "partial", "blocked"], on: "partial", to: "partial", guard: (c) => c.partialProblems || [] },
    { from: ["frozen", "partial", "blocked"], on: "blocked", to: "blocked", guard: (c) => c.blockedProblems || [] },
    { from: ["frozen", "partial", "blocked"], on: "in_progress", to: (c) => c.current || "frozen" },
    { from: ["draft", "frozen", "partial", "blocked", "satisfied"], on: "withdraw", to: "withdrawn", guard: (c) => c.withdrawProblems || [] },
    { from: ["draft", "frozen", "partial", "blocked"], on: "waive", to: "waived", guard: (c) => c.waiveProblems || [] },
    { from: "satisfied", on: "reopen", to: "frozen" },
  ],
});

export const WorkOrderMachine = defineMachine({
  name: "wo",
  initial: "begun",
  transitions: [
    { from: ["begun", "submitted", "verified_bad", "verified_ok"], on: "submit", to: "submitted", guard: (c) => c.submitProblems || [] },
    { from: ["submitted", "verified_ok", "verified_bad"], on: "verify", to: (c) => (c.green ? "verified_ok" : c.quarantine ? "quarantined" : "verified_bad"), guard: (c) => c.verifyProblems || [] },
    { from: "verified_ok", on: "apply", to: "applied", guard: (c) => c.applyProblems || [] },
    { from: ["applied"], on: "rollback", to: "rolledback" },
    { from: ["begun", "submitted", "verified_ok", "verified_bad", "quarantined"], on: "abandon", to: "abandoned" },
    { from: "quarantined", on: "release", to: "submitted", guard: (c) => c.releaseProblems || [] },
  ],
});
