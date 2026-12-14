import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { shouldSupervise, supervise } from '../core/supervisor.js';

test('shouldSupervise: only a plain start without another supervisor', () => {
  assert.equal(shouldSupervise({}, []), true);
  assert.equal(shouldSupervise({ NBS_CHILD: '1' }, []), false);
  assert.equal(shouldSupervise({ SUPERVISED: '1' }, []), false); // systemd from deploy/install.sh
  assert.equal(shouldSupervise({ NBS_SUPERVISOR: '0' }, []), false);
  assert.equal(shouldSupervise({}, ['--watch']), false); // npm run dev
});

function fakeSpawn() {
  const children = [];
  const fn = (cmd, args, opts) => {
    const c = new EventEmitter();
    c.cmd = cmd; c.args = args; c.opts = opts; c.connected = true;
    c.send = (m) => { c.sent = m; };
    c.kill = () => {};
    children.push(c);
    return c;
  };
  return { fn, children };
}

test('supervise: starts a new child after a restart request, exits with the code otherwise', async () => {
  const { fn, children } = fakeSpawn();
  let exited = null;
  const before = { int: process.listenerCount('SIGINT'), term: process.listenerCount('SIGTERM') };
  supervise('start.js', { spawnFn: fn, exit: (c) => { exited = c; }, env: { A: '1' }, rollback: async () => null });
  try {
    assert.equal(children.length, 1);
    assert.equal(children[0].opts.env.NBS_CHILD, '1');
    assert.equal(children[0].opts.env.SUPERVISED, '1');
    assert.equal(children[0].opts.env.A, '1');
    children[0].emit('message', 'restart');
    children[0].emit('exit', 0, null);
    assert.equal(children.length, 2, 'a restart was requested: a new child');
    assert.equal(exited, null);
    children[1].emit('exit', 3, null);
    await new Promise((r) => setImmediate(r));
    assert.equal(children.length, 2, 'no request: no new child');
    assert.equal(exited, 3);
  } finally {
    for (const ev of ['SIGINT', 'SIGTERM']) {
      const keep = before[ev === 'SIGINT' ? 'int' : 'term'];
      process.listeners(ev).slice(keep).forEach((l) => process.off(ev, l));
    }
  }
});

test('supervise: a crash while a core update is on probation rolls it back and starts the old version', async () => {
  const { fn, children } = fakeSpawn();
  let exited = null;
  let pending = true;
  const rollbacks = [];
  const before = { int: process.listenerCount('SIGINT'), term: process.listenerCount('SIGTERM') };
  const rollback = async (root, opts) => { rollbacks.push(opts.reason); if (!pending) return null; pending = false; return { from: '0.1.0', to: '0.2.0' }; };
  supervise('x/start.js', { spawnFn: fn, exit: (c) => { exited = c; }, env: {}, rollback, log: { warn() {}, error() {} } });
  try {
    children[0].emit('exit', 1, null); // the new version crashed
    await new Promise((r) => setImmediate(r));
    assert.equal(children.length, 2, 'the old version is started');
    assert.equal(exited, null);
    assert.match(rollbacks[0], /crashed/);
    children[1].emit('exit', 1, null); // crashed again, nothing left to roll back
    await new Promise((r) => setImmediate(r));
    assert.equal(children.length, 2);
    assert.equal(exited, 1);
  } finally {
    for (const ev of ['SIGINT', 'SIGTERM']) {
      const keep = before[ev === 'SIGINT' ? 'int' : 'term'];
      process.listeners(ev).slice(keep).forEach((l) => process.off(ev, l));
    }
  }
});
