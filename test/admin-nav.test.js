import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAdminNav, ADMIN_SECTIONS, linkProblem } from '../core/admin-nav.js';
import { createViews } from '../core/views.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const t = (lang, key) => `${lang}:${key}`;
const make = () => {
  const warnings = [];
  const nav = createAdminNav({ log: { warn: (m) => warnings.push(m) } });
  return { nav, warnings };
};
const names = (sections) => sections.map((s) => s.key);

test('the section list: fixed order, "other" last', () => {
  assert.deepEqual([...ADMIN_SECTIONS], ['system', 'appearance', 'content', 'people', 'business', 'other']);
});

test('links are grouped by section, sections in the core order, links in insertion order', () => {
  const { nav } = make();
  nav.links.push(
    { href: '/admin/fleet', key: 'fleet.nav', section: 'business' },
    { href: '/admin/pages', key: 'pages.nav', section: 'content' },
    { href: '/admin/employees', key: 'employees.nav', section: 'people' },
    { href: '/admin/files', key: 'files.nav', section: 'content' },
  );
  const out = nav.build('en', '/admin/x', t);
  assert.deepEqual(names(out), ['content', 'people', 'business']);
  assert.deepEqual(out[0].links.map((l) => l.href), ['/admin/pages', '/admin/files']);
  assert.equal(out[0].title, 'en:site.admin_section.content');
  assert.equal(out[0].links[0].label, 'en:pages.nav');
});

test('built-in links come first inside their section; the flat list has the modules\' links only', () => {
  const { nav } = make();
  nav.links.push({ href: '/admin/audit', key: 'x.audit', section: 'system' });
  nav.addBuiltin([{ href: '/admin/log', key: 'admin.nav.log', section: 'system' }]);
  assert.deepEqual(nav.build('en', '/', t)[0].links.map((l) => l.href), ['/admin/log', '/admin/audit']);
  assert.deepEqual(nav.flat('ru', t), [{ href: '/admin/audit', label: 'ru:x.audit' }]);
});

test('empty sections are not shown', () => {
  const { nav } = make();
  assert.deepEqual(nav.build('en', '/', t), []);
  nav.links.push({ href: '/admin/a', key: 'a.nav', section: 'appearance' });
  assert.deepEqual(names(nav.build('en', '/', t)), ['appearance']);
});

test('the old shape { href, key } and an unknown section fall into "other", an unknown name warns once', () => {
  const { nav, warnings } = make();
  nav.links.push(
    { href: '/admin/old', key: 'old.nav' },
    { href: '/admin/typo', key: 'typo.nav', section: 'bussiness' },
    { href: '/admin/typo2', key: 'typo2.nav', section: 'bussiness' },
    { href: '/admin/ok', key: 'ok.nav', section: 'people' },
  );
  for (let i = 0; i < 3; i++) {
    const out = nav.build('en', '/', t);
    assert.deepEqual(names(out), ['people', 'other']);
    assert.deepEqual(out[1].links.map((l) => l.href), ['/admin/old', '/admin/typo', '/admin/typo2']);
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /unknown section "bussiness".*\/admin\/typo/);
});

test('href and key are validated: a bad link is skipped with one warning, the rest stay', () => {
  const { nav, warnings } = make();
  const bad = [
    { href: 'https://evil.example/', key: 'a.b' }, { href: '//evil.example', key: 'a.b' }, { href: '/other', key: 'a.b' },
    { href: '/administrator', key: 'a.b' }, { href: '/admin/../etc', key: 'a.b' }, { href: '/admin/a?x=1', key: 'a.b' },
    { href: '/admin/a b', key: 'a.b' }, { href: '/admin/a\\b', key: 'a.b' }, { href: '/admin/', key: 'a.b' }, { href: '/admin/' + 'a'.repeat(300), key: 'a.b' },
    { href: 'javascript:alert(1)', key: 'a.b' }, { href: '/admin/ok', key: '<b>x</b>' }, { href: '/admin/ok', key: '' }, { href: '/admin/ok' },
    { key: 'a.b' }, { href: '/admin/ok', key: 'a.b', section: 5 }, null, 'text',
  ];
  for (const link of bad) assert.notEqual(linkProblem(link), null, JSON.stringify(link));
  nav.links.push(...bad, { href: '/admin/fine', key: 'fine.nav', section: 'content' }, { href: '/admin/fine/sub-page_2', key: 'fine.sub', section: 'content' });
  const first = nav.build('en', '/', t);
  assert.deepEqual(first.map((s) => s.links.map((l) => l.href)), [['/admin/fine', '/admin/fine/sub-page_2']]);
  const count = warnings.length;
  assert.ok(count > 0);
  nav.build('en', '/', t);
  assert.equal(warnings.length, count, 'the same problems are not logged again on the next request');
});

test('a link added twice is used once', () => {
  const { nav, warnings } = make();
  nav.links.push({ href: '/admin/a', key: 'a.one', section: 'content' }, { href: '/admin/a', key: 'a.two', section: 'people' });
  const out = nav.build('en', '/', t);
  assert.deepEqual(out.map((s) => [s.key, s.links.map((l) => l.label)]), [['content', ['en:a.one']]]);
  assert.equal(warnings.length, 1);
});

test('the section of the current page is marked and open; the longest matching href wins', () => {
  const { nav } = make();
  nav.addBuiltin([{ href: '/admin', key: 'u', section: 'people' }, { href: '/admin/themes', key: 'th', section: 'appearance' }]);
  nav.links.push({ href: '/admin/themes/colors', key: 'c', section: 'content' }, { href: '/admin/log', key: 'l', section: 'system' });
  const at = (path) => nav.build('en', path, t);
  let out = at('/admin/themes/colors/edit');
  assert.deepEqual(out.map((s) => [s.key, s.current, s.open]), [['system', false, false], ['appearance', false, false], ['content', true, true], ['people', false, false]]);
  assert.deepEqual(out.flatMap((s) => s.links).filter((l) => l.current).map((l) => l.href), ['/admin/themes/colors']);
  out = at('/admin');
  assert.deepEqual(out.filter((s) => s.current).map((s) => s.key), ['people'], '/admin matches only itself, not its children');
  out = at('/admin/themes');
  assert.deepEqual(out.filter((s) => s.current).map((s) => s.key), ['appearance']);
  out = at('/admin/themesx');
  assert.deepEqual(out.filter((s) => s.current), [], 'a path that only starts with the same letters is not the page');
  assert.ok(out.every((s) => s.open), 'when no link matches, every section is open');
});

test('a trailing slash in the path does not change the current link', () => {
  const { nav } = make();
  nav.addBuiltin([{ href: '/admin', key: 'u', section: 'people' }, { href: '/admin/log', key: 'l', section: 'system' }]);
  const current = (path) => nav.build('en', path, t).flatMap((s) => s.links).filter((l) => l.current).map((l) => l.href);
  assert.deepEqual(current('/admin/log/'), ['/admin/log']);
  assert.deepEqual(current('/admin/log/more/'), ['/admin/log']);
  assert.deepEqual(current('/admin/'), ['/admin']);
  assert.deepEqual(current('/'), []);
});

// --- the stock admin menu partial (modules/admin) rendered with the default theme ---

test('the stock menu renders section headings and links, escapes them and marks the current page', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nbs-nav-'));
  try {
    writeFileSync(join(dir, 'index.html'), '{{> admin-menu}}');
    const views = createViews({ dirs: [dir, join(REPO, 'modules', 'admin', 'views'), join(REPO, 'themes', 'default', 'views')] });
    const adminNav = [
      { key: 'content', title: 'Con<tent> & "co"', current: true, open: true, links: [{ href: '/admin/p', label: '<script>alert(1)</script>', current: true }, { href: '/admin/q', label: "it's", current: false }] },
      { key: 'people', title: 'People', current: false, open: false, links: [{ href: '/admin', label: 'Users', current: false }] },
    ];
    const html = await views.render('index', { adminNav, hasUiLangs: false, extraLinks: [{ href: '/admin/legacy', label: 'Legacy' }] }, { t: (k) => k });
    assert.match(html, /<details class="nav-section" open="open">\s*<summary>Con&lt;tent&gt; &amp; &quot;co&quot;<\/summary>/);
    assert.match(html, /<details class="nav-section">\s*<summary>People<\/summary>/);
    assert.match(html, /<a href="\/admin\/p" aria-current="page">&lt;script&gt;alert\(1\)&lt;\/script&gt;<\/a>/);
    assert.match(html, /<a href="\/admin\/q">it&#39;s<\/a>/);
    assert.ok(!html.includes('<script>'));
    assert.equal((html.match(/aria-current/g) ?? []).length, 1);
    assert.ok(!html.includes('/admin/legacy'), 'the stock menu uses the sections, not the deprecated flat list');
    assert.ok(html.indexOf('Con&lt;tent') < html.indexOf('>People<'), 'sections keep the given order');
    assert.ok(!(await views.render('index', { adminNav: [], hasUiLangs: false }, { t: (k) => k })).includes('<details'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
