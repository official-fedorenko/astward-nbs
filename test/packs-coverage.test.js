// The rules of test/lib/packs-coverage.js and the CLI test/check-module-i18n.js, on synthetic modules.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { compareDictionaries, checkModuleFolder, hasProblems, readShippedPacks, shippedCodes } from './lib/packs-coverage.js';
import { loadI18n } from '../core/i18n.js';

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'check-module-i18n.js');
const en = { 'demo.hello': 'Hello, {name}', 'demo.bye': 'Bye' };
const kinds = (problems) => problems.map((p) => `${p.kind}:${p.key}`).sort();

test('compareDictionaries: a key missing everywhere is reported', () => {
  assert.deepEqual(kinds(compareDictionaries({ en, pack: { 'demo.bye': 'Poka' } })), ['missing:demo.hello']);
});

test('compareDictionaries: the module dictionary covers a key the pack lacks', () => {
  const own = { 'demo.hello': 'Privet, {name}', 'demo.bye': 'Poka' };
  assert.deepEqual(compareDictionaries({ en, pack: {}, own, owner: 'demo' }), []);
});

test('compareDictionaries: the pack covers a key the module dictionary lacks', () => {
  assert.deepEqual(compareDictionaries({ en, pack: { 'demo.hello': 'Privet, {name}', 'demo.bye': 'Poka' }, own: {}, owner: 'demo' }), []);
});

test('compareDictionaries: a placeholder mismatch in the module dictionary fails (even when the pack is fine)', () => {
  const own = { 'demo.hello': 'Privet, {user}', 'demo.bye': 'Poka' };
  const pack = { 'demo.hello': 'Privet, {name}' };
  assert.deepEqual(kinds(compareDictionaries({ en, pack, own, owner: 'demo' })), ['placeholders:demo.hello']);
});

test('compareDictionaries: a missing or extra placeholder in the pack fails', () => {
  assert.deepEqual(kinds(compareDictionaries({ en, pack: { 'demo.hello': 'Privet', 'demo.bye': 'Poka {x}' } })), ['placeholders:demo.bye', 'placeholders:demo.hello']);
});

test('compareDictionaries: keys that are not in the English dictionary fail', () => {
  const own = { 'demo.hello': 'Privet, {name}', 'demo.bye': 'Poka', 'demo.extra': 'Lishnee' };
  assert.deepEqual(kinds(compareDictionaries({ en, own, owner: 'demo' })), ['extra:demo.extra']);
});

test('compareDictionaries: a key outside the module prefix fails', () => {
  const own = { 'demo.hello': 'Privet, {name}', 'demo.bye': 'Poka', 'other.x': 'x' };
  assert.deepEqual(kinds(compareDictionaries({ en, own, owner: 'demo' })), ['extra:other.x', 'prefix:other.x']);
});

test('compareDictionaries: English keys outside the module prefix fail (so the module author learns before load time)', () => {
  const badEn = { 'demo.hello': 'Hello', 'hello': 'Hi' };
  assert.deepEqual(kinds(compareDictionaries({ en: badEn, pack: { hello: 'Privet' }, own: { 'demo.hello': 'Privet' }, owner: 'demo' })), ['prefix:hello']);
  assert.deepEqual(compareDictionaries({ en: badEn, pack: { hello: 'Privet', 'demo.hello': 'Privet' } }), [], 'no owner (the core dictionary): no prefix rule');
});

let dir;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'nbs-i18n-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function makeModule(name, files) {
  const mod = join(dir, name);
  mkdirSync(join(mod, 'i18n'), { recursive: true });
  writeFileSync(join(mod, 'module.json'), JSON.stringify({ name }));
  for (const [file, data] of Object.entries(files)) writeFileSync(join(mod, 'i18n', file), typeof data === 'string' ? data : JSON.stringify(data));
  return mod;
}
const ru = { 'demo.hello': 'Privet, {name}', 'demo.bye': 'Poka' };
const lt = { 'demo.hello': 'Labas, {name}', 'demo.bye': 'Viso gero' };
const run = (...args) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args], { encoding: 'utf8' });

test('checkModuleFolder: a module that ships ru and lt is fully covered', async () => {
  const mod = makeModule('demo', { 'en.json': en, 'ru.json': ru, 'lt.json': lt });
  const result = await checkModuleFolder(mod, { packs: { ru: {}, lt: {} } });
  assert.equal(result.name, 'demo');
  assert.equal(hasProblems(result), false);
});

test('checkModuleFolder: reports the language that is not covered, and an unreadable dictionary', async () => {
  const mod = makeModule('demo', { 'en.json': en, 'ru.json': ru, 'lt.json': '{ not json' });
  const result = await checkModuleFolder(mod, { packs: { ru: {}, lt: {} } });
  assert.deepEqual(result.languages.ru, []);
  assert.deepEqual(result.languages.lt.map((p) => p.kind), ['invalid']);
});

test('checkModuleFolder: a module without an English dictionary has nothing to check', async () => {
  const mod = join(dir, 'bare');
  mkdirSync(mod);
  const result = await checkModuleFolder(mod, { packs: { ru: {}, lt: {} } });
  assert.equal(result.hasEnglish, false);
  assert.equal(hasProblems(result), false);
});

test('a module dictionary is really loaded by the core, and the language pack wins on overlap', async () => {
  const mod = makeModule('demo', { 'en.json': en, 'ru.json': ru });
  const packsDir = join(dir, 'packs');
  mkdirSync(join(packsDir, 'ru'), { recursive: true });
  writeFileSync(join(packsDir, 'ru', 'messages.json'), JSON.stringify({ 'demo.bye': 'Do svidaniya' }));
  const coreDir = join(dir, 'core-i18n');
  mkdirSync(coreDir);
  const { t } = await loadI18n({ langs: ['en', 'ru'], defaultLang: 'en', dir: coreDir, modules: [{ name: 'demo', dir: mod }], packsDir, log: { warn() {}, error() {} } });
  assert.equal(t('ru', 'demo.hello', { name: 'Anna' }), 'Privet, Anna');
  assert.equal(t('ru', 'demo.bye'), 'Do svidaniya');
});

test('CLI: exit 0 when the module covers ru and lt itself', () => {
  const mod = makeModule('demo', { 'en.json': en, 'ru.json': ru, 'lt.json': lt });
  const r = run(mod);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /ru: ok/);
  assert.match(r.stdout, /lt: ok/);
});

test('CLI: exit 1 and the missing key per language', () => {
  const mod = makeModule('demo', { 'en.json': en, 'ru.json': ru, 'lt.json': { 'demo.bye': 'Viso gero' } });
  const r = run(mod);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /lt: 1 problem/);
  assert.match(r.stdout, /missing demo\.hello/);
  assert.match(r.stdout, /ru: ok/);
});

test('CLI: exit 1 on a placeholder mismatch and on extra keys, and one bad folder fails the whole run', () => {
  const bad = makeModule('bad', { 'en.json': { 'bad.x': 'X {n}' }, 'ru.json': { 'bad.x': 'X {m}', 'bad.y': 'Y' }, 'lt.json': { 'bad.x': 'X {n}' } });
  const good = makeModule('demo', { 'en.json': en, 'ru.json': ru, 'lt.json': lt });
  const r = run(good, bad);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /placeholders bad\.x/);
  assert.match(r.stdout, /extra bad\.y/);
});

test('CLI: usage error gives 2, a folder that does not exist gives 1', () => {
  assert.equal(run().status, 2);
  assert.equal(run(join(dir, 'nope')).status, 1);
});

test('shippedCodes: the folders of packs/ with a pack.json, sorted; other folders and files are ignored', () => {
  const packsDir = join(dir, 'packs');
  for (const code of ['lt', 'de']) { mkdirSync(join(packsDir, code), { recursive: true }); writeFileSync(join(packsDir, code, 'pack.json'), '{}'); }
  mkdirSync(join(packsDir, 'junk'));
  writeFileSync(join(packsDir, 'README.md'), 'x');
  assert.deepEqual(shippedCodes(packsDir), ['de', 'lt']);
  assert.deepEqual(shippedCodes(), ['lt', 'ru'], 'the real packs/ folder of the template');
});

test('checkModuleFolder: checks every shipped pack by default (a third pack needs no code change), explicit codes win', async () => {
  const packsDir = join(dir, 'packs');
  for (const code of ['ru', 'lt', 'de']) {
    mkdirSync(join(packsDir, code), { recursive: true });
    writeFileSync(join(packsDir, code, 'pack.json'), JSON.stringify({ code, title: code, version: '1.0.0' }));
    writeFileSync(join(packsDir, code, 'messages.json'), '{}');
  }
  const codes = shippedCodes(packsDir);
  assert.deepEqual(codes, ['de', 'lt', 'ru']);
  const packs = await readShippedPacks(codes, packsDir);
  const mod = makeModule('demo', { 'en.json': en, 'ru.json': ru, 'lt.json': lt });
  const all = await checkModuleFolder(mod, { codes, packs });
  assert.deepEqual(Object.keys(all.languages).sort(), ['de', 'lt', 'ru']);
  assert.deepEqual(kinds(all.languages.de), ['missing:demo.bye', 'missing:demo.hello']);
  assert.equal(hasProblems(all), true);
  const some = await checkModuleFolder(mod, { codes: ['ru', 'lt'], packs });
  assert.deepEqual(Object.keys(some.languages), ['ru', 'lt']);
  assert.equal(hasProblems(some), false);
  const byDefault = await checkModuleFolder(mod, { packs: await readShippedPacks() });
  assert.deepEqual(Object.keys(byDefault.languages), shippedCodes());
});

test('CLI: reports a key without the module prefix in the English dictionary', () => {
  const mod = makeModule('demo', { 'en.json': { 'demo.a': 'A', stray: 'S' }, 'ru.json': { 'demo.a': 'A', stray: 'S' }, 'lt.json': { 'demo.a': 'A', stray: 'S' } });
  const r = run(mod);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /prefix stray/);
});

test('the shipped packs are readable by the checker', async () => {
  const packs = await readShippedPacks();
  assert.ok(Object.keys(packs.ru).length > 0 && Object.keys(packs.lt).length > 0);
});
