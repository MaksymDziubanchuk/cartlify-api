import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from '@jest/globals';

import { CURRENCIES_WITH_THREE_DIGITS, currencyDigits } from '@config/currency.js';
import { moneyFormat } from '@helpers/money.js';

import { importWithEnv } from '../../helpers/freshImport.js';

type Money = typeof import('@helpers/money.js');
type OwnTax = typeof import('@providers/tax/own/ownTax.js');
type Shapes = typeof import('@providers/delivery/shippypro/shippyProShapes.js');
type Checkout = typeof import('@providers/payments/stripe/stripeCheckout.helper.js');

// the digits of the money follow the currency of the shop (src/config/currency.ts): two for the
// euro, none for the yen; the module reads SHOP_CURRENCY once, so each currency is a fresh import
const moneyIn = (currency: string) =>
  importWithEnv<Money>('@helpers/money.js', { SHOP_CURRENCY: currency });

describe('the money of the shop', () => {
  it('counts the euro in cents and the yen in whole units', async () => {
    const eur = await moneyIn('eur');
    const jpy = await moneyIn('jpy');

    expect([eur.MONEY_DIGITS, eur.MONEY_STEP]).toEqual([2, 0.01]);
    expect([jpy.MONEY_DIGITS, jpy.MONEY_STEP]).toEqual([0, 1]);
    expect(eur.minorOf(10.15)).toBe(1015);
    expect(jpy.minorOf(1015)).toBe(1015);
  });

  it('rounds half up to the digits of the currency and writes them', async () => {
    const eur = await moneyIn('eur');
    const jpy = await moneyIn('jpy');

    expect(eur.roundMoney(10.005)).toBe(10.01);
    expect(jpy.roundMoney(90.5)).toBe(91);
    expect(jpy.roundMoney(90.49)).toBe(90);
    expect(eur.moneyText(1050)).toBe('1050.00');
    expect(jpy.moneyText(1050)).toBe('1050');
  });

  // the tax taken out of a price lands on a whole yen, not on a fraction of one
  it('takes the tax of our own logic out to the smallest unit of the currency', async () => {
    const eurTax = await importWithEnv<OwnTax>('@providers/tax/own/ownTax.js', {
      SHOP_CURRENCY: 'eur',
    });
    const jpyTax = await importWithEnv<OwnTax>('@providers/tax/own/ownTax.js', {
      SHOP_CURRENCY: 'jpy',
    });

    expect(eurTax.taxInCents(eurTax.centsOf(10), 10)).toBe(91);
    expect(jpyTax.taxInCents(jpyTax.centsOf(1000), 10)).toBe(91);
  });
});

// stripe writes an amount in the smallest unit of its currency (docs.stripe.com/currencies): the
// yen whole, the krona of Iceland whole but with two zero digits
describe('the units of stripe', () => {
  const pageIn = async (currency: string) => {
    const helper = await importWithEnv<Checkout>(
      '@providers/payments/stripe/stripeCheckout.helper.js',
      {
        SHOP_CURRENCY: currency,
        STRIPE_SECRET_KEY: 'sk_test_unit',
      },
    );
    return helper.buildCheckoutSessionPayload({
      orderId: 12,
      userId: 3,
      total: 1500,
      reservationExpiresAt: new Date(Date.now() + 15 * 60_000),
      items: [{ name: 'Tea set', unitPrice: 1500, quantity: 1 }],
      itemsMark: 'a'.repeat(64),
      customerEmail: null,
      locale: 'en',
      texts: { delivery: 'Delivery', description: 'Shop order #12' },
    });
  };

  it.each([
    ['jpy', 1500],
    ['isk', 150_000],
    ['eur', 150_000],
  ])('sends 1500 %s as %i', async (currency, units) => {
    const page = await pageIn(currency);

    expect(page.line_items?.[0]?.price_data?.unit_amount).toBe(units);
  });

  it('reads a sum of stripe back in the digits of the shop', async () => {
    const jpy = await importWithEnv<Checkout>(
      '@providers/payments/stripe/stripeCheckout.helper.js',
      {
        SHOP_CURRENCY: 'jpy',
        STRIPE_SECRET_KEY: 'sk_test_unit',
      },
    );
    const isk = await importWithEnv<Checkout>(
      '@providers/payments/stripe/stripeCheckout.helper.js',
      {
        SHOP_CURRENCY: 'isk',
        STRIPE_SECRET_KEY: 'sk_test_unit',
      },
    );

    expect(jpy.amountOfCents(1500)).toBe('1500');
    expect(jpy.amountOfCents(-1500)).toBe('-1500');
    expect(isk.amountOfCents(150_000)).toBe('1500.00');
  });
});

// Intl has digits of its own for a currency (none for the forint, the rupiah), not the ones the app
// charges in: a sum of a mail or a document is written with the digits of the app
describe('a sum written for a person', () => {
  it('shows the cents of a currency Intl writes without them, and none of the yen', () => {
    expect(moneyFormat('en', 'huf', 'code').format(1990.5)).toBe('HUF\u00a01,990.50');
    expect(moneyFormat('en', 'EUR').format(8.3)).toBe('€8.30');
    expect(moneyFormat('en', 'JPY').format(1500)).toBe('¥1,500');
  });

  it('has the digits the app counts in for every currency it takes', () => {
    const other = Intl.supportedValuesOf('currency')
      .filter((code) => !CURRENCIES_WITH_THREE_DIGITS.has(code.toLowerCase()))
      .filter((code) => {
        const { minimumFractionDigits, maximumFractionDigits } = moneyFormat(
          'en',
          code,
        ).resolvedOptions();
        const digits = currencyDigits(code);
        return minimumFractionDigits !== digits || maximumFractionDigits !== digits;
      });

    expect(other).toEqual([]);
  });

  // the rule of the digits is in one place: a format of money made elsewhere takes the ones of Intl
  it('is made by moneyFormat alone', () => {
    const src = path.join(process.cwd(), 'src');
    const makers = readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.ts'))
      .filter((name) => /style:\s*'currency'/.test(readFileSync(path.join(src, name), 'utf8')))
      .map((name) => name.replaceAll('\\', '/'));

    expect(makers).toEqual(['helpers/money.ts']);
  });
});

describe('the values of the customs papers', () => {
  it('are whole in a shop of yen', async () => {
    const { customsOf } = await importWithEnv<Shapes>(
      '@providers/delivery/shippypro/shippyProShapes.js',
      { SHOP_CURRENCY: 'jpy' },
    );

    const [line] = customsOf([
      {
        description: 'Lamp',
        quantity: 3,
        unitValue: 1000,
        weightGrams: 500,
        hsCode: '940520',
        originCountry: 'JP',
        sku: null,
        tax: 272,
      },
    ]);

    // 2728 of three units: 909.33 each
    expect(line).toMatchObject({ UnitValue: 909, Currency: 'JPY' });
  });
});
