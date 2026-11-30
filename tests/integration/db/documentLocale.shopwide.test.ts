import { describe, expect, it } from '@jest/globals';

import { inSuperuserTx } from '../../helpers/ownerDb.js';

// the language a document of an order is made in (cartlify.document_locale, db/05): the language of
// the shop, or of the buyer when root chose it and the shop answers in it (pt-BR as pt), else the
// one of the shop; none while root has not chosen (no document is made then). The settings of the
// whole shop are written in a transaction that rolls back
describe('cartlify.document_locale', () => {
  const localeWith = (
    choice: string | null,
    buyerLocale: string | null,
    enabled?: readonly string[],
  ) =>
    inSuperuserTx(async (db) => {
      if (enabled) {
        await db.rows(
          `insert into cartlify.shop_settings (key, value, "setById") values ('enabledLocales', $1::jsonb, null)`,
          JSON.stringify(enabled),
        );
      }
      await db.rows(
        `insert into cartlify.shop_settings (key, value, "setById") values ('documentLocale', $1::jsonb, null)`,
        JSON.stringify(choice),
      );
      const [user] = await db.rows<{ id: number }>(
        `insert into cartlify.users (email, "passwordHash", locale)
         values ('doc-locale-' || gen_random_uuid() || '@example.com', 'x', $1) returning id`,
        buyerLocale,
      );
      const [order] = await db.rows<{ id: number }>(
        'insert into cartlify.orders ("userId", total) values ($1, 0) returning id',
        user!.id,
      );
      const [row] = await db.rows<{ locale: string | null }>(
        'select cartlify.document_locale($1) as locale',
        order!.id,
      );
      return row!.locale;
    });

  it('is none while root has not chosen', async () => {
    expect(await localeWith(null, 'uk')).toBeNull();
  });

  it('is the language of the shop when root chose it', async () => {
    expect(await localeWith('shop', 'uk')).toBe('en');
  });

  it('is the language of the buyer the shop answers in, a region of it as the language, else the shop', async () => {
    expect(await localeWith('buyer', 'uk')).toBe('uk');
    expect(await localeWith('buyer', 'es-MX')).toBe('es');
    expect(await localeWith('buyer', 'de')).toBe('en');
    expect(await localeWith('buyer', null)).toBe('en');
  });

  it('drops the parts of the language of the buyer one at a time', async () => {
    const enabled = ['en', 'zh', 'zh-Hant'];

    expect(await localeWith('buyer', 'zh-Hant-TW', enabled)).toBe('zh-Hant');
    expect(await localeWith('buyer', 'zh-Hans-CN', enabled)).toBe('zh');
  });
});
