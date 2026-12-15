// The "provides" manifest field: validation, the provide() check, the deprecation warning for modules without it,
// declared-but-not-provided, the consumer check, and the admin graph.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqlite } from '../core/db/sqlite.js';
import { createRouter } from '../core/router.js';
import { runMigrations } from '../core/db/migrate.js';
import { loadModules, validateManifest, ManifestError } from '../core/modules.js';
import { createServiceRegistry } from '../core/services.js';
import { buildGraph } from '../modules/admin/graph.js';

const CORE_SQL = join(import.meta.dirname, '..', 'core', 'migrations', 'sqlite');

/** Spec: { name: { provides, requires, optional, version, entry } }; provides undefined = the field is left out. */
function makeModules(spec) {
  const dir = mkdtempSync(join(tmpdir(), 'nbs-prov-'));
  for (const [name, def] of Object.entries(spec)) {
    const mdir = join(dir, name);
    mkdirSync(mdir, { recursive: true });
    const manifest = { name, version: def.version ?? '1.0.0', core: '>=0.1.0 <1.0.0', entry: 'index.mjs', requires: def.requires ?? {}, optional: def.optional ?? {} };
    if (def.provides !== undefined) manifest.provides = def.provides;
    writeFileSync(join(mdir, 'module.json'), JSON.stringify(manifest));
    writeFileSync(join(mdir, 'index.mjs'), def.entry ?? 'export default function () {}');
  }
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

async function run(spec) {
  globalThis.__prov = {};
  const { dir, done } = makeModules(spec);
  const sqlite = openSqlite(':memory:');
  await runMigrations(sqlite, { module: 'core', dir: CORE_SQL });
  const warns = [];
  const log = { debug() {}, info() {}, warn: (m) => warns.push(m), error() {} };
  const app = { db: { sqlite }, router: createRouter(), log, setUserLoader() {}, onShutdown() {} };
  try {
    const r = await loadModules(app, { dir, coreVersion: '0.4.0' });
    return { r, warns, seen: globalThis.__prov, skipReason: (n) => r.skipped.find((s) => s.name === n)?.reason };
  } finally {
    sqlite.close?.();
    done();
    delete globalThis.__prov;
  }
}

// --- manifest --------------------------------------------------------------------------------
const manifest = (over) => ({ name: 'files', version: '1.0.0', core: '^0.4.0', ...over });
const bad = (provides, re, name = 'files') => assert.throws(
  () => validateManifest({ ...manifest({ provides }), name }, name),
  (e) => e instanceof ManifestError && re.test(e.message), JSON.stringify(provides),
);

test('provides manifest: absent means undefined (not declared), [] is declared and empty, the array is frozen', () => {
  assert.equal(validateManifest(manifest(), 'files').provides, undefined);
  assert.deepEqual(validateManifest(manifest({ provides: [] }), 'files').provides, []);
  const m = validateManifest(manifest({ provides: ['files', 'files.storage'] }), 'files');
  assert.deepEqual(m.provides, ['files', 'files.storage']);
  assert.throws(() => { m.provides.push('x'); }, TypeError);
});

test('provides manifest: validation errors (shape, name format, prefix, duplicates, count, core)', () => {
  bad('files', /provides: an array/);
  bad({ files: 1 }, /provides: an array/);
  bad([1], /bad service name 1/);
  bad(['Files'], /bad service name "Files"/);
  bad(['files..x'], /bad service name/);
  bad(['reports'], /"reports" must be "files" or start with "files\."/);
  bad(['filesystem'], /must be "files" or start with/); // a prefix without the dot is not enough
  bad(['files', 'files'], /"files" is listed twice/);
  bad(Array.from({ length: 51 }, (_, i) => `files.s${String.fromCharCode(97 + (i % 26))}${i < 26 ? '' : 'x'}`), /at most 50/);
  bad([], /reserved for core/, 'core');
  bad(['core.x'], /reserved for core/, 'core');
  // exactly 50 is fine
  const fifty = ['files', ...Array.from({ length: 49 }, (_, i) => `files.a${String.fromCharCode(97 + (i % 26))}${i < 26 ? '' : 'z'}`)];
  assert.equal(new Set(fifty).size, 50);
  assert.equal(validateManifest(manifest({ provides: fifty }), 'files').provides.length, 50);
});

// --- provide() against the declaration -------------------------------------------------------
test('provide(): a declared name works, an undeclared one fails register() and the module is skipped', async () => {
  const { r, warns, skipReason } = await run({
    good: { provides: ['good', 'good.tool'], entry: 'export default function (app) { app.provide("good", {}); app.provide("good.tool", () => 1); }' },
    sloppy: { provides: ['sloppy'], entry: 'export default function (app) { app.provide("sloppy", {}); app.provide("sloppy.extra", 1); }' },
  });
  assert.deepEqual(r.loaded, ['good']);
  assert.match(skipReason('sloppy'), /provides "sloppy\.extra" but does not declare it: add it to "provides"/);
  assert.equal(warns.filter((w) => /without declaring/.test(w)).length, 0);
});

test('provide(): the declared name and the services left behind by a skipped module are gone', async () => {
  const { r, seen } = await run({
    sloppy: { provides: ['sloppy'], entry: 'export default function (app) { app.provide("sloppy", {}); app.provide("sloppy.extra", 1); }' },
    user: { requires: { sloppy: '^1.0.0' }, entry: 'export default function () { globalThis.__prov.ran = true; }' },
  });
  assert.deepEqual(r.loaded, []);
  assert.equal(seen.ran, undefined);
});

test('a module without "provides" keeps working; one deprecation warning per module however often it provides', async () => {
  const { r, warns, seen } = await run({
    legacy: { entry: 'export default function (app) { app.provide("legacy", { a: 1 }); app.provide("legacy.more", 2); }' },
    quiet: { entry: 'export default function () {}' }, // provides nothing: no warning
    user: { requires: { legacy: '^1.0.0' }, entry: 'export default function (app) { globalThis.__prov.v = [app.service("legacy").a, app.service("legacy.more")]; }' },
  });
  assert.deepEqual(r.loaded, ['legacy', 'quiet', 'user']);
  assert.deepEqual(seen.v, [1, 2]);
  const dep = warns.filter((w) => /without declaring/.test(w));
  assert.equal(dep.length, 1);
  assert.match(dep[0], /Module "legacy" provides services without declaring them.*"provides".*core 1\.0/);
});

test('declared but never provided: a warning after register(); consumers see it as absent', async () => {
  const { r, warns, seen, skipReason } = await run({
    files: { provides: ['files', 'files.storage'], entry: 'export default function (app) { app.provide("files", {}); }' },
    reports: {
      requires: { files: '^1.0.0' },
      entry: `export default function (app) {
        globalThis.__prov.opt = app.service("files.storage", { optional: true });
        try { app.service("files.storage"); } catch (e) { globalThis.__prov.err = e.message; }
      }`,
    },
  });
  assert.deepEqual(r.loaded, ['files', 'reports']);
  assert.ok(warns.some((w) => /Module "files" declares in "provides" but did not provide: files\.storage/.test(w)), warns.join('\n'));
  assert.equal(seen.opt, undefined);
  assert.match(seen.err, /not provided/);
  assert.equal(skipReason('reports'), undefined);
});

// --- consumer side ---------------------------------------------------------------------------
test('service(): a name the owner does not declare is an error naming the declaration, optional or not', async () => {
  const { r, seen } = await run({
    files: { provides: ['files'], entry: 'export default function (app) { app.provide("files", {}); }' },
    licenses: { provides: ['licenses'], entry: 'export default function (app) { app.provide("licenses", {}); }' },
    reports: {
      requires: { files: '^1.0.0' },
      optional: { licenses: '^1.0.0' },
      entry: `export default function (app) {
        const tryIt = (n, o) => { try { app.service(n, o); return 'ok'; } catch (e) { return e.message; } };
        globalThis.__prov.req = tryIt('files.storage');
        globalThis.__prov.reqOpt = tryIt('files.storage', { optional: true });
        globalThis.__prov.opt = tryIt('licenses.check', { optional: true });
        globalThis.__prov.fine = tryIt('files') + tryIt('licenses', { optional: true });
      }`,
    },
  });
  assert.deepEqual(r.loaded, ['files', 'licenses', 'reports']);
  assert.match(seen.req, /module "files" does not declare it in "provides"/);
  assert.match(seen.reqOpt, /module "files" does not declare it in "provides"/);
  assert.match(seen.opt, /module "licenses" does not declare it in "provides"/);
  assert.equal(seen.fine, 'okok');
});

test('service(): an owner without "provides" (legacy) is not checked; an absent optional owner gives undefined', async () => {
  const { r, seen } = await run({
    legacy: { entry: 'export default function (app) { app.provide("legacy.x", 1); }' },
    reports: {
      requires: { legacy: '^1.0.0' },
      optional: { ghost: '^1.0.0' },
      entry: 'export default function (app) { globalThis.__prov.x = app.service("legacy.x"); globalThis.__prov.ghost = app.service("ghost.x", { optional: true }); }',
    },
  });
  assert.deepEqual(r.loaded, ['legacy', 'reports']);
  assert.equal(seen.x, 1);
  assert.equal(seen.ghost, undefined);
});

test('registry level: declared owner, optional owner that is not usable still gets the declaration error', () => {
  const reg = createServiceRegistry();
  const p = reg.scoped('licenses', {}, {}, { provides: ['licenses'] });
  p.provide('licenses', 1);
  assert.deepEqual(reg.scoped('licenses', {}, {}, { provides: ['licenses', 'licenses.b'] }).unprovided(), ['licenses', 'licenses.b']);
  p.commit();
  const hidden = reg.scoped('agent', {}, { licenses: false }, { declaredBy: () => ['licenses'] });
  assert.equal(hidden.service('licenses', { optional: true }), undefined);
  assert.throws(() => hidden.service('licenses.other', { optional: true }), /does not declare it in "provides"/);
  // core services are never checked against a manifest
  assert.throws(() => hidden.service('core.thing'), /not provided/);
});

// --- the admin graph -------------------------------------------------------------------------
test('buildGraph: provides, edge states, cycle drops and users', () => {
  const m = (name, over = {}) => [name, Object.freeze({ name, version: '1.0.0', requires: {}, optional: {}, provides: undefined, ...over })];
  const manifests = new Map([
    m('clients', { provides: ['clients'], optional: { licenses: '^1.0.0', ghost: '^1.0.0', old: '^2.0.0', off: '^1.0.0' } }),
    m('licenses', { provides: [], requires: { clients: '^1.0.0', missing: '^1.0.0', old: '^2.0.0' } }),
    m('old'),
    m('off'),
  ]);
  const t = (key, params = {}) => `${key}${Object.keys(params).length ? JSON.stringify(params) : ''}`;
  const g = Object.fromEntries(buildGraph({
    manifests, enabled: new Map([['off', false]]), loaded: new Set(['clients', 'licenses', 'old']), t,
    dropped: [{ consumer: 'clients', provider: 'licenses', cycle: ['clients', 'licenses', 'clients'] }],
  }).map((x) => [x.name, x]));
  assert.deepEqual(g.clients.provides, [{ name: 'clients' }]);
  assert.equal(g.clients.declared, true);
  assert.equal(g.licenses.declared, true);
  assert.equal(g.licenses.hasProvides, false);
  assert.equal(g.old.declared, false);
  const opt = Object.fromEntries(g.clients.optional.map((e) => [e.name, e.note]));
  assert.match(opt.licenses, /absent\.cycle.*clients → licenses → clients/);
  assert.equal(opt.ghost, 'admin.deps.absent.missing');
  assert.match(opt.old, /absent\.version.*"version":"1\.0\.0"/);
  assert.equal(opt.off, 'admin.deps.absent.off');
  const req = Object.fromEntries(g.licenses.requires.map((e) => [e.name, e]));
  assert.equal(req.clients.ok, true);
  assert.match(req.clients.note, /admin\.deps\.ok/);
  assert.equal(req.missing.note, 'admin.deps.bad.missing');
  assert.match(req.old.note, /bad\.version/);
  assert.deepEqual(g.clients.usedBy, [{ name: 'licenses', kind: 'admin.deps.kind_requires' }]);
  assert.deepEqual(g.licenses.usedBy, [{ name: 'clients', kind: 'admin.deps.kind_optional' }]);
});
