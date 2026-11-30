import { LOCALE_CODE } from '@config/locales.js';
import { shopSettings } from '@config/shopSettings.js';
import { getPgMessage } from '@db/client.js';
import { localeFormsOf, lookupLocale, requestLocale, requireShopLocale } from '@helpers/locale.js';
import { BadRequestError } from '@utils/errors.js';
import { Prisma } from '@prisma/client';

// A text of several languages (docs/languages.md): one field, a plain text in the language of the
// shop or an object "language -> text"; kept always as the object (a column of jsonb, checked by
// cartlify.texts_valid and the guard of the language of the shop, db/05). A buyer is given the text
// of their language, the admin and root the whole object

export type Texts = Record<string, string>;

// a column of texts as Prisma reads it (db/06 keeps its shape, cartlify.texts_valid)
export const asTexts = (value: unknown): Texts | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Texts) : null;

// what a request may give: a text, or the texts of some languages; a change may give null for a
// language to take it out
export type TextsInput = string | Record<string, string>;
export type TextsPatch = string | Record<string, string | null>;

// the schema of a json body holds the codes of its texts; a field of a form and a text of a variant
// come here as they were sent (the database holds the same, cartlify.texts_valid)
function assertLocaleCodes(texts: Record<string, unknown>): void {
  const wrong = Object.keys(texts).find((code) => !LOCALE_CODE.test(code));
  if (wrong !== undefined) throw new BadRequestError('LOCALE_INVALID', { locale: wrong });
}

// the text of a field the request gave, trimmed (as sent with asSent): the shop's language for a
// plain text, the languages given for an object. The language of the shop must be there; a language
// whose text is only blanks is no text of it
export function textsOf(input: TextsInput, opts: { asSent?: boolean } = {}): Texts {
  const shop = requireShopLocale();
  const texts = typeof input === 'string' ? { [shop]: input } : input;
  assertLocaleCodes(texts);
  const out: Texts = {};
  for (const [code, text] of Object.entries(texts)) {
    if (text.trim()) out[code] = opts.asSent ? text : text.trim();
  }
  if (!out[shop]) throw new BadRequestError('TEXT_SHOP_LOCALE_REQUIRED', { locale: shop });
  return out;
}

// the texts after a change: the languages given are put in or replaced, a language given null is
// taken out, the rest stays; a plain text is the text of the language of the shop. The language of
// the shop cannot be taken out
export function mergeTexts(current: Texts | null, patch: TextsPatch): Texts {
  const shop = requireShopLocale();
  const changes = typeof patch === 'string' ? { [shop]: patch } : patch;
  assertLocaleCodes(changes);
  const out: Texts = { ...(current ?? {}) };
  for (const [code, text] of Object.entries(changes)) {
    if (text === null || !text.trim()) delete out[code];
    else out[code] = text.trim();
  }
  if (!out[shop]) throw new BadRequestError('TEXT_SHOP_LOCALE_REQUIRED', { locale: shop });
  return out;
}

// the language a text is given in, of the ones it has: the one asked if it is served (found as RFC
// 4647 finds it, pt-BR -> pt), else the language of the shop, else the first by its code; null for a
// text of no language
function pickLocale(
  codes: readonly string[],
  locale: string | null,
  served: (code: string) => boolean,
): string | null {
  const asked = locale
    ? lookupLocale(locale, (code) => codes.includes(code) && served(code))
    : null;
  if (asked) return asked;

  const { shopLocale } = shopSettings();
  if (shopLocale && codes.includes(shopLocale)) return shopLocale;
  return [...codes].sort()[0] ?? null;
}

// the language a person is shown a text in, of the ones it has (the language of the request unless
// told): a language root turned off is never given out for being asked
export const shownLocaleOf = (
  codes: readonly string[],
  locale: string | null = requestLocale(),
): string | null =>
  pickLocale(codes, locale, (code) => shopSettings().enabledLocales.includes(code));

// the text a person is shown in this language (shownLocaleOf), null for no texts at all
export function textOf(texts: Texts | null | undefined, locale: string | null): string | null {
  if (!texts) return null;
  const shown = shownLocaleOf(Object.keys(texts), locale);
  return shown === null ? null : (texts[shown] ?? null);
}

// the text for a document or a mail of this language; whether the shop answers in it is the
// caller's (a document keeps the language it was made in)
export function textIn(texts: Texts | null | undefined, locale: string): string | null {
  if (!texts) return null;
  const found = pickLocale(Object.keys(texts), locale, () => true);
  return found === null ? null : (texts[found] ?? null);
}

// the texts a request gives in its own languages (a change: the ones it puts in, not the ones it takes
// out), for the search of a name another row holds in one of them
export function givenTextsOf(patch: TextsPatch): Texts {
  if (typeof patch === 'string') return { [requireShopLocale()]: patch.trim() };
  const out: Texts = {};
  for (const [code, text] of Object.entries(patch)) if (text !== null) out[code] = text.trim();
  return out;
}

// the same texts in the same languages, whatever the order of the keys
export const sameTexts = (a: Texts | null, b: Texts | null): boolean =>
  JSON.stringify(a && Object.entries(a).sort()) === JSON.stringify(b && Object.entries(b).sort());

// the text of the language of the shop, for what a person of the shop or a model reads in it
export const shopText = (value: unknown): string | null =>
  textOf(asTexts(value), shopSettings().shopLocale);

// a text a document keeps in the language of the document: the texts of its languages (the name of
// an item, the footer of the shop), or a plain text
export const documentText = (value: unknown, locale: string): string | null =>
  typeof value === 'string' ? value : textIn(asTexts(value), locale);

// the text of the language of the request being answered (textOf)
export const requestText = (value: unknown): string | null =>
  textOf(asTexts(value), requestLocale());

// a column of texts as the one text a person is shown, in a query (shownLocaleOf, by
// cartlify.text_in of db/05): the language of the request and its shorter forms the shop answers in,
// else the language of the shop
export function textInSql(column: Prisma.Sql): Prisma.Sql {
  const { enabledLocales, shopLocale } = shopSettings();
  const asked = requestLocale();
  const wanted = [
    ...(asked ? localeFormsOf(asked).filter((code) => enabledLocales.includes(code)) : []),
    ...(shopLocale ? [shopLocale] : []),
  ];
  return Prisma.sql`cartlify.text_in(${column}, variadic ${wanted}::text[])`;
}

// the refusals of the guard of the database (db/05, texts_shop_locale_guard) for a write that met a
// change of the language of the shop: the same codes the checks above give
export function textsRefusalOf(err: unknown): BadRequestError | null {
  const message = getPgMessage(err);
  if (message === 'SHOP_LOCALE_NOT_SET') return new BadRequestError(message, undefined, err);
  if (message === 'TEXT_SHOP_LOCALE_MISSING') {
    return new BadRequestError('TEXT_SHOP_LOCALE_REQUIRED', undefined, err);
  }
  return null;
}

// the texts of a field of a multipart form: the field itself is the text of the language of the
// shop, a field "<name>[<code>]" the text of a language; undefined when the form gives neither. A
// form has text fields only, so the languages are fields of their own (docs/languages.md)
const FORM_TEXT = /^(\w+)\[([A-Za-z0-9-]+)\]$/;

export function formTextField(fieldname: string): { field: string; locale: string | null } {
  const match = FORM_TEXT.exec(fieldname);
  return match ? { field: match[1]!, locale: match[2]! } : { field: fieldname, locale: null };
}

export function formTextsOf(
  plain: string | undefined,
  languages: Record<string, string>,
): TextsInput | undefined {
  if (Object.keys(languages).length === 0) return plain;
  if (plain === undefined) return languages;
  return { ...languages, [requireShopLocale()]: plain };
}

// a text of the catalog as an answer gives it: the language of the request for a buyer and a guest,
// every language for admin and root, who write them (src/schemas/textsFields.ts, shownTextSchema)
export function shownText(value: unknown, view: 'buyer' | 'admin'): string | Texts | null {
  return view === 'admin' ? asTexts(value) : requestText(value);
}
