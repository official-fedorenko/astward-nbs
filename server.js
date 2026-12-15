// Server startup: config, logs, core, signals and crashes. Called from start.js.
import { loadConfig, ConfigError } from './config.js';
import { createLogger } from './core/log.js';
import { createApp } from './core/app.js';
import { openDatabases } from './core/db/index.js';
import { loadModules } from './core/modules.js';
import { readFile } from 'node:fs/promises';
import { createAgent } from './core/agent.js';
import { installPackage } from './core/setup/pkg-install.js';
import { acquireInstallLock } from './core/setup/install-lock.js';
import { coreRelease } from './core/semver.js';
import { requestRestart } from './core/supervisor.js';
import { peekKind } from './core/pkg.js';
import { applyCore } from './core/setup/core-update.js';
import { confirmPending, readCoreSigner, CONFIRM_AFTER_MS } from './core/core-rollback.js';
import { readLock } from './core/setup/lock.js';
import { refreshBundled } from './core/langs.js';

let config;
try {
  config = loadConfig();
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}

const log = createLogger({ dir: config.dirs.logs, keepDays: config.logKeepDays, level: config.isProd ? 'info' : 'debug' });
let db;
try {
  db = await openDatabases(config, log);
} catch (err) {
  log.error('Failed to open the database or apply core migrations', err);
  await log.close();
  process.exit(1);
}
const app = createApp({ config, log, db });

try {
  const { version } = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
  await app.license.load(); // a broken license file does not stop the server: licensed modules are just read-only
  app.license.watch(); // a new license file (CLI, copied by hand) is picked up within a minute
  app.onShutdown(() => app.license.unwatch());
  await loadModules(app, { dir: config.dirs.modules, coreVersion: version });
  if (!config.sessionSecret) log.warn('SESSION_SECRET is not set: a publicly known key is used, run node setup.js');
  if (!app.userLoader) log.warn('No user loader (the auth module is not connected): all private routes answer 401');
  await refreshBundled(config, { coreVersion: coreRelease(version), log }).catch((err) => log.error('Language packs could not be refreshed', err)); // installed shipped packs follow packs/
  await app.initI18n(); // core and module dictionaries; a project dictionary error stops startup
  // The hub agent (core/agent.js): idle until a hub is connected and switched on (node setup.js hub connect, or /admin/hub).
  app.agent = createAgent({
    root: config.root,
    getInfo: async () => {
      const lock = await readLock(config.root).catch(() => ({ modules: {} })); // a broken lock must not stop the check-in
      return {
        core: coreRelease(version),
        coreSigner: await readCoreSigner(config.root),
        modules: app.modules.loaded.map((name) => {
          const e = lock.modules[name];
          return { name, version: app.modules.manifests.get(name).version, signer: e?.type === 'package' ? e.signer : null };
        }),
        license: { license: app.license.current },
      };
    },
    setLicense: (text) => app.license.install(text),
    installPackage: async (buf) => {
      const release = await acquireInstallLock(config); // the CLI and the admin page take the same lock
      const ctx = { config, db: app.db, out: (message) => log.info(message), flags: {}, coreVersion: coreRelease(version), deps: {} }; // install warnings go to the log
      try {
        if (peekKind(buf) === 'core') { const r = await applyCore(ctx, buf); return { name: 'core', version: r.version, status: r.status }; } // the signature is checked inside
        return await installPackage(ctx, buf);
      } finally { await release(); }
    },
    requestRestart: () => {
      if (process.env.SUPERVISED !== '1') return false; // nobody would start the server again
      requestRestart(); // under the built-in supervisor; under a service manager the stop below is enough
      setTimeout(() => process.kill(process.pid, 'SIGTERM'), 400).unref();
      return true;
    },
    log,
  });
  app.onShutdown(() => app.agent.stop());
} catch (err) {
  log.error('Failed to load modules', err);
  await db.close();
  await log.close();
  process.exit(1);
}

let stopping = false;
async function stop(reason, code, grace) {
  if (stopping) return;
  stopping = true;
  log.info(`Shutting down: ${reason}`);
  // Safety net for a hung shutdown (grace and hooks together fit in less time).
  const force = setTimeout(() => { console.error('Forced exit: shutdown hung'); process.exit(code || 1); }, 30_000);
  force.unref();
  try {
    await app.close({ grace });
  } catch (err) {
    log.error('Error during shutdown', err);
    code = code || 1;
    await log.close(); // flush the message before exit
  }
  process.exit(code);
}

process.on('SIGINT', () => stop('SIGINT', 0));
process.on('SIGTERM', () => stop('SIGTERM', 0));
// After an unhandled exception the state is unknown: log and stop (the process manager will restart).
process.on('uncaughtException', (err) => { log.error('uncaughtException', err); stop('uncaughtException', 1, 2_000); });
// Unhandled promise rejection: log it, keep running.
process.on('unhandledRejection', (reason) => { log.error('unhandledRejection', reason instanceof Error ? reason : { reason: String(reason) }); });

try {
  const addr = await app.listen();
  app.agent.start();
  // A core update on probation: if this server has run long enough, the update is final (core/core-rollback.js).
  setTimeout(() => { confirmPending(config.root, { log }).catch((err) => log.error('Core update confirmation failed', err)); }, CONFIRM_AFTER_MS).unref();
  log.info(`Server started: ${config.siteUrl} (port ${addr.port}, ${config.nodeEnv})`);
} catch (err) {
  log.error('Failed to start the server', err);
  await db.close();
  await log.close();
  process.exit(1);
}
