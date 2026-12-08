import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';

import { closeRedis, connectRedis, getRedis } from '@redis/client.js';

import { startApp, stopApp } from '../../../helpers/app.js';
import { cancelPaidOrder } from '../../../helpers/cancel.js';
import { getCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import {
  closeSessions,
  createProduct,
  createUser,
  createVariant,
  stockLogOf,
  stockOf,
  type TestProduct,
  type TestUser,
} from '../../../helpers/factories.js';
import { moneyOfPayment } from '../../../helpers/lateRefund.js';
import { takeLogs } from '../../../helpers/logs.js';
import { watchMail } from '../../../helpers/mail.js';
import {
  deliverOrder,
  loseReservation,
  orderRowOf,
  placeOrder,
  placeOrderOf,
  shipOrder,
} from '../../../helpers/orders.js';
import { auditLinesOf, markVariantDeleted, stripVariantImages } from '../../../helpers/variants.js';
import { openPaymentPage, orderStateOf, payPage, redisStateOf } from '../../../helpers/payments.js';
import {
  closeOpenSessions,
  craftEvent,
  deliver,
  readSession,
  refundsOf,
} from '../../../helpers/stripe.js';

// POST /api/payments/stripe/webhook with checkout.session.completed: the buyer paid the page with a test
// card at Stripe, the test delivers the event Stripe recorded for it. The order becomes paid with
// that payment and its reserved stock is sold. Payments the order cannot take are in
// webhookRefund.test.ts

let app: FastifyInstance;
let csrf: Csrf;
// the admin who cancels the paid orders of the tests
let admin: TestUser;
const userIds: number[] = [];
// an order keeps its product, so these products stay; the test database goes after the run
const products: TestProduct[] = [];

// a buyer whose order of 2 waits for its payment on a page the app opened
async function orderWithPage(opts: { stock?: number } = {}) {
  const user = await createUser();
  userIds.push(user.id);
  const product = await createProduct({ price: 25.5, stock: opts.stock ?? 5 });
  products.push(product);
  const orderId = await placeOrder(app, csrf, user, product, 'waiting', 2);
  const sessionId = await openPaymentPage(app, csrf, user, orderId);
  return { user, product, orderId, sessionId };
}

// an admin moves the paid order on, past the routes: shipped and delivered by its status, a cancel
// the way a statement of return with the reason shop_cancel takes it, without the refund (only the
// webhook is checked here)
const moveOrderTo = async (orderId: number, stage: 'shipped' | 'delivered' | 'cancelled') => {
  if (stage === 'cancelled') {
    await cancelPaidOrder(admin.id, orderId);
    return;
  }

  // the order follows its parcels: a send recorded, then delivered
  await asAdmin(async (tx) => {
    await shipOrder(orderId, tx);
    if (stage === 'delivered') await deliverOrder(orderId, tx);
  });
};

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await createUser({ role: 'ADMIN' });
  userIds.push(admin.id);
});

afterAll(async () => {
  try {
    await closeOpenSessions();
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

describe('POST /api/payments/stripe/webhook: checkout.session.completed', () => {
  it('marks the order paid with the payment of its page and sells the reserved stock', async () => {
    const { product, orderId, sessionId } = await orderWithPage();
    const { paymentId, event } = await payPage(sessionId);
    const delivered = Date.now();

    const res = await deliver(app, event);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ received: true });
    const state = await orderStateOf(orderId);
    expect(state).toMatchObject({
      status: 'paid',
      confirmed: true,
      paymentProvider: 'stripe',
      paymentId,
      reservationExpiresAt: null,
    });
    // the time the payment is recorded; the clock of the database may run a little apart
    expect(state!.paidAt!.getTime()).toBeGreaterThan(delivered - 5_000);
    expect(await stockOf(product.id)).toEqual({ stock: 3, reservedStock: 0 });
    // the sale has a line of the stock log with the order, and no actor: the webhook is the system
    expect(await stockLogOf({ orderId })).toEqual([
      {
        actorId: null,
        actorRole: null,
        variantId: product.variantId,
        event: 'stock.sale',
        quantityChange: -2,
        stockAfter: 3,
        deliveryId: null,
        writeOffId: null,
        orderId,
        returnItemId: null,
        meta: [
          {
            field: 'batches',
            old: null,
            new: [{ batchId: expect.any(Number), quantity: 2, unitCost: '1' }],
          },
        ],
      },
    ]);
    // the sale is the system's: the admin log has no line of the stock for it
    expect(await auditLinesOf('variant', product.variantId, ['stock.sale'])).toEqual([]);
  });

  // the reserved stock is the stock of each variant of the order: the sale takes the units of the
  // variants bought and leaves the siblings of the product alone
  it('sells the reserved units of each variant of the order and no other', async () => {
    const user = await createUser();
    userIds.push(user.id);
    const black = await createProduct({ price: 10, stock: 5 });
    products.push(black);
    const white = await createVariant(black.id, { price: 12, stock: 4 });
    const untouched = await createVariant(black.id, { price: 14, stock: 6 });
    const orderId = await placeOrderOf(
      app,
      csrf,
      user,
      [
        { item: black, quantity: 2 },
        { item: { variantId: white.id }, quantity: 3 },
      ],
      'waiting',
    );
    const { event } = await payPage(await openPaymentPage(app, csrf, user, orderId));

    const res = await deliver(app, event);

    expect(res.statusCode).toBe(200);
    expect(await orderStateOf(orderId)).toMatchObject({ status: 'paid', total: expect.anything() });
    expect(await stockOf({ variantId: black.variantId })).toEqual({ stock: 3, reservedStock: 0 });
    expect(await stockOf({ variantId: white.id })).toEqual({ stock: 1, reservedStock: 0 });
    expect(await stockOf({ variantId: untouched.id })).toEqual({ stock: 6, reservedStock: 0 });
    // a line of the stock log for each variant of the order, all with its id; none for the sibling
    expect(
      (await stockLogOf({ orderId })).map((line) => [
        line.variantId,
        line.quantityChange,
        line.stockAfter,
      ]),
    ).toEqual([
      [black.variantId, -2, 3],
      [white.id, -3, 1],
    ]);
    expect(await stockLogOf({ variantId: untouched.id })).toEqual([
      expect.objectContaining({ event: 'stock.delivery', stockAfter: 6 }),
    ]);
  });

  // the buyer holds the units of the order: a variant taken out of sale while the page was open
  // does not take them away, the payment is recorded and the order keeps the position as history
  it('records the payment of an order whose variant was taken out of sale after the page opened', async () => {
    const { product, orderId, sessionId } = await orderWithPage();
    await markVariantDeleted(product.variantId);
    const { event } = await payPage(sessionId);

    const res = await deliver(app, event);

    expect(res.statusCode).toBe(200);
    expect(await orderStateOf(orderId)).toMatchObject({ status: 'paid' });
    expect(await stockOf(product.id)).toEqual({ stock: 3, reservedStock: 0 });
    const { items } = await orderRowOf(orderId);
    expect(items.map((item) => item.variantId)).toEqual([product.variantId]);
  });

  // the same for a variant that lost its last picture while the page was open: the units are the
  // order's own, the payment sells them
  it('records the payment of an order whose variant lost its pictures after the page opened', async () => {
    const { product, orderId, sessionId } = await orderWithPage();
    await stripVariantImages(product.variantId);
    const { event } = await payPage(sessionId);

    const res = await deliver(app, event);

    expect(res.statusCode).toBe(200);
    expect(await orderStateOf(orderId)).toMatchObject({ status: 'paid' });
    expect(await stockOf(product.id)).toEqual({ stock: 3, reservedStock: 0 });
  });

  // nothing waits for a paid order: the reservation timers would only touch a paid order and the
  // page link would stay in redis for good
  it('removes the reservation timers and the page link of the paid order', async () => {
    const { orderId, sessionId } = await orderWithPage();
    const { event } = await payPage(sessionId);

    await deliver(app, event);

    expect(await redisStateOf(orderId)).toEqual({
      pageLink: null,
      reservationTimer: null,
      graceTimer: null,
    });
  });

  it('mails the buyer once, also when Stripe delivers the event again', async () => {
    const { orderId, sessionId } = await orderWithPage();
    const { event } = await payPage(sessionId);
    const mails = watchMail();

    await deliver(app, event);
    await deliver(app, event);

    expect(mails.map((mail) => mail.subject)).toEqual([`Cartlify — Order #${orderId} is paid`]);
  });

  it('changes nothing when Stripe delivers the event again', async () => {
    const { product, orderId, sessionId } = await orderWithPage();
    const { paymentId, event } = await payPage(sessionId);
    await deliver(app, event);

    const again = await deliver(app, event);

    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ received: true });
    expect(await orderStateOf(orderId)).toMatchObject({
      status: 'paid',
      paymentProvider: 'stripe',
      paymentId,
    });
    expect(await stockOf(product.id)).toEqual({ stock: 3, reservedStock: 0 });
  });

  // stripe delivers an event again when an answer was lost, days later as well: an order shipped,
  // delivered or cancelled meanwhile keeps the payment it was paid with, nothing is refunded
  it.each(['shipped', 'delivered', 'cancelled'] as const)(
    'keeps the money of an order %s when Stripe delivers the event again',
    async (stage) => {
      const { orderId, sessionId } = await orderWithPage();
      const { paymentId, event } = await payPage(sessionId);
      expect((await deliver(app, event)).statusCode).toBe(200);
      await moveOrderTo(orderId, stage);

      const again = await deliver(app, event);

      expect(again.statusCode).toBe(200);
      expect(again.json()).toEqual({ received: true });
      expect(await refundsOf(paymentId)).toEqual([]);
      expect((await moneyOfPayment(paymentId)).map((line) => line.event)).not.toContain(
        'money.late_payment',
      );
      expect(await orderStateOf(orderId)).toMatchObject({
        status: stage,
        paymentProvider: 'stripe',
        paymentId,
      });
    },
  );

  // a bank payment ends this way; the shop pays only by card, the event is the paid page itself
  it('marks the order paid on checkout.session.async_payment_succeeded too', async () => {
    const { orderId, sessionId } = await orderWithPage();
    const { paymentId } = await payPage(sessionId);

    const res = await deliver(
      app,
      craftEvent('checkout.session.async_payment_succeeded', await readSession(sessionId)),
    );

    expect(res.statusCode).toBe(200);
    expect(await orderStateOf(orderId)).toMatchObject({
      status: 'paid',
      paymentProvider: 'stripe',
      paymentId,
    });
  });

  // a bank payment completes the page before the money comes, the order waits for it
  it('leaves the order waiting for a completed page that is not paid yet', async () => {
    const { product, orderId, sessionId } = await orderWithPage();

    const res = await deliver(
      app,
      craftEvent('checkout.session.completed', {
        ...(await readSession(sessionId)),
        status: 'complete',
        payment_status: 'unpaid',
      }),
    );

    expect(res.statusCode).toBe(200);
    expect(await orderStateOf(orderId)).toMatchObject({
      status: 'waiting',
      confirmed: true,
      paymentProvider: null,
      paymentId: null,
    });
    expect(await stockOf(product.id)).toEqual({ stock: 5, reservedStock: 2 });
  });

  // the reservation timer was faster than the payment: the stock is still there, so it is sold
  it('takes a late payment of an order that lost its reservation while the stock is there', async () => {
    const { product, orderId, sessionId } = await orderWithPage();
    await loseReservation(orderId);
    const { paymentId, event } = await payPage(sessionId);

    const res = await deliver(app, event);

    expect(res.statusCode).toBe(200);
    expect(await orderStateOf(orderId)).toMatchObject({
      status: 'paid',
      confirmed: true,
      paymentProvider: 'stripe',
      paymentId,
    });
    expect(await stockOf(product.id)).toEqual({ stock: 3, reservedStock: 0 });
  });

  // redis is up but drops the connection in the middle of the cleanup: the payment is committed,
  // the answer used to be an error, Stripe delivered the event again, that delivery was a repeated
  // one and the buyer never got the mail
  it('mails the buyer when Redis fails while the timers of the paid order are taken off', async () => {
    const { orderId, sessionId } = await orderWithPage();
    const { event } = await payPage(sessionId);
    const mails = watchMail();
    const redis = await getRedis();
    const failOnce = jest
      .spyOn(redis, 'zRem')
      .mockRejectedValueOnce(new Error('Socket closed unexpectedly'));

    try {
      const res = await deliver(app, event);

      expect(res.statusCode).toBe(200);
      expect(mails.map((mail) => mail.subject)).toEqual([`Cartlify — Order #${orderId} is paid`]);
      expect(
        takeLogs({ msg: 'paid order cleanup in redis failed, its timers stay until they run out' }),
      ).toHaveLength(1);
    } finally {
      failOnce.mockRestore();
    }

    // the next delivery of the same payment takes off what the first one left
    expect((await deliver(app, event)).statusCode).toBe(200);
    expect(await redisStateOf(orderId)).toEqual({
      pageLink: null,
      reservationTimer: null,
      graceTimer: null,
    });
  });

  // the payment is in the database before redis is asked: a redis outage must not lose it
  it('records the payment while Redis is down', async () => {
    const { orderId, sessionId } = await orderWithPage();
    const { paymentId, event } = await payPage(sessionId);
    await closeRedis();

    try {
      const res = await deliver(app, event);

      expect(res.statusCode).toBe(200);
      expect(await orderStateOf(orderId)).toMatchObject({
        status: 'paid',
        paymentProvider: 'stripe',
        paymentId,
      });
    } finally {
      await connectRedis(app.log);
    }
  });
});
