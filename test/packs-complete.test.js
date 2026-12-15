// Every shipped language pack must translate every interface string: the core dictionary and the dictionaries of the
// modules. auth and admin are part of the template and always checked; other modules (files, pages, scheduler...) live in
// their own repositories, so they are checked only when their folder is present (a clean clone does not have them).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPackDir } from '../core/langs.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
const placeholders = (text) => [...text.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]).sort();

// [{ source, key, text }] of the English dictionaries
function englishEntries() {
  const sources = [{ source: 'i18n/en.json', file: join(root, 'i18n', 'en.json') }];
  const modulesDir = join(root, 'modules');
  for (const name of readdirSync(modulesDir).sort()) {
    const file = join(modulesDir, name, 'i18n', 'en.json');
    if (existsSync(file)) sources.push({ source: `modules/${name}/i18n/en.json`, file });
  }
  return sources.flatMap(({ source, file }) => Object.entries(readJson(file)).map(([key, text]) => ({ source, key, text })));
}

test('the template modules have dictionaries (so the check below is not empty)', () => {
  const sources = new Set(englishEntries().map((e) => e.source));
  for (const s of ['i18n/en.json', 'modules/auth/i18n/en.json', 'modules/admin/i18n/en.json']) assert.ok(sources.has(s), `${s} is missing`);
});

const packs = readdirSync(join(root, 'packs')).filter((n) => existsSync(join(root, 'packs', n, 'pack.json'))).sort();
test('there are shipped packs', () => assert.ok(packs.includes('ru') && packs.includes('lt'), `packs: ${packs}`));

for (const code of packs) {
  test(`pack ${code}: is valid and translates every key of the core and of the modules present`, async () => {
    const { messages } = await readPackDir(join(root, 'packs', code), { expectCode: code });
    const missing = englishEntries().filter((e) => !(e.key in messages)).map((e) => `${e.key} (${e.source})`);
    assert.deepEqual(missing, [], `packs/${code}/messages.json lacks ${missing.length} key(s)`);
  });

  test(`pack ${code}: translations keep exactly the {placeholders} of the English text`, async () => {
    const { messages } = await readPackDir(join(root, 'packs', code), { expectCode: code });
    const wrong = [];
    for (const { key, text } of englishEntries()) {
      if (typeof messages[key] === 'string' && placeholders(messages[key]).join() !== placeholders(text).join()) {
        wrong.push(`${key}: English {${placeholders(text)}}, ${code} {${placeholders(messages[key])}}`);
      }
    }
    assert.deepEqual(wrong, []);
  });

  test(`pack ${code}: no translation is left identical to an empty string`, async () => {
    const { messages } = await readPackDir(join(root, 'packs', code), { expectCode: code });
    assert.deepEqual(Object.entries(messages).filter(([, v]) => !v.trim()).map(([k]) => k), []);
  });
}
