// 状态折叠：State = fold(JOURNAL)。纯函数，崩溃恢复不需要额外状态文件（FR-09）。
// 兼容旧账本：只读导入 VOICE.jsonl（legacy 原话）、SPEC.md（legacy 需求）、PATCHES.jsonl（legacy 补丁）。
import fs from "node:fs";
import path from "node:path";
import { readJsonl, readText } from "./util.js";

export function emptyState() {
  return {
    watermark: null,
    voices: new Map(),
    voiceOrder: [],
    claims: [],
    reqs: new Map(),
    work: new Map(),
    runs: new Map(),
    reviews: [],
    decisions: new Map(), // wid -> Map(hunkKey -> {decision, by, at})
    signoffs: [],
    checksFrozen: null,
    presents: [],
    errors: [],
    lastAppliedAt: null,
    legacy: { voices: 0, reqs: 0, patches: [] },
    seq: 0,
  };
}

/** 旧 SPEC.md 语法（与 ledger.parseSpec 一致）。 */
export function parseLegacySpec(text) {
  const out = [];
  let cur = null;
  const splitList = (v) => String(v).split(/[；;、,，|]/).map((s) => s.trim()).filter(Boolean);
  for (const raw of String(text).replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.trim();
    const h = /^##\s+(R\d+)\s*[·:：]\s*(.*)$/.exec(line);
    if (h) {
      cur = { id: h[1], title: h[2].trim(), quote: "", source: "", must: [], mustNot: [], items: [] };
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    const kv = /^[-*]\s*(原话|出处|必须|不要|子项|quote|source|must|must_not|items|sub)\s*[:：]\s*(.*)$/.exec(line);
    if (!kv) continue;
    const [, key, val] = kv;
    if (key === "原话" || key === "quote") cur.quote = val.trim();
    else if (key === "出处" || key === "source") cur.source = val.trim();
    else if (key === "必须" || key === "must") cur.must = splitList(val);
    else if (key === "不要" || key === "must_not") cur.mustNot = splitList(val);
    else cur.items = splitList(val);
  }
  return out;
}

function importLegacy(st, root) {
  const wd = path.join(root, ".warden");
  const vfile = path.join(wd, "VOICE.jsonl");
  let n = 0;
  for (const r of readJsonl(vfile)) {
    if (!r || typeof r.text !== "string") continue;
    if (r.kind && r.kind !== "user") continue;
    n++;
    const vid = "L" + n;
    st.voices.set(vid, { vid, sessionKey: String(r.session ?? "legacy"), messageId: r.seq != null ? String(r.seq) : null, at: r.at || null, text: r.text, source: "legacy", aiSpans: [], binding: false });
    st.voiceOrder.push(vid);
  }
  st.legacy.voices = n;
  const spec = path.join(wd, "SPEC.md");
  if (fs.existsSync(spec)) {
    for (const s of parseLegacySpec(readText(spec))) {
      if (st.reqs.has(s.id)) continue;
      st.reqs.set(s.id, {
        rid: s.id, title: s.title, quotes: [], legacyQuote: s.quote, must: s.must, mustNot: s.mustNot, items: s.items,
        acceptance: [], state: "frozen", version: 1, frozenAt: null, origin: "legacy", drift: [], rounds: [], owners: [],
      });
      st.legacy.reqs++;
    }
  }
  // 旧补丁：只读展示其最后一步
  const pfile = path.join(wd, "PATCHES.jsonl");
  const byId = new Map();
  for (const r of readJsonl(pfile)) if (r && r.id) byId.set(r.id, r.step);
  st.legacy.patches = [...byId].map(([id, step]) => ({ id, step }));
}

const TERMINAL_WO = new Set(["applied", "rolledback", "abandoned"]);
export function isOpenWo(w) {
  return !TERMINAL_WO.has(w.state);
}

export function hunkKey(file, hunkId) {
  return file + "#" + hunkId;
}

export function fold(records, root) {
  const st = emptyState();
  if (root) importLegacy(st, root);
  for (const r of records) {
    st.seq = r.seq;
    const d = r.data || {};
    switch (r.type) {
      case "kernel.init":
        if (!st.watermark) st.watermark = d.watermark;
        break;
      case "watermark.set":
        st.watermark = d.since;
        for (const v of st.voices.values()) v.binding = false;
        break;
      case "voice.captured": {
        // 接管（kernel.init）之后宿主捕获的原话一律设闸；人类重设水位线可把之前的降为只计数
        st.voices.set(d.vid, { ...d, seq: r.seq, binding: d.source !== "legacy" });
        st.voiceOrder.push(d.vid);
        break;
      }
      case "claim.added":
        st.claims.push({ ...d, at: r.at });
        break;
      case "req.proposed":
        st.reqs.set(d.rid, {
          rid: d.rid, title: d.title, quotes: d.quotes || [], must: d.must || [], mustNot: d.mustNot || [], items: d.items || [],
          acceptance: d.acceptance || [], state: "draft", version: 1, frozenAt: null, origin: "kernel", drift: d.drift || [],
          rounds: [], owners: [d.by].filter(Boolean), proposedAt: r.at, problems: d.problems || [],
        });
        break;
      case "req.frozen": {
        const q = st.reqs.get(d.rid);
        if (q) {
          q.state = "frozen";
          q.frozenAt = r.at;
          q.frozenSeq = r.seq;
          q.problems = [];
        }
        break;
      }
      case "req.amended": {
        const q = st.reqs.get(d.rid);
        if (q) {
          Object.assign(q, d.changes || {});
          q.version = (q.version || 1) + (q.state === "draft" ? 0 : 1);
          if (q.state !== "draft") {
            q.state = "frozen";
            q.frozenAt = r.at;
            q.frozenSeq = r.seq;
          }
          q.ecn = q.ecn || [];
          q.ecn.push({ at: r.at, basis: d.basis || null, by: d.by, human: !!d.human, changes: Object.keys(d.changes || {}) });
          if (d.drift) q.drift = d.drift;
        }
        break;
      }
      case "req.status": {
        const q = st.reqs.get(d.rid);
        if (q) {
          q.state = d.to;
          q.rounds.push({ ...d, at: r.at });
          if (d.by && !q.owners.includes(d.by)) q.owners.push(d.by);
        }
        break;
      }
      case "wo.begun":
        st.work.set(d.wid, { wid: d.wid, rids: d.rids || [], files: d.files, author: d.by, state: "begun", hunks: {}, redCount: 0, runs: [], begunAt: r.at, overlaps: d.overlaps || [] });
        break;
      case "wo.submitted": {
        const w = st.work.get(d.wid);
        if (w) {
          w.state = "submitted";
          w.hunks = d.hunks;
          w.submittedAt = r.at;
        }
        break;
      }
      case "wo.verified": {
        const w = st.work.get(d.wid);
        if (w) {
          w.state = d.to;
          w.runs.push(...(d.runIds || []));
          w.lastVerify = { at: r.at, green: d.green, fingerprint: d.fingerprint, decisionsSha: d.decisionsSha, runIds: d.runIds, by: d.by, role: d.role };
          if (!d.green) w.redCount = (w.redCount || 0) + 1;
        }
        break;
      }
      case "wo.applied": {
        const w = st.work.get(d.wid);
        if (w) {
          w.state = "applied";
          w.applied = { at: r.at, files: d.files };
          st.lastAppliedAt = r.at;
          st.lastAppliedSeq = r.seq;
        }
        break;
      }
      case "wo.rolledback": {
        const w = st.work.get(d.wid);
        if (w) {
          w.state = "rolledback";
          w.rolledback = { at: r.at, why: d.why || "" };
          st.lastAppliedAt = r.at;
        }
        break;
      }
      case "wo.abandoned": {
        const w = st.work.get(d.wid);
        if (w) {
          w.state = "abandoned";
          w.abandoned = { at: r.at, why: d.why || "" };
        } else if (d.legacy) {
          st.legacy.patches = st.legacy.patches.map((p) => (p.id === d.wid ? { ...p, step: "abandoned" } : p));
        }
        break;
      }
      case "wo.released": {
        const w = st.work.get(d.wid);
        if (w) {
          w.state = "submitted";
          w.redCount = 0;
        }
        break;
      }
      case "run.done":
        st.runs.set(d.runId, { ...d, seq: r.seq, at: r.at });
        break;
      case "hunk.decided": {
        if (!st.decisions.has(d.wid)) st.decisions.set(d.wid, new Map());
        st.decisions.get(d.wid).set(hunkKey(d.file, d.hunk), { decision: d.decision, by: d.by, at: r.at });
        break;
      }
      case "review.added":
        st.reviews.push({ ...d, at: r.at });
        break;
      case "signoff.added":
        st.signoffs.push({ ...d, seq: r.seq, at: r.at });
        break;
      case "checks.frozen":
        st.checksFrozen = { sha: d.sha, at: r.at, by: d.by };
        break;
      case "present.done":
        st.presents.push({ ...d, at: r.at });
        break;
      case "kernel.error":
        st.errors.push({ ...d, at: r.at });
        break;
      default:
        break;
    }
  }
  return st;
}
