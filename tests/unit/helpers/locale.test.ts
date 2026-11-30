import { describe, expect, it } from '@jest/globals';

import { setShopSettingsForTest } from '@config/shopSettings.js';
import {
  answerLocaleOf,
  enabledLocaleOf,
  lookupLocale,
  mailLocaleOf,
  requestLocaleOf,
  requireShopLocale,
} from '@helpers/locale.js';

// the languages the shop answers in (shopSettings().enabledLocales, src/locales): only "en" has
// a dictionary at this point of the plan (step 6 adds more), so the fixtures below enable others
// by hand (setShopSettingsForTest), the same as shopSettings.services.ts would once they exist

describe('enabledLocaleOf', () => {
  it('is null for no locale, an empty one, or one of the wrong shape', () => {
    expect(enabledLocaleOf(null)).toBeNull();
    expect(enabledLocaleOf(undefined)).toBeNull();
    expect(enabledLocaleOf('')).toBeNull();
    expect(enabledLocaleOf('english')).toBeNull();
  });

  it('normalizes the shape (uk-UA, UK) before checking it is enabled', () => {
    setShopSettingsForTest({ enabledLocales: ['en', 'uk'] });

    expect(enabledLocaleOf('uk-UA')).toBe('uk');
    expect(enabledLocaleOf('UK')).toBe('uk');
  });

  it('is null for a locale that is not enabled', () => {
    setShopSettingsForTest({ enabledLocales: ['en'] });

    expect(enabledLocaleOf('uk')).toBeNull();
  });

  it('comes to the language of a region or a script the shop has no dictionary of', () => {
    setShopSettingsForTest({ enabledLocales: ['en', 'es'] });

    expect(enabledLocaleOf('es-419')).toBe('es');
    expect(enabledLocaleOf('es-Latn-MX')).toBe('es');
    expect(enabledLocaleOf('en_gb')).toBe('en');
  });
});

describe('lookupLocale', () => {
  const has = (list: string[]) => (code: string) => list.includes(code);

  it('takes the code itself first, then drops its last part, one at a time', () => {
    expect(lookupLocale('pt-BR', has(['pt', 'pt-BR']))).toBe('pt-BR');
    expect(lookupLocale('pt-BR', has(['pt']))).toBe('pt');
    expect(lookupLocale('zh-Hant-TW', has(['zh', 'zh-Hant']))).toBe('zh-Hant');
  });

  it('never stretches a code to a longer one and is null when nothing fits', () => {
    expect(lookupLocale('pt', has(['pt-BR']))).toBeNull();
    expect(lookupLocale('de-AT', has(['en']))).toBeNull();
  });
});

describe('requestLocaleOf', () => {
  it('is null without a header or with no language the shop answers in', () => {
    setShopSettingsForTest({ enabledLocales: ['en', 'uk'] });

    expect(requestLocaleOf(undefined)).toBeNull();
    expect(requestLocaleOf('')).toBeNull();
    expect(requestLocaleOf('de-DE,fr;q=0.8')).toBeNull();
    expect(requestLocaleOf('*')).toBeNull();
  });

  it('takes the languages by their weight, the order of the header between equal ones', () => {
    setShopSettingsForTest({ enabledLocales: ['en', 'uk', 'es'] });

    expect(requestLocaleOf('en;q=0.5, uk')).toBe('uk');
    expect(requestLocaleOf('es, uk')).toBe('es');
    expect(requestLocaleOf('uk;q=0.7, es;q=0.7, en;q=0.1')).toBe('uk');
  });

  it('passes over a language it does not answer in, one of weight 0 and a broken weight', () => {
    setShopSettingsForTest({ enabledLocales: ['en', 'uk'] });

    expect(requestLocaleOf('de-DE, uk-UA;q=0.9, en;q=0.8')).toBe('uk');
    expect(requestLocaleOf('uk;q=0, en;q=0.3')).toBe('en');
    expect(requestLocaleOf('uk;q=abc, en;q=0.3')).toBe('en');
  });

  it('reads a header given more than once as one list', () => {
    setShopSettingsForTest({ enabledLocales: ['en', 'uk'] });

    expect(requestLocaleOf(['de', 'uk;q=0.5'])).toBe('uk');
  });
});

describe('mailLocaleOf', () => {
  it("gives the person's own language when it is enabled", () => {
    setShopSettingsForTest({ enabledLocales: ['en', 'uk'], shopLocale: 'en' });

    expect(mailLocaleOf('uk')).toBe('uk');
  });

  it("falls back to the shop's language for a guest (no locale) or a language that is not enabled", () => {
    setShopSettingsForTest({ enabledLocales: ['en'], shopLocale: 'en' });

    expect(mailLocaleOf(null)).toBe('en');
    expect(mailLocaleOf('uk')).toBe('en');
  });

  // a deploy that drops a dictionary after root set it as the language of the shop: the mail
  // still goes, in English (shop_locale_missing tells root and the admins)
  it('falls back to English when even the language of the shop lost its dictionary', () => {
    setShopSettingsForTest({ enabledLocales: ['xx'], shopLocale: 'xx' });

    expect(mailLocaleOf(null)).toBe('en');
    expect(mailLocaleOf('xx')).toBe('en');
  });

  // the language of the shop has no default: until root sets it the mails (the ones of the safety of
  // an account among them) go in English, the dictionary that is always there
  it('gives English while root has not set the language of the shop', () => {
    setShopSettingsForTest({ enabledLocales: [], shopLocale: null });

    expect(mailLocaleOf(null)).toBe('en');
    expect(mailLocaleOf('uk')).toBe('en');
  });
});

describe('answerLocaleOf', () => {
  it("takes the person's own language, then the one of the request, then the shop's", () => {
    setShopSettingsForTest({ enabledLocales: ['en', 'uk', 'es'], shopLocale: 'uk' });

    expect(answerLocaleOf('es', 'en')).toBe('es');
    expect(answerLocaleOf(null, 'en-GB')).toBe('en');
    expect(answerLocaleOf('fr', 'de')).toBe('uk');
    expect(answerLocaleOf(undefined, undefined)).toBe('uk');
  });
});

describe('requireShopLocale', () => {
  it('gives the language of the shop and refuses while root has set none', () => {
    setShopSettingsForTest({ enabledLocales: ['en', 'uk'], shopLocale: 'uk' });
    expect(requireShopLocale()).toBe('uk');

    setShopSettingsForTest({ enabledLocales: [], shopLocale: null });
    expect(() => requireShopLocale()).toThrow(
      expect.objectContaining({ errorCode: 'SHOP_LOCALE_NOT_SET' }),
    );
  });
});
