// 跨月 / 跨窗口的真实身份、注意事项与长期需求简报（版本号 + 强制送达 + 版本对齐）
// 数据：stateDir/profiles/<项目键>/JOURNAL.jsonl（HMAC 哈希链、跨进程锁，工作区外，模型不可改）。
// 写入只允许人类/操作台（actor.kind === "human"）；模型与外部 AI 只能读取和确认送达。
import path from "node:path";
import { Journal } from "./journal.js";
import { Denied, sha256 } from "./util.js";

const isHuman = (a) => a && a.kind === "human";

/** 简报目标键：内部窗口 = sessionKey；外部 AI = "ext:<agentId>"；也可用 "ext:*"、"agent:main:*"、"*" 这类模式 */
export function matchTarget(pattern, key) {
  if (pattern === "*" || pattern === key) return true;
  if (pattern.endsWith("*")) return String(key).startsWith(pattern.slice(0, -1));
  return false;
}

function specificity(p) {
  return p === "*" ? 0 : p.endsWith("*") ? p.length : 10000 + p.length;
}

export function foldProfiles(records) {
  const st = { profileRev: 0, profiles: new Map(), notes: new Map(), standing: new Map(), deliveries: new Map(), changes: [], nextNote: 1, nextStanding: 1 };
  for (const r of records) {
    const d = r.data || {};
    switch (r.type) {
      case "profile.set": {
        st.profileRev++;
        const prev = st.profiles.get(d.target) || {};
        st.profiles.set(d.target, { ...prev, ...d.fields, target: d.target, rev: st.profileRev, at: r.at });
        st.changes.push({ rev: st.profileRev, at: r.at, what: "身份 " + d.target + " 更新：" + Object.keys(d.fields || {}).join("、") });
        break;
      }
      case "profile.removed":
        st.profileRev++;
        st.profiles.delete(d.target);
        st.changes.push({ rev: st.profileRev, at: r.at, what: "身份 " + d.target + " 已删除" });
        break;
      case "note.upsert": {
        st.profileRev++;
        const id = d.id || "N" + st.nextNote++;
        if (!d.id) d.id = id;
        const prev = st.notes.get(id);
        st.notes.set(id, { id, target: d.target || "*", text: d.text, active: d.active !== false, ver: (prev ? prev.ver : 0) + 1, rev: st.profileRev, at: r.at });
        st.changes.push({ rev: st.profileRev, at: r.at, what: (prev ? "注意事项 " + id + " 修改为：" : "新增注意事项 " + id + "：") + (d.active === false ? "（已停用）" : d.text) });
        break;
      }
      case "standing.upsert": {
        st.profileRev++;
        const id = d.id || "L" + st.nextStanding++;
        if (!d.id) d.id = id;
        const prev = st.standing.get(id);
        st.standing.set(id, { id, text: d.text, why: d.why || "", active: d.active !== false, ver: (prev ? prev.ver : 0) + 1, rev: st.profileRev, at: r.at, history: [...(prev ? prev.history : []), prev ? prev.text : null].filter(Boolean) });
        st.changes.push({ rev: st.profileRev, at: r.at, what: (prev ? "长期需求 " + id + " 改为：" : "新增长期需求 " + id + "：") + (d.active === false ? "（已撤销）" : d.text) });
        break;
      }
      case "delivery.ack":
        st.deliveries.set(d.actorKey, { rev: d.rev, digest: d.digest, via: d.via, at: r.at, seq: r.seq });
        break;
      case "delivery.reset":
        st.deliveries.delete(d.actorKey);
        break;
      default:
        break;
    }
  }
  return st;
}

export class Profiles {
  /** @param {{stateDir:string, root?:string}} o  root 省略 = 全局（跨项目） */
  constructor({ stateDir, root = "" }) {
    if (!stateDir) throw new Error("profiles: stateDir 必填");
    const key = root ? sha256(path.resolve(root).toLowerCase()).slice(0, 16) : "global";
    this.dir = path.join(stateDir, "profiles", key);
    this.journal = new Journal(path.join(this.dir, "JOURNAL.jsonl"), path.join(stateDir, "keys", "profiles-" + key + ".key"));
    this._st = null;
    this._seq = -1;
  }

  state() {
    const recs = this.journal.records();
    const seq = recs.length ? recs[recs.length - 1].seq : 0;
    if (!this._st || seq !== this._seq) {
      this._st = foldProfiles(recs);
      this._seq = seq;
    }
    return this._st;
  }

  _human(actor, what) {
    if (!isHuman(actor)) throw new Denied("profiles.human_only", what + " 只能由用户在 Sansan 桌面端 / 操作台修改；模型和外部 AI 只能读取。");
    const v = this.journal.verify();
    if (!v.ok) throw new Denied("profiles.broken", "身份/长期需求账本断链（" + v.why + "）：拒绝写入。");
  }

  // ── 人类编辑（立即生效：rev 递增，所有窗口/外部 AI 下一次动作前必须重新送达） ──
  setProfile({ target, name, role, duty, rules }, actor) {
    this._human(actor, "身份");
    if (!target) throw new Denied("profiles.target", "target 必填（sessionKey / ext:<agentId> / 模式*）");
    const fields = {};
    for (const [k, v] of Object.entries({ name, role, duty, rules })) if (v !== undefined) fields[k] = v;
    return this.journal.append("profile.set", actor, { target, fields });
  }

  removeProfile({ target }, actor) {
    this._human(actor, "身份");
    return this.journal.append("profile.removed", actor, { target });
  }

  upsertNote({ id, target = "*", text, active = true }, actor) {
    this._human(actor, "注意事项");
    if (!id && !String(text || "").trim()) throw new Denied("profiles.text", "注意事项内容为空");
    return this.journal.append("note.upsert", actor, (recs) => {
      const st = foldProfiles(recs);
      return { id: id || "N" + st.nextNote, target, text: text ?? (st.notes.get(id) || {}).text, active };
    });
  }

  upsertStanding({ id, text, why = "", active = true }, actor) {
    this._human(actor, "长期需求");
    if (!id && !String(text || "").trim()) throw new Denied("profiles.text", "长期需求内容为空");
    return this.journal.append("standing.upsert", actor, (recs) => {
      const st = foldProfiles(recs);
      return { id: id || "L" + st.nextStanding, text: text ?? (st.standing.get(id) || {}).text, why, active };
    });
  }

  // ── 简报 ──
  /** 解析某个执行者（窗口/外部 AI）此刻应得的身份：精确 > 最长前缀模式 > "*" 逐层合并 */
  identityFor(actorKey) {
    const st = this.state();
    const hits = [...st.profiles.values()].filter((p) => matchTarget(p.target, actorKey)).sort((a, b) => specificity(a.target) - specificity(b.target));
    const merged = {};
    for (const h of hits) for (const k of ["name", "role", "duty", "rules"]) if (h[k] !== undefined && h[k] !== "") merged[k] = h[k];
    return { ...merged, sources: hits.map((h) => h.target) };
  }

  

  pack(actorKey, { kernel = null, roster = "", forms = null } = {}) {
    const st = this.state();
    const identity = this.identityFor(actorKey);
    const notes = [...st.notes.values()].filter((n) => n.active && matchTarget(n.target, actorKey));
    const standing = [...st.standing.values()].filter((s) => s.active);
    let reqs = [];
    let reqRev = 0;
    if (kernel) {
      const ks = kernel.state();
      // 自己刚做的需求变更（同一 actorKey 发起）不会让自己失配：只对「别人/用户」改的需求要求重新送达
      let lastAuthor = null;
      for (const r of kernel.journal.records()) {
        if (!/^req\./.test(r.type)) continue;
        const author = r.actor?.kind === "kernel" ? lastAuthor : r.actor?.sessionKey || r.actor?.kind || "?";
        lastAuthor = author;
        if (author !== actorKey) reqRev = r.seq;
      }
      reqs = [...ks.reqs.values()]
        .filter((q) => q.state === "frozen" || q.state === "draft")
        .map((q) => ({ rid: q.rid, title: q.title, version: q.version, state: q.state, must: q.must || [], mustNot: q.mustNot || [] }));
    }
    // 常设表单（roles 插件里用户已经在用的「表单1 必读 / 表单2 规则」）也纳入版本：用户在界面改表单 ⇒ rev 变 ⇒ 强制重发
    const formsHash = forms && forms.hash && String(forms.text || "").trim() ? String(forms.hash).slice(0, 8) : "";
    const rev = "P" + st.profileRev + ".R" + reqRev + (formsHash ? ".F" + formsHash : "");
    const delivered = st.deliveries.get(actorKey) || null;
    const since = delivered ? Number(/^P(\d+)/.exec(delivered.rev || "")?.[1] || 0) : 0;
    const changes = st.changes.filter((c) => c.rev > since).slice(-12);
    const body = { actorKey, rev, identity, roster, notes, standing, reqs, changes, formsText: formsHash ? String(forms.text) : "" };
    const digest = sha256(JSON.stringify({ rev, identity, notes, standing })).slice(0, 16);
    return { ...body, digest, text: renderPack(body, digest), empty: (st.profileRev === 0 && reqRev === 0 && !formsHash) || (!identity.sources.length && !notes.length && !standing.length && !reqs.length && !changes.length && !formsHash) };
  }

  delivered(actorKey) {
    return this.state().deliveries.get(actorKey) || null;
  }

  /** 送达确认（宿主注入后 / 外部 AI 拉取后调用）；actor 是宿主，不是模型 */
  ack(actorKey, { rev, digest, via }) {
    const cur = this.delivered(actorKey);
    if (cur && cur.rev === rev && cur.digest === digest) return cur;
    this.journal.append("delivery.ack", { kind: "host", id: via || "host" }, { actorKey, rev, digest, via: via || "host" });
    return this.delivered(actorKey);
  }

  /** 压缩 / 新会话：作废已送达记录，强迫下一轮重新送达完整简报 */
  reset(actorKey, why = "") {
    if (!this.delivered(actorKey)) return false;
    this.journal.append("delivery.reset", { kind: "host", id: "host" }, { actorKey, why });
    return true;
  }

  /** 版本对齐：当前执行者是否拿到了最新 rev+digest */
  aligned(actorKey, opts = {}) {
    const p = this.pack(actorKey, opts);
    if (p.empty) return { ok: true, pack: p };
    const d = this.delivered(actorKey);
    return { ok: !!d && d.rev === p.rev && d.digest === p.digest, delivered: d, pack: p };
  }
}

export function renderPack(b, digest) {
  const L = ["【Sansan 长期简报 rev " + b.rev + " · " + digest + "】（宿主注入，模型不可修改；改动请让用户在 Sansan 里改）"];
  const id = b.identity || {};
  if (id.sources && id.sources.length) {
    L.push("身份：" + [id.name, id.role].filter(Boolean).join(" / "));
    if (id.duty) L.push("职责：" + id.duty);
    if (id.rules) L.push("规矩：" + id.rules);
  }
  if (b.roster) L.push(b.roster);
  if (b.notes.length) {
    L.push("注意事项：");
    for (const n of b.notes) L.push("- [" + n.id + " v" + n.ver + "] " + n.text);
  }
  if (b.standing.length) {
    L.push("长期需求（跨窗口持续有效）：");
    for (const s of b.standing) L.push("- [" + s.id + " v" + s.ver + "] " + s.text + (s.why ? "（" + s.why + "）" : ""));
  }
  if (b.reqs.length) {
    L.push("需求账本（生效版本）：");
    for (const q of b.reqs) L.push("- " + q.rid + " v" + q.version + " " + q.state + "：" + q.title + (q.mustNot.length ? "；不要：" + q.mustNot.join("、") : ""));
  }
  if (b.formsText) {
    L.push("常设表单（用户在 Sansan 表单里维护）：");
    L.push(b.formsText.length > 1500 ? b.formsText.slice(0, 1490) + "…（全文：standing_forms）" : b.formsText);
  }
  if (b.changes.length) {
    L.push("自你上次收到以来的最新变更：");
    for (const c of b.changes) L.push("- P" + c.rev + " " + c.what);
  }
  return L.join("\n");
}
