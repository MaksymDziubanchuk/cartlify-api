import { randomUUID } from 'node:crypto';

import { describe, expect, it } from '@jest/globals';

import { PUBLIC_SHOP_SETTINGS_FIELDS } from '@config/shopSettings.js';

import { inRolledBackTx } from '../../helpers/db.js';
import { inSuperuserTx } from '../../helpers/ownerDb.js';

// the digits the database rounds money to follow the currency of the shop, which the server writes
// as the setting shopCurrency at its start (src/config/shopSettings.ts): two for the euro, none for
// the yen. A buyer's work reads it as well (a line of the cart, the tax), so it is read in the
// context of a guest. The whole shop reads the setting, so the rows are written in a transaction
// that rolls back
describe('cartlify.money_digits', () => {
  const asGuestWith = <T>(currency: string, sql: string) =>
    inSuperuserTx(async (db) => {
      await db.rows(
        `insert into cartlify.shop_settings (key, value, "setById") values ('shopCurrency', to_jsonb($1::text), null)`,
        currency,
      );
      await db.rows(`select cartlify.set_current_context('GUEST', null, $1::uuid)`, randomUUID());
      const [row] = await db.rows<{ value: T }>(sql);
      return row?.value;
    });

  it('is 2 for a currency with cents and 0 for one with none, by the last row', async () => {
    const digits = 'select cartlify.money_digits() as value';

    expect(await asGuestWith<number>('eur', digits)).toBe(2);
    expect(await asGuestWith<number>('jpy', digits)).toBe(0);
    expect(await asGuestWith<number>('isk', digits)).toBe(0);
  });

  // the units money given back pays by the shares of the units (return_row_units_covered): each
  // unit but the last its part rounded to the money of the shop, the last the rest (item 1 after the
  // last round of the logic)
  it('counts the units money pays by the shares of the units, in cents and in whole yen', async () => {
    const covered = (currency: string, amount: number, received: number) =>
      asGuestWith<number>(
        currency,
        `select cartlify.return_row_units_covered(3, ${amount}::numeric, ${received}::numeric) as value`,
      );

    const euro = [];
    for (const received of [3.32, 3.33, 6.66, 9.99, 10])
      euro.push(await covered('eur', 10, received));
    const yen = [];
    for (const received of [332, 333, 666, 999, 1000])
      yen.push(await covered('jpy', 1000, received));

    expect(euro).toEqual([0, 1, 2, 2, 3]);
    expect(yen).toEqual([0, 1, 2, 2, 3]);
  });

  it('rounds the tax of a part of the delivery to a whole yen in a shop of yen', async () => {
    expect(
      await asGuestWith<string>(
        'jpy',
        'select round(1000 * 10 / 110.0, cartlify.money_digits())::text as value',
      ),
    ).toBe('91');
  });
});

// the rows of the public settings are open to everybody (db/03, shop_settings_select), the others
// to admin and root (that the policy names the keys of PUBLIC_SHOP_SETTINGS_FIELDS is asked in
// texts.shopwide.test.ts)
describe('the settings a guest may read', () => {
  it('are the public ones, the language of the shop among them', async () => {
    const keys = await inRolledBackTx(async (db) => {
      await db.as({ role: 'GUEST', guestId: randomUUID() });
      return (
        await db.rows<{ key: string }>(
          'select distinct key from cartlify.shop_settings order by key',
        )
      ).map((row) => row.key);
    });

    expect(keys).toContain('shopLocale');
    expect(
      keys.filter((key) => !(PUBLIC_SHOP_SETTINGS_FIELDS as readonly string[]).includes(key)),
    ).toEqual([]);
  });
});
