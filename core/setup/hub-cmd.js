// node setup.js hub connect <url> [token] | status | enable | disable | auto-install on|off | auto-restart on|off | disconnect
// The token can be given in the environment (HUB_TOKEN) so that it stays out of the shell history.
import { loadState, saveState, normalizeHubUrl, checkToken, connectState, disconnectedState, AgentError } from '../agent.js';
import { CommandError } from './commands.js';

const HELP = `Usage:
  node setup.js hub connect <hub address> [token]   store the address and the token (or HUB_TOKEN in the environment) and switch the agent on
  node setup.js hub status                          what is connected, the last check-in, packages the hub offers
  node setup.js hub enable | disable                switch the agent on or off (the connection is kept)
  node setup.js hub auto-install on|off             let the hub install signed module packages by itself (off by default)
  node setup.js hub auto-install-core on|off        let the hub also update the core (off by default; needs auto-install too)
  node setup.js hub auto-restart on|off             restart the server after a hub-driven install (needs a supervisor)
  node setup.js hub disconnect                      forget the hub and the token
The agent only calls the hub; packages are installed only if their signature matches a key in trust.json.`;

const when = (ms) => (ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + ' UTC' : 'never');

export async function cmdHub(ctx, args) {
  const { out, config } = ctx;
  const [sub, a1, a2] = args;
  try {
    const state = await loadState(config.root);
    if (sub === 'connect' && a1 && args.length <= 3) {
      const hubUrl = normalizeHubUrl(a1);
      const token = checkToken(a2 ?? ctx.env?.HUB_TOKEN ?? process.env.HUB_TOKEN);
      await saveState(config.root, connectState(state, hubUrl, token));
      out(`Connected to ${hubUrl}. The agent checks in about every 15 minutes (the hub can change that); a running server notices within a minute.`);
      out('The hub may offer packages, but none is installed until you run: node setup.js hub auto-install on');
      return 0;
    }
    if (sub === 'status' && !a1) {
      if (!state.hubUrl) { out('No hub connected.'); return 0; }
      out(`Hub: ${state.hubUrl} (token ending ...${state.token.slice(-4)}), ${state.enabled ? 'on' : 'off'}`);
      out(`Hub-driven install: modules ${state.autoInstall ? 'ON' : 'off'}, core ${state.autoInstall && state.autoInstallCore ? 'ON' : 'off'}; restart after install: ${state.autoRestart ? 'on' : 'off'}`);
      out(`Last check-in: ${when(state.lastAt)}; last success: ${when(state.lastOkAt)}${state.lastError ? `; last error: ${state.lastError}` : ''}`);
      for (const p of state.available) out(`  offered: ${p.name} ${p.version}`);
      if (state.results.length) out(`${state.results.length} command result(s) not yet confirmed by the hub.`);
      return 0;
    }
    const needHub = () => { if (!state.hubUrl) throw new CommandError('No hub connected: run "hub connect" first'); };
    if ((sub === 'enable' || sub === 'disable') && !a1) { needHub(); await saveState(config.root, { ...state, enabled: sub === 'enable' }); out(`Agent ${sub === 'enable' ? 'switched on' : 'switched off'}.`); return 0; }
    if ((sub === 'auto-install' || sub === 'auto-install-core' || sub === 'auto-restart') && (a1 === 'on' || a1 === 'off') && !a2) {
      needHub();
      const key = { 'auto-install': 'autoInstall', 'auto-install-core': 'autoInstallCore', 'auto-restart': 'autoRestart' }[sub];
      if (key === 'autoInstallCore' && a1 === 'on') out('The hub can now replace the core of this server (signed by a key allowed for "core" in trust.json; a backup first, an automatic rollback if the new version does not stay up).');
      await saveState(config.root, { ...state, [key]: a1 === 'on' });
      if (key === 'autoInstall' && a1 === 'on') out('The hub can now install packages signed by a key in trust.json (a database backup is made first; a failed install is rolled back).');
      else out(`${sub} is ${a1}.`);
      return 0;
    }
    if (sub === 'disconnect' && !a1) {
      await saveState(config.root, disconnectedState(state));
      out('The hub is forgotten. Revoke the token at the hub as well.');
      return 0;
    }
  } catch (err) {
    if (err instanceof CommandError) throw err;
    if (err instanceof AgentError) throw new CommandError(err.message);
    throw err;
  }
  throw new CommandError(HELP);
}
