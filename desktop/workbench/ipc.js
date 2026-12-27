'use strict';

function registerWorkbenchIpc(ipcMain, wb, deps) {
  const d = deps || {};
  const win = () => (typeof d.getWin === 'function' ? d.getWin() : null);

  async function pick(kind) {
    if (!d.dialog) return { canceled: true, paths: [] };
    const props = kind === 'extension' ? ['openFile', 'openDirectory', 'multiSelections'] : ['openDirectory'];
    const filters = kind === 'extension' ? [{ name: 'OpenClaw', extensions: ['zip', 'md'] }] : undefined;
    const r = await d.dialog.showOpenDialog(win(), { properties: props, filters });
    return { canceled: r.canceled, paths: r.filePaths || [] };
  }

  ipcMain.handle('sansan:wb', async (_event, req) => {
    const op = req && typeof req.op === 'string' ? req.op : '';
    const args = req && req.args && typeof req.args === 'object' ? req.args : {};
    try {
      if (op === 'pick') return { ok: true, data: await pick(args.kind) };
      if (op === 'reveal') {
        if (d.shell && typeof args.path === 'string' && args.path) d.shell.showItemInFolder(args.path);
        return { ok: true, data: true };
      }
      if (op === 'restartGateway') {
        const data = typeof d.restartGateway === 'function' ? await d.restartGateway() : null;
        wb.call('extRestarted');
        return { ok: true, data };
      }
      const data = await wb.call(op, args);
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err), status: (err && err.status) || 500, code: (err && err.code) || '' };
    }
  });
}

module.exports = { registerWorkbenchIpc };
