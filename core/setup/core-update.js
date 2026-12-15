// Updating the core from a signed core package (kind "core", see core/pkg.js): preview, apply, status, rollback, the `core` command.
//
// Apply (the server may be running; it must be restarted afterwards):
//   1. the package is opened (signature against trust.json) and checked: newer version, every module fits the new core;
//   2. the database is backed up; the old copy of every file that will change is stored in data/core-update/<id>/old/;
//   3. pending.json (state "applying") is written, then the files are swapped one by one (package.json only gets the new
//      version, engines and scripts: the project's own name and dependencies stay);
//   4. state "applied": the new server has to run CONFIRM_AFTER_MS to be confirmed; a crash or a failed start before that
//      is rolled back by the supervisor / the start guard (core/core-rollback.js), with the database when its schema changed.
// Project layers (views/, public/) are only filled in when a file is missing; data, .env, trust.json, locks, other modules,
// installed themes and the project's files are never in a core package, so they cannot be overwritten by one.
import { mkdir, writeFile, readFile, rm, copyFile, stat, mkdtemp } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { openPackage, buildCorePackage, trustedFor, roleProblem, peekManifest, PackageError, isProjectOwned, isCorePath, sha256 } from '../pkg.js';
import { readManifests } from '../modules.js';
import { compareVersions, satisfies } from '../semver.js';
import { backupSqlite } from './backup.js';
import { CommandError, confirm, renameRetry } from './commands.js';
import {
  readPending, writePending, readLast, writeLast, rollbackPending, countMigrations, oldDir, pendingFile, coreFilesFile, CONFIRM_AFTER_MS,
} from '../core-rollback.js';

export async function currentCoreVersion(root) {
  return JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version;
}

const at = (root, path) => join(root, ...path.split('/'));
const exists = (file) => stat(file).then(() => true, () => false);
const asCommandError = (err) => (err instanceof PackageError ? new CommandError(err.message) : err);
// The files that run before a broken update could be rolled back: start.js runs the guard, core-rollback.js is the guard.
// They are syntax-checked with the real Node before anything is replaced; a typo in them would leave a server that cannot start.
const STARTUP_FILES = ['start.js', 'core/core-rollback.js', 'core/preflight.js', 'core/supervisor.js'];
async function checkStartupSyntax(pkg) {
  const dir = await mkdtemp(join(tmpdir(), 'nbs-core-check-'));
  try {
    await writeFile(join(dir, 'package.json'), '{"type":"module"}');
    for (const path of STARTUP_FILES) {
      const f = pkg.files.find((x) => x.path === path);
      if (!f) continue;
      const file = join(dir, ...path.split('/'));
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, f.data);
      try { await promisify(execFile)(process.execPath, ['--check', file], { timeout: 30_000 }); } catch (err) {
        const line = String(err.stderr || err.message).split(/\r?\n/).find((l) => /Error/.test(l)) ?? 'syntax error';
        throw new CommandError(`The core package is broken: ${path} does not parse (${line})`);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const newId = (now = new Date()) => `${now.toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`;

async function readCoreFiles(root) {
  try { return JSON.parse(await readFile(coreFilesFile(root), 'utf8')); } catch { return null; }
}

/** Opens a core package and works out what applying it would do. { pkg, current, action: 'upgrade'|'same', problems } */
export async function previewCore(ctx, buf, { force = false } = {}) {
  const { config } = ctx;
  let pkg;
  if (peekManifest(buf)?.kind === 'module') throw new CommandError('This is a module package, not a core package');
  try { pkg = openPackage(buf, { trusted: await trustedFor(config.root, 'core') }); } catch (err) {
    const signer = peekManifest(buf)?.signer;
    const why = signer ? await roleProblem(config.root, signer, 'core') : null;
    throw why ? new CommandError(`The core package cannot be installed: ${why}`) : asCommandError(err);
  }
  if (pkg.kind !== 'core') throw new CommandError('This is a module package, not a core package');
  const current = await currentCoreVersion(config.root);
  const problems = [];
  const cmp = compareVersions(pkg.version, current);
  let action = 'upgrade';
  if (cmp === 0 && !force) action = 'same';
  else if (cmp < 0 && !force) problems.push(`version ${current} is installed, the package has an older ${pkg.version}`);
  const pending = await readPending(config.root);
  if (pending) problems.push(`the previous core update (${pending.to}) is not confirmed yet: restart the server and wait ${CONFIRM_AFTER_MS / 1000} seconds, or roll it back`);
  const engines = pkg.packageJson.engines?.node;
  const need = typeof engines === 'string' ? /^>=\s*(\d+)/.exec(engines) : null;
  if (need && Number(process.versions.node.split('.')[0]) < Number(need[1])) problems.push(`the new core needs Node ${need[1]} or newer, this server runs ${process.versions.node}`);
  // Every module outside the template must accept the new core version (auth and admin come with the package and are checked there).
  const { manifests } = await readManifests(config.dirs.modules);
  for (const [name, { manifest }] of manifests) {
    if (name === 'auth' || name === 'admin') continue;
    if (!satisfies(pkg.version, manifest.core)) problems.push(`module "${name}" ${manifest.version} requires core ${manifest.core}, which does not fit ${pkg.version}`);
  }
  for (const name of ['auth', 'admin']) {
    try {
      const mj = JSON.parse(new TextDecoder().decode(pkg.files.find((f) => f.path === `modules/${name}/module.json`).data));
      if (!satisfies(pkg.version, mj.core)) problems.push(`the package's own module "${name}" does not fit its core version`);
    } catch { problems.push(`modules/${name}/module.json in the package is not valid`); }
  }
  return { pkg, current, action, problems };
}

/** Applies a core package. Returns { version, previous, backup, id, kept }. The server has to be restarted. */
export async function applyCore(ctx, buf, { force = false } = {}) {
  const { config } = ctx;
  const root = config.root;
  const { pkg, current, action, problems } = await previewCore(ctx, buf, { force });
  if (action === 'same') return { version: pkg.version, previous: current, backup: null, id: null, status: 'same' };
  if (problems.length) throw new CommandError(`The core ${pkg.version} cannot be installed:\n- ${problems.join('\n- ')}`);

  await checkStartupSyntax(pkg);

  let backup = null;
  if (ctx.db?.sqlite) {
    try { backup = (await backupSqlite({ db: ctx.db, config })).file; } catch (err) { throw new CommandError(`The database could not be backed up, nothing was changed: ${err.message}`); }
  }
  const migrationsBefore = ctx.db?.sqlite ? await countMigrations(join(config.dirs.data, 'db.sqlite')) : null;

  const previousFiles = await readCoreFiles(root);
  const previousList = previousFiles?.files ?? null;
  const previousSigner = typeof previousFiles?.signer === 'string' ? previousFiles.signer : null;
  const newPaths = new Set(pkg.files.map((f) => f.path));
  const id = newId();
  const old = oldDir(root, id);
  await mkdir(old, { recursive: true });
  // The rollback code of the CURRENT core, kept outside the core paths: start.js uses it if the new core-rollback.js cannot load.
  if (await exists(join(root, 'core', 'core-rollback.js'))) await copyFile(join(root, 'core', 'core-rollback.js'), join(dirname(old), 'guard.mjs'));

  // What changes: every file of the package (project layers only when missing), and files of the previous core that the new one dropped.
  const touched = [];
  const kept = [];
  for (const f of pkg.files) {
    const dest = at(root, f.path);
    const there = await exists(dest);
    if (there && isProjectOwned(f.path)) { kept.push(f.path); continue; }
    if (there) {
      if (f.path !== 'package.json' && sha256(await readFile(dest)) === sha256(f.data)) continue; // already identical
      await mkdir(dirname(join(old, ...f.path.split('/'))), { recursive: true });
      await copyFile(dest, join(old, ...f.path.split('/')));
    }
    touched.push({ path: f.path, existed: there });
  }
  const removed = [];
  for (const path of previousList ?? []) {
    if (newPaths.has(path) || !isCorePath(path) || isProjectOwned(path)) continue;
    const dest = at(root, path);
    if (!(await exists(dest))) continue;
    await mkdir(dirname(join(old, ...path.split('/'))), { recursive: true });
    await copyFile(dest, join(old, ...path.split('/')));
    removed.push(path);
  }

  const pending = { id, state: 'applying', from: current, to: pkg.version, at: new Date().toISOString(), attempts: 0, files: touched, removed, dbBackup: backup, migrationsBefore, previousList, previousSigner };
  await writePending(root, pending);
  try {
    for (const t of touched) {
      const f = pkg.files.find((x) => x.path === t.path);
      const dest = at(root, t.path);
      await mkdir(dirname(dest), { recursive: true });
      let data = f.data;
      if (t.path === 'package.json') data = mergePackageJson(await readFile(dest, 'utf8').catch(() => '{}'), pkg.packageJson);
      const tmp = `${dest}.tmp-${process.pid}`;
      await writeFile(tmp, data);
      await renameRetry(tmp, dest);
    }
    for (const path of removed) await rm(at(root, path), { force: true });
    await writeFile(coreFilesFile(root), JSON.stringify({ version: pkg.version, signer: pkg.signer, files: [...newPaths].sort() }, null, 2) + '\n');
    pending.state = 'applied';
    await writePending(root, pending);
  } catch (err) {
    await rollbackPending(root, { reason: 'applying failed' }).catch(() => {});
    throw new CommandError(`The core update failed and was rolled back: ${err.message}`);
  }
  return { version: pkg.version, previous: current, backup, id, status: 'applied', files: touched.length, kept: kept.length };
}

/** package.json of the project: only the version, engines and scripts follow the core; name, dependencies and the rest stay. */
function mergePackageJson(currentText, next) {
  let cur;
  try { cur = JSON.parse(currentText); } catch { cur = {}; }
  const merged = { ...cur, version: next.version };
  if (next.engines) merged.engines = next.engines;
  // Only the scripts the core owns: a package must not add npm lifecycle scripts (postinstall, prepare...) to the project.
  for (const name of ['start', 'dev', 'test']) if (typeof next.scripts?.[name] === 'string') merged.scripts = { ...merged.scripts, [name]: next.scripts[name] };
  return JSON.stringify(merged, null, 2) + '\n';
}

export async function coreStatus(root) {
  return { version: await currentCoreVersion(root), pending: await readPending(root), last: await readLast(root) };
}

// --- the core command ---------------------------------------------------------------------------------------

const HELP = `Usage:
  node setup.js core status                       the core version and the state of the last update
  node setup.js core install <file> [--force]     update the core from a signed core package (restart afterwards)
  node setup.js core rollback                     undo an update that is not confirmed yet (stop the server first)
  node setup.js pkg build-core <project folder> --key <private key> --signer <id> [--out <file>]   vendor side: build a core package`;

export async function cmdCore(ctx, args) {
  const { out, config, flags } = ctx;
  const [sub, a1] = args;
  try {
    if (sub === 'status' && !a1) {
      const s = await coreStatus(config.root);
      out(`Core ${s.version}.`);
      if (s.pending) out(`Update ${s.pending.from} -> ${s.pending.to} is ${s.pending.state === 'applied' ? 'waiting for confirmation (the new server must run 30 seconds)' : 'being applied'}.`);
      if (s.last) out(`Last update: ${s.last.from} -> ${s.last.to}, ${s.last.state} (${s.last.at})${s.last.reason ? `, ${s.last.reason}` : ''}.`);
      return 0;
    }
    if (sub === 'install' && a1 && !args[2]) {
      const file = resolve(a1);
      let buf;
      try { buf = await readFile(file); } catch { throw new CommandError(`${a1}: cannot read the file`); }
      const view = await previewCore(ctx, buf, { force: !!flags.force });
      out(`Core package ${view.pkg.version}, signed by "${view.pkg.signer}"; installed now: ${view.current}.`);
      if (view.action === 'same') { out('This version is already installed.'); return 0; }
      if (view.problems.length) throw new CommandError(`It cannot be installed:\n- ${view.problems.join('\n- ')}`);
      out('This replaces the code of the core (not your data, settings, modules or project files). A database backup is made first; the new version has to stay up for 30 seconds or the update is rolled back.');
      if (!(await confirm(ctx, `Update the core to ${view.pkg.version}?`))) { out('Cancelled.'); return 1; }
      const res = await applyCore(ctx, buf, { force: !!flags.force });
      out(`Core updated ${res.previous} -> ${res.version} (${res.files} files changed${res.kept ? `, ${res.kept} project files kept` : ''}). Restart the server now.`);
      if (res.backup) out(`Database backup: ${res.backup}`);
      return 0;
    }
    if (sub === 'rollback' && !a1) {
      const r = await rollbackPending(config.root, { reason: 'rolled back by hand' });
      if (!r) { out('Nothing to roll back: there is no unconfirmed core update.'); return 0; }
      out(`Core ${r.to} rolled back to ${r.from}${r.restoredDb ? ' (the database was restored too)' : ''}. Start the server again.`);
      return 0;
    }
  } catch (err) {
    throw asCommandError(err);
  }
  throw new CommandError(HELP);
}

export { buildCorePackage };
