// Admin: license. Shows the installed license and the state of every module in it; a new license file is pasted or chosen
// and checked at once (signature against trust.json). Keys are not changed here: that is done on the server (setup.js pkg trust).
import { LicenseError, GRACE_DAYS, WARN_DAYS } from '../../core/license.js';

const day = (ms) => (ms === null ? '' : new Date(ms).toISOString().slice(0, 10));

export function registerLicense(app, { render, back, opts }) {
  const { router } = app;
  const reasons = new Map(); // admin id -> the reason of the last failure, shown once

  router.get('/admin/license', async (req, res) => {
    const { license, problem, modules } = app.license.summary();
    const rows = modules.map((m) => ({
      name: m.name, expires: day(m.expires), perpetual: m.expires === null, daysLeft: m.daysLeft,
      isOk: m.state === 'ok' && !(m.daysLeft !== null && m.daysLeft <= WARN_DAYS),
      isSoon: m.state === 'ok' && m.daysLeft !== null && m.daysLeft <= WARN_DAYS,
      isGrace: m.state === 'grace', isExpired: m.state === 'expired',
      installed: app.modules.loaded.includes(m.name),
    }));
    // Licensed modules that are installed but not in the license (read-only): the admin should see them too.
    const listed = new Set(modules.map((m) => m.name));
    const unlicensed = [...app.modules.manifests.values()].filter((mf) => mf.license && !listed.has(mf.name)).map((mf) => ({ name: mf.name }));
    const reason = reasons.get(req.user.id) ?? '';
    reasons.delete(req.user.id);
    return render(req, res, 'admin/license', {
      hasLicense: !!license, id: license?.id, customer: license?.customer, signer: license?.signer, issued: license ? day(license.issued) : '',
      problem, rows, hasRows: rows.length > 0, unlicensed, hasUnlicensed: unlicensed.length > 0, graceDays: GRACE_DAYS,
      toasts: reason ? [{ type: 'error', text: reason }] : [],
    });
  }, opts);

  router.post('/admin/license', async (req, res) => {
    const text = typeof req.body?.license === 'string' ? req.body.license : '';
    try {
      const lic = await app.license.install(text);
      await app.audit({ userId: req.user.id, action: 'admin.license.install', target: lic.id, details: { customer: lic.customer, signer: lic.signer, modules: [...lic.modules.keys()] }, req });
      return back(res, '/admin/license', 'license_installed');
    } catch (err) {
      reasons.set(req.user.id, err instanceof LicenseError ? err.message : app.t(req.lang, 'admin.msg.license_failed'));
      if (!(err instanceof LicenseError)) app.log.warn(`License install failed: ${err.message}`);
      return back(res, '/admin/license', 'license_failed');
    }
  }, { ...opts, bodyLimit: 80 * 1024 });
}
