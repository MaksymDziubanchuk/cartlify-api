import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { accessCookie } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import {
  closeSessions,
  createCategory,
  createProduct,
  createUser,
  receiveBatch,
  stockLogOf,
  type TestUser,
} from '../../../helpers/factories.js';
import { placeOrder } from '../../../helpers/orders.js';
import { giveMoneyRight } from '../../../helpers/moneyManager.js';

// root corrects a batch written wrong at its delivery: the cost of a unit while no unit left the
// batch, the last good day at any time. The stock log keeps a line that moves no units, the value of
// a new cost goes into the period of the correction, the delivery keeps its own cost in its period

let app: FastifyInstance;
let csrf: Csrf;
let admin: TestUser;
let root: TestUser;
let startedAt: number;

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await createUser({ role: 'ADMIN' });
  root = await createUser({ role: 'ROOT' });
  // the money of the shop is for an admin root allowed to handle the money (decision 21)
  await giveMoneyRight(root.id, admin.id);
  startedAt = Date.now();
});

afterAll(async () => {
  try {
    await closeSessions([admin.id, root.id]);
  } finally {
    await stopApp();
  }
});

const correct = (batchId: number, body: Record<string, unknown>, actor: TestUser = root) =>
  app.inject({
    method: 'PATCH',
    url: `/api/admin/stock/batches/${batchId}`,
    headers: withCsrf(csrf, accessCookie(actor)),
    payload: body,
  });

const variantRows = async (categoryId: number, from: Date, to: Date) =>
  (
    await app.inject({
      method: 'GET',
      url: `/api/admin/reports/accounting/variants?${new URLSearchParams({
        from: from.toISOString(),
        to: to.toISOString(),
        categoryId: String(categoryId),
      })}`,
      headers: { cookie: accessCookie(admin) },
    })
  ).json().items as Array<{
    purchases: { units: number; value: number };
    stock: Record<'opening' | 'closing', { units: number; value: number }>;
  }>;

async function batchOf(unitCost: number, quantity = 4) {
  const category = await createCategory();
  const product = await createProduct({ stock: 0, price: 30, categoryId: category.id });
  const batchId = await receiveBatch({ variantId: product.variantId }, { quantity, unitCost });
  return { category, product, batchId };
}

describe('PATCH /api/admin/stock/batches/:batchId', () => {
  it('corrects the cost of a batch no unit left: the delivery keeps its cost in its period, the correction moves the value in its own', async () => {
    const { category, product, batchId } = await batchOf(12.5);

    const res = await correct(batchId, { unitCost: 1.25, note: 'The invoice says 1.25.' });
    const lines = await stockLogOf({ variantId: product.variantId });
    const correctedAt = (
      await asAdmin((tx) =>
        tx.stockLog.findFirstOrThrow({
          where: { variantId: product.variantId, event: 'stock.batch_correct' },
          select: { createdAt: true },
        }),
      )
    ).createdAt;
    const corrected = await asAdmin((tx) =>
      tx.stockLog.findFirstOrThrow({
        where: { variantId: product.variantId, event: 'stock.batch_correct' },
        select: { id: true },
      }),
    );
    const audit = await asAdmin((tx) =>
      tx.adminAuditLog.findFirstOrThrow({
        where: { entityId: product.variantId, action: 'STOCK_BATCH_CORRECT' },
        select: { actorId: true, event: true, meta: true },
      }),
    );
    const end = new Date(Date.now() + 60_000);
    const whole = await variantRows(category.id, new Date(startedAt - 60_000), end);
    const before = await variantRows(category.id, new Date(startedAt - 60_000), correctedAt);
    const after = await variantRows(category.id, correctedAt, end);

    expect(res.statusCode).toBe(200);
    expect(res.json().items).toEqual([
      expect.objectContaining({ id: batchId, unitCost: 1.25, quantity: 4, remaining: 4, value: 5 }),
    ]);
    expect(lines.map((l) => [l.event, l.quantityChange, l.stockAfter])).toEqual([
      ['stock.delivery', 4, 4],
      ['stock.batch_correct', 0, 4],
    ]);
    expect(lines[1]!.actorId).toBe(root.id);
    expect(lines[1]!.meta).toEqual(
      expect.arrayContaining([
        {
          field: 'batches',
          old: null,
          new: [
            { batchId, quantity: 4, unitCost: '1.25' },
            { batchId, quantity: -4, unitCost: '12.5' },
          ],
        },
        { field: 'unitCost', old: '12.5', new: '1.25' },
        { field: 'note', old: null, new: 'The invoice says 1.25.' },
      ]),
    );
    // nothing is told twice: the line of the admin log names the batch and the line of the stock
    // log, which keeps the old and the new cost and the reason
    expect(audit).toEqual({
      actorId: root.id,
      event: 'stock.batch_correct',
      meta: [
        { field: 'batchId', old: null, new: batchId },
        { field: 'stockLogId', old: null, new: corrected.id },
      ],
    });
    expect(whole[0]).toMatchObject({
      purchases: { units: 4, value: 5 },
      stock: { closing: { units: 4, value: 5 } },
    });
    expect(before[0]).toMatchObject({
      purchases: { units: 4, value: 50 },
      stock: { closing: { units: 4, value: 50 } },
    });
    expect(after[0]).toMatchObject({
      purchases: { units: 0, value: -45 },
      stock: { opening: { units: 4, value: 50 }, closing: { units: 4, value: 5 } },
    });
  });

  it('corrects the last good day at any time, but keeps the cost of a batch a unit left at it', async () => {
    const { product, batchId } = await batchOf(2);
    const buyer = await createUser();
    await placeOrder(app, csrf, buyer, product, 'paid', 1);

    const day = await correct(batchId, { expiresAt: '2031-03-01', note: 'The label says March.' });
    const none = await correct(batchId, { expiresAt: null, note: 'No last day after all.' });
    const cost = await correct(batchId, { unitCost: 3, note: 'Too late.' });

    expect(day.statusCode).toBe(200);
    expect(day.json().items[0]).toMatchObject({ expiresAt: '2031-03-01', unitCost: 2 });
    expect(none.json().items[0]).toMatchObject({ expiresAt: null });
    expect(cost.statusCode).toBe(409);
    expect(cost.json()).toMatchObject({ errorCode: 'STOCK_BATCH_COST_LOCKED' });
    expect(
      (await stockLogOf({ variantId: product.variantId })).map((l) => [l.event, l.quantityChange]),
    ).toEqual([
      ['stock.delivery', 4],
      ['stock.sale', -1],
      ['stock.batch_correct', 0],
      ['stock.batch_correct', 0],
    ]);
  });

  it('refuses an admin, a batch that is not there, and a correction that changes nothing', async () => {
    const { batchId } = await batchOf(2);

    const answers = [
      await correct(batchId, { unitCost: 1, note: 'Typo.' }, admin),
      await correct(2_000_000_000, { unitCost: 1, note: 'Typo.' }),
      await correct(batchId, { unitCost: 2, note: 'The same.' }),
      await correct(batchId, { note: 'Nothing to correct.' }),
    ];

    expect(answers.map((res) => [res.statusCode, res.json().errorCode])).toEqual([
      [403, expect.any(String)],
      [404, 'STOCK_BATCH_NOT_FOUND'],
      [400, 'STOCK_BATCH_CORRECTION_EMPTY'],
      [400, 'VALIDATION_ERROR'],
    ]);
  });
});
