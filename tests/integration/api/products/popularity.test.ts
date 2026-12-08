import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import {
  closeSessions,
  createProduct,
  createUser,
  type TestUser,
} from '../../../helpers/factories.js';
import { placeOrder } from '../../../helpers/orders.js';
import { cancelAndRefund } from '../../../helpers/returns.js';

// a purchase counts in the popularity of a product only when its order is paid and not cancelled,
// by the time of the payment: an order that waits for its payment is no purchase, and no cart either.
// 6 * ln(1 + cart adds) is 4 for one item in a cart, 12 * ln(1 + purchases) is 8 for one purchase

let app: FastifyInstance;
let csrf: Csrf;
let admin: TestUser;
const users: number[] = [];

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await createUser({ role: 'ADMIN' });
  users.push(admin.id);
});

afterAll(async () => {
  try {
    await closeSessions(users);
  } finally {
    await stopApp();
  }
});

const popularityOf = async (productId: number) =>
  (
    await asAdmin((tx) =>
      tx.product.findUniqueOrThrow({ where: { id: productId }, select: { popularity: true } }),
    )
  ).popularity;

const buyer = async () => {
  const user = await createUser();
  users.push(user.id);
  return user;
};

describe('the purchases of the popularity', () => {
  it('counts an item in a cart, nothing for an order that waits for its payment', async () => {
    const inCart = await createProduct({ price: 10, stock: 5 });
    const waiting = await createProduct({ price: 10, stock: 5 });
    await placeOrder(app, csrf, await buyer(), inCart, 'cart');
    await placeOrder(app, csrf, await buyer(), waiting, 'waiting');

    expect([await popularityOf(inCart.id), await popularityOf(waiting.id)]).toEqual([4, 0]);
  });

  it('counts a paid order as a purchase, and takes it back once the order is cancelled', async () => {
    const product = await createProduct({ price: 10, stock: 5 });
    const orderId = await placeOrder(app, csrf, await buyer(), product, 'paid');
    const paid = await popularityOf(product.id);

    await cancelAndRefund(admin.id, orderId);

    expect([paid, await popularityOf(product.id)]).toEqual([8, 0]);
  });
});
