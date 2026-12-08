import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';

import { stripeProvider } from '@providers/payments/stripe/stripe.provider.js';

import { accessCookie } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import {
  closeSessions,
  createProduct,
  createUser,
  removeProducts,
  type TestProduct,
  type TestUser,
} from '../../../helpers/factories.js';
import { followPaymentReviews } from '@routes/api/payments/services/paymentChecks.service.js';
import { takeLogs } from '../../../helpers/logs.js';
import { watchMail, type SentMail } from '../../../helpers/mail.js';
import { placeOrder, warnOfFraud } from '../../../helpers/orders.js';
import { openPaymentPage, payPage, placePaidOrder } from '../../../helpers/payments.js';
import {
  closeOpenSessions,
  closeReview,
  deliver,
  openReview,
  payByCard,
  realStripe,
  stripeEvent,
} from '../../../helpers/stripe.js';

// POST /api/payments/stripe/webhook with a review of a payment Stripe holds for the shop to look at
// (review.opened, review.closed; only a rule of Radar the owner turns on makes them, so only the mock
// gives one). The review is read from Stripe at each event, whatever their order, and once more when
// the payment of its order is recorded.
// An open review holds an order not sent; the buyer is told once that the payment is checked and the
// order says so (paymentCheck); the review closed lets the order go (money refunded in the review is
// a refund made by hand, api/payments/handRefunds.test.ts). The function of the database is
// db/orderHolds.test.ts

let app: FastifyInstance;
let csrf: Csrf;
const userIds: number[] = [];
const products: TestProduct[] = [];

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
});

afterAll(async () => {
  try {
    await closeOpenSessions();
    await removeProducts(products);
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

async function paidOrder(stage: 'paid' | 'shipped' = 'paid') {
  const buyer = await createUser({ name: 'Anna Koval' });
  userIds.push(buyer.id);
  const product = await createProduct({ price: 10, stock: 10 });
  products.push(product);
  const placed = await placePaidOrder(app, csrf, buyer, product, { quantity: 1, stage });
  return { ...placed, buyer };
}

const describeMock = realStripe ? describe.skip : describe;

// the logger the worker gets
const log = { info: () => {}, warn: () => {}, error: () => {} };

// Stripe delivers the event of the review, as it recorded it
async function told(type: 'review.opened' | 'review.closed', reviewId: string) {
  const event = await stripeEvent(type, reviewId);
  const res = await deliver(app, event);
  expect(res.statusCode).toBe(200);
  return { event, res };
}

// Radar opens a review of the payment, and Stripe tells of it
async function opened(paymentId: string) {
  const id = openReview(paymentId);
  return { id, ...(await told('review.opened', id)) };
}

// the review ends as approved, and Stripe tells of it
async function closed(reviewId: string) {
  closeReview(reviewId, 'approved');
  return told('review.closed', reviewId);
}

const holdsOf = async (orderId: number) =>
  (
    await asAdmin((tx) =>
      tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { holds: true } }),
    )
  ).holds as { reason: string; ref: unknown }[];

const paymentCheckOf = async (buyer: TestUser, orderId: number) => {
  const res = await app.inject({
    method: 'GET',
    url: `/api/orders/${orderId}`,
    headers: { cookie: accessCookie(buyer) },
  });
  expect(res.statusCode).toBe(200);
  return res.json().paymentCheck as boolean;
};

const checkMailsTo = (mails: SentMail[], email: string) =>
  mails.filter(
    (mail) =>
      mail.to.includes(email) && mail.subject.includes('We are checking the payment for order #'),
  );

describeMock('a review of the payment of an order not sent', () => {
  it('holds the order and tells the buyer once that the payment is checked', async () => {
    const order = await paidOrder();
    const mails = watchMail();

    const review = await opened(order.paymentId);
    expect((await deliver(app, review.event)).statusCode).toBe(200);

    expect(review.res.json()).toEqual({ received: true });
    expect(await holdsOf(order.orderId)).toEqual([
      { reason: 'payment_review', since: expect.any(String), ref: review.id },
    ]);
    expect(checkMailsTo(mails, order.buyer.email)).toHaveLength(1);
    expect(await paymentCheckOf(order.buyer, order.orderId)).toBe(true);
  });

  // the event of the close may never come (the webhook was down past the days of its tries, the
  // endpoint was off): the worker of the money reads a review that held an order longer than a day,
  // once a day, and lets the order go once Stripe closed it
  it('lets the order go when the close never came, by the worker that reads the review again', async () => {
    const order = await paidOrder();
    const review = await opened(order.paymentId);
    closeReview(review.id, 'approved');

    const asked = jest.spyOn(stripeProvider, 'getPaymentReview');
    const askedOfOurs = () => asked.mock.calls.filter(([id]) => id === review.id).length;

    await followPaymentReviews(log);
    const early = askedOfOurs();
    await followPaymentReviews(log, { heldBefore: new Date(Date.now() + 60_000) });
    const read = askedOfOurs();
    await followPaymentReviews(log, { heldBefore: new Date(Date.now() + 60_000) });

    // not before it held the order a day; then once, which lets the order go
    expect(early).toBe(0);
    expect(read).toBe(1);
    expect(await holdsOf(order.orderId)).toEqual([]);
    // once a day: the same review is not asked of Stripe again
    expect(askedOfOurs()).toBe(1);
    asked.mockRestore();
  });

  it('lets the order go when Stripe closes it, without a mail', async () => {
    const order = await paidOrder();
    const review = await opened(order.paymentId);
    const mails = watchMail();

    await closed(review.id);

    expect(await holdsOf(order.orderId)).toEqual([]);
    expect(mails.filter((mail) => mail.to.includes(order.buyer.email))).toEqual([]);
    expect(await paymentCheckOf(order.buyer, order.orderId)).toBe(false);
  });

  // a warning of fraud held the order before: the buyer was told already, the check goes on
  it('mails nothing more, and the order stays checked after the review, while a warning holds it', async () => {
    const order = await paidOrder();
    await warnOfFraud(order.orderId);
    const mails = watchMail();

    const review = await opened(order.paymentId);
    await closed(review.id);

    expect(checkMailsTo(mails, order.buyer.email)).toEqual([]);
    expect((await holdsOf(order.orderId)).map((hold) => hold.reason)).toEqual(['fraud_warning']);
    expect(await paymentCheckOf(order.buyer, order.orderId)).toBe(true);
  });
});

describeMock('a review of the payment of an order sent', () => {
  it('holds nothing and mails nothing', async () => {
    const order = await paidOrder('shipped');
    const mails = watchMail();

    await opened(order.paymentId);

    expect(await holdsOf(order.orderId)).toEqual([]);
    expect(checkMailsTo(mails, order.buyer.email)).toEqual([]);
  });
});

describeMock('a review of a payment that is none of the shop', () => {
  it('is acknowledged and named in the log', async () => {
    const paymentId = await payByCard(1000);

    const { event, res } = await opened(paymentId);

    expect(res.json()).toEqual({ received: true, skipped: 'NOT_AN_ORDER' });
    expect(takeLogs({ msg: 'stripe event was skipped', skipped: 'NOT_AN_ORDER' })).toEqual([
      expect.objectContaining({ eventId: event.id, paymentId }),
    ]);
  });
});

describeMock('the events of a review in any order', () => {
  // Radar held the payment before the shop recorded it: its event found no order
  it('holds the order when the review opened before the payment was recorded', async () => {
    const buyer = await createUser({ name: 'Anna Koval' });
    userIds.push(buyer.id);
    const product = await createProduct({ price: 10, stock: 10 });
    products.push(product);
    const orderId = await placeOrder(app, csrf, buyer, product, 'waiting', 1);
    const sessionId = await openPaymentPage(app, csrf, buyer, orderId);
    const { paymentId, event } = await payPage(sessionId);
    const review = await opened(paymentId);
    expect(review.res.json()).toEqual({ received: true, skipped: 'NOT_AN_ORDER' });
    takeLogs({ msg: 'stripe event was skipped' });
    const mails = watchMail();

    expect((await deliver(app, event)).statusCode).toBe(200);

    expect(await holdsOf(orderId)).toEqual([
      { reason: 'payment_review', since: expect.any(String), ref: review.id },
    ]);
    expect(checkMailsTo(mails, buyer.email)).toHaveLength(1);
    expect(await paymentCheckOf(buyer, orderId)).toBe(true);
  });

  it('lets the order go when the review closed before its opening came, and holds nothing for the opening told again', async () => {
    const order = await paidOrder();
    const id = openReview(order.paymentId);
    const opening = await stripeEvent('review.opened', id);
    closeReview(id, 'approved');
    const mails = watchMail();

    await told('review.closed', id);
    expect((await deliver(app, opening)).statusCode).toBe(200);

    expect(await holdsOf(order.orderId)).toEqual([]);
    expect(checkMailsTo(mails, order.buyer.email)).toEqual([]);
    expect(await paymentCheckOf(order.buyer, order.orderId)).toBe(false);
  });
});
