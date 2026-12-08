import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { getRedis } from '@redis/client.js';
import { redisKeys } from '@redis/keys.js';
import { resendOrderPaidMails } from '@routes/api/payments/services/helpers/sendOrderPaidEmail.helper.js';

import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import { closeSessions, createProduct, createUser } from '../../../helpers/factories.js';
import { acceptMail, refuseMail, watchMail } from '../../../helpers/mail.js';
import { inRoleTx } from '../../../helpers/ownerDb.js';
import { placeOrder } from '../../../helpers/orders.js';

// the mail "paid" that could not go is sent again by the worker of the money (Directive 2011/83/EU,
// art. 8(7)): a run takes some of the orders of the whole shop whose mail has not gone, so this file
// runs alone (shopwide); each test starts with no such order left by the other files

let app: FastifyInstance;
let csrf: Csrf;
const userIds: number[] = [];

const log = () => ({ warn: jest.fn(), error: jest.fn() });

// a run of the worker that takes the orders paid a minute ago too (the webhook sends it first)
const due = { paidBefore: new Date(Date.now() + 60 * 60_000) };

const paidMailAtOf = async (orderId: number) =>
  (
    await asAdmin((tx) =>
      tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { paidMailAt: true } }),
    )
  ).paidMailAt;

// an order whose mail never went: the mark taken away (the helper may have paid it without a mail)
const clearPaidMail = (orderId: number) =>
  inRoleTx(
    'postgres',
    (db) => db.rows('update cartlify.orders set "paidMailAt" = null where id = $1', orderId),
    { commit: true },
  );

// the order was paid the days ago given (the row is the database's to date: the superuser)
const paidDaysAgo = (orderId: number, days: number) =>
  inRoleTx(
    'postgres',
    (db) =>
      db.rows(
        `update cartlify.orders set "paidAt" = (now() at time zone 'UTC') - make_interval(days => $2::int)
         where id = $1`,
        orderId,
        days,
      ),
    { commit: true },
  );

const failedLinesOf = (orderId: number) =>
  asAdmin((tx) =>
    tx.systemLog.findMany({
      where: { event: 'mail.failed', entityType: 'order', entityId: orderId },
      select: { outcome: true, errorCode: true, source: true },
    }),
  );

// the orders of the other files whose mail never went count as sent, and the worker starts over
const noMailsWaiting = async () => {
  await inRoleTx(
    'postgres',
    (db) =>
      db.rows(
        `update cartlify.orders set "paidMailAt" = now() at time zone 'UTC'
         where "paidAt" is not null and "paidMailAt" is null`,
      ),
    { commit: true },
  );
  await (await getRedis()).del(redisKeys.paidMailCursor);
};

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
});

beforeEach(async () => {
  await noMailsWaiting();
});

afterAll(async () => {
  try {
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

describe('the mail of a payment sent again', () => {
  it('goes by the worker once, and the order keeps that it went', async () => {
    const product = await createProduct({ price: 10, stock: 5 });
    const buyer = await createUser();
    userIds.push(buyer.id);
    const paidId = await placeOrder(app, csrf, buyer, product, 'paid');
    await clearPaidMail(paidId);
    const mails = watchMail();
    const logger = log();
    const toBuyer = () => mails.filter((mail) => mail.to.includes(buyer.email)).length;

    // the webhook sends it first: not before some minutes
    await resendOrderPaidMails(logger);
    const early = toBuyer();
    await resendOrderPaidMails(logger, due);
    const first = toBuyer();
    await resendOrderPaidMails(logger, due);

    expect(early).toBe(0);
    expect(first).toBe(1);
    expect(toBuyer()).toBe(1);
    expect(await paidMailAtOf(paidId)).toEqual(expect.any(Date));
  });

  // decision 1 of the second check: the mail is the confirmation of the contract, the worker tries
  // it for a week, not a day
  it('still goes to an order paid days ago', async () => {
    const product = await createProduct({ price: 10, stock: 5 });
    const buyer = await createUser();
    userIds.push(buyer.id);
    const paidId = await placeOrder(app, csrf, buyer, product, 'paid');
    await clearPaidMail(paidId);
    await paidDaysAgo(paidId, 3);
    const mails = watchMail();

    await resendOrderPaidMails(log(), due);

    expect(mails.filter((mail) => mail.to.includes(buyer.email))).toHaveLength(1);
    expect(await paidMailAtOf(paidId)).toEqual(expect.any(Date));
  });

  // after the week the worker gives the mail up: once, with a line of the system log the alert
  // automation_failed counts, so somebody knows a buyer has no confirmation
  it('is given up after a week, with one line mail.failed of the system log', async () => {
    const product = await createProduct({ price: 10, stock: 5 });
    const buyer = await createUser();
    userIds.push(buyer.id);
    const paidId = await placeOrder(app, csrf, buyer, product, 'paid');
    await clearPaidMail(paidId);
    await paidDaysAgo(paidId, 8);
    const mails = watchMail();

    await resendOrderPaidMails(log(), due);
    await resendOrderPaidMails(log(), due);

    expect(mails.filter((mail) => mail.to.includes(buyer.email))).toHaveLength(0);
    expect(await paidMailAtOf(paidId)).toBeNull();
    expect(await failedLinesOf(paidId)).toEqual([
      { outcome: 'failed', errorCode: 'MAIL_GIVEN_UP', source: 'worker.money_refund' },
    ]);
  });

  // a run takes 20 orders: the ones whose mail failed last time must not take the turn of the rest
  it('reaches the orders after the ones a run tried and failed', async () => {
    const product = await createProduct({ price: 10, stock: 30 });
    const buyer = await createUser();
    userIds.push(buyer.id);
    const orderIds: number[] = [];
    for (let i = 0; i < 21; i++) {
      const id = await placeOrder(app, csrf, buyer, product, 'paid');
      await clearPaidMail(id);
      orderIds.push(id);
    }
    const newest = orderIds.at(-1)!;

    refuseMail('orders');
    const failed = log();
    await resendOrderPaidMails(failed, due);
    acceptMail('orders');
    await resendOrderPaidMails(log(), due);

    expect(failed.error).toHaveBeenCalledTimes(20);
    expect(await paidMailAtOf(newest)).toEqual(expect.any(Date));
  });
});
