// Service registry: lets a module share a provider (an object, a function) with the modules that
// require it. Names are dotted lowercase ("files", "files.storage") and start with the name of the
// providing module, like i18n keys. A module may look up only services of itself, of a module it
// lists in `requires`, and of the core ("core.*"), so the provider is always registered first.
// Services provided by a module become visible only when its register() succeeds (like routes).

export const SERVICE_NAME_RE = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/;
const CORE = 'core';

/** The owner of a service name is its first segment (module names have no dots). */
export const serviceOwner = (name) => name.split('.', 1)[0];

function checkName(name) {
  if (typeof name !== 'string' || name.length > 100 || !SERVICE_NAME_RE.test(name)) {
    throw new Error(`Service name ${JSON.stringify(typeof name === 'string' ? name.slice(0, 50) : name)} is invalid: dotted lowercase words, like "files.storage"`);
  }
}

/** The registry of one server: committed services (visible to all who may use them). */
export function createServiceRegistry() {
  const committed = new Map(); // name -> value

  /**
   * The view of one module: provide() fills a pending set, service() looks in the module's own
   * pending set first, then in the committed ones. commit() publishes, abandon() drops the pending set.
   */
  function scoped(moduleName, requires = {}) {
    const pending = new Map();
    let state = 'open'; // open -> committed | abandoned

    function provide(name, value) {
      checkName(name);
      if (state !== 'open') throw new Error(`Module "${moduleName}" cannot provide "${name}" now: services are provided during register()`);
      if (moduleName === CORE) throw new Error('A module cannot be named "core": the name is reserved for core services');
      if (name !== moduleName && !name.startsWith(`${moduleName}.`)) {
        throw new Error(`Module "${moduleName}" cannot provide "${name}": the name must start with "${moduleName}"`);
      }
      if (value === undefined || value === null) throw new Error(`Service "${name}": the value is missing`);
      if (committed.has(name) || pending.has(name)) throw new Error(`Service "${name}" is already provided`);
      pending.set(name, value);
    }

    function service(name, opts) {
      checkName(name);
      const owner = serviceOwner(name);
      if (owner !== moduleName && owner !== CORE && !Object.hasOwn(requires, owner)) {
        throw new Error(`Module "${moduleName}" cannot use service "${name}": add "${owner}" to "requires" in module.json`);
      }
      if (pending.has(name)) return pending.get(name);
      if (committed.has(name)) return committed.get(name);
      if (opts?.optional === true) return undefined;
      throw new Error(`Service "${name}" is not provided${owner === moduleName || owner === CORE ? '' : ` (is module "${owner}" loaded?)`}`);
    }

    return {
      provide,
      service,
      commit() {
        if (state !== 'open') return;
        state = 'committed';
        for (const [name, value] of pending) committed.set(name, value);
        pending.clear();
      },
      abandon() {
        if (state !== 'open') return;
        state = 'abandoned';
        pending.clear();
      },
    };
  }

  return { scoped };
}
