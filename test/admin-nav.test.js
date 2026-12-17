import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAdminNav, linkProblem } from '../core/admin-nav.js';
import { createViews } from '../core/views.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const t = (lang, key) => `${lang}:${key}`;
const make = () => {
  const warnings = [];
  const nav = createAdminNav({ log: { warn: (m) => warnings.push(m) } });
  return { nav, warnings };
};
const hrefs = (menu) => menu.map((l) => l.href);

test('the menu is a flat list: built-in links first, then the modules\' in insertion order, labels from the dictionary', () => {
  const { nav } = make();
  nav.links.push({ href: '/admin/fleet', key: 'fleet.nav', section: 'business' }, { href: '/admin/pages', key: 'pages.nav', section: 'content' });
  nav.addBuiltin([{ href: '/admin', key: 'admin.nav.users' }, { href: '/admin/log', key: 'admin.nav.log' }]);
  nav.links.push({ href: '/admin/employees', key: 'employees.nav', section: 'people' });
  const out = nav.build('en', '/x', t);
  assert.deepEqual(hrefs(out), ['/admin', '/admin/log', '/admin/fleet', '/admin/pages', '/admin/employees']);
  assert.deepEqual(out[2], { href: '/admin/fleet', label: 'en:fleet.nav', current: false });
  assert.equal(out[0].section, undefined, 'the menu has no sections');
});

test('the modules\' flat list for old themes (extraLinks) has no built-in links', () => {
  const { nav } = make();
  nav.links.push({ href: '/admin/audit', key: 'x.audit', section: 'system' });
  nav.addBuiltin([{ href: '/admin/log', key: 'admin.nav.log' }]);
  assert.deepEqual(nav.flat('ru', t), [{ href: '/admin/audit', label: 'ru:x.audit' }]);
});

test('the menu is empty without links', () => {
  const { nav } = make();
  assert.deepEqual(nav.build('en', '/', t), []);
});

test('section is accepted whatever its value (a string), never changes the order and never warns', () => {
  const { nav, warnings } = make();
  nav.links.push(
    { href: '/admin/old', key: 'old.nav' },
    { href: '/admin/typo', key: 'typo.nav', section: 'bussiness' },
    { href: '/admin/ok', key: 'ok.nav', section: 'people' },
    { href: '/admin/empty', key: 'empty.nav', section: '' },
  );
  for (let i = 0; i < 3; i++) assert.deepEqual(hrefs(nav.build('en', '/', t)), ['/admin/old', '/admin/typo', '/admin/ok', '/admin/empty']);
  assert.deepEqual(warnings, []);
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
  assert.deepEqual(hrefs(nav.build('en', '/', t)), ['/admin/fine', '/admin/fine/sub-page_2']);
  const count = warnings.length;
  assert.ok(count > 0);
  nav.build('en', '/', t);
  assert.equal(warnings.length, count, 'the same problems are not logged again on the next request');
});

test('a link added twice is used once (the first), with one warning', () => {
  const { nav, warnings } = make();
  nav.links.push({ href: '/admin/a', key: 'a.one', section: 'content' }, { href: '/admin/a', key: 'a.two', section: 'people' });
  assert.deepEqual(nav.build('en', '/', t).map((l) => l.label), ['en:a.one']);
  nav.build('en', '/', t);
  assert.equal(warnings.length, 1);
});

test('the current link is the longest href that equals the path or is its parent', () => {
  const { nav } = make();
  nav.addBuiltin([{ href: '/admin', key: 'u' }, { href: '/admin/themes', key: 'th' }]);
  nav.links.push({ href: '/admin/themes/colors', key: 'c' }, { href: '/admin/log', key: 'l' });
  const current = (path) => nav.build('en', path, t).filter((l) => l.current).map((l) => l.href);
  assert.deepEqual(current('/admin/themes/colors/edit'), ['/admin/themes/colors']);
  assert.deepEqual(current('/admin'), ['/admin'], '/admin matches only itself, not its children');
  assert.deepEqual(current('/admin/themes'), ['/admin/themes']);
  assert.deepEqual(current('/admin/themes/other'), ['/admin/themes']);
  assert.deepEqual(current('/admin/themesx'), [], 'a path that only starts with the same letters is not the page');
  assert.deepEqual(current('/admin/unknown'), []);
});

test('a trailing slash in the path does not change the current link', () => {
  const { nav } = make();
  nav.addBuiltin([{ href: '/admin', key: 'u' }, { href: '/admin/log', key: 'l' }]);
  const current = (path) => nav.build('en', path, t).filter((l) => l.current).map((l) => l.href);
  assert.deepEqual(current('/admin/log/'), ['/admin/log']);
  assert.deepEqual(current('/admin/log/more/'), ['/admin/log']);
  assert.deepEqual(current('/admin/'), ['/admin']);
  assert.deepEqual(current('/'), []);
});

// --- the stock admin menu partial (modules/admin) rendered with the default theme ---

test('the stock menu is a plain list: escaped labels, the current page marked, no sections', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nbs-nav-'));
  try {
    writeFileSync(join(dir, 'index.html'), '{{> admin-menu}}');
    const views = createViews({ dirs: [dir, join(REPO, 'modules', 'admin', 'views'), join(REPO, 'themes', 'default', 'views')] });
    const adminMenu = [
      { href: '/admin', label: 'Users', current: false },
      { href: '/admin/p', label: '<script>alert(1)</script>', current: true },
      { href: '/admin/q', label: "it's", current: false },
    ];
    const html = await views.render('index', { adminMenu, hasUiLangs: false, extraLinks: [{ href: '/admin/legacy', label: 'Legacy' }] }, { t: (k) => k });
    assert.match(html, /<ul class="menu">\s*<li><a href="\/admin">Users<\/a><\/li>/);
    assert.match(html, /<a href="\/admin\/p" aria-current="page">&lt;script&gt;alert\(1\)&lt;\/script&gt;<\/a>/);
    assert.match(html, /<a href="\/admin\/q">it&#39;s<\/a>/);
    assert.ok(!html.includes('<script>'));
    assert.equal((html.match(/aria-current/g) ?? []).length, 1);
    assert.ok(!html.includes('<details') && !html.includes('<summary'), 'no sections');
    assert.ok(!html.includes('/admin/legacy'), 'the stock menu uses adminMenu, not the deprecated flat list');
    assert.ok(html.indexOf('>Users<') < html.indexOf('&lt;script&gt;'), 'the given order is kept');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
