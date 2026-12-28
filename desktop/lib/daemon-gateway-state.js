'use strict';

/*
 * 分离模式（安装版默认）下 Gateway 状态的跟随器。
 *
 * 状态归属：daemon 是权威方，它把 Gateway 状态写进 runtime.json 并推事件；
 * 桌面 UI 只是消费者。此前 UI 只在启动时读一次 runtime.json——而 daemon 里的
 * Gateway 往往要几分钟才就绪，读到的永远是 starting，于是界面永远停在
 * 「Gateway 正在启动」，保存设置也永远报「请稍候再试」。
 *
 * 本模块提供两条通路，互为兜底：
 *  1. 事件通路（daemon 推 gateway-state 事件）：立即、带细节；
 *  2. 兜底轮询（本地读 runtime.json，默认 1s）：负责状态翻转、daemon 重启恢复。
 *
 * 可单测：读取、存活判断、时钟、日志解析与停机条件全部注入。
 */

const fs = require('fs');

/* daemon 的 gateway-runner 状态 → 桌面壳状态（界面只认这几个值）。 */
const STATE_MAP = Object.freeze({
  ready: 'ready',
  external: 'external',
  starting: 'starting',
  restarting: 'starting',
  stopped: 'exited',
  exited: 'exited',
  timeout: 'timeout',
  'spawn-error': 'spawn-error',
  'missing-node': 'missing-node',
  'missing-agent': 'missing-agent',
  disabled: 'disabled',
  idle: 'idle',
});

const DETAIL_PREFIX = '后台服务';

function trimDetail(value) {
  return String(value || '')
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

function normalizeHubUrl(hubUrl) {
  return String(hubUrl || '').replace(/\/+$/, '');
}

/**
 * 把 daemon 上报的 Gateway 状态翻译成界面状态与可读细节。
 * @param {string} raw runtime.json / 事件里的 gatewayState
 * @param {{hubUrl?: string, detail?: string}} [ctx]
 * @returns {{state: string, detail: string}}
 */
function mapGatewayState(raw, ctx) {
  const o = ctx && typeof ctx === 'object' ? ctx : {};
  const key = trimDetail(raw);
  const state = STATE_MAP[key] || key || 'idle';
  const tail = trimDetail(o.detail);
  const hub = normalizeHubUrl(o.hubUrl);
  let detail;
  if (tail) detail = `${DETAIL_PREFIX} · ${tail}`;
  else if (state === 'starting') detail = hub ? `${DETAIL_PREFIX} · 启动中（${hub}）` : `${DETAIL_PREFIX} · 启动中`;
  else detail = hub ? `${DETAIL_PREFIX} · ${hub}` : DETAIL_PREFIX;
  return { state, detail };
}

/* ── 启动进度：从 gateway.log 尾部解析当前所处的 startup phase ─────────── */

const PHASE_RE = /startup phase: (\S+) (starting|[\d.]+ms)/g;
const TAIL_BYTES = 128 * 1024;

/**
 * 解析一段 gateway.log 文本，返回「当前仍在进行」的 startup phase 名。
 * 阶段会嵌套（post-ready.startup-maintenance 里还有子阶段），用栈维护，
 * 只有同名阶段完成才出栈；窗口截断时最多丢一个外层阶段名。
 */
function parseStartupPhase(text) {
  const stack = [];
  PHASE_RE.lastIndex = 0;
  let m;
  const source = String(text || '');
  while ((m = PHASE_RE.exec(source))) {
    const name = m[1];
    if (m[2] === 'starting') {
      stack.push(name);
      continue;
    }
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      if (stack[i] === name) {
        stack.splice(i, 1);
        break;
      }
    }
  }
  return stack.length ? stack[stack.length - 1] : '';
}

/** 只读日志尾部（避免每次读整个 gateway.log）。 */
function readStartupPhase(logPath) {
  if (!logPath) return '';
  let fd = null;
  try {
    const size = fs.statSync(logPath).size;
    const len = Math.min(size, TAIL_BYTES);
    if (len <= 0) return '';
    fd = fs.openSync(logPath, 'r');
    const buf = Buffer.alloc(len);
    const read = fs.readSync(fd, buf, 0, len, size - len);
    return parseStartupPhase(read > 0 ? buf.slice(0, read).toString('utf8') : '');
  } catch (_) {
    return '';
  } finally {
    if (fd != null) {
      try {
        fs.closeSync(fd);
      } catch (_) {
        /* ignore */
      }
    }
  }
}

/* ── 跟随器 ───────────────────────────────────────────────────────────── */

/**
 * @param {object} o
 * @param {() => object|null} o.readRuntime  读 runtime.json
 * @param {(info: object) => boolean} o.isAlive  daemon 是否存活
 * @param {(next: {state: string, detail: string, url: string}) => void} o.apply  应用到壳状态
 * @param {() => string} [o.readPhase]  读当前启动阶段
 * @param {() => string} [o.logPath]  gateway.log 路径
 * @param {() => boolean} [o.shouldStop]
 * @param {(ms: number) => Promise<void>} [o.sleep]
 * @param {number} [o.intervalMs]  兜底轮询间隔
 * @param {number} [o.phaseIntervalMs]  阶段刷新间隔（只在启动中）
 * @param {string} [o.initialKey]  当前已应用的状态（避免重复应用）
 * @param {string} [o.initialDetail]
 */
function createDaemonGatewayWatcher(options) {
  const o = options && typeof options === 'object' ? options : {};
  const readRuntime = o.readRuntime || (() => null);
  const isAlive = o.isAlive || (() => false);
  const apply = o.apply || (() => {});
  const shouldStop = o.shouldStop || (() => false);
  const sleep = o.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const readPhase = o.readPhase || (() => '');
  const logPath = typeof o.logPath === 'function' ? o.logPath : () => o.logPath || '';
  const intervalMs = Number.isFinite(o.intervalMs) && o.intervalMs > 0 ? o.intervalMs : 1000;
  const phaseIntervalMs = Number.isFinite(o.phaseIntervalMs) && o.phaseIntervalMs > 0 ? o.phaseIntervalMs : 3000;

  const state = {
    key: String(o.initialKey || ''),
    detail: String(o.initialDetail || ''),
    phase: '',
    lastPhaseAt: -Infinity,
    ticks: 0,
    running: false,
  };

  function emit(next) {
    state.key = next.state;
    state.detail = next.detail;
    try {
      apply(next);
    } catch (_) {
      /* 单次应用失败不影响跟随 */
    }
  }

  function tick(now) {
    const at = Number.isFinite(now) ? now : Date.now();
    state.ticks += 1;
    const info = readRuntime();

    if (!info || typeof info !== 'object') {
      if (state.key !== 'starting' || !/尚未启动|已停止/.test(state.detail)) {
        emit({ state: 'starting', detail: `${DETAIL_PREFIX} · 尚未启动`, url: '' });
      }
      return;
    }
    if (!isAlive(info)) {
      // daemon 已退出：干净退出 → 已退出；异常/正在重启 → 继续等。
      const stopped = info.state === 'stopped';
      const next = stopped
        ? { state: 'exited', detail: `${DETAIL_PREFIX} · 已停止` }
        : { state: 'starting', detail: `${DETAIL_PREFIX} · 已停止，正在恢复` };
      if (next.state !== state.key || next.detail !== state.detail) emit({ ...next, url: '' });
      return;
    }

    const mapped = mapGatewayState(info.gatewayState, { hubUrl: info.hubUrl });
    const starting = mapped.state === 'starting';
    if (starting && at - state.lastPhaseAt >= phaseIntervalMs) {
      state.lastPhaseAt = at;
      state.phase = readPhase(logPath()) || '';
    }
    const detail = starting
      ? state.phase
        ? `${DETAIL_PREFIX} · 阶段 ${state.phase}`
        : mapped.detail
      : mapped.detail;
    if (mapped.state === state.key && detail === state.detail) return;
    emit({ state: mapped.state, detail, url: info.gatewayUrl || '' });
  }

  async function run() {
    if (state.running) return;
    state.running = true;
    while (!shouldStop()) {
      try {
        tick();
      } catch (_) {
        /* 单次读取失败（文件被原子重写等）下一轮重试 */
      }
      try {
        await sleep(intervalMs);
      } catch (_) {
        break;
      }
    }
    state.running = false;
  }

  return { tick, run, state };
}

module.exports = {
  STATE_MAP,
  DETAIL_PREFIX,
  mapGatewayState,
  parseStartupPhase,
  readStartupPhase,
  createDaemonGatewayWatcher,
};
