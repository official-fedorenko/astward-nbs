// The module graph for the admin modules page: per module what it provides, what it requires and lists as optional
// (with the state of each), and which modules use it. Plain data for the template; texts come from the dictionary.
import { satisfies } from '../../core/semver.js';

/**
 * manifests: Map name -> manifest (all installed modules), enabled: Map name -> boolean, loaded: Set of loaded names,
 * dropped: [{ consumer, provider, cycle }] (optional edges that close a cycle), t(key, params): translator.
 */
export function buildGraph({ manifests, enabled, loaded, dropped = [], t }) {
  const isOn = (n) => enabled.get(n) !== false;
  const droppedKey = new Map(dropped.map((d) => [`${d.consumer}|${d.provider}`, d]));

  // The state of a dependency as seen from its consumer: { ok, note }.
  const stateOf = (consumer, dep, range, kind) => {
    const m = manifests.get(dep);
    const absent = (key, params) => ({ ok: false, note: t(`admin.deps.${kind === 'optional' ? 'absent' : 'bad'}.${key}`, params) });
    if (!m) return absent('missing');
    if (!isOn(dep)) return absent('off');
    if (!satisfies(m.version, range)) return absent('version', { version: m.version });
    if (kind === 'optional') {
      const cut = droppedKey.get(`${consumer}|${dep}`);
      if (cut) return { ok: false, note: t('admin.deps.absent.cycle', { cycle: cut.cycle.join(' → ') }) };
    }
    if (!loaded.has(dep)) return absent('failed');
    return { ok: true, note: t('admin.deps.ok', { version: m.version }) };
  };

  const edges = (consumer, deps, kind) => Object.entries(deps).sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, range]) => ({ name, range, ...stateOf(consumer, name, range, kind) }));

  return [...manifests.values()].sort((a, b) => (a.name < b.name ? -1 : 1)).map((m) => {
    const usedBy = [];
    for (const other of manifests.values()) {
      if (other.name === m.name) continue;
      if (Object.hasOwn(other.requires, m.name)) usedBy.push({ name: other.name, kind: t('admin.deps.kind_requires') });
      else if (Object.hasOwn(other.optional, m.name)) usedBy.push({ name: other.name, kind: t('admin.deps.kind_optional') });
    }
    usedBy.sort((a, b) => (a.name < b.name ? -1 : 1));
    const requires = edges(m.name, m.requires, 'requires');
    const optional = edges(m.name, m.optional, 'optional');
    return {
      name: m.name,
      declared: m.provides !== undefined,
      provides: (m.provides ?? []).map((name) => ({ name })),
      hasProvides: (m.provides?.length ?? 0) > 0,
      requires, hasRequires: requires.length > 0,
      optional, hasOptional: optional.length > 0,
      usedBy, hasUsedBy: usedBy.length > 0,
    };
  });
}
