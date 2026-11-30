import { readdirSync } from 'node:fs';
import path from 'node:path';

// the languages the server can answer in: one dictionary file per language, named by its code
// (uk.json, pt-BR.json), read from src the way the mail templates are, so a new language is a file
// plus a deploy, no change of code or of the database. "en" is the base language and must be
// there: the keys of every other dictionary are its keys, and its phrases are the ones a mail falls
// back to (docs/languages.md)

export const LOCALES_DIR = path.join(process.cwd(), 'src', 'locales');

// the form of a code of a language (BCP 47, the parts a shop needs): the language in two or three
// small letters, then if needed the script (four letters, the first capital) and the region (two
// capitals or three digits): en, uk, pt-BR, zh-Hant, sr-Latn, es-419. The database checks the same
// form (cartlify.locale_code_pattern, db/05); the body without anchors is for lists of codes
export const LOCALE_CODE_BODY = '[a-z]{2,3}(-[A-Z][a-z]{3})?(-([A-Z]{2}|[0-9]{3}))?';
export const LOCALE_CODE_PATTERN = `^${LOCALE_CODE_BODY}$`;
export const LOCALE_CODE = new RegExp(LOCALE_CODE_PATTERN);

const JSON_FILE = /^(.+)\.json$/;

// the codes a folder of dictionaries gives, sorted, "en" required; a json file not named by a code
// (en-gb.json, english.json) stops the start instead of being a language no one can turn on. A
// plain function of a path (not of LOCALES_DIR alone) so a test can give it a folder of its own, no
// mock of the filesystem
export function localesIn(dir: string): readonly string[] {
  const codes = readdirSync(dir)
    .map((name) => JSON_FILE.exec(name)?.[1])
    .filter((code): code is string => code !== undefined)
    .sort();

  const misnamed = codes.filter((code) => !LOCALE_CODE.test(code));
  if (misnamed.length > 0) {
    throw new Error(
      `a dictionary of ${dir} is not named by a code of a language: ${misnamed.join(', ')}`,
    );
  }

  if (!codes.includes('en')) {
    throw new Error(`the base dictionary (en.json) is missing in ${dir}`);
  }

  return codes;
}

export const AVAILABLE_LOCALES: readonly string[] = localesIn(LOCALES_DIR);

export function isAvailableLocale(code: string): boolean {
  return AVAILABLE_LOCALES.includes(code);
}
