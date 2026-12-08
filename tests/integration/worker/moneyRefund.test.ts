import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';

import appStripe from '@providers/payments/stripe/stripeClient.js';
import { followDisputes } from '@routes/api/payments/services/followDisputes.service.js';
import { asAutomation } from '@db/systemLog.helper.js';
import { settleRefundsInTransit } from '@routes/api/payments/services/settleRefundsInTransit.service.js';
import { sendStatementsNotStarted } from '@routes/api/payments/services/helpers/statementsByThemselves.helper.js';
import Stripe from 'stripe';

import { accessCookie } from '../../helpers/actors.js';
import { startApp, stopApp } from '../../helpers/app.js';
import { cancelPaidOrder } from '../../helpers/cancel.js';
import { getCsrf, withCsrf, type Csrf } from '../../helpers/csrf.js';
import { asAdmin } from '../../helpers/db.js';
import {
  closeSessions,
  createProduct,
  createUser,
  removeProducts,
  type TestProduct,
  type TestUser,
} from '../../helpers/factories.js';
import { latePayment, moneyOfPayment, moneyStepsOf } from '../../helpers/lateRefund.js';
import { takeLogs } from '../../helpers/logs.js';
import { watchMail } from '../../helpers/mail.js';
import { journalsOf, stepOf } from '../../helpers/returnLog.js';
import { giveMoneyRight, takeMoneyRight } from '../../helpers/moneyManager.js';
import { inOwnerTx, inRoleTx } from '../../helpers/ownerDb.js';
import { placePaidOrder, placePaidOrderOf } from '../../helpers/payments.js';
import {
  closeOpenSessions,
  deliver,
  disputeEvent,
  endDispute,
  openDispute,
  outOfReachDuring,
  PENDING_REFUND_CARD,
  refundBecomes,
  stripeWait,
  queueRefundOutcome,
  realStripe,
  refundsOf,
  settleRefund,
  stripeOfTests,
  stripeRequestsDuring,
  withStripeOutOfReach,
} from '../../helpers/stripe.js';

// the worker of the refunds of the app that stayed in transit in the money journal: the transfers of
// the statements and the refunds of the late payments. One Stripe did not answer (no id yet) is
// looked for by its key among the refunds of the payment, and when there is none asked again with
// the same key and sum, which gives the one refund; one Stripe had not decided is asked where it
// stands. A silent refund stays in transit as long as it takes (never a failure the app makes up);
// one that is young, one Stripe still holds and one it cannot reach now are left. Every run is
// limited to the statement or the payment of its test: the refunds of other files are not its own

let app: FastifyInstance;
let csrf: Csrf;
let admin: TestUser;
let buyer: TestUser;
const userIds: number[] = [];
const products: TestProduct[] = [];
const deps = () => ({ app, csrf, users: userIds, products });

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await createUser({ role: 'ADMIN' });
  buyer = await createUser({ name: 'Anna Koval' });
  // the money ahead of the goods is the step of root or of an admin with the right to the money
  const root = await createUser({ role: 'ROOT' });
  await giveMoneyRight(root.id, admin.id);
  userIds.push(admin.id, buyer.id, root.id);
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

// a logger of the worker that keeps what it got
const workerLog = () => ({
  info: jest.fn<(obj: unknown, msg?: string) => void>(),
  warn: jest.fn<(obj: unknown, msg?: string) => void>(),
  error: jest.fn<(obj: unknown, msg?: string) => void>(),
});

const mockOnly = realStripe ? it.skip : it;

const post = (url: string, payload: Record<string, unknown> = {}) =>
  app.inject({
    method: 'POST',
    url,
    headers: withCsrf(csrf, accessCookie(admin)),
    payload,
  });

// a statement whose one unit came back by a parcel and is on the shelf, for an order paid by a card
// and sent (the goods of an order not sent come back at once with their money)
async function readyStatement(paymentCard?: string) {
  const product = await createProduct({ price: 10, stock: 10 });
  products.push(product);
  const { orderId, paymentId } = await placePaidOrder(app, csrf, buyer, product, {
    quantity: 1,
    stage: 'shipped',
    ...(paymentCard ? { card: paymentCard } : {}),
  });
  const [item] = await asAdmin((tx) =>
    tx.orderItem.findMany({ where: { orderId }, select: { id: true } }),
  );
  const made = await post('/api/returns', {
    orderId,
    items: [{ orderItemId: item!.id, quantity: 1 }],
    basis: 'other',
    reason: 'defect',
  });
  const card = made.json();
  await post(`/api/returns/${card.id}/receive`, {
    parcel: { buyerPaid: 0 },
    results: [{ itemId: card.items[0].id, quantity: 1, goods: 'to_stock' }],
  });
  return { orderId, paymentId, returnId: card.id as number };
}

// the money of the rows of a statement and the line of the transfer that pays them: the lines name
// the rows (db/05: return_row_line, the last own money of a row; for a row whose transfer failed,
// the failure)
const rowsOf = (returnId: number) =>
  asAdmin(async (tx) => {
    const rows = await tx.$queryRaw<{ money: string; moneyLogId: number | null }[]>`
      select i.money::text as money,
             case when i.money = 'failed' then (
               select max(f.id)
               from cartlify.money_log as f
               where f.event = 'money.refund_failed' and f.part = 'goods' and f."returnId" = i."returnId"
                 and i.id in (select n.return_item_id from cartlify.money_line_return_rows(f.id) as n)
             ) else cartlify.return_row_line(i.id) end as "moneyLogId"
      from cartlify.return_items as i
      where i."returnId" = ${returnId}::int
      order by i.id
    `;
    const lines = await tx.moneyLog.findMany({
      where: { id: { in: rows.flatMap((row) => (row.moneyLogId ? [row.moneyLogId] : [])) } },
      select: {
        id: true,
        event: true,
        refundId: true,
        state: true,
        failure: true,
        transferKey: true,
      },
    });
    return rows.map((row) => ({
      money: row.money,
      line: lines.find((line) => line.id === row.moneyLogId) ?? null,
    }));
  });

describe('the transfers of the statements in transit', () => {
  it('asks Stripe again with the same key when it did not answer, and the one refund is made', async () => {
    const { returnId, paymentId } = await readyStatement();
    await withStripeOutOfReach(() => post(`/api/returns/${returnId}/refund`));
    expect(await rowsOf(returnId)).toEqual([
      expect.objectContaining({
        money: 'pending',
        line: expect.objectContaining({ state: 'in_transit', refundId: null }),
      }),
    ]);
    const log = workerLog();
    const mails = watchMail();

    const settled = await settleRefundsInTransit(log, { olderThanMs: 0, returnId });
    const again = await settleRefundsInTransit(log, { olderThanMs: 0, returnId });

    expect(settled).toBe(1);
    expect(again).toBe(0);
    expect(await rowsOf(returnId)).toEqual([
      expect.objectContaining({
        money: 'refunded',
        line: expect.objectContaining({ state: 'sent', refundId: expect.stringMatching(/^re_/) }),
      }),
    ]);
    expect(await refundsOf(paymentId)).toHaveLength(1);
    expect(mails.filter((mail) => mail.to.includes(buyer.email))).toHaveLength(1);
    expect(log.error).not.toHaveBeenCalled();
  });

  it('asks where a refund stands and leaves it while Stripe holds it', async () => {
    const { returnId } = await readyStatement(PENDING_REFUND_CARD);
    await post(`/api/returns/${returnId}/refund`);
    const [before] = await rowsOf(returnId);

    const held = await settleRefundsInTransit(workerLog(), { olderThanMs: 0, returnId });

    expect(held).toBe(0);
    expect(await rowsOf(returnId)).toEqual([before]);
    expect(before).toMatchObject({
      money: 'pending',
      line: { state: 'in_transit', refundId: expect.stringMatching(/^re_/) },
    });
  });

  // the sandbox ends a refund of the pending card about two minutes later: the test waits for it;
  // the mock ends it at once
  it(
    'settles a pending refund when Stripe ends it, as the work of the system',
    async () => {
      const { orderId, returnId } = await readyStatement(PENDING_REFUND_CARD);
      await post(`/api/returns/${returnId}/refund`);
      const [row] = await rowsOf(returnId);
      await refundBecomes(row!.line!.refundId!, { status: 'succeeded' });

      const settled = await asAutomation('worker.money_refund', () =>
        settleRefundsInTransit(workerLog(), { olderThanMs: 0, returnId }),
      );

      expect(settled).toBe(1);
      expect(await rowsOf(returnId)).toEqual([
        expect.objectContaining({
          money: 'refunded',
          line: expect.objectContaining({ state: 'sent', refundId: row!.line!.refundId }),
        }),
      ]);
      // the worker learned the end: its line of the system log names the steps, which are nobody's
      const journals = await journalsOf(orderId);
      expect(journals.system).toEqual([
        [
          'payment.refund_settled',
          'worker.money_refund',
          expect.arrayContaining(['return.refund_settled']),
        ],
      ]);
      expect(stepOf(journals.steps, 'return.refund_settled').actorId).toBeNull();
      // the admin started it: one line of the journal of the admins; the worker writes none
      const lines = await asAdmin((tx) =>
        tx.adminAuditLog.findMany({
          where: { entityType: 'order', entityId: orderId, event: 'return.refund' },
          select: { actorId: true, actorRole: true },
        }),
      );
      expect(lines).toEqual([{ actorId: admin.id, actorRole: 'ADMIN' }]);
    },
    stripeWait,
  );

  mockOnly('settles a refund that failed after it was pending, with the reason', async () => {
    const { returnId } = await readyStatement();
    queueRefundOutcome({ status: 'pending' });
    await post(`/api/returns/${returnId}/refund`);
    const [row] = await rowsOf(returnId);
    settleRefund(row!.line!.refundId!, { status: 'failed', reason: 'insufficient_funds' });

    const settled = await settleRefundsInTransit(workerLog(), { olderThanMs: 0, returnId });

    expect(settled).toBe(1);
    expect(await rowsOf(returnId)).toEqual([
      expect.objectContaining({
        money: 'failed',
        line: expect.objectContaining({ event: 'money.refund_failed', failure: 'shop_balance' }),
      }),
    ]);
  });

  it('leaves a refund it cannot ask about now, and logs it', async () => {
    const { returnId } = await readyStatement(PENDING_REFUND_CARD);
    await post(`/api/returns/${returnId}/refund`);
    const log = workerLog();

    const settled = await withStripeOutOfReach(() =>
      settleRefundsInTransit(log, { olderThanMs: 0, returnId }),
    );

    expect(settled).toBe(0);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ key: expect.stringMatching(/^refund:/) }),
      'refund check failed',
    );
    expect(await rowsOf(returnId)).toEqual([expect.objectContaining({ money: 'pending' })]);
  });

  // the provider refuses the key of the shop: every refund waits until a person fixes it, so the
  // run says it where the admins look (a line of the system log the alert automation_failed
  // counts), once a run however many refunds wait
  it('writes a failure of the system log when the provider refuses the key of the shop', async () => {
    const { returnId, orderId } = await readyStatement(PENDING_REFUND_CARD);
    await post(`/api/returns/${returnId}/refund`);
    const log = workerLog();
    // stripe answers a revoked key with an error of the authentication, as its client throws it
    const refused = jest.spyOn(appStripe.refunds, 'retrieve').mockRejectedValue(
      new Stripe.errors.StripeAuthenticationError({
        message: 'Invalid API Key provided: rk_test_****',
      }) as never,
    );

    await asAutomation('worker.money_refund', () =>
      settleRefundsInTransit(log, { olderThanMs: 0, returnId }),
    );
    refused.mockRestore();

    const lines = await asAdmin((tx) =>
      tx.systemLog.findMany({
        where: { event: 'worker.failed', errorCode: 'PAYMENT_KEY_REFUSED', entityId: orderId },
        select: { source: true, outcome: true },
      }),
    );
    expect(lines).toEqual([{ source: 'worker.money_refund', outcome: 'failed' }]);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ orderId }),
      'the payment provider refused the key of the shop: the refund waits',
    );
  });

  it('finds the refund Stripe made while the answer was lost, by the key it carries, and makes no second one', async () => {
    const { returnId, paymentId } = await readyStatement();
    await withStripeOutOfReach(() => post(`/api/returns/${returnId}/refund`));
    const [row] = await rowsOf(returnId);
    // the request had reached Stripe: the refund is there, with the key of the transfer
    const made = await stripeOfTests.refunds.create({
      payment_intent: paymentId,
      amount: 1000,
      metadata: { transfer: row!.line!.transferKey! },
    });

    const settled = await settleRefundsInTransit(workerLog(), { olderThanMs: 0, returnId });

    expect(settled).toBe(1);
    expect(await rowsOf(returnId)).toEqual([
      expect.objectContaining({
        money: 'refunded',
        line: expect.objectContaining({ refundId: made.id, state: 'sent' }),
      }),
    ]);
    expect(await refundsOf(paymentId)).toHaveLength(1);
  });

  // a key Stripe forgot after a day is no reason to give up: the refund is looked for among the
  // refunds of the payment first, so asking again never makes a second one
  it('asks again a transfer Stripe has not answered for long, and logs it', async () => {
    const { returnId, paymentId } = await readyStatement();
    await withStripeOutOfReach(() => post(`/api/returns/${returnId}/refund`));
    const log = workerLog();

    const settled = await settleRefundsInTransit(log, {
      olderThanMs: 0,
      warnAfterMs: 0,
      returnId,
    });

    expect(settled).toBe(1);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ key: expect.stringMatching(/^refund:/) }),
      'refund is still in transit',
    );
    expect(await rowsOf(returnId)).toEqual([expect.objectContaining({ money: 'refunded' })]);
    expect(await refundsOf(paymentId)).toHaveLength(1);
  });

  it('asks for all the parts of a transfer, its rows changed since or not', async () => {
    const first = await createProduct({ price: 10, stock: 10 });
    const second = await createProduct({ price: 20, stock: 10 });
    products.push(first, second);
    // sent: the goods of an order not sent come back at once with their money
    const { orderId, paymentId } = await placePaidOrderOf(
      app,
      csrf,
      buyer,
      [
        { item: first, quantity: 1 },
        { item: second, quantity: 1 },
      ],
      { stage: 'shipped' },
    );
    const items = await asAdmin((tx) =>
      tx.orderItem.findMany({ where: { orderId }, orderBy: { id: 'asc' }, select: { id: true } }),
    );
    const made = (
      await post('/api/returns', {
        orderId,
        items: items.map((item) => ({ orderItemId: item.id, quantity: 1 })),
        basis: 'other',
        reason: 'defect',
      })
    ).json();
    // the money goes ahead of the goods, and Stripe does not answer
    await post(`/api/returns/${made.id}/proof/confirm`, { buyerPaid: 0 });
    await withStripeOutOfReach(() => post(`/api/returns/${made.id}/refund`));
    // the goods of one row come back meanwhile: that row changes, its transfer stays the same
    const received = await post(`/api/returns/${made.id}/receive`, {
      parcel: { buyerPaid: 0 },
      results: [{ itemId: made.items[0].id, quantity: 1, goods: 'to_stock' }],
    });
    expect(received.statusCode).toBe(200);

    const settled = await settleRefundsInTransit(workerLog(), {
      olderThanMs: 0,
      returnId: made.id,
    });

    // the transfer is one: it is asked again for all of its money, never for a part
    expect(settled).toBe(1);
    expect((await refundsOf(paymentId)).map((one) => one.amount)).toEqual([3000]);
    expect(await rowsOf(made.id)).toEqual([
      expect.objectContaining({ money: 'refunded' }),
      expect.objectContaining({ money: 'refunded' }),
    ]);
  });

  it('leaves a young transfer to the request that is waiting for Stripe', async () => {
    const { returnId } = await readyStatement();
    await withStripeOutOfReach(() => post(`/api/returns/${returnId}/refund`));

    const settled = await settleRefundsInTransit(workerLog(), { returnId });

    expect(settled).toBe(0);
    expect(await rowsOf(returnId)).toEqual([expect.objectContaining({ money: 'pending' })]);
  });
});

describe('the refunds of the late payments in transit', () => {
  it('asks Stripe again with the same key when it did not answer, and mails the buyer once', async () => {
    const late = await latePayment(deps());
    await withStripeOutOfReach(() => deliver(app, late.event));
    expect(await moneyStepsOf(late.paymentId)).toEqual([
      'money.late_payment',
      'money.refund:in_transit',
    ]);
    const mails = watchMail();
    const log = workerLog();

    const settled = await settleRefundsInTransit(log, {
      olderThanMs: 0,
      paymentId: late.paymentId,
    });
    const again = await settleRefundsInTransit(log, { olderThanMs: 0, paymentId: late.paymentId });

    expect(settled).toBe(1);
    expect(again).toBe(0);
    expect(await moneyStepsOf(late.paymentId)).toEqual(['money.late_payment', 'money.refund:sent']);
    expect((await moneyOfPayment(late.paymentId)).at(-1)).toMatchObject({
      refundId: expect.stringMatching(/^re_/),
      transferKey: `refund:${late.paymentId}`,
    });
    expect(await refundsOf(late.paymentId)).toHaveLength(1);
    expect(
      mails.filter(
        (mail) =>
          mail.to.includes(late.user.email) && mail.subject.includes('We sent your payment'),
      ),
    ).toHaveLength(1);
    expect(log.error).not.toHaveBeenCalled();
  });

  mockOnly('settles a refund of a late payment Stripe ended meanwhile', async () => {
    const late = await latePayment(deps());
    queueRefundOutcome({ status: 'pending' });
    await deliver(app, late.event);
    const [refund] = await refundsOf(late.paymentId);
    settleRefund(refund!.id, { status: 'failed', reason: 'expired_or_canceled_card' });

    const settled = await settleRefundsInTransit(workerLog(), {
      olderThanMs: 0,
      paymentId: late.paymentId,
    });

    expect(settled).toBe(1);
    expect(await moneyStepsOf(late.paymentId)).toEqual([
      'money.late_payment',
      'money.refund:in_transit',
      'money.refund_failed',
    ]);
  });
});

// the disputes whose step did not finish when their event came: a dispute open without the draft of
// the evidence (Stripe could not take it), a dispute lost on an order not sent that is not cancelled
// yet, a dispute ended with a statement of the order whose money waits. The worker reads each from
// Stripe and takes the same step as the webhook; a dispute whose steps are done is not asked about
describe('the disputes whose steps are not done', () => {
  const disputeRow = (providerDisputeId: string) =>
    asAdmin((tx) => tx.paymentDispute.findUniqueOrThrow({ where: { providerDisputeId } }));

  // the row as if it was last read two days ago (the system reads it at each event and run)
  const readTwoDaysAgo = (providerDisputeId: string) =>
    inOwnerTx(
      async (db) => {
        await db.as({ role: 'ADMIN' });
        await db.rows(
          `update cartlify.payment_disputes set "updatedAt" = "updatedAt" - interval '2 days'
           where "providerDisputeId" = $1 returning id`,
          providerDisputeId,
        );
      },
      { commit: true },
    );

  mockOnly(
    'reads again an open dispute not read for a day, whose end did not come as an event',
    async () => {
      const product = await createProduct({ price: 10, stock: 10 });
      products.push(product);
      const { orderId, paymentId } = await placePaidOrder(app, csrf, buyer, product, {
        quantity: 1,
      });
      const disputeId = openDispute(paymentId);
      await deliver(app, await disputeEvent('charge.dispute.created', disputeId));
      expect((await disputeRow(disputeId)).draftedAt).toEqual(expect.any(Date));
      endDispute(disputeId, 'won');
      await readTwoDaysAgo(disputeId);

      const followed = await followDisputes(workerLog(), { paymentId });
      const again = await followDisputes(workerLog(), { paymentId });

      expect(followed).toBe(1);
      expect(again).toBe(0);
      expect(await disputeRow(disputeId)).toMatchObject({
        status: 'won',
        closedAt: expect.any(Date),
      });
      const order = await asAdmin((tx) =>
        tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { holds: true } }),
      );
      expect(order.holds).toEqual([]);
    },
  );

  mockOnly(
    'takes the dispute read longest ago first, so one that keeps failing does not stop another',
    async () => {
      const product = await createProduct({ price: 10, stock: 10 });
      products.push(product);
      const { paymentId } = await placePaidOrder(app, csrf, buyer, product, { quantity: 1 });
      outOfReachDuring(appStripe.disputes, 'update');
      const a = openDispute(paymentId, { status: 'warning_needs_response' });
      await deliver(app, await disputeEvent('charge.dispute.created', a));
      const b = openDispute(paymentId, { status: 'warning_needs_response' });
      await deliver(app, await disputeEvent('charge.dispute.created', b));
      takeLogs({ msg: 'the draft of the evidence of a dispute was not put' });

      const readOf = async () =>
        (await stripeRequestsDuring(() => followDisputes(workerLog(), { paymentId, limit: 1 })))
          .filter(
            (request) => request.method === 'GET' && request.path?.startsWith('/v1/disputes/'),
          )
          .map((request) => request.path);
      const first = await readOf();
      const second = await readOf();
      jest.restoreAllMocks();

      expect(first).toEqual([`/v1/disputes/${a}`]);
      expect(second).toEqual([`/v1/disputes/${b}`]);
    },
  );

  mockOnly('puts the draft of the evidence Stripe could not take, once', async () => {
    const product = await createProduct({ price: 10, stock: 10 });
    products.push(product);
    const { orderId, paymentId } = await placePaidOrder(app, csrf, buyer, product, { quantity: 1 });
    const disputeId = openDispute(paymentId);
    outOfReachDuring(appStripe.disputes, 'update');
    await deliver(app, await disputeEvent('charge.dispute.created', disputeId));
    takeLogs({ msg: 'the draft of the evidence of a dispute was not put' });
    jest.restoreAllMocks();
    expect((await disputeRow(disputeId)).draftedAt).toBeNull();

    const followed = await followDisputes(workerLog(), { paymentId });
    const again = await followDisputes(workerLog(), { paymentId });

    expect(followed).toBe(1);
    expect(again).toBe(0);
    expect((await disputeRow(disputeId)).draftedAt).toEqual(expect.any(Date));
    expect(
      (await stripeOfTests.disputes.retrieve(disputeId)).evidence.product_description,
    ).toContain(`Order #${orderId}`);
  });

  mockOnly(
    'cancels an order not sent whose dispute was lost while its step did not run',
    async () => {
      const product = await createProduct({ price: 10, stock: 10 });
      products.push(product);
      const { orderId, paymentId } = await placePaidOrder(app, csrf, buyer, product, {
        quantity: 1,
      });
      const disputeId = openDispute(paymentId);
      await deliver(app, await disputeEvent('charge.dispute.created', disputeId));
      endDispute(disputeId, 'lost');
      // the state of the end is kept, as the webhook keeps it before its steps
      const dispute = await stripeOfTests.disputes.retrieve(disputeId);
      await asAdmin(
        (tx) => tx.$queryRaw`
        select cartlify.sync_payment_dispute(
          'stripe'::cartlify."PaymentProvider", ${disputeId}::text, ${paymentId}::text,
          'lost'::cartlify."DisputeStatus", ${dispute.reason}::text, null::timestamp, true, 0, false,
          (now() at time zone 'utc')::timestamp, null::timestamp,
          ${JSON.stringify(dispute.balance_transactions.map((one) => ({ id: one.id, amount: one.amount / 100, currency: one.currency })))}::jsonb
        ) as synced
      `,
      );
      const mails = watchMail();

      const followed = await followDisputes(workerLog(), { paymentId });
      const again = await followDisputes(workerLog(), { paymentId });

      expect(followed).toBe(1);
      expect(again).toBe(0);
      const statements = await asAdmin((tx) =>
        tx.orderReturn.findMany({ where: { orderId }, select: { source: true, reason: true } }),
      );
      expect(statements).toEqual([{ source: 'system', reason: 'dispute_lost' }]);
      expect(
        mails.filter(
          (mail) =>
            mail.to.includes(buyer.email) &&
            mail.subject.includes('after the decision of your bank'),
        ),
      ).toHaveLength(1);
    },
  );

  // a lost dispute of a paid order whose every unit a statement holds: the cancel of the system has
  // nothing to take, so the dispute takes no turn of the worker (the run reads 20 at most, and such
  // a dispute would come first for ever, the one read longest ago) until a unit is free again
  mockOnly('leaves a lost dispute of an order whose every unit a statement holds', async () => {
    const product = await createProduct({ price: 10, stock: 10 });
    products.push(product);
    const { orderId, paymentId } = await placePaidOrder(app, csrf, buyer, product, {
      quantity: 1,
    });
    // the order went to the buyer, the buyer stated all of it, and it is paid again (its send was
    // taken back): the units are in the statement, on their way back
    const statusTo = (status: string) =>
      inRoleTx(
        'postgres',
        (db) =>
          db.rows(
            `update cartlify.orders set status = $2::cartlify."OrderStatus" where id = $1 returning id`,
            orderId,
            status,
          ),
        { commit: true },
      );
    await statusTo('shipped');
    const [item] = await asAdmin((tx) =>
      tx.orderItem.findMany({ where: { orderId }, select: { id: true } }),
    );
    const made = await post('/api/returns', {
      orderId,
      items: [{ orderItemId: item!.id, quantity: 1 }],
      basis: 'other',
      reason: 'defect',
    });
    expect(made.statusCode).toBe(201);
    expect(made.json().items).toEqual([expect.objectContaining({ goods: 'expected' })]);
    await statusTo('paid');
    const disputeId = openDispute(paymentId);
    await deliver(app, await disputeEvent('charge.dispute.created', disputeId));
    endDispute(disputeId, 'lost');
    const dispute = await stripeOfTests.disputes.retrieve(disputeId);
    await asAdmin(
      (tx) => tx.$queryRaw`
        select cartlify.sync_payment_dispute(
          'stripe'::cartlify."PaymentProvider", ${disputeId}::text, ${paymentId}::text,
          'lost'::cartlify."DisputeStatus", ${dispute.reason}::text, null::timestamp, true, 0, false,
          (now() at time zone 'utc')::timestamp, null::timestamp,
          ${JSON.stringify(dispute.balance_transactions.map((one) => ({ id: one.id, amount: one.amount / 100, currency: one.currency })))}::jsonb
        ) as synced
      `,
    );

    let followed = -1;
    const requests = await stripeRequestsDuring(async () => {
      followed = await followDisputes(workerLog(), { paymentId });
    });

    expect(followed).toBe(0);
    expect(requests.filter((request) => request.path?.startsWith('/v1/disputes/'))).toEqual([]);
    const statements = await asAdmin((tx) =>
      tx.orderReturn.findMany({ where: { orderId }, select: { source: true } }),
    );
    expect(statements).toEqual([{ source: 'admin' }]);
  });

  it('leaves a dispute whose steps are done', async () => {
    const product = await createProduct({ price: 10, stock: 10 });
    products.push(product);
    const { paymentId } = await placePaidOrder(app, csrf, buyer, product, { quantity: 1 });

    expect(await followDisputes(workerLog(), { paymentId })).toBe(0);
  });
});

// a statement whose money goes by itself (the shop cancels a paid order) and whose transfer never
// started: the step after its commit did not run, no line of the money journal names it. The worker
// starts it, once
describe('the money of a statement whose transfer never started', () => {
  it('starts the transfer of the statement once', async () => {
    const product = await createProduct({ price: 20 });
    products.push(product);
    const { orderId, paymentId } = await placePaidOrder(app, csrf, buyer, product, {
      quantity: 1,
    });
    const returnId = await cancelPaidOrder(admin.id, orderId);
    expect(await refundsOf(paymentId)).toHaveLength(0);

    const run = () =>
      asAutomation('worker.money_refund', () =>
        sendStatementsNotStarted(workerLog(), { olderThanMs: 0, returnId }),
      );

    expect(await run()).toBe(1);
    expect(await run()).toBe(0);
    expect(await refundsOf(paymentId)).toHaveLength(1);
    const lines = await asAdmin((tx) =>
      tx.moneyLog.count({ where: { returnId, purpose: 'return' } }),
    );
    expect(lines).toBeGreaterThan(0);
  });

  // a cancel of an admin without the right of the money passes, its money waits for root or an
  // admin with the right (CLAUDE.md, the right of the money, 3)
  it('leaves the statement of an admin without the right of the money', async () => {
    const clerk = await createUser({ role: 'ADMIN', money: false });
    try {
      const product = await createProduct({ price: 20 });
      products.push(product);
      const { orderId, paymentId } = await placePaidOrder(app, csrf, buyer, product, {
        quantity: 1,
      });
      const returnId = await cancelPaidOrder(clerk.id, orderId);

      const sent = await asAutomation('worker.money_refund', () =>
        sendStatementsNotStarted(workerLog(), { olderThanMs: 0, returnId }),
      );

      expect(sent).toBe(0);
      expect(await refundsOf(paymentId)).toHaveLength(0);
    } finally {
      await closeSessions([clerk.id]);
    }
  });

  // the money waits by the right the admin had in the moment of the step, not by the one the account
  // has when the worker runs: root giving the admin the right later for another reason decides
  // nothing about this money
  it('keeps the money of a cancel of an admin without the right waiting after root gives the admin the right', async () => {
    const clerk = await createUser({ role: 'ADMIN', money: false });
    const granter = await createUser({ role: 'ROOT' });
    try {
      const product = await createProduct({ price: 20 });
      products.push(product);
      const { orderId, paymentId } = await placePaidOrder(app, csrf, buyer, product, {
        quantity: 1,
      });
      const returnId = await cancelPaidOrder(clerk.id, orderId);
      await giveMoneyRight(granter.id, clerk.id);

      const sent = await asAutomation('worker.money_refund', () =>
        sendStatementsNotStarted(workerLog(), { olderThanMs: 0, returnId }),
      );

      expect(sent).toBe(0);
      expect(await refundsOf(paymentId)).toHaveLength(0);
    } finally {
      await closeSessions([clerk.id, granter.id]);
    }
  });

  // and the other way round: a cancel of an admin with the right goes by itself even when root took
  // the right away before the worker sent it
  it('sends the money of a cancel of an admin with the right after root takes the right away', async () => {
    const manager = await createUser({ role: 'ADMIN', money: false });
    const granter = await createUser({ role: 'ROOT' });
    try {
      await giveMoneyRight(granter.id, manager.id);
      const product = await createProduct({ price: 20 });
      products.push(product);
      const { orderId, paymentId } = await placePaidOrder(app, csrf, buyer, product, {
        quantity: 1,
      });
      const returnId = await cancelPaidOrder(manager.id, orderId);
      await takeMoneyRight(granter.id, manager.id);

      const sent = await asAutomation('worker.money_refund', () =>
        sendStatementsNotStarted(workerLog(), { olderThanMs: 0, returnId }),
      );

      expect(sent).toBe(1);
      expect(await refundsOf(paymentId)).toHaveLength(1);
    } finally {
      await closeSessions([manager.id, granter.id]);
    }
  });
});
