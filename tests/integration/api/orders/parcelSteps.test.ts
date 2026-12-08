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
import { watchMail } from '../../../helpers/mail.js';
import {
  deliverByHand,
  deliveryBody,
  holdForReview,
  orderRowOf,
  placeOrder,
  recordSend,
  releaseReview,
  seenStatusOf,
  shippingLinesOf,
  stepParcel,
} from '../../../helpers/orders.js';

// The status of an order sent by parcels follows its parcels (decision 6 of the final check of the
// logic), the same for a send by hand and a parcel of a carrier: an admin records the send of a paid
// manual order (POST /api/orders/:orderId/shipments) and the order is shipped; an admin marks a
// parcel delivered (POST /api/orders/:orderId/shipments/:shipmentId/state) and the order is delivered
// once all its parcels are, at the latest delivery; a delivery the admin marked goes back to sent,
// and the order with it. The steps of the status of the whole order are a pickup's only

let app: FastifyInstance;
let csrf: Csrf;
let admin: TestUser;
let root: TestUser;
let plainAdmin: TestUser;
const userIds: number[] = [];

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await createUser({ role: 'ADMIN' });
  root = await createUser({ role: 'ROOT' });
  plainAdmin = await createUser({ role: 'ADMIN', money: false });
  userIds.push(admin.id, root.id, plainAdmin.id);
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

// a paid manual order of a new buyer: two units of one item, to send in one or two parcels
async function paidOrder(delivery: Record<string, unknown> = deliveryBody) {
  const buyer = await createUser({ name: 'Anna' });
  userIds.push(buyer.id);
  const product = await createProduct({ price: 10, stock: 5 });
  const orderId = await placeOrder(app, csrf, buyer, product, 'paid', 2, delivery);
  const [item] = await asAdmin((tx) =>
    tx.orderItem.findMany({ where: { orderId }, select: { id: true } }),
  );
  return { buyer, orderId, itemId: item!.id };
}

// the order sent in two parcels, one unit each; the ids of the parcels from the answer
async function sentInTwo() {
  const order = await paidOrder();
  const box = { items: [{ orderItemId: order.itemId, quantity: 1 }] };
  const res = await recordSend(app, csrf, admin, order.orderId, [
    { carrier: 'DHL', boxes: [box] },
    { carrier: 'UPS', boxes: [box] },
  ]);
  expect(res.statusCode).toBe(200);
  const parcels = (res.json().shipments as { id: number }[]).map((one) => one.id).sort();
  return { ...order, parcels };
}

const parcelOf = (id: number) =>
  asAdmin((tx) =>
    tx.orderShipment.findUniqueOrThrow({
      where: { id },
      select: { state: true, deliveredAt: true, stateByHand: true, shippedAt: true },
    }),
  );

const adminLinesOf = (orderId: number, event: string) =>
  asAdmin((tx) =>
    tx.adminAuditLog.findMany({
      where: { entityType: 'order', entityId: orderId, event },
      orderBy: { id: 'asc' },
      select: { actorId: true, meta: true },
    }),
  );

describe('POST /api/orders/:orderId/shipments: a send by hand', () => {
  it('records the parcel and the order follows it to shipped, the buyer mailed once', async () => {
    const { buyer, orderId } = await paidOrder();
    const mails = watchMail();

    const res = await recordSend(app, csrf, admin, orderId, [
      { carrier: 'DHL', trackingNumber: 'A1', cost: 7.5 },
    ]);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      id: orderId,
      status: 'shipped',
      delivery: { shipments: [{ state: 'sent', carrier: 'DHL', trackingNumber: 'A1' }] },
      shipments: [{ carrier: 'DHL', cost: 7.5, state: 'sent', stateByHand: false }],
    });
    expect((await orderRowOf(orderId)).status).toBe('shipped');
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: [buyer.email] });
    expect(mails[0]!.subject).toBe(`Cartlify — Order #${orderId} is shipped`);
    expect(await shippingLinesOf(res.json().shipments[0].id)).toEqual([
      expect.objectContaining({ amount: -7.5, actorId: admin.id }),
    ]);
    const [line] = await adminLinesOf(orderId, 'order.ship');
    expect(line).toMatchObject({ actorId: admin.id });
    expect(line!.meta).toEqual([
      { field: 'status', old: 'paid', new: 'shipped' },
      {
        field: 'shipment',
        old: null,
        new: expect.objectContaining({ carrier: 'DHL', trackingNumber: 'A1', cost: 7.5 }),
      },
    ]);
  });

  it('records a send of nothing known for any admin, and a cost only for one with the right of the money', async () => {
    const free = await paidOrder();
    const costly = await paidOrder();

    const plain = await recordSend(app, csrf, plainAdmin, free.orderId);
    const refused = await recordSend(app, csrf, plainAdmin, costly.orderId, [{ cost: 5 }]);

    expect(plain.statusCode).toBe(200);
    expect(plain.json().shipments).toEqual([
      expect.objectContaining({ carrier: null, cost: null, state: 'sent' }),
    ]);
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ errorCode: 'MONEY_MANAGER_REQUIRED' });
    expect((await orderRowOf(costly.orderId)).status).toBe('paid');
  });

  it('refuses a pickup and an order that is not paid, and changes nothing', async () => {
    const pickup = await paidOrder(pickupBody);
    const sent = await paidOrder();
    expect((await recordSend(app, csrf, admin, sent.orderId)).statusCode).toBe(200);

    const forPickup = await recordSend(app, csrf, admin, pickup.orderId);
    const again = await recordSend(app, csrf, admin, sent.orderId);

    expect(forPickup.statusCode).toBe(400);
    expect(forPickup.json()).toMatchObject({ errorCode: 'SHIPMENT_NOT_ALLOWED' });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({
      errorCode: 'ORDER_STATUS_NOT_ALLOWED',
      details: { status: 'shipped' },
    });
    expect(
      await asAdmin((tx) => tx.orderShipment.count({ where: { orderId: sent.orderId } })),
    ).toBe(1);
  });

  it('refuses an order something holds from its sending, and records it once the hold goes', async () => {
    const { orderId } = await paidOrder();
    const reviewId = await holdForReview(orderId);

    const held = await recordSend(app, csrf, admin, orderId);
    await releaseReview(orderId, reviewId);
    const res = await recordSend(app, csrf, admin, orderId);

    expect(held.statusCode).toBe(409);
    expect(held.json()).toMatchObject({
      errorCode: 'ORDER_ON_HOLD',
      details: { orderId, holds: ['payment_review'] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('shipped');
  });

  it('refuses a buyer and answers 404 for an order that is not there', async () => {
    const { buyer, orderId } = await paidOrder();

    const asBuyer = await recordSend(app, csrf, buyer, orderId);
    const none = await recordSend(app, csrf, admin, 2_000_000_000);

    expect(asBuyer.statusCode).toBe(403);
    expect(none.statusCode).toBe(404);
    expect(none.json()).toMatchObject({ errorCode: 'ORDER_NOT_FOUND' });
  });
});

describe('POST /api/orders/:orderId/shipments/:shipmentId/state: a parcel delivered by hand', () => {
  it('delivers the order of one parcel at the moment given, the buyer mailed, the period counted from it', async () => {
    const { orderId } = await paidOrder();
    const sent = await recordSend(app, csrf, admin, orderId);
    const parcelId = sent.json().shipments[0].id as number;
    const { shippedAt } = await parcelOf(parcelId);
    const mails = watchMail();

    const res = await stepParcel(app, csrf, admin, orderId, parcelId, 'delivered', {
      deliveredAt: shippedAt!.toISOString(),
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: 'delivered',
      deliveredAt: shippedAt!.toISOString(),
      delivery: { shipments: [{ state: 'delivered' }] },
      shipments: [{ id: parcelId, state: 'delivered', stateByHand: true }],
    });
    expect(await parcelOf(parcelId)).toMatchObject({
      state: 'delivered',
      stateByHand: true,
      deliveredAt: shippedAt,
    });
    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toBe(`Cartlify — Order #${orderId} is delivered`);
    const [line] = await adminLinesOf(orderId, 'order.parcel_deliver');
    expect(line).toMatchObject({ actorId: admin.id });
    expect(line!.meta).toEqual([
      { field: 'parcelId', old: null, new: parcelId },
      { field: 'state', old: 'sent', new: 'delivered' },
      { field: 'deliveredAt', old: null, new: shippedAt!.toISOString() },
      { field: 'status', old: 'shipped', new: 'delivered' },
    ]);
  });

  it('keeps the order shipped until every parcel is delivered, then delivers it at the latest', async () => {
    const { orderId, parcels } = await sentInTwo();
    const mails = watchMail();

    const first = await stepParcel(app, csrf, admin, orderId, parcels[0]!, 'delivered');
    const second = await stepParcel(app, csrf, root, orderId, parcels[1]!, 'delivered');

    expect(first.statusCode).toBe(200);
    expect(first.json().status).toBe('shipped');
    expect(second.statusCode).toBe(200);
    expect(second.json().status).toBe('delivered');
    const latest = (await parcelOf(parcels[1]!)).deliveredAt;
    expect((await orderRowOf(orderId)).deliveredAt).toEqual(latest);
    // one mail, with the order delivered
    expect(mails.map((mail) => mail.subject)).toEqual([
      `Cartlify — Order #${orderId} is delivered`,
    ]);
  });

  it('takes a delivery the admin marked back to sent, the order shipped again and the buyer told to ignore the mail', async () => {
    const { orderId, parcels } = await sentInTwo();
    await stepParcel(app, csrf, admin, orderId, parcels[0]!, 'delivered');
    await stepParcel(app, csrf, admin, orderId, parcels[1]!, 'delivered');
    const mails = watchMail();

    const res = await stepParcel(app, csrf, plainAdmin, orderId, parcels[1]!, 'sent');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'shipped' });
    expect(res.json()).not.toHaveProperty('deliveredAt');
    expect(await parcelOf(parcels[1]!)).toMatchObject({
      state: 'sent',
      stateByHand: false,
      deliveredAt: null,
    });
    expect(await parcelOf(parcels[0]!)).toMatchObject({
      state: 'delivered',
      stateByHand: true,
    });
    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toBe(`Cartlify — Order #${orderId}: please ignore our last mail`);
    const [line] = await adminLinesOf(orderId, 'order.parcel_deliver_back');
    expect(line!.meta).toEqual([
      { field: 'parcelId', old: null, new: parcels[1] },
      { field: 'state', old: 'delivered', new: 'sent' },
      { field: 'status', old: 'delivered', new: 'shipped' },
    ]);
  });

  it('goes only from the state the page saw: a page out of date changes nothing and mails nobody', async () => {
    const { orderId, parcels } = await sentInTwo();
    await stepParcel(app, csrf, admin, orderId, parcels[0]!, 'delivered');
    const mails = watchMail();

    const twice = await stepParcel(app, csrf, admin, orderId, parcels[0]!, 'delivered', {
      from: 'sent',
    });

    expect(twice.statusCode).toBe(409);
    expect(twice.json()).toMatchObject({
      errorCode: 'PARCEL_STATE_CHANGED',
      details: { shipmentId: parcels[0], state: 'delivered' },
    });
    expect(mails).toEqual([]);
    expect(await adminLinesOf(orderId, 'order.parcel_deliver')).toHaveLength(1);
  });

  it('refuses a moment of the future, one before the send, and a moment with the step back', async () => {
    const { orderId, parcels } = await sentInTwo();
    const { shippedAt } = await parcelOf(parcels[0]!);

    const future = await stepParcel(app, csrf, admin, orderId, parcels[0]!, 'delivered', {
      deliveredAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const before = await stepParcel(app, csrf, admin, orderId, parcels[0]!, 'delivered', {
      deliveredAt: new Date(shippedAt!.getTime() - 60_000).toISOString(),
    });
    await stepParcel(app, csrf, admin, orderId, parcels[1]!, 'delivered');
    const back = await stepParcel(app, csrf, admin, orderId, parcels[1]!, 'sent', {
      deliveredAt: shippedAt!.toISOString(),
    });

    expect(future.statusCode).toBe(400);
    expect(future.json()).toMatchObject({ errorCode: 'PARCEL_DELIVERED_AT_INVALID' });
    expect(before.statusCode).toBe(400);
    expect(before.json()).toMatchObject({ errorCode: 'PARCEL_DELIVERED_AT_INVALID' });
    expect(back.statusCode).toBe(400);
    expect(back.json()).toMatchObject({ errorCode: 'DELIVERED_AT_NOT_ALLOWED' });
    expect(await parcelOf(parcels[0]!)).toMatchObject({ state: 'sent' });
  });

  it('refuses a step to the same state, a parcel of another order, and a buyer', async () => {
    const { buyer, orderId, parcels } = await sentInTwo();
    const other = await paidOrder();

    const same = await stepParcel(app, csrf, admin, orderId, parcels[0]!, 'sent');
    const foreign = await stepParcel(app, csrf, admin, other.orderId, parcels[0]!, 'delivered');
    const asBuyer = await stepParcel(app, csrf, buyer, orderId, parcels[0]!, 'delivered');

    expect(same.statusCode).toBe(400);
    expect(same.json()).toMatchObject({ errorCode: 'PARCEL_STEP_INVALID' });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toMatchObject({ errorCode: 'SHIPMENT_NOT_FOUND' });
    expect(asBuyer.statusCode).toBe(403);
  });
});

describe('the steps of the status of a whole order', () => {
  it('are a pickup one only: an order sent by parcels follows them', async () => {
    const { orderId } = await paidOrder();
    const pickup = await paidOrder(pickupBody);

    const manual = await app.inject({
      method: 'PATCH',
      url: `/api/orders/${orderId}/status`,
      headers: withCsrf(csrf, accessCookie(admin)),
      payload: { from: await seenStatusOf(orderId), status: 'shipped' },
    });
    const ready = await app.inject({
      method: 'PATCH',
      url: `/api/orders/${pickup.orderId}/status`,
      headers: withCsrf(csrf, accessCookie(admin)),
      payload: { from: await seenStatusOf(pickup.orderId), status: 'shipped' },
    });
    const withSend = await app.inject({
      method: 'PATCH',
      url: `/api/orders/${orderId}/status`,
      headers: withCsrf(csrf, accessCookie(admin)),
      payload: { from: 'paid', status: 'shipped', shipments: [{ carrier: 'DHL' }] },
    });

    expect(manual.statusCode).toBe(409);
    expect(manual.json()).toMatchObject({
      errorCode: 'ORDER_STATUS_FOLLOWS_PARCELS',
      details: { orderId },
    });
    expect(ready.statusCode).toBe(200);
    expect(ready.json().status).toBe('shipped');
    // a send the route does not know is taken off by the schema: the order still follows its parcels
    expect(withSend.statusCode).toBe(409);
    expect(withSend.json()).toMatchObject({ errorCode: 'ORDER_STATUS_FOLLOWS_PARCELS' });
    expect((await orderRowOf(orderId)).status).toBe('paid');
  });

  it('deliver an order by hand the way the desk does it, parcel by parcel', async () => {
    const { orderId } = await sentInTwo();

    const res = await deliverByHand(app, csrf, admin, orderId);

    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('delivered');
  });
});
