import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createCollabClient, identityFor, PROMPT_BLOCK } from "../client.js";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const vagent = process.env.SANSAN_VAGENT_HOME || path.resolve(here, "..", "..", "..", "..", "SansanVAgent");
const { createOtherAiHub } = require(path.join(vagent, "other-ai-hub.js"));
const { createPeerBus } = require(path.join(vagent, "lib", "peer-bus.js"));

function call(port, method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(
      { host: "127.0.0.1", port, path: p, method, headers: Object.assign({ host: `127.0.0.1:${port}`, "content-type": "application/json" }, data ? { "content-length": data.length } : {}) },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, body: json });
        });
      },
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

test("collab-bus client: 身份/注册/花名册/私聊/兜底注入/群聊", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sansan-collab-bus-plugin-"));
  const internalToken = "plugin-test-internal-token-0123456789";
  const hub = createOtherAiHub({ userDataDir: path.join(tmp, "ud"), preferredPort: 0, discoveryDir: path.join(tmp, "disc") });
  const bus = createPeerBus({ userDataDir: path.join(tmp, "ud"), hub, internalToken, coordinatorKey: "openclaw:coordinator" });
  bus.attach();
  const port = await hub.start();
  try {
    const client = createCollabClient({ hubUrl: `http://127.0.0.1:${port}`, internalToken });
    const coordCtx = { sessionKey: "agent:coordinator:main", agentId: "coordinator" };
    const childCtx = { sessionKey: "agent:coordinator:subagent:abcd1234", agentId: "coordinator" };
    const researcherCtx = { sessionKey: "agent:researcher:main", agentId: "researcher" };

    const idCoord = identityFor(coordCtx);
    const idChild = identityFor(childCtx);
    const idRes = identityFor(researcherCtx);
    assert.equal(idCoord.agentKey, "openclaw:coordinator");
    assert.equal(idCoord.role, "coordinator");
    assert.equal(idChild.role, "worker");
    assert.match(idChild.name, /子代理 1234$/);
    assert.equal(idChild.parentKey, "openclaw:agent:coordinator");
    assert.equal(idRes.name, "研究员");
    assert.ok(PROMPT_BLOCK.includes("collab_peers") && PROMPT_BLOCK.includes("不要为此拆文件"));

    const regCoord = await client.ensure(coordCtx);
    const regChild = await client.ensure(childCtx);
    const regRes = await client.ensure(researcherCtx);
    assert.match(regCoord.participantId, /^i-/);
    assert.equal(regCoord.coordinator, true);
    assert.equal(regChild.coordinator, false);
    assert.notEqual(regChild.participantId, regCoord.participantId);
    assert.notEqual(regRes.participantId, regChild.participantId);
    assert.equal(bus.coordinator().id, regCoord.participantId);

    const aJoin = await call(port, "POST", "/other-ai/join", { name: "Hermes", kind: "hermes", agentKey: "hermes-test" });
    assert.equal(aJoin.status, 200);
    const A = aJoin.body;

    const peers = await client.peers(researcherCtx);
    assert.equal(peers.you.name, "研究员");
    assert.equal(peers.coordinator.name, "总调度");
    assert.ok(peers.peers.some((p) => p.name === "Hermes"));
    assert.ok(peers.peers.some((p) => p.name === "总调度·子代理 1234"));

    const prompt0 = client.beforePrompt(childCtx);
    assert.ok(prompt0.includes("【Sansan 并行协作】") && prompt0.includes("collab_send"));

    const sent = await client.send(researcherCtx, { to: "Hermes", text: "请改 parseConfig，先说你占哪段", expects_reply: true, wait_ms: 0, timeout_ms: 5000 });
    assert.equal(sent.ok, true);
    assert.equal(sent.request.status, "pending");
    const inboxA = await call(port, "GET", `/other-ai/bus/inbox?id=${A.id}&token=${A.token}`);
    assert.equal(inboxA.status, 200);
    assert.ok(inboxA.body.messages.some((m) => m.text.includes("parseConfig") && m.fromName === "研究员"));
    const reply = await call(port, "POST", "/other-ai/bus/send", { id: A.id, token: A.token, to: regRes.participantId, text: "我改 parseConfig 上半段", reply_to: sent.message.id });
    assert.equal(reply.status, 200);
    assert.equal(reply.body.request.status, "answered");
    const inboxRes = await client.inbox(researcherCtx);
    assert.ok(inboxRes.messages.some((m) => m.text.includes("上半段") && m.fromId === A.id));

    const askTimeout = await client.send(researcherCtx, { to: "Hermes", text: "超时问题 TIMEOUT_PLUGIN", expects_reply: true, wait_ms: 220, timeout_ms: 120 });
    assert.equal(askTimeout.request.status, "escalated");
    const coordPrompt = client.beforePrompt(coordCtx);
    assert.ok(coordPrompt.includes("协作总线") && coordPrompt.includes("未读") && coordPrompt.includes("总调度兜底") && coordPrompt.includes("超时问题 TIMEOUT_PLUGIN"), coordPrompt.slice(0, 700));
    const coordInbox = await call(port, "GET", `/other-ai/bus/inbox?id=${regCoord.participantId}&token=${regCoord.token}`);
    assert.equal(coordInbox.status, 200);
    assert.ok(coordInbox.body.messages.some((m) => m.kind === "fallback" && m.fallback && m.fallback.originalText.includes("TIMEOUT_PLUGIN")));

    const roomCreated = await client.rooms(researcherCtx, { action: "create", name: "同文件并行", purpose: "协调", members: ["Hermes"] });
    assert.equal(roomCreated.ok, true);
    assert.equal(roomCreated.room.memberCount, 2);
    const roomSent = await client.send(researcherCtx, { room: roomCreated.room.id, text: "大家报一下各自要改的函数" });
    assert.equal(roomSent.ok, true);
    assert.equal(roomSent.delivery.recipients, 1);
    const inboxA2 = await call(port, "GET", `/other-ai/bus/inbox?id=${A.id}&token=${A.token}`);
    assert.ok(inboxA2.status === 200 && inboxA2.body.messages.some((m) => m.roomId === roomCreated.room.id && m.kind === "room"), JSON.stringify({ inboxA2, room: roomCreated.room, roomSent }));
    const list = await client.rooms(researcherCtx, { action: "list" });
    assert.ok(list.rooms.some((r) => r.id === roomCreated.room.id));

    const hb = await client.heartbeatAll();
    assert.equal(hb.length, 3);
    assert.ok(hb.every((x) => x.ok));
  } finally {
    bus.stop();
    await hub.stop();
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {}
  }
});

test("collab-bus client: 无内部 token 拒绝注册", async () => {
  const client = createCollabClient({ hubUrl: "http://127.0.0.1:1", internalToken: "" });
  await assert.rejects(() => client.ensure({ sessionKey: "agent:coordinator:main", agentId: "coordinator" }), (err) => err.code === "bus.internal_unconfigured");
});
