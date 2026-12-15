// Translation coverage of a module: every key of its English dictionary must exist for each checked language, either in the
// shipped language pack (packs/<code>/messages.json) or in the module's own i18n/<code>.json, with the same {placeholders}.
// Pure Node, no runtime cost: used by test/packs-complete.test.js and by the CLI test/check-module-i18n.js (also for module
// folders that are not installed in this project).
import { readFile } from 'node:fs/promises';
import { readdirSync, existsSync } from 'node:fs';
import { join, basename, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPackDir } from '../../core/langs.js';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const PACKS_DIR = join(ROOT, 'packs');

/** The language codes of the shipped packs: the folders of packs/ that have a pack.json (sorted). */
export function shippedCodes(packsDir = PACKS_DIR) {
  return readdirSync(packsDir).filter((n) => existsSync(join(packsDir, n, 'pack.json'))).sort();
}

export const placeholders = (text) => [...text.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]).sort();
const samePlaceholders = (a, b) => placeholders(a).join() === placeholders(b).join();
const describe = (text) => `{${placeholders(text)}}`;

/** Reads a flat "key: string" JSON dictionary. Returns null when the file does not exist; throws a clear error otherwise. */
export async function readDictionary(file) {
  let text;
  try { text = await readFile(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  let data;
  try { data = JSON.parse(text.replace(/^\uFEFF/, '')); } catch (e) { throw new Error(`${file}: invalid JSON (${e.message})`); }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${file}: expected a "key: string" object`);
  for (const [key, value] of Object.entries(data)) if (typeof value !== 'string') throw new Error(`${file}: value of key "${key}" must be a string`);
  return data;
}

/** The messages of the shipped packs: { ru: {...}, lt: {...} } (validated by readPackDir). codes defaults to every shipped pack. */
export async function readShippedPacks(codes = shippedCodes(), packsDir = PACKS_DIR) {
  const packs = {};
  for (const code of codes) packs[code] = (await readPackDir(join(packsDir, code), { expectCode: code })).messages;
  return packs;
}

/**
 * Compares one English dictionary with the translations of one language. Arguments: en (required), pack (messages of the
 * language pack or undefined), own (the module's own i18n/<code>.json or undefined), owner (module name: when given, keys
 * must start with "<owner>.", in both dictionaries). Returns problems [{ kind, key, message }]:
 *   missing      the key is in neither the pack nor the module's own dictionary
 *   placeholders a translation (in the pack or in the own dictionary, whichever has it) differs in {placeholders}
 *   extra        the own dictionary has a key that the English one lacks
 *   prefix       a key of the English or of the own dictionary does not start with "<owner>."
 */
export function compareDictionaries({ en, pack, own, owner }) {
  const problems = [];
  for (const [key, text] of Object.entries(en)) {
    if (owner && !key.startsWith(`${owner}.`)) problems.push({ kind: 'prefix', key, message: `English key must start with "${owner}."` });
    const sources = [['pack', pack], ['module dictionary', own]].filter(([, dict]) => dict && typeof dict[key] === 'string');
    if (!sources.length) { problems.push({ kind: 'missing', key, message: 'no translation' }); continue; }
    for (const [label, dict] of sources) {
      if (!samePlaceholders(dict[key], text)) problems.push({ kind: 'placeholders', key, message: `${label}: English ${describe(text)}, translation ${describe(dict[key])}` });
    }
  }
  if (own) {
    for (const key of Object.keys(own)) {
      if (!(key in en)) problems.push({ kind: 'extra', key, message: 'not in the English dictionary' });
      if (owner && !key.startsWith(`${owner}.`)) problems.push({ kind: 'prefix', key, message: `must start with "${owner}."` });
    }
  }
  return problems;
}

/**
 * Checks one module folder (it may live anywhere: the folder need not be installed). Options: codes (languages to check;
 * default: every shipped pack), packs ({code: messages}; read from the shipped packs when omitted). Returns { name, hasEnglish, languages: {code: problems[]} }.
 * A dictionary that cannot be read is reported as one problem of kind "invalid" for the language.
 */
export async function checkModuleFolder(dir, { codes = shippedCodes(), packs } = {}) {
  const folder = resolve(dir);
  let name = basename(folder);
  const manifest = await readDictionaryLike(join(folder, 'module.json'));
  if (manifest && typeof manifest.name === 'string') name = manifest.name;
  const en = await readDictionary(join(folder, 'i18n', 'en.json'));
  const result = { name, hasEnglish: Boolean(en), languages: {} };
  if (!en) return result;
  const shipped = packs ?? await readShippedPacks(codes);
  for (const code of codes) {
    try {
      const own = (await readDictionary(join(folder, 'i18n', `${code}.json`))) ?? undefined;
      result.languages[code] = compareDictionaries({ en, pack: shipped[code], own, owner: name });
    } catch (e) {
      result.languages[code] = [{ kind: 'invalid', key: '', message: e.message }];
    }
  }
  return result;
}

async function readDictionaryLike(file) {
  try { return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')); } catch { return null; }
}

/** Text report of checkModuleFolder() results: one block per module, one line per problem. */
export function formatReport(dir, result) {
  if (!result.hasEnglish) return `${dir} (${result.name}): no i18n/en.json, nothing to check`;
  const lines = [];
  for (const [code, problems] of Object.entries(result.languages)) {
    if (!problems.length) { lines.push(`  ${code}: ok`); continue; }
    lines.push(`  ${code}: ${problems.length} problem(s)`);
    for (const p of problems) lines.push(`    ${p.kind}${p.key ? ` ${p.key}` : ''}: ${p.message}`);
  }
  return [`${dir} (${result.name}):`, ...lines].join('\n');
}

export const hasProblems = (result) => Object.values(result.languages).some((p) => p.length > 0);
