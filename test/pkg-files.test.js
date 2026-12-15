// The "files" manifest field: validation, and a package that ships only the listed paths.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, symlinkSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../core/setup/index.js';
import { validateManifest, ManifestError } from '../core/modules.js';
import { generateKeyPair, buildPackage, openPackage } from '../core/pkg.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const KEYS = generateKeyPair();
const TRUSTED = new Map([['acme', KEYS.publicKey]]);
const CREATED = '2026-12-14T00:00:00.000Z';

let root;
let work;
const lines = [];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nbs-pkgf-'));
  work = mkdtempSync(join(tmpdir(), 'nbs-pkgfsrc-'));
  lines.length = 0;
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); });

function writeTree(name, files) {
  const dir = join(work, name);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}
/** A module "reports" with source, tests, docs and tools around it; `extra` goes into module.json. */
const tree = (extra = {}, more = {}) => ({
  'module.json': JSON.stringify({ name: 'reports', version: '1.0.0', core: '>=0.6.0 <1.0.0', ...extra }),
  'index.js': 'export default async function register() {}\n',
  'lib/a.js': 'export const a = 1;\n',
  'lib/deep/b.js': 'export const b = 2;\n',
  'views/page.html': '<p>x</p>',
  'test/a.test.js': 'x',
  'tools/stage.js': 'x',
  'README.md': '# reports',
  'docs/guide.md': '# guide',
  ...more,
});
const build = (dir) => buildPackage({ dir, privateKey: KEYS.privateKey, signer: 'acme', created: CREATED });
const paths = async (dir) => openPackage(await build(dir), { trusted: TRUSTED }).files.map((f) => f.path);

// --- validation --------------------------------------------------------------------------------

const manifest = (files) => ({ name: 'reports', version: '1.0.0', core: '>=0.6.0 <1.0.0', ...(files === undefined ? {} : { files }) });
const bad = (files, re) => assert.throws(() => validateManifest(manifest(files), 'reports'), (e) => e instanceof ManifestError && re.test(e.message), JSON.stringify(files));

test('files manifest: absent means undefined, a list is kept and frozen', () => {
  assert.equal(validateManifest(manifest(), 'reports').files, undefined);
  const m = validateManifest(manifest(['index.js', 'lib', 'views/partials', 'a/b/c.js']), 'reports');
  assert.deepEqual(m.files, ['index.js', 'lib', 'views/partials', 'a/b/c.js']);
  assert.throws(() => { m.files.push('x'); }, TypeError);
  assert.deepEqual(validateManifest(manifest([]), 'reports').files, [], 'an empty list is allowed: module.json alone');
});

test('files manifest: validation errors', () => {
  bad('lib', /files: an array/);
  bad({ lib: 1 }, /files: an array/);
  bad([1], /non-empty string/);
  bad([''], /non-empty string/);
  bad([null], /non-empty string/);
  bad(['lib\\a.js'], /forward slashes/);
  bad(['/lib'], /relative/);
  bad(['C:/lib'], /relative/);
  bad(['../lib'], /"\.\."/);
  bad(['lib/../x'], /"\.\."/);
  bad(['./lib'], /"\."/);
  bad(['lib/'], /empty segment/);
  bad(['lib//a.js'], /empty segment/);
  bad(['.env'], /dot/);
  bad(['lib/.hidden'], /dot/);
  bad(['con'], /reserved/);
  bad(['lib/NUL.js'], /reserved/);
  bad(['lib/aux'], /reserved/);
  bad(['a b.js'], /Latin letters/);
  bad(['lib/name.'], /Latin letters/);
  bad(['x'.repeat(201)], /too long/);
  bad(['a/b/c/d/e/f/g/h/i/j/k'], /deeper/);
  bad(['node_modules'], /never packed/);
  bad(['lib/node_modules/x'], /never packed/);
  bad(['package.json'], /never packed/);
  bad(['package-lock.json'], /never packed/);
  bad(['lib', 'lib'], /listed twice/);
  bad(['lib', 'Lib'], /listed twice/);
  bad(['views/A.html', 'index.js', 'views/a.html'], /"views\/a\.html" is listed twice/);
  bad(Array.from({ length: 101 }, (_, i) => `f${i}.js`), /at most 100/);
  assert.equal(validateManifest(manifest(Array.from({ length: 100 }, (_, i) => `f${i}.js`)), 'reports').files.length, 100);
  assert.equal(validateManifest(manifest(['lib/package.json']), 'reports').files.length, 1, 'only the root package.json is never packed');
});

// --- build -------------------------------------------------------------------------------------

test('build with files: only the listed paths and module.json, nested folders included', async () => {
  const dir = writeTree('ok', tree({ files: ['index.js', 'lib', 'views'] }));
  assert.deepEqual(await paths(dir), ['index.js', 'lib/a.js', 'lib/deep/b.js', 'module.json', 'views/page.html']);
});

test('build with files: a listed file inside a folder, a nested folder, module.json listed too, overlaps, any order', async () => {
  const dir = writeTree('mix', tree({ files: ['views/page.html', 'lib/deep', 'module.json', 'lib', 'lib/a.js', 'index.js'] }));
  assert.deepEqual(await paths(dir), ['index.js', 'lib/a.js', 'lib/deep/b.js', 'module.json', 'views/page.html']);
  const dir2 = writeTree('mix2', tree({ files: ['lib/deep', 'index.js'] }));
  assert.deepEqual(await paths(dir2), ['index.js', 'lib/deep/b.js', 'module.json']);
  assert.deepEqual(await paths(writeTree('o1', tree({ files: ['index.js', 'lib'] }))), await paths(writeTree('o2', tree({ files: ['lib', 'index.js'] }))), 'the order of the list does not matter');
});

test('build with files: dotfiles and node_modules inside listed folders are still skipped', async () => {
  const dir = writeTree('dots', tree({ files: ['index.js', 'lib'] }, { 'lib/.secret': 'x', 'lib/node_modules/p/i.js': 'x', 'lib/package.json': '{}' }));
  assert.deepEqual(await paths(dir), ['index.js', 'lib/a.js', 'lib/deep/b.js', 'lib/package.json', 'module.json']);
});

test('build with files: a missing path fails with a clear error', async () => {
  await assert.rejects(build(writeTree('miss', tree({ files: ['index.js', 'i18n'] }))), /files: "i18n" does not exist/);
  await assert.rejects(build(writeTree('miss2', tree({ files: ['index.js', 'lib/nope.js'] }))), /files: "lib\/nope\.js" does not exist/);
  await assert.rejects(build(writeTree('miss3', tree({ files: ['index.js', 'index.js/x'] }))), /does not exist/);
  await assert.rejects(build(writeTree('miss4', tree({ files: ['index.js', 'Lib'] }))), /does not exist/, 'the exact case is required');
});

test('build with files: entry, setup and commands must be inside the list', async () => {
  const files = { 'cli/run.js': 'x', 'setup/wizard.js': 'x' };
  await assert.rejects(build(writeTree('e1', tree({ files: ['lib'] }, files))), /entry "index\.js" is not covered by "files"/);
  await assert.rejects(build(writeTree('e2', tree({ files: ['index.js'], entry: 'lib/a.js' }, files))), /entry "lib\/a\.js" is not covered/);
  await assert.rejects(build(writeTree('e3', tree({ files: ['index.js'], setup: 'setup/wizard.js' }, files))), /setup "setup\/wizard\.js" is not covered/);
  await assert.rejects(build(writeTree('e4', tree({ files: ['index.js'], commands: { run: 'cli/run.js' } }, files))), /commands\.run "cli\/run\.js" is not covered/);
  // a folder covers what is inside it; a name that only starts with the same letters does not
  await assert.rejects(build(writeTree('e5', tree({ files: ['index.js', 'cli'], commands: { run: 'cli2/run.js' } }, { 'cli2/run.js': 'x' }))), /not covered/);
  const dir = writeTree('e6', tree({ files: ['index.js', 'cli', 'setup'], setup: 'setup/wizard.js', commands: { run: 'cli/run.js' } }, files));
  assert.deepEqual(await paths(dir), ['cli/run.js', 'index.js', 'module.json', 'setup/wizard.js']);
});

test('build with files: symbolic links inside a listed folder are refused', async (t) => {
  const dir = writeTree('sym', tree({ files: ['index.js', 'lib'] }));
  try { symlinkSync(join(dir, 'index.js'), join(dir, 'lib', 'link.js')); } catch { t.skip('symlinks are not available here'); return; }
  await assert.rejects(build(dir), /symbolic links/);
  // a link that is not in the list is not looked at
  const dir2 = writeTree('sym2', tree({ files: ['index.js'] }));
  symlinkSync(join(dir2, 'index.js'), join(dir2, 'link.js'));
  assert.deepEqual(await paths(dir2), ['index.js', 'module.json']);
});

test('build with files: the size limits still apply', async () => {
  const dir = writeTree('big', tree({ files: ['index.js', 'lib'] }, { 'lib/big.bin': 'x'.repeat(16 * 1024 * 1024 + 1) }));
  await assert.rejects(build(dir), /larger than 16 MB/);
  const dir2 = writeTree('big2', tree({ files: ['index.js'] }, { 'lib/big.bin': 'x'.repeat(16 * 1024 * 1024 + 1) }));
  assert.deepEqual(await paths(dir2), ['index.js', 'module.json'], 'a big file outside the list does not matter');
});

test('build without files: everything except dotfiles and node_modules, as before', async () => {
  const dir = writeTree('old', tree({}, { '.env': 'x', 'node_modules/x/i.js': 'x', 'package.json': '{}' }));
  assert.deepEqual(await paths(dir), ['README.md', 'docs/guide.md', 'index.js', 'lib/a.js', 'lib/deep/b.js', 'module.json', 'test/a.test.js', 'tools/stage.js', 'views/page.html']);
});

test('build with an empty files list packs module.json only (entry then fails)', async () => {
  await assert.rejects(build(writeTree('empty', tree({ files: [] }))), /entry "index\.js" is not covered/);
});

test('build with bad files in module.json fails with the manifest message', async () => {
  await assert.rejects(build(writeTree('badf', tree({ files: ['../x'] }))), /Module manifest: files: "\.\.\/x"/);
});

// --- CLI ---------------------------------------------------------------------------------------

const cli = (argv) => (cpSync(join(REPO, 'package.json'), join(root, 'package.json')), run(argv));
const run = (argv) => main(argv, { root, env: { PORT: '0', SITE_URL: 'http://localhost:1' }, stdin: { isTTY: false }, stdout: { write: (s) => { lines.push(String(s)); return true; } } });

test('pkg build: a hint when module.json has no "files", none when it has', async () => {
  const keyFile = join(work, 'acme.key');
  assert.equal(await cli(['pkg', 'keygen', 'acme', '--out', keyFile]), 0, lines.join(''));

  const old = writeTree('cli-old', tree({}));
  lines.length = 0;
  assert.equal(await cli(['pkg', 'build', old, '--key', keyFile, '--signer', 'acme', '--out', join(work, 'old.nbspkg')]), 0, lines.join(''));
  assert.match(lines.join(''), /Hint: module\.json has no "files" list.*except dotfiles and node_modules.*"files": \[/s);
  assert.match(lines.join(''), />=0\.6\.0/);

  const withFiles = writeTree('cli-new', tree({ files: ['index.js', 'lib'] }));
  lines.length = 0;
  assert.equal(await cli(['pkg', 'build', withFiles, '--key', keyFile, '--signer', 'acme', '--out', join(work, 'new.nbspkg')]), 0, lines.join(''));
  assert.match(lines.join(''), /Package new\.nbspkg: reports 1\.0\.0, 4 files/);
  assert.doesNotMatch(lines.join(''), /Hint/);
  assert.match(lines.join(''), /Not packed: README\.md, docs, test, tools, views($|\r?\n)/, 'root entries left out, sorted');
  assert.doesNotMatch(lines.join(''), /Not packed:.*(lib|index\.js|module\.json)/);

  const all = writeTree('cli-all', tree({ files: ['index.js', 'lib', 'views', 'test', 'tools', 'docs', 'README.md'] }, { '.env': 'x', 'package.json': '{}', 'node_modules/x/i.js': 'x' }));
  lines.length = 0;
  assert.equal(await cli(['pkg', 'build', all, '--key', keyFile, '--signer', 'acme', '--out', join(work, 'all.nbspkg')]), 0, lines.join(''));
  assert.doesNotMatch(lines.join(''), /Not packed/, 'nothing is left out, and dotfiles, node_modules and package.json do not count');

  lines.length = 0;
  assert.equal(await cli(['pkg', 'build', old, '--key', keyFile, '--signer', 'acme', '--out', join(work, 'old2.nbspkg')]), 0);
  assert.doesNotMatch(lines.join(''), /Not packed/, 'without "files" everything is packed: no such line');
});
