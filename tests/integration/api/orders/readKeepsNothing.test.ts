import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { accessCookie } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import {
  closeSessions,
  createProduct,
  createUser,
  createVariant,
  type TestUser,
} from '../../../helpers/factories.js';
import { loseReservation, placeOrder, shippingData } from '../../../helpers/orders.js';

// A read of an order writes nothing: GET of the cart, of an order and of the list shows an order
// that is not confirmed at the prices of now and without the items a buyer does not see, and the
// database keeps it as it was. The confirmation brings the order there itself and takes the sum
// the page showed

let app: FastifyInstance;
let csrf: Csrf;
let admin: TestUser;
const userIds: number[] = [];

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await createUser({ role: 'ADMIN' });
  userIds.push(admin.id);
});

afterAll(async () => {
  try {
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

const newBuyer = async () => {
  const buyer = await createUser();
  userIds.push(buyer.id);
  return buyer;
};

const get = (buyer: TestUser, url: string) =>
  app.inject({ method: 'GET', url, headers: { cookie: accessCookie(buyer) } });

const asStaff = () => withCsrf(csrf, accessCookie(admin));

// what the database keeps of the items of the order: [variant, unit price]
const storedItems = (orderId: number) =>
  asAdmin(async (tx) =>
    (
      await tx.orderItem.findMany({
        where: { orderId },
        orderBy: { id: 'asc' },
        select: { variantId: true, unitPrice: true },
      })
    ).map((item) => [item.variantId, Number(item.unitPrice)]),
  );

// a product of two variants in the order of the buyer: the price of the first goes up, the second
// is taken out of sale
async function changedOrder(stage: 'cart' | 'unconfirmed', hide = true) {
  const buyer = await newBuyer();
  const product = await createProduct({ price: 10, stock: 5 });
  const second = await createVariant(product.id, { price: 7, stock: 5 });
  for (const variantId of [product.variantId, second.id]) {
    const added = await app.inject({
      method: 'POST',
      url: '/api/orders/current/items',
      headers: withCsrf(csrf, accessCookie(buyer)),
      payload: { variantId, quantity: 1 },
    });
    expect(added.statusCode).toBe(200);
  }
  const { id: orderId } = (await get(buyer, '/api/orders/current')).json();
  if (stage === 'unconfirmed') {
    const confirmed = await app.inject({
      method: 'POST',
      url: '/api/orders/current/confirm',
      headers: withCsrf(csrf, accessCookie(buyer)),
      payload: { orderId, expectedItemsTotal: 17, ...shippingData },
    });
    expect(confirmed.statusCode).toBe(200);
    await loseReservation(orderId);
  }

  const raised = await app.inject({
    method: 'PATCH',
    url: `/api/products/${product.id}/variants/${product.variantId}`,
    headers: asStaff(),
    payload: { price: 12 },
  });
  expect(raised.statusCode).toBe(200);
  if (!hide) return { buyer, orderId, product, second };
  const removed = await app.inject({
    method: 'DELETE',
    url: `/api/products/${product.id}/variants/${second.id}`,
    headers: asStaff(),
  });
  expect(removed.statusCode).toBe(200);

  return { buyer, orderId, product, second };
}

describe('a read of an order that is not confirmed', () => {
  it('shows the cart at the prices of now and keeps the cart as it was', async () => {
    const { buyer, orderId, product, second } = await changedOrder('cart');

    const read = await get(buyer, '/api/orders/current');

    expect(read.statusCode).toBe(200);
    expect(read.json()).toMatchObject({ id: orderId, itemsTotal: 12 });
    expect(read.json().items).toEqual([expect.objectContaining({ unitPrice: 12 })]);
    expect(await storedItems(orderId)).toEqual([
      [product.variantId, 10],
      [second.id, 7],
    ]);
  });

  it.each([
    ['the order', (orderId: number) => `/api/orders/${orderId}`],
    ['the list', () => '/api/orders'],
  ])('shows %s that lost its reservation fresh and keeps it as it was', async (_what, url) => {
    const { buyer, orderId, product, second } = await changedOrder('unconfirmed');

    const read = await get(buyer, url(orderId));

    expect(read.statusCode).toBe(200);
    const body = read.json();
    const shown =
      'userId' in body ? body : body.items.find((o: { id: number }) => o.id === orderId);
    expect(shown).toMatchObject({ id: orderId, status: 'unconfirmed', itemsTotal: 12 });
    expect(await storedItems(orderId)).toEqual([
      [product.variantId, 10],
      [second.id, 7],
    ]);
  });
});

describe('POST /api/orders/current/confirm and the sum the page showed', () => {
  it('confirms the sum the read showed, at the prices of now', async () => {
    const { buyer, orderId, product } = await changedOrder('cart');
    const seen = (await get(buyer, '/api/orders/current')).json().itemsTotal;

    const res = await app.inject({
      method: 'POST',
      url: '/api/orders/current/confirm',
      headers: withCsrf(csrf, accessCookie(buyer)),
      payload: { orderId, expectedItemsTotal: seen, ...shippingData },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'waiting', itemsTotal: 12 });
    expect(await storedItems(orderId)).toEqual([[product.variantId, 12]]);
  });

  it('refuses the sum a page showed before a price changed, and writes nothing', async () => {
    const { buyer, orderId, product, second } = await changedOrder('cart', false);

    const res = await app.inject({
      method: 'POST',
      url: '/api/orders/current/confirm',
      headers: withCsrf(csrf, accessCookie(buyer)),
      payload: { orderId, expectedItemsTotal: 17, ...shippingData },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      errorCode: 'ORDER_PRICES_CHANGED',
      details: {
        itemsTotal: 19,
        items: [{ variantId: product.variantId, unitPrice: 10, price: 12 }],
      },
    });
    expect(await storedItems(orderId)).toEqual([
      [product.variantId, 10],
      [second.id, 7],
    ]);
    expect((await get(buyer, '/api/orders/current')).json()).toMatchObject({ status: 'pending' });
  });

  it('names the item taken out of sale a page still showed, and writes nothing', async () => {
    const { buyer, orderId, product, second } = await changedOrder('cart');

    const res = await app.inject({
      method: 'POST',
      url: '/api/orders/current/confirm',
      headers: withCsrf(csrf, accessCookie(buyer)),
      payload: { orderId, expectedItemsTotal: 17, ...shippingData },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      errorCode: 'ORDER_ITEMS_UNAVAILABLE',
      details: { items: [{ variantId: second.id, reason: 'deleted' }] },
    });
    expect(await storedItems(orderId)).toEqual([
      [product.variantId, 10],
      [second.id, 7],
    ]);
  });

  it('leaves the order of another buyer to the refusal of the confirmation', async () => {
    const owner = await newBuyer();
    const orderId = await placeOrder(app, csrf, owner, await createProduct(), 'cart');

    const res = await app.inject({
      method: 'POST',
      url: '/api/orders/current/confirm',
      headers: withCsrf(csrf, accessCookie(await newBuyer())),
      payload: { orderId, expectedItemsTotal: 0, ...shippingData },
    });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ errorCode: 'ORDER_NOT_FOUND' });
  });
});
