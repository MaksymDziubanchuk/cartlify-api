import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { accessCookie } from '../../helpers/actors.js';
import { startApp, stopApp } from '../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../helpers/csrf.js';
import { closeSessions, createProduct, createUser, stockOf } from '../../helpers/factories.js';
import { giveMoneyRight } from '../../helpers/moneyManager.js';
import { watchMail } from '../../helpers/mail.js';
import { loseReservation, placeOrder } from '../../helpers/orders.js';
import { moneyOfPayment } from '../../helpers/lateRefund.js';
import { openPaymentPage, orderStateOf, payPage } from '../../helpers/payments.js';
import { closeOpenSessions, deliver, refundsOf } from '../../helpers/stripe.js';

// a payment that comes late, through the routes of orders, payments and admin with Stripe (its
// mock, or the test sandbox with service:stripe): the first buyer loses the reservation, a second buyer takes and pays the last units,
// the page of the first is paid after all. The money goes back, the buyer gets a mail of why, the
// admin log keeps the refund and the alerts of the admins count it
let app: FastifyInstance;
let csrf: Csrf;
const userIds: number[] = [];

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
});

afterAll(async () => {
  try {
    await closeOpenSessions();
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

describe('a payment that comes after the units were sold', () => {
  it('gives the money back, tells the buyer and the admins, and keeps the sale of the other', async () => {
    const product = await createProduct({ price: 15, stock: 2 });
    const late = await createUser();
    const quick = await createUser();
    // the refunds of the shop are read by root and an admin with the right of the money
    const admin = await createUser({ role: 'ADMIN' });
    const root = await createUser({ role: 'ROOT' });
    await giveMoneyRight(root.id, admin.id);
    userIds.push(late.id, quick.id, admin.id, root.id);
    const mails = watchMail();

    // the first buyer waits on a page and loses the reservation
    const lateOrder = await placeOrder(app, csrf, late, product, 'waiting', 2);
    const latePage = await openPaymentPage(app, csrf, late, lateOrder);
    await loseReservation(lateOrder);

    // the second buyer takes the 2 units and pays them
    const quickOrder = await placeOrder(app, csrf, quick, product, 'waiting', 2);
    const quickPage = await openPaymentPage(app, csrf, quick, quickOrder);
    const quickPaid = await payPage(quickPage);
    expect((await deliver(app, quickPaid.event)).statusCode).toBe(200);
    expect(await stockOf(product.id)).toEqual({ stock: 0, reservedStock: 0 });

    // the old page of the first buyer is paid after all: the units are gone, the money goes back
    const latePaid = await payPage(latePage);
    expect((await deliver(app, latePaid.event)).statusCode).toBe(200);

    const refunds = await refundsOf(latePaid.paymentId);
    expect(refunds).toEqual([expect.objectContaining({ amount: 3000 })]);
    expect(await orderStateOf(lateOrder)).toMatchObject({ status: 'unconfirmed', paymentId: null });
    expect(await orderStateOf(quickOrder)).toMatchObject({
      status: 'paid',
      paymentId: quickPaid.paymentId,
    });
    expect((await moneyOfPayment(latePaid.paymentId)).map((line) => line.event)).toEqual([
      'money.late_payment',
      'money.refund',
    ]);
    expect(
      mails.filter((mail) => mail.to.includes(late.email)).map((mail) => mail.subject),
    ).toEqual([expect.stringContaining(`We sent your payment for order #${lateOrder} back`)]);

    // the admin watches the refunds of the late payments of the last week, and sees this one among
    // the alerts; the list the alert names holds its line
    const days = await app.inject({
      method: 'PUT',
      url: '/api/admin/alerts/subscriptions/late_refunds/threshold',
      headers: withCsrf(csrf, accessCookie(admin)),
      payload: { value: 7 },
    });
    expect(days.statusCode).toBe(200);
    const alerts = await app.inject({
      method: 'GET',
      url: '/api/admin/alerts',
      headers: { cookie: accessCookie(admin) },
    });
    const refunded = (
      alerts.json().alerts as {
        kind: string;
        count: number;
        list: { path: string; query: Record<string, string> };
      }[]
    ).find((alert) => alert.kind === 'late_refunds');
    expect(refunded?.count).toBeGreaterThanOrEqual(1);

    const lines = await app.inject({
      method: 'GET',
      url: `${refunded!.list.path}?${new URLSearchParams({
        ...refunded!.list.query,
        orderId: String(lateOrder),
      })}`,
      headers: { cookie: accessCookie(admin) },
    });
    expect(lines.statusCode).toBe(200);
    expect(lines.json().items).toHaveLength(1);
  });
});
