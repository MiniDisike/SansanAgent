#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const readline = require('readline');

function endpointUrl() {
  if (process.env.SANSAN_MCP_URL) return process.env.SANSAN_MCP_URL;
  const base = process.env.SANSAN_USER_DATA || (process.platform === 'win32' ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Sansan') : path.join(os.homedir(), '.config', 'Sansan'));
  try {
    return JSON.parse(fs.readFileSync(path.join(base, 'workbench', 'endpoint.json'), 'utf8')).url;
  } catch (_) {
    return 'http://127.0.0.1:18790/mcp';
  }
}

let session = '';
let initMsg = null;
const AGENT_KEY = String(process.env.SANSAN_AGENT_KEY || '').trim().slice(0, 60);

function prepareLine(line) {
  if (!AGENT_KEY) return line;
  try {
    const msg = JSON.parse(line);
    if (msg && msg.method === 'initialize' && msg.params && typeof msg.params === 'object') {
      const meta = msg.params._meta && typeof msg.params._meta === 'object' ? msg.params._meta : {};
      if (!meta.sansanAgentKey) meta.sansanAgentKey = AGENT_KEY;
      msg.params._meta = meta;
      return JSON.stringify(msg);
    }
  } catch (_) {
    /* 非 JSON 行原样交给服务端报错 */
  }
  return line;
}

function post(body) {
  const url = new URL(endpointUrl());
  const data = Buffer.from(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'Content-Length': data.length }, session ? { 'Mcp-Session-Id': session } : {}) },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (res.headers['mcp-session-id']) session = String(res.headers['mcp-session-id']);
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

function deleteSession() {
  if (!session) return Promise.resolve();
  const sid = session;
  session = '';
  let url;
  try {
    url = new URL(endpointUrl());
  } catch (_) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    try {
      const req = http.request(
        { host: url.hostname, port: url.port, path: url.pathname, method: 'DELETE', headers: { 'Mcp-Session-Id': sid }, timeout: 1500 },
        (res) => { res.resume(); res.on('end', resolve); },
      );
      req.on('error', resolve);
      req.on('timeout', () => { try { req.destroy(); } catch (_) {} resolve(); });
      req.end();
    } catch (_) {
      resolve();
    }
  });
}

async function forward(line0) {
  const line = prepareLine(line0);
  let msg = null;
  try {
    msg = JSON.parse(line);
  } catch (_) {
    return;
  }
  if (msg && msg.method === 'initialize') initMsg = line;
  let r = await post(line);
  if (r.status === 404 && initMsg && !(msg && msg.method === 'initialize')) {
    // 服务端重启导致会话号丢失（404）：自动重新 initialize 并重放本次请求。
    // 401 表示用户在 Sansan 里主动关闭了连接/已阻断：不能偷偷重连，把错误原样交给客户端。
    session = '';
    await post(initMsg);
    r = await post(line);
  }
  if (r.body && r.status !== 202) process.stdout.write(r.body.replace(/\n/g, ' ') + '\n');
}

const rl = readline.createInterface({ input: process.stdin });
let chain = Promise.resolve();
rl.on('line', (line) => {
  if (!line.trim()) return;
  chain = chain.then(() => forward(line)).catch((err) => {
    let id = null;
    try {
      id = JSON.parse(line).id;
    } catch (_) {}
    if (id != null) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32002, message: 'Sansan not reachable: ' + err.message } }) + '\n');
  });
});
rl.on('close', () => chain.then(() => deleteSession()).then(() => process.exit(0), () => process.exit(0)));
