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
import { watchMail } from '../../../helpers/mail.js';
import { placeOrder } from '../../../helpers/orders.js';
import { openPaymentPage } from '../../../helpers/payments.js';
import {
  closeOpenSessions,
  payCheckoutSession,
  readSession,
  withStripeOutOfReach,
} from '../../../helpers/stripe.js';
import { takeLogs } from '../../../helpers/logs.js';

// a variant or a product taken out of sale while an order waits for its payment with it: the answer
// of the removal names those orders, and an admin cancels the reserve of one (the order goes back to
// the cart of the buyer, its payment page closes, its units are free). The buyer gets no mail: the
// order was never paid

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
    await closeOpenSessions();
    await closeSessions(users);
  } finally {
    await stopApp();
  }
});

const buyer = async () => {
  const user = await createUser();
  users.push(user.id);
  return user;
};

const send = (method: 'DELETE' | 'POST', url: string, actor: TestUser = admin) =>
  app.inject({ method, url, headers: withCsrf(csrf, accessCookie(actor)) });

const orderOf = (id: number) =>
  asAdmin((tx) =>
    tx.order.findUniqueOrThrow({ where: { id }, select: { status: true, confirmed: true } }),
  );

describe('the orders that wait for their payment with what is taken out of sale', () => {
  it('names them when a variant is taken out of sale, and an admin cancels the reserve of one', async () => {
    const product = await createProduct({ price: 10, stock: 5 });
    const second = await createVariant(product.id, { price: 12, stock: 4 });
    const waiting = await placeOrder(
      app,
      csrf,
      await buyer(),
      { ...product, variantId: second.id },
      'waiting',
      2,
    );
    const other = await placeOrder(app, csrf, await buyer(), product, 'waiting');
    const mails = watchMail();

    const removed = await send('DELETE', `/api/products/${product.id}/variants/${second.id}`);
    const cancelled = await send('POST', `/api/orders/${waiting}/reserve-cancel`);
    const reserved = await asAdmin((tx) =>
      tx.productVariant.findUniqueOrThrow({
        where: { id: second.id },
        select: { reservedStock: true },
      }),
    );

    expect(removed.statusCode).toBe(200);
    expect(removed.json().waitingOrderIds).toEqual([waiting]);
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json()).toMatchObject({ orderId: waiting, status: 'unconfirmed' });
    expect(await orderOf(waiting)).toEqual({ status: 'unconfirmed', confirmed: false });
    expect(await orderOf(other)).toEqual({ status: 'waiting', confirmed: true });
    expect(reserved.reservedStock).toBe(0);
    expect(mails).toHaveLength(0);
    const line = await asAdmin((tx) =>
      tx.adminAuditLog.findFirst({
        where: { entityType: 'order', entityId: waiting, event: 'order.reserve_cancel' },
        select: { actorId: true },
      }),
    );
    expect(line).toEqual({ actorId: admin.id });
  });

  it('names them when a product is taken out of sale', async () => {
    const product = await createProduct({ price: 10, stock: 5 });
    const waiting = await placeOrder(app, csrf, await buyer(), product, 'waiting');

    const removed = await send('DELETE', `/api/products/${product.id}`);

    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toMatchObject({
      message: 'PRODUCT_DELETED',
      waitingOrderIds: [waiting],
    });
  });

  // the payment page closes first, as when the buyer gives the payment up: a page left open would
  // take the money of an order that is a cart again, and the shop would pay the fee of its refund
  it('closes the payment page before the reserve goes', async () => {
    const owner = await buyer();
    const product = await createProduct({ price: 10, stock: 5 });
    const waiting = await placeOrder(app, csrf, owner, product, 'waiting');
    const sessionId = await openPaymentPage(app, csrf, owner, waiting);

    const cancelled = await send('POST', `/api/orders/${waiting}/reserve-cancel`);

    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json()).toEqual({ orderId: waiting, status: 'unconfirmed' });
    expect((await readSession(sessionId)).status).toBe('expired');
  });

  it('refuses when the page took the money already: the order is paid', async () => {
    const owner = await buyer();
    const product = await createProduct({ price: 10, stock: 5 });
    const waiting = await placeOrder(app, csrf, owner, product, 'waiting');
    await payCheckoutSession(await openPaymentPage(app, csrf, owner, waiting));

    const cancelled = await send('POST', `/api/orders/${waiting}/reserve-cancel`);

    expect([cancelled.statusCode, cancelled.json().errorCode]).toEqual([409, 'ORDER_ALREADY_PAID']);
    expect(await orderOf(waiting)).toEqual({ status: 'waiting', confirmed: true });
  });

  it('changes nothing while the provider cannot be asked to close the page', async () => {
    const owner = await buyer();
    const product = await createProduct({ price: 10, stock: 5 });
    const waiting = await placeOrder(app, csrf, owner, product, 'waiting');
    const sessionId = await openPaymentPage(app, csrf, owner, waiting);

    const cancelled = await withStripeOutOfReach(() =>
      send('POST', `/api/orders/${waiting}/reserve-cancel`),
    );

    expect([cancelled.statusCode, cancelled.json().errorCode]).toEqual([
      503,
      'PAYMENT_PROVIDER_UNAVAILABLE',
    ]);
    expect(await orderOf(waiting)).toEqual({ status: 'waiting', confirmed: true });
    expect((await readSession(sessionId)).status).toBe('open');
    expect(
      takeLogs({ msg: 'request failed', errorCode: 'PAYMENT_PROVIDER_UNAVAILABLE' }),
    ).toHaveLength(1);
  });

  it('refuses the reserve of an order that does not wait for its payment, and a buyer', async () => {
    const product = await createProduct({ price: 10, stock: 5 });
    const owner = await buyer();
    const paid = await placeOrder(app, csrf, owner, product, 'paid');
    const waiting = await placeOrder(app, csrf, owner, product, 'waiting');

    const ofPaid = await send('POST', `/api/orders/${paid}/reserve-cancel`);
    const byBuyer = await send('POST', `/api/orders/${waiting}/reserve-cancel`, owner);
    const missing = await send('POST', '/api/orders/2000000000/reserve-cancel');

    expect([ofPaid.statusCode, ofPaid.json().errorCode]).toEqual([409, 'ORDER_STATUS_NOT_WAITING']);
    expect(byBuyer.statusCode).toBe(403);
    expect([missing.statusCode, missing.json().errorCode]).toEqual([404, 'ORDER_NOT_FOUND']);
  });
});
