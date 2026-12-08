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
  createVariant,
  uniqueTag,
  type TestUser,
} from '../../../helpers/factories.js';
import { watchMail } from '../../../helpers/mail.js';
import {
  deliverByHand,
  deliveryBody,
  holdForReview,
  placeOrder,
  placeOrderOf,
  recordSend,
  seenStatusOf,
} from '../../../helpers/orders.js';

// the desk of the orders of an admin: the send and the delivery of its parcel go to the admin log
// and a double click mails once; the list finds orders by the buyer, the statuses, the text of a
// buyer or a recipient and the product, names the buyer in each row, gives a csv for the courier; a
// step of pickups goes for many at once, each with its own answer. Other files make orders at the
// same time: a test looks only at the orders of its own buyers

let app: FastifyInstance;
let csrf: Csrf;
let admin: TestUser;
const userIds: number[] = [];

const newUser = async (opts: Parameters<typeof createUser>[0] = {}) => {
  const user = await createUser(opts);
  userIds.push(user.id);
  return user;
};

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await newUser({ role: 'ADMIN' });
});

afterAll(async () => {
  try {
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

const { address: _address, ...person } = deliveryBody;
const pickupBody = { ...person, method: 'pickup' };

// a paid pickup of a new buyer
const paidPickup = async () =>
  placeOrder(
    app,
    csrf,
    await newUser(),
    await createProduct({ price: 10, stock: 5 }),
    'paid',
    1,
    pickupBody,
  );

const listAs = (actor: TestUser, query: string) =>
  app.inject({
    method: 'GET',
    url: `/api/orders?${query}`,
    headers: { cookie: accessCookie(actor) },
  });

const idsOf = (res: { json: () => { items: Array<{ id: number }> } }) =>
  res
    .json()
    .items.map((order) => order.id)
    .sort((a, b) => a - b);

const statusLinesOf = (orderId: number) =>
  asAdmin((tx) =>
    tx.adminAuditLog.findMany({
      where: { entityType: 'order', entityId: orderId, action: 'ORDER_STATUS_CHANGE' },
      orderBy: { id: 'asc' },
      select: { actorId: true, meta: true },
    }),
  );

describe('POST /api/orders/:orderId/shipments', () => {
  it('writes the send and the delivery of its parcel to the admin log in the name of the admin', async () => {
    const orderId = await placeOrder(
      app,
      csrf,
      await newUser(),
      await createProduct({ price: 10 }),
      'paid',
    );

    await recordSend(app, csrf, admin, orderId);
    await deliverByHand(app, csrf, admin, orderId);

    expect(await statusLinesOf(orderId)).toEqual([
      {
        actorId: admin.id,
        // sent by hand: the send is recorded, with nothing known of it
        meta: [
          { field: 'status', old: 'paid', new: 'shipped' },
          {
            field: 'shipment',
            old: null,
            new: expect.objectContaining({ carrier: null, cost: null }),
          },
        ],
      },
    ]);
    const [delivered] = await asAdmin((tx) =>
      tx.adminAuditLog.findMany({
        where: { entityType: 'order', entityId: orderId, event: 'order.parcel_deliver' },
        select: { actorId: true, meta: true },
      }),
    );
    expect(delivered).toMatchObject({ actorId: admin.id });
    expect(delivered!.meta).toEqual(
      expect.arrayContaining([{ field: 'status', old: 'shipped', new: 'delivered' }]),
    );
  });
});

describe('GET /api/orders and its cursor', () => {
  // the cursor names its sort: one of another sort or direction starts the page from a wrong order
  it.each([
    ['another direction', 'sortBy=createdAt&sortDir=asc'],
    ['another sort', 'sortBy=updatedAt&sortDir=desc'],
  ])('refuses the cursor of %s', async (_case, other) => {
    const buyer = await newUser();
    const product = await createProduct({ price: 10, stock: 5 });
    await placeOrder(app, csrf, buyer, product, 'paid');
    await placeOrder(app, csrf, buyer, product, 'paid');
    const first = await listAs(buyer, 'sortBy=createdAt&sortDir=desc&limit=1');

    const res = await listAs(buyer, `${other}&limit=1&cursor=${first.json().nextCursor}`);

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'CURSOR_INVALID' });
  });
});

describe('GET /api/orders for an admin', () => {
  // three orders of one buyer: paid, shipped and waiting for its payment, each of its own product
  async function buyerWithOrders() {
    const tag = uniqueTag().replace(/[^0-9]/g, '');
    const buyer = await newUser({ name: 'Olena', email: `olena-${tag}@example.com` });
    const names = [`Lamp ${tag}`, `Mug ${tag}`, `Vase ${tag}`];
    const products = [
      await createProduct({ price: 10, name: names[0] }),
      await createProduct({ price: 12, name: names[1] }),
      await createProduct({ price: 14, name: names[2] }),
    ];
    const paid = await placeOrder(app, csrf, buyer, products[0]!, 'paid');
    const shipped = await placeOrder(app, csrf, buyer, products[1]!, 'shipped');
    const waiting = await placeOrder(app, csrf, buyer, products[2]!, 'waiting');
    return { buyer, tag, names, products, paid, shipped, waiting };
  }

  it('lists the orders of one buyer', async () => {
    const { buyer, paid, shipped, waiting } = await buyerWithOrders();

    const res = await listAs(admin, `userId=${buyer.id}`);

    expect(res.statusCode).toBe(200);
    expect(idsOf(res)).toEqual([paid, shipped, waiting].sort((a, b) => a - b));
  });

  it('lists the orders of a few statuses', async () => {
    const { buyer, paid, shipped } = await buyerWithOrders();

    const res = await listAs(admin, `userId=${buyer.id}&statuses=paid,shipped`);

    expect(idsOf(res)).toEqual([paid, shipped].sort((a, b) => a - b));
  });

  // the time of the last change of an order is set by the database, so the time between two
  // orders is taken from its clock; the alerts send an admin to the shipped orders changed long ago
  it('lists the orders changed before a time, or from it', async () => {
    const buyer = await newUser();
    const first = await placeOrder(app, csrf, buyer, await createProduct({ price: 10 }), 'paid');
    const [{ between }] = await asAdmin(
      (tx) =>
        tx.$queryRaw<[{ between: Date }]>`select clock_timestamp() at time zone 'utc' as between`,
    );
    const second = await placeOrder(app, csrf, buyer, await createProduct({ price: 10 }), 'paid');
    const at = between.toISOString();

    expect(idsOf(await listAs(admin, `userId=${buyer.id}&updatedTo=${at}`))).toEqual([first]);
    expect(idsOf(await listAs(admin, `userId=${buyer.id}&updatedFrom=${at}`))).toEqual([second]);
  });

  it('answers UPDATED_PERIOD_INVALID for a period that ends at its start or before', async () => {
    const res = await listAs(
      admin,
      'updatedFrom=2026-10-02T00:00:00.000Z&updatedTo=2026-10-02T00:00:00.000Z',
    );

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'UPDATED_PERIOD_INVALID' });
  });

  it('finds an order by its number, and the orders of a buyer by a part of the email', async () => {
    const { buyer, tag, paid, shipped, waiting } = await buyerWithOrders();

    // the number of the order may stand in the number of a parcel of an order of another file: the
    // orders of this buyer only
    expect(idsOf(await listAs(admin, `q=${paid}&userId=${buyer.id}`))).toEqual([paid]);
    expect(idsOf(await listAs(admin, `q=${encodeURIComponent(`lena-${tag}@exa`)}`))).toEqual(
      [paid, shipped, waiting].sort((a, b) => a - b),
    );
  });

  // % and _ are wildcards of a pattern: as a text they would match every order
  it.each(['%', '_'])('takes %s in the text as it is', async (sign) => {
    const { buyer } = await buyerWithOrders();

    const res = await listAs(admin, `userId=${buyer.id}&q=${encodeURIComponent(sign)}`);

    expect(idsOf(res)).toEqual([]);
  });

  it('finds the orders that hold a product', async () => {
    const { buyer, products, shipped } = await buyerWithOrders();

    const res = await listAs(admin, `userId=${buyer.id}&productId=${products[1]!.id}`);

    expect(idsOf(res)).toEqual([shipped]);
  });

  // the black and the white of one product are two variants: the desk finds the orders that hold
  // the variant, or any variant of the product
  it('finds the orders that hold a variant, and the orders that hold any variant of a product', async () => {
    const buyer = await newUser();
    const black = await createProduct({ price: 10, stock: 5 });
    const white = await createVariant(black.id, { price: 12, stock: 5 });
    const other = await createProduct({ price: 9, stock: 5 });
    const blackOrder = await placeOrder(app, csrf, buyer, black, 'paid');
    const whiteOrder = await placeOrder(app, csrf, buyer, { variantId: white.id }, 'paid');
    const otherOrder = await placeOrder(app, csrf, buyer, other, 'paid');

    const ofBlack = await listAs(admin, `userId=${buyer.id}&variantId=${black.variantId}`);
    const ofWhite = await listAs(admin, `userId=${buyer.id}&variantId=${white.id}`);
    const ofProduct = await listAs(admin, `userId=${buyer.id}&productId=${black.id}`);
    const both = await listAs(
      admin,
      `userId=${buyer.id}&productId=${black.id}&variantId=${white.id}`,
    );
    const mismatch = await listAs(
      admin,
      `userId=${buyer.id}&productId=${other.id}&variantId=${white.id}`,
    );

    expect(idsOf(ofBlack)).toEqual([blackOrder]);
    expect(idsOf(ofWhite)).toEqual([whiteOrder]);
    expect(idsOf(ofProduct)).toEqual([blackOrder, whiteOrder].sort((a, b) => a - b));
    expect(idsOf(both)).toEqual([whiteOrder]);
    expect(idsOf(mismatch)).toEqual([]);
    expect(otherOrder).toBeGreaterThan(0);
  });

  it('finds the orders of a variant that holds more than one variant of the product', async () => {
    const buyer = await newUser();
    const black = await createProduct({ price: 10, stock: 5 });
    const white = await createVariant(black.id, { price: 12, stock: 5 });
    const both = await placeOrderOf(
      app,
      csrf,
      buyer,
      [{ item: black }, { item: { variantId: white.id } }],
      'paid',
    );

    expect(idsOf(await listAs(admin, `userId=${buyer.id}&variantId=${white.id}`))).toEqual([both]);
    expect(idsOf(await listAs(admin, `userId=${buyer.id}&variantId=${black.variantId}`))).toEqual([
      both,
    ]);
  });

  it.each(['variantId=0', 'variantId=2147483648', 'variantId=1.5', 'variantId=abc'])(
    'refuses %s',
    async (query) => {
      const res = await listAs(admin, query);

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    },
  );

  it('lets a buyer filter their own orders by a variant', async () => {
    const buyer = await newUser();
    const black = await createProduct({ price: 10, stock: 5 });
    const white = await createVariant(black.id, { price: 12, stock: 5 });
    await placeOrder(app, csrf, buyer, black, 'paid');
    const whiteOrder = await placeOrder(app, csrf, buyer, { variantId: white.id }, 'paid');

    const res = await listAs(buyer, `variantId=${white.id}`);

    expect(res.statusCode).toBe(200);
    expect(idsOf(res)).toEqual([whiteOrder]);
  });

  it('names the buyer in each row', async () => {
    const { buyer } = await buyerWithOrders();

    const res = await listAs(admin, `userId=${buyer.id}`);

    for (const order of res.json().items) {
      expect(order.buyer).toEqual({
        id: buyer.id,
        name: 'Olena',
        email: buyer.email,
        deleted: false,
      });
    }
  });

  it('names the buyer of a deleted account without the email', async () => {
    const root = await newUser({ role: 'ROOT' });
    const buyer = await newUser({ name: 'Olena' });
    const orderId = await placeOrder(app, csrf, buyer, await createProduct(), 'paid');
    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/users/${buyer.id}`,
      headers: withCsrf(csrf, accessCookie(root)),
    });
    expect(deleted.statusCode).toBe(200);

    const res = await listAs(admin, `userId=${buyer.id}`);

    expect(res.json().items).toEqual([
      expect.objectContaining({
        id: orderId,
        buyer: { id: buyer.id, name: expect.any(String), email: null, deleted: true },
      }),
    ]);
  });

  // a buyer sees only their own orders: the filters of the desk are the admin's
  it.each(['userId=1', 'q=1', 'format=csv'])('refuses %s to a buyer', async (query) => {
    const res = await listAs(await newUser(), query);

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ errorCode: 'FILTER_FORBIDDEN' });
  });

  it('gives a buyer no buyer field', async () => {
    const { buyer } = await buyerWithOrders();

    const res = await listAs(buyer, '');

    expect(res.json().items[0]).not.toHaveProperty('buyer');
  });

  // a list to pack and hand to the courier: every order of the filters, without pages
  it('gives the orders as csv for the courier', async () => {
    const { buyer, paid, names } = await buyerWithOrders();

    const res = await listAs(admin, `userId=${buyer.id}&statuses=paid&format=csv`);

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain('attachment');
    const lines = res.body
      .replace(/^\uFEFF/, '')
      .trim()
      .split('\r\n');
    // the columns of the delivery are checked in deskDelivery.test.ts
    expect(lines[0]).toMatch(
      /^Order,Status,Return status,Paid at,Buyer email,Recipient,Phone,Method,/,
    );
    expect(lines[0]).toContain(',Items,');
    expect(lines).toHaveLength(2);
    // a paid order with no statement
    expect(lines[1]).toContain(`${paid},paid,none,`);
    expect(lines[1]).toContain(buyer.email);
    expect(lines[1]).toContain(`${names[0]} x 1`);
  });
});

describe('POST /api/orders/status', () => {
  // the desk sends the status each order shows on the page: an order that names none gets it read
  // just before, as the page read it
  const bulk = async (payload: Record<string, unknown>, actor: TestUser = admin) => {
    const orders = Array.isArray(payload.orders)
      ? await Promise.all(
          (payload.orders as Record<string, unknown>[]).map(async (one) =>
            one && typeof one === 'object' && !('from' in one) && one.orderId !== undefined
              ? { ...one, from: await seenStatusOf(one.orderId as number) }
              : one,
          ),
        )
      : payload.orders;
    return app.inject({
      method: 'POST',
      url: '/api/orders/status',
      headers: withCsrf(csrf, accessCookie(actor)),
      payload: payload.orders === undefined ? payload : { ...payload, orders },
    });
  };

  it('makes many pickups ready, each on its own, and names what each got', async () => {
    const buyer = await newUser();
    const product = await createProduct({ price: 10, stock: 5 });
    const first = await placeOrder(app, csrf, buyer, product, 'paid', 1, pickupBody);
    const second = await placeOrder(app, csrf, buyer, product, 'paid', 1, pickupBody);
    const waiting = await placeOrder(app, csrf, buyer, product, 'waiting', 1, pickupBody);
    const manual = await placeOrder(app, csrf, buyer, product, 'paid');
    const mails = watchMail();

    const res = await bulk({
      orders: [{ orderId: first }, { orderId: waiting }, { orderId: manual }, { orderId: second }],
      status: 'shipped',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().results).toEqual([
      { orderId: first, ok: true, status: 'shipped', returnStatus: 'none' },
      {
        orderId: waiting,
        ok: false,
        errorCode: 'ORDER_STATUS_TRANSITION_INVALID',
        details: { status: 'waiting', requested: 'shipped' },
      },
      // an order sent by parcels follows them: its send is recorded on its own
      {
        orderId: manual,
        ok: false,
        errorCode: 'ORDER_STATUS_FOLLOWS_PARCELS',
        details: { orderId: manual },
      },
      { orderId: second, ok: true, status: 'shipped', returnStatus: 'none' },
    ]);
    expect(mails).toHaveLength(2);
  });

  it('names an order that does not exist', async () => {
    const res = await bulk({ orders: [{ orderId: 2_000_000_000 }], status: 'delivered' });

    expect(res.json().results).toEqual([
      expect.objectContaining({ orderId: 2_000_000_000, ok: false, errorCode: 'ORDER_NOT_FOUND' }),
    ]);
  });

  // the desk saw both pickups paid; another admin made one of them ready meanwhile
  it('takes no step for an order no longer in the status the page saw, and steps the others', async () => {
    const moved = await paidPickup();
    const fresh = await paidPickup();
    const seen = { moved: await seenStatusOf(moved), fresh: await seenStatusOf(fresh) };
    expect(
      (await bulk({ orders: [{ orderId: moved, from: seen.moved }], status: 'shipped' }))
        .statusCode,
    ).toBe(200);
    const mails = watchMail();

    const res = await bulk({
      orders: [
        { orderId: moved, from: seen.moved },
        { orderId: fresh, from: seen.fresh },
      ],
      status: 'shipped',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().results).toEqual([
      {
        orderId: moved,
        ok: false,
        errorCode: 'ORDER_STATUS_CHANGED',
        details: { orderId: moved, status: 'shipped' },
      },
      { orderId: fresh, ok: true, status: 'shipped', returnStatus: 'none' },
    ]);
    // the order that moved on keeps the one step of the other admin
    expect(await statusLinesOf(moved)).toHaveLength(1);
    expect(mails).toHaveLength(1);
  });

  it.each([
    ['no orders', { orders: [], status: 'shipped' }],
    ['a cancel', { orders: [{ orderId: 5, from: 'paid' }], status: 'cancelled' }],
    ['the list of ids it had before', { orderIds: [5], status: 'shipped' }],
    ['an order without the status the page saw', { orders: [{ orderId: 5 }], status: 'shipped' }],
    [
      'an order with a status the page saw that no order has',
      { orders: [{ orderId: 5, from: 'sent' }], status: 'shipped' },
    ],
  ])('refuses %s', async (_case, payload) => {
    // the body as it is: nothing filled in for it
    const res = await app.inject({
      method: 'POST',
      url: '/api/orders/status',
      headers: withCsrf(csrf, accessCookie(admin)),
      payload,
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' });
  });

  it('takes an order named twice once: the second time it is not in the status the page saw', async () => {
    const orderId = await paidPickup();
    const from = await seenStatusOf(orderId);

    const res = await bulk({
      orders: [
        { orderId, from },
        { orderId, from },
      ],
      status: 'shipped',
    });

    expect(res.json().results).toEqual([
      { orderId, ok: true, status: 'shipped', returnStatus: 'none' },
      {
        orderId,
        ok: false,
        errorCode: 'ORDER_STATUS_CHANGED',
        details: { orderId, status: 'shipped' },
      },
    ]);
  });

  it('takes many pickups one step back', async () => {
    const first = await paidPickup();
    const second = await paidPickup();
    await bulk({ status: 'shipped', orders: [{ orderId: first }, { orderId: second }] });

    const res = await bulk({ status: 'paid', orders: [{ orderId: first }, { orderId: second }] });

    expect(res.json().results).toEqual([
      { orderId: first, ok: true, status: 'paid', returnStatus: 'none' },
      { orderId: second, ok: true, status: 'paid', returnStatus: 'none' },
    ]);
  });

  // an order something holds answers why, the others take the step
  it('names a pickup something holds and makes the others ready', async () => {
    const held = await paidPickup();
    const free = await paidPickup();
    await holdForReview(held);
    const mails = watchMail();

    const res = await bulk({
      status: 'shipped',
      orders: [{ orderId: held }, { orderId: free }],
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().results).toEqual([
      {
        orderId: held,
        ok: false,
        errorCode: 'ORDER_ON_HOLD',
        details: { orderId: held, holds: ['payment_review'] },
      },
      { orderId: free, ok: true, status: 'shipped', returnStatus: 'none' },
    ]);
    expect(
      (await asAdmin((tx) => tx.order.findUniqueOrThrow({ where: { id: held } }))).status,
    ).toBe('paid');
    expect(mails).toHaveLength(1);
  });

  it('refuses a buyer', async () => {
    const res = await bulk({ orders: [{ orderId: 5 }], status: 'shipped' }, await newUser());

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ errorCode: 'INSUFFICIENT_ROLE' });
  });
});
