// node setup.js license show | install <file> | sign <payload.json> --key <private key> --signer <id> [--out <file>]
import { readFile, writeFile, stat } from 'node:fs/promises';
import { resolve, basename } from 'node:path';
import { trustedFor } from '../pkg.js';
import { createLicenseManager, signLicense, openLicense, MAX_LICENSE_BYTES, GRACE_DAYS, WARN_DAYS } from '../license.js';
import { CommandError } from './commands.js';

const HELP = `Usage:
  node setup.js license show                       the installed license and the state of each module
  node setup.js license install <file>             check and install a license file (signed by a key in trust.json)
  node setup.js license sign <payload.json> --key <private key> --signer <id> [--out <file>]
                                                   vendor side: sign a license; payload: { "id", "customer", "issued", "modules": { "<name>": { "expires": "2027-12-31" | null } } }`;

const fmt = (ms) => (ms === null ? 'no end date' : new Date(ms).toISOString().slice(0, 10));
const LABEL = { ok: 'ok', grace: `expired, ${GRACE_DAYS}-day grace period`, expired: 'expired: read-only', missing: 'not licensed: read-only' };

async function readText(path, max) {
  const file = resolve(path);
  let st;
  try { st = await stat(file); } catch { throw new CommandError(`${path}: no such file`); }
  if (!st.isFile() || st.size > max) throw new CommandError(`${path}: not a file or larger than ${max / 1024} KB`);
  return readFile(file, 'utf8');
}

export async function cmdLicense(ctx, args) {
  const { out, config, flags } = ctx;
  const [sub, a1] = args;
  const manager = createLicenseManager({ root: config.root, readTrust: () => trustedFor(config.root, 'license') });
  try {
    if (sub === 'show' && !a1) {
      await manager.load();
      const { license, problem, modules } = manager.summary();
      if (!license) { out(problem ? `The license file is not usable: ${problem}` : 'No license installed: licensed modules are read-only.'); return 0; }
      out(`License ${license.id} for "${license.customer}", issued ${fmt(license.issued)}, signed by "${license.signer}".`);
      for (const m of modules) out(`  ${m.name.padEnd(16)} ${fmt(m.expires).padEnd(12)} ${LABEL[m.state]}${m.state === 'ok' && m.daysLeft !== null && m.daysLeft <= WARN_DAYS ? ` (${m.daysLeft} days left)` : ''}`);
      return 0;
    }
    if (sub === 'install' && a1 && !args[2]) {
      await manager.load();
      const text = await readText(a1, MAX_LICENSE_BYTES);
      const lic = await manager.install(text);
      out(`License ${lic.id} for "${lic.customer}" installed (${lic.modules.size} modules). A running server picks it up within a minute; no restart is needed.`);
      return 0;
    }
    if (sub === 'sign' && a1 && !args[2]) {
      if (!flags.key || !flags.signer) throw new CommandError('sign needs --key <private key file> and --signer <key id>');
      let privateKey;
      try { privateKey = await readFile(resolve(flags.key), 'utf8'); } catch { throw new CommandError(`${flags.key}: cannot read the private key`); }
      let payload;
      try { payload = JSON.parse(await readText(a1, MAX_LICENSE_BYTES)); } catch (e) { throw e instanceof CommandError ? e : new CommandError(`${a1}: invalid JSON`); }
      const text = signLicense({ privateKey, signer: flags.signer, payload });
      const file = resolve(flags.out ?? `license-${payload.id}.json`);
      await writeFile(file, text, { flag: flags.force ? 'w' : 'wx' }).catch((e) => { throw new CommandError(e.code === 'EEXIST' ? `${file} already exists (use --force)` : e.message); });
      out(`License written to ${basename(file)}. Send it to the customer (or to the hub); the server checks it with the key you added to trust.json.`);
      return 0;
    }
  } catch (err) {
    if (err instanceof CommandError) throw err;
    throw new CommandError(err.message);
  }
  throw new CommandError(HELP);
}

export { openLicense };
