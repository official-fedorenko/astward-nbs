// Entry file: no static imports, so that the Node version check
// and the ExperimentalWarning suppression run before the main code (node:sqlite) is loaded.

const MIN_MAJOR = 24;

const major = Number(process.versions.node.split('.')[0]);
if (major < MIN_MAJOR) {
  console.error(`Node ${MIN_MAJOR} or newer is required, current version is ${process.versions.node}.`);
  process.exit(1);
}

// A core update on probation (core/core-rollback.js) is checked FIRST, before any other core file is loaded: if the new core
// is broken, nothing of it has run yet. When even the new core-rollback.js cannot be loaded, the copy of the previous one that
// the update kept in data/core-update/<id>/guard.mjs is used. Not in the child of the built-in supervisor: its parent does it.
if (process.env.NBS_CHILD !== '1') {
  const { join, dirname } = await import('node:path');
  const { fileURLToPath, pathToFileURL } = await import('node:url');
  const { readFile } = await import('node:fs/promises');
  const root = dirname(fileURLToPath(import.meta.url));
  const log = { warn: (m) => console.error(m), error: (m) => console.error(m) };
  let pending = null;
  try { pending = JSON.parse(await readFile(join(root, 'data', 'core-update', 'pending.json'), 'utf8')); } catch { /* no update on probation */ }
  if (pending) {
    try {
      const { guardStart } = await import('./core/core-rollback.js');
      await guardStart(root, { log });
    } catch (err) {
      console.error(`The core update guard cannot be loaded (${err.message}); using the copy kept by the update.`);
      try {
        if (!/^[0-9]{8}T[0-9]{6}Z(?:-\d+)?$/.test(pending.id ?? '')) throw new Error('bad update id');
        const { rollbackPending } = await import(pathToFileURL(join(root, 'data', 'core-update', pending.id, 'guard.mjs')).href);
        await rollbackPending(root, { reason: 'the new core could not be loaded', log });
      } catch (err2) {
        console.error(`Automatic rollback failed: ${err2.message}. Run "node setup.js core rollback" from a working copy, or restore the files from data/core-update/ by hand.`);
      }
    }
  }
}

const { suppressExperimentalWarning } = await import('./core/preflight.js');
suppressExperimentalWarning();

const { shouldSupervise, supervise, listenForStop } = await import('./core/supervisor.js');
if (shouldSupervise()) {
  supervise((await import('node:url')).fileURLToPath(import.meta.url));
} else {
  listenForStop();
  await import('./server.js');
}
