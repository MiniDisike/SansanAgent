import fs from "node:fs";
import path from "node:path";
import { status as pipelineStatus } from "./pipeline.js";

export const WARDEN_DIR = ".warden";

export function deBom(s) {
  return String(s ?? "").replace(/^\uFEFF/, "");
}

export function squash(s) {
  return String(s ?? "").replace(/\s+/g, "");
}

function splitList(v) {
  return String(v)
    .split(/[；;、,，|]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Identical heading/field grammar to 10.4 warden.mjs parseSpec. */
export function parseSpec(text) {
  text = deBom(text);
  const out = [];
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const h = /^##\s+(R\d+)\s*[·:：]\s*(.*)$/.exec(line);
    if (h) {
      cur = {
        id: h[1],
        title: h[2].trim(),
        quote: "",
        source: "",
        why: "",
        must: [],
        mustNot: [],
        locked: "",
        items: [],
      };
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    const kv =
      /^[-*]\s*(原话|出处|为什么|必须|不要|锁定|子项|quote|source|why|must|must_not|locked|items|sub)\s*[:：]\s*(.*)$/.exec(
        line,
      );
    if (!kv) continue;
    const key = kv[1];
    const val = kv[2].trim();
    if (key === "原话" || key === "quote") cur.quote = val;
    else if (key === "出处" || key === "source") cur.source = val;
    else if (key === "为什么" || key === "why") cur.why = val;
    else if (key === "必须" || key === "must") cur.must = splitList(val);
    else if (key === "不要" || key === "must_not") cur.mustNot = splitList(val);
    else if (key === "锁定" || key === "locked") cur.locked = val;
    else if (key === "子项" || key === "items" || key === "sub") cur.items = splitList(val);
  }
  return out;
}

export function findRoot(start) {
  const fallback = "/agent/sand/shared-workspace";
  let dir = start || process.cwd();
  for (let i = 0; i < 10; i++) {
    if (fs.existsSync(path.join(dir, WARDEN_DIR, "SPEC.md"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (fs.existsSync(path.join(fallback, WARDEN_DIR, "SPEC.md"))) return fallback;
  return start || fallback;
}

export function wardenDir(root) {
  return path.join(root, WARDEN_DIR);
}

export function specPath(root) {
  return path.join(wardenDir(root), "SPEC.md");
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of deBom(fs.readFileSync(file, "utf8")).split(/\r?\n/)) {
    const s = line.trim();
    if (!s.startsWith("{")) continue;
    try {
      out.push(JSON.parse(s));
    } catch {
      /* skip bad line */
    }
  }
  return out;
}

function appendJsonl(file, rec) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(rec) + "\n", "utf8");
}

/** True-user corpus only. Steer / inject / assistant must not mint 原话. */
export function userCorpus(root) {
  const rows = readJsonl(path.join(wardenDir(root), "VOICE.jsonl"));
  return rows
    .filter((r) => r && r.kind === "user" && typeof r.text === "string")
    .map((r) => r.text)
    .join("\n")
    .replace(/\s+/g, "");
}

export function loadSpec(root) {
  const p = specPath(root);
  if (!fs.existsSync(p)) return [];
  return parseSpec(fs.readFileSync(p, "utf8"));
}

export function loadRounds(root) {
  return readJsonl(path.join(wardenDir(root), "ROUNDS.jsonl"));
}

export function loadRecon(root) {
  return readJsonl(path.join(wardenDir(root), "RECON.jsonl"));
}

export function loadBrain(root) {
  return readJsonl(path.join(wardenDir(root), "BRAIN.jsonl"));
}

export function lastCheckPath(root) {
  return path.join(wardenDir(root), "LAST-CHECK.json");
}

export function readLastCheck(root) {
  const p = lastCheckPath(root);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(deBom(fs.readFileSync(p, "utf8")));
  } catch {
    return null;
  }
}

export function writeLastCheck(root, rec) {
  fs.mkdirSync(wardenDir(root), { recursive: true });
  fs.writeFileSync(lastCheckPath(root), JSON.stringify(rec, null, 2));
}

/**
 * Port of 10.4 check() verbatim lock + empty-corpus fail + empty-shell rounds.
 * Role-registry audit is not ported (OpenClaw already has named agents).
 */
export function check(root) {
  const fails = [];
  const warns = [];
  const dir = wardenDir(root);
  const specFile = specPath(root);
  if (!fs.existsSync(specFile)) {
    fails.push(`[结构] 缺 ${WARDEN_DIR}/SPEC.md —— 先把用户需求逐字锁进去。`);
    return { ok: false, exit: 1, fails, warns, spec: [], rounds: [] };
  }
  const spec = parseSpec(fs.readFileSync(specFile, "utf8"));
  const dupIds = [...new Set(spec.map((s) => s.id).filter((id, i, arr) => arr.indexOf(id) !== i))];
  if (dupIds.length) {
    fails.push(`[结构] SPEC.md 里有重复的需求号：${dupIds.join("、")}。`);
  }
  if (!spec.length) {
    fails.push("[需求] SPEC.md 里一条需求都没有 —— 没有锁定的需求，就没法判断给的对不对。");
  }
  const corpus = userCorpus(root);
  const rounds = loadRounds(root);
  const roundsByReq = new Map();
  for (const r of rounds) {
    const k = String(r.requirement ?? "");
    if (!roundsByReq.has(k)) roundsByReq.set(k, []);
    roundsByReq.get(k).push(r);
  }

  for (const s of spec) {
    const tag = `[${s.id}]`;
    if (!s.quote || s.quote.length < 8) {
      fails.push(`${tag} 缺「原话」或太短 —— 必须逐字抄用户说过的话，不是总结。`);
    }
    if (!s.source) fails.push(`${tag} 缺「出处」。`);
    if (!s.must.length && !s.mustNot.length) {
      fails.push(`${tag} 「必须」和「不要」都是空的 —— 这条需求没法验收。`);
    }
    if (s.quote && !corpus) {
      fails.push(
        `${tag} **这次什么都没核对** —— 用户真消息语料是空的，「原话逐字比对」整段被跳过。这不等于"原话没问题"。`,
      );
    } else if (s.quote && corpus) {
      const q = s.quote.replace(/\s+/g, "");
      if (!corpus.includes(q)) {
        fails.push(
          `${tag} 你写的「原话」在这次扫到的语料里逐字找不到。三种可能：① 原话被改写了；② 出处不对；③ 这次没扫到那句话。先排除 ③，不要改写用户原话去凑。`,
        );
      }
    }
    const mine = roundsByReq.get(s.id) ?? [];
    if (!mine.length) {
      fails.push(`${tag} 从来没有哪一轮声明在推进这条需求。`);
    }
    for (const r of mine) {
      const blank =
        !String(r.delivered ?? "").trim() &&
        !String(r.evidence ?? "").trim() &&
        !String(r.why ?? "").trim();
      if (blank) {
        fails.push(`${tag} 第 ${r.round} 轮是空壳记录（delivered / evidence / why 全空）。`);
      }
      if (r.status === "done" && !String(r.evidence ?? "").trim()) {
        fails.push(`${tag} 第 ${r.round} 轮标了 done 但没给证据 —— 自称不算证据。`);
      }
      if (r.status === "partial" && !String(r.missing_half ?? "").trim()) {
        fails.push(`${tag} 第 ${r.round} 轮标了 partial 但没写哪一半没做。`);
      }
    }
  }
  const ok = fails.length === 0;
  return { ok, exit: ok ? 0 : 1, fails, warns, spec, rounds };
}

export function record(root, params) {
  const spec = loadSpec(root);
  if (!spec.length) {
    return {
      ok: false,
      exit: 2,
      error: "record 拒绝：SPEC 缺失或没有任何 ## R#。不许 record now, fill SPEC later。",
    };
  }
  const req = String(params.req || params.requirement || "").trim();
  const row = spec.find((s) => s.id === req);
  if (!row) {
    return { ok: false, exit: 2, error: `record 拒绝：${req || "(缺 --req)"} 不在 SPEC 里。` };
  }
  const status = String(params.status || "").trim();
  if (status === "done") {
    try {
      const pipe = pipelineStatus({ root });
      if (pipe.stuck && pipe.stuck.length) {
        return {
          ok: false,
          exit: 2,
          error: `done 拒绝：patch_pipeline status 红（${pipe.stuck.join(", ")}）。复制了没检查 / 检查了没替换 ⇒ 不许说做完了。`,
        };
      }
    } catch {
      /* missing pipeline ledger is not a stuck patch */
    }
    const last = readLastCheck(root);
    if (!last || last.exit !== 0) {
      return {
        ok: false,
        exit: 2,
        error: doneGateReason(),
        code: "done-gate",
      };
    }
    if (!String(params.evidence || "").trim()) {
      return { ok: false, exit: 2, error: "done 必须带 --evidence。自称不算证据。" };
    }
    for (const item of row.mustNot) {
      const av = Array.isArray(params.avoided) ? params.avoided : splitList(params.avoided || "");
      if (!av.some((a) => a === item || a.startsWith(`${item}=`))) {
        return {
          ok: false,
          exit: 2,
          error: `done 拒绝：不要项未交代：${item}。补 --avoided "不要项=怎么避开的"。`,
        };
      }
    }
    if (row.items.length) {
      const covered = Array.isArray(params.covered) ? params.covered : splitList(params.covered || "");
      for (const it of row.items) {
        if (!covered.includes(it)) {
          return { ok: false, exit: 2, error: `done 拒绝：子项未 --covered：${it}` };
        }
      }
    }
  }
  if (status === "partial" && !String(params.missing_half || "").trim()) {
    return { ok: false, exit: 2, error: "partial 必须写 --missing_half。" };
  }
  const rec = {
    at: new Date().toISOString(),
    requirement: req,
    status,
    round: Number(params.round || loadRounds(root).filter((r) => r.requirement === req).length + 1),
    delivered: params.delivered || "",
    evidence: params.evidence || "",
    why: params.why || "",
    avoided: Array.isArray(params.avoided) ? params.avoided : splitList(params.avoided || ""),
    covered: Array.isArray(params.covered) ? params.covered : splitList(params.covered || ""),
    missing_half: params.missing_half || "",
  };
  appendJsonl(path.join(wardenDir(root), "ROUNDS.jsonl"), rec);
  return { ok: true, exit: 0, record: rec };
}

export function addVoice(root, { text, source }) {
  const t = String(text || "").trim();
  if (t.length < 8) return { ok: false, error: "voice 太短。" };
  const rec = {
    at: new Date().toISOString(),
    kind: "user",
    text: t,
    source: source || "operator",
  };
  appendJsonl(path.join(wardenDir(root), "VOICE.jsonl"), rec);
  return { ok: true, voice: rec };
}

export function addResults(root, { lastRound, summary }) {
  const rec = {
    at: new Date().toISOString(),
    kind: "results",
    lastRound: Number(lastRound || 0),
    summary: summary || "",
  };
  appendJsonl(path.join(wardenDir(root), "RECON.jsonl"), rec);
  return { ok: true, recon: rec };
}

export function addBrain(root, { artifact, verdict, issues }) {
  const rec = {
    at: new Date().toISOString(),
    artifact: artifact || "",
    verdict: verdict || "accept",
    issues: issues || "",
  };
  appendJsonl(path.join(wardenDir(root), "BRAIN.jsonl"), rec);
  return { ok: true, brain: rec };
}

export function doneGateReason() {
  return [
    "【声称 done 被拦】你正要 record --status done，但 check 还没通过：",
    "",
    "「完成 / 修好 / 交付」之前必须先跑 warden_check 且 exit 0。",
    "⚠ 重试不会放行：必须真跑 check 且 exit 0，然后才能 record --status done。",
  ].join("\n");
}

export function presentGateReason() {
  return [
    "【交付被拦】present 之前必须：SPEC 有 ≥1 条 R#；check 曾 exit 0；",
    "每条 done 的「不要」有 avoided；done 轮之后有 results 对账；至少一次 brain record。",
    "⚠ 重试不会放行。",
  ].join("\n");
}

/** Port of 10.4 gate.mjs judgeLedger. */
export function judgeLedger(root) {
  const specFile = specPath(root);
  const hasSpec = fs.existsSync(specFile);
  let specText = "";
  if (hasSpec) {
    try {
      specText = fs.readFileSync(specFile, "utf8");
    } catch {
      specText = "";
    }
  }
  const spec = parseSpec(specText);
  if (spec.length === 0) {
    return {
      kind: "deny",
      reason:
        "[交付闸] 先别交：这个工程还没有账本（没有 ## R#）。空骨架不算。不许自动建空 SPEC 来放行。",
    };
  }
  const rounds = loadRounds(root);
  if (!rounds.length) return null;
  const lastByReq = new Map();
  for (const r of rounds) {
    const id = String(r.requirement ?? "");
    if (!id) continue;
    const cur = lastByReq.get(id);
    if (!cur || Number(r.round ?? 0) >= Number(cur.round ?? 0)) lastByReq.set(id, r);
  }
  const miss = [];
  for (const [id, row] of lastByReq) {
    if (String(row.status) !== "done") continue;
    const items = (spec.find((s) => s.id === id)?.mustNot ?? []).filter((x) => String(x).trim());
    const av = Array.isArray(row.avoided) ? row.avoided.map((x) => String(x).trim()) : [];
    for (const it of items) {
      if (!av.some((a) => a === it || a.startsWith(`${it}=`))) miss.push({ id, item: it });
    }
  }
  if (miss.length) {
    return {
      kind: "deny",
      reason: `[交付闸] 有 ${miss.length} 条「不要」从没被交代过。补 warden_record --status done --avoided "不要项=怎么避开的"。`,
    };
  }
  const recon = loadRecon(root);
  let lastResults = -1;
  for (const o of recon) {
    if (o && o.kind === "results") lastResults = Math.max(lastResults, Number(o.lastRound ?? 0));
  }
  const doneAfter = [...lastByReq.values()].filter(
    (r) => String(r.status) === "done" && Number(r.round ?? 0) > lastResults,
  );
  if (doneAfter.length) {
    return {
      kind: "deny",
      reason: `[交付闸] 有 ${doneAfter.length} 轮报了 done，但那之后没有任何一次收尾对账。补 warden_results。`,
    };
  }
  return null;
}

export function judgePresent(root) {
  const ledger = judgeLedger(root);
  if (ledger) return ledger;
  if (!loadBrain(root).length) {
    return { kind: "deny", reason: presentGateReason() };
  }
  const last = readLastCheck(root);
  if (!last || last.exit !== 0) {
    return { kind: "deny", reason: "【交付被拦】check 还没 exit 0。" };
  }
  return null;
}

export function isDoneClaim(toolName, params) {
  if (toolName === "warden_record" && String(params?.status || "") === "done") return true;
  return false;
}
