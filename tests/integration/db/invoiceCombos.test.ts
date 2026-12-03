import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { prisma } from '@db/client.js';

import { inRolledBackTx, type DbSession } from '../../helpers/db.js';
import { invoicedOrderOf, invoiceShopOf } from '../../helpers/dbTaxDocuments.js';
import {
  closeSessions,
  createProduct,
  createUser,
  type TestProduct,
  type TestUser,
} from '../../helpers/factories.js';

// The invoice of a paid order across the values that decide it, each pair of values at least once
// (the cases were made with PICT, github.com/microsoft/pict, from the model in the comment below):
//   Mode: every_order, on_request
//   Asked: yes, no
//   Rule: seller_20, seller_10, none
//   Variants: one, two
//   Late: in_time, after_reservation
// An order of two units at 10 of each variant and a delivery of 5. The invoice comes with the
// payment for every order, or on request for the one the buyer asked it for, the payment in time or
// after the reservation ended; it copies the sum paid, and its tax is the one of the lines at the
// rate of the rule (none: no tax). The single cases are in db/taxDocuments.test.ts

let buyer: TestUser;
let admin: TestUser;
let lamp: TestProduct;
let mug: TestProduct;

beforeAll(async () => {
  buyer = await createUser();
  admin = await createUser({ role: 'ADMIN' });
  // 10 a unit
  lamp = await createProduct({ stock: 50 });
  mug = await createProduct({ stock: 50 });
});

afterAll(async () => {
  try {
    await closeSessions([buyer.id, admin.id]);
  } finally {
    await prisma.$disconnect();
  }
});

type Mode = 'every_order' | 'on_request';
type Rule = 'seller_20' | 'seller_10' | 'none';

const RULES: Record<Rule, { rule: string; country: string; rate: number | null }> = {
  seller_20: { rule: 'seller', country: 'ES', rate: 20 },
  seller_10: { rule: 'seller', country: 'ES', rate: 10 },
  none: { rule: 'none', country: 'ES', rate: null },
};

// the tax inside a gross sum at a rate, half up
const taxIn = (gross: number, rate: number | null) =>
  rate === null ? 0 : Math.round(((gross * rate) / (100 + rate)) * 100 + Number.EPSILON) / 100;

const docsOf = async (db: DbSession, orderId: number) => {
  await db.as({ role: 'ADMIN', userId: admin.id });
  return db.rows<{ kind: string; gross: number; tax: number }>(
    `select kind::text as kind, gross::float8 as gross, tax::float8 as tax
     from cartlify.tax_documents where "orderId" = $1 order by id`,
    orderId,
  );
};

const paidOf = async (db: DbSession, orderId: number) => {
  await db.as({ role: 'ADMIN', userId: admin.id });
  const rows = await db.rows<{ amount: number }>(
    `select amount::float8 as amount from cartlify.money_log
     where "orderId" = $1 and event = 'money.payment' order by id`,
    orderId,
  );
  return rows.map((row) => row.amount);
};

// the cases of PICT, as it gave them
const CASES: [Mode, 'yes' | 'no', Rule, 'one' | 'two', 'in_time' | 'after_reservation'][] = [
  ['every_order', 'no', 'seller_20', 'one', 'in_time'],
  ['every_order', 'yes', 'none', 'two', 'after_reservation'],
  ['on_request', 'yes', 'none', 'one', 'in_time'],
  ['on_request', 'yes', 'seller_10', 'one', 'after_reservation'],
  ['on_request', 'yes', 'seller_20', 'two', 'after_reservation'],
  ['on_request', 'no', 'seller_10', 'two', 'in_time'],
  ['every_order', 'no', 'none', 'one', 'after_reservation'],
  ['every_order', 'no', 'seller_10', 'one', 'in_time'],
];

describe('the invoice of a paid order, the values that decide it in pairs', () => {
  it.each(CASES)(
    '%s, asked %s, rule %s, %s variant(s), paid %s',
    async (mode, asked, rule, variants, late) => {
      const result = await inRolledBackTx(async (db) => {
        await invoiceShopOf(db, admin.id, mode);
        const orderId = await invoicedOrderOf(
          db,
          {
            buyerId: buyer.id,
            adminId: admin.id,
            variantIds: variants === 'one' ? [lamp.variantId] : [lamp.variantId, mug.variantId],
          },
          asked === 'yes',
          RULES[rule],
          { reservationLost: late === 'after_reservation' },
        );
        return { docs: await docsOf(db, orderId), paid: await paidOf(db, orderId) };
      });

      const lines = variants === 'one' ? 1 : 2;
      const gross = 20 * lines + 5;
      const rate = RULES[rule].rate;
      // the payment is a line of the goods and one of the delivery
      expect(result.paid).toEqual([20 * lines, 5]);
      const made = mode === 'every_order' || asked === 'yes';
      expect(result.docs).toEqual(
        made
          ? [
              {
                kind: 'invoice',
                gross,
                tax: Math.round((taxIn(20, rate) * lines + taxIn(5, rate)) * 100) / 100,
              },
            ]
          : [],
      );
    },
  );
});
