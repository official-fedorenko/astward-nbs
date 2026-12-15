// Installing modules from signed packages (core/pkg.js): preview, install or upgrade, restore, and the `pkg` command.
// An upgrade follows the same safety steps as `update`: database backup first, the old folder moved aside, the new one
// swapped in, npm and migrations, the lock written last; any failure puts the old folder back.
import { mkdir, writeFile, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { join, dirname, resolve, basename } from 'node:path';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { openPackage, buildPackage, buildCorePackage, generateKeyPair, readTrust, readTrustRoles, writeTrust, TRUST_ROLES, trustedForPackages, trustedFor, roleProblem, peekManifest, publicKeyFromString, PackageError, TRUST_FILE, LIMITS, tmpSuffix } from '../pkg.js';
import { ManifestError } from '../modules.js';
import { readLock, writeLock } from './lock.js';
import { exists, removeTree } from '../fsutil.js';
import { compareVersions } from '../semver.js';
import { backupSqlite } from './backup.js';
import {
  CommandError, TEMPLATE_MODULES, WARNING, confirm, renameRetry, tmpName, sweepStale,
  compatibilityProblems, compatibilityWarnings, state, installNpm, applyMigrations, failMessage,
} from './commands.js';

const KEEP_OLD_PACKAGES = 2; // besides the installed one
const PACKAGE_FILE_RE = /^([a-z][a-z0-9-]*)-(\d+\.\d+\.\d+)\.nbspkg$/;

const asCommandError = (err) => {
  if (err instanceof PackageError || err instanceof ManifestError) return new CommandError(err.message);
  return err;
};

export const packagesDir = (config) => join(config.dirs.data, 'packages');

/**
 * Opens a package and works out what installing it would do, without changing anything.
 * Returns { pkg, current, action: 'install' | 'upgrade' | 'same', problems: [] }. Throws CommandError for a bad package.
 * problems: reasons the package cannot be installed on this server (empty: it can).
 */
export async function previewPackage(ctx, buf, { force = false, restore = false } = {}) {
  const { config } = ctx;
  let pkg;
  try { pkg = openPackage(buf, { trusted: await trustedForPackages(config.root) }); } catch (err) {
    const signer = peekManifest(buf)?.signer;
    const why = signer ? await roleProblem(config.root, signer, 'module') : null;
    throw why ? new CommandError(`The package cannot be installed: ${why}`) : asCommandError(err);
  }
  if (pkg.kind === 'core') throw new CommandError('This is a core package: install it with "node setup.js core install" or on the Updates page');
  const { name, module: manifest } = pkg;
  const problems = [];
  if (TEMPLATE_MODULES.has(name)) throw new CommandError(`"${name}" is part of the template and is updated together with the core, not with a package`);

  const lock = await readLock(config.root);
  const entry = lock.modules[name];
  const dirExists = await exists(join(config.dirs.modules, name));
  if (entry && entry.type !== 'package') throw new CommandError(`"${name}" was installed from a git repository: remove it first ("node setup.js remove ${name}") to switch to packages`);
  if (!entry && dirExists) throw new CommandError(`The name "${name}" is already taken by a module that was not installed from a package`);

  const upgrade = !!(entry && dirExists);
  let action = upgrade ? 'upgrade' : 'install';
  if (upgrade) {
    const cmp = compareVersions(pkg.version, entry.version);
    if (cmp === 0 && entry.sha256 === pkg.sha256) action = 'same';
    else if (cmp <= 0 && !force) problems.push(cmp === 0 ? `version ${entry.version} is already installed (a different package with the same version)` : `version ${entry.version} is installed, the package has an older ${pkg.version}`);
    // The signer is pinned: another trusted vendor must not be able to take over an installed module by publishing a higher version.
    if (entry.signer && entry.signer !== pkg.signer && !force) problems.push(`the installed version is signed by "${entry.signer}", this package by "${pkg.signer}" (to change the vendor on purpose, install with --force)`);
  }
  const st = await state(ctx);
  if (upgrade) st.installed.delete(name);
  problems.push(...compatibilityProblems(manifest, { coreVersion: ctx.coreVersion, installed: st.installed, config, enabled: st.enabled, skipModules: restore }));
  const warnings = compatibilityWarnings(manifest, { installed: st.installed, skipModules: restore });
  return { pkg, current: upgrade ? entry.version : null, action, problems, warnings };
}

async function prunePackages(config, name, keepVersion) {
  const dir = packagesDir(config);
  let names;
  try { names = await readdir(dir); } catch { return; }
  const mine = names.map((n) => PACKAGE_FILE_RE.exec(n)).filter((m) => m && m[1] === name && m[2] !== keepVersion)
    .sort((a, b) => compareVersions(b[2], a[2]));
  for (const m of mine.slice(KEEP_OLD_PACKAGES)) await rm(join(dir, m[0]), { force: true });
}

/**
 * Installs or upgrades a module from a package. Returns { name, version, previous, backup, status }.
 * status: 'installed' | 'upgraded' | 'same'. The server must be restarted to load the new code.
 * Options: force (allow the same or an older version), backup (default true), expectSha (restore: the package must match the lock).
 */
export async function installPackage(ctx, buf, { force = false, backup = true, restore = false, expectSha } = {}) {
  const { config } = ctx;
  const { pkg, current, action, problems, warnings } = await previewPackage(ctx, buf, { force, restore });
  const { name, module: manifest } = pkg;
  if (expectSha && pkg.sha256 !== expectSha) throw new CommandError(`"${name}": the stored package does not match modules.lock (it was replaced or damaged)`);
  if (action === 'same') return { name, version: pkg.version, previous: current, backup: null, status: 'same' };
  if (problems.length) throw new CommandError(`Package "${name}" ${pkg.version} cannot be installed:\n- ${problems.join('\n- ')}`);
  for (const w of warnings) ctx.out?.(`Warning: ${w}`);

  const modulesDir = config.dirs.modules;
  await mkdir(modulesDir, { recursive: true });
  await sweepStale(modulesDir);
  const lock = await readLock(config.root);
  const previousEntry = lock.modules[name] ?? null;
  const target = join(modulesDir, name);
  const upgrade = action === 'upgrade';

  let backupFile = null;
  if (backup && ctx.db?.sqlite) {
    try { backupFile = (await backupSqlite({ db: ctx.db, config })).file; } catch (err) { throw new CommandError(`The database could not be backed up, nothing was installed: ${err.message}`); }
  }

  // The package file is kept: it restores the module on a clean clone and is the way back to this version.
  const pdir = packagesDir(config);
  await mkdir(pdir, { recursive: true });
  const pfile = join(pdir, `${name}-${pkg.version}.nbspkg`);
  const ptmp = `${pfile}${tmpSuffix()}`;
  await writeFile(ptmp, buf); // renamed to its final name only after a successful install: a failed one must not touch the stored copy of the installed version

  const tmp = join(modulesDir, tmpName('tmp'));
  await mkdir(tmp);
  const old = join(modulesDir, tmpName('old'));
  let oldMoved = false;
  let swapped = false;
  try {
    for (const f of pkg.files) {
      const p = join(tmp, ...f.path.split('/'));
      await mkdir(dirname(p), { recursive: true });
      await writeFile(p, f.data, { flag: 'wx' });
    }
    if (upgrade) { await renameRetry(target, old); oldMoved = true; }
    await rename(tmp, target);
    swapped = true;
    const npmVersions = await installNpm(ctx, target, manifest);
    await applyMigrations(ctx, target, manifest);
    await ctx.db.sqlite.run('INSERT INTO modules (name, enabled, version, updated_at) VALUES (?, 1, ?, ?) ON CONFLICT(name) DO UPDATE SET version = excluded.version, updated_at = excluded.updated_at', [name, pkg.version, Date.now()]);
    lock.modules[name] = { type: 'package', version: pkg.version, signer: pkg.signer, sha256: pkg.sha256, npm: npmVersions };
    await writeLock(config.root, lock); // last: nothing that can fail comes after it inside this try
  } catch (err) {
    let restored = false;
    let restoreError = null;
    if (upgrade) {
      await ctx.db.sqlite.run('UPDATE modules SET version = ? WHERE name = ?', [previousEntry.version, name]).catch(() => {});
      if (oldMoved) {
        try {
          const bad = join(modulesDir, tmpName('bad'));
          if (swapped) await renameRetry(target, bad);
          await renameRetry(old, target);
          restored = true;
          if (swapped) await removeTree(bad).catch(() => {});
        } catch (re) { restoreError = re; }
      }
    } else {
      if (swapped) await removeTree(target);
      await ctx.db.sqlite.run('DELETE FROM modules WHERE name = ?', [name]).catch(() => {});
    }
    await rm(ptmp, { force: true }).catch(() => {});
    throw new CommandError(await failMessage(ctx, err, name)
      + (upgrade ? (restored ? '\nThe previous module version was restored.' : '') : '\nInstallation cancelled, the module folder was removed.')
      + (restoreError ? `\nThe previous version could not be put back automatically (${restoreError.message}). It is in ${old}: move it to ${target} by hand.` : '')
      + (backupFile ? `\nA database backup made before the attempt: ${backupFile}` : ''));
  } finally {
    await removeTree(tmp);
  }
  // The install has succeeded: what follows is cleanup and must not turn it into a failure (Windows may hold a file for a while).
  try { await rename(ptmp, pfile); } catch (err) { ctx.out(`Warning: the package copy could not be stored (${err.message}); a clean clone will not be able to restore this module from it.`); await rm(ptmp, { force: true }).catch(() => {}); }
  if (oldMoved) { try { await removeTree(old); } catch (err) { ctx.out(`Note: the previous version could not be removed (${err.message}). Delete ${old} by hand.`); } }
  await prunePackages(config, name, pkg.version).catch(() => {});
  return { name, version: pkg.version, previous: current, backup: backupFile, status: upgrade ? 'upgraded' : 'installed' };
}

/** `install` on a clean clone: modules from packages come back from data/packages/ (the lock holds the hash). */
export async function restorePackages(ctx, names, lock) {
  let count = 0;
  for (const name of names) {
    const e = lock.modules[name];
    const file = join(packagesDir(ctx.config), `${name}-${e.version}.nbspkg`);
    let buf;
    try { buf = await readFile(file); } catch { throw new CommandError(`"${name}" ${e.version} was installed from a package, and the stored copy ${file} is missing. Install the package again: node setup.js pkg install <file>`); }
    const res = await installPackage(ctx, buf, { backup: false, expectSha: e.sha256, force: true, restore: true });
    ctx.out(`Restored "${name}" ${res.version} from the stored package.`);
    count++;
  }
  return count;
}

// --- the pkg command -----------------------------------------------------------------------------------

const PKG_HELP = `Usage:
  node setup.js pkg keygen <id> [--out <file>]                         create a signing key pair (vendor side)
  node setup.js pkg build <module folder> --key <private key> --signer <id> [--out <file>] [--force]
  node setup.js pkg build-core <project folder> --key <private key> --signer <id> [--out <file>] [--force]   a core package
  node setup.js pkg verify <file>                                      check the signature and contents
  node setup.js pkg install <file> [--force] [--yes]                   install or upgrade a module from a package
  node setup.js pkg list                                               modules installed from packages
  node setup.js pkg trust list | add <id> <public key> | remove <id>   keys whose packages are accepted (${TRUST_FILE})
  node setup.js pkg trust add <id> <public key> --license-only         add a key that signs licenses only, in one step (for the hub's key)
  node setup.js pkg trust allow|deny <id> core|license                 core: the key also replaces the core; license: the key issues licenses
                                                                       and, unless allowed for core too, signs no package at all`;

async function readPackageFile(path) {
  const file = resolve(path);
  let st;
  try { st = await stat(file); } catch { throw new CommandError(`${path}: no such file`); }
  if (!st.isFile()) throw new CommandError(`${path}: not a file`);
  if (st.size > LIMITS.packageBytes) throw new CommandError(`${path}: larger than ${LIMITS.packageBytes / 1024 / 1024} MB`);
  return readFile(file);
}

export async function cmdPkg(ctx, args) {
  const { out, config, flags } = ctx;
  const [sub, a1, a2] = args;
  try {
    if (flags['license-only'] && !(sub === 'trust' && a1 === 'add')) throw new CommandError('--license-only is only for: pkg trust add <id> <public key> --license-only');
    if (sub === 'keygen' && a1 && !a2) {
      if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(a1)) throw new CommandError('The key id: lowercase letters, digits, dot, hyphen and underscore');
      const file = resolve(flags.out ?? `${a1}.key`);
      const { publicKey, privateKey } = generateKeyPair();
      try { await writeFile(file, privateKey, { flag: 'wx', mode: 0o600 }); } catch (e) { throw new CommandError(e.code === 'EEXIST' ? `${file} already exists: it is not overwritten` : e.message); }
      out(`Private key written to ${file}. Keep it secret and back it up: it signs everything you ship. Do not put it in a repository.`);
      out(`Public key (give it to the servers that should accept your packages):\n${publicKey}`);
      out(`On a server: node setup.js pkg trust add ${a1} ${publicKey}`);
      return 0;
    }
    if (sub === 'build' && a1 && !a2) {
      if (!flags.key || !flags.signer) throw new CommandError('build needs --key <private key file> and --signer <key id>');
      let privateKey;
      try { privateKey = await readFile(resolve(flags.key), 'utf8'); } catch { throw new CommandError(`${flags.key}: cannot read the private key`); }
      const buf = await buildPackage({ dir: resolve(a1), privateKey, signer: flags.signer });
      const opened = openPackage(buf, { trusted: new Map([[flags.signer, derivePublic(privateKey)]]) }); // a self-check of what was just built
      const file = resolve(flags.out ?? `${opened.name}-${opened.version}.nbspkg`);
      if (!flags.force && await exists(file)) throw new CommandError(`${file} already exists (use --force to overwrite)`);
      await writeFile(file, buf);
      out(`Package ${basename(file)}: ${opened.name} ${opened.version}, ${opened.files.length} files, ${(buf.length / 1024).toFixed(1)} KB, signed by "${opened.signer}".`);
      out(`SHA-256: ${opened.sha256}`);
      if (opened.module.files) {
        // A warning, not an error: a forgotten migrations/ or i18n/ shows up here at once.
        const packed = new Set(opened.files.map((f) => f.path.split('/')[0]));
        const left = (await readdir(resolve(a1))).filter((n) => !n.startsWith('.') && !['node_modules', 'package.json', 'package-lock.json'].includes(n) && !packed.has(n)).sort();
        if (left.length) out(`Not packed: ${left.join(', ')}`);
      } else {
        out('Hint: module.json has no "files" list, so every file except dotfiles and node_modules was packed (tests, docs and tools too). '
          + 'List what to ship, for example "files": ["index.js", "lib", "i18n", "migrations", "views"] (module.json is always included; needs "core": ">=0.6.0 <1.0.0").');
      }
      return 0;
    }
    if (sub === 'build-core' && a1 && !a2) {
      if (!flags.key || !flags.signer) throw new CommandError('build-core needs --key <private key file> and --signer <key id>');
      let privateKey;
      try { privateKey = await readFile(resolve(flags.key), 'utf8'); } catch { throw new CommandError(`${flags.key}: cannot read the private key`); }
      const buf = await buildCorePackage({ dir: resolve(a1), privateKey, signer: flags.signer });
      const opened = openPackage(buf, { trusted: new Map([[flags.signer, derivePublic(privateKey)]]) }); // a self-check of what was just built
      const file = resolve(flags.out ?? `core-${opened.version}.nbspkg`);
      if (!flags.force && await exists(file)) throw new CommandError(`${file} already exists (use --force to overwrite)`);
      await writeFile(file, buf);
      out(`Core package ${basename(file)}: core ${opened.version}, ${opened.files.length} files, ${(buf.length / 1024).toFixed(1)} KB, signed by "${opened.signer}".`);
      out(`SHA-256: ${opened.sha256}`);
      return 0;
    }
    if (sub === 'verify' && a1 && !a2) {
      const buf = await readPackageFile(a1);
      const peek = peekManifest(buf);
      const isCore = peek?.kind === 'core';
      let pkg;
      try { pkg = openPackage(buf, { trusted: isCore ? await trustedFor(config.root, 'core') : await trustedForPackages(config.root) }); } catch (err) {
        const why = peek?.signer ? await roleProblem(config.root, peek.signer, isCore ? 'core' : 'module') : null;
        throw why ? new CommandError(`The package cannot be verified: ${why}`) : err;
      }
      out(`OK: ${pkg.kind === 'core' ? 'core package' : pkg.name} ${pkg.version}, ${pkg.files.length} files, signed by "${pkg.signer}" (${pkg.created || 'no date'}).`);
      out(`SHA-256: ${pkg.sha256}`);
      return 0;
    }
    if (sub === 'install' && a1 && !a2) {
      const buf = await readPackageFile(a1);
      const view = await previewPackage(ctx, buf, { force: !!flags.force });
      const { pkg } = view;
      out(`Package: ${pkg.name} ${pkg.version}, signed by "${pkg.signer}"${view.current ? `; installed now: ${view.current}` : ''}.`);
      if (view.action === 'same') { out('This exact package is already installed.'); return 0; }
      if (view.problems.length) throw new CommandError(`It cannot be installed:\n- ${view.problems.join('\n- ')}`);
      out(WARNING);
      if (!(await confirm(ctx, `${view.action === 'upgrade' ? 'Upgrade' : 'Install'} "${pkg.name}" ${pkg.version}?`))) { out('Cancelled.'); return 1; }
      const res = await installPackage(ctx, buf, { force: !!flags.force });
      out(`Module "${res.name}" ${res.version} ${res.status}. Restart the server.`);
      if (res.backup) out(`Database backup made before the change: ${res.backup}`);
      return 0;
    }
    if (sub === 'list' && !a1) {
      const lock = await readLock(config.root);
      const rows = Object.entries(lock.modules).filter(([, e]) => e.type === 'package');
      if (!rows.length) out('No modules were installed from packages.');
      for (const [name, e] of rows) out(`${name.padEnd(14)} ${e.version.padEnd(8)} signed by ${e.signer}  ${e.sha256.slice(0, 12)}`);
      return 0;
    }
    if (sub === 'trust') {
      const keys = await readTrust(config.root);
      if (a1 === 'list' && !a2) {
        if (!keys.size) out(`No trusted keys (${TRUST_FILE}): no package can be installed.`);
        const roles = await readTrustRoles(config.root);
        for (const [id, key] of keys) {
          const what = roles.license.has(id) && !roles.core.has(id) ? 'licenses only' : `modules${roles.core.has(id) ? ', core' : ''}${roles.license.has(id) ? ', licenses' : ''}`;
          out(`${id.padEnd(24)} ${key.slice(0, 24)}...  ${what}`);
        }
        return 0;
      }
      if (a1 === 'add' && a2 && args[3] && !args[4]) {
        if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(a2)) throw new CommandError('The key id: lowercase letters, digits, dot, hyphen and underscore');
        if (keys.has(a2)) throw new CommandError(`The key "${a2}" is already trusted (remove it first to replace it)`);
        publicKeyFromString(args[3]);
        if (flags['license-only']) {
          // One writeTrust call: the key and its role land in the file together, so the key never exists without the role
          // (between "add" and "allow license" it could sign module packages). It is never given the core role.
          out(`"${a2}" will be a LICENSE key: it signs licenses only and is refused for every package (modules and core). Such a key may be kept on the hub.`);
          if (!(await confirm(ctx, `Trust licenses signed by "${a2}"?`))) { out('Cancelled.'); return 1; }
          keys.set(a2, args[3]);
          const roles = await readTrustRoles(config.root);
          roles.license.add(a2);
          await writeTrust(config.root, keys, roles);
          out(`License key "${a2}" added to ${TRUST_FILE} (licenses only).`);
          return 0;
        }
        out('A trusted key lets its owner install code on this server. Add only keys you got from the vendor in a way you trust.');
        if (!(await confirm(ctx, `Trust packages signed by "${a2}"?`))) { out('Cancelled.'); return 1; }
        keys.set(a2, args[3]);
        await writeTrust(config.root, keys);
        out(`Key "${a2}" added to ${TRUST_FILE}.`);
        return 0;
      }
      if ((a1 === 'allow' || a1 === 'deny') && a2 && args[3] && !args[4]) {
        if (!keys.has(a2)) throw new CommandError(`No such key: ${a2}`);
        if (!TRUST_ROLES.includes(args[3])) throw new CommandError(`The role is one of: ${TRUST_ROLES.join(', ')}`);
        const roles = await readTrustRoles(config.root);
        if (a1 === 'allow') {
          out(args[3] === 'core' && roles.license.has(a2) && !roles.core.has(a2)
            ? `"${a2}" is a license key. Allowing it for core turns it into a key that can install code on this server (core and module packages). Never do this for a key kept on the hub.`
            : args[3] === 'core'
            ? 'A key allowed for "core" can replace the code of the whole server (with a backup and an automatic rollback). Allow only your own vendor key.'
            : 'A key allowed for "license" can issue licenses for every licensed module on this server. Unless it is also allowed for "core", it becomes a LICENSE KEY: it no longer signs any package (modules included), so it may live on the hub.');
          if (!(await confirm(ctx, `Allow "${a2}" to sign ${args[3] === 'core' ? 'core updates' : 'licenses'}?`))) { out('Cancelled.'); return 1; }
          roles[args[3]].add(a2);
        } else roles[args[3]].delete(a2);
        await writeTrust(config.root, keys, roles);
        out(`Key "${a2}": ${args[3]} ${a1 === 'allow' ? 'allowed' : 'no longer allowed'}.`);
        return 0;
      }
      if (a1 === 'remove' && a2 && !args[3]) {
        if (!keys.delete(a2)) throw new CommandError(`No such key: ${a2}`);
        await writeTrust(config.root, keys);
        out(`Key "${a2}" removed. Modules already installed keep working; new packages from it are refused.`);
        return 0;
      }
    }
  } catch (err) {
    throw asCommandError(err);
  }
  throw new CommandError(PKG_HELP);
}

function derivePublic(privatePem) {
  try { return createPublicKey(createPrivateKey(privatePem)).export({ type: 'spki', format: 'der' }).toString('base64url'); } catch { throw new CommandError('The private key cannot be used (an Ed25519 key in PEM format is expected)'); }
}
