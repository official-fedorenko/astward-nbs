import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, copyFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setEnvValue, formatValue } from '../core/setup/env.js';
import { runWizard } from '../core/setup/wizard.js';
import { main } from '../core/setup/index.js';
import { parseEnv, ConfigError, loadConfig } from '../config.js';
import { createPasswordHasher } from '../core/password.js';
import { openDatabases } from '../core/db/index.js';

const QUESTION_COUNT = 5;
const EXAMPLE = join(import.meta.dirname, '..', '.env.example');

/** A temporary project root with the real .env.example. */
function project({ env, example = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'nbs-setup-'));
  if (example) copyFileSync(EXAMPLE, join(root, '.env.example'));
  if (env !== undefined) writeFileSync(join(root, '.env'), env);
  return { root, envPath: join(root, '.env'), done: () => rmSync(root, { recursive: true, force: true }) };
}

function capture() {
  const stream = new PassThrough();
  let text = '';
  stream.on('data', (c) => { text += c; });
  return { stream, get text() { return text; } };
}

test('setEnvValue: fills an empty value in place, appends a missing one, leaves a set one alone', () => {
  assert.equal(setEnvValue('A=1\nSECRET=\nB=2\n', 'SECRET', 'xyz'), 'A=1\nSECRET=xyz\nB=2\n');
  assert.equal(setEnvValue('A=1\n', 'B', '2'), 'A=1\nB=2\n');
  assert.equal(setEnvValue('A=1', 'B', '2'), 'A=1\nB=2\n');
  assert.equal(setEnvValue('', 'B', '2'), 'B=2\n');
  assert.equal(setEnvValue('A=1\n', 'A', '9'), 'A=1\n');
  assert.equal(setEnvValue('A="x y"\n', 'A', '9'), 'A="x y"\n');
});

test('setEnvValue: CRLF and comments are preserved, duplicates: the last line wins', () => {
  assert.equal(setEnvValue('# c\r\nA=\r\nB=2\r\n', 'A', '1'), '# c\r\nA=1\r\nB=2\r\n');
  assert.equal(setEnvValue('A=\r\n', 'B', '2'), 'A=\r\nB=2\r\n');
  assert.equal(setEnvValue('A=1\nA=\n', 'A', '5'), 'A=1\nA=5\n');
  assert.equal(setEnvValue('A=\nA=1\n', 'A', '5'), 'A=\nA=1\n');
});

test('setEnvValue and formatValue: safe values are accepted, bad ones rejected', () => {
  assert.equal(parseEnv(setEnvValue('', 'K', 'a b # c'))['K'], 'a b # c');
  assert.equal(parseEnv(setEnvValue('', 'K', 'say "hi"'))['K'], 'say "hi"');
  assert.throws(() => formatValue('a\nb'), /line breaks/);
  assert.throws(() => formatValue('a"b\'c d'), /both/);
  assert.throws(() => setEnvValue('', 'lower', '1'), /Invalid .env key name/);
  assert.throws(() => setEnvValue('', 'A=B|C', '1'), /Invalid .env key name/);
});

test('wizard without a dialog: a new .env from .env.example, secret generated, permissions and comments', async () => {
  const p = project();
  const r = await runWizard({ root: p.root, env: {} });
  assert.deepEqual([r.created, r.secretGenerated], [true, true]);
  const text = readFileSync(p.envPath, 'utf8');
  const v = parseEnv(text);
  assert.match(v.SESSION_SECRET, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(v.PORT, '3000');
  assert.equal(v.SITE_URL, 'http://localhost:3000');
  assert.equal(v.DEFAULT_LANG, 'en');
  assert.match(text, /# Port and public site URL/); // the sample's comments are preserved
  p.done();
});

test('wizard: flags beat the environment, SITE_URL and DEFAULT_LANG are computed from answers', async () => {
  const p = project();
  await runWizard({ root: p.root, flags: { port: '8080', langs: 'ru,en' }, env: { PORT: '1', TRUST_PROXY: '2' } });
  const v = parseEnv(readFileSync(p.envPath, 'utf8'));
  assert.deepEqual([v.PORT, v.SITE_URL, v.LANGS, v.DEFAULT_LANG, v.TRUST_PROXY], ['8080', 'http://localhost:8080', 'ru,en', 'ru', '2']);
  p.done();
});

test('wizard: an existing .env is not overwritten, only the missing parts are added', async () => {
  const p = project({ env: '# my file\nPORT=4000\nSESSION_SECRET=\nCUSTOM=1\n' });
  const r = await runWizard({ root: p.root, flags: { port: '9999' }, env: {} });
  assert.equal(r.created, false);
  const v = parseEnv(readFileSync(p.envPath, 'utf8'));
  assert.equal(v.PORT, '4000'); // the flag did not overwrite what was set
  assert.equal(v.CUSTOM, '1');
  assert.ok(v.SESSION_SECRET.length >= 43); // the empty secret was filled
  assert.ok(readFileSync(p.envPath, 'utf8').startsWith('# my file\nPORT=4000\nSESSION_SECRET='));
  assert.ok(v.LANGS && v.SITE_URL); // the missing values were appended
  p.done();
});

test('wizard: a repeated run changes nothing and does not regenerate the secret', async () => {
  const p = project();
  await runWizard({ root: p.root, env: {} });
  const first = readFileSync(p.envPath, 'utf8');
  const r = await runWizard({ root: p.root, env: {} });
  assert.equal(readFileSync(p.envPath, 'utf8'), first);
  assert.deepEqual([r.created, r.secretGenerated, r.written], [false, false, []]);
  p.done();
});

test('wizard: invalid values without a dialog give a ConfigError and do not create a file', async () => {
  const p = project();
  await assert.rejects(runWizard({ root: p.root, flags: { port: '99999' }, env: {} }), ConfigError);
  await assert.rejects(runWizard({ root: p.root, flags: { langs: 'en,api' }, env: {} }), ConfigError);
  assert.equal(existsSync(p.envPath), false);
  p.done();
});

test('wizard with a dialog: answers are used, an empty answer takes the default, an invalid one is asked again', async () => {
  const p = project();
  const answers = { Port: ['abc', '7000'], Site: [''], Languages: ['de,en'], 'Default language': [''], Number: ['1'], Connect: [''] };
  const asked = [];
  const ask = async (label, def) => {
    const key = Object.keys(answers).find((k) => label.startsWith(k));
    asked.push([key, def]);
    return answers[key].length ? answers[key].shift() : def;
  };
  await runWizard({ root: p.root, env: {}, ask });
  const v = parseEnv(readFileSync(p.envPath, 'utf8'));
  assert.deepEqual([v.PORT, v.SITE_URL, v.LANGS, v.DEFAULT_LANG, v.TRUST_PROXY], ['7000', 'http://localhost:7000', 'de,en', 'de', '1']);
  assert.equal(v.PG_URL ?? '', '', 'an empty Postgres answer: no Postgres');
  assert.ok(asked.filter(([k]) => k === 'Port').length >= 2); // after "abc" it was asked again
  p.done();
});

test('wizard with a dialog: three invalid answers in a row end with an error', async () => {
  const p = project();
  await assert.rejects(runWizard({ root: p.root, env: {}, ask: async (label, def) => (label.startsWith('Port') ? 'abc' : def) }), ConfigError);
  assert.equal(existsSync(p.envPath), false);
  p.done();
});

test('main --yes: .env, a database with core migrations, the secret is not printed, a repeat is safe', async () => {
  const p = project();
  const o1 = capture();
  assert.equal(await main(['--yes', '--port=8081'], { root: p.root, env: {}, stdin: new PassThrough(), stdout: o1.stream }), 0);
  const secret = parseEnv(readFileSync(p.envPath, 'utf8')).SESSION_SECRET;
  assert.ok(existsSync(join(p.root, 'data', 'db.sqlite')));
  assert.match(o1.text, /\.env created/);
  assert.match(o1.text, /Done/);
  assert.equal(o1.text.includes(secret), false);

  const o2 = capture();
  assert.equal(await main([], { root: p.root, env: {}, stdin: new PassThrough(), stdout: o2.stream }), 0); // stdin is not a TTY: no dialog
  assert.match(o2.text, /already in order/);
  assert.equal(parseEnv(readFileSync(p.envPath, 'utf8')).SESSION_SECRET, secret);
  p.done();
});

test('main: an unknown command does not create data/ or the database', async () => {
  const p = project();
  try {
    const o = capture();
    assert.equal(await main(['constructor'], { root: p.root, env: {}, stdin: new PassThrough(), stdout: capture().stream }), 2, 'a prototype key is not a command');
    assert.equal(existsSync(join(p.root, 'data')), false);
    assert.equal(await main(['frobnicate'], { root: p.root, env: {}, stdin: new PassThrough(), stdout: o.stream }), 2);
    assert.match(o.text, /Unknown command "frobnicate"/);
    assert.equal(existsSync(join(p.root, 'data')), false, 'no data folder for a typo');
  } finally { p.done(); }
});

test('main: help, unknown flag, unknown command, settings error', async () => {
  const run = async (argv, env = {}) => {
    const p = project();
    const o = capture();
    const code = await main(argv, { root: p.root, env, stdin: new PassThrough(), stdout: o.stream });
    p.done();
    return [code, o.text];
  };
  assert.deepEqual((await run(['--help']))[0], 0);
  assert.match((await run(['--help']))[1], /Usage/);
  assert.equal((await run(['--nope']))[0], 2);
  assert.match((await run(['frobnicate']))[1], /Unknown command/);
  const [c2, t2] = await run(['--yes', '--port=99999']);
  assert.equal(c2, 1);
  assert.match(t2, /PORT/);
});

test('setEnvValue force: replaces a set value (for samples from .env.example)', () => {
  assert.equal(setEnvValue('A=1\n', 'A', '9', { force: true }), 'A=9\n');
});

test('injection through values: line breaks in a flag do not create foreign keys, no file appears', async () => {
  const p = project();
  await assert.rejects(runWizard({ root: p.root, flags: { 'site-url': 'http://x.com/\nSESSION_SECRET=evil' }, env: {} }), /line breaks/);
  assert.equal(existsSync(p.envPath), false);
  p.done();
});

test('writing to an existing .env goes through a temporary file: it does not remain, on failure .env is intact', async () => {
  const p = project({ env: 'PORT=4000\n' });
  await runWizard({ root: p.root, env: {} });
  assert.equal(existsSync(`${p.envPath}.tmp`), false);
  assert.ok(parseEnv(readFileSync(p.envPath, 'utf8')).SESSION_SECRET);

  const q = project({ env: 'PORT=4000\n' });
  mkdirSync(`${q.envPath}.tmp`); // the temporary file cannot be created: simulates a write failure
  await assert.rejects(runWizard({ root: q.root, env: {} }));
  assert.equal(readFileSync(q.envPath, 'utf8'), 'PORT=4000\n');
  p.done(); q.done();
});

test('SESSION_SECRET from the environment is written and not printed, a short one is rejected', async () => {
  const p = project();
  const lines = [];
  const secret = 'e'.repeat(40);
  const r = await runWizard({ root: p.root, env: { SESSION_SECRET: secret }, out: (l) => lines.push(l) });
  assert.equal(r.secretGenerated, false);
  assert.equal(parseEnv(readFileSync(p.envPath, 'utf8')).SESSION_SECRET, secret);
  assert.equal(lines.join('\n').includes(secret), false);
  p.done();
  const q = project();
  await assert.rejects(runWizard({ root: q.root, env: { SESSION_SECRET: 'short' } }), /SESSION_SECRET/);
  q.done();
});

test('production: the default site URL is forbidden, an explicit or typed one is allowed; NODE_ENV is validated', async () => {
  const p = project();
  await assert.rejects(runWizard({ root: p.root, flags: { 'node-env': 'production' }, env: {} }), /SITE_URL: for production/);
  await runWizard({ root: p.root, flags: { 'node-env': 'production', 'site-url': 'https://example.com' }, env: {} });
  assert.equal(parseEnv(readFileSync(p.envPath, 'utf8')).NODE_ENV, 'production');
  const q = project();
  await assert.rejects(runWizard({ root: q.root, flags: { 'node-env': 'prod' }, env: {} }), /NODE_ENV/);
  p.done(); q.done();
});

test('an environment variable without a dialog is used with a source note, in a dialog it becomes a hint', async () => {
  const p = project();
  const lines = [];
  await runWizard({ root: p.root, env: { PORT: '8080' }, out: (l) => lines.push(l) });
  assert.ok(lines.includes('PORT=8080 (from environment variable)'));
  assert.ok(lines.some((l) => /Defaults were used without asking: .*SITE_URL/.test(l)));
  p.done();

  const q = project();
  const defaults = {};
  await runWizard({ root: q.root, env: { PORT: '8080' }, ask: async (label, def) => { defaults[label.split(' ')[0]] = def; return ''; } });
  assert.equal(defaults['Port'], '8080'); // the question was asked, the hint comes from the environment
  assert.equal(parseEnv(readFileSync(q.envPath, 'utf8')).PORT, '8080');
  q.done();
});

test('an invalid value in an existing .env: no repeated questions and a hint to fix it manually', async () => {
  const p = project({ env: 'PORT=abc\n' });
  let asked = 0;
  await assert.rejects(
    runWizard({ root: p.root, env: {}, ask: async (label, def) => { asked += 1; return def; } }),
    (e) => e instanceof ConfigError && /PORT.*fix it there/.test(e.message),
  );
  assert.equal(readFileSync(p.envPath, 'utf8'), 'PORT=abc\n');
  assert.ok(asked <= QUESTION_COUNT); // each question at most once (no repeats)
  p.done();
});

test('value output: line breaks in a value do not create a forged line', async () => {
  const p = project();
  const lines = [];
  await assert.rejects(runWizard({ root: p.root, flags: { 'site-url': 'http://x.com/\nSESSION_SECRET=evil' }, env: {}, out: (l) => lines.push(l) }));
  assert.ok(lines.every((l) => !l.includes('\n')));
  assert.ok(lines.some((l) => l.startsWith('SITE_URL="http://x.com/\\nSESSION_SECRET=evil"')));
  p.done();
});

// ---- the first admin and the password cost: passwordOptions is a test hook of main() ----

const REPO = join(import.meta.dirname, '..');
const quiet = { warn() {}, error() {}, info() {}, debug() {} };

/** A project with the real auth module, set up by main() with the given options. Returns the stored admin hash. */
async function setupWithAuth(argv, options) {
  const p = project();
  cpSync(join(REPO, 'modules', 'auth'), join(p.root, 'modules', 'auth'), { recursive: true });
  copyFileSync(join(REPO, 'package.json'), join(p.root, 'package.json'));
  const o = capture();
  const env = { PORT: '0', SITE_URL: 'http://localhost:1', ADMIN_PASSWORD: 'admin-pass-1' };
  const code = await main(argv, { root: p.root, env, stdin: new PassThrough(), stdout: o.stream, ...options });
  const db = await openDatabases(loadConfig({ root: p.root, env, requireSecret: false }), quiet);
  try {
    const row = await db.sqlite.get("SELECT password_hash FROM users WHERE login = 'admin'");
    return { code, text: o.text, hash: row?.password_hash, p, db };
  } catch (err) {
    await db.close();
    throw err;
  }
}

test('main with passwordOptions: setup hashes the first admin with the cheap cost and the hash verifies', async () => {
  const r = await setupWithAuth(['--yes'], { passwordOptions: { log2N: 10 } });
  try {
    assert.equal(r.code, 0, r.text);
    assert.match(r.hash, /^scrypt\$10\$8\$1\$/);
    // the server hasher has the production parameters and still verifies a cheap hash (parameters come from the string)
    const server = createPasswordHasher();
    assert.equal(await server.verify('admin-pass-1', r.hash), true);
    assert.equal(await server.verify('wrong-pass-9', r.hash), false);
    assert.equal(server.needsRehash(r.hash), true, 'the running server upgrades a cheap hash at the next login');
  } finally { await r.db.close(); r.p.done(); }
});

test('main with passwordOptions: the passwd command uses it too', async () => {
  const r = await setupWithAuth(['--yes'], { passwordOptions: { log2N: 10 } });
  try {
    const env = { PORT: '0', SITE_URL: 'http://localhost:1', ADMIN_PASSWORD: 'second-pass-2' };
    assert.equal(await main(['passwd', 'admin'], { root: r.p.root, env, stdin: new PassThrough(), stdout: capture().stream, passwordOptions: { log2N: 11 } }), 0);
    const row = await r.db.sqlite.get("SELECT password_hash FROM users WHERE login = 'admin'");
    assert.match(row.password_hash, /^scrypt\$11\$8\$1\$/);
  } finally { await r.db.close(); r.p.done(); }
});

test('main without passwordOptions: the production cost stays (log2N 17, r 8, p 1)', async () => {
  const r = await setupWithAuth(['--yes'], {});
  try {
    assert.equal(r.code, 0, r.text);
    assert.match(r.hash, /^scrypt\$17\$8\$1\$/);
  } finally { await r.db.close(); r.p.done(); }
});

test('passwordOptions: out-of-range values are refused, so a typo cannot make unusable or absurd hashes', async () => {
  for (const bad of [{ log2N: 5 }, { log2N: 9 }, { log2N: 21 }, { log2N: 10.5 }, { log2N: '10' }, { r: 0 }, { r: 17 }, { p: 5 }, { log2N: 19, r: 16 }, { concurrency: 0 }]) {
    assert.throws(() => createPasswordHasher(bad), RangeError, JSON.stringify(bad));
  }
  assert.doesNotThrow(() => createPasswordHasher({ log2N: 10 }));
  assert.doesNotThrow(() => createPasswordHasher());
  const r = await setupWithAuth(['--yes'], { passwordOptions: { log2N: 5 } });
  try {
    assert.equal(r.code, 1, 'the module setup fails with a clear error');
    assert.match(r.text, /Invalid scrypt parameters/);
    assert.equal(r.hash, undefined, 'no admin created');
  } finally { await r.db.close(); r.p.done(); }
});

test('the hook is code-only: no entry file, flag or environment variable can set the password cost', () => {
  for (const f of ['start.js', 'server.js', 'setup.js', 'config.js', '.env.example']) {
    assert.doesNotMatch(readFileSync(join(REPO, f), 'utf8'), /passwordOptions|SCRYPT|PASSWORD_COST|LOG2N/i, f);
  }
  const index = readFileSync(join(REPO, 'core', 'setup', 'index.js'), 'utf8');
  assert.doesNotMatch(index, /env\.[A-Z_]*(SCRYPT|COST|LOG2N)/i);
  // setup.js hands argv to main() and nothing else
  assert.match(readFileSync(join(REPO, 'setup.js'), 'utf8'), /main\(process\.argv\.slice\(2\)\)/);
});
