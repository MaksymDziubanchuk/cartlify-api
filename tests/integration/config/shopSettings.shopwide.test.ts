import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import {
  loadShopSettings,
  missingShopSettingsFields,
  publicShopSettings,
  shopSettings,
  writeShopSettings,
  WRITABLE_SHOP_SETTINGS_FIELDS,
  type WritableShopSettings,
} from '@config/shopSettings.js';

import { startApp, stopApp } from '../../helpers/app.js';
import { getCsrf } from '../../helpers/csrf.js';
import { asAdmin } from '../../helpers/db.js';
import {
  closeSessions,
  createProduct,
  createUser,
  type TestUser,
} from '../../helpers/factories.js';
import { placeOrder } from '../../helpers/orders.js';

// the module behind the routes of the data of the shop: the current value of each setting in
// memory (the latest row of its key), the defaults the server writes for a setting with no row, a
// row for each setting a write changes. The routes are tested in api/shopSettings; this is the
// module alone. *.shopwide.test.ts: its writes change the shop for every file (the name, the
// countries, the seller, the reply-to), so it runs alone (tests/setup/integration.shopState.ts)
// and writes back at the end what it found

let root: TestUser;
let buyer: TestUser;
// the data of the shop as the rows hold it (loadShopSettings reads them itself, without the
// baseline of the tests startApp lays over it)
let found: WritableShopSettings;

const writable = (): WritableShopSettings => {
  const current = shopSettings();
  return Object.fromEntries(
    WRITABLE_SHOP_SETTINGS_FIELDS.map((key) => [key, current[key]]),
  ) as WritableShopSettings;
};

beforeAll(async () => {
  const app = await startApp();
  root = await createUser({ role: 'ROOT' });
  buyer = await createUser();
  // money moved in the shop: paid before the rows are read, while the zones of the tests are there
  await placeOrder(app, await getCsrf(app), buyer, await createProduct({ stock: 5 }), 'paid');
  await loadShopSettings();
  found = writable();
});

afterAll(async () => {
  try {
    await writeShopSettings({ actorId: root.id, values: found });
    await closeSessions([root.id, buyer.id]);
  } finally {
    await stopApp();
  }
});

const rowsOf = (key: string) =>
  asAdmin((db) =>
    db.shopSetting.findMany({
      where: { key },
      orderBy: { id: 'asc' },
      select: { id: true, value: true, setById: true },
    }),
  );

const rowCount = () => asAdmin((db) => db.shopSetting.count());

describe('loadShopSettings()', () => {
  // every setting with a default has a row once the server started; one without stays rowless
  it('writes a row of the system for a setting with a default and no row, and only once', async () => {
    await loadShopSettings();
    const before = await rowCount();

    await loadShopSettings();

    expect(await rowCount()).toBe(before);
    for (const key of ['deliveryMethods', 'shopName', 'reservationMinutes', 'enabledLocales']) {
      expect((await rowsOf(key)).length).toBeGreaterThan(0);
    }
  });

  it('gives a setting nobody wrote its default, and one without a default as empty', async () => {
    const values = shopSettings();

    expect(values.reservationMinutes).toBeGreaterThan(0);
    expect(values.paymentPageMinutes).toBeGreaterThanOrEqual(30);
    expect(values.shopLocale).toMatch(/^[a-z]{2}$/);
    expect(values.enabledLocales).toContain(values.shopLocale);
    expect(Array.isArray(values.deliveryZones)).toBe(true);
  });

  // the limit of the newsletters has defaults in the code, written as rows of the system at the start
  it('gives the limit of the newsletters 2 campaigns in 7 days until root says otherwise', async () => {
    await loadShopSettings();

    expect((await rowsOf('newsletterLimitCount'))[0]).toMatchObject({ value: 2, setById: null });
    expect((await rowsOf('newsletterLimitDays'))[0]).toMatchObject({ value: 7, setById: null });
    expect(publicShopSettings()).not.toHaveProperty('newsletterLimitCount');
    expect(publicShopSettings()).not.toHaveProperty('newsletterLimitDays');
  });

  it('keeps the sender of the parcels and the reply address out of the public view, and names only what it needs', () => {
    const pub = publicShopSettings();

    expect(Object.keys(pub).sort()).toEqual(
      [
        'shopName',
        'logoUrl',
        'shopCurrency',
        'shopLocale',
        'enabledLocales',
        'sellerLegalName',
        'sellerAddress',
        'sellerTaxId',
        'sellerEmail',
        'sellerPhone',
        'sellerCountry',
        'sellerTaxIdLabel',
        'maxOrderTotal',
        'invoiceMode',
        'documentLocale',
      ].sort(),
    );
    expect(pub).not.toHaveProperty('deliverySender');
    expect(pub).not.toHaveProperty('emailReplyTo');
  });
});

// the payments taken stay in the currency they were taken in: a start with another one would count
// their refunds in its units (a refund of 10.00 euro in a shop of yen is 10 cents)
describe('a start with another currency', () => {
  const record = (currency: string) =>
    asAdmin((db) =>
      db.shopSetting.create({ data: { key: 'shopCurrency', value: currency, setById: null } }),
    );

  it('is refused once money moved, and writes nothing', async () => {
    await record('jpy');

    try {
      const total = await rowCount();

      await expect(loadShopSettings()).rejects.toThrow(
        'Invalid env variable: SHOP_CURRENCY is not the currency money of the shop has moved in',
      );

      expect(await rowCount()).toBe(total);
    } finally {
      await record('eur');
    }

    await expect(loadShopSettings()).resolves.toBeUndefined();
  });
});

describe('writeShopSettings()', () => {
  // the texts are written in it, so it is only changed to another language
  it('does not take the language of the shop away once it is set', async () => {
    const total = await rowCount();

    await expect(
      writeShopSettings({ actorId: root.id, values: { shopLocale: null, enabledLocales: [] } }),
    ).rejects.toMatchObject({ errorCode: 'SHOP_LOCALE_REQUIRED' });

    expect(await rowCount()).toBe(total);
    expect(shopSettings().shopLocale).toBe('en');
  });

  it('adds one row for the one setting that changes, in the name of root', async () => {
    const before = await rowsOf('emailFromName');
    const total = await rowCount();
    const name = `Sender ${Date.now()}`;

    const written = await writeShopSettings({
      actorId: root.id,
      values: { ...writable(), emailFromName: name },
    });

    const after = await rowsOf('emailFromName');
    expect(written.emailFromName).toBe(name);
    expect(shopSettings().emailFromName).toBe(name);
    expect(await rowCount()).toBe(total + 1);
    expect(after.slice(before.length)).toEqual([
      expect.objectContaining({ value: name, setById: root.id }),
    ]);
  });

  it('adds no row for a setting given as it already is', async () => {
    const total = await rowCount();

    await writeShopSettings({ actorId: root.id, values: writable() });
    await writeShopSettings({
      actorId: root.id,
      values: { shopName: shopSettings().shopName },
    });

    expect(await rowCount()).toBe(total);
  });

  it('keeps every other setting as it was when one changes', async () => {
    const before = shopSettings();

    await writeShopSettings({ actorId: root.id, values: { sellerLegalName: 'Cartlify LLC' } });

    expect(shopSettings()).toEqual({ ...before, sellerLegalName: 'Cartlify LLC' });
  });

  // the rules between settings run on the values the write would leave: a refusal writes nothing
  it('writes nothing when the check of the result refuses it', async () => {
    const total = await rowCount();
    const before = shopSettings();

    await expect(
      writeShopSettings({
        actorId: root.id,
        values: { shopName: 'Refused', maxOrderTotal: 3000 },
        check: () => {
          throw new Error('refused');
        },
      }),
    ).rejects.toThrow('refused');

    expect(await rowCount()).toBe(total);
    expect(shopSettings()).toEqual(before);
  });

  it('lists the settings with no default that are still empty', async () => {
    await writeShopSettings({
      actorId: root.id,
      values: {
        sellerLegalName: null,
        sellerAddress: null,
        sellerTaxId: null,
        sellerEmail: null,
        sellerPhone: null,
        deliveryZones: [],
        deliverySender: null,
        sellerCountry: null,
        vatPayer: null,
        invoiceMode: null,
        deliveryMethods: ['manual'],
        // loadShopSettings above read the rows of the database, its reply-to is the empty default
        emailReplyTo: 'help@cartlify.test',
      },
    });

    expect(missingShopSettingsFields().sort()).toEqual(
      [
        'deliveryZones',
        'sellerCountry',
        'vatPayer',
        'invoiceMode',
        // nobody uploaded a logo in this file
        'logoUrl',
        'sellerLegalName',
        'sellerAddress',
        'sellerTaxId',
        'sellerEmail',
        'sellerPhone',
      ].sort(),
    );

    await writeShopSettings({
      actorId: root.id,
      values: {
        sellerLegalName: 'Cartlify LLC',
        sellerAddress: 'Main St 1',
        sellerTaxId: '123456',
        sellerEmail: 'legal@cartlify.test',
        sellerPhone: '+380501234567',
        deliveryZones: [{ name: 'Home', countries: ['UA'], manualPrice: 0, freeFrom: null }],
        sellerCountry: 'UA',
        vatPayer: false,
        invoiceMode: 'on_request',
        documentLocale: 'shop',
        invoicePrefix: 'F',
        creditNotePrefix: 'CN',
        invoiceYearly: true,
      },
    });

    // logoUrl stays: nothing in this file uploads one
    expect(missingShopSettingsFields()).toEqual(['logoUrl']);

    // a carrier of the delivery provider sends the parcels from the address of the shop: without it
    // the method is named too (the key of the provider is the one of the mock of the tests)
    await writeShopSettings({
      actorId: root.id,
      values: { deliveryMethods: ['manual', 'carrier'] },
    });
    expect(missingShopSettingsFields()).toEqual(['logoUrl', 'deliverySender']);
    await writeShopSettings({ actorId: root.id, values: { deliveryMethods: ['manual'] } });
  });

  // the reply-to has a default, but an empty one: no mail goes out without it
  // (EMAIL_REPLY_TO_REQUIRED), so a blank one is named the way a setting with no default is
  it('names a blank reply-to, and stops once root sets one', async () => {
    await writeShopSettings({ actorId: root.id, values: { emailReplyTo: '  ' } });
    expect(missingShopSettingsFields()).toContain('emailReplyTo');

    await writeShopSettings({ actorId: root.id, values: { emailReplyTo: 'help@cartlify.test' } });
    expect(missingShopSettingsFields()).not.toContain('emailReplyTo');
  });
});
