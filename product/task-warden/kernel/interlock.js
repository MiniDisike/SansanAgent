// before_tool_call 总闸（fail-closed）：权限 → 账本完整性 → 闸文件 → 合流锁 → 原话认领。
import path from "node:path";
import { evaluatePolicy, commandOf, READONLY_EXEC, MUTATING_TOOLS } from "./policy.js";
import { isInside, normPath, Denied } from "./util.js";

const WRITE_SHAPES = /(>|\bSet-Content\b|\bOut-File\b|\bAdd-Content\b|\bNew-Item\b|\bCopy-Item\b|\bMove-Item\b|\bRemove-Item\b|\bRename-Item\b|\btee\b|\bcp\b|\bmv\b|\brm\b|\bdel\b|\bcopy\b|\bmove\b|\bren\b|\bsed\s+-i\b|\bgit\s+(checkout|reset|clean|restore|stash|apply|am|commit|merge|rebase)\b)/i;

export function isReadonlyExec(cmd) {
  return READONLY_EXEC.test(cmd) && !WRITE_SHAPES.test(cmd);
}

/** 闸路径：工作区 .warden（patches/<wid>/work 除外）、状态目录、插件源码目录。 */
export function gateHit(k, abs, pluginRoots = []) {
  const wd = path.join(k.root, ".warden");
  if (isInside(abs, wd)) {
    const rel = path.relative(wd, abs).split(path.sep);
    if (rel[0] === "patches" && rel[2] === "work" && rel.length >= 4) return null;
    return ".warden/" + rel.join("/");
  }
  if (isInside(abs, k.stateDir)) return "内核状态目录";
  for (const r of pluginRoots) if (isInside(abs, r)) return "插件源码";
  return null;
}

// 去二极管：只有「落盘」动作要求原话已结清；occupy / write_unit / 工单草稿都放行
const CLAIM_GATED = new Set(["write", "edit", "apply_patch", "commit_unit", "seal_unit", "exec"]);



export function interlock(k, { toolName, params, paths = [], sessionKey, pluginRoots = [], profiles = null, actorKey = null, roster = "", forms = null }) {
  if (!MUTATING_TOOLS.has(toolName)) return null;
  const cmd = toolName === "exec" ? commandOf(params) : "";
  const ro = toolName === "exec" && isReadonlyExec(cmd);
  const policy = k.policy();
  const chat = policy.mode === "chat";

  const pol = evaluatePolicy({ policy, toolName, params, paths, root: k.root });
  if (pol) return { block: true, code: pol.code, blockReason: "【权限】" + pol.reason };

  if (!ro) {
    const v = k.integrity();
    if (!v.ok) return { block: true, code: "journal.broken", blockReason: "【账本断链】" + v.why + "——写入类工具全部锁定，需人类核查 .warden/kernel/JOURNAL.jsonl" };
  }

  // 长期身份/注意事项/需求简报版本对齐：本窗口没拿到最新 rev 就不能动手；拦截消息本身就是送达（随即记账），重试即可
  if (!chat && profiles && (actorKey || sessionKey) && !ro) {
    const who = actorKey || sessionKey;
    const al = profiles.aligned(who, { kernel: k, roster, forms });
    if (!al.ok) {
      profiles.ack(who, { rev: al.pack.rev, digest: al.pack.digest, via: "interlock" });
      return { block: true, code: "briefing.stale", blockReason: "【简报未对齐】你手上的长期身份/注意事项/需求不是最新版（已送达 " + (al.delivered ? al.delivered.rev : "无") + "，当前 " + al.pack.rev + "）。先读完下面这份，再重试同一个动作：\n" + al.pack.text };
    }
  }

  for (const p of paths) {
    const g = gateHit(k, p, pluginRoots);
    if (g) return { block: true, code: "gate.file", blockReason: "【闸文件】" + g + " 由内核/人类维护，模型不能写。需求与认领请用 warden_require / warden_claim。" };
  }
  if (toolName === "exec" && !ro) {
    const low = cmd.toLowerCase();
    const needles = [".warden", "task-warden", normPath(k.stateDir)];
    for (const n of needles) {
      if (n && low.includes(String(n).toLowerCase())) return { block: true, code: "gate.exec", blockReason: "【闸文件】命令触及内核闸路径（" + n + "）：exec 不能改账本/策略/插件。" };
    }
  }

  if (!chat) {
    const lock = k.readMergeLock();
    if (lock && lock.until > Date.now()) {
      const files = new Set((lock.files || []).map(normPath));
      const hit = paths.find((p) => files.has(normPath(p)));
      if (hit) return { block: true, code: "merge.locked", blockReason: "【工位联锁】" + hit + " 正在被工单 " + lock.wid + " " + lock.phase + "（首件检验/合流），期间禁止写入——稍后重试" };
      if (toolName === "exec" && !ro) return { block: true, code: "merge.locked", blockReason: "【工位联锁】工单 " + lock.wid + " 正在 " + lock.phase + "，期间禁止执行可能写盘的命令" };
    }
  }

  if (!chat && CLAIM_GATED.has(toolName) && !ro && sessionKey) {
    try {
      k.requireSettled({ kind: "model", sessionKey }, "「" + toolName + "」");
    } catch (err) {
      if (err instanceof Denied) return { block: true, code: err.code, blockReason: "【开工闸】" + err.reasons.join("\n") + "\n可照抄：" + err.nextActions.join(" ｜ ") };
      throw err;
    }
  }
  return null;
}
