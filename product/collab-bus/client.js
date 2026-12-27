import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

export const PROMPT_BLOCK = [
  "【Sansan 并行协作】",
  "- 改文件必须走 occupy → write_unit/write_patch → commit_unit/seal_unit；多人/子代理做同一个文件时，按函数/标题拆不同写单元并行，不要为此拆文件。",
  "- 同伴可能来自 OpenCode/Hermes/DeepSeek Harness/Claude/Codex 或其它内部子代理：先 collab_peers 看谁在线，再 collab_send 单聊或发群聊；等待答复用 expects_reply + wait_ms，收消息用 collab_inbox。",
  "- 目标离线/超时且需要答复时，总线会自动发“协作兜底”给总调度；总调度只由内部 openclaw:coordinator 担任。",
].join("\n");

const ROLE_NAMES = {
  coordinator: "总调度",
  researcher: "研究员",
  writer: "写作者",
  reviewer: "审查",
};

function cleanText(v, max) {
  const s = String(v == null ? "" : v).replace(/\s+/g, " ").trim();
  const m = max || 600;
  return s.length > m ? s.slice(0, m - 1) + "…" : s;
}

function normalizeBase(raw) {
  let s = String(raw || "").trim().replace(/\/+$/, "");
  s = s.replace(/\/other-ai\/bus$/, "").replace(/\/other-ai$/, "");
  return s;
}

function discoverHubBase(env) {
  if (env.SANSAN_BUS_URL) return normalizeBase(env.SANSAN_BUS_URL);
  if (env.SANSAN_HUB_URL) return normalizeBase(env.SANSAN_HUB_URL);
  const candidates = [
    path.join(os.homedir(), ".sansan", "endpoint.json"),
    path.join(env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "Sansan", "runtime.json"),
  ];
  for (const file of candidates) {
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      const hubUrl = data.hubUrl || (data.port ? `http://127.0.0.1:${data.port}` : "");
      if (hubUrl) return normalizeBase(hubUrl);
    } catch {
      /* next */
    }
  }
  return "http://127.0.0.1:18790";
}

function requestJson(base, method, pathname, body, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(base + pathname);
    } catch (err) {
      reject(err);
      return;
    }
    const data = body == null ? null : Buffer.from(JSON.stringify(body), "utf8");
    const req = http.request(
      {
        host: url.hostname,
        port: url.port || 80,
        path: url.pathname + url.search,
        method,
        timeout: timeoutMs || 15000,
        headers: Object.assign(
          { accept: "application/json" },
          data ? { "content-type": "application/json", "content-length": data.length } : {},
          headers || {},
        ),
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          if (res.statusCode >= 200 && res.statusCode < 300 && json) {
            resolve(json);
            return;
          }
          const err = new Error((json && (json.message || json.error)) || text || `HTTP ${res.statusCode}`);
          err.status = res.statusCode || 0;
          err.code = (json && json.code) || "bus.http";
          err.body = json || {};
          reject(err);
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("request timeout")));
    req.on("error", (err) => {
      if (!err.status) err.code = err.code || "bus.network";
      reject(err);
    });
    if (data) req.write(data);
    req.end();
  });
}

export function identityFor(ctx) {
  const rawKey = String((ctx && ctx.sessionKey) || "");
  const m = /^agent:([^:]+):(.+)$/.exec(rawKey);
  const parsedAgent = m ? m[1] : "";
  const agentId = (ctx && ctx.agentId) || parsedAgent || "unknown";
  const sessionKey = rawKey || `agent:${agentId}:main`;
  const isMain = sessionKey === "agent:coordinator:main";
  if (isMain) {
    return { agentKey: "openclaw:coordinator", name: "总调度", role: "coordinator", sessionKey, parentKey: "", kind: "openclaw", group: "本地" };
  }
  const agentKey = `openclaw:${sessionKey}`;
  const baseName = ROLE_NAMES[agentId] || `窗口 ${sessionKey.slice(-8)}`;
  const subAt = sessionKey.indexOf(":subagent:");
  let name = baseName;
  let parentKey = "";
  if (subAt >= 0) {
    const parentSession = sessionKey.slice(0, subAt);
    const suffix = sessionKey.slice(subAt + ":subagent:".length).replace(/[^a-zA-Z0-9]/g, "");
    const short = (suffix || sessionKey).slice(-4);
    name = `${ROLE_NAMES[parsedAgent] || "代理"}·子代理 ${short}`;
    parentKey = `openclaw:${parentSession}`;
  }
  return { agentKey, name, role: "worker", sessionKey, parentKey, kind: "openclaw", group: "本地" };
}

export function createCollabClient(options = {}) {
  const env = options.env || process.env;
  const base = normalizeBase(options.hubUrl || discoverHubBase(env));
  const internalToken = options.internalToken !== undefined ? String(options.internalToken) : String(env.SANSAN_INTERNAL_TOKEN || "");
  const timeoutMs = Number(options.timeoutMs) || 15000;
  const sessions = new Map();

  function sessionOf(identity) {
    return sessions.get(identity.sessionKey) || null;
  }

  async function registerIdentity(identity) {
    if (!internalToken) {
      const err = new Error("SANSAN_INTERNAL_TOKEN 未配置，无法注册内部协作席位");
      err.code = "bus.internal_unconfigured";
      throw err;
    }
    const out = await requestJson(
      base,
      "POST",
      "/other-ai/bus/register",
      identity,
      { "x-sansan-internal": internalToken },
      timeoutMs,
    );
    const prev = sessions.get(identity.sessionKey);
    const cursor = Number(out.cursor) || 0;
    const rec = {
      identity,
      participantId: out.participant.id,
      token: out.token,
      inboxFile: out.inboxFile || "",
      heartbeatMs: Number(out.heartbeatMs) || 15000,
      cursor,
      lastSeq: prev && prev.participantId === out.participant.id ? Math.max(cursor, Number(prev.lastSeq) || 0) : cursor,
      coordinator: out.participant.coordinator === true,
      registeredAt: Date.now(),
    };
    sessions.set(identity.sessionKey, rec);
    return rec;
  }

  async function ensure(ctx) {
    const identity = identityFor(ctx);
    const cur = sessionOf(identity);
    if (cur && cur.token) return cur;
    return registerIdentity(identity);
  }

  async function authed(ctx, method, pathFn, bodyFn, opts = {}) {
    let rec = await ensure(ctx);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const p = typeof pathFn === "function" ? pathFn(rec) : pathFn;
      const body = typeof bodyFn === "function" ? bodyFn(rec) : bodyFn;
      try {
        return await requestJson(base, method, p, body, {}, opts.timeoutMs || timeoutMs);
      } catch (err) {
        if (attempt === 0 && (err.status === 403 || err.status === 401) && (err.code === "bus.invalid_token" || err.code === "bus.internal_auth")) {
          rec = await registerIdentity(rec.identity);
          continue;
        }
        throw err;
      }
    }
    throw new Error("bus auth failed");
  }

  function query(session, extra) {
    const q = new URLSearchParams(extra || {});
    q.set("id", session.participantId);
    q.set("token", session.token);
    return q.toString();
  }

  async function peers(ctx) {
    return authed(ctx, "GET", (s) => `/other-ai/bus/peers?${query(s)}`);
  }

  async function send(ctx, input = {}) {
    const waitMs = Math.max(0, Math.min(30000, Number(input.wait_ms) || 0));
    const body = {
      to: input.to,
      room: input.room,
      text: input.text,
      expects_reply: input.expects_reply === true,
      wait_ms: waitMs,
      timeout_ms: input.timeout_ms,
      reply_to: input.reply_to,
      fallback: input.fallback,
    };
    return authed(ctx, "POST", "/other-ai/bus/send", (s) => Object.assign({}, body, { id: s.participantId, token: s.token }), { timeoutMs: Math.max(timeoutMs, waitMs + 5000) });
  }

  async function inbox(ctx, input = {}) {
    const rec = await ensure(ctx);
    const extra = {};
    const after = input.after !== undefined ? input.after : rec.lastSeq;
    if (after !== undefined && after !== null) extra.after = String(after);
    if (input.peek === true) extra.peek = "1";
    if (input.limit !== undefined) extra.limit = String(input.limit);
    const out = await authed(ctx, "GET", (s) => `/other-ai/bus/inbox?${query(s, extra)}`);
    const cur = sessionOf(identityFor(ctx));
    if (cur) {
      cur.cursor = Math.max(Number(cur.cursor) || 0, Number(out.cursor) || 0);
      if (input.peek !== true) cur.lastSeq = Math.max(Number(cur.lastSeq) || 0, Number(out.cursor) || 0);
    }
    return out;
  }

  async function rooms(ctx, input = {}) {
    return authed(ctx, "POST", "/other-ai/bus/rooms", (s) => Object.assign({}, input, { id: s.participantId, token: s.token }));
  }

  async function request(ctx, requestId) {
    return authed(ctx, "GET", (s) => `/other-ai/bus/requests?${query(s, { request_id: requestId })}`);
  }

  async function heartbeatAll() {
    const out = [];
    for (const rec of sessions.values()) {
      if (!rec || !rec.token) continue;
      try {
        const res = await requestJson(base, "POST", "/other-ai/bus/heartbeat", { id: rec.participantId, token: rec.token }, {}, 5000);
        rec.lastHeartbeatAt = Date.now();
        out.push({ id: rec.participantId, ok: true, res });
      } catch (err) {
        if (err.status === 403) rec.token = "";
        out.push({ id: rec.participantId, ok: false, error: err.message });
      }
    }
    return out;
  }

  function pendingFromSpool(rec, maxLines = 10) {
    if (!rec || !rec.inboxFile) return [];
    let raw = "";
    try {
      raw = fs.readFileSync(rec.inboxFile, "utf8");
    } catch {
      return [];
    }
    const lines = raw.split("\n").filter(Boolean);
    const out = [];
    let last = Number(rec.lastSeq) || 0;
    for (const line of lines) {
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (!e || !Number.isFinite(Number(e.seq))) continue;
      if (Number(e.seq) <= last) continue;
      out.push(e);
      last = Number(e.seq);
      if (out.length >= maxLines) break;
    }
    rec.lastSeq = last;
    return out;
  }

  function formatUnread(list) {
    if (!list || !list.length) return "";
    const lines = [`【协作总线 · 未读 ${list.length} 条（先读再决定是否回复/继续）】`];
    for (const e of list) {
      const where = e.kind === "room" ? `群聊「${e.roomName || e.roomId || "?"}」` : e.kind === "fallback" ? "总调度兜底" : "单聊";
      const reply = e.requestId ? `；request=${e.requestId}` : "";
      const rid = e.replyTo ? `；reply_to=${e.replyTo}` : "";
      lines.push(`- [seq ${e.seq}] ${where} 来自 ${e.fromName || e.fromId}: ${cleanText(e.text, 600)}${rid}${reply}`);
    }
    lines.push("回复用 collab_send（带 reply_to）；收完整消息用 collab_inbox。");
    return lines.join("\n");
  }

  function beforePrompt(ctx) {
    const identity = identityFor(ctx);
    const rec = sessionOf(identity);
    let extra = "";
    if (rec) {
      const pending = pendingFromSpool(rec);
      if (pending.length) extra = formatUnread(pending);
      else if (rec.lastSeq > 0) extra = "";
    }
    return [PROMPT_BLOCK, extra].filter(Boolean).join("\n\n");
  }

  function reset() {
    sessions.clear();
  }

  return {
    base,
    internalToken,
    identityFor,
    registerIdentity,
    ensure,
    peers,
    send,
    inbox,
    rooms,
    request,
    heartbeatAll,
    beforePrompt,
    pendingFromSpool,
    formatUnread,
    sessionOf,
    reset,
    _sessions: sessions,
  };
}
