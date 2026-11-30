import { LOCALE_CODE_PATTERN } from '@config/locales.js';

// The schemas of a text of several languages (src/helpers/texts.ts, docs/languages.md)

// a field of texts a request gives: a text of the shop's language, or an object of languages
export function textsInputSchema(opts: {
  maxLength?: number;
  description: string;
  patch?: boolean;
}) {
  const text = {
    type: 'string',
    minLength: 1,
    ...(opts.maxLength ? { maxLength: opts.maxLength } : {}),
  } as const;
  return {
    anyOf: [
      text,
      {
        type: 'object',
        minProperties: 1,
        propertyNames: { pattern: LOCALE_CODE_PATTERN },
        additionalProperties: opts.patch ? { anyOf: [text, { type: 'null' }] } : text,
      },
    ],
    description:
      `${opts.description} A text in the language of the shop, or an object of languages ` +
      '(`{ "uk": "...", "pt-BR": "..." }`, a code of a language for each key): any language, one the ' +
      'shop does not answer in yet too; the language of the shop is required ' +
      '(`TEXT_SHOP_LOCALE_REQUIRED`), and nothing is written before root sets it ' +
      '(`SHOP_LOCALE_NOT_SET`).' +
      (opts.patch
        ? ' A change puts in or replaces the languages given and takes out one given null; the ' +
          'others stay, and the language of the shop cannot be taken out.'
        : ''),
  } as const;
}

// a text of the catalog as an answer gives it (shownText, src/helpers/texts.ts)
export const shownTextSchema = (description: string) =>
  ({
    anyOf: [{ type: 'string' }, { type: 'object', additionalProperties: { type: 'string' } }],
    description:
      `${description} A buyer and a guest get the text of the language of the request ` +
      '(Accept-Language; else the language of the shop); admin and root get every language, ' +
      '`{ "<language>": text }`.',
  }) as const;
