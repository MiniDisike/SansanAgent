import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

/**
 * Static protocol last. Verbatim user sentences from c0bb7cd team-guard.mjs
 * (9.26V1), plus R32 quote from 7bc65b6 patch-pipeline.mjs header.
 * Models must not rewrite this file; host hashes it.
 */
export const PROTOCOL_TEXT = `# 任务监督协议（主机哈希，模型不可改）

这不是风格建议。闸在 Gateway 工具策略里。check 红了不许说完成；空 done 会被拒。

## R32 · 直线动作（10.4 patch-pipeline）

用户逐字（2026-09-24）：
「**派子代理进行逐条的修改**，但要**复制修改**，改完**派角色检查**，确认无误才**替换**。
这里是几个直线动作要固定，不能遗留，比如**复制改完不检查**，
或者**检查了不替换现有的等于没做**。」

机制：patch_pipeline begin → dispatch → verify → apply。status 红 ⇒ 不许说做完了。

## R33 · 不许空等拍板（c0bb7cd 逐字）

用户逐字：「按照我们最开始的设置，这一步应该自动开始」
任务书原文：「收集的资料已经足够多了。**派子代理进行逐条的修改**」

★ 直线动作必须自动推进 —— 不许停下来等用户拍板。
遇到规则与用户原话冲突：先按用户原话把活干完，再把冲突如实报出来让他裁（别让他先拍板才肯动手）。

## R34 · 放权开关（c0bb7cd 逐字）

用户逐字：「我想这个功能做一个可以勾选的功能，相当于一种放权功能」
默认 off（.warden/autonomy.json）。勾上才自动推进。放权不解除任何闸。

## 交接

改过文件却不写交接.md ⇒ 下一轮 mutate / present / done 被拒；回合结束会塞一条可抄命令（上限 1/回合、2/会话）。不因 check 红而空转（I60）。

## 原话锁

SPEC.md 的「原话」必须在 VOICE.jsonl 的 kind=user 语料里 squash 命中。语料空 ⇒ check 失败，不许改写原话去凑。
`;

export function protocolHash(text = PROTOCOL_TEXT) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

export function protocolPath(root) {
  return path.join(root, ".warden", "PROTOCOL.md");
}

export function ensureProtocol(root) {
  const p = protocolPath(root);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const onDisk = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
  if (onDisk !== PROTOCOL_TEXT) {
    fs.writeFileSync(p, PROTOCOL_TEXT);
  }
  return { path: p, hash: protocolHash(PROTOCOL_TEXT) };
}

export function protocolIntact(root) {
  const p = protocolPath(root);
  if (!fs.existsSync(p)) return { ok: false, reason: "PROTOCOL.md missing" };
  const body = fs.readFileSync(p, "utf8");
  if (body !== PROTOCOL_TEXT) {
    return { ok: false, reason: "PROTOCOL.md hash mismatch — gate file was rewritten" };
  }
  return { ok: true, hash: protocolHash(body) };
}
