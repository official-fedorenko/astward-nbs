import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgent, loadState, saveState, normalizeHubUrl, checkToken, AgentError, AGENT_ERRORS } from '../core/agent.js';
import { sha256 } from '../core/pkg.js';

const TOKEN = 'T'.repeat(43);
const HUB = 'https://hub.example.com';
let root;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'nbs-agent-'));
  await saveState(root, { ...(await loadState(root)), hubUrl: HUB, token: TOKEN, enabled: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
const PKG = Buffer.from('not a real package, the installer is a stub here');
const pkgInfo = { name: 'crm', version: '0.4.0', sha256: sha256(PKG), url: `${HUB}/api/agent/v1/packages/crm/0.4.0` };

function setup({ answer, onPackage } = {}) {
  const calls = [];
  const installs = [];
  const licenses = [];
  const restarts = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/checkin')) return typeof answer === 'function' ? answer(JSON.parse(init.body), calls.length) : json(answer);
    return onPackage ? onPackage(url, init) : new Response(PKG);
  };
  const agent = createAgent({
    root, fetchFn,
    getInfo: async () => ({ core: '0.1.0', coreSigner: 'vendor', modules: [{ name: 'auth', version: '0.1.0', signer: null }, { name: 'crm', version: '0.3.0', signer: 'vendor' }], license: { license: { id: 'lic-1', issued: Date.parse('2026-12-01'), modules: new Map([['crm', Date.parse('2027-01-01')], ['wiki', null]]) } } }),
    setLicense: async (t) => { licenses.push(t); },
    installPackage: async (buf) => { installs.push(buf); return { name: 'crm', version: '0.4.0', status: 'upgraded' }; },
    requestRestart: () => { restarts.push(1); return true; },
  });
  return { agent, calls, installs, licenses, restarts };
}

test('hub address and token rules', () => {
  assert.equal(normalizeHubUrl('https://hub.example.com/'), HUB);
  assert.equal(normalizeHubUrl('http://localhost:4000'), 'http://localhost:4000');
  for (const bad of ['http://hub.example.com', 'ftp://x', 'https://u:p@hub.example.com', 'https://hub.example.com/x', 'https://hub.example.com/?a=1', 'nonsense']) assert.throws(() => normalizeHubUrl(bad), AgentError, bad);
  assert.equal(checkToken(TOKEN), TOKEN);
  assert.throws(() => checkToken('short'), AgentError);
  assert.throws(() => checkToken(`${TOKEN}!`), AgentError);
});

test('check-in: the request carries versions and the license; the answer is clamped, acked and filtered', async () => {
  const { agent, calls } = setup({ answer: { schema: 1, nextCheckinSec: 5, ack: [], license: null, packages: [pkgInfo, { ...pkgInfo, name: 'evil', url: 'https://other.example.com/x' }, { name: 'bad' }], commands: [] } });
  const r = await agent.checkin();
  assert.equal(r.ok, true);
  assert.equal(r.nextSec, 60, 'clamped from below');
  const { init } = calls[0];
  assert.equal(init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(init.redirect, 'error');
  const body = JSON.parse(init.body);
  assert.deepEqual([body.schema, body.seq, body.core], [1, 1, '0.1.0']);
  assert.deepEqual(body.modules, [{ name: 'auth', version: '0.1.0', signer: null }, { name: 'crm', version: '0.3.0', signer: 'vendor' }]);
  assert.equal(body.coreSigner, 'vendor');
  assert.deepEqual(body.license, { id: 'lic-1', issued: '2026-12-01T00:00:00.000Z', modules: { crm: '2027-01-01T00:00:00.000Z', wiki: null } });
  assert.match(body.nonce, /^[A-Za-z0-9_-]{16}$/);
  const state = await loadState(root);
  assert.deepEqual(state.available.map((p) => p.name), ['crm'], 'only well-formed packages from the hub itself');
  assert.equal(statSync(join(root, 'data', 'agent.json')).isFile(), true);
});

test('check-in: signers are always present, null when the server does not know one', async () => {
  const calls = [];
  const agent = createAgent({
    root, fetchFn: async (url, init) => { calls.push(JSON.parse(init.body)); return json({ schema: 1 }); },
    getInfo: async () => ({ core: '0.1.0', modules: [{ name: 'auth', version: '0.1.0' }, { name: 'wiki', version: '1.0.0', signer: undefined }], license: null }),
    setLicense: async () => {}, installPackage: async () => ({}),
  });
  await agent.checkin();
  assert.equal(calls[0].coreSigner, null);
  assert.deepEqual(calls[0].modules, [{ name: 'auth', version: '0.1.0', signer: null }, { name: 'wiki', version: '1.0.0', signer: null }]);
  assert.equal(calls[0].schema, 1);
});

test('the refusal texts are exported constants and are what the agent reports', async () => {
  assert.ok(Object.isFrozen(AGENT_ERRORS));
  assert.deepEqual(Object.keys(AGENT_ERRORS).sort(), ['coreInstallsOff', 'installsOff']);
  assert.equal(AGENT_ERRORS.installsOff, 'hub-driven updates are switched off on this server');
  assert.equal(AGENT_ERRORS.coreInstallsOff, 'core updates from the hub are switched off on this server');
  const off = setup({ answer: { schema: 1, ack: [], packages: [pkgInfo], commands: [{ id: 'c1', type: 'install', package: { name: 'crm', version: '0.4.0' } }] } });
  await off.agent.checkin();
  assert.equal((await loadState(root)).results[0].error, AGENT_ERRORS.installsOff);
  await saveState(root, { ...(await loadState(root)), autoInstall: true, done: [], results: [] });
  const core = Buffer.concat([Buffer.from('NBSPKG1\n', 'latin1'), Buffer.alloc(4)]);
  const manifest = Buffer.from(JSON.stringify({ kind: 'core', signer: 'vendor' }));
  core.writeUInt32BE(manifest.length, 8);
  const buf = Buffer.concat([core, manifest]);
  const info = { name: 'core', version: '0.2.0', sha256: sha256(buf), url: `${HUB}/api/agent/v1/packages/core/0.2.0` };
  const c = setup({ answer: { schema: 1, ack: [], packages: [info], commands: [{ id: 'c2', type: 'install', package: { name: 'core', version: '0.2.0' } }] }, onPackage: () => new Response(buf) });
  await c.agent.checkin();
  assert.equal((await loadState(root)).results[0].error, AGENT_ERRORS.coreInstallsOff);
});

test('commands are refused while hub-driven updates are off, and the refusal is reported', async () => {
  const { agent, installs, calls } = setup({ answer: { schema: 1, ack: [], packages: [pkgInfo], commands: [{ id: 'cmd_1', type: 'install', package: { name: 'crm', version: '0.4.0' } }, { id: 'cmd_2', type: 'shell', command: 'rm -rf /' }] } });
  await agent.checkin();
  assert.equal(installs.length, 0);
  assert.equal(calls.length, 1, 'nothing was downloaded');
  const { results } = await loadState(root);
  assert.deepEqual(results.map((r) => [r.id, r.status]), [['cmd_1', 'failed'], ['cmd_2', 'failed']]);
  assert.match(results[0].error, /switched off/);
  assert.match(results[1].error, /unsupported/);
});

test('an install command: download, SHA-256 check, install, result kept until acked, never run twice', async () => {
  await saveState(root, { ...(await loadState(root)), autoInstall: true, autoRestart: true });
  let round = 0;
  const cmd = { id: 'cmd_1', type: 'install', package: { name: 'crm', version: '0.4.0' } };
  const { agent, installs, calls, restarts } = setup({
    answer: (body) => {
      round += 1;
      if (round === 1) return json({ schema: 1, ack: [], packages: [pkgInfo], commands: [cmd] });
      if (round === 2) { assert.deepEqual(body.results.map((r) => [r.id, r.status]), [['cmd_1', 'ok']]); return json({ schema: 1, ack: [], packages: [pkgInfo], commands: [cmd] }); } // resent, not acked yet
      assert.equal(body.results.length, 1);
      return json({ schema: 1, ack: ['cmd_1'], packages: [], commands: [cmd] });
    },
  });
  await agent.checkin();
  assert.equal(installs.length, 1);
  assert.deepEqual(installs[0], PKG);
  assert.equal(calls[1].init.headers.Authorization, `Bearer ${TOKEN}`, 'the package is fetched with the token');
  assert.equal(restarts.length, 1);
  await agent.checkin();
  await agent.checkin();
  assert.equal(installs.length, 1, 'the same command id is not run again');
  assert.deepEqual((await loadState(root)).results, [], 'the ack removed the result');
});

test('a package that does not match the announced SHA-256, or is not announced, is not installed', async () => {
  await saveState(root, { ...(await loadState(root)), autoInstall: true });
  const { agent, installs } = setup({
    answer: { schema: 1, ack: [], packages: [pkgInfo], commands: [{ id: 'c1', type: 'install', package: { name: 'crm', version: '0.4.0' } }, { id: 'c2', type: 'install', package: { name: 'crm', version: '9.9.9' } }] },
    onPackage: () => new Response(Buffer.from('tampered')),
  });
  await agent.checkin();
  assert.equal(installs.length, 0);
  const { results } = await loadState(root);
  assert.match(results.find((r) => r.id === 'c1').error, /SHA-256/);
  assert.match(results.find((r) => r.id === 'c2').error, /not in the list/);
});

test('a license from the hub is handed to the license manager; a failure there does not stop the check-in', async () => {
  const { agent, licenses } = setup({ answer: { schema: 1, ack: [], packages: [], commands: [], license: { format: 1, signer: 'v', payload: 'x', signature: 'y' } } });
  assert.equal((await agent.checkin()).ok, true);
  assert.equal(licenses.length, 1);
  assert.match(licenses[0], /"format":1/);
});

test('errors: a revoked token and a bad answer are recorded; the delay grows', async () => {
  const a = setup({ answer: () => json({ error: 'revoked' }, 401) });
  const first = await a.agent.checkin();
  assert.equal(first.ok, false);
  assert.match((await loadState(root)).lastError, /refused the token/);
  const second = await a.agent.checkin();
  assert.ok(second.nextSec > first.nextSec);
  const b = setup({ answer: () => new Response('<html>', { status: 200 }) });
  assert.match((await b.agent.checkin()).error, /not valid JSON/);
  const c = setup({ answer: { schema: 2 } });
  assert.match((await c.agent.checkin()).error, /unsupported schema/);
});

test('without a connected hub nothing is sent', async () => {
  await saveState(root, { ...(await loadState(root)), hubUrl: '', token: '' });
  const { agent, calls } = setup({ answer: { schema: 1 } });
  assert.match((await agent.checkin()).error, /not connected/);
  assert.equal(calls.length, 0);
});

test('429 with Retry-After: the next check-in waits that long, a manual one too', async () => {
  let clock = 1_000_000;
  const calls = [];
  const agent = createAgent({
    root, now: () => clock,
    fetchFn: async (url, init) => { calls.push(url); return new Response('{"error":"slow"}', { status: 429, headers: { 'Retry-After': '120' } }); },
    getInfo: async () => ({ core: '0.1.0', modules: [], license: null }), setLicense: async () => {}, installPackage: async () => {},
  });
  const r = await agent.checkin();
  assert.equal(r.ok, false);
  assert.equal(r.nextSec, 120);
  const early = await agent.checkin();
  assert.match(early.error, /asked to wait/);
  assert.equal(calls.length, 1, 'nothing was sent while waiting');
  clock += 121_000;
  await agent.checkin();
  assert.equal(calls.length, 2);
});

test('a core package from the hub needs the separate core permission', async () => {
  await saveState(root, { ...(await loadState(root)), autoInstall: true });
  const core = Buffer.concat([Buffer.from('NBSPKG1\n', 'latin1'), Buffer.alloc(4), Buffer.from('{}')]);
  const manifest = Buffer.from(JSON.stringify({ kind: 'core', signer: 'vendor' }));
  core.writeUInt32BE(manifest.length, 8);
  const buf = Buffer.concat([core.subarray(0, 12), manifest]);
  const info = { name: 'core', version: '0.2.0', sha256: sha256(buf), url: `${HUB}/api/agent/v1/packages/core/0.2.0` };
  const cmd = { id: 'core1', type: 'install', package: { name: 'core', version: '0.2.0' } };
  const a = setup({ answer: { schema: 1, ack: [], packages: [info], commands: [cmd] }, onPackage: () => new Response(buf) });
  await a.agent.checkin();
  assert.equal(a.installs.length, 0);
  assert.match((await loadState(root)).results[0].error, /core updates from the hub are switched off/);
  await saveState(root, { ...(await loadState(root)), autoInstallCore: true, done: [] });
  const b = setup({ answer: { schema: 1, ack: [], packages: [info], commands: [{ ...cmd, id: 'core2' }] }, onPackage: () => new Response(buf) });
  await b.agent.checkin();
  assert.equal(b.installs.length, 1);
});

test('connecting another hub or token resets the counters, results, command ids and permissions', async () => {
  const { connectState, disconnectedState } = await import('../core/agent.js');
  const old = { ...(await loadState(root)), seq: 9, results: [{ id: 'r' }], done: ['c1'], autoInstall: true, autoInstallCore: true, autoRestart: true };
  const same = connectState(old, HUB, TOKEN);
  assert.deepEqual([same.seq, same.done, same.autoInstall], [9, ['c1'], true], 'the same hub and token keep their state');
  const other = connectState(old, 'https://other.example.com', TOKEN);
  assert.deepEqual([other.seq, other.results, other.done, other.autoInstall, other.autoInstallCore, other.autoRestart], [0, [], [], false, false, false]);
  const gone = disconnectedState(old);
  assert.deepEqual([gone.hubUrl, gone.token, gone.enabled, gone.seq, gone.done], ['', '', false, 0, []]);
});
