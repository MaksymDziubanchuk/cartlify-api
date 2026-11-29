import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { logIn } from '../../helpers/actors.js';
import { startApp, stopApp } from '../../helpers/app.js';
import { getCsrf, type Csrf } from '../../helpers/csrf.js';
import {
  closeSessions,
  createProduct,
  createUser,
  type TestUser,
} from '../../helpers/factories.js';
import { placeOrder } from '../../helpers/orders.js';
import { openPaymentPage, payPage } from '../../helpers/payments.js';
import { journeyOf } from '../../helpers/returnJourney.js';
import { closeOpenSessions, deliver, stripeWait } from '../../helpers/stripe.js';

// The trail of the shop as the people of it see it: a buyer pays an order and the payment webhook
// writes it in the system log, an admin finds there what the automation did to the order, opens the
// order and the profile of the buyer, and root finds in the access log who saw the buyer and where;
// the buyer, who tried a wrong password once, finds the failed login in the own export. The rules of
// each journal are the tests of api/admin (systemLog, journals), api/root (accessLog), api/auth
// (accountLog) and db (auditJournals)

let app: FastifyInstance;
let csrf: Csrf;
let admin: TestUser;
let root: TestUser;
let buyer: TestUser;
const j = journeyOf(
  () => app,
  () => csrf,
);

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await createUser({ role: 'ADMIN' });
  root = await createUser({ role: 'ROOT' });
  buyer = await createUser();
});

afterAll(async () => {
  try {
    await closeOpenSessions();
    await closeSessions([admin.id, root.id, buyer.id]);
  } finally {
    await stopApp();
  }
});

describe('the trail of the shop', () => {
  it(
    'shows the staff what the automation did and root who saw the buyer, and the buyer their failed login',
    async () => {
      // the buyer mistypes the password once, then pays an order on its page
      expect((await logIn(app, csrf, { email: buyer.email, password: 'not-it' })).statusCode).toBe(
        401,
      );
      const product = await createProduct({ price: 14, stock: 2 });
      const orderId = await placeOrder(app, csrf, buyer, product, 'waiting', 1);
      const sessionId = await openPaymentPage(app, csrf, buyer, orderId);
      const { event } = await payPage(sessionId);
      expect((await deliver(app, event)).statusCode).toBe(200);

      // the admin reads in the system log what the payment webhook did to the order
      const system = await j.get(
        admin,
        `/api/admin/system-log?entityType=order&entityId=${orderId}`,
      );
      expect(system.json().items).toEqual([
        expect.objectContaining({ source: 'payment.webhook', event: 'payment.order_paid' }),
      ]);

      // the admin opens the order and the profile of the buyer with the account log
      expect((await j.get(admin, `/api/orders/${orderId}`)).statusCode).toBe(200);
      const profile = await j.get(admin, `/api/users/${buyer.id}?include=accountLog`);
      expect(profile.json().accountLog).toEqual(
        expect.arrayContaining([expect.objectContaining({ event: 'login.failed_password' })]),
      );

      // root finds who saw the buyer, and where
      const access = await j.get(root, `/api/root/access-log?personId=${buyer.id}`);
      expect(access.json().items).toEqual([
        expect.objectContaining({
          kind: 'card',
          actor: expect.objectContaining({ id: admin.id }),
          items: [
            expect.objectContaining({ place: 'order', id: orderId }),
            expect.objectContaining({ place: 'profile', id: null }),
            expect.objectContaining({ place: 'profile.accountLog', id: null }),
          ],
        }),
      ]);

      // the buyer finds the failed login in the own data
      const own = await j.get(buyer, '/api/users/me/export');
      expect((JSON.parse(own.body) as { accountLog: { event: string }[] }).accountLog).toEqual(
        expect.arrayContaining([expect.objectContaining({ event: 'login.failed_password' })]),
      );
    },
    stripeWait,
  );
});
