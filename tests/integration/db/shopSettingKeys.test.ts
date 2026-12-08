import { afterAll, describe, expect, it } from '@jest/globals';

import {
  SHOP_SETTING_DEFAULTS,
  SHOP_SETTING_KEYS,
  type ShopSettingKey,
} from '@config/shopSettings.js';
import { prisma } from '@db/client.js';

import { asAdmin } from '../../helpers/db.js';

// The keys of the settings of the shop live twice: in the code (SHOP_SETTING_KEYS, the values the
// server reads) and in the database (shop_setting_value_valid, db/05, the shape of the value of each
// key, which the CHECK shop_settings_value_chk of db/06 asks). A key on one side only fails here,
// not on prod: a key of the code the database cannot take, or a branch of the database for a key
// the code no longer has. A key of the code without a sample here fails the typecheck

afterAll(async () => {
  await prisma.$disconnect();
});

// a value of the right shape for every key, one a root could write
const SAMPLES: Record<ShopSettingKey, unknown> = {
  shopCurrency: 'eur',
  deliveryMethods: ['manual', 'pickup'],
  deliveryZones: [{ name: 'Spain', countries: ['ES'], manualPrice: 0, freeFrom: 60 }],
  deliverySender: {
    name: 'Cartlify Shop',
    street: 'Calle de la Paz',
    house: '1',
    apartment: null,
    city: 'Valencia',
    postalCode: '46003',
    country: 'ES',
    phone: '+34960000000',
    email: 'shop@example.com',
  },
  pickupAddress: 'Main street 1, Kyiv',
  pickupHours: 'Mon-Fri 09:00-18:00',
  shopName: 'Cartlify',
  emailFromName: 'Cartlify',
  emailReplyTo: 'help@cartlify.test',
  logoUrl: 'https://res.cloudinary.com/demo/image/upload/v1/cartlify/shop/logo/abc.png',
  logoPublicId: 'cartlify/shop/logo/abc',
  reservationMinutes: 15,
  paymentPageMinutes: 30,
  chatAutoCloseMinutes: 15,
  reviewCheckEnabled: true,
  avatarRemovalsLimit: 5,
  reviewRemovalsLimit: 5,
  withdrawalGraceDays: 4,
  pickupKeepDays: 7,
  newsletterLimitCount: 2,
  newsletterLimitDays: 7,
  newsletterFromName: 'Cartlify News',
  newsletterTrustedDomains: ['example.com'],
  shopLocale: 'en',
  enabledLocales: ['en', 'uk'],
  sellerLegalName: 'Cartlify S.L.',
  sellerAddress: 'Calle de la Paz 1, 46003 Valencia',
  sellerTaxId: 'B12345678',
  sellerEmail: 'shop@example.com',
  sellerPhone: '+380501234567',
  sellerCountry: 'ES',
  pickupCountry: 'UA',
  vatPayer: true,
  vatPayerNext: false,
  invoiceYearly: false,
  sellerTaxIdLabel: { en: 'NIF-IVA' },
  maxOrderTotal: 3000,
  invoiceMode: 'every_order',
  invoicePrefix: 'F/2026-A',
  creditNotePrefix: 'R',
  receiptMoment: 'shipment',
  documentFooter: { en: 'Registro Mercantil de Madrid, tomo 1' },
  documentLocale: 'buyer',
};

// the keys the function of the database has a branch for, read from its definition
async function keysOfTheDatabase(): Promise<string[]> {
  const [row] = await asAdmin(
    (tx) =>
      tx.$queryRaw<{ body: string }[]>`
      select pg_get_functiondef('cartlify.shop_setting_value_valid(text, jsonb)'::regprocedure) as body
    `,
  );
  const keys = new Set<string>();
  for (const branch of row!.body.matchAll(/^\s*WHEN ((?:'[A-Za-z]+'(?:, )?)+) THEN/gm)) {
    for (const key of branch[1]!.matchAll(/'([A-Za-z]+)'/g)) keys.add(key[1]!);
  }
  return [...keys].sort();
}

const validIn = async (key: string, value: unknown) => {
  const [row] = await asAdmin(
    (tx) =>
      tx.$queryRaw<{ valid: boolean }[]>`
      select cartlify.shop_setting_value_valid(${key}, ${JSON.stringify(value)}::jsonb) as valid
    `,
  );
  return row!.valid;
};

// a value of another json type than the one the key holds
const otherShape = (value: unknown): unknown => (typeof value === 'string' ? 12345 : 'x');

describe('the keys of the settings of the shop', () => {
  it('are the same in the code and in the database', async () => {
    expect(await keysOfTheDatabase()).toEqual([...SHOP_SETTING_KEYS].sort());
    expect(Object.keys(SAMPLES).sort()).toEqual([...SHOP_SETTING_KEYS].sort());
  });

  // the default is the row the server writes at its start; a setting without one writes no row
  // until root sets it (its unset value is what the server reads then, not a value of a row)
  it.each([...SHOP_SETTING_KEYS])(
    'takes a value of its shape for %s and its default, and refuses another shape',
    async (key) => {
      const fallback = (SHOP_SETTING_DEFAULTS as Record<string, unknown>)[key];

      expect(await validIn(key, SAMPLES[key])).toBe(true);
      expect(await validIn(key, otherShape(SAMPLES[key]))).toBe(false);
      if (fallback !== undefined) expect(await validIn(key, fallback)).toBe(true);
    },
  );

  it('refuses a key the code does not know', async () => {
    expect(await validIn('notASetting', 'x')).toBe(false);
  });
});
