import { describe, expect, it } from '@jest/globals';

import { paidOfRowBy } from '@routes/api/returns/services/helpers/returnCardMoney.helper.js';

import type { ReturnMoneyLine } from '@routes/api/returns/services/helpers/returnMoneyLines.helper.js';

// what a row of a statement had of its money, as the card shows it; what the lines paid of a row
// is rowPaidOf (returnMoneyLines.helper.test.ts)

const paid = (returnItemId: number, amount: number) =>
  ({
    event: 'money.refund',
    purpose: 'return',
    part: 'goods',
    meta: [{ returnItemId, amount }],
  }) as unknown as ReturnMoneyLine;

describe('paidOfRowBy', () => {
  it('gives all of the money of a refunded row, whatever its lines say', () => {
    expect(paidOfRowBy([paid(6, 4)])(6, 'refunded', 10)).toBe(10);
  });

  it('gives what the lines paid of a row, never under 0 nor over its amount', () => {
    const paidOfRow = paidOfRowBy([paid(6, 4), paid(7, 15), paid(8, -2)]);

    expect(paidOfRow(6, 'not_refunded', 10)).toBe(4);
    expect(paidOfRow(7, 'pending', 10)).toBe(10);
    expect(paidOfRow(8, 'not_refunded', 10)).toBe(0);
  });

  it('takes a row no line names as paid only while a transfer is on its way', () => {
    const paidOfRow = paidOfRowBy([]);

    expect(paidOfRow(9, 'pending', 10)).toBe(10);
    expect(paidOfRow(9, 'not_refunded', 10)).toBe(0);
  });
});
