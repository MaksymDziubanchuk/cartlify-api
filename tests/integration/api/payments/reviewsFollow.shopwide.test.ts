import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';

import { stripeProvider } from '@providers/payments/stripe/stripe.provider.js';
import { getRedis } from '@redis/client.js';
import { redisKeys } from '@redis/keys.js';
import { followPaymentReviews } from '@routes/api/payments/services/paymentChecks.service.js';

import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, type Csrf } from '../../../helpers/csrf.js';
import { closeSessions, createProduct, createUser } from '../../../helpers/factories.js';
import { holdForReview, placeOrder } from '../../../helpers/orders.js';
import { inRoleTx } from '../../../helpers/ownerDb.js';

// The worker of the money reads again the reviews that hold an order longer than a day, 20 a run.
// The ones it read today keep their place among the orders (a mark of Redis only skips them): the
// run goes on after the order the last one ended with, so the twenty-first is reached. The run takes
// every held order of the shop, so this file runs alone (shopwide)

let app: FastifyInstance;
let csrf: Csrf;
const userIds: number[] = [];

const log = { info: () => {}, warn: () => {}, error: () => {} };
const due = { heldBefore: new Date(Date.now() + 60 * 60_000) };

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  // the orders the other files left held are let go, and the worker starts over
  await inRoleTx(
    'postgres',
    (db) => db.rows(`update cartlify.orders set holds = '[]'::jsonb where holds <> '[]'::jsonb`),
    { commit: true },
  );
  await (await getRedis()).del(redisKeys.paymentReviewCursor);
});

afterAll(async () => {
  try {
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

describe('the reviews the worker reads again', () => {
  it('reach the order after the twenty a run took', async () => {
    const product = await createProduct({ price: 10, stock: 30 });
    const buyer = await createUser();
    userIds.push(buyer.id);
    const reviewIds: string[] = [];
    for (let i = 0; i < 21; i++) {
      const orderId = await placeOrder(app, csrf, buyer, product, 'paid');
      reviewIds.push(await holdForReview(orderId));
    }
    // the provider knows none of them: each read fails (and is warned of), the order stays held
    const asked = jest
      .spyOn(stripeProvider, 'getPaymentReview')
      .mockRejectedValue(new Error('no such review'));

    await followPaymentReviews(log, due);
    const first = asked.mock.calls.map(([id]) => id);
    await followPaymentReviews(log, due);
    const all = asked.mock.calls.map(([id]) => id);
    asked.mockRestore();

    expect(first).toEqual(reviewIds.slice(0, 20));
    expect(all).toContain(reviewIds[20]);
  });
});
