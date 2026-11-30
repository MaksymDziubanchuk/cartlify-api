import { describe, expect, it } from '@jest/globals';

import { setShopSettingsForTest } from '@config/shopSettings.js';
import { mergeTexts, shownLocaleOf, textOf, textsOf } from '@helpers/texts.js';

// a text of several languages (docs/languages.md): a plain text is the language of the shop, an
// object names its languages; the language of the shop is always there
describe('textsOf', () => {
  it('takes a plain text as the language of the shop, trimmed', () => {
    setShopSettingsForTest({ shopLocale: 'uk', enabledLocales: ['uk', 'en'] });

    expect(textsOf('  Чашка  ')).toEqual({ uk: 'Чашка' });
  });

  it('keeps every language of an object, one the shop does not answer in too', () => {
    setShopSettingsForTest({ shopLocale: 'uk', enabledLocales: ['uk'] });

    expect(textsOf({ uk: 'Чашка', 'pt-BR': ' Xícara ', en: '   ' })).toEqual({
      uk: 'Чашка',
      'pt-BR': 'Xícara',
    });
  });

  it('refuses an object without the language of the shop, and any text before root sets one', () => {
    setShopSettingsForTest({ shopLocale: 'uk', enabledLocales: ['uk'] });
    expect(() => textsOf({ en: 'Mug' })).toThrow(
      expect.objectContaining({
        errorCode: 'TEXT_SHOP_LOCALE_REQUIRED',
        details: { locale: 'uk' },
      }),
    );

    setShopSettingsForTest({ shopLocale: null, enabledLocales: [] });
    expect(() => textsOf('Mug')).toThrow(
      expect.objectContaining({ errorCode: 'SHOP_LOCALE_NOT_SET' }),
    );
  });
});

describe('mergeTexts', () => {
  it('puts in and replaces the languages given, takes out one given null, keeps the rest', () => {
    setShopSettingsForTest({ shopLocale: 'uk', enabledLocales: ['uk', 'en', 'es'] });

    expect(
      mergeTexts({ uk: 'Чашка', en: 'Mug', es: 'Taza' }, { en: 'Cup', es: null, pl: 'Kubek' }),
    ).toEqual({
      uk: 'Чашка',
      en: 'Cup',
      pl: 'Kubek',
    });
  });

  it('takes a plain text as the new text of the language of the shop', () => {
    setShopSettingsForTest({ shopLocale: 'uk', enabledLocales: ['uk', 'en'] });

    expect(mergeTexts({ uk: 'Чашка', en: 'Mug' }, 'Кружка')).toEqual({ uk: 'Кружка', en: 'Mug' });
  });

  it('never takes out the language of the shop', () => {
    setShopSettingsForTest({ shopLocale: 'uk', enabledLocales: ['uk', 'en'] });

    expect(() => mergeTexts({ uk: 'Чашка', en: 'Mug' }, { uk: null })).toThrow(
      expect.objectContaining({ errorCode: 'TEXT_SHOP_LOCALE_REQUIRED' }),
    );
    expect(() => mergeTexts({ uk: 'Чашка' }, { uk: '  ' })).toThrow(
      expect.objectContaining({ errorCode: 'TEXT_SHOP_LOCALE_REQUIRED' }),
    );
  });
});

describe('textOf', () => {
  const texts = { uk: 'Чашка', en: 'Mug', pt: 'Caneca', de: 'Tasse' };

  it('gives the language asked, a region or a script of it too', () => {
    setShopSettingsForTest({ shopLocale: 'uk', enabledLocales: ['uk', 'en', 'pt'] });

    expect(textOf(texts, 'en')).toBe('Mug');
    expect(textOf(texts, 'pt-BR')).toBe('Caneca');
  });

  it('gives the language of the shop for one it has no text of or does not answer in', () => {
    setShopSettingsForTest({ shopLocale: 'uk', enabledLocales: ['uk', 'en', 'pt'] });

    expect(textOf(texts, 'es')).toBe('Чашка');
    expect(textOf(texts, 'de')).toBe('Чашка');
    expect(textOf(texts, null)).toBe('Чашка');
  });

  it('is null for no texts', () => {
    setShopSettingsForTest({ shopLocale: 'uk', enabledLocales: ['uk'] });

    expect(textOf(null, 'uk')).toBeNull();
  });
});

// the body of a json request is held by its schema, a field of a form (description[<code>]) and a
// text of a variant only by this
describe('a key that is no code of a language', () => {
  it.each(['EN', 'english', 'pt_BR', 'constructor'])('is refused: %s', (code) => {
    setShopSettingsForTest({ shopLocale: 'uk', enabledLocales: ['uk'] });
    const refusal = expect.objectContaining({
      errorCode: 'LOCALE_INVALID',
      details: { locale: code },
    });

    expect(() => textsOf({ uk: 'Чашка', [code]: 'Mug' })).toThrow(refusal);
    expect(() => mergeTexts({ uk: 'Чашка' }, { [code]: 'Mug' })).toThrow(refusal);
    expect(() => mergeTexts({ uk: 'Чашка' }, { [code]: null })).toThrow(refusal);
  });
});

// the one rule of the language a person is shown, which a consent names as well
describe('shownLocaleOf', () => {
  it('finds the language asked by its shorter forms, one at a time', () => {
    setShopSettingsForTest({ shopLocale: 'en', enabledLocales: ['en', 'zh', 'zh-Hant'] });

    expect(shownLocaleOf(['en', 'zh', 'zh-Hant'], 'zh-Hant-TW')).toBe('zh-Hant');
  });

  it('never gives a language root turned off, the one of the shop instead', () => {
    setShopSettingsForTest({ shopLocale: 'en', enabledLocales: ['en', 'pt-BR'] });

    expect(shownLocaleOf(['en', 'pt'], 'pt-BR')).toBe('en');
  });

  it('gives the first by its code with no text of the shop, and none of no texts', () => {
    setShopSettingsForTest({ shopLocale: 'en', enabledLocales: ['en'] });

    expect(shownLocaleOf(['uk', 'de'], null)).toBe('de');
    expect(shownLocaleOf([], 'en')).toBeNull();
  });
});
