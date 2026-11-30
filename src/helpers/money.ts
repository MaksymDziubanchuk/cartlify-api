import { currencyDigits } from '@config/currency.js';
import env from '@config/env.js';

// The money of the shop, counted in its own digits (src/config/currency.ts): two after the point,
// or none for a currency with no cents (the yen, the won). The currency is fixed for the life of the
// process (SHOP_CURRENCY), so are these; the database rounds the same way (cartlify.money_digits)

export const MONEY_DIGITS = currencyDigits(env.SHOP_CURRENCY);

// the smallest step of an amount: 0.01, or 1 for a currency with no cents
export const MONEY_STEP = MONEY_DIGITS === 0 ? 1 : 0.01;

const SCALE = 10 ** MONEY_DIGITS;

// an amount as a whole number of its smallest units (cents, or the units themselves), half up, with
// no error of float arithmetic: 10.15 is 1015, not 1014.9999999999999 (twelve significant digits
// hold every amount of the shop, the columns have ten)
export const minorOf = (amount: number): number =>
  Math.round(Number.parseFloat((amount * SCALE).toPrecision(12)));

// the amount of so many smallest units
export const amountOfMinor = (minor: number): number => minor / SCALE;

// an amount rounded half up to the digits of the shop
export const roundMoney = (amount: number): number => amountOfMinor(minorOf(amount));

// an amount as text with the digits of the shop, for a file or a document: 10.50, or 1050
export const moneyText = (amount: number): string => amount.toFixed(MONEY_DIGITS);

// the way a sum is written for a person (a mail, a document): in their language, with the sign or
// the code of the currency and the digits the app counts it in. Intl has digits of its own (none for
// the forint, the rupiah), and a sum written with them is not the one that was paid
export function moneyFormat(
  locale: string,
  currency: string,
  currencyDisplay: 'symbol' | 'code' = 'symbol',
): Intl.NumberFormat {
  const digits = currencyDigits(currency);
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: currency.trim().toUpperCase(),
    currencyDisplay,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}
