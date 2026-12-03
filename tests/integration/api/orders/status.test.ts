import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';

import env from '@config/env.js';
import { shopSettings } from '@config/shopSettings.js';
import { withdrawalLinkOf } from '@helpers/withdrawalCode.js';

import { accessCookie } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import {
  closeSessions,
  createProduct,
  createUser,
  type TestProduct,
  type TestUser,
} from '../../../helpers/factories.js';
import { takeLogs } from '../../../helpers/logs.js';
import { refuseMail, watchMail, type SentMail } from '../../../helpers/mail.js';
import {
  addShipment,
  deliveryAnswer,
  deliveryBody,
  holdForReview,
  orderRowOf,
  placeOrder,
  placeUnconfirmedOrder,
  releaseReview,
  seenStatusOf,
  shippingCostOf,
  shippingLinesOf,
  warnOfFraud,
} from '../../../helpers/orders.js';
import { whileLocked } from '../../../helpers/variants.js';

// PATCH /api/orders/:orderId/status: an admin moves a paid order along its delivery, paid to
// shipped to delivered, and one step back. Shipping a manual order records the send (who carries it,
// the number, the link, what the shop pays: a line of the money journal, the one source of the
// costs of the delivery); a pickup is shipped when it is ready to be collected. An order something
// holds (a dispute, a refund by hand, a warning or a review of the provider) is not sent. Every step
// mails the buyer unless the account is deleted. A cancel returns money and stock, it is a route of
// its own

let app: FastifyInstance;
let csrf: Csrf;
let admin: TestUser;
let root: TestUser;
const userIds: number[] = [];
// an order keeps its product, so these products stay; the test database goes after the run
const products: TestProduct[] = [];

const newUser = async (opts: Parameters<typeof createUser>[0] = {}) => {
  const user = await createUser(opts);
  userIds.push(user.id);
  return user;
};

const newProduct = async () => {
  const product = await createProduct({ price: 10, stock: 5 });
  products.push(product);
  return product;
};

const { address: _address, ...person } = deliveryBody;
const pickupBody = { ...person, method: 'pickup' };

// the step from the status the page shows now, unless the test gives the one an older page saw
const setStatus = async (
  actor: TestUser,
  orderId: number | string,
  status: string,
  extra: Record<string, unknown> = {},
) =>
  app.inject({
    method: 'PATCH',
    url: `/api/orders/${orderId}/status`,
    headers: withCsrf(csrf, accessCookie(actor)),
    payload: { status, ...extra, from: extra.from ?? (await seenStatusOf(orderId)) },
  });

const paidOrder = async (buyer?: TestUser, delivery: Record<string, unknown> = deliveryBody) =>
  placeOrder(app, csrf, buyer ?? (await newUser()), await newProduct(), 'paid', 1, delivery);

// an order that is shipped, by the route, with a send as the admin gives it
const shippedOrder = async (
  shipment: Record<string, unknown> = {},
  buyer?: TestUser,
  delivery: Record<string, unknown> = deliveryBody,
) => {
  const orderId = await paidOrder(buyer, delivery);
  const res = await setStatus(
    admin,
    orderId,
    'shipped',
    delivery.method === 'pickup' ? {} : { shipments: [shipment] },
  );
  expect(res.statusCode).toBe(200);
  return orderId;
};

const shipmentsOf = (orderId: number) =>
  asAdmin((tx) => tx.orderShipment.findMany({ where: { orderId }, orderBy: { id: 'asc' } }));

// each step of the status writes a line to the admin log
const statusLinesOf = (orderId: number) =>
  asAdmin((tx) =>
    tx.adminAuditLog.findMany({
      where: { entityType: 'order', entityId: orderId, action: 'ORDER_STATUS_CHANGE' },
      orderBy: { id: 'asc' },
      select: { actorId: true, actorRole: true, meta: true },
    }),
  );

// the messages the log gets when a mail of a step cannot be sent; no line at all means no mail was tried
const MAIL_FAILED = {
  shipped: 'order shipped mail was not sent',
  delivered: 'order delivered mail was not sent',
  pickupReady: 'order pickup ready mail was not sent',
  detailsChanged: 'order details changed mail was not sent',
  deliveryCorrected: 'order delivery corrected mail was not sent',
} as const;

const expectNoMailTried = (mails: SentMail[]) => {
  expect(mails).toEqual([]);
  for (const message of Object.values(MAIL_FAILED)) expect(takeLogs({ msg: message })).toEqual([]);
};

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await newUser({ role: 'ADMIN' });
  root = await newUser({ role: 'ROOT' });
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

describe('PATCH /api/orders/:orderId/status: the steps on', () => {
  it('ships a paid order and answers with where it goes and the send', async () => {
    const orderId = await paidOrder();

    const res = await setStatus(admin, orderId, 'shipped', {
      shipments: [
        {
          carrier: 'DHL Express',
          trackingNumber: 'JD0146000123',
          trackingUrl: 'https://track.example.com/JD0146000123',
          cost: 7.5,
        },
      ],
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      id: orderId,
      status: 'shipped',
      delivery: {
        ...deliveryAnswer,
        shipments: [
          {
            carrier: 'DHL Express',
            trackingNumber: 'JD0146000123',
            trackingUrl: 'https://track.example.com/JD0146000123',
          },
        ],
      },
      shipments: [
        {
          carrier: 'DHL Express',
          trackingNumber: 'JD0146000123',
          cost: 7.5,
          expense: true,
          rolledBackAt: null,
        },
      ],
    });
    expect(res.json()).not.toHaveProperty('paymentId');
    expect(res.json()).not.toHaveProperty('paymentProvider');
    expect((await orderRowOf(orderId)).status).toBe('shipped');
    expect(await shipmentsOf(orderId)).toEqual([
      expect.objectContaining({
        carrier: 'DHL Express',
        trackingNumber: 'JD0146000123',
        expense: true,
      }),
    ]);
  });

  // the money journal is the one source of what the shop pays the carrier
  it('writes the cost of the send as a line of the money journal in the name of the admin', async () => {
    const orderId = await paidOrder();

    const res = await setStatus(admin, orderId, 'shipped', {
      shipments: [{ carrier: 'DHL', cost: 7.5 }],
    });

    expect(res.statusCode).toBe(200);
    const shipmentId = res.json().shipments[0].id as number;
    expect(await shippingLinesOf(shipmentId)).toEqual([
      expect.objectContaining({
        event: 'money.shipping_cost',
        amount: -7.5,
        coversId: null,
        orderId,
        actorId: admin.id,
        actorRole: 'ADMIN',
      }),
    ]);
  });

  it('ships a manual order with nothing said about the send, and records an empty one for the cost', async () => {
    const orderId = await paidOrder();

    const res = await setStatus(admin, orderId, 'shipped');

    expect(res.statusCode).toBe(200);
    expect(res.json().delivery.shipments).toEqual([
      { state: 'sent', carrier: null, trackingNumber: null, trackingUrl: null },
    ]);
    expect(res.json().shipments).toEqual([
      expect.objectContaining({ carrier: null, trackingNumber: null, cost: null, expense: true }),
    ]);
    expect(await shippingLinesOf(res.json().shipments[0].id)).toEqual([]);
  });

  // the journal has no line of 0: a cost of nothing and a cost not written yet are the same
  it('takes a send with the cost of zero, which writes no line, and one with only a carrier', async () => {
    const free = await paidOrder();
    const named = await paidOrder();

    const zero = await setStatus(admin, free, 'shipped', { shipments: [{ cost: 0 }] });
    const carrier = await setStatus(admin, named, 'shipped', {
      shipments: [{ carrier: 'Local post' }],
    });

    expect(zero.statusCode).toBe(200);
    expect(zero.json().shipments[0]).toMatchObject({ cost: null, carrier: null });
    expect(await shippingLinesOf(zero.json().shipments[0].id)).toEqual([]);
    expect(carrier.json().shipments[0]).toMatchObject({ cost: null, carrier: 'Local post' });
  });

  it('marks a shipped order delivered', async () => {
    const orderId = await shippedOrder();

    const res = await setStatus(admin, orderId, 'delivered');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'delivered' });
  });

  it('lets root move an order as well', async () => {
    const orderId = await paidOrder();

    const res = await setStatus(root, orderId, 'shipped');

    expect(res.statusCode).toBe(200);
  });

  it('refuses a cancel here and keeps the order paid', async () => {
    const orderId = await paidOrder();

    const res = await setStatus(admin, orderId, 'cancelled');

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    expect((await orderRowOf(orderId)).status).toBe('paid');
  });

  it.each(['pending', 'waiting', 'unconfirmed'])(
    'refuses the status %s, an admin does not set it',
    async (status) => {
      const orderId = await paidOrder();

      const res = await setStatus(admin, orderId, status);

      expect(res.statusCode).toBe(400);
      expect((await orderRowOf(orderId)).status).toBe('paid');
    },
  );

  // the order is there, its state does not allow the step: the answer must not say "not found"
  it.each([
    ['an order waiting for its payment', 'waiting'],
    ['an unconfirmed order', 'unconfirmed'],
    ['the cart', 'cart'],
  ] as const)('refuses to ship %s as a conflict', async (_case, stage) => {
    const user = await newUser();
    const orderId =
      stage === 'unconfirmed'
        ? await placeUnconfirmedOrder(app, csrf, user, await newProduct())
        : await placeOrder(app, csrf, user, await newProduct(), stage);
    const before = (await orderRowOf(orderId)).status;

    const res = await setStatus(admin, orderId, 'shipped');

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      errorCode: 'ORDER_STATUS_TRANSITION_INVALID',
      details: { status: before, requested: 'shipped' },
    });
    expect((await orderRowOf(orderId)).status).toBe(before);
    expect(await shipmentsOf(orderId)).toEqual([]);
  });

  // the steps go one by one: a paid order is delivered after it is shipped
  it('refuses to deliver a paid order that was not shipped', async () => {
    const orderId = await paidOrder();

    const res = await setStatus(admin, orderId, 'delivered');

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      errorCode: 'ORDER_STATUS_TRANSITION_INVALID',
      details: { status: 'paid', requested: 'delivered' },
    });
    expect((await orderRowOf(orderId)).status).toBe('paid');
  });

  it.each([
    ['ship an order shipped already', 'shipped', 'shipped'],
    ['mark a paid order paid', 'paid', 'paid'],
    ['move a delivered order to paid', 'delivered', 'paid'],
    ['deliver an order delivered already', 'delivered', 'delivered'],
  ] as const)('refuses to %s', async (_case, stage, requested) => {
    const orderId = await shippedOrder();
    if (stage === 'delivered') await setStatus(admin, orderId, 'delivered');
    if (stage === 'paid') await setStatus(admin, orderId, 'paid', { keepShippingCost: false });

    const res = await setStatus(
      admin,
      orderId,
      requested,
      requested === 'paid' ? { keepShippingCost: false } : {},
    );

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      errorCode: 'ORDER_STATUS_TRANSITION_INVALID',
      details: { status: stage, requested },
    });
  });

  it('answers 404 for an order that does not exist', async () => {
    const res = await setStatus(admin, 2_000_000_000, 'shipped');

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ errorCode: 'ORDER_NOT_FOUND' });
  });

  it('refuses a user, also the owner of the order', async () => {
    const owner = await newUser();
    const orderId = await paidOrder(owner);

    const res = await setStatus(owner, orderId, 'shipped');

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ errorCode: 'INSUFFICIENT_ROLE' });
    expect((await orderRowOf(orderId)).status).toBe('paid');
  });

  it('shows the buyer the send on its way without the cost, and an admin the cost', async () => {
    const owner = await newUser();
    const orderId = await shippedOrder({ carrier: 'DHL', trackingNumber: 'A1', cost: 7.5 }, owner);

    const asBuyer = await app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}`,
      headers: { cookie: accessCookie(owner) },
    });
    const asAdminRes = await app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}`,
      headers: { cookie: accessCookie(admin) },
    });

    expect(asBuyer.json().delivery.shipments).toEqual([
      { state: 'sent', carrier: 'DHL', trackingNumber: 'A1', trackingUrl: null },
    ]);
    expect(asBuyer.json()).not.toHaveProperty('shipments');
    // what the send cost the shop is for the admin only
    expect(JSON.stringify(asBuyer.json())).not.toContain('"cost"');
    expect(asAdminRes.json().shipments[0]).toMatchObject({ carrier: 'DHL', cost: 7.5 });
  });
});

describe('PATCH /api/orders/:orderId/status: the send of the shipped step', () => {
  it.each([
    ['a number without a carrier', { trackingNumber: 'A1' }, 'SHIPMENT_CARRIER_REQUIRED'],
    [
      'a link without a carrier',
      { trackingUrl: 'https://track.example.com/1' },
      'SHIPMENT_CARRIER_REQUIRED',
    ],
    ['a carrier of only spaces', { carrier: '   ' }, 'SHIPMENT_CARRIER_INVALID'],
    [
      'a number of only spaces',
      { carrier: 'DHL', trackingNumber: '   ' },
      'SHIPMENT_NUMBER_INVALID',
    ],
  ])('refuses %s and ships nothing', async (_case, shipment, errorCode) => {
    const orderId = await paidOrder();

    const res = await setStatus(admin, orderId, 'shipped', { shipments: [shipment] });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode });
    expect((await orderRowOf(orderId)).status).toBe('paid');
    expect(await shipmentsOf(orderId)).toEqual([]);
  });

  it.each([
    [
      'a link that is not https',
      { carrier: 'DHL', trackingNumber: '1', trackingUrl: 'http://track.example.com/1' },
    ],
    [
      'a link with a space',
      { carrier: 'DHL', trackingNumber: '1', trackingUrl: 'https://track.example.com/a b' },
    ],
    ['a carrier of 101 characters', { carrier: 'x'.repeat(101) }],
    ['a number of 101 characters', { carrier: 'DHL', trackingNumber: 'x'.repeat(101) }],
    [
      'a link of 501 characters',
      {
        carrier: 'DHL',
        trackingNumber: '1',
        trackingUrl: `https://a.example.com/${'x'.repeat(480)}`,
      },
    ],
    ['a cost below zero', { cost: -1 }],
    ['a cost of a fraction of a cent', { cost: 1.005 }],
    ['a cost over the most the database holds', { cost: 100_000_000 }],
  ])('refuses %s by the request schema', async (_case, shipment) => {
    const orderId = await paidOrder();

    const res = await setStatus(admin, orderId, 'shipped', { shipments: [shipment] });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' });
  });

  it('cuts the spaces around the carrier, the number and the link', async () => {
    const orderId = await paidOrder();

    const res = await setStatus(admin, orderId, 'shipped', {
      shipments: [
        {
          carrier: ' DHL ',
          trackingNumber: ' A1 ',
          trackingUrl: 'https://track.example.com/1',
        },
      ],
    });

    expect(res.json().shipments[0]).toMatchObject({ carrier: 'DHL', trackingNumber: 'A1' });
  });

  it('refuses a send with any step but shipped', async () => {
    const orderId = await shippedOrder();

    const res = await setStatus(admin, orderId, 'delivered', { shipments: [{ carrier: 'DHL' }] });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'SHIPMENT_NOT_ALLOWED' });
    expect((await orderRowOf(orderId)).status).toBe('shipped');
  });

  it('refuses a send for a pickup, which has no carrier', async () => {
    const orderId = await paidOrder(undefined, pickupBody);

    const res = await setStatus(admin, orderId, 'shipped', { shipments: [{ carrier: 'DHL' }] });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'SHIPMENT_NOT_ALLOWED' });
    expect((await orderRowOf(orderId)).status).toBe('paid');
  });

  it('ships a pickup as ready to be collected, with no send recorded', async () => {
    const orderId = await paidOrder(undefined, pickupBody);

    const res = await setStatus(admin, orderId, 'shipped');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: 'shipped',
      delivery: { method: 'pickup', shipments: [] },
    });
    expect(res.json().shipments).toEqual([]);
    expect(await shipmentsOf(orderId)).toEqual([]);
  });

  it('writes the step with its send to the admin log in the name of the admin', async () => {
    const orderId = await paidOrder();

    await setStatus(admin, orderId, 'shipped', {
      shipments: [{ carrier: 'DHL', trackingNumber: 'A1', cost: 5 }],
    });
    await setStatus(admin, orderId, 'delivered');

    const lines = await statusLinesOf(orderId);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ actorId: admin.id, actorRole: 'ADMIN' });
    expect(lines[0]!.meta).toEqual([
      { field: 'status', old: 'paid', new: 'shipped' },
      {
        field: 'shipment',
        old: null,
        new: expect.objectContaining({ carrier: 'DHL', trackingNumber: 'A1', cost: 5 }),
      },
    ]);
    expect(lines[1]!.meta).toEqual([{ field: 'status', old: 'shipped', new: 'delivered' }]);
  });
});

describe('PATCH /api/orders/:orderId/status: a step back', () => {
  it('moves a shipped manual order back to paid, keeping the cost of the send as owed', async () => {
    const orderId = await shippedOrder({ carrier: 'DHL', trackingNumber: 'A1', cost: 7 });

    const res = await setStatus(admin, orderId, 'paid', { keepShippingCost: true });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'paid', delivery: { shipments: [] } });
    const [send] = await shipmentsOf(orderId);
    expect(send).toMatchObject({ carrier: 'DHL', trackingNumber: 'A1', expense: true });
    expect(send!.rolledBackAt).not.toBeNull();
    // the line of the cost stays as it was
    expect(await shippingCostOf(send!.id)).toBe(7);
    expect(await shippingLinesOf(send!.id)).toHaveLength(1);
  });

  // the row of the send stays, it cost the shop nothing: the journal corrects the cost to 0 with a
  // line of its own (the first line stays, a past period does not change), and the admin log keeps
  // the cost it had
  it('moves it back making the send cost nothing, when the shipping was a mistake', async () => {
    const orderId = await shippedOrder({ carrier: 'DHL', cost: 7 });

    const res = await setStatus(admin, orderId, 'paid', { keepShippingCost: false });

    expect(res.statusCode).toBe(200);
    const [send] = await shipmentsOf(orderId);
    expect(send).toMatchObject({ expense: false });
    expect(send!.rolledBackAt).not.toBeNull();
    expect(await shippingCostOf(send!.id)).toBe(0);
    const lines = await shippingLinesOf(send!.id);
    expect(lines.map((l) => [l.event, l.amount, l.coversId])).toEqual([
      ['money.shipping_cost', -7, null],
      ['money.correction', 7, lines[0]!.id],
    ]);
    expect(lines[1]).toMatchObject({ actorId: admin.id, actorRole: 'ADMIN' });
    expect(res.json().shipments[0]).toMatchObject({ cost: 0, expense: false });
    const [line] = await asAdmin((tx) =>
      tx.adminAuditLog.findMany({
        where: { entityType: 'order', entityId: orderId, event: 'order.ship_back' },
      }),
    );
    expect(line!.meta).toEqual(expect.arrayContaining([{ field: 'shippingCost', old: 7, new: 0 }]));
  });

  it('writes no line moving back a send whose cost was never written', async () => {
    const orderId = await shippedOrder({ carrier: 'DHL' });

    const res = await setStatus(admin, orderId, 'paid', { keepShippingCost: false });

    expect(res.statusCode).toBe(200);
    const [send] = await shipmentsOf(orderId);
    expect(await shippingLinesOf(send!.id)).toEqual([]);
  });

  it('asks which of them it is for a manual order', async () => {
    const orderId = await shippedOrder();

    const res = await setStatus(admin, orderId, 'paid');

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'KEEP_SHIPPING_COST_REQUIRED' });
    expect((await orderRowOf(orderId)).status).toBe('shipped');
  });

  it('asks nothing for a pickup, and takes no choice for it', async () => {
    const orderId = await shippedOrder({}, undefined, pickupBody);

    const refused = await setStatus(admin, orderId, 'paid', { keepShippingCost: true });
    const res = await setStatus(admin, orderId, 'paid');

    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({ errorCode: 'KEEP_SHIPPING_COST_NOT_ALLOWED' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'paid' });
  });

  it('takes the choice with the step back only', async () => {
    const orderId = await paidOrder();

    const res = await setStatus(admin, orderId, 'shipped', { keepShippingCost: true });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'KEEP_SHIPPING_COST_NOT_ALLOWED' });
  });

  it('records a new send when an order is shipped again, and keeps the first as history', async () => {
    const orderId = await shippedOrder({ carrier: 'DHL', cost: 7 });
    await setStatus(admin, orderId, 'paid', { keepShippingCost: true });

    const res = await setStatus(admin, orderId, 'shipped', {
      shipments: [{ carrier: 'UPS', cost: 9 }],
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().shipments.map((s: { carrier: string }) => s.carrier)).toEqual(['UPS', 'DHL']);
    expect(res.json().delivery.shipments[0]).toMatchObject({ carrier: 'UPS' });
    const sends = await shipmentsOf(orderId);
    expect(sends.map((s) => s.rolledBackAt === null)).toEqual([false, true]);
    // each send has the lines of its own cost
    expect(await shippingCostOf(sends[0]!.id)).toBe(7);
    expect(await shippingCostOf(sends[1]!.id)).toBe(9);
    expect(res.json().shipments.map((s: { cost: number }) => s.cost)).toEqual([9, 7]);
  });

  it('moves a delivered order back to shipped, the send stays as it was', async () => {
    const orderId = await shippedOrder({ carrier: 'DHL', trackingNumber: 'A1', cost: 7 });
    await setStatus(admin, orderId, 'delivered');

    const res = await setStatus(admin, orderId, 'shipped');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: 'shipped',
      delivery: { shipments: [{ carrier: 'DHL' }] },
    });
    const sends = await shipmentsOf(orderId);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.rolledBackAt).toBeNull();
  });

  it('writes a step back to the admin log with the send it took back', async () => {
    const orderId = await shippedOrder({ carrier: 'DHL', trackingNumber: 'A1', cost: 7 });

    await setStatus(admin, orderId, 'paid', { keepShippingCost: false });

    const lines = await statusLinesOf(orderId);
    expect(lines[lines.length - 1]!.meta).toEqual([
      { field: 'status', old: 'shipped', new: 'paid' },
      {
        field: 'shipment',
        old: expect.objectContaining({ carrier: 'DHL', trackingNumber: 'A1', cost: 7 }),
        new: null,
      },
      { field: 'shippingCost', old: 7, new: 0 },
      { field: 'shippingCostKept', old: null, new: false },
    ]);
  });

  it('writes a delivered order moved back to the admin log', async () => {
    const orderId = await shippedOrder();
    await setStatus(admin, orderId, 'delivered');

    await setStatus(admin, orderId, 'shipped');

    const lines = await statusLinesOf(orderId);
    expect(lines[lines.length - 1]!.meta).toEqual([
      { field: 'status', old: 'delivered', new: 'shipped' },
    ]);
  });
});

describe('PATCH /api/orders/:orderId/status: the mails of the steps', () => {
  it('mails the buyer that the order is shipped, where, to whom and how to follow it', async () => {
    const buyer = await newUser({ name: 'Anna' });
    const orderId = await paidOrder(buyer);
    const mails = watchMail();

    await setStatus(admin, orderId, 'shipped', {
      shipments: [
        {
          carrier: 'DHL',
          trackingNumber: 'JD0146',
          trackingUrl: 'https://track.example.com/JD0146',
        },
      ],
    });

    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: [buyer.email], accepted: true });
    expect(mails[0]!.subject).toBe(`Cartlify — Order #${orderId} is shipped`);
    expect(mails[0]!.text).toContain('Shipping to: Test street 1, 01001 Kyiv, UA');
    expect(mails[0]!.text).toContain('Recipient: Anna Koval, +380501234567');
    expect(mails[0]!.text).toContain('Carrier: DHL');
    expect(mails[0]!.text).toContain('Tracking number: JD0146');
    expect(mails[0]!.text).toContain('https://track.example.com/JD0146');
    expect(mails[0]!.text).toContain(`https://shop.example.com/orders/${orderId}`);
    expect(mails[0]!.html).toContain('Hi Anna,');
    // the buyer may withdraw: the link of the page of withdrawal carries the code of the order
    expect(mails[0]!.text).toContain('after you receive the goods. Withdraw here:');
    expect(mails[0]!.text).toContain(`Withdraw here:\n${withdrawalLinkOf(orderId)}`);
    expect(mails[0]!.html).toContain(`href="${withdrawalLinkOf(orderId)}"`);
  });

  // the language of the buyer's account (mailLocaleOf), the offer to withdraw included
  it("mails the step in the language of the buyer's account", async () => {
    const buyer = await newUser({ name: 'Ana', locale: 'es' });
    const orderId = await paidOrder(buyer);
    const mails = watchMail();

    await setStatus(admin, orderId, 'shipped');

    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toBe(`Cartlify — Pedido #${orderId} enviado`);
    expect(mails[0]!.html).toContain('Hola, Ana:');
    expect(mails[0]!.text).toContain(`Desiste aquí:\n${withdrawalLinkOf(orderId)}`);
  });

  // some carriers give only a link: the buyer gets the carrier and the link, and no empty number
  it('ships with a carrier and a link but no number, and mails the link', async () => {
    const orderId = await paidOrder();
    const mails = watchMail();

    const res = await setStatus(admin, orderId, 'shipped', {
      shipments: [{ carrier: 'DHL', trackingUrl: 'https://track.example.com/JD0146' }],
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().delivery.shipments).toEqual([
      {
        state: 'sent',
        carrier: 'DHL',
        trackingNumber: null,
        trackingUrl: 'https://track.example.com/JD0146',
      },
    ]);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.text).toContain('Carrier: DHL');
    expect(mails[0]!.text).toContain('Follow your parcel: https://track.example.com/JD0146');
    expect(mails[0]!.text).not.toContain('Tracking number');
    expect(mails[0]!.html).toContain('href="https://track.example.com/JD0146"');
    expect(mails[0]!.html).not.toContain('Tracking number');
  });

  it('says only that the order is shipped when nothing is said about the send', async () => {
    const orderId = await paidOrder();
    const mails = watchMail();

    await setStatus(admin, orderId, 'shipped');

    expect(mails[0]!.text).not.toContain('Carrier');
    expect(mails[0]!.text).not.toContain('Tracking number');
  });

  it('mails the buyer of a pickup that the order is ready, and where to collect it', async () => {
    const buyer = await newUser({ name: 'Anna' });
    const orderId = await paidOrder(buyer, pickupBody);
    const mails = watchMail();

    await setStatus(admin, orderId, 'shipped');

    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toBe(`Cartlify — Order #${orderId} is ready for pickup`);
    expect(mails[0]!.text).toContain('Test shop, Main street 1, Kyiv, Mon-Fri 10:00-18:00');
    expect(mails[0]!.text).toContain(`https://shop.example.com/orders/${orderId}`);
  });

  // the address as root wrote it, the days of the hours in the language of the buyer
  it("names the days of the pickup hours in the language of the buyer's account", async () => {
    const buyer = await newUser({ name: 'Ana', locale: 'es' });
    const orderId = await paidOrder(buyer, pickupBody);
    const mails = watchMail();

    await setStatus(admin, orderId, 'shipped');

    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toBe(`Cartlify — El pedido #${orderId} está listo para recoger`);
    expect(mails[0]!.text).toContain('Test shop, Main street 1, Kyiv, lun-vie 10:00-18:00');
  });

  it('mails the buyer that the order is delivered, where and to whom', async () => {
    const buyer = await newUser({ name: 'Anna' });
    const orderId = await shippedOrder({}, buyer);
    const mails = watchMail();

    await setStatus(admin, orderId, 'delivered');

    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: [buyer.email], accepted: true });
    expect(mails[0]!.subject).toBe(`Cartlify — Order #${orderId} is delivered`);
    expect(mails[0]!.text).toContain('Delivered to: Test street 1, 01001 Kyiv, UA');
    expect(mails[0]!.text).toContain('Recipient: Anna Koval, +380501234567');
    expect(mails[0]!.html).toContain('Hi Anna,');
    // the last day of the period of the contract (14 days, no grace) in the zone of the shop, and
    // the link with the code
    const [order] = await asAdmin((tx) =>
      tx.order.findMany({ where: { id: orderId }, select: { deliveredAt: true } }),
    );
    const lastDay = new Date(
      `${new Intl.DateTimeFormat('en-CA', { timeZone: env.SHOP_TIME_ZONE }).format(order!.deliveredAt!)}T12:00:00Z`,
    );
    lastDay.setUTCDate(lastDay.getUTCDate() + 14);
    expect(mails[0]!.text).toContain(
      `You may withdraw from the contract without giving a reason until ${new Intl.DateTimeFormat(
        'en-GB',
        { dateStyle: 'long', timeZone: 'UTC' },
      ).format(lastDay)}. Withdraw here:`,
    );
    expect(mails[0]!.text).toContain(`Withdraw here:\n${withdrawalLinkOf(orderId)}`);
  });

  // the carrier delivered it before the admin marked it: the period counts from the moment given
  it('keeps the moment of the delivery the admin gives, and refuses one of the future (400) or with another step (400)', async () => {
    const orderId = await shippedOrder();
    const sent = await asAdmin((tx) =>
      tx.orderShipment.findFirstOrThrow({ where: { orderId }, select: { shippedAt: true } }),
    );
    // the moment of the send itself: the earliest the delivery can be, and surely not of the future
    const moment = sent.shippedAt!.toISOString();

    const future = await setStatus(admin, orderId, 'delivered', {
      deliveredAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const otherStep = await setStatus(admin, orderId, 'paid', {
      keepShippingCost: true,
      deliveredAt: moment,
    });
    const res = await setStatus(admin, orderId, 'delivered', { deliveredAt: moment });

    expect(future.statusCode).toBe(400);
    expect(future.json()).toMatchObject({ errorCode: 'ORDER_DELIVERED_AT_INVALID' });
    expect(otherStep.statusCode).toBe(400);
    expect(otherStep.json()).toMatchObject({ errorCode: 'DELIVERED_AT_NOT_ALLOWED' });
    expect(res.statusCode).toBe(200);
    expect(res.json().deliveredAt).toBe(moment);
  });

  it('mails the buyer of a pickup that the order is collected', async () => {
    const orderId = await shippedOrder({}, undefined, pickupBody);
    const mails = watchMail();

    await setStatus(admin, orderId, 'delivered');

    expect(mails[0]!.subject).toBe(`Cartlify — Order #${orderId} is collected`);
    expect(mails[0]!.text).toContain(
      'Collected at: Test shop, Main street 1, Kyiv, Mon-Fri 10:00-18:00',
    );
  });

  it('mails the buyer that the details of the order were changed when it goes back to paid, with no reason', async () => {
    const orderId = await shippedOrder({ carrier: 'DHL', trackingNumber: 'A1' });
    const mails = watchMail();

    await setStatus(admin, orderId, 'paid', { keepShippingCost: true });

    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toBe(`Cartlify — The details of order #${orderId} changed`);
    expect(mails[0]!.text).toContain(
      `Questions? Write to us in the chat on our site or to ${shopSettings().emailReplyTo}.`,
    );
    // the admin explains in the chat: nothing of the send is in the mail
    expect(mails[0]!.text).not.toContain('DHL');
    expect(mails[0]!.text).not.toContain('A1');
  });

  it('mails the buyer to ignore the last mail when a delivered order goes back to shipped', async () => {
    const orderId = await shippedOrder();
    await setStatus(admin, orderId, 'delivered');
    const mails = watchMail();

    await setStatus(admin, orderId, 'shipped');

    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toBe(`Cartlify — Order #${orderId}: please ignore our last mail`);
    expect(mails[0]!.text).toContain('ignore our previous mail');
    expect(mails[0]!.text).toContain('as planned');
  });

  it('says a pickup moved back from collected waits to be collected', async () => {
    const orderId = await shippedOrder({}, undefined, pickupBody);
    await setStatus(admin, orderId, 'delivered');
    const mails = watchMail();

    await setStatus(admin, orderId, 'shipped');

    expect(mails[0]!.text).toContain('waiting to be collected');
    expect(mails[0]!.text).toContain('Test shop, Main street 1, Kyiv');
  });

  // each step mails its own mail and never another one
  it.each([
    ['paid', 'shipped', 'shipped'],
    ['shipped', 'delivered', 'delivered'],
    ['shipped', 'paid', 'detailsChanged'],
    ['delivered', 'shipped', 'deliveryCorrected'],
  ] as const)(
    'keeps a %s order moved to %s when its mail cannot be sent',
    async (stage, status, key) => {
      const buyer = await newUser();
      const orderId = await shippedOrder({}, buyer);
      if (stage === 'paid') await setStatus(admin, orderId, 'paid', { keepShippingCost: true });
      if (stage === 'delivered') await setStatus(admin, orderId, 'delivered');
      refuseMail();

      const res = await setStatus(
        admin,
        orderId,
        status,
        status === 'paid' ? { keepShippingCost: true } : {},
      );

      expect(res.statusCode).toBe(200);
      expect((await orderRowOf(orderId)).status).toBe(status);
      // the failed mail goes to the log with the id of the order, never with the address
      const logged = takeLogs({ msg: MAIL_FAILED[key] });
      expect(logged).toEqual([expect.objectContaining({ orderId })]);
      expect(JSON.stringify(logged)).not.toContain(buyer.email);
      for (const other of Object.keys(MAIL_FAILED).filter((name) => name !== key)) {
        expect(takeLogs({ msg: MAIL_FAILED[other as keyof typeof MAIL_FAILED] })).toEqual([]);
      }
    },
  );

  // a second request for the same step must not mail the buyer twice
  it.each(['shipped', 'delivered'] as const)(
    'mails nobody when the order is %s already',
    async (status) => {
      const orderId = await shippedOrder();
      if (status === 'delivered') await setStatus(admin, orderId, 'delivered');
      const mails = watchMail();

      const res = await setStatus(admin, orderId, status);

      expect(res.statusCode).toBe(409);
      expectNoMailTried(mails);
    },
  );

  it.each(['shipped', 'delivered'] as const)(
    'mails nobody when the step to %s is refused',
    async (status) => {
      const orderId = await placeOrder(app, csrf, await newUser(), await newProduct(), 'waiting');
      const mails = watchMail();

      const res = await setStatus(admin, orderId, status);

      expect(res.statusCode).toBe(409);
      expectNoMailTried(mails);
    },
  );

  // the address of a deleted account is not the person's any more
  it.each([
    ['paid', 'shipped'],
    ['shipped', 'delivered'],
  ] as const)(
    'moves a %s order of a deleted account to %s and mails nobody',
    async (stage, status) => {
      const buyer = await newUser();
      const orderId = stage === 'paid' ? await paidOrder(buyer) : await shippedOrder({}, buyer);
      const deleted = await app.inject({
        method: 'DELETE',
        url: `/api/users/${buyer.id}`,
        headers: withCsrf(csrf, accessCookie(root)),
      });
      expect(deleted.statusCode).toBe(200);
      const mails = watchMail();

      const res = await setStatus(admin, orderId, status);

      expect(res.statusCode).toBe(200);
      expect((await orderRowOf(orderId)).status).toBe(status);
      expectNoMailTried(mails);
    },
  );
});

// orders.holds: what keeps a paid order from its sending, put and taken away by the system and by
// root (db/05); the admin is told why
describe('PATCH /api/orders/:orderId/status: an order something holds', () => {
  it.each([
    ['a manual order', deliveryBody],
    ['a pickup', pickupBody],
  ])(
    'does not send %s while the provider reviews its payment, and sends it once the review is over',
    async (_case, delivery) => {
      const buyer = await newUser();
      const orderId = await paidOrder(buyer, delivery);
      const reviewId = await holdForReview(orderId);
      const mails = watchMail();

      const held = await setStatus(
        admin,
        orderId,
        'shipped',
        delivery.method === 'pickup' ? {} : { shipments: [{ carrier: 'DHL', cost: 5 }] },
      );

      expect(held.statusCode).toBe(409);
      expect(held.json()).toMatchObject({
        errorCode: 'ORDER_ON_HOLD',
        details: { orderId, holds: ['payment_review'] },
      });
      expect((await orderRowOf(orderId)).status).toBe('paid');
      expect(await shipmentsOf(orderId)).toEqual([]);
      expect(await statusLinesOf(orderId)).toEqual([]);
      expectNoMailTried(mails);

      await releaseReview(orderId, reviewId);
      const sent = await setStatus(admin, orderId, 'shipped');

      expect(sent.statusCode).toBe(200);
      expect(sent.json()).toMatchObject({ status: 'shipped' });
    },
  );

  it('names each reason that holds the order once, in the order they came', async () => {
    const orderId = await paidOrder();
    await warnOfFraud(orderId);
    await holdForReview(orderId);
    await holdForReview(orderId);

    const res = await setStatus(admin, orderId, 'shipped');

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      errorCode: 'ORDER_ON_HOLD',
      details: { orderId, holds: ['fraud_warning', 'payment_review'] },
    });
  });

  // a warning of an order already sent only marks it: nothing keeps it from being delivered
  it('delivers an order that was warned of after it was sent', async () => {
    const orderId = await shippedOrder();
    await warnOfFraud(orderId);

    const res = await setStatus(admin, orderId, 'delivered');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'delivered' });
  });

  // a pickup ready at the shop has its goods on the shelf: a warning holds it from the hand-over as
  // it would hold it from the sending; the step back holds it, root decides there
  it('does not hand over a pickup warned of while it was ready, and does once root decided', async () => {
    const orderId = await shippedOrder({}, undefined, pickupBody);
    await warnOfFraud(orderId);
    const mails = watchMail();

    const held = await setStatus(admin, orderId, 'delivered');

    expect(held.statusCode).toBe(409);
    expect(held.json()).toMatchObject({
      errorCode: 'ORDER_ON_HOLD',
      details: { orderId, holds: ['fraud_warning'] },
    });
    expect((await orderRowOf(orderId)).status).toBe('shipped');
    expectNoMailTried(mails);

    expect((await setStatus(admin, orderId, 'paid')).statusCode).toBe(200);
    const decided = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/holds/fraud_warning/decision`,
      headers: withCsrf(csrf, accessCookie(root)),
      payload: { decision: 'ship', note: 'The buyer came with the card of the payment.' },
    });
    expect(decided.statusCode).toBe(200);
    expect((await setStatus(admin, orderId, 'shipped')).statusCode).toBe(200);

    const handed = await setStatus(admin, orderId, 'delivered');

    expect(handed.statusCode).toBe(200);
    expect(handed.json()).toMatchObject({ status: 'delivered' });
  });
});

describe('PATCH /api/orders/:orderId/status: two requests at once', () => {
  // both pages saw the order paid and both requests read it paid: the update of the one that comes
  // second waits for the row and finds it shipped
  it('ships an order once, with one send and one mail; the other is told the status now', async () => {
    const orderId = await paidOrder();
    const from = await seenStatusOf(orderId);
    const mails = watchMail();

    const [first, second] = await whileLocked(
      async (tx) => {
        await tx.$queryRaw`select id from cartlify.orders where id = ${orderId}::int for update`;
      },
      () =>
        Promise.all([
          setStatus(admin, orderId, 'shipped', { from, shipments: [{ carrier: 'DHL' }] }),
          setStatus(root, orderId, 'shipped', { from, shipments: [{ carrier: 'UPS' }] }),
        ]),
      { waiters: 2 },
    );

    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 409]);
    const refused = [first, second].find((res) => res.statusCode === 409)!;
    expect(refused.json()).toMatchObject({
      errorCode: 'ORDER_STATUS_CHANGED',
      details: { orderId, status: 'shipped' },
    });
    expect(await shipmentsOf(orderId)).toHaveLength(1);
    expect(mails).toHaveLength(1);
    expect(await statusLinesOf(orderId)).toHaveLength(1);
  });
});

// the body names the status the page saw: a page out of date changes nothing and is told the
// status now, before any other refusal of the step (notes: two admins, a page loaded before the
// order was delivered)
describe('PATCH /api/orders/:orderId/status: the status the page saw', () => {
  // the page was loaded while the order was paid; meanwhile it was shipped and delivered
  it('does not take a delivered order back to shipped from a page that saw it paid', async () => {
    const orderId = await shippedOrder({ carrier: 'DHL' });
    expect((await setStatus(admin, orderId, 'delivered')).statusCode).toBe(200);
    const before = await orderRowOf(orderId);
    const sends = await shipmentsOf(orderId);
    const lines = await statusLinesOf(orderId);
    const mails = watchMail();

    const res = await setStatus(admin, orderId, 'shipped', {
      from: 'paid',
      shipments: [{ carrier: 'UPS', trackingNumber: 'LATE-1' }],
    });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      errorCode: 'ORDER_STATUS_CHANGED',
      details: { orderId, status: 'delivered' },
    });
    expect(await orderRowOf(orderId)).toMatchObject({
      status: 'delivered',
      deliveredAt: before.deliveredAt,
    });
    expect(await shipmentsOf(orderId)).toEqual(sends);
    expect(await statusLinesOf(orderId)).toEqual(lines);
    expectNoMailTried(mails);
  });

  // the other admin shipped it first: the second page still shows it paid
  it('refuses the second admin whose page saw the order before the first one shipped it', async () => {
    const orderId = await paidOrder();
    const seen = await seenStatusOf(orderId);
    const mails = watchMail();

    const first = await setStatus(admin, orderId, 'shipped', {
      from: seen,
      shipments: [{ carrier: 'DHL' }],
    });
    const second = await setStatus(root, orderId, 'shipped', {
      from: seen,
      shipments: [{ carrier: 'UPS' }],
    });

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({
      errorCode: 'ORDER_STATUS_CHANGED',
      details: { orderId, status: 'shipped' },
    });
    expect((await shipmentsOf(orderId)).map(({ carrier }) => carrier)).toEqual(['DHL']);
    expect(mails).toHaveLength(1);
    expect(await statusLinesOf(orderId)).toEqual([expect.objectContaining({ actorId: admin.id })]);
  });

  // the old page is told the status first, whatever else the step would be refused for
  it.each([
    ['a step over (paid to delivered)', 'delivered', 'shipped', false],
    ['an order something holds', 'shipped', 'delivered', true],
  ] as const)(
    'answers ORDER_STATUS_CHANGED before the refusal of %s',
    async (_case, status, from, held) => {
      const orderId = await paidOrder();
      if (held) await holdForReview(orderId);
      const lines = await statusLinesOf(orderId);
      const mails = watchMail();

      const res = await setStatus(admin, orderId, status, { from });

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        errorCode: 'ORDER_STATUS_CHANGED',
        details: { orderId, status: 'paid' },
      });
      expect((await orderRowOf(orderId)).status).toBe('paid');
      expect(await shipmentsOf(orderId)).toEqual([]);
      expect(await statusLinesOf(orderId)).toEqual(lines);
      expectNoMailTried(mails);
    },
  );

  it.each([
    ['without the status the page saw', { status: 'shipped' }],
    ['with a status the page saw that no order has', { status: 'shipped', from: 'sent' }],
  ])('refuses a step %s', async (_case, payload) => {
    const orderId = await paidOrder();

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/orders/${orderId}/status`,
      headers: withCsrf(csrf, accessCookie(admin)),
      payload,
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    expect((await orderRowOf(orderId)).status).toBe('paid');
  });
});

// a send made by an admin of an order it was shipped by hand: the helper of the tests writes it
describe('an order shipped without the route', () => {
  it('shows its send to the buyer', async () => {
    const owner = await newUser();
    const orderId = await placeOrder(app, csrf, owner, await newProduct(), 'shipped');
    await addShipment(orderId, { carrier: 'DPD', trackingNumber: 'Z9' });

    const res = await app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}`,
      headers: { cookie: accessCookie(owner) },
    });

    expect(res.json().delivery.shipments[0]).toMatchObject({
      carrier: 'DPD',
      trackingNumber: 'Z9',
    });
  });
});
