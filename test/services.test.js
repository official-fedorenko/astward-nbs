import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqlite } from '../core/db/sqlite.js';
import { createRouter } from '../core/router.js';
import { runMigrations } from '../core/db/migrate.js';
import { loadModules } from '../core/modules.js';
import { createServiceRegistry } from '../core/services.js';

const CORE_SQL = join(import.meta.dirname, '..', 'core', 'migrations', 'sqlite');

/** Creates a modules/ folder from { name: { requires, entry } }. */
function makeModules(spec) {
  const dir = mkdtempSync(join(tmpdir(), 'nbs-svc-'));
  for (const [name, def] of Object.entries(spec)) {
    const mdir = join(dir, name);
    mkdirSync(mdir, { recursive: true });
    writeFileSync(join(mdir, 'module.json'), JSON.stringify({
      name, version: '1.0.0', core: '>=0.1.0 <1.0.0', entry: 'index.mjs', requires: def.requires ?? {},
    }));
    writeFileSync(join(mdir, 'index.mjs'), def.entry);
  }
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

async function makeApp() {
  const sqlite = openSqlite(':memory:');
  await runMigrations(sqlite, { module: 'core', dir: CORE_SQL });
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  return { app: { db: { sqlite }, router: createRouter(), log, setUserLoader() {}, onShutdown() {} }, sqlite };
}

/** Runs the modules; the results modules leave in globalThis.__svc are returned too. */
async function run(spec) {
  globalThis.__svc = {};
  const { dir, done } = makeModules(spec);
  const { app, sqlite } = await makeApp();
  try {
    const r = await loadModules(app, { dir, coreVersion: '0.2.0' });
    return { r, seen: globalThis.__svc, skipReason: (n) => r.skipped.find((s) => s.name === n)?.reason };
  } finally {
    sqlite.close?.();
    done();
    delete globalThis.__svc;
  }
}

const PROVIDER = 'export default function (app) { app.provide("files", { id: "files" }); app.provide("files.storage", () => "stored"); }';

test('services: a module provides, a module that requires it uses it', async () => {
  const { r, seen } = await run({
    files: { entry: PROVIDER },
    reports: {
      requires: { files: '^1.0.0' },
      entry: 'export default function (app) { const s = app.service("files.storage"); globalThis.__svc.out = [app.service("files").id, s()]; }',
    },
  });
  assert.deepEqual(r.loaded, ['files', 'reports']);
  assert.deepEqual(seen.out, ['files', 'stored']);
});

test('services: a module sees its own services right after provide(), and core.* needs no requires', async () => {
  const { r, seen, skipReason } = await run({
    own: { entry: 'export default function (app) { app.provide("own.x", 5); globalThis.__svc.own = app.service("own.x"); globalThis.__svc.core = app.service("core.nothing", { optional: true }); }' },
    badcore: { entry: 'export default function (app) { app.service("core.nothing"); }' },
  });
  assert.deepEqual(r.loaded, ['own']);
  assert.equal(seen.own, 5);
  assert.equal(seen.core, undefined);
  assert.match(skipReason('badcore'), /Service "core.nothing" is not provided/);
});

test('services: using a service without "requires" is refused, even an optional one, and the error names the entry', async () => {
  const { r, skipReason } = await run({
    files: { entry: PROVIDER },
    greedy: { entry: 'export default function (app) { app.service("files.storage"); }' },
    greedyopt: { entry: 'export default function (app) { app.service("files", { optional: true }); }' },
    // "zzz" sorts after "files" and loads later, but without requires nothing guarantees it
    zzz: { entry: 'export default function (app) { app.service("nobody.thing", { optional: true }); }' },
  });
  assert.deepEqual(r.loaded, ['files']);
  assert.match(skipReason('greedy'), /add "files" to "requires"/);
  assert.match(skipReason('greedyopt'), /add "files" to "requires"/);
  assert.match(skipReason('zzz'), /add "nobody" to "requires"/);
});

test('services: a name must start with the providing module\'s own name', async () => {
  const { r, skipReason } = await run({
    alpha: { entry: 'export default function (app) { app.provide("beta.x", 1); }' },
    beta: { entry: 'export default function (app) { app.provide("beta2", 1); }' },
    gamma: { entry: 'export default function (app) { app.provide("core.x", 1); }' },
    delta: { entry: 'export default function (app) { app.provide("delta-x.y", 1); }' },
  });
  assert.deepEqual(r.loaded, []);
  assert.match(skipReason('alpha'), /must start with "alpha"/);
  assert.match(skipReason('beta'), /must start with "beta"/);
  assert.match(skipReason('gamma'), /must start with "gamma"/);
  assert.match(skipReason('delta'), /must start with "delta"/);
});

test('services: bad names and missing values are refused', async () => {
  for (const [bad, re] of [['"Files"', /invalid/], ['"files."', /invalid/], ['"files..x"', /invalid/], ['"files.1x"', /invalid/], ['"files x"', /invalid/], ['42', /invalid/]]) {
    const { r, skipReason } = await run({ files: { entry: `export default function (app) { app.provide(${bad}, 1); }` } });
    assert.deepEqual(r.loaded, [], bad);
    assert.match(skipReason('files'), re, bad);
  }
  const { skipReason } = await run({ files: { entry: 'export default function (app) { app.provide("files", undefined); }' } });
  assert.match(skipReason('files'), /the value is missing/);
});

test('services: providing a name twice is an error', async () => {
  const { r, skipReason } = await run({
    files: { entry: 'export default function (app) { app.provide("files.storage", 1); app.provide("files.storage", 2); }' },
  });
  assert.deepEqual(r.loaded, []);
  assert.match(skipReason('files'), /"files.storage" is already provided/);
});

test('services: optional lookup returns undefined; a missing required one throws a clear error', async () => {
  const { r, seen, skipReason } = await run({
    files: { entry: PROVIDER },
    soft: { requires: { files: '^1.0.0' }, entry: 'export default function (app) { globalThis.__svc.soft = [app.service("files.nope", { optional: true }), app.service("files", { optional: true }).id]; }' },
    hard: { requires: { files: '^1.0.0' }, entry: 'export default function (app) { app.service("files.nope"); }' },
  });
  assert.deepEqual(r.loaded, ['files', 'soft']);
  assert.deepEqual(seen.soft, [undefined, 'files']);
  assert.match(skipReason('hard'), /Service "files.nope" is not provided \(is module "files" loaded\?\)/);
});

test('services: a module whose register() throws after provide() leaves nothing behind, its dependents are skipped', async () => {
  const { r, seen, skipReason } = await run({
    broken: { entry: 'export default function (app) { app.provide("broken", 1); app.provide("broken.x", 2); throw new Error("boom"); }' },
    child: { requires: { broken: '^1.0.0' }, entry: 'export default function (app) { globalThis.__svc.child = true; }' },
    // a module that does not require "broken" cannot look at its services at all
    peeker: { entry: 'export default function (app) { app.service("broken", { optional: true }); }' },
  });
  assert.deepEqual(r.loaded, []);
  assert.match(skipReason('peeker'), /add "broken" to "requires"/);
  assert.equal(skipReason('broken'), 'boom');
  assert.match(skipReason('child'), /requires "broken"/);
  assert.equal(seen.child, undefined);
});

test('services: a failed module\'s names are free again, and a late provide() after register() is refused', async () => {
  // the same module name cannot be loaded twice in one run, so the registry is used directly
  const reg = createServiceRegistry();
  const failed = reg.scoped('files', {});
  failed.provide('files.storage', 1);
  failed.abandon();
  const other = reg.scoped('reports', { files: '^1.0.0' });
  assert.equal(other.service('files.storage', { optional: true }), undefined);
  const retry = reg.scoped('files', {});
  retry.provide('files.storage', 2);
  assert.throws(() => other.service('files.storage'), /not provided/); // not yet committed
  retry.commit();
  assert.equal(other.service('files.storage'), 2);
  assert.throws(() => retry.provide('files.late', 1), /during register\(\)/);
  assert.throws(() => reg.scoped('files', {}).provide('files.storage', 3), /already provided/);
});

test('services: a late provide() from a module that timed out is refused', async () => {
  globalThis.__svc = {};
  const { dir, done } = makeModules({
    slow: { entry: 'export default async function (app) { await new Promise((r) => setTimeout(r, 150)); try { app.provide("slow", 1); } catch (e) { globalThis.__svc.err = e.message; } }' },
  });
  const { app, sqlite } = await makeApp();
  try {
    const r = await loadModules(app, { dir, coreVersion: '0.2.0', registerTimeout: 30 });
    assert.deepEqual(r.loaded, []);
    await new Promise((res) => setTimeout(res, 250));
    assert.match(globalThis.__svc.err, /during register\(\)/);
  } finally {
    sqlite.close?.();
    done();
    delete globalThis.__svc;
  }
});
