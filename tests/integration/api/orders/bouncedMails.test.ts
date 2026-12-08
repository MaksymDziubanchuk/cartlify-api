import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { accessCookie } from '../../../helpers/actors.js';
import { writeAlertNumbers } from '../../../helpers/alerts.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import {
  closeSessions,
  createProduct,
  createUser,
  removeProducts,
  type TestProduct,
  type TestUser,
} from '../../../helpers/factories.js';
import { watchMail } from '../../../helpers/mail.js';
import {
  nowSeconds,
  requestOf,
  TEST_ENVIRONMENT,
  WEBHOOK_URL,
} from '../../../helpers/newsletterWebhook.js';
import { signOrdersWebhook } from '../../../helpers/newsletterWebhookKey.js';
import { inRoleTx } from '../../../helpers/ownerDb.js';
import { placePaidOrder } from '../../../helpers/payments.js';

// The mails a buyer did not get (decision 8 of the final check): the mail provider took a mail of an
// order or of a statement whose bounce is watched, and the mailbox gave it back for good (a bounce,
// or a drop: the mail did not arrive). Its Event Webhook (the account of the orders signs it with a
// key of its own) brings the tags the mail was sent with: its kind and its order or statement. The
// order or the statement keeps it (the kind, when, the text of the provider, never the address), the
// admins are alerted at once, root when the mail of the shop bounces a lot in an hour. It is
// forgotten when the next mail of the kind reaches the buyer, when the address changes, and when an
// admin reached the buyer another way

let app: FastifyInstance;
let csrf: Csrf;
let admin: TestUser;
let root: TestUser;
let buyer: TestUser;
const products: TestProduct[] = [];

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await createUser({ role: 'ADMIN', money: false });
  root = await createUser({ role: 'ROOT' });
  buyer = await createUser({ name: 'Olena' });
  await writeAlertNumbers(root, { shop_mails_bouncing: { value: 1 } });
});

afterAll(async () => {
  try {
    await removeProducts(products);
    await closeSessions([admin.id, root.id, buyer.id]);
  } finally {
    await stopApp();
  }
});

const get = (url: string, actor: TestUser = admin) =>
  app.inject({ method: 'GET', url, headers: { cookie: accessCookie(actor) } });

const call = (method: 'POST' | 'DELETE' | 'PUT', url: string, actor: TestUser, payload?: object) =>
  app.inject({
    method,
    url,
    headers: withCsrf(csrf, accessCookie(actor)),
    ...(payload ? { payload } : {}),
  });

async function paidOrder(stage: 'paid' | 'shipped' = 'paid') {
  const product = await createProduct({ price: 10, stock: 10 });
  products.push(product);
  return (await placePaidOrder(app, csrf, buyer, product, { quantity: 1, stage })).orderId;
}

type Tags = { mail: string; orderId?: number; returnId?: number };

// an event of the Event Webhook as SendGrid sends it: its own fields, the address and the tags of the
// mail on the same level
function eventOf(name: string, tags: Tags, over: Record<string, unknown> = {}) {
  return {
    email: buyer.email,
    timestamp: nowSeconds(),
    event: name,
    sg_event_id: randomUUID().replaceAll('-', ''),
    sg_message_id: `${randomUUID().replaceAll('-', '').slice(0, 20)}.filter0001.1.0`,
    ...(name === 'bounce'
      ? {
          type: 'bounce',
          status: '5.1.1',
          reason: `550 5.1.1 <${buyer.email}>: Recipient address rejected: User unknown`,
        }
      : {}),
    mail: tags.mail,
    ...(tags.orderId ? { orderId: String(tags.orderId) } : {}),
    ...(tags.returnId ? { returnId: String(tags.returnId) } : {}),
    environment: TEST_ENVIRONMENT,
    ...over,
  };
}

const deliver = (events: unknown[], sign = signOrdersWebhook) =>
  app.inject({ method: 'POST', url: WEBHOOK_URL, ...requestOf(events, { signWith: sign }) });

const bouncedOf = async (orderId: number) => {
  const res = await get(`/api/orders/${orderId}`);
  expect(res.statusCode).toBe(200);
  return res.json().bouncedMails as { mail: string; at: string; reason: string | null }[];
};

describe('the mails a buyer did not get', () => {
  it('keeps a bounce of a mail of an order on the order, without the address, once', async () => {
    const orderId = await paidOrder();
    const bounce = eventOf('bounce', { mail: 'orderPaid', orderId });

    const res = await deliver([bounce]);
    const again = await deliver([bounce]);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ applied: 1 });
    expect(again.statusCode).toBe(200);
    const kept = await bouncedOf(orderId);
    expect(kept).toEqual([
      {
        mail: 'orderPaid',
        at: expect.any(String),
        reason: '550 5.1.1 <address>: Recipient address rejected: User unknown',
      },
    ]);
    expect(JSON.stringify(kept)).not.toContain(buyer.email);
    // the work of the webhook: a line of the system log about the order
    const lines = await asAdmin((tx) =>
      tx.systemLog.findMany({
        where: { entityType: 'order', entityId: orderId, event: 'mail.bounced' },
        select: { source: true },
      }),
    );
    expect(lines).toEqual([{ source: 'mail.webhook' }]);
  });

  it('keeps a mail the provider dropped, and not a complaint nor a mail sent once', async () => {
    const orderId = await paidOrder();

    const res = await deliver([
      eventOf('dropped', { mail: 'orderReceipt', orderId }, { reason: 'Bounced Address' }),
      eventOf('spamreport', { mail: 'orderPaid', orderId }),
      eventOf('bounce', { mail: 'orderShipped', orderId }),
      eventOf('deferred', { mail: 'orderPaid', orderId }),
    ]);

    expect(res.statusCode).toBe(200);
    expect((await bouncedOf(orderId)).map((one) => [one.mail, one.reason])).toEqual([
      ['orderReceipt', 'Bounced Address'],
    ]);
  });

  it('lists each mail apart and alerts every admin at once', async () => {
    const orderId = await paidOrder();
    await deliver([
      eventOf('bounce', { mail: 'orderPaid', orderId }),
      eventOf('bounce', { mail: 'orderReceipt', orderId }),
    ]);

    const list = await get(`/api/orders/bounced-mails?orderId=${orderId}`);
    const alert = await get('/api/admin/alerts?kinds=buyer_mails_bounced');
    const aside = await call(
      'PUT',
      `/api/admin/alerts/dismissals/buyer_mails_bounced/order-${orderId}-orderReceipt`,
      admin,
    );

    expect(list.statusCode).toBe(200);
    expect(list.json()).toMatchObject({
      total: 2,
      items: [
        { orderId, returnId: null, mail: 'orderPaid', at: expect.any(String) },
        { orderId, returnId: null, mail: 'orderReceipt', at: expect.any(String) },
      ],
    });
    expect(alert.json().alerts).toEqual([
      expect.objectContaining({
        kind: 'buyer_mails_bounced',
        threshold: null,
        list: { path: '/api/orders/bounced-mails', query: {} },
      }),
    ]);
    expect(alert.json().alerts[0].count).toBeGreaterThanOrEqual(2);
    expect(aside.statusCode).toBe(200);
    expect((await get(`/api/orders/bounced-mails?orderId=${orderId}`, buyer)).statusCode).toBe(403);
  });

  it('forgets a bounce once the next mail of its kind reached the buyer', async () => {
    const orderId = await paidOrder();
    await deliver([
      eventOf('bounce', { mail: 'orderPaid', orderId }, { timestamp: nowSeconds(-60) }),
    ]);
    await deliver([eventOf('bounce', { mail: 'orderReceipt', orderId })]);

    const res = await deliver([eventOf('delivered', { mail: 'orderPaid', orderId })]);

    expect(res.statusCode).toBe(200);
    expect((await bouncedOf(orderId)).map((one) => one.mail)).toEqual(['orderReceipt']);
  });

  // the provider keeps no order between its batches and sends a batch again (item 9 of the last
  // round of the logic): a bounce older than a mail of its kind that reached the buyer, or than the
  // admin reaching the buyer another way, is no news; a bounce after the delivery is
  it('writes no bounce older than a mail of its kind that reached the buyer, nor one the admin settled, told again', async () => {
    const orderId = await paidOrder();
    await deliver([
      eventOf('delivered', { mail: 'orderPaid', orderId }, { timestamp: nowSeconds(-120) }),
    ]);

    await deliver([
      eventOf('bounce', { mail: 'orderPaid', orderId }, { timestamp: nowSeconds(-300) }),
    ]);
    const older = await bouncedOf(orderId);
    const later = eventOf('bounce', { mail: 'orderPaid', orderId }, { timestamp: nowSeconds(-60) });
    await deliver([later]);
    const afterDelivery = (await bouncedOf(orderId)).map((one) => one.mail);
    expect((await call('DELETE', `/api/orders/${orderId}/bounced-mails`, admin)).statusCode).toBe(
      200,
    );
    const again = await deliver([later]);

    expect(older).toEqual([]);
    expect(afterDelivery).toEqual(['orderPaid']);
    expect(again.statusCode).toBe(200);
    expect(await bouncedOf(orderId)).toEqual([]);
  });

  it('keeps a bounce of a mail of a statement on the statement', async () => {
    const orderId = await paidOrder('shipped');
    const items = await asAdmin((tx) =>
      tx.orderItem.findMany({ where: { orderId }, select: { id: true } }),
    );
    const mails = watchMail();
    const made = await call('POST', '/api/returns', admin, {
      orderId,
      items: [{ orderItemId: items[0]!.id, quantity: 1 }],
      basis: 'other',
      reason: 'defect',
    });
    expect(made.statusCode).toBe(201);
    const returnId = made.json().id as number;
    // the mail carries its kind and its statement, which come back with its events
    const sent = mails.find((mail) => mail.to.includes(buyer.email));
    expect(sent?.tags).toEqual({
      mail: 'returnByShop',
      returnId: String(returnId),
      environment: TEST_ENVIRONMENT,
    });

    await deliver([eventOf('bounce', { mail: 'returnByShop', returnId })]);

    const card = await get(`/api/returns/${returnId}`);
    expect(card.json().bouncedMails).toEqual([
      { mail: 'returnByShop', at: expect.any(String), reason: expect.any(String) },
    ]);
    expect(await bouncedOf(orderId)).toEqual([]);
    const list = await get(`/api/orders/bounced-mails?orderId=${orderId}`);
    expect(list.json().items).toEqual([
      expect.objectContaining({ orderId, returnId, mail: 'returnByShop' }),
    ]);
  });

  it('forgets the bounces of an order and of its statements when an admin reached the buyer another way', async () => {
    const orderId = await paidOrder();
    await deliver([eventOf('bounce', { mail: 'orderPaid', orderId })]);

    const refused = await call('DELETE', `/api/orders/${orderId}/bounced-mails`, buyer);
    const res = await call('DELETE', `/api/orders/${orderId}/bounced-mails`, admin);

    expect(refused.statusCode).toBe(403);
    expect(res.statusCode).toBe(200);
    expect(res.json().bouncedMails).toEqual([]);
    expect(await bouncedOf(orderId)).toEqual([]);
    const logged = await asAdmin((tx) =>
      tx.adminAuditLog.findMany({
        where: { entityType: 'order', entityId: orderId, event: 'order.mails_reached' },
        select: { actorId: true },
      }),
    );
    expect(logged).toEqual([{ actorId: admin.id }]);
  });

  it('forgets the bounces of the orders of an account whose email changed', async () => {
    const orderId = await paidOrder();
    await deliver([eventOf('bounce', { mail: 'orderPaid', orderId })]);

    await inRoleTx(
      'cartlify_owner',
      (db) =>
        db.rows(
          'select cartlify.returns_follow_email($1, $2, $3)',
          buyer.id,
          buyer.email,
          buyer.email,
        ),
      { commit: true },
    );

    expect(await bouncedOf(orderId)).toEqual([]);
  });

  it('takes the events signed by the account of the newsletters too, and tells root of a mail of the shop that bounces', async () => {
    const orderId = await paidOrder();
    const { signNewsletterWebhook } = await import('../../../helpers/newsletterWebhookKey.js');

    const res = await deliver(
      [eventOf('bounce', { mail: 'orderPaid', orderId })],
      signNewsletterWebhook,
    );
    const alert = await get('/api/admin/alerts?kinds=shop_mails_bouncing', root);

    expect(res.json()).toMatchObject({ applied: 1 });
    expect(alert.json().alerts).toEqual([
      expect.objectContaining({ kind: 'shop_mails_bouncing', count: 1, threshold: 1 }),
    ]);
  });
});
