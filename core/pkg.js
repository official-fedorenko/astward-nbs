// Signed module packages (.nbspkg): the way to ship a module to a server without git and without the network.
//
// File layout:
//   "NBSPKG1\n"            8 bytes, magic
//   manifest length        uint32, big endian (at most MAX_MANIFEST bytes)
//   manifest               UTF-8 JSON: { format, kind, name, version, created, signer, files: [{ path, size, sha256 }] }
//   signature              64 bytes, Ed25519 over "nbspkg1\0" + manifest bytes (exactly as stored)
//   payload                gzip of the file contents, concatenated in the order of manifest.files
//
// kind is "module" (a module folder, name = the module) or "core" (the template's own code, name "core"; see coreFilesAllowed).
// The signature covers the manifest; the manifest lists the SHA-256 of every file, so the whole package is covered.
// Nothing is trusted before the signature is checked against a key listed in trust.json. A package is data: opening it
// never executes anything, and installing it only writes files that passed the checks below.
import { readFile, writeFile, readdir, lstat, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createHash, createPublicKey, createPrivateKey, generateKeyPairSync, sign, verify, randomBytes } from 'node:crypto';
import { validateManifest, readManifestJson } from './modules.js';

export const MAGIC = Buffer.from('NBSPKG1\n', 'latin1');
export const TRUST_FILE = 'trust.json';
export const FORMAT = 1;
export const LIMITS = Object.freeze({ manifestBytes: 512 * 1024, packageBytes: 64 * 1024 * 1024, totalBytes: 128 * 1024 * 1024, fileBytes: 16 * 1024 * 1024, files: 2000, depth: 10 });
const SIGN_PREFIX = Buffer.from('nbspkg1\0', 'latin1');
const SIG_LEN = 64;
const SIGNER_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/; // no leading dot
const WIN_RESERVED = /^(?:con|prn|aux|nul|com\d|lpt\d)$/i;
const SHA_RE = /^[0-9a-f]{64}$/;
const MANIFEST_KEYS = new Set(['format', 'kind', 'name', 'version', 'created', 'signer', 'files']);
// Never packed: version control, installed dependencies (npm install runs on the target), the generated package.json.
const SKIP = new Set(['node_modules', 'package.json', 'package-lock.json']);

export class PackageError extends Error {
  constructor(message) { super(message); this.name = 'PackageError'; }
}
const fail = (message) => { throw new PackageError(message); };
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// --- paths -------------------------------------------------------------------------------------------

/** Checks a path inside the package (forward slashes, no leading dot, no reserved Windows names, limited depth). */
export function checkPackagePath(path) {
  if (typeof path !== 'string' || !path || path.length > 200) fail('a file path is missing or too long');
  const parts = path.split('/');
  if (parts.length > LIMITS.depth) fail(`${path}: the path is deeper than ${LIMITS.depth} levels`);
  for (const seg of parts) {
    if (!SEGMENT_RE.test(seg) || seg.endsWith('.') || WIN_RESERVED.test(seg.split('.')[0])) {
      fail(`${path}: the file name is not allowed (Latin letters, digits, dot, hyphen and underscore; no leading dot, no reserved names)`);
    }
  }
}

// --- keys --------------------------------------------------------------------------------------------

/** A new Ed25519 pair: { publicKey: base64url SPKI, privateKey: PKCS8 PEM }. The private key never leaves the vendor. */
export function generateKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

/** base64url SPKI -> KeyObject; only Ed25519 keys are accepted. */
export function publicKeyFromString(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]{40,200}$/.test(text)) fail('the public key must be a base64url string (as printed by "pkg keygen")');
  let key;
  try { key = createPublicKey({ key: Buffer.from(text, 'base64url'), format: 'der', type: 'spki' }); } catch { return fail('the public key cannot be read'); }
  if (key.asymmetricKeyType !== 'ed25519') fail('only Ed25519 keys are supported');
  return key;
}

/**
 * trust.json: { "keys": { "<id>": "<public key>" }, "roles": { "core": ["<id>"], "license": ["<id>"] } }.
 * Three kinds of key:
 *   - no role: a package key, signs MODULE packages only;
 *   - in roles.core: also signs CORE packages (replaces the whole server);
 *   - in roles.license and NOT in roles.core: a LICENSE key, signs licenses only and never any package. Such a key may live on
 *     an online hub to issue licenses: stolen, it can change licenses but cannot install code.
 * A key in both roles signs everything. Missing file: no keys.
 */
export const TRUST_ROLES = Object.freeze(['core', 'license']);

async function readTrustFile(root) {
  let text;
  try { text = await readFile(join(root, TRUST_FILE), 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return { keys: new Map(), roles: Object.fromEntries(TRUST_ROLES.map((r) => [r, new Set()])) };
    throw e;
  }
  let data;
  try { data = JSON.parse(text.replace(/^﻿/, '')); } catch (e) { throw new PackageError(`${TRUST_FILE}: invalid JSON (${e.message})`); }
  if (!isObject(data) || !isObject(data.keys)) throw new PackageError(`${TRUST_FILE}: an object { "keys": { "<id>": "<public key>" } } was expected`);
  const out = new Map();
  for (const [id, key] of Object.entries(data.keys)) {
    if (!SIGNER_RE.test(id)) throw new PackageError(`${TRUST_FILE}: bad key id "${id.slice(0, 40)}"`);
    publicKeyFromString(key);
    out.set(id, key);
  }
  const roles = {};
  if (data.roles !== undefined && !isObject(data.roles)) throw new PackageError(`${TRUST_FILE}: "roles" must be an object { "core": [ids], "license": [ids] }`);
  for (const role of TRUST_ROLES) {
    const ids = data.roles?.[role] ?? [];
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !out.has(id))) throw new PackageError(`${TRUST_FILE}: roles.${role} must list ids of keys in "keys"`);
    roles[role] = new Set(ids);
  }
  return { keys: out, roles };
}

/** All trusted keys: Map(id -> public key), for listing. To verify a package use trustedForPackages() or trustedFor(). */
export async function readTrust(root) {
  return (await readTrustFile(root)).keys;
}

const licenseOnly = (roles, id) => roles.license.has(id) && !roles.core.has(id);

/** The keys that may sign MODULE packages: every key except license-only ones. */
export async function trustedForPackages(root) {
  const { keys, roles } = await readTrustFile(root);
  return new Map([...keys].filter(([id]) => !licenseOnly(roles, id)));
}

/** { core: Set(ids), license: Set(ids) } */
export async function readTrustRoles(root) {
  return (await readTrustFile(root)).roles;
}

/** The keys that may sign for a role ("core" or "license"): Map(id -> public key). */
export async function trustedFor(root, role) {
  if (!TRUST_ROLES.includes(role) && role !== 'module') throw new Error(`unknown trust role "${role}"`);
  if (role === 'module') return trustedForPackages(root);
  const { keys, roles } = await readTrustFile(root);
  return new Map([...keys].filter(([id]) => roles[role].has(id)));
}

/** A clear refusal when a signer is trusted for modules but not for this role; null when the role is granted or the key unknown. */
export async function roleProblem(root, signer, role) {
  const { keys, roles } = await readTrustFile(root);
  if (!keys.has(signer)) return null;
  if (role === 'module' || (role === 'core' && licenseOnly(roles, signer))) {
    return licenseOnly(roles, signer) ? `the key "${signer}" is a license key: it signs licenses only, never packages` : null;
  }
  if (roles[role].has(signer)) return null;
  return `the key "${signer}" is trusted for modules but not allowed to sign ${role === 'core' ? 'core updates' : 'licenses'} (allow it on the server with: node setup.js pkg trust allow ${signer} ${role})`;
}

export async function writeTrust(root, keys, roles) {
  const file = join(root, TRUST_FILE);
  const tmp = `${file}.tmp-${process.pid}`;
  roles ??= await readTrustRoles(root); // keep the roles when only keys change (a broken trust.json stops here, it never wipes them)
  const obj = { keys: Object.fromEntries([...keys].sort(([a], [b]) => (a < b ? -1 : 1))) };
  const kept = Object.fromEntries(TRUST_ROLES.map((r) => [r, [...(roles[r] ?? [])].filter((id) => keys.has(id)).sort()]).filter(([, ids]) => ids.length));
  if (Object.keys(kept).length) obj.roles = kept;
  try {
    await writeFile(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

// --- building ----------------------------------------------------------------------------------------

/**
 * The files of a folder to pack. Without `only` everything except dotfiles, node_modules and the root package.json files.
 * With `only` (the "files" list of module.json): just those paths (files or folders, relative to dir), each of which must exist;
 * the same rules (dotfiles, node_modules, symlinks, size limits) apply inside the listed folders.
 */
async function collectFiles(dir, only) {
  const out = [];
  const seen = new Set();
  let total = 0;
  function addFile(rel, abs, st) {
    checkPackagePath(rel);
    if (out.some((f) => f.path === rel)) return; // listed twice through overlapping entries ("lib" and "lib/a.js")
    if (seen.has(rel.toLowerCase())) fail(`${rel}: another file differs from it only by letter case`);
    seen.add(rel.toLowerCase());
    if (st.size > LIMITS.fileBytes) fail(`${rel}: the file is larger than ${LIMITS.fileBytes / 1024 / 1024} MB`);
    total += st.size;
    if (total > LIMITS.totalBytes) fail('the module is too large');
    if (out.length + 1 > LIMITS.files) fail(`the module has more than ${LIMITS.files} files`);
    out.push({ path: rel, abs });
  }
  async function walk(abs, rel, depth) {
    for (const name of (await readdir(abs)).sort()) {
      if (name.startsWith('.') || (depth === 1 && SKIP.has(name)) || (name === 'node_modules')) continue;
      const childRel = rel ? `${rel}/${name}` : name;
      const childAbs = join(abs, name);
      checkPackagePath(childRel);
      const st = await lstat(childAbs);
      if (st.isSymbolicLink()) fail(`${childRel}: symbolic links cannot be packed`);
      if (st.isDirectory()) { await walk(childAbs, childRel, depth + 1); continue; }
      if (!st.isFile()) fail(`${childRel}: only regular files can be packed`);
      addFile(childRel, childAbs, st);
    }
  }
  if (!only) { await walk(dir, '', 1); return out; }

  // Overlapping entries ("lib" and "lib/a.js") pack a file once; the order of the list does not matter.
  const roots = [...new Set(['module.json', ...only])].sort();
  for (const root of roots) {
    let abs = dir;
    let rel = '';
    for (const seg of root.split('/')) {
      // an exact-name lookup, so that "Lib" does not quietly match "lib" on a case-insensitive disk
      if (!(await readdir(abs)).includes(seg)) fail(`files: "${root}" does not exist in the module folder`);
      abs = join(abs, seg);
      rel = rel ? `${rel}/${seg}` : seg;
      const st = await lstat(abs);
      if (st.isSymbolicLink()) fail(`${rel}: symbolic links cannot be packed`);
      if (rel === root) {
        if (st.isDirectory()) await walk(abs, rel, root.split('/').length + 1);
        else if (st.isFile()) addFile(rel, abs, st);
        else fail(`${rel}: only regular files can be packed`);
      } else if (!st.isDirectory()) fail(`files: "${root}" does not exist in the module folder (${rel} is a file)`);
    }
  }
  return out;
}

/** Does the whitelist cover a path (a listed file, or a file inside a listed folder)? module.json is always covered. */
const listed = (only, path) => path === 'module.json' || only.some((p) => path === p || path.startsWith(`${p}/`));

/** Packs a module folder (it must contain a valid module.json) and signs it. Returns the package as a Buffer. */
export async function buildPackage({ dir, privateKey, signer, created = new Date().toISOString() }) {
  if (!SIGNER_RE.test(signer ?? '')) fail('signer: a key id of lowercase letters, digits, dot, hyphen and underscore');
  let raw;
  try { raw = await readManifestJson(dir, { missing: `${dir}: module.json is missing`, invalid: (e) => `module.json: ${e.message}` }); } catch (e) { return fail(e.message); }
  let module;
  try { module = validateManifest(raw, isObject(raw) ? raw.name : undefined); } catch (e) { return fail(e.message); }
  if (module.files) {
    // Entry points must be shipped; otherwise the package installs but the module cannot start.
    const needed = [['entry', module.entry], ...(module.setup ? [['setup', module.setup]] : []), ...Object.entries(module.commands).map(([cmd, p]) => [`commands.${cmd}`, p])];
    for (const [what, path] of needed) {
      if (!listed(module.files, path)) fail(`module.json: ${what} "${path}" is not covered by "files" (list the file or its folder)`);
    }
  }
  const found = await collectFiles(dir, module.files);
  if (!found.some((f) => f.path === 'module.json')) fail('module.json is missing');
  const files = [];
  const chunks = [];
  for (const f of found) {
    const data = await readFile(f.abs);
    files.push({ path: f.path, size: data.length, sha256: sha256(data) });
    chunks.push(data);
  }
  const manifest = Buffer.from(JSON.stringify({ format: FORMAT, kind: 'module', name: module.name, version: module.version, created, signer, files }), 'utf8');
  if (manifest.length > LIMITS.manifestBytes) fail('the package manifest is too large');
  let signature;
  try { signature = sign(null, Buffer.concat([SIGN_PREFIX, manifest]), createPrivateKey(privateKey)); } catch { return fail('the private key cannot be used (an Ed25519 key in PEM format is expected)'); }
  const head = Buffer.alloc(4);
  head.writeUInt32BE(manifest.length);
  return Buffer.concat([MAGIC, head, manifest, signature, gzipSync(Buffer.concat(chunks), { level: 9 })]);
}

// --- the core package ----------------------------------------------------------------------------------
// kind "core": the code of the template itself. Only these paths can be in it, so that a signed package can never overwrite
// data, settings, keys, locks, other modules, installed themes or project files.
// The allowed paths are defined in core-rollback.js (which must not import anything from the core); project layers (views/,
// public/) are only added when missing, never overwritten.
import { CORE_FILES, CORE_DIRS, isCorePath, isProjectOwned } from './core-rollback.js';
export { CORE_FILES, CORE_DIRS, isCorePath, isProjectOwned };
export const CORE_REQUIRED = Object.freeze(['package.json', 'start.js', 'server.js', 'setup.js', 'config.js', 'core/app.js', 'core/pkg.js', 'modules/auth/module.json', 'modules/admin/module.json']);
const VERSION_RE = /^\d+\.\d+\.\d+$/;


/** Packs the core of a template checkout (only the allowed paths) and signs it. The version is taken from package.json. */
export async function buildCorePackage({ dir, privateKey, signer, created = new Date().toISOString() }) {
  if (!SIGNER_RE.test(signer ?? '')) fail('signer: a key id of lowercase letters, digits, dot, hyphen and underscore');
  let pj;
  try { pj = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')); } catch { return fail(`${dir}: package.json is missing or invalid`); }
  if (!isObject(pj) || typeof pj.version !== 'string' || !VERSION_RE.test(pj.version)) fail('package.json: "version" must be like 1.2.3');
  const found = [];
  for (const name of CORE_FILES) {
    try { if ((await lstat(join(dir, name))).isFile()) found.push({ path: name, abs: join(dir, name) }); } catch { /* checked below */ }
  }
  for (const d of CORE_DIRS) {
    const abs = join(dir, ...d.split('/'));
    let st;
    try { st = await lstat(abs); } catch { continue; }
    if (!st.isDirectory()) continue;
    for (const f of await collectFiles(abs)) found.push({ path: `${d}/${f.path}`, abs: f.abs });
  }
  for (const need of CORE_REQUIRED) if (!found.some((f) => f.path === need)) fail(`the core package needs ${need}`);
  const files = [];
  const chunks = [];
  let total = 0;
  for (const f of found) {
    checkPackagePath(f.path);
    const data = await readFile(f.abs);
    total += data.length;
    if (data.length > LIMITS.fileBytes || total > LIMITS.totalBytes || files.length >= LIMITS.files) fail('the core is too large for a package');
    files.push({ path: f.path, size: data.length, sha256: sha256(data) });
    chunks.push(data);
  }
  const manifest = Buffer.from(JSON.stringify({ format: FORMAT, kind: 'core', name: 'core', version: pj.version, created, signer, files }), 'utf8');
  if (manifest.length > LIMITS.manifestBytes) fail('the package manifest is too large');
  let signature;
  try { signature = sign(null, Buffer.concat([SIGN_PREFIX, manifest]), createPrivateKey(privateKey)); } catch { return fail('the private key cannot be used (an Ed25519 key in PEM format is expected)'); }
  const head = Buffer.alloc(4);
  head.writeUInt32BE(manifest.length);
  return Buffer.concat([MAGIC, head, manifest, signature, gzipSync(Buffer.concat(chunks), { level: 9 })]);
}

// --- opening -----------------------------------------------------------------------------------------

/**
 * Verifies a package and returns { name, version, created, signer, module, files: [{ path, data }], sha256 }.
 * trusted: Map(id -> public key string). Order: structure, signature, declared sizes, decompression with a cap,
 * hashes, module.json. Any failure throws PackageError and nothing is returned.
 */
export function openPackage(buf, { trusted }) {
  if (!Buffer.isBuffer(buf)) fail('a package must be a Buffer');
  if (buf.length > LIMITS.packageBytes) fail('the package is too large');
  if (buf.length < MAGIC.length + 4 + SIG_LEN || !buf.subarray(0, MAGIC.length).equals(MAGIC)) fail('this is not a astward-nbs package (.nbspkg)');
  const mlen = buf.readUInt32BE(MAGIC.length);
  const mStart = MAGIC.length + 4;
  if (mlen === 0 || mlen > LIMITS.manifestBytes || mStart + mlen + SIG_LEN > buf.length) fail('the package is damaged (bad manifest length)');
  const manifestBytes = buf.subarray(mStart, mStart + mlen);
  const signature = buf.subarray(mStart + mlen, mStart + mlen + SIG_LEN);
  const payload = buf.subarray(mStart + mlen + SIG_LEN);

  let manifest;
  try { manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)); } catch { return fail('the package manifest is not valid JSON'); }
  if (!isObject(manifest)) fail('the package manifest must be an object');
  for (const key of Object.keys(manifest)) if (!MANIFEST_KEYS.has(key)) fail(`the package manifest has an unknown field "${key.slice(0, 40)}"`);
  if (manifest.format !== FORMAT) fail(`unsupported package format ${String(manifest.format).slice(0, 20)} (this server reads format ${FORMAT})`);
  if (manifest.kind !== 'module' && manifest.kind !== 'core') fail(`unsupported package kind "${String(manifest.kind).slice(0, 20)}"`);
  const isCore = manifest.kind === 'core';
  if (typeof manifest.signer !== 'string' || !SIGNER_RE.test(manifest.signer)) fail('the package has no valid signer');

  // The signature comes first: everything else in the manifest is untrusted until it is checked.
  const keyText = trusted.get(manifest.signer);
  if (!keyText) fail(`the package is signed by "${manifest.signer}", which is not in ${TRUST_FILE} (add the vendor's key with "node setup.js pkg trust add")`);
  let ok = false;
  try { ok = verify(null, Buffer.concat([SIGN_PREFIX, manifestBytes]), publicKeyFromString(keyText), signature); } catch { ok = false; }
  if (!ok) fail('the signature does not match: the package was changed or signed with another key');

  if (!Array.isArray(manifest.files) || !manifest.files.length || manifest.files.length > LIMITS.files) fail('the package has no files or too many files');
  let total = 0;
  const seen = new Set();
  for (const f of manifest.files) {
    if (!isObject(f) || Object.keys(f).some((k) => !['path', 'size', 'sha256'].includes(k))) fail('a file entry in the manifest is malformed');
    checkPackagePath(f.path);
    // The builder never packs these, so a package that has them was not made by it: dependencies are installed on the target from module.json.
    if (f.path.split('/').includes('node_modules') || f.path === 'package-lock.json' || (f.path === 'package.json' && !isCore)) fail(`${f.path}: not allowed in a package (dependencies are listed in module.json)`);
    if (isCore && !isCorePath(f.path)) fail(`${f.path}: not a path a core package may contain`);
    if (seen.has(f.path.toLowerCase())) fail(`${f.path}: listed twice (or differs only by letter case)`);
    seen.add(f.path.toLowerCase());
    if (!Number.isSafeInteger(f.size) || f.size < 0 || f.size > LIMITS.fileBytes) fail(`${f.path}: bad size`);
    if (typeof f.sha256 !== 'string' || !SHA_RE.test(f.sha256)) fail(`${f.path}: bad hash`);
    total += f.size;
    if (total > LIMITS.totalBytes) fail('the package is too large when unpacked');
  }
  // A file and a folder with the same name (a, a/b) cannot both exist.
  for (const p of seen) { const parts = p.split('/'); for (let i = 1; i < parts.length; i++) if (seen.has(parts.slice(0, i).join('/'))) fail(`${p}: a file with the name of its folder`); }

  let data;
  try { data = gunzipSync(payload, { maxOutputLength: Math.max(total, 1) }); } catch { return fail('the package contents are damaged or larger than declared'); }
  if (data.length !== total) fail('the package contents do not match the declared sizes');
  const files = [];
  let at = 0;
  for (const f of manifest.files) {
    const chunk = data.subarray(at, at + f.size);
    at += f.size;
    if (sha256(chunk) !== f.sha256) fail(`${f.path}: the content does not match its hash`);
    files.push({ path: f.path, data: chunk });
  }

  if (isCore) {
    if (manifest.name !== 'core' || typeof manifest.version !== 'string' || !VERSION_RE.test(manifest.version)) fail('a core package is named "core" and has a version like 1.2.3');
    for (const need of CORE_REQUIRED) if (!files.some((f) => f.path === need)) fail(`the core package has no ${need}`);
    let pj;
    try { pj = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(files.find((f) => f.path === 'package.json').data)); } catch { return fail('package.json in the package is not valid JSON'); }
    if (!isObject(pj) || pj.version !== manifest.version) fail('package.json says another version than the manifest');
    return { kind: 'core', name: 'core', version: manifest.version, created: typeof manifest.created === 'string' ? manifest.created.slice(0, 40) : '', signer: manifest.signer, module: null, packageJson: pj, files, sha256: sha256(buf) };
  }
  const mj = files.find((f) => f.path === 'module.json');
  if (!mj) fail('the package has no module.json');
  let module;
  try {
    module = validateManifest(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(mj.data)), manifest.name);
  } catch (e) { return fail(`module.json: ${e.message}`); }
  if (module.version !== manifest.version) fail(`module.json says version ${module.version}, the package says ${String(manifest.version).slice(0, 20)}`);
  const exact = new Set(files.map((f) => f.path)); // exact case: a case-insensitive disk (Windows) would hide a mismatch that breaks on Linux
  for (const rel of [module.entry, module.setup, ...Object.values(module.commands)]) {
    if (rel !== undefined && !exact.has(rel)) fail(`module.json points to ${rel}, which is not in the package`);
  }
  return { kind: 'module', name: module.name, version: module.version, created: typeof manifest.created === 'string' ? manifest.created.slice(0, 40) : '', signer: manifest.signer, module, files, sha256: sha256(buf) };
}

/** kind and signer read from the manifest WITHOUT checking anything: only to pick the installer or explain a refusal. */
export function peekManifest(buf) {
  try {
    if (!Buffer.isBuffer(buf) || !buf.subarray(0, MAGIC.length).equals(MAGIC)) return null;
    const len = buf.readUInt32BE(MAGIC.length);
    if (len > LIMITS.manifestBytes) return null;
    const m = JSON.parse(buf.subarray(MAGIC.length + 4, MAGIC.length + 4 + len).toString('utf8'));
    return { kind: m.kind === 'core' || m.kind === 'module' ? m.kind : null, signer: typeof m.signer === 'string' && SIGNER_RE.test(m.signer) ? m.signer : null };
  } catch { return null; }
}
export const peekKind = (buf) => peekManifest(buf)?.kind ?? null;

/** A temporary file name for atomic writes. */
export const tmpSuffix = () => `.tmp-${randomBytes(6).toString('hex')}`;
