// Licenses: a signed file that says which licensed modules a customer may use and until when.
//
// File (data/license.json), JSON:
//   { "format": 1, "signer": "<key id from trust.json>", "payload": "<base64url of the payload JSON>", "signature": "<base64url Ed25519>" }
// The signature covers "nbslic1\0" + the payload bytes exactly as stored, so nothing is reserialized before checking.
// Payload: { id, customer, issued, modules: { "<name>": { "expires": "<ISO date>" | null } } }  (null = no end date)
// The key must be listed in trust.json, the same file and the same keys as for signed packages (core/pkg.js).
// Checked offline; the clock of the server decides. Nothing here talks to a network.
//
// Soft enforcement (by design: a customer's accounting data must never be lost over an overdue license):
//   ok       valid                       full work (a warning when fewer than WARN_DAYS are left)
//   grace    expired up to GRACE_DAYS    full work, warning in the admin
//   expired  expired for longer          the module is read-only: GET and HEAD work, changes answer 403 (code "license")
//   missing  no license or not listed    same as expired
// Only modules whose module.json says "license": true are licensed; the core, auth and admin never are.
import { readFile, writeFile, rename, rm, mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createPrivateKey, sign, verify } from 'node:crypto';
import { publicKeyFromString } from './pkg.js';

export const LICENSE_FILE = 'license.json';
export const GRACE_DAYS = 14;
export const WARN_DAYS = 30;
export const MAX_LICENSE_BYTES = 64 * 1024;
const SIGN_PREFIX = Buffer.from('nbslic1\0', 'latin1');
const DAY_MS = 86_400_000;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SIGNER_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MODULE_RE = /^[a-z][a-z0-9-]{0,63}$/;
const PAYLOAD_KEYS = new Set(['id', 'customer', 'issued', 'modules']);

export class LicenseError extends Error {
  constructor(message) { super(message); this.name = 'LicenseError'; }
}
const fail = (message) => { throw new LicenseError(message); };
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function parseDate(value, what, { endOfDay = false } = {}) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2}))?$/.test(value)) fail(`${what}: an ISO date (2027-01-31 or 2027-01-31T00:00:00Z) was expected`);
  // A date without a time: the start of that day for "issued", the END of that day (UTC) for "expires", so the last day is paid for.
  const t = Date.parse(value.length === 10 ? `${value}T${endOfDay ? '23:59:59.999' : '00:00:00'}Z` : value);
  if (Number.isNaN(t)) fail(`${what}: not a valid date`);
  return t;
}

/** Checks the payload and returns a normalized copy: { id, customer, issued (ms), modules: Map(name -> expires ms | null) }. */
export function validatePayload(raw) {
  if (!isObject(raw)) fail('the payload must be an object');
  for (const k of Object.keys(raw)) if (!PAYLOAD_KEYS.has(k)) fail(`the payload has an unknown field "${k.slice(0, 40)}"`);
  if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) fail('id: letters, digits, dot, hyphen, underscore (at most 64)');
  if (typeof raw.customer !== 'string' || !raw.customer.trim() || raw.customer.length > 100 || /[\u0000-\u001f<>]/.test(raw.customer)) fail('customer: plain text, 1-100 characters');
  const issued = parseDate(raw.issued, 'issued');
  if (!isObject(raw.modules)) fail('modules: an object "name: { expires }"');
  const names = Object.keys(raw.modules);
  if (names.length > 200) fail('modules: at most 200 entries');
  const modules = new Map();
  for (const name of names) {
    if (!MODULE_RE.test(name)) fail(`modules: bad module name "${name.slice(0, 40)}"`);
    const entry = raw.modules[name];
    if (!isObject(entry) || Object.keys(entry).some((k) => k !== 'expires')) fail(`modules.${name}: an object { "expires": date or null }`);
    modules.set(name, entry.expires === null ? null : parseDate(entry.expires, `modules.${name}.expires`, { endOfDay: true }));
  }
  return { id: raw.id, customer: raw.customer.trim(), issued, modules };
}

/** Vendor side: signs a payload. privateKey is a PKCS8 PEM (as printed by "pkg keygen"). Returns the file text. */
export function signLicense({ privateKey, signer, payload }) {
  if (!SIGNER_RE.test(signer ?? '')) fail('signer: a key id of lowercase letters, digits, dot, hyphen and underscore');
  validatePayload(payload); // never sign what the client would refuse
  const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
  let key;
  try { key = createPrivateKey(privateKey); } catch (err) { fail(`the private key cannot be read (${err.message})`); }
  const signature = sign(null, Buffer.concat([SIGN_PREFIX, bytes]), key);
  return JSON.stringify({ format: 1, signer, payload: bytes.toString('base64url'), signature: signature.toString('base64url') }, null, 2) + '\n';
}

/** Opens a license file text. trusted: Map(id -> public key). The signature is checked before the payload is believed. */
export function openLicense(text, { trusted }) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_LICENSE_BYTES) fail(`the license file is missing or larger than ${MAX_LICENSE_BYTES / 1024} KB`);
  let file;
  try { file = JSON.parse(text.replace(/^﻿/, '')); } catch { return fail('the license file is not valid JSON'); }
  if (!isObject(file) || file.format !== 1) fail('not a license file (format 1 was expected)');
  const { signer, payload, signature } = file;
  if (typeof signer !== 'string' || !SIGNER_RE.test(signer)) fail('the license has no valid signer');
  if (typeof payload !== 'string' || typeof signature !== 'string' || !/^[A-Za-z0-9_-]+$/.test(payload) || !/^[A-Za-z0-9_-]{86}$/.test(signature)) fail('the license payload or signature is malformed');
  const keyText = trusted.get(signer);
  if (!keyText) fail(`the license is signed by "${signer}", which is not allowed to sign licenses here (trust.json: add the key with "pkg trust add", then "pkg trust allow ${signer} license")`);
  const bytes = Buffer.from(payload, 'base64url');
  const sig = Buffer.from(signature, 'base64url');
  if (!verify(null, Buffer.concat([SIGN_PREFIX, bytes]), publicKeyFromString(keyText), sig)) fail('the license signature is wrong');
  let raw;
  try { raw = JSON.parse(bytes.toString('utf8')); } catch { return fail('the license payload is not valid JSON'); }
  return { signer, ...validatePayload(raw) };
}

/** State of one module under a license (or none): { state, expires (ms | null), daysLeft | null }. */
export function moduleState(license, name, now = Date.now()) {
  const expires = license?.modules.get(name);
  if (expires === undefined) return { state: 'missing', expires: null, daysLeft: null };
  if (expires === null) return { state: 'ok', expires: null, daysLeft: null };
  const daysLeft = Math.ceil((expires - now) / DAY_MS);
  if (now < expires) return { state: 'ok', expires, daysLeft };
  if (now < expires + GRACE_DAYS * DAY_MS) return { state: 'grace', expires, daysLeft };
  return { state: 'expired', expires, daysLeft };
}

/**
 * The license of this server: loaded from data/license.json, replaced by install() (admin, CLI, hub agent).
 * isLicensed(name): does the manifest of the module ask for a license. readTrust(): Map of trusted keys.
 */
export function createLicenseManager({ root, readTrust, isLicensed = () => false, log, now = () => Date.now() }) {
  const file = join(root, 'data', LICENSE_FILE);
  let current = null; // { signer, id, customer, issued, modules }
  let problem = '';

  async function load() {
    let text;
    try { text = await readFile(file, 'utf8'); } catch (e) {
      if (e.code === 'ENOENT') { current = null; problem = ''; return current; }
      throw e;
    }
    try {
      current = openLicense(text, { trusted: await readTrust() });
      problem = '';
    } catch (err) {
      // A broken file does not stop the server: the licensed modules just become read-only, and the admin sees why.
      current = null;
      problem = err.message;
      log?.warn(`License file ignored: ${err.message}`);
    }
    return current;
  }

  /** Checks and stores a new license. A license older than the current one (by "issued") is refused: no rollback to an old expiry. */
  async function install(text) {
    const next = openLicense(text, { trusted: await readTrust() });
    if (current && next.issued < current.issued) fail('this license is older than the installed one');
    await mkdir(join(root, 'data'), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    try {
      await writeFile(tmp, text, { encoding: 'utf8', mode: 0o600 });
      await rename(tmp, file);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
    current = next;
    problem = '';
    seen = await mtime();
    return next;
  }

  // The file can be replaced from outside (the CLI, a copy by hand): a running server notices within a minute.
  let watchTimer = null;
  let seen = null; // mtime of the file as last loaded
  // trust.json counts too: a license that was ignored because its key was not trusted yet starts to work once the key is added.
  const stamp = async (f) => { try { return (await stat(f)).mtimeMs; } catch { return null; } };
  const mtime = async () => `${await stamp(file)}|${await stamp(join(root, 'trust.json'))}`;
  function watch(intervalMs = 60_000) {
    if (watchTimer) return;
    watchTimer = setInterval(async () => {
      try { const m = await mtime(); if (m !== seen) { seen = m; await load(); } } catch (err) { log?.warn(`License reload failed: ${err.message}`); }
    }, intervalMs);
    watchTimer.unref();
    mtime().then((m) => { seen ??= m; }, () => {});
  }
  function unwatch() { clearInterval(watchTimer); watchTimer = null; }

  function status(name) { return moduleState(current, name, now()); }
  /** Changes (non-GET/HEAD requests) of this module are refused. */
  function readOnly(name) {
    if (!isLicensed(name)) return false;
    const { state } = status(name);
    return state === 'expired' || state === 'missing';
  }
  function summary() {
    const modules = [];
    for (const name of current?.modules.keys() ?? []) modules.push({ name, ...status(name) });
    return { license: current, problem, modules };
  }

  return { load, install, watch, unwatch, status, readOnly, summary, get current() { return current; }, get problem() { return problem; } };
}
