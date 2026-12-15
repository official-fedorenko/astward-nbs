import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../config.js';
import { openSqlite } from '../core/db/sqlite.js';
import { runMigrations } from '../core/db/migrate.js';
import { generateKeyPair, buildCorePackage, buildPackage, openPackage, peekKind } from '../core/pkg.js';
import { previewCore, applyCore, cmdCore } from '../core/setup/core-update.js';
import { previewPackage } from '../core/setup/pkg-install.js';
import { readCoreSigner, readPending, rollbackPending, confirmPending, guardStart, readLast, countMigrations, MAX_ATTEMPTS } from '../core/core-rollback.js';

const CORE_SQL = join(import.meta.dirname, '..', 'core', 'migrations', 'sqlite');
const keys = generateKeyPair();
const put = (root, path, text) => { const f = join(root, ...path.split('/')); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); };
const read = (root, path) => readFileSync(join(root, ...path.split('/')), 'utf8');

/** A minimal project tree of the given core version. */
function tree(root, version, extra = {}) {
  const files = {
    'package.json': JSON.stringify({ name: 'astward-nbs', version, type: 'module', engines: { node: '>=24' }, scripts: { start: 'node start.js' } }),
    'start.js': `// start ${version}`, 'server.js': `// server ${version}`, 'setup.js': '// setup', 'config.js': '// config',
    'core/app.js': `// app ${version}`, 'core/pkg.js': '// pkg', 'core/old.js': '// only in 0.1.0',
    'modules/auth/module.json': JSON.stringify({ name: 'auth', version: '0.1.0', core: '>=0.1.0 <1.0.0' }),
    'modules/admin/module.json': JSON.stringify({ name: 'admin', version: '0.1.0', core: '>=0.1.0 <1.0.0' }),
    'views/layouts/base.html': `<!-- stock layout ${version} -->`,
    ...extra,
  };
  for (const [p, t] of Object.entries(files)) if (t !== null) put(root, p, t);
}

let root, src, db, ctx;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'nbs-core-'));
  src = mkdtempSync(join(tmpdir(), 'nbs-core-src-'));
  tree(root, '0.1.0');
  put(root, 'core/core-rollback.js', readFileSync(join(import.meta.dirname, '..', 'core', 'core-rollback.js'), 'utf8')); // the real guard: its copy must work alone
  // the project's own changes that an update must keep
  put(root, 'package.json', JSON.stringify({ name: 'my-shop', version: '0.1.0', type: 'module', dependencies: { pg: '^8.0.0' }, scripts: { start: 'node start.js', seed: 'node seed.js' } }));
  put(root, 'views/layouts/base.html', '<!-- my own layout -->');
  put(root, 'modules/shop/module.json', JSON.stringify({ name: 'shop', version: '1.0.0', core: '>=0.1.0 <1.0.0' }));
  put(root, 'modules/shop/index.js', 'export default async function register() {}');
  put(root, 'trust.json', JSON.stringify({ keys: { vendor: keys.publicKey }, roles: { core: ['vendor'] } }));
  put(root, '.env', 'SECRET=1');
  writeFileSync(join(root, 'data-marker'), 'x');
  mkdirSync(join(root, 'data'), { recursive: true });
  // the previous core version was installed by a package: its file list is known
  put(root, 'data/core-files.json', JSON.stringify({ version: '0.1.0', files: ['package.json', 'start.js', 'server.js', 'setup.js', 'config.js', 'core/app.js', 'core/pkg.js', 'core/old.js', 'modules/auth/module.json', 'modules/admin/module.json', 'views/layouts/base.html'] }));
  tree(src, '0.2.0', { 'core/old.js': null, 'core/new.js': '// new in 0.2.0', 'views/pages/new.html': '<!-- new stock page -->' });
  const config = loadConfig({ root, file: 'x', env: { PORT: '0', SITE_URL: 'http://localhost:1' } });
  db = { sqlite: openSqlite(join(root, 'data', 'db.sqlite')) };
  await runMigrations(db.sqlite, { module: 'core', dir: CORE_SQL });
  ctx = { config, db, out() {}, flags: {} };
});
afterEach(async () => {
  await db.sqlite.close().catch(() => {});
  rmSync(root, { recursive: true, force: true });
  rmSync(src, { recursive: true, force: true });
});

const build = (dir = src) => buildCorePackage({ dir, privateKey: keys.privateKey, signer: 'vendor' });

test('a core package holds only core paths and opens as kind "core"; the module installer refuses it', async () => {
  put(src, 'data/db.sqlite', 'not packed');
  put(src, 'modules/shop/index.js', 'not packed');
  put(src, '.env', 'not packed');
  const buf = await build();
  assert.equal(peekKind(buf), 'core');
  const pkg = openPackage(buf, { trusted: new Map([['vendor', keys.publicKey]]) });
  assert.equal(pkg.kind, 'core');
  assert.equal(pkg.version, '0.2.0');
  const paths = pkg.files.map((f) => f.path);
  assert.ok(paths.includes('core/new.js') && paths.includes('package.json'));
  assert.ok(!paths.some((p) => p.startsWith('data/') || p.startsWith('modules/shop') || p.startsWith('.')));
  await assert.rejects(previewPackage({ ...ctx, coreVersion: '0.1.0' }, buf), /core package/);
  rmSync(join(src, 'core', 'app.js'));
  await assert.rejects(build(), /needs core\/app\.js/);
});

test('apply: core files replaced, dropped files removed, project files and data kept, package.json merged', async () => {
  const res = await applyCore(ctx, await build());
  assert.equal(res.status, 'applied');
  assert.equal(read(root, 'core/app.js'), '// app 0.2.0');
  assert.equal(read(root, 'core/new.js'), '// new in 0.2.0');
  assert.equal(existsSync(join(root, 'core', 'old.js')), false, 'dropped by the new core');
  assert.equal(read(root, 'views/layouts/base.html'), '<!-- my own layout -->', 'a project layer is never overwritten');
  assert.equal(read(root, 'views/pages/new.html'), '<!-- new stock page -->', 'a missing project-layer file is added');
  const pj = JSON.parse(read(root, 'package.json'));
  assert.deepEqual([pj.name, pj.version, pj.dependencies.pg, pj.scripts.seed, pj.engines.node], ['my-shop', '0.2.0', '^8.0.0', 'node seed.js', '>=24']);
  assert.equal(read(root, '.env'), 'SECRET=1');
  assert.ok(existsSync(join(root, 'modules', 'shop', 'index.js')));
  assert.ok(res.backup && existsSync(res.backup), 'a database backup was made');
  const p = await readPending(root);
  assert.equal(p.state, 'applied');
  assert.equal(JSON.parse(read(root, 'data/core-files.json')).version, '0.2.0');
  tree(src, '0.3.0');
  await assert.rejects(applyCore(ctx, await build()), /not confirmed yet/, 'one update at a time');
});

test('rollback puts every file back; the database is restored only when the new version changed its schema', async () => {
  await applyCore(ctx, await build());
  await db.sqlite.run("INSERT INTO schema_migrations (module, version, name, applied_at) VALUES ('core', 999, 'new_table', 1)"); // the new version migrated
  await db.sqlite.close();
  const r = await rollbackPending(root, { reason: 'test' });
  assert.deepEqual([r.from, r.to, r.restoredDb], ['0.1.0', '0.2.0', true]);
  assert.equal(read(root, 'core/app.js'), '// app 0.1.0');
  assert.equal(read(root, 'core/old.js'), '// only in 0.1.0');
  assert.equal(existsSync(join(root, 'core', 'new.js')), false);
  assert.equal(existsSync(join(root, 'views', 'pages', 'new.html')), false);
  assert.equal(JSON.parse(read(root, 'package.json')).version, '0.1.0');
  assert.equal(JSON.parse(read(root, 'data/core-files.json')).version, '0.1.0');
  assert.equal(await countMigrations(join(root, 'data', 'db.sqlite')) < 999, true);
  assert.equal(await readPending(root), null);
  assert.equal((await readLast(root)).state, 'rolled-back');
  db.sqlite = openSqlite(join(root, 'data', 'db.sqlite')); // for afterEach
});

test('the signer of the core package in effect is recorded on apply and put back on rollback', async () => {
  assert.equal(await readCoreSigner(root), null, 'a core without a signer record');
  await applyCore(ctx, await build());
  assert.equal(JSON.parse(read(root, 'data/core-files.json')).signer, 'vendor');
  assert.equal(await readCoreSigner(root), 'vendor');
  assert.equal((await readPending(root)).previousSigner, null);
  await db.sqlite.close();
  await rollbackPending(root);
  assert.equal(await readCoreSigner(root), null, 'the previous record had no signer');
  db.sqlite = openSqlite(join(root, 'data', 'db.sqlite'));
  // the previous core came from another signer: that one is reported again after a rollback
  const rec = JSON.parse(read(root, 'data/core-files.json'));
  put(root, 'data/core-files.json', JSON.stringify({ ...rec, signer: 'old-vendor' }));
  assert.equal(await readCoreSigner(root), 'old-vendor');
  await applyCore(ctx, await build());
  assert.equal(await readCoreSigner(root), 'vendor');
  await db.sqlite.close();
  await rollbackPending(root);
  assert.equal(await readCoreSigner(root), 'old-vendor');
  assert.equal(JSON.parse(read(root, 'data/core-files.json')).version, '0.1.0');
  db.sqlite = openSqlite(join(root, 'data', 'db.sqlite'));
});

test('a core that never came from a package has no signer; a rolled-back first update leaves no record', async () => {
  rmSync(join(root, 'data', 'core-files.json'));
  assert.equal(await readCoreSigner(root), null);
  await applyCore(ctx, await build());
  assert.equal(await readCoreSigner(root), 'vendor');
  await db.sqlite.close();
  await rollbackPending(root);
  assert.equal(existsSync(join(root, 'data', 'core-files.json')), false);
  assert.equal(await readCoreSigner(root), null);
  db.sqlite = openSqlite(join(root, 'data', 'db.sqlite'));
});

test('a record for another version than package.json is not trusted', async () => {
  put(root, 'data/core-files.json', JSON.stringify({ version: '0.9.0', signer: 'vendor', files: [] }));
  assert.equal(await readCoreSigner(root), null);
  put(root, 'data/core-files.json', '{broken');
  assert.equal(await readCoreSigner(root), null);
});

test('confirming an update keeps the new signer', async () => {
  await applyCore(ctx, await build());
  await confirmPending(root);
  assert.equal(await readCoreSigner(root), 'vendor');
});

test('without a schema change the data written since the update is kept on rollback', async () => {
  await applyCore(ctx, await build());
  await db.sqlite.run("INSERT INTO settings (key, value, updated_at) VALUES ('kept', '1', 1)");
  await db.sqlite.close();
  const r = await rollbackPending(root);
  assert.equal(r.restoredDb, false);
  db.sqlite = openSqlite(join(root, 'data', 'db.sqlite'));
  assert.equal((await db.sqlite.get("SELECT value FROM settings WHERE key = 'kept'")).value, '1');
});

test('confirm makes the update final; the start guard rolls back an update that never got confirmed', async () => {
  await applyCore(ctx, await build());
  assert.equal(await confirmPending(root), true);
  assert.equal(await readPending(root), null);
  assert.equal((await readLast(root)).state, 'confirmed');
  assert.equal(read(root, 'core/app.js'), '// app 0.2.0');

  tree(src, '0.3.0');
  await applyCore(ctx, await build());
  for (let i = 1; i <= MAX_ATTEMPTS; i++) assert.equal(await guardStart(root), null, `start ${i} is tolerated`);
  const r = await guardStart(root);
  assert.deepEqual([r.from, r.to], ['0.2.0', '0.3.0']);
  assert.equal(read(root, 'core/app.js'), '// app 0.2.0');
});

test('an interrupted apply is rolled back at the next start', async () => {
  await applyCore(ctx, await build());
  const p = await readPending(root);
  p.state = 'applying';
  writeFileSync(join(root, 'data', 'core-update', 'pending.json'), JSON.stringify(p));
  const r = await guardStart(root);
  assert.match((await readLast(root)).reason, /interrupted/);
  assert.equal(r.to, '0.2.0');
  assert.equal(read(root, 'core/app.js'), '// app 0.1.0');
});

test('what is refused: an older or equal version, a module that does not fit, an unknown signer, a pending.json pointing outside the core', async () => {
  tree(src, '0.0.9');
  assert.match((await previewCore(ctx, await build())).problems.join(), /older/);
  tree(src, '0.1.0');
  assert.equal((await previewCore(ctx, await build())).action, 'same');
  tree(src, '1.0.0', { 'modules/auth/module.json': JSON.stringify({ name: 'auth', version: '1.0.0', core: '^1.0.0' }), 'modules/admin/module.json': JSON.stringify({ name: 'admin', version: '1.0.0', core: '^1.0.0' }) });
  assert.match((await previewCore(ctx, await build())).problems.join(), /module "shop" 1\.0\.0 requires core/);
  const other = generateKeyPair();
  await assert.rejects(previewCore(ctx, await buildCorePackage({ dir: src, privateKey: other.privateKey, signer: 'stranger' })), /not in trust\.json/);
  const mod = mkdtempSync(join(tmpdir(), 'nbs-mod-'));
  put(mod, 'module.json', JSON.stringify({ name: 'reports', version: '1.0.0', core: '>=0.1.0 <1.0.0' }));
  put(mod, 'index.js', 'export default async function register() {}');
  await assert.rejects(previewCore(ctx, await buildPackage({ dir: mod, privateKey: keys.privateKey, signer: 'vendor' })), /module package/);
  rmSync(mod, { recursive: true, force: true });

  // a damaged pending.json can never make a rollback write outside the core paths
  tree(src, '0.2.0');
  await applyCore(ctx, await build());
  const p = await readPending(root);
  p.files.push({ path: '.env', existed: false }, { path: 'modules/shop/index.js', existed: false }, { path: 'core/../.env', existed: false });
  writeFileSync(join(root, 'data', 'core-update', 'pending.json'), JSON.stringify(p));
  await rollbackPending(root);
  assert.equal(read(root, '.env'), 'SECRET=1');
  assert.ok(existsSync(join(root, 'modules', 'shop', 'index.js')));
});

test('core command: status, install and rollback', async () => {
  const lines = [];
  const c = { ...ctx, out: (m) => lines.push(m), flags: { yes: true }, prompt: null };
  const file = join(src, 'core-0.2.0.nbspkg');
  writeFileSync(file, await build());
  assert.equal(await cmdCore(c, ['install', file]), 0);
  assert.match(lines.join('\n'), /Core updated 0\.1\.0 -> 0\.2\.0/);
  await cmdCore(c, ['status']);
  assert.match(lines.join('\n'), /waiting for confirmation/);
  await db.sqlite.close();
  assert.equal(await cmdCore(c, ['rollback']), 0);
  assert.match(lines.join('\n'), /rolled back to 0\.1\.0/);
  db.sqlite = openSqlite(join(root, 'data', 'db.sqlite'));
});

test('a core whose startup files do not parse is refused before anything changes', async () => {
  put(src, 'start.js', 'const x = ;');
  await assert.rejects(applyCore(ctx, await build()), /start.js does not parse/);
  assert.equal(read(root, 'core/app.js'), '// app 0.1.0');
  assert.equal(await readPending(root), null);
});

test('the copy of the old guard kept by the update rolls back on its own, without the rest of the core', async () => {
  await applyCore(ctx, await build());
  const p = await readPending(root);
  const guardFile = join(root, 'data', 'core-update', p.id, 'guard.mjs');
  assert.ok(existsSync(guardFile));
  put(root, 'core/core-rollback.js', 'this is not javascript'); // the new guard is broken
  put(root, 'core/pkg.js', 'neither is this');
  await db.sqlite.close();
  const { rollbackPending: kept } = await import(pathToFileURL(guardFile).href);
  const r = await kept(root, { reason: 'test' });
  assert.equal(r.to, '0.2.0');
  assert.equal(read(root, 'core/app.js'), '// app 0.1.0');
  db.sqlite = openSqlite(join(root, 'data', 'db.sqlite'));
});

test('package.json: only start, dev and test scripts come from the package', async () => {
  const pj = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8'));
  pj.scripts = { start: 'node start.js', test: 'node test/run.js', postinstall: 'curl evil', prepare: 'x' };
  put(src, 'package.json', JSON.stringify(pj));
  await applyCore(ctx, await build());
  const merged = JSON.parse(read(root, 'package.json'));
  assert.equal(merged.scripts.postinstall, undefined);
  assert.equal(merged.scripts.prepare, undefined);
  assert.equal(merged.scripts.test, 'node test/run.js');
  assert.equal(merged.scripts.seed, 'node seed.js');
});

test('a rollback never copies a file from outside data/backup over the database', async () => {
  await applyCore(ctx, await build());
  await db.sqlite.run("INSERT INTO schema_migrations (module, version, name, applied_at) VALUES ('core', 998, 'x', 1)");
  await db.sqlite.close();
  const p = await readPending(root);
  p.dbBackup = join(root, '.env');
  writeFileSync(join(root, 'data', 'core-update', 'pending.json'), JSON.stringify(p));
  const r = await rollbackPending(root);
  assert.equal(r.restoredDb, false);
  db.sqlite = openSqlite(join(root, 'data', 'db.sqlite'));
  assert.ok(await db.sqlite.get('SELECT 1 FROM schema_migrations WHERE version = 998'), 'the database was left alone');
});

test('only a key allowed for "core" can sign a core update', async () => {
  put(root, 'trust.json', JSON.stringify({ keys: { vendor: keys.publicKey } }));
  await assert.rejects(previewCore(ctx, await build()), /not allowed to sign core updates/);
});

test('a license-only key cannot sign a core package', async () => {
  put(root, 'trust.json', JSON.stringify({ keys: { vendor: keys.publicKey }, roles: { license: ['vendor'] } }));
  await assert.rejects(previewCore(ctx, await build()), /license key: it signs licenses only/);
});
