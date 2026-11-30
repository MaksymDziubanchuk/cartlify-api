import { isAvailableLocale } from '@config/locales.js';
import { BadRequestError } from '@utils/errors.js';
import { shopSettings } from '@config/shopSettings.js';
import { normalizeLocaleCode } from '@helpers/profileText.js';
import { currentRequest } from '@helpers/requestContext.js';

// a code and its shorter forms, the code without its last part one at a time (the lookup of RFC
// 4647: zh-Hant-TW, zh-Hant, zh)
export function localeFormsOf(code: string): string[] {
  const parts = code.split('-');
  return parts.map((_part, i) => parts.slice(0, parts.length - i).join('-'));
}

// the code of the list this code comes to, if any: the first of its forms that is there; a code of
// the list is never stretched to a longer one (pt does not find pt-BR)
export function lookupLocale(code: string, has: (code: string) => boolean): string | null {
  return localeFormsOf(code).find(has) ?? null;
}

const isEnabled = (code: string): boolean =>
  shopSettings().enabledLocales.includes(code) && isAvailableLocale(code);

// a language a person may be answered in: the shape is right (normalizeLocaleCode), and by the
// lookup above root turned it on (shopSettings().enabledLocales) and a dictionary for it still
// exists (isAvailableLocale, defensive: root turning a language on already checks this,
// src/routes/api/shopSettings). uk-UA gives uk while only uk is on
export function enabledLocaleOf(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const code = normalizeLocaleCode(raw);
  if (!code) return null;
  return lookupLocale(code, isEnabled);
}

// the most wanted language of an Accept-Language header the shop answers in: the codes in the order
// of their weights (q, 1 when not given; the order of the header between equal weights; q=0 and *
// are left out), each found as enabledLocaleOf finds it; null when none is on or there is no header.
// The front puts the language the person chose there; the API never guesses one of its own
export function requestLocaleOf(header: string | string[] | undefined): string | null {
  const value = Array.isArray(header) ? header.join(',') : header;
  if (!value) return null;

  const wanted = value
    .split(',')
    .map((entry, index) => {
      const [tag = '', ...params] = entry.split(';').map((part) => part.trim());
      const q = params.find((p) => /^q=/i.test(p));
      const weight = q === undefined ? 1 : Number(q.slice(2));
      return { tag, weight: Number.isFinite(weight) ? weight : 0, index };
    })
    .filter((w) => w.tag !== '' && w.tag !== '*' && w.weight > 0)
    .sort((a, b) => b.weight - a.weight || a.index - b.index);

  for (const { tag } of wanted) {
    const locale = enabledLocaleOf(tag);
    if (locale) return locale;
  }
  return null;
}

// the language of the request being answered (its Accept-Language, requestLocaleOf), null outside a
// request or with none the shop answers in
export const requestLocale = (): string | null =>
  requestLocaleOf(currentRequest()?.acceptLanguage ?? undefined);

// the language the server answers a person in on a page they are looking at (the bot, its fixed
// answers): their own, if they have one the shop answers in; else the one of the request
// (requestLocaleOf), the language the person chose on the page; else the language of the shop
export function answerLocaleOf(
  own: string | null | undefined,
  request: string | null | undefined,
): string {
  return enabledLocaleOf(own) ?? enabledLocaleOf(request) ?? mailLocaleOf(null);
}

// the language of the shop, for what cannot be done without one (a text of the catalog, a campaign
// of the newsletters): root has no default for it, and until it is set such a request is refused
export function requireShopLocale(): string {
  const shop = shopSettings().shopLocale;
  if (shop === null) throw new BadRequestError('SHOP_LOCALE_NOT_SET');
  return shop;
}

// the language a mail to this person goes in: their own, if it is one the shop answers in;
// otherwise the shop's own language, or "en" if even that one lost its dictionary (a deploy that
// removed a file after root set it; the shop_locale_missing alert tells root and the admins). A
// guest has no locale of their own, so this already gives the shop's language for one
export function mailLocaleOf(userLocale: string | null | undefined): string {
  const own = enabledLocaleOf(userLocale);
  if (own) return own;

  const shop = shopSettings().shopLocale;
  return shop !== null && isAvailableLocale(shop) ? shop : 'en';
}
