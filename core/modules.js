// Module loader: manifests, dependencies, order, migrations, route registration.
// A module that fails to load is skipped (with a log entry), together with the modules that depend on it.
// A core migration error is not handled here: it stops the server earlier.
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServiceRegistry, SERVICE_NAME_RE } from './services.js';
import { satisfies, validateRange, parseVersion, coreRelease } from './semver.js';
import { runMigrations } from './db/migrate.js';

const NAME_RE = /^[a-z][a-z0-9-]*$/;
const NPM_NAME_RE = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
// npm package versions: only ranges like ^1.2.3, >=1 <2, 1.x. Sources (git, URL, file:, aliases) are forbidden.
// A digit or * is required: "latest" and "next" are floating versions.
const NPM_RANGE_RE = /^(?=.*[0-9*])[0-9A-Za-z.^~<>=*|\s-]{1,100}$/;
const KEYS = new Set(['name', 'version', 'core', 'db', 'requires', 'optional', 'provides', 'files', 'npm', 'entry', 'setup', 'commands', 'license']);
const MAX_PROVIDES = 50;
const MAX_FILES = 100;
// "files" entries follow the path rules of a package (checkPackagePath in pkg.js): same segment characters, no leading dot, depth <= 10.
const FILES_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const FILES_RESERVED_RE = /^(?:con|prn|aux|nul|com\d|lpt\d)$/i;
const FILES_MAX_DEPTH = 10;
const MAX_MANIFEST_BYTES = 100 * 1024;
const REGISTER_TIMEOUT_MS = 30_000; // how long we wait for one module to load (import and register)

export class ManifestError extends Error {
  constructor(problems) {
    super('Module manifest: ' + problems.join('; '));
    this.name = 'ManifestError';
    this.problems = problems;
  }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A path inside the module folder: relative, without "..", without a drive and without backslashes. */
function isSafeModulePath(p) {
  if (typeof p !== 'string' || !p || p.length > 200 || isAbsolute(p) || /[\\:\0]/.test(p)) return false;
  const parts = p.split('/');
  return parts.every((s) => s && s !== '.' && s !== '..') && /\.m?js$/.test(p);
}

/** Why a "files" entry is not allowed, or null. */
function filesPathProblem(p) {
  if (typeof p !== 'string' || !p) return 'a non-empty string is expected';
  if (p.length > 200) return 'the path is too long';
  if (p.includes('\\')) return 'use forward slashes';
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) return 'the path must be relative to the module folder';
  const parts = p.split('/');
  if (parts.length > FILES_MAX_DEPTH) return `the path is deeper than ${FILES_MAX_DEPTH} levels`;
  for (const seg of parts) {
    if (!seg) return 'empty segment (no leading, trailing or double slash)';
    if (seg === '.' || seg === '..') return 'no "." or ".." segments';
    if (seg.startsWith('.')) return 'no segment may start with a dot (dotfiles are never packed)';
    if (!FILES_SEGMENT_RE.test(seg) || seg.endsWith('.')) return 'a segment may have only Latin letters, digits, dot, hyphen and underscore';
    if (FILES_RESERVED_RE.test(seg.split('.')[0])) return `"${seg}" is a reserved name in Windows`;
    if (seg === 'node_modules') return 'node_modules is never packed (npm packages are installed from module.json)';
  }
  if (parts.length === 1 && (p === 'package.json' || p === 'package-lock.json')) return `${p} is never packed (npm packages are listed in module.json)`;
  return null;
}

/** Checks the contents of module.json and returns a normalized (frozen) manifest. */
export function validateManifest(raw, folder) {
  if (!isPlainObject(raw)) throw new ManifestError(['module.json must be an object']);
  const problems = [];
  for (const key of Object.keys(raw)) if (!KEYS.has(key)) problems.push(`unknown field "${key}"`);

  if (typeof raw.name !== 'string' || !NAME_RE.test(raw.name)) problems.push('name: lowercase Latin letters and hyphens');
  else if (raw.name !== folder) problems.push(`name "${raw.name}" does not match the folder "${folder}"`);
  else if (/^(?:con|prn|aux|nul|com\d|lpt\d)$/.test(raw.name)) problems.push(`name "${raw.name}": the name is reserved in Windows`);

  try { parseVersion(raw.version); } catch (e) { problems.push(`version: ${e.message}`); }
  try { validateRange(raw.core); } catch (e) { problems.push(`core: ${e.message}`); }

  const db = raw.db ?? ['sqlite'];
  if (!Array.isArray(db) || !db.length || db.some((d) => d !== 'sqlite' && d !== 'pg') || new Set(db).size !== db.length) {
    problems.push('db: an array of "sqlite" and/or "pg"');
  }

  const requires = raw.requires ?? {};
  const optional = raw.optional ?? {};
  for (const [field, deps] of [['requires', requires], ['optional', optional]]) {
    if (!isPlainObject(deps)) { problems.push(`${field}: an object "module: range"`); continue; }
    for (const [dep, range] of Object.entries(deps)) {
      if (!NAME_RE.test(dep)) problems.push(`${field}: bad name "${dep}"`);
      else if (dep === raw.name) problems.push(`${field}: a module cannot list itself`);
      try { validateRange(range); } catch (e) { problems.push(`${field}.${dep}: ${e.message}`); }
    }
  }
  if (isPlainObject(requires) && isPlainObject(optional)) {
    for (const dep of Object.keys(optional)) if (Object.hasOwn(requires, dep)) problems.push(`optional.${dep}: already in "requires" (a module is either required or optional)`);
  }

  // provides: the services the module offers with app.provide(). Absent = not declared (deprecated, see core/services.js).
  if (raw.provides !== undefined) {
    if (!Array.isArray(raw.provides)) problems.push('provides: an array of service names');
    else if (raw.name === 'core') problems.push('provides: the name "core" is reserved for core services; a module named core cannot provide any');
    else {
      if (raw.provides.length > MAX_PROVIDES) problems.push(`provides: at most ${MAX_PROVIDES} names`);
      const seen = new Set();
      for (const svc of raw.provides.slice(0, MAX_PROVIDES)) {
        const shown = JSON.stringify(typeof svc === 'string' ? svc.slice(0, 50) : svc);
        if (typeof svc !== 'string' || svc.length > 100 || !SERVICE_NAME_RE.test(svc)) problems.push(`provides: bad service name ${shown}: dotted lowercase words, like "files.storage"`);
        else if (svc !== raw.name && !svc.startsWith(`${raw.name}.`)) problems.push(`provides: "${svc}" must be "${raw.name}" or start with "${raw.name}."`);
        else if (seen.has(svc)) problems.push(`provides: "${svc}" is listed twice`);
        else seen.add(svc);
      }
    }
  }

  // files: what a signed package of the module ships (see buildPackage in pkg.js). Only packages use it: "setup.js add" (git) ignores it.
  if (raw.files !== undefined) {
    if (!Array.isArray(raw.files)) problems.push('files: an array of relative paths (files or folders)');
    else {
      if (raw.files.length > MAX_FILES) problems.push(`files: at most ${MAX_FILES} entries`);
      const seen = new Set();
      for (const p of raw.files.slice(0, MAX_FILES)) {
        const why = filesPathProblem(p);
        const shown = JSON.stringify(typeof p === 'string' ? p.slice(0, 50) : p);
        if (why) problems.push(`files: ${shown}: ${why}`);
        else if (seen.has(p.toLowerCase())) problems.push(`files: ${shown} is listed twice (paths differing only by letter case are the same file on Windows)`);
        else seen.add(p.toLowerCase());
      }
    }
  }

  const npm = raw.npm ?? {};
  if (!isPlainObject(npm)) problems.push('npm: an object "package: range"');
  else {
    for (const [pkg, range] of Object.entries(npm)) {
      if (!NPM_NAME_RE.test(pkg) || pkg.length > 214) problems.push(`npm: bad package name "${pkg.slice(0, 50)}"`);
      if (typeof range !== 'string' || !NPM_RANGE_RE.test(range) || range.trim().startsWith('-')) {
        problems.push(`npm.${pkg.slice(0, 50)}: only a version range is allowed (not git, not a URL, not file:)`);
      }
    }
  }

  if (raw.license !== undefined && typeof raw.license !== 'boolean') problems.push('license: true or false (does the module need a license)');
  const entry = raw.entry ?? 'index.js';
  if (!isSafeModulePath(entry)) problems.push('entry: a relative path to a .js file inside the module folder');
  if (raw.setup !== undefined && !isSafeModulePath(raw.setup)) problems.push('setup: a relative path to a .js file inside the module folder');

  const commands = raw.commands ?? {};
  if (!isPlainObject(commands)) problems.push('commands: an object "command: path"');
  else {
    for (const [cmd, path] of Object.entries(commands)) {
      if (!NAME_RE.test(cmd)) problems.push(`commands: bad name "${cmd}"`);
      if (!isSafeModulePath(path)) problems.push(`commands.${cmd}: a relative path to a .js file inside the module folder`);
    }
  }

  if (problems.length) throw new ManifestError(problems);
  return Object.freeze({
    name: raw.name,
    version: raw.version,
    core: raw.core,
    db: Object.freeze([...db]),
    requires: Object.freeze({ ...requires }),
    optional: Object.freeze({ ...optional }),
    provides: Array.isArray(raw.provides) ? Object.freeze([...raw.provides]) : undefined, // undefined = not declared
    files: Array.isArray(raw.files) ? Object.freeze([...raw.files]) : undefined, // undefined = a package ships everything except dotfiles and node_modules
    npm: Object.freeze({ ...npm }),
    entry,
    setup: raw.setup,
    commands: Object.freeze({ ...commands }),
    license: raw.license === true,
  });
}

/**
 * Reads the manifests of all modules in a folder. Returns { manifests: Map(name -> {manifest, dir}), errors: [{name, reason}] }.
 * Folders with invalid names or a bad manifest go to errors; the rest keep loading.
 */
/**
 * Reads and parses <dir>/module.json (size limit, BOM, clear messages). Returns the raw object, not yet validated.
 * missing / invalid: message overrides for callers that read a manifest from somewhere other than modules/.
 */
export async function readManifestJson(dir, { missing = 'module.json file is missing', invalid = (e) => `invalid JSON: ${e.message}` } = {}) {
  const file = join(dir, 'module.json');
  try {
    if ((await stat(file)).size > MAX_MANIFEST_BYTES) throw new ManifestError(['module.json is too large']);
    return JSON.parse((await readFile(file, 'utf8')).replace(/^﻿/, ''));
  } catch (e) {
    throw e instanceof ManifestError ? e : new ManifestError([e.code === 'ENOENT' ? missing : invalid(e)]);
  }
}

/** Map name -> enabled (boolean) from the modules table; a module that has no row is absent from the map. */
export async function readEnabledFlags(sqlite) {
  return new Map((await sqlite.all('SELECT name, enabled FROM modules')).map((r) => [r.name, Number(r.enabled) === 1]));
}

export async function readManifests(modulesDir) {
  const manifests = new Map();
  const errors = [];
  let entries;
  try {
    entries = await readdir(modulesDir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return { manifests, errors };
    throw err;
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const name = entry.name;
    if (!NAME_RE.test(name)) { errors.push({ name, reason: 'invalid module folder name' }); continue; }
    const dir = join(modulesDir, name);
    try {
      const raw = await readManifestJson(dir);
      manifests.set(name, { manifest: validateManifest(raw, name), dir });
    } catch (err) {
      errors.push({ name, reason: err instanceof ManifestError ? err.message : String(err.message ?? err) });
    }
  }
  return { manifests, errors };
}

/** Adds the discovered modules to the modules table (enabled by default) and updates the version. */
async function syncModulesTable(sqlite, manifests) {
  await sqlite.tx(async (tx) => {
    const rows = new Map((await tx.all('SELECT name, version FROM modules')).map((r) => [r.name, r.version]));
    const now = Date.now();
    for (const { manifest } of manifests.values()) {
      if (!rows.has(manifest.name)) {
        await tx.run('INSERT INTO modules (name, enabled, version, updated_at) VALUES (?, 1, ?, ?)', [manifest.name, manifest.version, now]);
      } else if (rows.get(manifest.name) !== manifest.version) {
        await tx.run('UPDATE modules SET version = ?, updated_at = ? WHERE name = ?', [manifest.version, now, manifest.name]);
      }
    }
  });
}

/** Kahn-style layers: dependencies before dependents, alphabetical on ties. Returns { order, cyclic } (cyclic: what is left over). */
function layeredSort(names, depsOf) {
  const pending = new Set(names);
  const order = [];
  while (pending.size) {
    const ready = [...pending].filter((n) => depsOf(n).every((d) => !pending.has(d))).sort();
    if (!ready.length) return { order, cyclic: [...pending].sort() };
    for (const n of ready) { order.push(n); pending.delete(n); }
  }
  return { order, cyclic: [] };
}

/**
 * Load order: dependencies before dependents, alphabetical on ties.
 * requiresOf(name) and optionalOf(name) return objects "module: range"; only their keys are used here (the caller
 * leaves out optional providers it already treats as absent: not installed, disabled, version does not fit).
 * Returns { order, cyclic, dropped }:
 *  - cyclic: modules in a cycle made only of `requires`, and those that require them (they cannot be loaded);
 *  - dropped: [{ consumer, provider, cycle }], the optional edges that lie on a cycle (the provider can reach the consumer
 *    through requires or optional edges; cycle is the path, e.g. [a, b, a]). Such an edge never orders anything: the consumer treats the provider as absent.
 *    Every optional edge on a cycle is dropped, not just one of them, so the result does not depend on the names' order.
 * An optional edge to a module that is cyclic is ignored (that module is not loaded at all).
 */
export function sortByDependencies(names, requiresOf, optionalOf = () => ({})) {
  const inSet = new Set(names);
  const hard = (n) => Object.keys(requiresOf(n)).filter((d) => inSet.has(d));
  const first = layeredSort(names, hard);
  const cyclic = first.cyclic;
  const alive = new Set(first.order);
  const optEdges = (n) => (alive.has(n) ? Object.keys(optionalOf(n)).filter((d) => alive.has(d) && d !== n) : []);
  const edges = (n) => [...hard(n), ...optEdges(n)];

  // The shortest path from -> target along the dependency edges, or null.
  const pathTo = (from, target) => {
    const prev = new Map([[from, null]]);
    const queue = [from];
    for (let i = 0; i < queue.length; i++) {
      const n = queue[i];
      if (n === target) {
        const path = [];
        for (let x = n; x !== null; x = prev.get(x)) path.unshift(x);
        return path;
      }
      for (const d of edges(n).sort()) if (!prev.has(d)) { prev.set(d, n); queue.push(d); }
    }
    return null;
  };
  const dropped = [];
  const droppedKey = new Set();
  for (const consumer of [...alive].sort()) {
    for (const provider of optEdges(consumer).sort()) {
      const path = pathTo(provider, consumer);
      if (path) { dropped.push({ consumer, provider, cycle: [consumer, ...path] }); droppedKey.add(`${consumer}|${provider}`); }
    }
  }
  const kept = (n) => [...hard(n), ...optEdges(n).filter((d) => !droppedKey.has(`${n}|${d}`))];
  const { order } = layeredSort([...alive], kept);
  return { order, cyclic, dropped };
}

const registries = new WeakMap(); // app -> service registry (hidden from modules, which only get their own view)

/**
 * Loads modules. app: the core object (router, db, log, ...), coreVersion: the core version.
 * For each module: checks, migrations, register(app) with a temporary route list, and commit.
 * register() and commit() run in one try with a timeout: any error or hang skips the module.
 * The module gets an app whose router has no commit, and setUserLoader and onShutdown are deferred
 * and applied to the real app only after a successful load; services given with provide() are
 * pending in the same way (see core/services.js). Subscriptions to app.events cannot
 * be rolled back: a module must make them at the end of register(), when failures are no longer possible.
 * The result fills app.modules (the same object): { loaded: [names], skipped: [{name, reason}], dropped: optional edges that close a cycle (see sortByDependencies), manifests }.
 */
export async function loadModules(app, { dir, coreVersion, registerTimeout = REGISTER_TIMEOUT_MS }) {
  const { log } = app;
  coreVersion = coreRelease(coreVersion); // "0.2.0-beta" is compared as 0.2.0; garbage fails here with a clear message
  const sqlite = app.db?.sqlite;
  if (!sqlite) throw new Error('loadModules: a SQLite database is required (app.db.sqlite)');

  const { manifests, errors } = await readManifests(dir);
  const skipped = errors.map((e) => ({ ...e }));
  for (const e of errors) log.error(`Module "${e.name}" skipped: ${e.reason}`);

  await syncModulesTable(sqlite, manifests);
  const enabled = await readEnabledFlags(sqlite);

  const candidates = [];
  for (const name of manifests.keys()) {
    if (enabled.get(name)) candidates.push(name);
    else { log.info(`Module "${name}" is disabled`); skipped.push({ name, reason: 'disabled' }); }
  }

  // Optional providers a consumer can use: installed, enabled, version fits. The others count as absent (no ordering edge).
  const candidateSet = new Set(candidates);
  const optionalOf = (n) => Object.fromEntries(Object.entries(manifests.get(n).manifest.optional)
    .filter(([dep, range]) => candidateSet.has(dep) && satisfies(manifests.get(dep).manifest.version, range)));
  const { order, cyclic, dropped } = sortByDependencies(candidates, (n) => manifests.get(n).manifest.requires, optionalOf);
  const droppedFor = (consumer) => new Map(dropped.filter((d) => d.consumer === consumer).map((d) => [d.provider, d]));
  for (const name of cyclic) {
    skipped.push({ name, reason: 'circular dependency' });
    log.error(`Module "${name}" skipped: circular dependency (${cyclic.join(', ')})`);
  }

  if (!registries.has(app)) registries.set(app, createServiceRegistry());
  const registry = registries.get(app);

  const loaded = [];
  const skip = (name, reason) => {
    skipped.push({ name, reason });
    log.error(`Module "${name}" skipped: ${reason}`);
  };

  for (const name of order) {
    const { manifest, dir: moduleDir } = manifests.get(name);

    if (!satisfies(coreVersion, manifest.core)) { skip(name, `requires core ${manifest.core}, but the version is ${coreVersion}`); continue; }

    const missing = Object.entries(manifest.requires).find(([dep, range]) => {
      const depManifest = manifests.get(dep)?.manifest;
      return !loaded.includes(dep) || !satisfies(depManifest.version, range);
    });
    if (missing) {
      const [dep, range] = missing;
      const info = manifests.get(dep);
      const why = !info ? 'not installed' : !loaded.includes(dep) ? 'not loaded (disabled or skipped)' : `version ${info.manifest.version} does not fit`;
      skip(name, `requires "${dep}" ${range}: ${why}`);
      continue;
    }

    // Optional providers: usable = a name that stays false below means "absent for this consumer" (service() gives undefined).
    const cycleDrops = droppedFor(name);
    const optionalUsable = {};
    for (const [dep, range] of Object.entries(manifest.optional)) {
      const info = manifests.get(dep);
      optionalUsable[dep] = false;
      if (!info || !candidateSet.has(dep)) continue; // not installed or disabled: absent, nothing to say
      if (!satisfies(info.manifest.version, range)) {
        log.warn(`Module "${name}": optional module "${dep}" ${info.manifest.version} does not fit ${range}; it is treated as absent for "${name}"`);
      } else if (cycleDrops.has(dep)) {
        log.warn(`Module "${name}": optional module "${dep}" is ignored because it closes a dependency cycle (${cycleDrops.get(dep).cycle.join(' -> ')}); `
          + `use a consumer-owned slot instead: "${name}" provides a registration function (for example ${name}.addLink) that "${dep}" calls`);
      } else optionalUsable[dep] = true;
    }

    const useSqlite = manifest.db.includes('sqlite');
    const usePg = manifest.db.includes('pg');
    if (usePg && !useSqlite && !app.db.pg) { skip(name, 'requires Postgres, which is not connected'); continue; }

    try {
      if (useSqlite) await runMigrations(sqlite, { module: name, dir: join(moduleDir, 'migrations', 'sqlite') });
      if (usePg && app.db.pg) await runMigrations(app.db.pg, { module: name, dir: join(moduleDir, 'migrations', 'pg') });

      const entryPath = join(moduleDir, manifest.entry);
      const scoped = app.router.scoped(name);
      const services = registry.scoped(name, manifest.requires, optionalUsable, {
        provides: manifest.provides,
        declaredBy: (owner) => manifests.get(owner)?.manifest.provides,
        warn: (message) => log.warn(message),
      });
      let settled = false; // register() completed successfully
      let abandoned = false; // loading failed or did not finish in time
      const deferred = [];
      const later = (fn) => (...args) => {
        if (abandoned) throw new Error(`Module "${name}" is not loaded: the call is not allowed`);
        if (settled) return fn(...args);
        deferred.push(() => fn(...args));
      };
      const moduleApp = Object.create(app, {
        router: { value: scoped.router, enumerable: true },
        moduleName: { value: name, enumerable: true },
        setUserLoader: { value: later(app.setUserLoader), enumerable: true },
        onShutdown: { value: later(app.onShutdown), enumerable: true },
        provide: { value: services.provide, enumerable: true },
        service: { value: services.service, enumerable: true },
      });
      let timer;
      try {
        await Promise.race([
          (async () => {
            const imported = await import(pathToFileURL(entryPath).href);
            if (typeof imported.default !== 'function') throw new Error(`${manifest.entry}: no export default function register(app)`);
            await imported.default(moduleApp);
            const unprovided = services.unprovided();
            if (unprovided.length) log.warn(`Module "${name}" declares in "provides" but did not provide: ${unprovided.join(', ')}; its consumers see these services as absent`);
            scoped.commit();
            services.commit();
          })(),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`register() did not finish within ${registerTimeout / 1000} s`)), registerTimeout);
          }),
        ]);
        settled = true;
        for (const effect of deferred) effect();
      } catch (err) {
        abandoned = true;
        scoped.abandon();
        services.abandon();
        throw err;
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      skip(name, err?.message ?? String(err));
      if (err?.stack) log.debug(`Module "${name}": ${err.stack}`);
      continue;
    }
    loaded.push(name);
    log.info(`Module "${name}" ${manifest.version} loaded`);
  }

  app.modules ??= {};
  Object.assign(app.modules, { loaded, skipped, dropped, manifests: new Map([...manifests].map(([n, v]) => [n, v.manifest])) });
  return app.modules;
}

/**
 * Enables or disables a module in the modules table (takes effect after a restart).
 * You cannot disable a module that other enabled modules depend on,
 * or enable a module whose dependencies are missing or disabled.
 */
export async function setModuleEnabled(sqlite, manifests, name, enabled) {
  if (!manifests.has(name)) throw new Error(`Module "${name}" is not installed`);
  await sqlite.tx(async (tx) => {
    const state = new Map((await tx.all('SELECT name, enabled FROM modules')).map((r) => [r.name, Number(r.enabled) === 1]));
    const isOn = (n) => state.get(n) !== false; // no record = will be enabled by default
    if (enabled) {
      const off = Object.keys(manifests.get(name).requires).filter((d) => !manifests.has(d) || !isOn(d));
      if (off.length) throw new Error(`Enable the dependencies first: ${off.join(', ')}`);
    } else {
      const users = [...manifests.values()].filter((m) => m.name !== name && isOn(m.name) && name in m.requires).map((m) => m.name);
      if (users.length) throw new Error(`Cannot disable "${name}": ${users.join(', ')} depend on it`);
    }
    await tx.run(
      `INSERT INTO modules (name, enabled, version, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
      [name, enabled ? 1 : 0, manifests.get(name).version, Date.now()],
    );
  });
}
