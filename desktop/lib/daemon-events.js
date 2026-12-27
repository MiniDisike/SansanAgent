'use strict';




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
  const state = { seq: 0, running: false, primed: false, lastError: '', forwarded: 0 };

  async function tick() {
    const info = await client.ensureDaemon({ timeoutMs: 15000 });
    const snap = await client.events(info, state.primed ? state.seq : 0, state.primed ? waitMs : 0);
    if (!snap || typeof snap !== 'object') return;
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
