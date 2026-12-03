import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { prisma } from '@db/client.js';

import { inRolledBackTx, type DbSession } from '../../helpers/db.js';
import { stepOf } from '../../helpers/dbMoney.js';
import { paidOrderOf } from '../../helpers/dbOrders.js';
import {
  closeSessions,
  createProduct,
  createUser,
  type TestProduct,
  type TestUser,
} from '../../helpers/factories.js';

// A statement of the goods of an order across the values that decide where its goods stand, each
// pair of values at least once (the cases were made with PICT, github.com/microsoft/pict, from the
// model in the comment below):
//   Source: admin, account
//   Order: paid, shipped, delivered
//   Basis: withdrawal, other
//   Part: whole, part
//   IF [Source] = "account" THEN [Basis] = "withdrawal";
// The goods of an order not sent are on the shelf: they come back at once, and an order with every
// unit back is cancelled; the goods of a sent order wait for their parcel (decision 3 of the check of
// the logic). The single cases are in db/returns.test.ts

let buyer: TestUser;
let admin: TestUser;
let product: TestProduct;

beforeAll(async () => {
  buyer = await createUser();
  admin = await createUser({ role: 'ADMIN' });
  product = await createProduct({ price: 10, stock: 50 });
});

afterAll(async () => {
  try {
    await closeSessions([buyer.id, admin.id]);
  } finally {
    await prisma.$disconnect();
  }
});

type Source = 'admin' | 'account';
type Order = 'paid' | 'shipped' | 'delivered';

const CASES: [Source, Order, 'withdrawal' | 'other', 'whole' | 'part'][] = [
  ['admin', 'delivered', 'withdrawal', 'whole'],
  ['admin', 'paid', 'other', 'whole'],
  ['admin', 'shipped', 'other', 'part'],
  ['admin', 'delivered', 'other', 'part'],
  ['account', 'paid', 'withdrawal', 'part'],
  ['account', 'delivered', 'withdrawal', 'whole'],
  ['account', 'shipped', 'withdrawal', 'whole'],
];

async function statementOf(
  db: DbSession,
  orderId: number,
  itemId: number,
  quantity: number,
  source: Source,
  basis: 'withdrawal' | 'other',
) {
  await db.as(
    source === 'admin' ? { role: 'ADMIN', userId: admin.id } : { role: 'USER', userId: buyer.id },
  );
  const [made] = await db.rows<{ id: number }>(
    `select cartlify.create_return(
       $1::int, $2::jsonb, $3::cartlify."ReturnSource", $4::cartlify."ReturnBasis",
       $5::cartlify."ReturnReason", $6::text, 'Anna Koval', 'anna@example.com', null, null, 4,
       'Europe/Madrid'
     ) as id`,
    orderId,
    JSON.stringify([{ orderItemId: itemId, quantity }]),
    source,
    basis,
    source === 'admin' ? (basis === 'other' ? 'defect' : 'other') : null,
    source === 'account' ? 'I changed my mind.' : null,
  );
  return made!.id;
}

describe('a statement of the goods of an order, the values that decide it in pairs', () => {
  it.each(CASES)('of %s, the order %s, %s, the %s of it', async (source, order, basis, part) => {
    const out = await inRolledBackTx(async (db) => {
      const orderId = await paidOrderOf(db, buyer.id, admin.id, [[product.variantId, 2]]);
      if (order !== 'paid') await stepOf(db, admin.id, orderId, 'shipped');
      if (order === 'delivered') await stepOf(db, admin.id, orderId, 'delivered');
      await db.as({ role: 'ADMIN', userId: admin.id });
      const [item] = await db.rows<{ id: number }>(
        'select id from cartlify.order_items where "orderId" = $1',
        orderId,
      );
      const returnId = await statementOf(
        db,
        orderId,
        item!.id,
        part === 'whole' ? 2 : 1,
        source,
        basis,
      );
      await db.as({ role: 'ADMIN', userId: admin.id });
      const rows = await db.rows<{ goods: string }>(
        'select goods::text as goods from cartlify.return_items where "returnId" = $1',
        returnId,
      );
      const [state] = await db.rows<{ status: string }>(
        'select status::text as status from cartlify.orders where id = $1',
        orderId,
      );
      return { goods: rows.map((row) => row.goods), status: state!.status };
    });

    expect(out.goods).toEqual([order === 'paid' ? 'to_stock' : 'expected']);
    expect(out.status).toBe(order === 'paid' && part === 'whole' ? 'cancelled' : order);
  });
});
