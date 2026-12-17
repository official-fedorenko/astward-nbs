// The admin navigation: one flat list of links, no grouping. The admin module's own links (app.addBuiltinAdminLinks) come
// first, then the links modules add with app.adminLinks, in the order they were added.
//
// `section` on an app.adminLinks item is accepted and checked (a string) but does not affect the menu: modules written for
// core 0.5.0 declare it, and it is reserved for a possible grouping later.

const KEY_RE = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/; // the same shape as an i18n key (core/i18n.js)
const HREF_RE = /^\/admin(?:\/[A-Za-z0-9_~%-][A-Za-z0-9._~%-]*)*$/; // a relative path under /admin: no query, no ".." or "." segments, no "//"
const HREF_MAX = 200;

/** Why a link is unusable, or null when { href, key } are valid. */
export function linkProblem(link) {
  if (link === null || typeof link !== 'object') return 'not an object';
  if (typeof link.href !== 'string' || link.href.length > HREF_MAX || !HREF_RE.test(link.href)) return 'href must be a relative path starting with /admin';
  if (typeof link.key !== 'string' || !KEY_RE.test(link.key)) return 'key must be a dictionary key';
  if (link.section !== undefined && typeof link.section !== 'string') return 'section must be a string';
  return null;
}

/**
 * Creates the admin navigation holder.
 * - links: the array behind app.adminLinks (modules push { href, key, section? } into it);
 * - builtin: links of the admin module itself, added through addBuiltin and listed first;
 * - build(lang, path, t) makes the menu for one request.
 */
export function createAdminNav({ log }) {
  const links = [];
  const builtin = [];
  const warned = new Set();
  const warnOnce = (id, message) => {
    if (warned.has(id) || warned.size >= 200) return; // the set is bounded: links may come from data
    warned.add(id);
    log.warn(message);
  };

  /** Valid links in order (built-in first, then the modules'). Bad links and repeated hrefs are skipped with one warning. */
  function collect() {
    const out = [];
    const seen = new Set();
    for (const [list, own] of [[builtin, true], [links, false]]) {
      for (const link of list) {
        const problem = linkProblem(link);
        if (problem) { warnOnce(`bad|${String(link?.href).slice(0, 80)}|${String(link?.key).slice(0, 80)}`, `Admin menu: link ${JSON.stringify(String(link?.href).slice(0, 80))} ignored: ${problem}`); continue; }
        if (seen.has(link.href)) { warnOnce(`dup|${link.href}`, `Admin menu: link ${link.href} is added twice, the first one is used`); continue; }
        seen.add(link.href);
        out.push({ href: link.href, key: link.key, own });
      }
    }
    return out;
  }

  /**
   * The menu for one request: [{ href, label, current }], built-in links first, then the modules' in insertion order.
   * `current` marks the one link whose href is the longest that equals the path or is its parent.
   */
  function build(lang, path, t) {
    if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1); // /admin/log/ is the page /admin/log
    const all = collect();
    let best = null;
    for (const l of all) {
      if ((path === l.href || (l.href !== '/admin' && path.startsWith(`${l.href}/`))) && (!best || l.href.length > best.href.length)) best = l;
    }
    return all.map((l) => ({ href: l.href, label: t(lang, l.key), current: l === best }));
  }

  /** The deprecated flat list for themes that still render `extraLinks`: the links of modules only, no built-in ones. */
  function flat(lang, t) {
    return collect().filter((l) => !l.own).map((l) => ({ href: l.href, label: t(lang, l.key) }));
  }

  return {
    links,
    addBuiltin(items) { builtin.push(...items); },
    build,
    flat,
  };
}
