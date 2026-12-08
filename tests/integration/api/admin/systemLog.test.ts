import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { accessCookie } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import {
  closeSessions,
  createProduct,
  createUser,
  type TestUser,
} from '../../../helpers/factories.js';
import { takeLogs } from '../../../helpers/logs.js';
import { loseReservation, placeOrder } from '../../../helpers/orders.js';
import { openPaymentPage, payPage } from '../../../helpers/payments.js';
import {
  closeOpenSessions,
  craftEvent,
  deliver,
  stripeWait,
  WEBHOOK_URL,
} from '../../../helpers/stripe.js';

// The system log keeps what the automation did by itself: the payment of a page the webhook of the
// payments tells is a line about the order, with the payment; the same event again changes nothing
// and writes nothing; a request with a wrong signature and an event of nothing of the shop are
// counted as refused on one line of their hour. An admin reads the lines (GET /api/admin/system-log)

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
    await closeOpenSessions();
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

const linesOf = (orderId: number) =>
  asAdmin((tx) =>
    tx.systemLog.findMany({
      where: { entityType: 'order', entityId: orderId },
      orderBy: { id: 'asc' },
      select: { source: true, action: true, event: true, outcome: true, meta: true },
    }),
  );

const refused = (event: string, errorCode: string) =>
  asAdmin((tx) =>
    tx.systemLog.findMany({
      where: { source: 'payment.webhook', event, errorCode, outcome: 'rejected' },
      orderBy: { id: 'desc' },
      take: 1,
      select: { count: true, createdAt: true },
    }),
  );

describe('the system log', () => {
  it(
    'keeps the payment the webhook told, once, and an admin reads it',
    async () => {
      const user = await createUser();
      userIds.push(user.id);
      const product = await createProduct({ price: 12, stock: 3 });
      const orderId = await placeOrder(app, csrf, user, product, 'waiting', 1);
      const sessionId = await openPaymentPage(app, csrf, user, orderId);
      const { paymentId, event } = await payPage(sessionId);

      expect((await deliver(app, event)).statusCode).toBe(200);
      expect((await deliver(app, event)).statusCode).toBe(200);

      expect(await linesOf(orderId)).toEqual([
        {
          source: 'payment.webhook',
          action: 'PAYMENT_CHANGE',
          event: 'payment.order_paid',
          outcome: 'done',
          meta: [
            { field: 'status', old: 'waiting', new: 'paid' },
            { field: 'paymentId', old: null, new: paymentId },
          ],
        },
      ]);

      const res = await app.inject({
        method: 'GET',
        url: `/api/admin/system-log?entityType=order&entityId=${orderId}`,
        headers: { cookie: accessCookie(admin) },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().items).toEqual([
        expect.objectContaining({ source: 'payment.webhook', event: 'payment.order_paid' }),
      ]);
    },
    stripeWait,
  );

  it(
    'writes the status the payment found when it came after the reservation',
    async () => {
      const user = await createUser();
      userIds.push(user.id);
      const product = await createProduct({ price: 12, stock: 3 });
      const orderId = await placeOrder(app, csrf, user, product, 'waiting', 1);
      const sessionId = await openPaymentPage(app, csrf, user, orderId);
      await loseReservation(orderId);
      const { paymentId, event } = await payPage(sessionId);

      expect((await deliver(app, event)).statusCode).toBe(200);

      expect(await linesOf(orderId)).toEqual([
        expect.objectContaining({
          event: 'payment.order_paid',
          meta: [
            { field: 'status', old: 'unconfirmed', new: 'paid' },
            { field: 'paymentId', old: null, new: paymentId },
          ],
        }),
      ]);
    },
    stripeWait,
  );

  it('counts a request with a wrong signature on the line of its hour', async () => {
    const payload = JSON.stringify(
      craftEvent('customer.created', { id: 'cus_1', object: 'customer' }),
    );
    const post = () =>
      app.inject({
        method: 'POST',
        url: WEBHOOK_URL,
        headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=wrong' },
        payload,
      });

    expect((await post()).statusCode).toBe(401);
    const [first] = await refused('webhook.signature_invalid', 'STRIPE_SIGNATURE_INVALID');
    expect((await post()).statusCode).toBe(401);
    const [second] = await refused('webhook.signature_invalid', 'STRIPE_SIGNATURE_INVALID');
    takeLogs({ errorCode: 'STRIPE_SIGNATURE_INVALID' });

    // the line of the hour is shared with the other files, which may count too
    expect(second!.createdAt).toEqual(first!.createdAt);
    expect(second!.count).toBeGreaterThan(first!.count);
  });

  it('counts an event of nothing of the shop as refused, with the reason it was skipped', async () => {
    const page = {
      id: 'cs_test_system_log',
      object: 'checkout.session',
      mode: 'payment',
      status: 'complete',
      payment_status: 'paid',
      amount_total: 1000,
      currency: 'eur',
      payment_intent: 'pi_test_system_log',
      metadata: {},
    };

    const res = await deliver(app, craftEvent('checkout.session.completed', page));

    expect(res.json()).toMatchObject({ skipped: 'NOT_AN_ORDER' });
    takeLogs({ msg: 'stripe event was skipped', skipped: 'NOT_AN_ORDER' });
    expect(await refused('webhook.event_skipped', 'NOT_AN_ORDER')).toEqual([
      { count: expect.any(Number), createdAt: expect.any(Date) },
    ]);
  });

  it('shows no line to a user', async () => {
    const user = await createUser();
    userIds.push(user.id);

    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/system-log',
      headers: { cookie: accessCookie(user) },
    });

    expect(res.statusCode).toBe(403);
  });
});
