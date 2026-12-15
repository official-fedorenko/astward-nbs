// Checks that module folders (installed or not) are translated into every shipped language (ru, lt): each key of the
// module's i18n/en.json must be in the language pack or in the module's own i18n/<code>.json with the same {placeholders},
// and the module's own dictionaries must not carry keys the English one lacks.
// Usage: node test/check-module-i18n.js <module folder> [<module folder> ...]   Exit code: 0 ok, 1 problems, 2 usage.
import { statSync } from 'node:fs';
import { checkModuleFolder, formatReport, hasProblems, readShippedPacks, DEFAULT_CODES } from './lib/packs-coverage.js';

const dirs = process.argv.slice(2);
if (!dirs.length || dirs.some((d) => d.startsWith('-'))) {
  console.error('Usage: node test/check-module-i18n.js <module folder> [<module folder> ...]');
  process.exit(2);
}

let failed = false;
const packs = await readShippedPacks(DEFAULT_CODES);
for (const dir of dirs) {
  try {
    if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error('not a folder');
    const result = await checkModuleFolder(dir, { codes: DEFAULT_CODES, packs });
    console.log(formatReport(dir, result));
    if (hasProblems(result)) failed = true;
  } catch (e) {
    console.log(`${dir}: ${e.message}`);
    failed = true;
  }
}
process.exitCode = failed ? 1 : 0;
