import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../config.js';
import { createLogger } from '../core/log.js';
import { createApp } from '../core/app.js';
import { generateKeyPair } from '../core/pkg.js';
import { signLicense, openLicense, moduleState, validatePayload, LicenseError, GRACE_DAYS } from '../core/license.js';

const DAY = 86_400_000;
const keys = generateKeyPair();
const other = generateKeyPair();
const trusted = new Map([['vendor', keys.publicKey]]);
const payload = (modules, over = {}) => ({ id: 'lic-1', customer: 'Acme', issued: '2026-12-01', modules, ...over });
const sign = (p, k = keys, signer = 'vendor') => signLicense({ privateKey: k.privateKey, signer, payload: p });

test('a signed license opens; the payload is normalized', () => {
  const lic = openLicense(sign(payload({ crm: { expires: '2027-06-30' }, wiki: { expires: null } })), { trusted });
  assert.equal(lic.signer, 'vendor');
  assert.equal(lic.customer, 'Acme');
  assert.equal(lic.modules.get('crm'), Date.parse('2027-06-30T23:59:59.999Z'), 'a date alone runs to the end of that day');
  assert.equal(lic.modules.get('wiki'), null);
});

test('a license is refused when the signature, the key or the content is wrong', () => {
  const text = sign(payload({ crm: { expires: null } }));
  assert.throws(() => openLicense(text, { trusted: new Map() }), /not allowed to sign licenses/);
  assert.throws(() => openLicense(text, { trusted: new Map([['vendor', other.publicKey]]) }), /signature is wrong/);
  const file = JSON.parse(text);
  const forged = Buffer.from(JSON.stringify(payload({ crm: { expires: null }, hack: { expires: null } })), 'utf8').toString('base64url');
  assert.throws(() => openLicense(JSON.stringify({ ...file, payload: forged }), { trusted }), /signature is wrong/);
  assert.throws(() => openLicense('{"format":2}', { trusted }), /not a license file/);
  assert.throws(() => openLicense('nope', { trusted }), /not valid JSON/);
  assert.throws(() => openLicense('x'.repeat(70 * 1024), { trusted }), /larger than/);
});

test('the vendor cannot sign a payload the client would refuse', () => {
  for (const bad of [
    payload({ 'Bad Name': { expires: null } }),
    payload({ crm: { expires: 'tomorrow' } }),
    payload({ crm: { expires: null, extra: 1 } }),
    payload({ crm: { expires: null } }, { customer: '' }),
    payload({ crm: { expires: null } }, { id: 'bad id!' }),
    { ...payload({ crm: { expires: null } }), unknown: 1 },
  ]) assert.throws(() => validatePayload(bad), LicenseError);
  assert.throws(() => sign(payload({}), keys, 'Bad Signer'), /signer/);
});

test('module states: ok, grace, expired, missing', () => {
  const end = Date.parse('2027-01-01T23:59:59.999Z');
  const lic = openLicense(sign(payload({ crm: { expires: '2027-01-01' }, wiki: { expires: null } })), { trusted });
  assert.equal(moduleState(lic, 'crm', end - 10 * DAY).state, 'ok');
  assert.equal(moduleState(lic, 'crm', end - 10 * DAY).daysLeft, 10);
  assert.equal(moduleState(lic, 'crm', end + DAY).state, 'grace');
  assert.equal(moduleState(lic, 'crm', end + (GRACE_DAYS + 1) * DAY).state, 'expired');
  assert.equal(moduleState(lic, 'wiki', end * 2).state, 'ok'); // no end date
  assert.equal(moduleState(lic, 'other', end).state, 'missing');
  assert.equal(moduleState(null, 'crm', end).state, 'missing');
});

// --- in the server: licensed modules become read-only, the others are not touched ---

let root, app, port;
const call = (path, method) => new Promise((resolve, reject) => {
  const req = http.request({ port, host: '127.0.0.1', path, method, headers: { 'Sec-Fetch-Site': 'same-origin' } }, (res) => {
    let text = '';
    res.on('data', (c) => { text += c; });
    res.on('end', () => resolve({ status: res.statusCode, text }));
  });
  req.on('error', reject);
  req.end();
});

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'nbs-lic-'));
  mkdirSync(join(root, 'public'));
  writeFileSync(join(root, 'trust.json'), JSON.stringify({ keys: { vendor: keys.publicKey }, roles: { license: ['vendor'] } }));
  const config = loadConfig({ root, file: 'x', env: { PORT: '0', SITE_URL: 'http://localhost:1' } });
  app = createApp({ config, log: createLogger({ console: false }) });
  app.modules.manifests.set('crm', { name: 'crm', license: true });
  app.modules.manifests.set('free', { name: 'free', license: false });
  for (const name of ['crm', 'free']) {
    const s = app.router.scoped(name);
    s.router.get(`/${name}`, (req, res) => res.json({ ok: true }));
    s.router.post(`/${name}`, (req, res) => res.json({ ok: true }));
    s.commit();
  }
  port = (await app.listen(0, '127.0.0.1')).port;
});
after(async () => {
  await app.close({ grace: 100 });
  rmSync(root, { recursive: true, force: true });
});

test('without a license a licensed module is read-only; a free module and reading are not affected', async () => {
  await app.license.load();
  assert.equal((await call('/crm', 'GET')).status, 200);
  const blocked = await call('/crm', 'POST');
  assert.equal(blocked.status, 403);
  assert.match(blocked.text, /license/);
  assert.equal((await call('/free', 'POST')).status, 200);
});

test('installing a valid license opens the module for changes; a bad file or an older license changes nothing', async () => {
  const future = new Date(Date.now() + 90 * DAY).toISOString().slice(0, 10);
  await app.license.install(sign(payload({ crm: { expires: future } }, { issued: '2026-12-10' })));
  assert.equal((await call('/crm', 'POST')).status, 200);
  assert.equal(JSON.parse(readFileSync(join(root, 'data', 'license.json'), 'utf8')).signer, 'vendor');

  await assert.rejects(app.license.install(sign(payload({ crm: { expires: future } }, { issued: '2026-12-10' }), other)), /signature is wrong/);
  await assert.rejects(app.license.install(sign(payload({ crm: { expires: '2020-01-01' } }, { issued: '2026-11-01' }))), /older than the installed/);
  assert.equal((await call('/crm', 'POST')).status, 200, 'the installed license is intact');
});

test('an expired license (past the grace period) makes the module read-only again after a reload', async () => {
  const past = new Date(Date.now() - (GRACE_DAYS + 5) * DAY).toISOString().slice(0, 10);
  writeFileSync(join(root, 'data', 'license.json'), sign(payload({ crm: { expires: past } }, { issued: '2026-12-12' })));
  await app.license.load();
  assert.equal((await call('/crm', 'POST')).status, 403);
  assert.equal((await call('/crm', 'GET')).status, 200);
  writeFileSync(join(root, 'data', 'license.json'), '{broken');
  await app.license.load();
  assert.match(app.license.problem, /not valid JSON/);
  assert.equal((await call('/crm', 'POST')).status, 403);
});

// --- bearer routes (token-authenticated API for non-browser clients, e.g. the hub agent) ---

test('bearer routes: no CSRF check, the token is required and passed to the handler, bad options are refused', async () => {
  const s = app.router.scoped('free');
  s.router.post('/api/echo', (req, res) => res.json({ token: req.bearerToken, user: req.user ?? null }), { bearer: true });
  s.commit();
  const post = (headers) => new Promise((resolve, reject) => {
    const r = http.request({ port, host: '127.0.0.1', path: '/api/echo', method: 'POST', headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text, headers: res.headers }));
    });
    r.on('error', reject);
    r.end('{}');
  });
  const token = 'T'.repeat(43);
  const ok = await post({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }); // no Origin, no Sec-Fetch-Site
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.text), { token, user: null });
  const none = await post({ 'Content-Type': 'application/json' });
  assert.equal(none.status, 401);
  assert.equal(none.headers['www-authenticate'], 'Bearer');
  assert.equal((await post({ Authorization: 'Bearer short' })).status, 401);
  assert.equal((await post({ Authorization: 'Basic abcdefghijklmnopqrstuvwxyz' })).status, 401);
  const bad = app.router.scoped('free');
  assert.throws(() => bad.router.post('/other', () => {}, { bearer: true }), /under \/api\//);
  assert.throws(() => bad.router.post('/api/x', () => {}, { bearer: true, private: true }), /incompatible/);
  assert.throws(() => bad.router.post('/api/x', () => {}, { bearer: 'yes' }), /true or false/);
  bad.abandon();
});

test('bearer routes with authorize: the token is checked before the body is read', async () => {
  let handled = 0;
  const s = app.router.scoped('free');
  s.router.post('/api/guarded', (req, res) => { handled += 1; res.json({ client: req.client }); }, {
    bearer: true, bodyLimit: 10,
    authorize: async (req) => { if (req.bearerToken !== 'G'.repeat(40)) return false; req.client = 'acme'; return true; },
  });
  s.commit();
  const post = (token, body) => new Promise((resolve, reject) => {
    const r = http.request({ port, host: '127.0.0.1', path: '/api/guarded', method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text, headers: res.headers }));
    });
    r.on('error', reject);
    r.end(body);
  });
  const big = JSON.stringify({ x: 'y'.repeat(1000) }); // over the bodyLimit: a 413 would mean the body was read first
  const refused = await post('W'.repeat(40), big);
  assert.equal(refused.status, 401);
  assert.match(refused.headers['www-authenticate'], /invalid_token/);
  assert.equal(handled, 0);
  const ok = await post('G'.repeat(40), '{}');
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.text), { client: 'acme' });
  const bad = app.router.scoped('free');
  assert.throws(() => bad.router.post('/api/y', () => {}, { authorize: () => true }), /only with bearer/);
  bad.abandon();
});
