// Service registry: lets a module share a provider (an object, a function) with the modules that
// require it. Names are dotted lowercase ("files", "files.storage") and start with the name of the
// providing module, like i18n keys. A module may look up only services of itself, of a module it
// lists in `requires`, of a module it lists in `optional` (only with { optional: true }, and undefined when that module
// is absent for it), and of the core ("core.*"), so the provider is always registered first.
// Services provided by a module become visible only when its register() succeeds (like routes).
// Declarations: a module lists the services it offers in the `provides` field of module.json. When the field is there,
// provide() refuses a name that is not listed; a module without the field still works (deprecated: one warning, required
// from core 1.0). A consumer's service() refuses a name that its owner's manifest does not declare.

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
   * pending set first, then in the committed ones. optional: { module: usable }, the modules the consumer lists in
   * `optional`; usable is false when the module is disabled, incompatible or dropped by the cycle rule
   * (a skipped one has no committed services anyway). commit() publishes, abandon() drops the pending set.
   * decl: { provides: the module's own `provides` array or undefined (not declared), declaredBy(owner): the `provides` array
   * of another module's manifest or undefined (not installed or not declared), warn(message) }.
   */
  function scoped(moduleName, requires = {}, optional = {}, decl = {}) {
    const pending = new Map();
    let state = 'open'; // open -> committed | abandoned
    let warnedUndeclared = false;

    function provide(name, value) {
      checkName(name);
      if (state !== 'open') throw new Error(`Module "${moduleName}" cannot provide "${name}" now: services are provided during register()`);
      if (moduleName === CORE) throw new Error('A module cannot be named "core": the name is reserved for core services');
      if (name !== moduleName && !name.startsWith(`${moduleName}.`)) {
        throw new Error(`Module "${moduleName}" cannot provide "${name}": the name must start with "${moduleName}"`);
      }
      if (value === undefined || value === null) throw new Error(`Service "${name}": the value is missing`);
      if (decl.provides) {
        if (!decl.provides.includes(name)) throw new Error(`Module "${moduleName}" provides "${name}" but does not declare it: add it to "provides" in module.json`);
      } else if (!warnedUndeclared) {
        warnedUndeclared = true;
        decl.warn?.(`Module "${moduleName}" provides services without declaring them: add "provides": [...] to module.json (required from core 1.0)`);
      }
      if (committed.has(name) || pending.has(name)) throw new Error(`Service "${name}" is already provided`);
      pending.set(name, value);
    }

    function service(name, opts) {
      checkName(name);
      const owner = serviceOwner(name);
      const isOptionalOwner = owner !== moduleName && owner !== CORE && !Object.hasOwn(requires, owner) && Object.hasOwn(optional, owner);
      if (owner !== moduleName && owner !== CORE && !Object.hasOwn(requires, owner) && !isOptionalOwner) {
        throw new Error(`Module "${moduleName}" cannot use service "${name}": add "${owner}" to "requires" or "optional" in module.json`);
      }
      if (isOptionalOwner) {
        if (opts?.optional !== true) {
          throw new Error(`Module "${moduleName}" lists "${owner}" in "optional": use app.service("${name}", { optional: true }) and handle its absence`);
        }
      }
      if (owner !== moduleName && owner !== CORE) {
        const declared = decl.declaredBy?.(owner);
        if (declared && !declared.includes(name)) {
          throw new Error(`Module "${moduleName}" cannot use service "${name}": module "${owner}" does not declare it in "provides" in its module.json`);
        }
        if (isOptionalOwner && !optional[owner]) return undefined;
      }
      if (pending.has(name)) return pending.get(name);
      if (committed.has(name)) return committed.get(name);
      if (opts?.optional === true) return undefined;
      throw new Error(`Service "${name}" is not provided${owner === moduleName || owner === CORE ? '' : ` (is module "${owner}" loaded?)`}`);
    }

    return {
      provide,
      service,
      /** Declared names that register() did not provide (call after register() and before commit()). */
      unprovided() {
        return decl.provides ? decl.provides.filter((n) => !pending.has(n) && !committed.has(n)) : [];
      },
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
