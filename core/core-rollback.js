// State of a core update and the way back. Imported by the built-in supervisor (core/supervisor.js) and the start guard
// (start.js) BEFORE the update is applied, so the parent process still runs the OLD copy of this code when the new files are
// broken: that is what makes an automatic rollback possible. It imports node built-ins ONLY: a copy of this file is kept in
// data/core-update/<id>/guard.mjs and start.js falls back to it when the new core cannot even be loaded (systemd, no supervisor).
//
// data/core-update/pending.json: { id, state: 'applying' | 'applied', from, to, at, attempts, files: [{ path, existed }],
//   removed: [path], dbBackup, migrationsBefore, previousList, previousSigner }; the old copies of every touched file are in data/core-update/<id>/old/.
//   applying: the files are being swapped (a crash here is rolled back at the next start);
//   applied:  the new files are in place and the server has to prove itself: after CONFIRM_AFTER_MS of running it calls
//             confirmPending(); a crash before that (or MAX_ATTEMPTS starts without a confirmation) rolls everything back.
import { readFile, writeFile, rename, rm, mkdir, copyFile, readdir } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';

// The paths a core package may contain (core/pkg.js uses these too). Kept here so that this file stands alone.
export const CORE_FILES = Object.freeze(['package.json', 'start.js', 'server.js', 'setup.js', 'config.js']);
export const CORE_DIRS = Object.freeze(['core', 'i18n', 'packs', 'public', 'views', 'deploy', 'docs', 'themes/default', 'modules/auth', 'modules/admin']);
export const PROJECT_OWNED = Object.freeze(['views/', 'public/']);
export const isCorePath = (path) => CORE_FILES.includes(path) || CORE_DIRS.some((d) => path.startsWith(`${d}/`));
export const isProjectOwned = (path) => PROJECT_OWNED.some((d) => path.startsWith(d));

export const CONFIRM_AFTER_MS = 30_000;
export const MAX_ATTEMPTS = 3; // starts without a confirmation that are tolerated; the next one rolls back
const dirOf = (root) => join(root, 'data', 'core-update');
export const pendingFile = (root) => join(dirOf(root), 'pending.json');
export const lastFile = (root) => join(dirOf(root), 'last.json');
export const coreFilesFile = (root) => join(root, 'data', 'core-files.json');
/**
 * The signer of the core package in effect: data/core-files.json holds { version, signer, files } of the last applied core package.
 * null when the core was never updated by a package (no file), the record is unreadable, or it belongs to another version than
 * package.json (a hand-made change). Never throws.
 */
export async function readCoreSigner(root) {
  try {
    const rec = JSON.parse(await readFile(coreFilesFile(root), 'utf8'));
    const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version;
    return typeof rec.signer === 'string' && rec.version === version ? rec.signer : null;
  } catch { return null; }
}
export const oldDir = (root, id) => join(dirOf(root), id, 'old');

async function writeJson(file, data) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  await rename(tmp, file);
}

async function readJson(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

export const readPending = (root) => readJson(pendingFile(root));
export const readLast = (root) => readJson(lastFile(root)).catch(() => null);
export const writePending = (root, p) => writeJson(pendingFile(root), p);
export const writeLast = (root, l) => writeJson(lastFile(root), l);

const ID_RE = /^[0-9]{8}T[0-9]{6}Z(?:-\d+)?$/;
const safe = (path) => typeof path === 'string' && isCorePath(path) && !path.split('/').some((s) => !s || s === '.' || s === '..' || s.includes('\\') || s.includes(':'));
const at = (root, path) => join(root, ...path.split('/'));

async function putFile(src, dest) {
  await mkdir(dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}`;
  await copyFile(src, tmp);
  for (let i = 0; ; i++) { // Windows may hold a file for a moment
    try { await rename(tmp, dest); return; } catch (e) { if (i >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) { await rm(tmp, { force: true }); throw e; } await new Promise((r) => setTimeout(r, 100 * (i + 1))); }
  }
}

/** Rows in schema_migrations: tells whether the new version changed the schema. null when it cannot be read. */
export async function countMigrations(file) {
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    try { return Number(db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get().n); } finally { db.close(); }
  } catch { return null; }
}

async function restoreDatabase(root, pending, note) {
  if (!pending.dbBackup || pending.migrationsBefore == null) return false;
  const backupDir = join(root, 'data', 'backup');
  if (dirname(resolve(pending.dbBackup)) !== resolve(backupDir)) throw new Error('the database backup named in pending.json is not in data/backup'); // never copy an arbitrary file over the database
  const dbFile = join(root, 'data', 'db.sqlite');
  const now = await countMigrations(dbFile);
  if (now === null || now <= pending.migrationsBefore) return false; // the schema did not change: the data written since is kept
  await copyFile(pending.dbBackup, `${dbFile}.restore`);
  for (const suffix of ['-wal', '-shm']) await rm(dbFile + suffix, { force: true });
  await rename(`${dbFile}.restore`, dbFile);
  note?.(`the database was restored from ${pending.dbBackup}: the new version had changed its schema`);
  return true;
}

/**
 * Puts the old files back (and the database, if the new version had migrated it). Returns { from, to, restoredDb } or null
 * when there is nothing to roll back. Must not run while the new server is up.
 */
export async function rollbackPending(root, { reason = 'rollback', log } = {}) {
  const p = await readPending(root);
  if (!p) return null;
  if (!ID_RE.test(p.id ?? '')) throw new Error('core-update/pending.json: bad id');
  const src = oldDir(root, p.id);
  for (const f of p.files ?? []) {
    if (!safe(f.path)) continue; // never touch anything outside the core paths, even with a damaged pending.json
    if (f.existed) await putFile(join(src, ...f.path.split('/')), at(root, f.path));
    else await rm(at(root, f.path), { force: true });
  }
  for (const path of p.removed ?? []) if (safe(path)) await putFile(join(src, ...path.split('/')), at(root, path));
  let restoredDb = false;
  try { restoredDb = await restoreDatabase(root, p, (m) => log?.warn?.(`Core update rollback: ${m}`)); } catch (e) { log?.error?.(`Core update rollback: the database could not be restored (${e.message}); the backup is ${p.dbBackup}`); }
  // The record goes back to what it was: the previous package's list and signer, or no record at all (the core never came from a package).
  if (Array.isArray(p.previousList)) await writeJson(coreFilesFile(root), { version: p.from, signer: typeof p.previousSigner === 'string' ? p.previousSigner : null, files: p.previousList });
  else await rm(coreFilesFile(root), { force: true });
  await writeLast(root, { state: 'rolled-back', from: p.from, to: p.to, at: new Date().toISOString(), reason, restoredDb });
  await rm(pendingFile(root), { force: true });
  log?.warn?.(`Core update ${p.to} rolled back to ${p.from} (${reason})`);
  return { from: p.from, to: p.to, restoredDb };
}

/** The new version has run long enough: the update is final. The old copies are deleted. */
export async function confirmPending(root, { log } = {}) {
  const p = await readPending(root);
  if (!p || p.state !== 'applied') return false;
  await writeLast(root, { state: 'confirmed', from: p.from, to: p.to, at: new Date().toISOString() });
  await rm(pendingFile(root), { force: true });
  try { for (const name of await readdir(dirOf(root))) if (ID_RE.test(name)) await rm(join(dirOf(root), name), { recursive: true, force: true }); } catch { /* the old copies are only disk space */ }
  log?.info?.(`Core update ${p.to} confirmed`);
  return true;
}

/**
 * Called by start.js before the server code is loaded (a service manager that restarts a crashing server has no supervisor).
 * A crash in the middle of applying is rolled back at once; an applied update that never got confirmed is rolled back
 * on the start after MAX_ATTEMPTS.
 */
export async function guardStart(root, { log } = {}) {
  const p = await readPending(root).catch(() => null);
  if (!p) return null;
  if (p.state === 'applying') return rollbackPending(root, { reason: 'the update was interrupted', log });
  p.attempts = (p.attempts ?? 0) + 1;
  if (p.attempts > MAX_ATTEMPTS) return rollbackPending(root, { reason: 'the new version did not stay up', log });
  await writePending(root, p);
  return null;
}
