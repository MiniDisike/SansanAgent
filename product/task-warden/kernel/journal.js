// 追加式事件日志：prev 哈希链 + HMAC。事实只能追加，任何改写都能被 verify() 检出。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { sha256, hmac, canonical, readText, ensureDir, withFileLock, atomicWrite } from "./util.js";

export const GENESIS = "0".repeat(64);

export function loadOrCreateKey(keyFile) {
  if (fs.existsSync(keyFile)) {
    const k = fs.readFileSync(keyFile, "utf8").trim();
    if (k.length >= 32) return k;
  }
  ensureDir(path.dirname(keyFile));
  const k = crypto.randomBytes(32).toString("hex");
  try {
    fs.writeFileSync(keyFile, k, { flag: "wx" });
    return k;
  } catch {
    return fs.readFileSync(keyFile, "utf8").trim();
  }
}

export class Journal {
  

  constructor(file, keyFile) {
    this.file = file;
    this.lockFile = file + ".lock";
    this.key = loadOrCreateKey(keyFile);
    this._cache = null;
  }

  _parse() {
    if (!fs.existsSync(this.file)) return { records: [], bad: [] };
    const st = fs.statSync(this.file);
    if (this._cache && this._cache.size === st.size && this._cache.mtimeMs === st.mtimeMs) return this._cache.value;
    const records = [];
    const bad = [];
    readText(this.file)
      .split(/\r?\n/)
      .forEach((line, i) => {
        const s = line.trim();
        if (!s) return;
        try {
          records.push(JSON.parse(s));
        } catch {
          bad.push({ line: i + 1, why: "不是合法 JSON" });
        }
      });
    const value = { records, bad };
    this._cache = { size: st.size, mtimeMs: st.mtimeMs, value };
    return value;
  }

  records() {
    return this._parse().records;
  }

  /** 校验整条链：序号连续、prev 相接、hash 正确、HMAC 正确。 */
  verify() {
    const { records, bad } = this._parse();
    if (bad.length) return { ok: false, brokenAt: bad[0].line, why: "第 " + bad[0].line + " 行" + bad[0].why, count: records.length };
    let prev = GENESIS;
    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      const { hash, mac, ...body } = r;
      if (body.seq !== i + 1) return { ok: false, brokenAt: i + 1, why: "序号不连续（期望 " + (i + 1) + "，实际 " + body.seq + "）", count: records.length };
      if (body.prev !== prev) return { ok: false, brokenAt: i + 1, why: "prev 哈希断链", count: records.length };
      const h = sha256(canonical(body));
      if (h !== hash) return { ok: false, brokenAt: i + 1, why: "记录内容被改写（hash 不符）", count: records.length };
      if (hmac(this.key, h) !== mac) return { ok: false, brokenAt: i + 1, why: "HMAC 不符（记录不是内核写的）", count: records.length };
      prev = hash;
    }
    return { ok: true, count: records.length, head: prev };
  }

  

  append(type, actor, data) {
    return withFileLock(this.lockFile, () => {
      this._cache = null;
      const { records } = this._parse();
      const last = records[records.length - 1];
      if (typeof data === "function") data = data(records);
      const body = {
        seq: (last?.seq ?? 0) + 1,
        at: new Date().toISOString(),
        type,
        actor: actor || { kind: "kernel" },
        data: data ?? {},
        prev: last?.hash ?? GENESIS,
      };
      const hash = sha256(canonical(body));
      const rec = { ...body, hash, mac: hmac(this.key, hash) };
      ensureDir(path.dirname(this.file));
      fs.appendFileSync(this.file, JSON.stringify(rec) + "\n", "utf8");
      this._cache = null;
      return rec;
    });
  }
}

export { atomicWrite };
