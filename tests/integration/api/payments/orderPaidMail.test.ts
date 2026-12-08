import env from '@config/env.js';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';

import { withdrawalLinkOf } from '@helpers/withdrawalCode.js';
import { sendOrderPaidEmail } from '@routes/api/payments/services/helpers/sendOrderPaidEmail.helper.js';

import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import {
  closeSessions,
  createProduct,
  createUser,
  createVariant,
  type TestProduct,
  type TestUser,
} from '../../../helpers/factories.js';
import { watchMail } from '../../../helpers/mail.js';
import { inRoleTx } from '../../../helpers/ownerDb.js';
import { placeOrder, placeOrderOf } from '../../../helpers/orders.js';

// the mail the stripe webhook sends once an order is paid; the order is a real order of a user
// paid the way the webhook pays it, the mail goes to the SendGrid mock (tests/helpers/mail.ts).
// A paid order keeps its product, so the product stays; the test database goes after the run

let app: FastifyInstance;
let csrf: Csrf;
let user: TestUser;
let product: TestProduct;
let orderId: number;
const userIds: number[] = [];

const log = () => ({ warn: jest.fn(), error: jest.fn() });

// when the mail of the payment of an order went, as the order keeps it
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

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);

  user = await createUser({ name: 'Anna' });
  userIds.push(user.id);
  product = await createProduct({ price: 25.5, stock: 5 });
  orderId = await placeOrder(app, csrf, user, product, 'paid', 2);
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  try {
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

describe('sendOrderPaidEmail', () => {
  it('mails the buyer the order with its items, total and link', async () => {
    const mails = watchMail();

    await sendOrderPaidEmail(orderId, log());

    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: [user.email], accepted: true });
    expect(mails[0]!.subject).toBe(`Cartlify — Order #${orderId} is paid`);
    expect(mails[0]!.text).toContain('x 2 = €51.00');
    expect(mails[0]!.text).toContain('Total: €51.00');
    expect(mails[0]!.text).toContain(`https://shop.example.com/orders/${orderId}`);
    expect(mails[0]!.html).toContain('Hi Anna,');
  });

  // the language of the buyer's account (mailLocaleOf): the words, the money and the date
  it("mails the order in the language of the buyer's account", async () => {
    const buyer = await createUser({ name: 'Ana', locale: 'es' });
    userIds.push(buyer.id);
    const paid = await placeOrder(app, csrf, buyer, product, 'paid', 1);
    const mails = watchMail();

    await sendOrderPaidEmail(paid, log());

    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toBe(`Cartlify — Pedido #${paid} pagado`);
    expect(mails[0]!.html).toContain('Hola, Ana:');
    expect(mails[0]!.text).toContain('25,50');
  });

  // the buyer may withdraw before the goods are sent and after: the link carries the code of the order
  it('offers the withdrawal with the link of the page and the code after the #', async () => {
    const mails = watchMail();

    await sendOrderPaidEmail(orderId, log());

    expect(mails[0]!.text).toContain(
      'before the goods are sent, and for 14 days after you receive them',
    );
    expect(mails[0]!.text).toContain(`Withdraw here:\n${withdrawalLinkOf(orderId)}`);
    expect(mails[0]!.text).toMatch(
      /\/orders\/\d+\/withdrawal#[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}\n/,
    );
    expect(mails[0]!.html).toContain(`href="${withdrawalLinkOf(orderId)}"`);
  });

  // the time of the payment the order holds, not of its last change; in utc, as the mail says
  it('names the time the order was paid', async () => {
    const { paidAt } = await asAdmin((tx) =>
      tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { paidAt: true } }),
    );
    const mails = watchMail();

    await sendOrderPaidEmail(orderId, log());

    const shown = new Intl.DateTimeFormat('en-GB', {
      dateStyle: 'long',
      timeStyle: 'short',
      timeZone: env.SHOP_TIME_ZONE,
    }).format(paidAt!);
    expect(mails[0]!.text).toContain(`${shown} (${env.SHOP_TIME_ZONE})`);
  });

  // the mail names the variants of the order as the confirmation named them (the copies), a line
  // for each variant, whatever the product is called since
  it('names a line for each variant by the name the confirmation kept', async () => {
    const buyer = await createUser({ name: 'Boris' });
    userIds.push(buyer.id);
    const lamp = await createProduct({ price: 10, stock: 5, name: 'Desk lamp' });
    const second = await createVariant(lamp.id, { price: 12, stock: 5 });
    const paidId = await placeOrderOf(
      app,
      csrf,
      buyer,
      [
        { item: lamp, quantity: 1 },
        { item: { variantId: second.id }, quantity: 2 },
      ],
      'paid',
    );
    await asAdmin((tx) =>
      tx.product.update({ where: { id: lamp.id }, data: { name: 'Desk lamp, renamed' } }),
    );
    const mails = watchMail();

    await sendOrderPaidEmail(paidId, log());

    expect(mails[0]!.text).toContain('Desk lamp x 1 = €10.00');
    expect(mails[0]!.text).toContain('Desk lamp x 2 = €24.00');
    expect(mails[0]!.text).not.toContain('renamed');
    expect(mails[0]!.text).toContain('Total: €34.00');
  });

  it('skips an order that is not paid with a warning', async () => {
    const buyer = await createUser();
    userIds.push(buyer.id);
    const waitingId = await placeOrder(app, csrf, buyer, product, 'waiting');
    const mails = watchMail();
    const logger = log();

    await sendOrderPaidEmail(waitingId, logger);

    expect(mails).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledWith(
      { orderId: waitingId },
      'order paid mail skipped: the order is not paid',
    );
  });

  it('marks the mail of a payment sent when it went', async () => {
    const product = await createProduct({ price: 10, stock: 5 });
    const buyer = await createUser();
    userIds.push(buyer.id);
    const paidId = await placeOrder(app, csrf, buyer, product, 'paid');
    await clearPaidMail(paidId);

    await sendOrderPaidEmail(paidId, log());

    expect(await paidMailAtOf(paidId)).toEqual(expect.any(Date));
  });

  // the payment is recorded before the mail: a failure must not reach the webhook,
  // or stripe would deliver the event again; the order keeps no mark, the worker sends it again
  it('only logs a mail that could not be sent', async () => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{"errors":[{"message":"down"}]}', { status: 503 }));
    const logger = log();

    await expect(sendOrderPaidEmail(orderId, logger)).resolves.toBe(false);

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ orderId }),
      'order paid mail was not sent',
    );
  });

  it('keeps the address of the buyer out of the log', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 503 }));
    const logger = log();

    await sendOrderPaidEmail(orderId, logger);

    const logged = JSON.stringify(logger.error.mock.calls[0]?.[0] ?? {});
    expect(logged).not.toContain(user.email);
  });

  it('skips an order that is gone with a warning', async () => {
    const logger = log();

    await expect(sendOrderPaidEmail(2_000_000_000, logger)).resolves.toBe(false);

    expect(logger.warn).toHaveBeenCalledWith(
      { orderId: 2_000_000_000 },
      'order paid mail skipped: the order is gone',
    );
    expect(logger.error).not.toHaveBeenCalled();
  });
});
