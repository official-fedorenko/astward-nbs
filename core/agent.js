// The hub agent: this server reports to a hub and takes updates from it. Outbound only: the hub never connects here.
// Protocol: see docs/agent-api.md of the hub (POST {hub}/api/agent/v1/checkin, GET {hub}/api/agent/v1/packages/{name}/{version}).
//
// What the hub can do to this server, and only if the owner switched it on (autoInstall):
//   - hand over a new signed license (checked like any license: signature against trust.json);
//   - ask for a package to be installed. The package is downloaded from the hub's own address, its SHA-256 must equal the one
//     announced and its Ed25519 signature must be valid for a key in trust.json (installPackage checks it: a hub that is not
//     the key holder, or a stolen hub token, cannot install code). Nothing else can be commanded.
// State (token, counters, unsent results) lives in data/agent.json (mode 0600); the token is never logged or shown again.
import { readFile, writeFile, rename, rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { LIMITS, sha256, peekKind } from './pkg.js';

export const AGENT_FILE = 'agent.json';
const API = '/api/agent/v1';
const MIN_SEC = 60;
const MAX_SEC = 86_400;
const DEFAULT_SEC = 900;
const FIRST_DELAY_MS = 30_000;
const MAX_BACKOFF_SEC = 3600;
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DONE_KEEP = 200;
const RESULTS_KEEP = 50;
const TOKEN_RE = /^[A-Za-z0-9_-]{32,256}$/;
const NAME_RE = /^[a-z][a-z0-9-]{0,63}$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const CMD_ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;

/** What the agent tells the hub when it refuses a command; the hub can import these instead of copying the texts. */
export const AGENT_ERRORS = Object.freeze({
  installsOff: 'hub-driven updates are switched off on this server',
  coreInstallsOff: 'core updates from the hub are switched off on this server',
});

export class AgentError extends Error {
  constructor(message, { retryAfterSec } = {}) { super(message); this.name = 'AgentError'; this.retryAfterSec = retryAfterSec; }
}

const isLocal = (host) => host === 'localhost' || host === '127.0.0.1' || host === '[::1]';

/** The hub address: https only (plain http for a local hub in development), no credentials, no query. Returns the origin. */
export function normalizeHubUrl(text) {
  let u;
  try { u = new URL(text); } catch { throw new AgentError('The hub address is not a valid URL'); }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLocal(u.hostname))) throw new AgentError('The hub address must start with https:// (http:// only for localhost)');
  if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) throw new AgentError('The hub address is the site address only, without a path, query or credentials');
  return u.origin;
}

/** A new hub or token starts clean: counters, unsent results and remembered command ids belong to the old hub; nothing installs by itself. */
export function connectState(old, hubUrl, token) {
  const same = old.hubUrl === hubUrl && old.token === token;
  return {
    ...old, hubUrl, token, enabled: true, lastError: '',
    ...(same ? {} : { seq: 0, results: [], done: [], available: [], autoInstall: false, autoInstallCore: false, autoRestart: false, lastAt: 0, lastOkAt: 0 }),
  };
}
export const disconnectedState = (old) => ({ ...connectState(old, '', ''), enabled: false });

export function checkToken(token) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw new AgentError('The token must be 32..256 characters: letters, digits, hyphen, underscore');
  return token;
}

const empty = () => ({ hubUrl: '', token: '', enabled: false, autoInstall: false, autoInstallCore: false, autoRestart: false, seq: 0, results: [], done: [], available: [], lastAt: 0, lastOkAt: 0, lastError: '' });

// --- state file ----------------------------------------------------------------------------------------

export async function loadState(root) {
  try { return { ...empty(), ...JSON.parse(await readFile(join(root, 'data', AGENT_FILE), 'utf8')) }; } catch (e) {
    if (e.code === 'ENOENT') return empty();
    throw new AgentError(`${AGENT_FILE} cannot be read: ${e.message}`);
  }
}

export async function saveState(root, state) {
  const dir = join(root, 'data');
  const file = join(dir, AGENT_FILE);
  const tmp = `${file}.tmp-${process.pid}`;
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(tmp, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

async function readCapped(res, max) {
  const declared = Number(res.headers.get('content-length'));
  if (declared > max) throw new AgentError(`the answer is larger than ${max} bytes`);
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > max) throw new AgentError(`the answer is larger than ${max} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// --- the agent -----------------------------------------------------------------------------------------

/**
 * root: project folder. getInfo(): { core, coreSigner, modules: [{name, version, signer}], license: summary | null }
 * (signer: the key id of a package-installed module or of the core package in effect, else null).
 * setLicense(text): installs a license file text (throws on a bad one). installPackage(buf): installs a package buffer, returns
 * { name, version, status }. requestRestart(): asks for a restart. fetchFn: replaced in tests.
 */
export function createAgent({ root, getInfo, setLicense, installPackage, requestRestart = () => false, log, fetchFn = globalThis.fetch, now = () => Date.now() }) {
  let timer = null;
  let running = false;
  let failures = 0;
  let stopped = true;
  let notBefore = 0; // the hub asked to wait (429 Retry-After): no check-in before this time, the manual one included

  const headers = (state) => ({ Authorization: `Bearer ${state.token}`, 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'astward-nbs-agent/1' });

  async function request(state, url, init = {}) {
    const res = await fetchFn(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(init.timeoutMs ?? REQUEST_TIMEOUT_MS) });
    if (res.status === 401) throw new AgentError('The hub refused the token (revoked or wrong)');
    if (res.status === 429) {
      const sec = Number.parseInt(res.headers.get('retry-after') ?? '', 10);
      throw new AgentError('The hub asks to slow down (429)', { retryAfterSec: Number.isFinite(sec) && sec > 0 ? Math.min(sec, MAX_BACKOFF_SEC) : MIN_SEC });
    }
    if (!res.ok) throw new AgentError(`The hub answered ${res.status}`);
    return res;
  }

  function licenseForHub(summary) {
    const lic = summary?.license;
    if (!lic) return null;
    const modules = {};
    for (const [name, ms] of lic.modules) modules[name] = ms === null ? null : new Date(ms).toISOString();
    return { id: lic.id, issued: new Date(lic.issued).toISOString(), modules };
  }

  function validPackages(list, origin) {
    const out = [];
    for (const p of Array.isArray(list) ? list.slice(0, 200) : []) {
      if (!p || !NAME_RE.test(p.name ?? '') || !VERSION_RE.test(p.version ?? '') || !/^[0-9a-f]{64}$/.test(p.sha256 ?? '')) continue;
      let u;
      try { u = new URL(p.url); } catch { continue; }
      if (u.origin !== origin) continue; // packages come from the hub itself, never from another host
      out.push({ name: p.name, version: p.version, sha256: p.sha256, url: u.href });
    }
    return out;
  }

  async function runInstall(state, cmd, origin, available) {
    const want = cmd.package ?? {};
    const pkg = available.find((p) => p.name === want.name && p.version === want.version);
    if (!pkg) throw new AgentError('the package is not in the list the hub sent');
    const res = await request(state, pkg.url, { headers: headers(state), timeoutMs: 120_000 });
    const buf = await readCapped(res, LIMITS.packageBytes);
    if (sha256(buf) !== pkg.sha256) throw new AgentError('the downloaded package does not match the announced SHA-256');
    // Replacing the core is a separate permission: auto-install alone lets the hub install modules only.
    if (peekKind(buf) === 'core' && !state.autoInstallCore) throw new AgentError(AGENT_ERRORS.coreInstallsOff);
    const result = await installPackage(buf); // checks the Ed25519 signature against trust.json, backs up the database, rolls back on failure
    return result;
  }

  /** One round with the hub. Returns { ok, nextSec, installed } and never throws. */
  async function checkin() {
    if (running) return { ok: false, busy: true };
    if (now() < notBefore) {
      const wait = Math.ceil((notBefore - now()) / 1000);
      return { ok: false, nextSec: Math.max(wait, 1), error: `The hub asked to wait: try again in ${wait} s` };
    }
    running = true;
    let state;
    try {
      state = await loadState(root);
      if (!state.hubUrl || !state.token) throw new AgentError('The hub is not connected');
      const origin = normalizeHubUrl(state.hubUrl);
      const info = await getInfo();
      state.seq += 1;
      const body = {
        schema: 1, seq: state.seq, nonce: randomBytes(12).toString('base64url'), time: new Date(now()).toISOString(),
        core: info.core, coreSigner: info.coreSigner ?? null, modules: (info.modules ?? []).map((m) => ({ name: m.name, version: m.version, signer: m.signer ?? null })), license: licenseForHub(info.license), results: state.results,
      };
      state.lastAt = now();
      const res = await request(state, origin + API + '/checkin', { method: 'POST', headers: headers(state), body: JSON.stringify(body) });
      let answer;
      try { answer = JSON.parse((await readCapped(res, MAX_RESPONSE_BYTES)).toString('utf8')); } catch { throw new AgentError('The hub answer is not valid JSON'); }
      if (answer?.schema !== 1) throw new AgentError('The hub answered with an unsupported schema');

      const ack = new Set(Array.isArray(answer.ack) ? answer.ack.filter((x) => typeof x === 'string') : []);
      state.results = state.results.filter((r) => !ack.has(r.id));
      state.available = validPackages(answer.packages, origin);
      state.lastOkAt = now();
      state.lastError = '';
      let nextSec = Number.isFinite(answer.nextCheckinSec) ? Math.min(MAX_SEC, Math.max(MIN_SEC, Math.floor(answer.nextCheckinSec))) : DEFAULT_SEC;

      if (answer.license) {
        try { await setLicense(typeof answer.license === 'string' ? answer.license : JSON.stringify(answer.license)); } catch (err) { log?.warn(`Hub license not installed: ${err.message}`); state.lastError = `license: ${err.message}`; }
      }

      let installed = 0;
      for (const cmd of Array.isArray(answer.commands) ? answer.commands.slice(0, 20) : []) {
        if (!cmd || !CMD_ID_RE.test(cmd.id ?? '') || state.done.includes(cmd.id)) continue; // at-least-once from the hub: skip what was done
        const result = { id: cmd.id, status: 'ok', error: null, at: new Date(now()).toISOString() };
        if (cmd.type !== 'install') { result.status = 'failed'; result.error = 'unsupported command'; }
        else if (!state.autoInstall) { result.status = 'failed'; result.error = AGENT_ERRORS.installsOff; }
        else {
          try { await runInstall(state, cmd, origin, state.available); installed += 1; } catch (err) { result.status = 'failed'; result.error = String(err.message).slice(0, 300); log?.warn(`Hub command ${cmd.id} failed: ${err.message}`); }
        }
        state.results.push(result);
        state.done.push(cmd.id);
      }
      state.done = state.done.slice(-DONE_KEEP);
      state.results = state.results.slice(-RESULTS_KEEP);
      await saveState(root, state);
      failures = 0;
      if (installed && state.autoRestart) requestRestart(); // the results are saved: the next check-in after the restart sends them
      return { ok: true, nextSec, installed };
    } catch (err) {
      failures += 1;
      log?.warn(`Hub check-in failed: ${err.message}`);
      try { if (state) { state.lastError = String(err.message).slice(0, 300); await saveState(root, state); } } catch { /* the state file is the user's to fix */ }
      let nextSec = Math.min(MAX_BACKOFF_SEC, MIN_SEC * 2 ** Math.min(failures - 1, 6));
      if (err.retryAfterSec) { nextSec = Math.max(nextSec, err.retryAfterSec); notBefore = now() + err.retryAfterSec * 1000; }
      return { ok: false, nextSec, error: err.message };
    } finally {
      running = false;
    }
  }

  function schedule(sec) {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const state = await loadState(root).catch(() => empty());
      if (state.enabled && state.hubUrl) { const r = await checkin(); schedule(r.nextSec ?? DEFAULT_SEC); } else schedule(MIN_SEC); // enabled later: noticed within a minute
    }, sec * 1000);
    timer.unref();
  }

  return {
    checkin,
    start() { stopped = false; schedule(FIRST_DELAY_MS / 1000 + Math.floor(Math.random() * 30)); },
    stop() { stopped = true; clearTimeout(timer); },
    state: () => loadState(root),
  };
}
