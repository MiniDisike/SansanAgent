'use strict';

/* 九月项目团 · 流水线 / 普通模式切换（人类操作，经网关 warden.mode.*） */
(function () {
  const SC = window.SansanConsole;
  const api = SC.api;
  const $ = SC.$;

  const MODES = {
    pipeline: { mode: 'pipeline', label: '流水线模式', short: '流水线' },
    chat: { mode: 'chat', label: '普通模式', short: '普通' },
  };

  const mode = {
    MODES,
    current: 'pipeline',

    init() {
      mode.bind();
      if (api.available) mode.load();
      else if (SC.demo && SC.demo.on) mode.apply('pipeline');
    },

    bind() {
      const btn = $('#compMode');
      if (btn) btn.addEventListener('click', (e) => { e.stopPropagation(); mode.togglePop(); });
      document.addEventListener('click', (e) => {
        if (!e.target.closest('#modePop') && !e.target.closest('#compMode')) $('#modePop')?.classList.remove('show');
      });
      SC.overlay.add({ id: 'mode-pop', z: 32, isOpen: () => { const p = $('#modePop'); return !!(p && p.classList.contains('show')); }, close: () => $('#modePop')?.classList.remove('show') });
    },

    async load() {
      try {
        const res = await api.rpc('warden.mode.get', {});
        const name = typeof res === 'string' ? res : res && (res.mode || (res.data && res.data.mode));
        if (MODES[name]) mode.apply(name);
      } catch (_) {
        mode.apply('pipeline');
      }
    },

    apply(name) {
      if (!MODES[name]) name = 'pipeline';
      mode.current = name;
      SC.emit('mode', MODES[name]);
      mode.renderPop();
    },

    async set(name) {
      if (!MODES[name] || name === mode.current) { $('#modePop')?.classList.remove('show'); return; }
      if (api.available) {
        try {
          await api.rpc('warden.mode.set', { mode: name });
        } catch (err) {
          SC.toast('模式切换失败：' + (err && err.message ? err.message : '网关未连接'));
          return;
        }
      }
      mode.apply(name);
      SC.toast(MODES[name].label);
      $('#modePop')?.classList.remove('show');
    },

    togglePop() {
      let pop = $('#modePop');
      if (!pop) {
        pop = SC.el('div', { id: 'modePop', class: 'pop glass mode-pop' });
        $('#v-dispatch')?.appendChild(pop);
      }
      const anchor = $('#compMode')?.getBoundingClientRect();
      if (anchor) {
        pop.style.left = Math.max(12, Math.round(anchor.left)) + 'px';
        pop.style.top = 'auto';
        pop.style.bottom = Math.round(innerHeight - anchor.top + 6) + 'px';
      }
      pop.classList.toggle('show');
      mode.renderPop();
    },

    renderPop() {
      const pop = $('#modePop');
      if (!pop) return;
      pop.innerHTML = '<h4>九月项目团</h4>' + Object.values(MODES).map((m) =>
        '<button class="tr" data-mode="' + m.mode + '" style="display:flex;align-items:center;gap:9px;width:100%;height:32px;padding:0 8px;border-radius:7px;font-size:12.5px;color:var(--ink2)">' +
        '<i class="ml ' + (m.mode === mode.current ? 'done' : 'off') + '"></i><span>' + m.label + '</span>' +
        (m.mode === mode.current ? '<span class="mono" style="margin-left:auto;font-size:10.5px;color:var(--ink4)">当前</span>' : '') + '</button>').join('');
      pop.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => mode.set(b.dataset.mode)));
    },
  };

  SC.mode = mode;
})();
