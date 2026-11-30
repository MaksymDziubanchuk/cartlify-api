import { existsSync } from 'node:fs';

import { describe, expect, it } from '@jest/globals';

import {
  documentDate,
  documentFonts,
  documentMoney,
  renderTaxDocumentPdf,
  type TaxDocumentForPdf,
} from '../../../../src/services/documents/taxDocumentPdf.js';

// The PDF of an invoice or a credit note (docs/taxes.md): a table of many lines goes on as many
// pages as it needs, each with the head of the table; a code of a receipt that is no picture is
// left out, not a failure. The sums, the dates and the font are of the language of the document
// (docs/languages.md)

const doc = (lines: number, set: Partial<TaxDocumentForPdf> = {}): TaxDocumentForPdf => ({
  kind: 'invoice',
  series: 'F/2026',
  number: 7,
  createdAt: new Date('2026-11-22T10:00:00Z'),
  locale: 'en',
  currency: 'EUR',
  seller: { name: 'Cartlify S.L.', address: 'Calle Mayor 1, Madrid', taxNumber: 'B12345674' },
  buyer: { name: 'Anna Koval', country: 'ES', city: 'Madrid', street: 'Gran Via', house: '1' },
  lines: Array.from({ length: lines }, (_, i) => ({
    kind: 'item' as const,
    name: `Socks of wool, the pair number ${i + 1} of a long name that goes on two lines`,
    quantity: 2,
    unitNet: 8.33,
    rate: 20,
    net: 16.67,
    tax: 3.33,
    gross: 20,
  })),
  totals: [{ rate: 20, net: 16.67 * lines, tax: 3.33 * lines, gross: 20 * lines }],
  details: { orderId: 42 },
  net: 16.67 * lines,
  tax: 3.33 * lines,
  gross: 20 * lines,
  taxCountry: 'ES',
  receipt: null,
  ...set,
});

const pagesOf = (pdf: Buffer) => (pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length;

describe('renderTaxDocumentPdf', () => {
  it('draws a table of many lines on the pages it needs, not a page a cell', async () => {
    const few = await renderTaxDocumentPdf(doc(3));
    const many = await renderTaxDocumentPdf(doc(120));

    expect(pagesOf(few)).toBe(1);
    // 120 lines of two rows of text each: a handful of pages
    expect(pagesOf(many)).toBeGreaterThan(1);
    expect(pagesOf(many)).toBeLessThanOrEqual(8);
  });

  it('leaves out a code of a receipt that is no picture', async () => {
    const pdf = await renderTaxDocumentPdf(
      doc(1, { receipt: { code: 'PHN2Zz48L3N2Zz4=', text: 'QR tributario:', url: null } }),
    );

    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  });
});

// the spaces Intl puts in (a space that does not break, a narrow one) read as plain spaces
const plain = (text: string) => text.replace(/\s/g, ' ');

describe('the sums, the dates and the font of a document', () => {
  it('writes a sum with the code of the currency and the digits it has, in the language of the document', () => {
    expect(plain(documentMoney(8.33, 'EUR', 'en'))).toBe('EUR 8.33');
    expect(plain(documentMoney(1234.5, 'EUR', 'uk'))).toBe('1 234,50 EUR');
    // a currency with no cents shows none
    expect(plain(documentMoney(1500, 'JPY', 'en'))).toBe('JPY 1,500');
  });

  it('writes the day of the shop in the language of the document, English with the day first', () => {
    // 23:30 in UTC is already the next day in Madrid
    const late = new Date('2026-11-22T23:30:00Z');

    expect(documentDate(late, 'en', 'Europe/Madrid')).toBe('23 November 2026');
    expect(documentDate(late, 'uk', 'UTC')).toBe('22 листопада 2026 р.');
  });

  it('takes the font the dictionary of the language names, a file of the repository', () => {
    const fonts = documentFonts('uk');

    expect(fonts.regular).toMatch(/NotoSans-Regular\.ttf$/);
    expect(fonts.bold).toMatch(/NotoSans-Bold\.ttf$/);
    expect(existsSync(fonts.regular) && existsSync(fonts.bold)).toBe(true);
  });
});
