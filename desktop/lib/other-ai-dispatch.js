'use strict';

/*
 * Other-AI Hub 方法分发：daemon 控制接口与 UI 内嵌模式共用。
 * 输入是 Hub 实例、方法名与参数；输出是 Hub 原函数的返回值（可能为 Promise）。
 */

async function dispatchOtherAi(hub, method, args) {
  if (!hub) throw new Error('其它 AI Hub 未就绪');
  const a = args && typeof args === 'object' ? args : {};
  switch (method) {
    case 'state':
      return { state: hub.getState(a.peerId || '') };
    case 'join':
      return hub.join(a);
    case 'create-window':
      return hub.createWindow(a);
    case 'close':
      return hub.closePeer(a.peerId || '');
    case 'archive-peer':
      return hub.archivePeer(a.peerId || '');
    case 'delete-peer':
      return hub.deletePeer(a.peerId || '');
    case 'close-all':
      return hub.closeAll();
    case 'send':
      return hub.sendUserMessage(a.peerId || '', a.text || '');
    case 'summarize':
      return hub.summarize(a.peerId || '');
    case 'set-window-only':
      return hub.setWindowOnly(a.peerId || '', Boolean(a.enabled));
    case 'set-lock':
      return hub.setLock(a.peerId || '', Boolean(a.locked));
    case 'set-window-meta':
      return hub.setWindowMeta(a.peerId || '', a.patch && typeof a.patch === 'object' ? a.patch : {});
    case 'window-info':
      return hub.getWindowInfo ? hub.getWindowInfo(a.peerId || '') : null;
    case 'set-enforce':
      return hub.setSansanEnforce(a.peerId || '', Boolean(a.enabled));
    case 'set-enforce-default':
      return hub.setSansanEnforceDefault(Boolean(a.enabled));
    case 'set-briefing':
      return hub.setPeerBriefing(a.peerId || '', a.briefing && typeof a.briefing === 'object' ? a.briefing : {});
    case 'collab':
      return hub.getSansanCollab(a.peerId || '');
    case 'thread':
      return hub.readThread(a.peerId || '');
    default: {
      const err = new Error('未知其它 AI 操作：' + method);
      err.status = 404;
      err.code = 'hub.method';
      throw err;
    }
  }
}

module.exports = { dispatchOtherAi };
