// Optional module dependencies: the "optional" manifest field, load order, absence rules, cycle rule, services.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqlite } from '../core/db/sqlite.js';
import { createRouter } from '../core/router.js';
import { runMigrations } from '../core/db/migrate.js';
import { loadModules, validateManifest, ManifestError, sortByDependencies, setModuleEnabled } from '../core/modules.js';
import { createServiceRegistry } from '../core/services.js';
import { compatibilityWarnings, compatibilityProblems } from '../core/setup/commands.js';

const CORE_SQL = join(import.meta.dirname, '..', 'core', 'migrations', 'sqlite');

/** Spec: { name: { version, requires, optional, entry } }. The entry body defaults to "record my name in the load order". */
function makeModules(spec) {
  const dir = mkdtempSync(join(tmpdir(), 'nbs-opt-'));
  for (const [name, def] of Object.entries(spec)) {
    const mdir = join(dir, name);
    mkdirSync(mdir, { recursive: true });
    const entry = def.entry ?? `export default function (app) { globalThis.__opt.order.push(${JSON.stringify(name)}); }`;
    // Declare what the entry provides, like a real module does (provides is required from core 1.0).
    const derived = [...entry.matchAll(/app\.provide\("([^"]+)"/g)].map((m) => m[1]);
    const provides = def.provides === undefined ? derived : def.provides; // def.provides null: the field is left out
    writeFileSync(join(mdir, 'module.json'), JSON.stringify({
      name, version: def.version ?? '1.0.0', core: '>=0.1.0 <1.0.0', entry: 'index.mjs',
      requires: def.requires ?? {}, optional: def.optional ?? {}, ...(provides === null ? {} : { provides }),
    }));
    writeFileSync(join(mdir, 'index.mjs'), entry);
  }
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Runs the modules. disabled: names to switch off before loading. Returns the result, the log and what modules left in __opt. */
async function run(spec, { disabled = [] } = {}) {
  globalThis.__opt = { order: [] };
  const { dir, done } = makeModules(spec);
  const sqlite = openSqlite(':memory:');
  await runMigrations(sqlite, { module: 'core', dir: CORE_SQL });
  for (const n of disabled) await sqlite.run('INSERT INTO modules (name, enabled, version, updated_at) VALUES (?, 0, ?, 0)', [n, '1.0.0']);
  const warns = [];
  const log = { debug() {}, info() {}, warn: (m) => warns.push(m), error() {} };
  const app = { db: { sqlite }, router: createRouter(), log, setUserLoader() {}, onShutdown() {} };
  try {
    const r = await loadModules(app, { dir, coreVersion: '0.2.0' });
    return { r, warns, seen: globalThis.__opt, skipReason: (n) => r.skipped.find((s) => s.name === n)?.reason, sqlite, manifests: r.manifests };
  } finally {
    done();
    delete globalThis.__opt;
  }
}

const PROVIDER = 'export default function (app) { globalThis.__opt.order.push("licenses"); app.provide("licenses", { id: "licenses" }); app.provide("licenses.check", () => "ok"); }';
const CONSUMER = 'export default function (app) { globalThis.__opt.order.push("agent"); globalThis.__opt.svc = app.service("licenses", { optional: true }); }';

// --- manifest --------------------------------------------------------------------------------
const manifest = (over) => ({ name: 'm', version: '1.0.0', core: '^0.1.0', ...over });

test('optional manifest: defaults to {}, is kept and frozen', () => {
  assert.deepEqual(validateManifest(manifest(), 'm').optional, {});
  const m = validateManifest(manifest({ optional: { licenses: '^1.0.0' } }), 'm');
  assert.deepEqual(m.optional, { licenses: '^1.0.0' });
  assert.throws(() => { m.optional.x = '1'; }, TypeError);
});

test('optional manifest: validation errors (shape, names, ranges, itself, both lists)', () => {
  const bad = (optional, re) => assert.throws(() => validateManifest(manifest({ optional }), 'm'), (e) => e instanceof ManifestError && re.test(e.message), JSON.stringify(optional));
  bad([], /optional: an object/);
  bad('licenses', /optional: an object/);
  bad({ Licenses: '^1.0.0' }, /optional: bad name "Licenses"/);
  bad({ licenses: 'banana' }, /optional\.licenses:/);
  bad({ licenses: 1 }, /optional\.licenses:/);
  bad({ m: '^1.0.0' }, /optional: a module cannot list itself/);
  assert.throws(() => validateManifest(manifest({ requires: { licenses: '^1.0.0' }, optional: { licenses: '^1.0.0' } }), 'm'), /optional\.licenses: already in "requires"/);
  // requires keeps its checks
  assert.throws(() => validateManifest(manifest({ requires: { m: '^1.0.0' } }), 'm'), /requires: a module cannot list itself/);
});

// --- load order and absence ------------------------------------------------------------------
test('optional: an installed and enabled provider loads before the consumer, even when it sorts later', async () => {
  const { r, seen } = await run({
    agent: { optional: { licenses: '^1.0.0' }, entry: CONSUMER },
    licenses: { entry: PROVIDER },
  });
  assert.deepEqual(seen.order, ['licenses', 'agent']);
  assert.deepEqual(r.loaded, ['licenses', 'agent']);
  assert.equal(seen.svc.id, 'licenses');
});

test('optional: the consumer loads without the provider (not installed), service is undefined', async () => {
  const { r, seen, warns } = await run({ agent: { optional: { licenses: '^1.0.0' }, entry: CONSUMER } });
  assert.deepEqual(r.loaded, ['agent']);
  assert.equal(seen.svc, undefined);
  assert.deepEqual(warns, []);
});

test('optional: a disabled provider counts as absent', async () => {
  const { r, seen, warns } = await run({
    agent: { optional: { licenses: '^1.0.0' }, entry: CONSUMER },
    licenses: { entry: PROVIDER },
  }, { disabled: ['licenses'] });
  assert.deepEqual(r.loaded, ['agent']);
  assert.equal(seen.svc, undefined);
  assert.deepEqual(warns, []);
});

test('optional: an incompatible version is treated as absent for this consumer with a warning, but loads for others', async () => {
  const other = 'export default function (app) { globalThis.__opt.other = app.service("licenses"); }';
  const { r, seen, warns } = await run({
    agent: { optional: { licenses: '^2.0.0' }, entry: CONSUMER },
    licenses: { version: '1.5.0', entry: PROVIDER },
    zother: { requires: { licenses: '^1.0.0' }, entry: other },
  });
  assert.deepEqual(r.loaded.sort(), ['agent', 'licenses', 'zother']);
  assert.equal(seen.svc, undefined);
  assert.equal(seen.other.id, 'licenses');
  assert.equal(warns.length, 1);
  assert.match(warns[0], /"agent".*optional module "licenses" 1\.5\.0 does not fit \^2\.0\.0.*absent/);
});

test('optional: a provider that fails in register() does not stop the consumer, its service is undefined', async () => {
  const { r, seen, skipReason } = await run({
    agent: { optional: { licenses: '^1.0.0' }, entry: CONSUMER },
    licenses: { entry: 'export default function (app) { app.provide("licenses", { id: "x" }); throw new Error("boom"); }' },
  });
  assert.deepEqual(r.loaded, ['agent']);
  assert.equal(skipReason('licenses'), 'boom');
  assert.equal(seen.svc, undefined);
});

test('optional: a provider skipped for its own missing requires does not stop the consumer', async () => {
  const { r, seen } = await run({
    agent: { optional: { licenses: '^1.0.0' }, entry: CONSUMER },
    licenses: { requires: { ghost: '^1.0.0' }, entry: PROVIDER },
  });
  assert.deepEqual(r.loaded, ['agent']);
  assert.equal(seen.svc, undefined);
});

test('optional: dependents of a consumer keep working, and requires of the consumer still count', async () => {
  const { r, skipReason } = await run({
    agent: { requires: { ghost: '^1.0.0' }, optional: { licenses: '^1.0.0' }, entry: CONSUMER },
    licenses: { entry: PROVIDER },
  });
  assert.deepEqual(r.loaded, ['licenses']);
  assert.match(skipReason('agent'), /requires "ghost"/);
});

// --- services --------------------------------------------------------------------------------
test('optional services: without { optional: true } a service of an optional module is refused, with or without the provider', async () => {
  const hard = 'export default function (app) { app.service("licenses.check"); }';
  for (const withProvider of [true, false]) {
    const { r, skipReason } = await run({
      agent: { optional: { licenses: '^1.0.0' }, entry: hard },
      ...(withProvider ? { licenses: { entry: PROVIDER } } : {}),
    });
    assert.ok(!r.loaded.includes('agent'));
    assert.match(skipReason('agent'), /lists "licenses" in "optional": use app\.service\("licenses\.check", \{ optional: true \}\)/);
  }
});

test('optional services: a module that lists nobody cannot look at a service, and the error names both lists', async () => {
  const { skipReason } = await run({
    files: { entry: PROVIDER.replace(/licenses/g, 'files') },
    peek: { entry: 'export default function (app) { app.service("files", { optional: true }); }' },
  });
  assert.match(skipReason('peek'), /add "files" to "requires" or "optional"/);
});

test('optional services: a service name that does not exist in a present optional module is undefined', async () => {
  const { seen } = await run({
    agent: { optional: { licenses: '^1.0.0' }, entry: 'export default function (app) { globalThis.__opt.nope = app.service("licenses.nope", { optional: true }); globalThis.__opt.check = app.service("licenses.check", { optional: true })(); }' },
    licenses: { entry: PROVIDER, provides: ['licenses', 'licenses.check', 'licenses.nope'] }, // declared, never provided: absent
  });
  assert.equal(seen.nope, undefined);
  assert.equal(seen.check, 'ok');
});

test('optional services: registry level, usable=false hides committed services', () => {
  const reg = createServiceRegistry();
  const p = reg.scoped('licenses');
  p.provide('licenses', 1);
  p.commit();
  const fits = reg.scoped('agent', {}, { licenses: true });
  const hidden = reg.scoped('agent2', {}, { licenses: false });
  assert.equal(fits.service('licenses', { optional: true }), 1);
  assert.equal(hidden.service('licenses', { optional: true }), undefined);
  assert.throws(() => hidden.service('licenses'), /lists "licenses" in "optional"/);
  assert.throws(() => fits.service('licenses'), /lists "licenses" in "optional"/);
});

// --- cycles ----------------------------------------------------------------------------------
test('optional cycle: consumer lists a provider optional while the provider requires the consumer; the optional edge is dropped', async () => {
  const clients = 'export default function (app) { globalThis.__opt.order.push("clients"); globalThis.__opt.lic = app.service("licenses", { optional: true }); app.provide("clients", { addLink() {} }); }';
  const licenses = 'export default function (app) { globalThis.__opt.order.push("licenses"); globalThis.__opt.cl = app.service("clients").addLink; app.provide("licenses", { id: "licenses" }); }';
  const { r, seen, warns } = await run({
    clients: { optional: { licenses: '^1.0.0' }, entry: clients },
    licenses: { requires: { clients: '^1.0.0' }, entry: licenses },
  });
  assert.deepEqual(seen.order, ['clients', 'licenses']);
  assert.deepEqual(r.loaded, ['clients', 'licenses']);
  assert.equal(seen.lic, undefined);
  assert.equal(typeof seen.cl, 'function');
  assert.equal(warns.length, 1);
  assert.match(warns[0], /"clients".*"licenses".*dependency cycle \(clients -> licenses -> clients\).*consumer-owned slot.*clients\.addLink/);
});

test('optional cycle: the same when the consumer sorts after the provider alphabetically', async () => {
  const { r, seen, warns } = await run({
    zeta: { optional: { alpha: '^1.0.0' }, entry: 'export default function (app) { globalThis.__opt.order.push("zeta"); globalThis.__opt.a = app.service("alpha", { optional: true }); app.provide("zeta", 1); }' },
    alpha: { requires: { zeta: '^1.0.0' }, provides: null },
  });
  assert.deepEqual(r.loaded, ['zeta', 'alpha']);
  assert.equal(seen.a, undefined);
  assert.equal(warns.length, 1);
});

test('optional cycle: two modules that list each other as optional both load, both edges dropped, one warning each', async () => {
  const entry = (me, other) => `export default function (app) { globalThis.__opt.order.push("${me}"); globalThis.__opt["${me}"] = app.service("${other}", { optional: true }); app.provide("${me}", 1); }`;
  const { r, seen, warns } = await run({
    one: { optional: { two: '^1.0.0' }, entry: entry('one', 'two') },
    two: { optional: { one: '^1.0.0' }, entry: entry('two', 'one') },
  });
  assert.deepEqual(r.loaded, ['one', 'two']);
  assert.equal(seen.one, undefined);
  assert.equal(seen.two, undefined); // "two" loads after "one" but must not see it: the edge is dropped, not reordered
  assert.equal(warns.length, 2);
  assert.ok(warns.every((w) => /dependency cycle/.test(w)));
});

test('optional cycle: a longer cycle through requires, and an optional edge outside any cycle is kept', async () => {
  const { r, seen, warns } = await run({
    a: { optional: { c: '^1.0.0' }, entry: 'export default function (app) { globalThis.__opt.order.push("a"); globalThis.__opt.ac = app.service("c", { optional: true }); app.provide("a", 1); }' },
    b: { requires: { a: '^1.0.0' }, entry: 'export default function (app) { globalThis.__opt.order.push("b"); app.provide("b", 1); }' },
    c: { requires: { b: '^1.0.0' }, entry: 'export default function (app) { globalThis.__opt.order.push("c"); app.provide("c", 1); }' },
    // d lists c optional: no cycle, so c loads first and d sees it
    d: { optional: { c: '^1.0.0' }, entry: 'export default function (app) { globalThis.__opt.order.push("d"); globalThis.__opt.dc = app.service("c", { optional: true }); }' },
  });
  assert.deepEqual(seen.order, ['a', 'b', 'c', 'd']);
  assert.equal(seen.ac, undefined);
  assert.equal(seen.dc, 1);
  assert.equal(warns.length, 1);
  assert.match(warns[0], /a -> c -> b -> a/);
  assert.deepEqual(r.loaded, ['a', 'b', 'c', 'd']);
});

test('optional cycle: a cycle made only of requires is still an error and an optional consumer of a cyclic module still loads', async () => {
  const { r, skipReason, seen } = await run({
    a: { requires: { b: '^1.0.0' }, provides: null },
    b: { requires: { a: '^1.0.0' } },
    c: { optional: { a: '^1.0.0' }, entry: 'export default function (app) { globalThis.__opt.ca = app.service("a", { optional: true }); }' },
  });
  assert.deepEqual(r.loaded, ['c']);
  assert.equal(skipReason('a'), 'circular dependency');
  assert.equal(skipReason('b'), 'circular dependency');
  assert.equal(seen.ca, undefined);
});

test('sortByDependencies: returns the dropped edges and the cycle path; plain requires behave as before', () => {
  const req = { a: {}, b: { a: '1' }, c: { b: '1' } };
  assert.deepEqual(sortByDependencies(['c', 'b', 'a'], (n) => req[n]), { order: ['a', 'b', 'c'], cyclic: [], dropped: [] });
  const cyc = { a: { b: '1' }, b: { a: '1' }, c: {} };
  assert.deepEqual(sortByDependencies(['a', 'b', 'c'], (n) => cyc[n]), { order: ['c'], cyclic: ['a', 'b'], dropped: [] });
  const opt = { x: { y: '1' } };
  const r = sortByDependencies(['x', 'y'], (n) => (n === 'y' ? { x: '1' } : {}), (n) => opt[n] ?? {});
  assert.deepEqual(r.order, ['x', 'y']);
  assert.deepEqual(r.dropped, [{ consumer: 'x', provider: 'y', cycle: ['x', 'y', 'x'] }]);
});

// --- disabling and installing ----------------------------------------------------------------
test('optional: a provider can be disabled while its consumer stays enabled, and enabling a consumer does not need the provider', async () => {
  const { sqlite, manifests } = await run({
    agent: { optional: { licenses: '^1.0.0' }, entry: CONSUMER },
    licenses: { entry: PROVIDER },
  });
  await setModuleEnabled(sqlite, manifests, 'licenses', false);
  assert.deepEqual((await sqlite.all('SELECT name, enabled FROM modules ORDER BY name')).map((r) => [r.name, r.enabled]), [['agent', 1], ['licenses', 0]]);
  await setModuleEnabled(sqlite, manifests, 'agent', false);
  await setModuleEnabled(sqlite, manifests, 'agent', true); // licenses is off: still fine
  assert.equal((await sqlite.get("SELECT enabled FROM modules WHERE name = 'agent'")).enabled, 1);
});

test('optional: install compatibility does not require optional modules; a version mismatch is only a warning', () => {
  const base = { coreVersion: '0.2.0', config: {}, enabled: new Map() };
  const mk = (name, version, extra = {}) => validateManifest({ name, version, core: '>=0.1.0 <1.0.0', ...extra }, name);
  const agent = mk('agent', '1.0.0', { optional: { licenses: '^2.0.0' } });
  // not installed
  assert.deepEqual(compatibilityProblems(agent, { ...base, installed: new Map() }), []);
  assert.deepEqual(compatibilityWarnings(agent, { installed: new Map() }), []);
  // installed, wrong version: no problem, one warning
  const lic = mk('licenses', '1.0.0');
  assert.deepEqual(compatibilityProblems(agent, { ...base, installed: new Map([['licenses', lic]]) }), []);
  assert.match(compatibilityWarnings(agent, { installed: new Map([['licenses', lic]]) })[0], /optional module "licenses" 1\.0\.0 does not fit \^2\.0\.0/);
  // installing the provider whose version the installed consumer does not accept: warning, not a problem
  const consumer = mk('agent', '1.0.0', { optional: { licenses: '^2.0.0' } });
  const provider = mk('licenses', '1.0.0');
  assert.deepEqual(compatibilityProblems(provider, { ...base, installed: new Map([['agent', consumer]]) }), []);
  assert.match(compatibilityWarnings(provider, { installed: new Map([['agent', consumer]]) })[0], /"agent" lists "licenses" as optional \^2\.0\.0, but the version is 1\.0\.0/);
  // a disabled optional provider is no problem either
  const ok = mk('licenses', '2.0.0');
  assert.deepEqual(compatibilityProblems(agent, { ...base, installed: new Map([['licenses', ok]]), enabled: new Map([['licenses', false]]) }), []);
  assert.deepEqual(compatibilityWarnings(agent, { installed: new Map([['licenses', ok]]) }), []);
  // restoring from a lock skips the checks
  assert.deepEqual(compatibilityWarnings(agent, { installed: new Map([['licenses', lic]]), skipModules: true }), []);
});
