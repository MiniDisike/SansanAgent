'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

function on(channel, callback) {
  const handler = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

// 界面（src/index.html）保持 ui-draft 的设计；这里只提供桌面壳与内嵌 Gateway 的接口。
// 页面不依赖这些接口也能运行（例如在没有 preload 的静态自检里）。
contextBridge.exposeInMainWorld('sansanDesktop', {
  platform: process.platform,
  info: () => ipcRenderer.invoke('sansan:info'),
  onGatewayState: (callback) => on('sansan:gateway-state', callback),
  daemon: { status: () => ipcRenderer.invoke('sansan:daemon-status'), stop: () => ipcRenderer.invoke('sansan:daemon-stop') },

  openclaw: {
    // 通用 Gateway RPC：models.authSetApiKey / config.patch / chat.send / agents.list / skills.status ...
    rpc: (method, params, options) => ipcRenderer.invoke('sansan:ow-rpc', {
      method: String(method || ''),
      params: params && typeof params === 'object' ? params : {},
      timeoutMs: options && Number.isFinite(options.timeoutMs) ? options.timeoutMs : undefined,
    }),
    // Gateway 事件流（chat、agent、config.changed、health 等）
    onEvent: (callback) => on('sansan:gateway-event', callback),
  },

  restartGateway: () => ipcRenderer.invoke('sansan:restart-gateway'),
  openAppPath: (kind) => ipcRenderer.invoke('sansan:open-app-path', kind),
  openExternal: (url) => ipcRenderer.invoke('sansan:open-external', url),
  probeModels: (baseUrl) => ipcRenderer.invoke('sansan:probe-models', String(baseUrl || '')),
  secretMasks: () => ipcRenderer.invoke('sansan:secret-masks'),
  setTheme: (theme) => ipcRenderer.invoke('sansan:set-theme', ['light', 'iron', 'postal', 'dark'].includes(theme) ? theme : 'light'),
  winControl: (action) => ipcRenderer.invoke('sansan:win-control', String(action || '')),
  onWinState: (callback) => on('sansan:win-state', callback),

  aiSkills: {
    info: () => ipcRenderer.invoke('sansan:ai-skill-info'),
    save: (name, content) => ipcRenderer.invoke('sansan:ai-skill-save', { name: String(name || ''), content: String(content || '') }),
    remove: (name) => ipcRenderer.invoke('sansan:ai-skill-remove', String(name || '')),
  },

  agentApps: {
    resolve: (hints) => ipcRenderer.invoke('sansan:agent-apps-resolve', Array.isArray(hints) ? hints : []),
    open: (hint) => ipcRenderer.invoke('sansan:agent-apps-open', hint && typeof hint === 'object' ? hint : {}),
  },

  otherAi: {
    state: (peerId) => ipcRenderer.invoke('sansan:other-ai-state', peerId ? String(peerId) : ''),
    join: (info) => ipcRenderer.invoke('sansan:other-ai-join', info && typeof info === 'object' ? info : {}),
    createWindow: (info) => ipcRenderer.invoke('sansan:other-ai-create-window', info && typeof info === 'object' ? info : {}),
    close: (peerId) => ipcRenderer.invoke('sansan:other-ai-close', String(peerId || '')),
    archive: (peerId) => ipcRenderer.invoke('sansan:other-ai-archive', String(peerId || '')),
    remove: (peerId) => ipcRenderer.invoke('sansan:other-ai-delete', String(peerId || '')),
    closeAll: () => ipcRenderer.invoke('sansan:other-ai-close-all'),
    send: (peerId, text) => ipcRenderer.invoke('sansan:other-ai-send', { peerId: String(peerId || ''), text: String(text || '') }),
    summarize: (peerId) => ipcRenderer.invoke('sansan:other-ai-summarize', String(peerId || '')),
    setWindowOnly: (peerId, enabled) => ipcRenderer.invoke('sansan:other-ai-set-window-only', { peerId: String(peerId || ''), enabled: Boolean(enabled) }),
    setLock: (peerId, locked) => ipcRenderer.invoke('sansan:other-ai-set-lock', { peerId: String(peerId || ''), locked: Boolean(locked) }),
    setWindowMeta: (peerId, patch) => ipcRenderer.invoke('sansan:other-ai-set-window-meta', { peerId: String(peerId || ''), patch: patch && typeof patch === 'object' ? patch : {} }),
    windowInfo: (peerId) => ipcRenderer.invoke('sansan:other-ai-window-info', String(peerId || '')),
    setEnforce: (peerId, enabled) => ipcRenderer.invoke('sansan:other-ai-set-enforce', { peerId: String(peerId || ''), enabled: Boolean(enabled) }),
    setEnforceDefault: (enabled) => ipcRenderer.invoke('sansan:other-ai-set-enforce-default', { enabled: Boolean(enabled) }),
    setBriefing: (peerId, b) => ipcRenderer.invoke('sansan:other-ai-briefing', { ...(b && typeof b === 'object' ? b : {}), peerId: String(peerId || '') }),
    collab: (peerId) => ipcRenderer.invoke('sansan:other-ai-collab', String(peerId || '')),
    thread: (peerId) => ipcRenderer.invoke('sansan:other-ai-thread', String(peerId || '')),
    onEvent: (callback) => on('sansan:other-ai-event', callback),
  },

  uiSettings: {
    get: () => ipcRenderer.invoke('sansan:ui-settings-get'),
    set: (patch) => ipcRenderer.invoke('sansan:ui-settings-set', patch && typeof patch === 'object' ? patch : {}),
  },

  autostart: {
    get: () => ipcRenderer.invoke('sansan:autostart-get'),
    set: (enabled) => ipcRenderer.invoke('sansan:autostart-set', { enabled: Boolean(enabled) }),
  },

  wb: {
    call: (op, args) => ipcRenderer.invoke('sansan:wb', { op: String(op || ''), args: args && typeof args === 'object' ? args : {} }),
    onEvent: (callback) => on('sansan:wb-event', callback),
    pathForFile: (file) => {
      try {
        return webUtils.getPathForFile(file) || '';
      } catch (_) {
        return '';
      }
    },
  },
});
