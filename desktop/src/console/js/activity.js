'use strict';

/* Sansan 总调度台 · 外部活动：其它 Agent 的改动在前台的唯一汇总口
 *
 * 数据来源（都是主进程推送，不经轮询）：
 *   - wb-event   工作台：文件写入 / 分块 / 状态 / Agent 上下线（含 daemon 转发的外部写）
 *   - hub-event  接入桥：接入 / 离线 / 消息 / 回复 / collab 占位、认领、封板
 * 规则：
 *   - 后台发生的事必须在前台可见：状态栏常驻“最近改动”条目 + 事件总线广播；
 *   - 但绝不抢焦点、不改路由：只有用户点击才跳转到调度页的活动流。
 */
(function () {
  const SC = window.SansanConsole;
  const $ = SC.$;

  const LIMIT = 100;
  const HOT_MS = 6000;
  const items = [];
  let hotT = 0;

  function shortFile(rel) {
    if (!rel) return '';
    const s = String(rel);
    return s.length > 34 ? '…' + s.slice(-33) : s;
  }

  function derive(wbEvent, hubEvent) {
    const at = Date.now();
    if (wbEvent) {
      if (wbEvent.type === 'activity') {
        return { at, source: 'wb', who: wbEvent.by || '外部', what: wbEvent.kind === 'external' ? '改文件' : '写入', file: wbEvent.rel || '', ok: true };
      }
      if (wbEvent.type === 'blocks') return { at, source: 'wb', who: wbEvent.by || '系统', what: '分块更新', file: wbEvent.rel || '', ok: true };
      if (wbEvent.type === 'agents') return { at, source: 'wb', who: wbEvent.name || 'Agent', what: wbEvent.online ? '上线' : '下线', file: '', ok: true };
      return null;
    }
    if (hubEvent) {
      if (hubEvent.type === 'collab') {
        const actMap = { occupy: '占位', claim: '认领', write: '写入', write_patch: '打补丁', commit: '提交', seal: '封板', release: '释放', takeover: '接手', abandon: '放弃', edit: '改写', require: '提需求', present: '交付', check: '对账', status: '查状态', context: '取上下文', ack: '确认简报', record: '记账', patch: '打补丁', cleanup_pads: '清补行', read_comments: '读注释', drop_comments: '删注释' };
        return { at, source: 'collab', who: hubEvent.peer || hubEvent.agentName || hubEvent.agentId || '外部', what: actMap[hubEvent.action] || hubEvent.action || '协作', file: hubEvent.rel || hubEvent.file || '', ok: !!hubEvent.ok };
      }
      if (hubEvent.type === 'changed') {
        const why = { join: '接入', leave: '离开', offline: '离线', close: '关闭', 'close-all': '全部关闭', message: '发消息', reply: '回消息', summary: '生成摘要', denied: '被拒', lock: '改锁', 'window-only': '改上下文模式', briefing: '改简报', refresh: '续期', prune: '清理' }[hubEvent.reason] || hubEvent.reason || '状态变化';
        return { at, source: 'hub', who: hubEvent.name || hubEvent.peerId || '其它 AI', what: why, file: '', ok: true };
      }
      return null;
    }
    return null;
  }

  function render(item) {
    const box = $('#stAct');
    if (!box) return;
    if (!item) { box.textContent = ''; box.hidden = true; return; }
    box.hidden = false;
    const time = SC.fmtTime(new Date(item.at).toISOString());
    const file = item.file ? ' · ' + shortFile(item.file) : '';
    const flag = item.ok === false ? ' · 失败' : '';
    box.textContent = time + '  ' + item.who + ' · ' + item.what + file + flag;
    box.classList.toggle('bad', item.ok === false);
    box.title = '最近的外部改动（点击查看活动流）';
    box.dataset.at = String(item.at);
    clearTimeout(hotT);
    box.classList.add('hot');
    hotT = setTimeout(() => box.classList.remove('hot'), HOT_MS);
  }

  function push(item) {
    if (!item) return null;
    items.push(item);
    if (items.length > LIMIT) items.splice(0, items.length - LIMIT);
    render(item);
    SC.emit('activity', item);
    return item;
  }

  function onWb(ev) {
    if (!ev || !ev.type) return;
    push(derive(ev, null));
  }

  function onHub(ev) {
    if (!ev || !ev.type) return;
    push(derive(null, ev));
  }

  const activity = {
    init() {
      SC.on('wb-event', onWb);
      SC.on('hub-event', onHub);
      const box = $('#stAct');
      if (box) {
        box.hidden = true;
        box.addEventListener('click', () => SC.emit('activity-focus'));
      }
    },
    recent() {
      return items.slice();
    },
    last() {
      return items.length ? items[items.length - 1] : null;
    },
    clear() {
      items.length = 0;
      render(null);
    },
  };

  SC.activity = activity;
})();
