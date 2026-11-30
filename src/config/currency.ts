// The digits after the point of a currency, the one fact of a currency the amounts of the app
// depend on: a currency with no minor unit (the yen, the won, the krona of Iceland) has whole
// amounts, every other one the app takes has cents. A currency of three digits (the dinars of
// Bahrain, Iraq, Jordan, Kuwait, Libya and Tunisia, the rial of Oman) is not taken at all: the
// columns of money hold two digits (docs/languages.md). The lists are of codes in lower case, the way the payment providers
// name them; how a provider counts the smallest unit of a currency is the provider's own business
// (src/providers/payments)

export const CURRENCIES_WITHOUT_CENTS: ReadonlySet<string> = new Set([
  'bif',
  'clp',
  'djf',
  'gnf',
  'isk',
  'jpy',
  'kmf',
  'krw',
  'mga',
  'pyg',
  'rwf',
  'ugx',
  'vnd',
  'vuv',
  'xaf',
  'xof',
  'xpf',
]);

export const CURRENCIES_WITH_THREE_DIGITS: ReadonlySet<string> = new Set([
  'bhd',
  'iqd',
  'jod',
  'kwd',
  'lyd',
  'omr',
  'tnd',
]);

// 0 or 2: the digits after the point of the amounts in this currency
export function currencyDigits(currency: string): 0 | 2 {
  return CURRENCIES_WITHOUT_CENTS.has(currency.trim().toLowerCase()) ? 0 : 2;
}
