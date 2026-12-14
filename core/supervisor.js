// Built-in supervisor: `node start.js` runs the server in a child process, so that "restart" from the admin works without
// a service manager (a local machine, Windows). The child asks for a restart over IPC; the parent starts a new child.
// Not used (the server runs directly) when: the child itself (NBS_CHILD), an external supervisor is declared (SUPERVISED=1,
// systemd from deploy/install.sh), it is switched off (NBS_SUPERVISOR=0), or Node watches files (`npm run dev`: it restarts itself).
import { spawn } from 'node:child_process';
import { dirname } from 'node:path';
import { rollbackPending } from './core-rollback.js'; // loaded now, so that a core update cannot replace the code that rolls it back

const STOP_GRACE_MS = 35_000; // a bit over the server's own forced-exit timeout (30 s)

export function shouldSupervise(env = process.env, execArgv = process.execArgv) {
  if (env.NBS_CHILD === '1' || env.SUPERVISED === '1' || env.NBS_SUPERVISOR === '0') return false;
  return !execArgv.some((a) => a === '--watch' || a.startsWith('--watch-path') || a === '--watch-preserve-output');
}

// Parent side. Resolves never: the parent exits with the child's code.
// A crash while a core update is on probation (core/core-rollback.js) puts the old files back and starts the old version.
export function supervise(script, { spawnFn = spawn, exit = process.exit, env = process.env, rollback = rollbackPending, root = dirname(script), log = console } = {}) {
  let child = null;
  let restart = false;
  let stopping = false;

  function start() {
    restart = false;
    child = spawnFn(process.execPath, [...process.execArgv, script, ...process.argv.slice(2)], {
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
      env: { ...env, NBS_CHILD: '1', SUPERVISED: '1' },
    });
    child.on('message', (m) => { if (m === 'restart') restart = true; });
    child.on('error', (err) => { console.error('Cannot start the server process:', err.message); exit(1); });
    child.on('exit', async (code, signal) => {
      if (restart && !stopping) return start();
      if (code !== 0 && !stopping) {
        let rolled = null;
        try { rolled = await rollback(root, { reason: 'the new version crashed', log: { warn: (m) => log.warn?.(m), error: (m) => log.error?.(m) } }); } catch (err) { log.error?.(`Core update rollback failed: ${err.message}`); }
        if (rolled) return start(); // the old files are back: run them
      }
      exit(code ?? (signal ? 1 : 0));
    });
  }

  function stop() {
    if (stopping) return;
    stopping = true;
    if (child?.connected) child.send('stop');
    else child?.kill();
    setTimeout(() => { child?.kill('SIGKILL'); }, STOP_GRACE_MS).unref();
  }

  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  start();
}

// Child side: the parent's "stop" message is the portable way to ask for a graceful stop (signals are not graceful on Windows).
export function listenForStop() {
  if (process.env.NBS_CHILD !== '1' || !process.send) return;
  process.on('message', (m) => { if (m === 'stop') process.emit('SIGTERM', 'SIGTERM'); });
}

// Child side: ask the parent to start a new server after this one stops. False when there is no parent (use the service manager).
export function requestRestart() {
  if (process.env.NBS_CHILD !== '1' || !process.send || !process.connected) return false;
  process.send('restart');
  return true;
}
