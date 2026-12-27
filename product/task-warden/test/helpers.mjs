import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Kernel } from "../kernel/index.js";

export const HOST = { kind: "host" };
export const HUMAN = { kind: "human", sessionKey: "human" };
export const A = { kind: "model", sessionKey: "agent:main:A" };
export const B = { kind: "model", sessionKey: "agent:main:B" };

/** 每个用例独立工程根 + 独立状态目录（不读 cwd，不串账：cwd 事故的教训）。 */
export function sandbox(name, { files = {}, checks = null } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "sansan-kernel-" + name + "-"));
  const root = path.join(base, "proj");
  const stateDir = path.join(base, "state");
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const f = path.join(root, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
  }
  if (checks) {
    fs.mkdirSync(path.join(root, ".warden"), { recursive: true });
    fs.writeFileSync(path.join(root, ".warden", "verify.json"), JSON.stringify({ checks }));
  }
  const k = new Kernel({ root, stateDir });
  return { base, root, stateDir, k, file: (rel) => path.join(root, rel), read: (rel) => fs.readFileSync(path.join(root, rel), "utf8") };
}

/** 检具：a.js 里出现 BAD 就红灯。 */
export const NO_BAD = [{ id: "test", argv: ["node", "-e", "const fs=require('fs');const t=fs.readFileSync('a.js','utf8');process.exit(t.includes('BAD')?1:0)"] }];

export function said(k, text, who = A, extra = {}) {
  return k.captureVoice({ sessionKey: who.sessionKey, text, messageId: extra.messageId, assistantText: extra.assistantText || "" }, HOST);
}

export function editWork(k, wid, rel, fn) {
  const w = k.state().work.get(wid);
  const f = w.files.find((x) => x.path === rel);
  const p = k.workFile(wid, f);
  fs.writeFileSync(p, fn(fs.readFileSync(p, "utf8")));
}

export function throwsCode(fn, code) {
  try {
    fn();
  } catch (err) {
    if (err.code === code) return err;
    throw new Error("期望 " + code + "，实际 " + (err.code || err.message));
  }
  throw new Error("期望抛出 " + code + "，但没有抛");
}

export async function rejectsCode(p, code) {
  try {
    await p;
  } catch (err) {
    if (err.code === code) return err;
    throw new Error("期望 " + code + "，实际 " + (err.code || err.message));
  }
  throw new Error("期望抛出 " + code + "，但没有抛");
}
