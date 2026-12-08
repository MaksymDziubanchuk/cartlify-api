import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import fc from 'fast-check';

import { prisma } from '@db/client.js';

import { inRolledBackTx, type DbSession } from '../../helpers/db.js';
import { cartOf, confirm, pay, payableOf, stockOf } from '../../helpers/dbOrders.js';
import { batchesOf, receive, stockLogOf, writeOff } from '../../helpers/dbStock.js';
import {
  closeSessions,
  createProduct,
  createUser,
  type TestUser,
} from '../../helpers/factories.js';

// The stock of a variant and the money of its orders through a random run of what the shop does
// with it: a delivery comes in, buyers confirm orders, pay them on time or late, cancel the
// payment, an admin writes units off. After every step the rules of the stock hold: the database
// says what a model of the shop says, the reserve stays within the stock, the stock log and the
// batches add up to the stock, and the money journal holds what each paid order cost

let admin: TestUser;
const buyers: TestUser[] = [];

beforeAll(async () => {
  admin = await createUser({ role: 'ADMIN' });
  for (let i = 0; i < 3; i++) buyers.push(await createUser());
});

afterAll(async () => {
  try {
    await closeSessions([admin.id, ...buyers.map((b) => b.id)]);
  } finally {
    await prisma.$disconnect();
  }
});

type Step =
  | { kind: 'receive'; quantity: number }
  | { kind: 'order'; buyer: number; quantity: number }
  | { kind: 'pay'; order: number }
  | { kind: 'cancel'; order: number }
  | { kind: 'writeOff'; quantity: number };

const steps = fc.array(
  fc.oneof(
    fc.record({ kind: fc.constant('receive' as const), quantity: fc.integer({ min: 1, max: 5 }) }),
    fc.record({
      kind: fc.constant('order' as const),
      buyer: fc.integer({ min: 0, max: 2 }),
      quantity: fc.integer({ min: 1, max: 4 }),
    }),
    fc.record({ kind: fc.constant('pay' as const), order: fc.nat(5) }),
    fc.record({ kind: fc.constant('cancel' as const), order: fc.nat(5) }),
    fc.record({ kind: fc.constant('writeOff' as const), quantity: fc.integer({ min: 1, max: 3 }) }),
  ),
  { minLength: 1, maxLength: 12 },
);

type Order = {
  id: number;
  buyer: TestUser;
  quantity: number;
  status: 'waiting' | 'unconfirmed' | 'paid';
};
type Model = { stock: number; reserved: number; orders: Order[] };

const free = (m: Model) => m.stock - m.reserved;

async function step(db: DbSession, variantId: number, m: Model, s: Step): Promise<void> {
  if (s.kind === 'receive') {
    const outcome = await receive(db, { role: 'ADMIN', userId: admin.id }, variantId, {
      quantity: s.quantity,
    });
    expect(outcome.ok).toBe(true);
    m.stock += s.quantity;
    return;
  }

  if (s.kind === 'order') {
    const buyer = buyers[s.buyer]!;
    const orderId = await cartOf(db, buyer.id, [[variantId, s.quantity]]);
    const confirmed = await confirm(db, buyer.id, orderId);
    // the free units decide: what is reserved by the orders that wait is not free
    expect(confirmed.ok).toBe(s.quantity <= free(m));
    if (confirmed.ok) {
      m.reserved += s.quantity;
      m.orders.push({ id: orderId, buyer, quantity: s.quantity, status: 'waiting' });
    } else {
      // the buyer leaves the cart: a user has one cart
      await db.as({ role: 'USER', userId: buyer.id });
      await db.rows('delete from cartlify.orders where id = $1', orderId);
    }
    return;
  }

  if (s.kind === 'writeOff') {
    const taken = await writeOff(db, { role: 'ADMIN', userId: admin.id }, variantId, {
      quantity: s.quantity,
    });
    // only free units go: what the orders that wait reserved stays (INSUFFICIENT_AVAILABLE_STOCK)
    expect(taken.ok).toBe(s.quantity <= free(m));
    if (taken.ok) m.stock -= s.quantity;
    return;
  }

  const order = m.orders[s.order % Math.max(m.orders.length, 1)];
  if (!order) return;

  if (s.kind === 'pay') {
    const result = await pay(db, admin.id, order.id);
    if (order.status === 'paid') {
      expect(result).toBe('ALREADY_PAID_SAME_PAYMENT');
    } else if (order.status === 'waiting') {
      // the reserve becomes the sale
      expect(result).toBe('PAID');
      m.reserved -= order.quantity;
      m.stock -= order.quantity;
      order.status = 'paid';
    } else {
      // a late payment takes free units only
      const takes = order.quantity <= free(m);
      expect(result).toBe(takes ? 'PAID' : 'OUT_OF_STOCK');
      if (takes) {
        m.stock -= order.quantity;
        order.status = 'paid';
      }
    }
    return;
  }

  if (s.kind === 'cancel') {
    await db.as({ role: 'USER', userId: order.buyer.id });
    const outcome = await db.attempt(
      'select 1 as done from cartlify.cancel_order_payment($1::int)',
      order.id,
    );
    expect(outcome.ok).toBe(order.status === 'waiting');
    if (outcome.ok) {
      m.reserved -= order.quantity;
      order.status = 'unconfirmed';
    }
    return;
  }
}

async function holds(db: DbSession, variantId: number, m: Model): Promise<void> {
  const stock = await stockOf(db, admin.id, variantId);
  expect(stock).toEqual({ stock: m.stock, reserved: m.reserved });
  expect(stock!.reserved).toBeGreaterThanOrEqual(0);
  expect(stock!.reserved).toBeLessThanOrEqual(stock!.stock);

  // each line of the stock log moves the stock from the line before it
  const lines = await stockLogOf(db, admin.id, variantId);
  let after = 0;
  for (const line of lines) {
    after += line.quantityChange;
    expect(line.stockAfter).toBe(after);
  }
  expect(after).toBe(m.stock);

  // the units left in the batches are the stock
  const batches = await batchesOf(db, admin.id, variantId);
  expect(batches.reduce((sum, batch) => sum + batch.remaining, 0)).toBe(m.stock);

  // a paid order has its money in the journal, what its items and delivery cost
  for (const order of m.orders.filter((o) => o.status === 'paid')) {
    await db.as({ role: 'ADMIN', userId: admin.id });
    const [money] = await db.rows<{ sum: string | null }>(
      `select sum(amount)::text as sum from cartlify.money_log
       where "orderId" = $1 and purpose = 'order'`,
      order.id,
    );
    expect(Number(money!.sum)).toBe(Number(await payableOf(db, admin.id, order.id)));
  }
}

describe('the stock and the money of a variant through a run of the shop', () => {
  it('keeps the rules of the stock after every step', async () => {
    await fc.assert(
      fc.asyncProperty(steps, async (run) => {
        const product = await createProduct({ price: 10, stock: 0 });
        await inRolledBackTx(async (db) => {
          const m: Model = { stock: 0, reserved: 0, orders: [] };
          for (const s of run) {
            await step(db, product.variantId, m, s);
            await holds(db, product.variantId, m);
          }
        });
      }),
      { numRuns: 40 },
    );
  });
});
