// Admin: the hub agent (core/agent.js). Connect a hub, switch hub-driven installs on or off, check in now.
// The token is typed once and never shown again (only its last four characters).
import { loadState, saveState, normalizeHubUrl, checkToken, connectState, disconnectedState, AgentError } from '../../core/agent.js';

const when = (ms) => (ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + ' UTC' : '');

export function registerHub(app, { render, back, opts }) {
  const { router, config } = app;
  const reasons = new Map(); // admin id -> the reason of the last failure, shown once
  const supervised = process.env.SUPERVISED === '1';

  const fail = (req, res, err) => {
    reasons.set(req.user.id, err instanceof AgentError ? err.message : app.t(req.lang, 'admin.msg.hub_failed'));
    if (!(err instanceof AgentError)) app.log.warn(`Hub settings failed: ${err.message}`);
    return back(res, '/admin/hub', 'hub_failed');
  };
  const change = (patch) => async (req, res) => {
    try {
      const state = await loadState(config.root);
      if (!state.hubUrl) throw new AgentError(app.t(req.lang, 'admin.hub.not_connected'));
      const next = typeof patch === 'function' ? patch(req.body ?? {}) : patch;
      await saveState(config.root, { ...state, ...next });
      await app.audit({ userId: req.user.id, action: 'admin.hub.settings', details: next, req });
      return back(res, '/admin/hub', 'hub_saved');
    } catch (err) { return fail(req, res, err); }
  };

  router.get('/admin/hub', async (req, res) => {
    const s = await loadState(config.root);
    const reason = reasons.get(req.user.id) ?? '';
    reasons.delete(req.user.id);
    return render(req, res, 'admin/hub', {
      connected: !!s.hubUrl, hubUrl: s.hubUrl, tokenTail: s.token.slice(-4), enabled: s.enabled, autoInstall: s.autoInstall, autoInstallCore: s.autoInstallCore, autoRestart: s.autoRestart,
      lastAt: when(s.lastAt), lastOkAt: when(s.lastOkAt), lastError: s.lastError, available: s.available, hasAvailable: s.available.length > 0,
      pending: s.results.length, canRestart: supervised,
      toasts: reason ? [{ type: 'error', text: reason }] : [],
    });
  }, opts);

  router.post('/admin/hub/connect', async (req, res) => {
    try {
      const hubUrl = normalizeHubUrl(String(req.body?.url ?? '').trim());
      const token = checkToken(String(req.body?.token ?? '').trim());
      const old = await loadState(config.root);
      // A new hub or token starts from the safe defaults (core/agent.js connectState): nothing installs by itself until the admin says so again.
      await saveState(config.root, connectState(old, hubUrl, token));
      await app.audit({ userId: req.user.id, action: 'admin.hub.connect', target: hubUrl, req });
      return back(res, '/admin/hub', 'hub_saved');
    } catch (err) { return fail(req, res, err); }
  }, opts);

  router.post('/admin/hub/enabled', change((b) => ({ enabled: b.on === '1' })), opts);
  router.post('/admin/hub/auto-install', change((b) => ({ autoInstall: b.on === '1' })), opts);
  router.post('/admin/hub/auto-install-core', change((b) => ({ autoInstallCore: b.on === '1' })), opts);
  router.post('/admin/hub/auto-restart', change((b) => ({ autoRestart: b.on === '1' })), opts);

  router.post('/admin/hub/check', async (req, res) => {
    const r = await app.agent.checkin();
    if (!r.ok) { reasons.set(req.user.id, r.busy ? app.t(req.lang, 'admin.msg.update_busy') : r.error); return back(res, '/admin/hub', 'hub_failed'); }
    return back(res, '/admin/hub', 'hub_checked');
  }, opts);

  router.post('/admin/hub/disconnect', async (req, res) => {
    try {
      const state = await loadState(config.root);
      await saveState(config.root, disconnectedState(state));
      await app.audit({ userId: req.user.id, action: 'admin.hub.disconnect', req });
      return back(res, '/admin/hub', 'hub_saved');
    } catch (err) { return fail(req, res, err); }
  }, opts);
}
