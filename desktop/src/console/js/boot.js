'use strict';

/* Sansan 总调度台 · 启动 */
(function () {
  const SC = window.SansanConsole;

  function boot() {
    SC.shell.init();
    if (SC.activity) SC.activity.init();
    if (SC.sidebar) SC.sidebar.init();
    if (SC.thread) SC.thread.init();
    if (SC.code) SC.code.init();
    if (SC.pages) SC.pages.init();
    if (SC.otherAi) SC.otherAi.init();
    if (SC.agentDock) SC.agentDock.init();
    if (SC.settings) SC.settings.init();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
