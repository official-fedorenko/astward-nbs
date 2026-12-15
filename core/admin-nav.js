// The admin navigation: links added by modules (app.adminLinks) grouped into sections.
// Modules stay separate; a module only says in which section its admin page belongs. A section with no links is not shown.
//
// To add a section: append its name to ADMIN_SECTIONS (the order is the display order, "other" stays last) and add the
// dictionary key `site.admin_section.<name>` to i18n/en.json (and to every shipped language pack).

/** Section names in display order. "other" is the fallback for a missing or unknown section and is always last. */
export const ADMIN_SECTIONS = Object.freeze(['system', 'appearance', 'content', 'people', 'business', 'other']);
export const FALLBACK_SECTION = 'other';
export const sectionTitleKey = (section) => `site.admin_section.${section}`;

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
 * - links: the array behind app.adminLinks (modules push { href, key, section } into it);
 * - builtin: links of the admin module itself, added through addBuiltin and listed first;
 * - build(lang, path, t) groups everything for one request.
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

  /** Valid links in order (built-in first, then the modules'), with the section resolved. Bad links are skipped with one warning. */
  function collect() {
    const out = [];
    const seen = new Set();
    for (const [list, own] of [[builtin, true], [links, false]]) {
      for (const link of list) {
        const problem = linkProblem(link);
        if (problem) { warnOnce(`bad|${String(link?.href).slice(0, 80)}|${String(link?.key).slice(0, 80)}`, `Admin menu: link ${JSON.stringify(String(link?.href).slice(0, 80))} ignored: ${problem}`); continue; }
        if (seen.has(link.href)) { warnOnce(`dup|${link.href}`, `Admin menu: link ${link.href} is added twice, the first one is used`); continue; }
        seen.add(link.href);
        let section = link.section ?? FALLBACK_SECTION;
        if (!ADMIN_SECTIONS.includes(section)) {
          warnOnce(`section|${String(section).slice(0, 40)}`, `Admin menu: unknown section ${JSON.stringify(String(section).slice(0, 40))} (link ${link.href}), using "${FALLBACK_SECTION}". Sections: ${ADMIN_SECTIONS.join(', ')}`);
          section = FALLBACK_SECTION;
        }
        out.push({ href: link.href, key: link.key, section, own });
      }
    }
    return out;
  }

  /**
   * The sections of the menu for one request: [{ key, title, current, open, links: [{ href, label, current }] }].
   * Only sections with at least one link; the section of the current page is `current` and `open`
   * (when no link matches the page, every section is open). Inside a section links keep the order they were added in.
   */
  function build(lang, path, t) {
    if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1); // /admin/log/ is the page /admin/log
    const all = collect();
    // The current link is the longest href that equals the path or is its parent ("/admin" itself matches only exactly).
    let best = null;
    for (const l of all) {
      if ((path === l.href || (l.href !== '/admin' && path.startsWith(`${l.href}/`))) && (!best || l.href.length > best.href.length)) best = l;
    }
    const sections = [];
    for (const key of ADMIN_SECTIONS) {
      const items = all.filter((l) => l.section === key);
      if (items.length === 0) continue;
      sections.push({
        key, title: t(lang, sectionTitleKey(key)), current: best?.section === key, open: false,
        links: items.map((l) => ({ href: l.href, label: t(lang, l.key), current: l === best })),
      });
    }
    for (const s of sections) s.open = best === null || s.current;
    return sections;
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
