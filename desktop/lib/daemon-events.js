'use strict';

/*
 * 分离模式事件泵：daemon 的事件流（Hub / 工作台）→ 前台窗口。
 *
 * 之前 daemon 侧 emit 是空函数，外部 Agent 的接入、写文件、占位、封板只留在后台，
 * 窗口永远看不到；本模块负责把它们送到 sansan:other-ai-event / sansan:wb-event。
 *
 * 语义：
 *  - 首次连接只取当前位点，不回放窗口打开之前的历史；
 *  - 之后长轮询增量（wait ≤ 25s），断线或超时按 2 秒退避重试；
 *  - forward(channel, event) 由调用方决定如何投递到窗口。
 */

const WORKBENCH_EVENT_TYPES = new Set(['activity', 'blocks', 'state', 'agents', 'ext']);
const RETRY_MS = 2000;
const WAIT_MS = 25000;

function channelFor(ev) {
  return ev && WORKBENCH_EVENT_TYPES.has(ev.type) ? 'sansan:wb-event' : 'sansan:other-ai-event';
}

function createDaemonEventPump(options) {
  const o = options || {};
  const client = o.client;
  const forward = o.forward || (() => {});
  const log = o.log || (() => {});
  const shouldStop = o.shouldStop || (() => false);
  const sleep = o.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const waitMs = Number.isFinite(o.waitMs) ? o.waitMs : WAIT_MS;
  const state = { seq: 0, running: false, primed: false, lastError: '', forwarded: 0, daemonId: '' };

  async function tick() {
    const info = await client.ensureDaemon({ timeoutMs: 15000 });
    // daemon 被重新拉起（崩溃自愈 / 版本升级）后事件序号从 1 重新开始：
    // 识别 pid/startedAt 变化并重置位点，否则会拿旧大序号去查新 daemon，永远收不到事件。
    const id = info && info.pid ? String(info.pid) + ':' + String(info.startedAt || '') : '';
    if (id && state.daemonId && id !== state.daemonId) {
      state.daemonId = id;
      state.seq = 0;
      state.primed = false;
    } else if (id && !state.daemonId) {
      state.daemonId = id;
    }
    const snap = await client.events(info, state.primed ? state.seq : 0, state.primed ? waitMs : 0);
    if (!snap || typeof snap !== 'object') return;
    const snapId = snap.pid ? String(snap.pid) + ':' + String(snap.startedAt || '') : '';
    if (snapId && state.daemonId && snapId !== state.daemonId) {
      state.daemonId = snapId;
      state.seq = 0;
      state.primed = false;
    } else if (snapId && !state.daemonId) {
      state.daemonId = snapId;
    }
    if (state.primed && Number(snap.seq) < state.seq) {
      // 没带身份信息的旧 daemon 重启：序号回退同样视为新事件流，重新对位点。
      state.seq = 0;
      state.primed = false;
    }
    const list = Array.isArray(snap.events) ? snap.events : [];
    if (state.primed) {
      for (const rec of list) {
        const ev = rec && rec.ev;
        if (!ev || typeof ev !== 'object') continue;
        try {
          forward(channelFor(ev), ev);
          state.forwarded += 1;
        } catch (err) {
          log('daemon-event-forward-error', err && err.message ? err.message : String(err));
        }
      }
    }
    let max = Number(snap.seq) || 0;
    for (const rec of list) max = Math.max(max, Number(rec && rec.seq) || 0);
    state.seq = Math.max(state.seq, max);
    state.primed = true;
    state.lastError = '';
  }

  async function run() {
    if (state.running) return;
    state.running = true;
    while (!shouldStop()) {
      try {
        await tick();
      } catch (err) {
        state.lastError = (err && err.message) || String(err);
        log('daemon-event-pump-error', state.lastError);
        await sleep(RETRY_MS);
      }
    }
    state.running = false;
  }

  return { run, tick, state, channelFor };
}

module.exports = { createDaemonEventPump, channelFor, WORKBENCH_EVENT_TYPES, RETRY_MS, WAIT_MS };
