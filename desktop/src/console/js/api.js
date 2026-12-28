'use strict';

/* Sansan 总调度台 · 桌面桥：所有真实数据只经过 preload 暴露的 window.sansanDesktop */
(function () {
  const SC = window.SansanConsole;
  const desk = window.sansanDesktop || null;

  const isDemo = () => !!(SC.demo && SC.demo.on);

  function fail(message, extra) {
    const err = new Error(message || '调用失败');
    if (extra && typeof extra === 'object') Object.assign(err, extra);
    return err;
  }

  function unwrap(result, label) {
    if (result && result.ok) return result.data !== undefined ? result.data : result;
    if (result && result.error) {
      const msg = typeof result.error === 'string' ? result.error : result.error.message || JSON.stringify(result.error);
      throw fail(msg, { status: result.status, code: result.code });
    }
    return result;
  }

  const api = {
    desk,
    available: !!(desk && desk.wb),
    gateway: !!(desk && desk.openclaw),
    demo: isDemo,

    async wb(op, args) {
      if (!api.available) {
        if (isDemo()) return SC.demo.wb(op, args || {});
        throw fail('桌面桥不可用');
      }
      const r = await desk.wb.call(op, args || {});
      return unwrap(r, op);
    },

    async wbSafe(op, args, fallback) {
      try { return await api.wb(op, args); } catch (err) { console.warn('[wb]', op, err.message); return fallback === undefined ? null : fallback; }
    },

    async rpc(method, params, options) {
      if (!api.gateway) {
        if (isDemo()) return SC.demo.rpc(method, params || {});
        throw fail('网关未连接');
      }
      const r = await desk.openclaw.rpc(method, params || {}, options || {});
      if (r && r.ok) return r.payload;
      const err = r && r.error;
      throw fail(err ? (typeof err === 'string' ? err : err.message || '网关调用失败') : '网关调用失败', { code: err && err.code, notReady: err && err.notReady });
    },

    async rpcSafe(method, params, options, fallback) {
      try { return await api.rpc(method, params, options); } catch (err) { console.warn('[rpc]', method, err.message); return fallback === undefined ? null : fallback; }
    },

    info() {
      if (desk && typeof desk.info === 'function') return desk.info();
      return Promise.resolve({ product: 'Sansan', version: SC.version, packaged: false });
    },

    onGatewayState(cb) { return desk && desk.onGatewayState ? desk.onGatewayState(cb) : () => {}; },
    onGatewayEvent(cb) { return desk && desk.openclaw && desk.openclaw.onEvent ? desk.openclaw.onEvent(cb) : () => {}; },
    onWbEvent(cb) { return desk && desk.wb && desk.wb.onEvent ? desk.wb.onEvent(cb) : () => {}; },
    onOtherAiEvent(cb) { return desk && desk.otherAi && desk.otherAi.onEvent ? desk.otherAi.onEvent(cb) : () => {}; },

    agentApps: {
      resolve: (hints) => desk && desk.agentApps ? desk.agentApps.resolve(hints) : Promise.resolve({ ok: false, apps: [] }),
      open: (hint) => desk && desk.agentApps ? desk.agentApps.open(hint) : Promise.resolve({ ok: false, error: 'unavailable' }),
    },

    otherAi: {
      state: (peerId) => desk && desk.otherAi ? desk.otherAi.state(peerId) : Promise.resolve(null),
      join: (info) => desk && desk.otherAi ? desk.otherAi.join(info) : Promise.resolve(null),
      createWindow: (info) => desk && desk.otherAi && desk.otherAi.createWindow ? desk.otherAi.createWindow(info) : Promise.resolve(null),
      close: (id) => desk && desk.otherAi ? desk.otherAi.close(id) : Promise.resolve(null),
      archive: (id) => desk && desk.otherAi && desk.otherAi.archive ? desk.otherAi.archive(id) : Promise.resolve(null),
      remove: (id) => desk && desk.otherAi && desk.otherAi.remove ? desk.otherAi.remove(id) : Promise.resolve(null),
      closeAll: () => desk && desk.otherAi ? desk.otherAi.closeAll() : Promise.resolve(null),
      send: (id, text) => desk && desk.otherAi ? desk.otherAi.send(id, text) : Promise.resolve(null),
      summarize: (id) => desk && desk.otherAi ? desk.otherAi.summarize(id) : Promise.resolve(null),
      setWindowOnly: (id, on) => desk && desk.otherAi ? desk.otherAi.setWindowOnly(id, on) : Promise.resolve(null),
      setLock: (id, locked) => desk && desk.otherAi ? desk.otherAi.setLock(id, locked) : Promise.resolve(null),
      setWindowMeta: (id, patch) => desk && desk.otherAi && desk.otherAi.setWindowMeta ? desk.otherAi.setWindowMeta(id, patch) : Promise.resolve(null),
      windowInfo: (id) => desk && desk.otherAi && desk.otherAi.windowInfo ? desk.otherAi.windowInfo(id) : Promise.resolve(null),
      setEnforce: (id, on) => desk && desk.otherAi ? desk.otherAi.setEnforce(id, on) : Promise.resolve(null),
      setEnforceDefault: (on) => desk && desk.otherAi ? desk.otherAi.setEnforceDefault(on) : Promise.resolve(null),
      setBriefing: (id, brief) => desk && desk.otherAi ? desk.otherAi.setBriefing(id, brief) : Promise.resolve(null),
      collab: (id) => desk && desk.otherAi ? desk.otherAi.collab(id) : Promise.resolve(null),
    },

    aiSkills: {
      info: () => desk && desk.aiSkills ? desk.aiSkills.info() : Promise.resolve(null),
      save: (name, content) => desk && desk.aiSkills ? desk.aiSkills.save(name, content) : Promise.resolve(null),
      remove: (name) => desk && desk.aiSkills ? desk.aiSkills.remove(name) : Promise.resolve(null),
    },

    pathForFile(file) { return desk && desk.wb && desk.wb.pathForFile ? desk.wb.pathForFile(file) : (file && file.path) || ''; },
    openAppPath(kind) { return desk && desk.openAppPath ? desk.openAppPath(kind) : Promise.resolve(null); },
    openExternal(url) { return desk && desk.openExternal ? desk.openExternal(url) : Promise.resolve(null); },
    probeModels(baseUrl) { return desk && desk.probeModels ? desk.probeModels(baseUrl) : Promise.resolve(null); },
    secretMasks() { return desk && desk.secretMasks ? desk.secretMasks() : Promise.resolve({ ok: false, providers: {} }); },
    restartGateway() { return desk && desk.restartGateway ? desk.restartGateway() : Promise.resolve(null); },
    setTheme(theme) { return desk && desk.setTheme ? desk.setTheme(theme) : Promise.resolve(null); },
    win(action) {
      if (desk && typeof desk.winControl === 'function') return desk.winControl(action);
      if (isDemo()) { SC.toast('窗口按钮 · ' + action); return Promise.resolve(null); }
      return Promise.resolve(null);
    },
  };

  SC.api = api;

  /* 共享状态：一次拉取，各模块订阅 */
  const store = {
    wb: null,
    hub: null,
    gateway: { state: 'unknown', rpcReady: false },
    busy: false,
    async refreshWb() {
      const data = await api.wbSafe('state', {}, null);
      if (data) { store.wb = data; SC.emit('wb', data); }
      return data;
    },
    async refreshHub(peerId) {
      const res = await api.otherAi.state(peerId || '');
      if (res && res.state) { store.hub = res.state; SC.emit('hub', res.state); }
      return res && res.state;
    },
    async refreshAll() {
      store.busy = true;
      try {
        await Promise.allSettled([store.refreshWb(), store.refreshHub()]);
      } finally { store.busy = false; }
    },
    start() {
      api.onWbEvent((ev) => {
        if (!ev || !ev.type) return;
        if (ev.type === 'state' || ev.type === 'agents') store.refreshWb();
        SC.emit('wb-event', ev);
      });
      api.onOtherAiEvent((ev) => {
        if (!ev) return;
        if (ev.type === 'changed') store.refreshHub(ev.peerId);
        SC.emit('hub-event', ev);
      });
      api.onGatewayState((snap) => {
        if (!snap) return;
        store.gateway = snap;
        SC.emit('gateway', snap);
      });
      api.onGatewayEvent((ev) => { if (ev) SC.emit('gateway-event', ev); });
    },
  };
  SC.store = store;
})();
