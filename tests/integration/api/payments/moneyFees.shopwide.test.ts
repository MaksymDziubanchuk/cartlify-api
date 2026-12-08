import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import type Stripe from 'stripe';

import { setAdminContext } from '@db/dbContext.service.js';
import { getRedis } from '@redis/client.js';
import { redisKeys } from '@redis/keys.js';
import { followMoneyFees } from '@routes/api/payments/services/moneyFees.service.js';

import { accessCookie } from '../../../helpers/actors.js';
import { alertsOf, writeAlertNumbers } from '../../../helpers/alerts.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, type Csrf } from '../../../helpers/csrf.js';
import { giveMoneyRight } from '../../../helpers/moneyManager.js';
import { asAdmin, testTx } from '../../../helpers/db.js';
import {
  closeSessions,
  createProduct,
  createUser,
  type TestUser,
} from '../../../helpers/factories.js';
import { deliverOk, latePayment } from '../../../helpers/lateRefund.js';
import { placePaidOrder } from '../../../helpers/payments.js';
import {
  closeOpenSessions,
  realStripe,
  stripeOfTests,
  stripeWait,
  untilStripe,
} from '../../../helpers/stripe.js';

// decision 9 of the check of the logic: the fees of the provider of the payments. The worker of the
// money writes the fee of each payment into its line of the money journal once the provider settled
// it (the mock of Stripe takes 1.5% and 25 cents of a card of the EEA: 0.40 of 10.00; the real one
// what its balance says), once; the
// reports count it as an expense of the period it was written in; a fee in another currency is no
// money of the reports, the alert payment_fees_foreign counts it. The report of the whole shop and the
// alert are of the whole shop, so this file runs alone (shopwide)

let app: FastifyInstance;
let csrf: Csrf;
let root: TestUser;
let admin: TestUser;
const users: number[] = [];
const quiet = { warn: () => undefined, error: () => undefined };
const api = alertsOf({ app: () => app, csrf: () => csrf });

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  root = await createUser({ role: 'ROOT' });
  admin = await createUser({ role: 'ADMIN' });
  users.push(root.id, admin.id);
  // the alert of the fees in another money is of the finances: root and a money admin
  await giveMoneyRight(root.id, admin.id);
  await writeAlertNumbers(admin, { payment_fees_foreign: { value: 1 } });
});

afterAll(async () => {
  try {
    await closeOpenSessions();
    await closeSessions(users);
  } finally {
    await stopApp();
  }
});

const later = () => new Date(Date.now() + 2 * 60_000);

const lineOf = (paymentId: string) =>
  asAdmin((tx) =>
    tx.moneyLog.findFirstOrThrow({
      where: { paymentId, event: 'money.payment' },
      select: { id: true, fee: true, feeCurrency: true, feeAt: true },
    }),
  );

const feesOfShop = async () => {
  const query = new URLSearchParams({
    from: new Date(Date.now() - 3_600_000).toISOString(),
    to: new Date(Date.now() + 3_600_000).toISOString(),
  });
  const res = await app.inject({
    method: 'GET',
    url: `/api/admin/reports/accounting?${query}`,
    headers: { cookie: accessCookie(root) },
  });
  expect(res.statusCode).toBe(200);
  return res.json().summary.expenses as { paymentFees: number; total: number };
};

// the fee Stripe took on a payment, as its balance says once it settled it (the sandbox a moment
// after the payment; the mock at once: 0.40 of 10.00)
const feeAtStripe = async (paymentId: string): Promise<number> => {
  if (!realStripe) return 0.4;
  const moved = await untilStripe('the move on the balance of a payment', async () => {
    const payment = await stripeOfTests.paymentIntents.retrieve(paymentId, {
      expand: ['latest_charge.balance_transaction'],
    });
    const charge = payment.latest_charge as Stripe.Charge | null;
    return charge?.balance_transaction as Stripe.BalanceTransaction | null;
  });
  return moved.fee / 100;
};

// the next run of the fees goes on after this line of the money journal
const runAfter = async (moneyLogId: number) =>
  (await getRedis()).set(redisKeys.moneyFeeCursor, String(moneyLogId));

const buyer = async () => {
  const user = await createUser();
  users.push(user.id);
  return user;
};

describe('the fees of the provider of the payments', () => {
  it(
    'writes the fee of a payment once, and the report counts it as an expense',
    async () => {
      const before = await feesOfShop();
      const product = await createProduct({ price: 10, stock: 5 });
      const { paymentId } = await placePaidOrder(app, csrf, await buyer(), product);
      const fee = await feeAtStripe(paymentId);
      // the run starts at the line of the test and reads only it: the lines of the files before are
      // read in their turn, and the report moves by this fee alone
      await runAfter((await lineOf(paymentId)).id - 1);

      await followMoneyFees(quiet, later(), { perRun: 1 });
      const line = await lineOf(paymentId);
      const after = await feesOfShop();

      expect({ fee: Number(line.fee), currency: line.feeCurrency }).toEqual({
        fee,
        currency: null,
      });
      expect(line.feeAt).toEqual(expect.any(Date));
      expect(Math.round((after.paymentFees - before.paymentFees) * 100) / 100).toBe(fee);
      // the fees are a part of the expenses: the total is the sum of its parts
      const parts = after as unknown as Record<string, number>;
      expect(after.total).toBeCloseTo(
        ['costOfGoods', 'writeOffs', 'shipping', 'otherRefunds', 'paymentFees'].reduce(
          (sum, key) => sum + (parts[key] ?? 0),
          0,
        ),
        2,
      );
      // a line with its fee is never read again
      await runAfter(line.id - 1);
      await followMoneyFees(quiet, later(), { perRun: 1 });
      expect((await lineOf(paymentId)).feeAt).toEqual(line.feeAt);
    },
    stripeWait,
  );

  // a run reads some lines: the ones whose fee never comes must not take the turn of the newer ones
  it(
    'goes on after the line the last run ended with',
    async () => {
      const product = await createProduct({ price: 10, stock: 5 });
      const older = await placePaidOrder(app, csrf, await buyer(), product);
      const newer = await placePaidOrder(app, csrf, await buyer(), product);
      await feeAtStripe(newer.paymentId);
      await runAfter((await lineOf(older.paymentId)).id);

      await followMoneyFees(quiet, later(), { perRun: 1 });

      expect((await lineOf(newer.paymentId)).fee).not.toBeNull();
      expect((await lineOf(older.paymentId)).fee).toBeNull();
    },
    stripeWait,
  );

  // decision 11 of the second check: a late payment is a charge of the card too, the provider keeps
  // its fee when the money goes back, so "received less refunded" is not 0 on the account
  it(
    'writes the fee of a late payment too',
    async () => {
      const late = await latePayment({ app, csrf, users, products: [] });
      await deliverOk(app, late.event);
      const fee = await feeAtStripe(late.paymentId);
      const lineOfLate = () =>
        asAdmin((tx) =>
          tx.moneyLog.findFirstOrThrow({
            where: { paymentId: late.paymentId, event: 'money.late_payment' },
            select: { id: true, fee: true, feeCurrency: true },
          }),
        );
      await runAfter((await lineOfLate()).id - 1);

      await followMoneyFees(quiet, later(), { perRun: 1 });

      const line = await lineOfLate();
      expect(Number(line.fee)).toBeGreaterThan(0);
      expect({ fee: Number(line.fee), currency: line.feeCurrency }).toEqual({
        fee: realStripe ? fee : expect.any(Number),
        currency: null,
      });
    },
    stripeWait,
  );

  // decision 12 of the second check: the fee is seen where the money is, line by line
  it(
    'shows the fee in the lines of the money journal and in its file, and lists the foreign ones',
    async () => {
      const product = await createProduct({ price: 10, stock: 5 });
      const { paymentId } = await placePaidOrder(app, csrf, await buyer(), product);
      const other = await placePaidOrder(app, csrf, await buyer(), product);
      const { id } = await lineOf(paymentId);
      const foreign = await lineOf(other.paymentId);
      await testTx(async (tx) => {
        await setAdminContext(tx);
        await tx.$queryRaw`select cartlify.record_money_fee(${id}::int, 0.4::numeric, null) as recorded`;
        await tx.$queryRaw`select cartlify.record_money_fee(${foreign.id}::int, 0.55::numeric, 'usd') as recorded`;
      });
      const get = (url: string) =>
        app.inject({ method: 'GET', url, headers: { cookie: accessCookie(root) } });

      const own = (await get(`/api/admin/money-log?paymentId=${paymentId}`)).json().items[0];
      const csv = await get(`/api/admin/money-log?paymentId=${paymentId}&format=csv`);
      const listed = (await get('/api/admin/money-log?feeForeign=true&limit=100')).json().items;
      const alert = (
        await app.inject({
          method: 'GET',
          url: '/api/admin/alerts?kinds=payment_fees_foreign',
          headers: { cookie: accessCookie(admin) },
        })
      ).json().alerts[0];

      expect(own).toMatchObject({ fee: 0.4, feeCurrency: null, feeAt: expect.any(String) });
      expect(csv.statusCode).toBe(200);
      const [header, row] = csv.body.trim().split(/\r?\n/);
      const columns = header!.split(',');
      expect(columns).toEqual(expect.arrayContaining(['fee', 'feeCurrency', 'feeAt']));
      expect(row!.split(',')[columns.indexOf('fee')]).toBe('0.40');
      expect(listed.map((line: { id: number }) => line.id)).toContain(foreign.id);
      expect(listed.map((line: { id: number }) => line.id)).not.toContain(id);
      expect(alert.list).toEqual({
        path: '/api/admin/money-log',
        query: expect.objectContaining({ feeForeign: 'true' }),
      });
      // the third check: the list holds the lines the alert counts, the ones of its days
      expect(alert.list.query.feeFrom).toEqual(expect.any(String));
      const counted = (
        await get(
          `/api/admin/money-log?${new URLSearchParams({ ...alert.list.query, limit: '100' })}`,
        )
      ).json();
      expect(counted.total).toBe(alert.count);
    },
    stripeWait,
  );

  // the report tells the income less the fees as a number of its own (decision 9.5 of the check)
  it(
    'gives the income less the fees in the report',
    async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/admin/reports/accounting?${new URLSearchParams({
          from: new Date(Date.now() - 3_600_000).toISOString(),
          to: new Date(Date.now() + 3_600_000).toISOString(),
        })}`,
        headers: { cookie: accessCookie(root) },
      });
      const { income, expenses } = res.json().summary;

      expect(expenses.paymentFees).toBeGreaterThan(0);
      expect(income.afterFees).toBeCloseTo(income.total - expenses.paymentFees, 2);
    },
    stripeWait,
  );

  it(
    'keeps a fee in another currency out of the reports and counts it in the alert',
    async () => {
      const product = await createProduct({ price: 10, stock: 5 });
      const { paymentId } = await placePaidOrder(app, csrf, await buyer(), product);
      const { id } = await lineOf(paymentId);
      const before = await feesOfShop();
      const alertBefore = (await api.alertOf(admin, 'payment_fees_foreign')).count;

      await testTx(async (tx) => {
        await setAdminContext(tx);
        await tx.$queryRaw`select cartlify.record_money_fee(${id}::int, 0.55::numeric, 'usd') as recorded`;
      });

      expect((await feesOfShop()).paymentFees).toBe(before.paymentFees);
      expect((await api.alertOf(admin, 'payment_fees_foreign')).count).toBe(alertBefore + 1);
      expect((await lineOf(paymentId)).feeCurrency).toBe('usd');
    },
    stripeWait,
  );
});
