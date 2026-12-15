// Every shipped language pack must translate every interface string: the core dictionary and the dictionaries of the
// modules. A key is covered for a language when it is in the pack OR in the module's own i18n/<code>.json (a module may ship
// its own translations); placeholders must match in whichever source covers it, and a module's own dictionary must not carry
// keys that its English dictionary lacks. auth and admin are part of the template and always checked; other modules (files,
// pages, scheduler...) live in their own repositories, so they are checked only when their folder is present (a clean clone
// does not have them); folders that are not installed are checked with `node test/check-module-i18n.js <folder>`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { readPackDir } from '../core/langs.js';
import { ROOT as root, readDictionary, compareDictionaries } from './lib/packs-coverage.js';

// [{ source, owner, en, dir }] of the English dictionaries: the core and every installed module
async function englishSources() {
  const sources = [{ source: 'i18n/en.json', owner: null, dir: null, en: await readDictionary(join(root, 'i18n', 'en.json')) }];
  const modulesDir = join(root, 'modules');
  for (const name of readdirSync(modulesDir).sort()) {
    const en = await readDictionary(join(modulesDir, name, 'i18n', 'en.json'));
    if (en) sources.push({ source: `modules/${name}/i18n/en.json`, owner: name, dir: join(modulesDir, name, 'i18n'), en });
  }
  return sources;
}

test('the template modules have dictionaries (so the check below is not empty)', async () => {
  const sources = new Set((await englishSources()).map((e) => e.source));
  for (const s of ['i18n/en.json', 'modules/auth/i18n/en.json', 'modules/admin/i18n/en.json']) assert.ok(sources.has(s), `${s} is missing`);
});

const packs = readdirSync(join(root, 'packs')).filter((n) => existsSync(join(root, 'packs', n, 'pack.json'))).sort();
test('there are shipped packs', () => assert.ok(packs.includes('ru') && packs.includes('lt'), `packs: ${packs}`));

/** All problems of one language over the core and the installed modules, as "kind key (source): message" lines. */
async function problemsFor(code, kind) {
  const { messages } = await readPackDir(join(root, 'packs', code), { expectCode: code });
  const out = [];
  for (const { source, owner, dir, en } of await englishSources()) {
    const own = dir ? ((await readDictionary(join(dir, `${code}.json`))) ?? undefined) : undefined;
    for (const p of compareDictionaries({ en, pack: messages, own, owner })) {
      if (p.kind === kind) out.push(`${p.key} (${source}): ${p.message}`);
    }
  }
  return out;
}

for (const code of packs) {
  test(`pack ${code}: every key of the core and of the modules present is translated (pack or the module's own dictionary)`, async () => {
    const missing = await problemsFor(code, 'missing');
    assert.deepEqual(missing, [], `${code} lacks ${missing.length} key(s)`);
  });

  test(`pack ${code}: translations keep exactly the {placeholders} of the English text`, async () => {
    assert.deepEqual(await problemsFor(code, 'placeholders'), []);
  });

  test(`${code}: a module's own dictionary has no keys that its English dictionary lacks and no foreign prefix`, async () => {
    assert.deepEqual(await problemsFor(code, 'extra'), []);
    assert.deepEqual(await problemsFor(code, 'prefix'), []);
  });

  test(`pack ${code}: no translation is left identical to an empty string`, async () => {
    const { messages } = await readPackDir(join(root, 'packs', code), { expectCode: code });
    assert.deepEqual(Object.entries(messages).filter(([, v]) => !v.trim()).map(([k]) => k), []);
  });
}
