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
  type TestUser,
} from '../../../helpers/factories.js';
import { loseReservation, placeOrder } from '../../../helpers/orders.js';
import { inRoleTx } from '../../../helpers/ownerDb.js';
import { openPaymentPage, orderStateOf, payPage } from '../../../helpers/payments.js';
import {
  applyTestShopSettingsBaseline,
  INTEGRATION_SHOP_BASELINE,
} from '../../../helpers/shopSettings.js';
import { deliver } from '../../../helpers/stripe.js';

// A payment that came after the reservation of its order ended, the stock still there, makes the
// order paid like any other (D11 of the final check of the logic): the invoice the buyer asked for at
// the confirmation (invoiceRequested, the shop making invoices on request) is made with it, of the
// line of that payment, in its period. The mode of the invoices is a setting of the whole shop
// (*.shopwide.test.ts), put back at the end

let app: FastifyInstance;
let csrf: Csrf;
let root: TestUser;
const userIds: number[] = [];

const SETTINGS: [string, unknown][] = [
  ['invoicePrefix', 'LATEINV'],
  ['creditNotePrefix', 'LATECRN'],
  ['invoiceYearly', false],
  ['documentLocale', 'shop'],
  ['invoiceMode', 'on_request'],
];

const putSetting = (key: string, value: unknown) =>
  app.inject({
    method: 'PUT',
    url: `/api/root/shop-settings/${key}`,
    headers: withCsrf(csrf, accessCookie(root)),
    payload: { value },
  });

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  root = await createUser({ role: 'ROOT' });
  userIds.push(root.id);
  for (const [key, value] of SETTINGS) {
    expect((await putSetting(key, value)).statusCode).toBe(200);
  }
  applyTestShopSettingsBaseline(INTEGRATION_SHOP_BASELINE);
});

afterAll(async () => {
  try {
    for (const [key] of [...SETTINGS].reverse()) await putSetting(key, null);
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

// a waiting order with its payment page open, an invoice asked for at its confirmation or not
async function waitingOrder(invoice: boolean) {
  const user = await createUser();
  userIds.push(user.id);
  const product = await createProduct({ price: 20, stock: 5 });
  const orderId = await placeOrder(app, csrf, user, product, 'waiting', 1);
  if (invoice) {
    await inRoleTx(
      'postgres',
      (db) =>
        db.rows(
          'update cartlify.orders set "invoiceRequested" = true where id = $1 returning id',
          orderId,
        ),
      { commit: true },
    );
  }
  const sessionId = await openPaymentPage(app, csrf, user, orderId);
  return { orderId, sessionId };
}

const documentsOf = (orderId: number) =>
  asAdmin((tx) =>
    tx.taxDocument.findMany({
      where: { orderId },
      select: { kind: true, moneyLogId: true, createdAt: true },
    }),
  );

describe('a payment that came after the reservation', () => {
  it('makes the invoice the buyer asked for, of the line of the payment, in its period', async () => {
    const asked = await waitingOrder(true);
    const not = await waitingOrder(false);
    for (const order of [asked, not]) {
      await loseReservation(order.orderId);
      const { event } = await payPage(order.sessionId);
      expect((await deliver(app, event)).statusCode).toBe(200);
      expect((await orderStateOf(order.orderId))?.status).toBe('paid');
    }

    const [paid] = await asAdmin((tx) =>
      tx.moneyLog.findMany({
        where: { orderId: asked.orderId, event: 'money.payment' },
        select: { id: true, createdAt: true },
      }),
    );
    const documents = await documentsOf(asked.orderId);
    expect(documents).toEqual([
      { kind: 'invoice', moneyLogId: paid!.id, createdAt: expect.any(Date) },
    ]);
    expect(Math.abs(documents[0]!.createdAt.getTime() - paid!.createdAt.getTime())).toBeLessThan(
      60_000,
    );
    expect(await documentsOf(not.orderId)).toEqual([]);
  });
});
