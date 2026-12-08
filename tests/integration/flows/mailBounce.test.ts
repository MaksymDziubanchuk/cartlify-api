import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { accessCookie } from '../../helpers/actors.js';
import { startApp, stopApp } from '../../helpers/app.js';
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
import {
  nowSeconds,
  requestOf,
  TEST_ENVIRONMENT,
  WEBHOOK_URL,
} from '../../helpers/newsletterWebhook.js';
import { signOrdersWebhook } from '../../helpers/newsletterWebhookKey.js';
import { placePaidOrder } from '../../helpers/payments.js';

// A mail of a buyer that did not arrive, as its people go it (decision 8 of the final check): the
// buyer paid, the mailbox gave the mail of the payment back for good and the mail provider reported
// it; an admin finds it in the alert, follows its list to the order, reaches the buyer by phone and
// says so: the order forgets the mail, the alert no longer counts it, the admin log keeps the step

let app: FastifyInstance;
let csrf: Csrf;
let admin: TestUser;
let buyer: TestUser;
let product: TestProduct;

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await createUser({ role: 'ADMIN', money: false });
  buyer = await createUser();
  product = await createProduct({ price: 15, stock: 5 });
});

afterAll(async () => {
  try {
    await removeProducts([product]);
    await closeSessions([admin.id, buyer.id]);
  } finally {
    await stopApp();
  }
});

const get = (url: string) =>
  app.inject({ method: 'GET', url, headers: { cookie: accessCookie(admin) } });

type Item = { orderId: number; returnId: number | null; mail: string };

describe('a mail of a buyer that did not arrive', () => {
  it('reaches the admin through the alert, and leaves it once the admin reached the buyer', async () => {
    const { orderId } = await placePaidOrder(app, csrf, buyer, product);

    // the provider reports the bounce of the mail of the payment, with the tags the mail carried
    const reported = await app.inject({
      method: 'POST',
      url: WEBHOOK_URL,
      ...requestOf(
        [
          {
            email: buyer.email,
            timestamp: nowSeconds(),
            event: 'bounce',
            type: 'bounce',
            reason: '550 5.1.1 mailbox unavailable',
            sg_event_id: randomUUID(),
            mail: 'orderPaid',
            orderId: String(orderId),
            environment: TEST_ENVIRONMENT,
          },
        ],
        { signWith: signOrdersWebhook },
      ),
    });
    expect(reported.statusCode).toBe(200);

    // the admin: the alert, its list, the order of the mail
    const alerts = await get('/api/admin/alerts?kinds=buyer_mails_bounced');
    const { list } = alerts.json().alerts[0] as { list: { path: string } };
    const page = await get(`${list.path}?limit=100`);
    const item = (page.json().items as Item[]).find(
      (one) => one.orderId === orderId && one.mail === 'orderPaid',
    );
    expect(item).toMatchObject({ returnId: null, reason: '550 5.1.1 mailbox unavailable' });
    const card = await get(`/api/orders/${item!.orderId}`);
    expect(card.json().bouncedMails).toEqual([expect.objectContaining({ mail: 'orderPaid' })]);

    // the admin called the buyer and says so
    const reached = await app.inject({
      method: 'DELETE',
      url: `/api/orders/${item!.orderId}/bounced-mails`,
      headers: withCsrf(csrf, accessCookie(admin)),
    });
    expect(reached.statusCode).toBe(200);
    expect(reached.json().bouncedMails).toEqual([]);

    const after = await get(`${list.path}?orderId=${orderId}`);
    expect(after.json()).toMatchObject({ items: [], total: 0 });
    const aside = await app.inject({
      method: 'PUT',
      url: `/api/admin/alerts/dismissals/buyer_mails_bounced/order-${orderId}-orderPaid`,
      headers: withCsrf(csrf, accessCookie(admin)),
    });
    // the alert no longer counts the mail: it is no case to put aside
    expect(aside.statusCode).toBe(404);
    const logged = await asAdmin((tx) =>
      tx.adminAuditLog.findMany({
        where: { entityType: 'order', entityId: orderId, event: 'order.mails_reached' },
        select: { actorId: true, meta: true },
      }),
    );
    expect(logged).toEqual([{ actorId: admin.id, meta: expect.anything() }]);
  });
});
