import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';

import { DELIVERY_WEBHOOK_PATH, deliveryProvider } from '@providers/delivery/index.js';
import { sendOrderMoveMails } from '@routes/api/orders/services/helpers/orderMoveMails.helper.js';

import { accessCookie } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { CARRIER_SHOP, SIZED, carrierOrder } from '../../../helpers/carrierOrders.js';
import { cancelPaidOrder } from '../../../helpers/cancel.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import {
  closeSessions,
  createProduct,
  createUser,
  type TestUser,
} from '../../../helpers/factories.js';
import { takeLogs } from '../../../helpers/logs.js';
import { watchMail } from '../../../helpers/mail.js';
import { holdForReview, releaseReview, stepParcel, warnOfFraud } from '../../../helpers/orders.js';
import { deliveryHarness } from '../../../helpers/providers.js';
import { resetShopSettings, setShopSettings } from '../../../helpers/shopSettings.js';

import type { DeliveryEventKind } from '@providers/delivery/index.js';

// The events of the parcels the delivery provider posts (decisions 9, 19, 22, 36 of the delivery):
// the secret of the webhook; a parcel moves on, never back, never after its void; the order follows
// its live parcels, shipped when the carrier took them all, delivered when all are delivered, the
// buyer mailed; an order something holds is not moved; a parcel of a cancelled order the carrier
// took anyway is sent

const harness = deliveryHarness[deliveryProvider.name];

let app: FastifyInstance;
let csrf: Csrf;
let admin: TestUser;
const userIds: number[] = [];

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await createUser({ role: 'ADMIN' });
  userIds.push(admin.id);
});

afterEach(resetShopSettings);

afterAll(async () => {
  try {
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

// a paid order of a carrier with its parcels made: two parcels when asked
async function orderWithParcels(two = false) {
  setShopSettings(CARRIER_SHOP);
  const mug = await createProduct({ price: 10, stock: 5, ...SIZED });
  const lamp = await createProduct({ price: 30, stock: 5, ...SIZED });
  const { buyer, orderId } = await carrierOrder(app, csrf, [
    { variantId: mug.variantId, quantity: 1 },
    { variantId: lamp.variantId, quantity: 1 },
  ]);
  userIds.push(buyer.id);
  const items = await asAdmin((tx) =>
    tx.orderItem.findMany({ where: { orderId }, orderBy: { id: 'asc' }, select: { id: true } }),
  );
  const box = (orderItemId: number) => ({
    weightGrams: 400,
    lengthMm: 300,
    widthMm: 200,
    heightMm: 50,
    items: [{ orderItemId, quantity: 1 }],
  });
  const made = await app.inject({
    method: 'POST',
    url: `/api/orders/${orderId}/parcels`,
    headers: withCsrf(csrf, accessCookie(admin)),
    payload: two
      ? { parcels: [{ boxes: [box(items[0]!.id)] }, { boxes: [box(items[1]!.id)] }] }
      : {},
  });
  expect(made.statusCode).toBe(200);
  const parcels = await asAdmin((tx) =>
    tx.orderShipment.findMany({
      where: { orderId },
      orderBy: { id: 'asc' },
      select: { id: true, providerParcelId: true, trackingNumber: true },
    }),
  );
  return {
    buyer,
    orderId,
    parcels: parcels.map((one) => ({
      id: one.id,
      parcelId: one.providerParcelId!,
      reference: `${orderId}-x`,
      trackingNumber: one.trackingNumber,
    })),
  };
}

type Parcel = Awaited<ReturnType<typeof orderWithParcels>>['parcels'][number];

const asStaff = (method: 'POST' | 'PATCH', url: string, payload: Record<string, unknown> = {}) =>
  app.inject({ method, url, headers: withCsrf(csrf, accessCookie(admin)), payload });

const post = (body: unknown, secret: 'own' | 'other' | 'none' = 'own') =>
  app.inject({
    method: 'POST',
    url: DELIVERY_WEBHOOK_PATH,
    headers: harness.webhookHeaders(secret),
    payload: JSON.stringify(body),
  });

const event = (kind: DeliveryEventKind | 'dropped', parcel: Parcel, at?: Date) =>
  post(harness.eventBody(kind, parcel, at));

const revivedAtOf = async (parcelId: number) =>
  (
    await asAdmin((tx) =>
      tx.orderShipment.findUniqueOrThrow({ where: { id: parcelId }, select: { revivedAt: true } }),
    )
  ).revivedAt;

const stateOf = async (parcelId: number) =>
  await asAdmin((tx) =>
    tx.orderShipment.findUniqueOrThrow({
      where: { id: parcelId },
      select: { state: true, shippedAt: true },
    }),
  );

const orderOf = (orderId: number) =>
  asAdmin((tx) =>
    tx.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { status: true, deliveredAt: true },
    }),
  );

describe('POST the webhook of the delivery provider', () => {
  it('ships the order once the carrier took its parcel, and delivers it, mailing the buyer', async () => {
    const { buyer, orderId, parcels } = await orderWithParcels();
    const mails = watchMail();
    // the provider dates its events in whole seconds: the first whole second after the payment
    const { paidAt } = await asAdmin((tx) =>
      tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { paidAt: true } }),
    );
    const taken = new Date(Math.ceil(paidAt!.getTime() / 1000) * 1000);
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, taken.getTime() - Date.now())));
    const handed = taken;

    const res = await event('collected', parcels[0]!, taken);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(deliveryProvider.webhook.answer);
    expect(await stateOf(parcels[0]!.id)).toEqual({ state: 'sent', shippedAt: taken });
    expect((await orderOf(orderId)).status).toBe('shipped');

    await event('delivered', parcels[0]!, handed);

    expect(await orderOf(orderId)).toEqual({ status: 'delivered', deliveredAt: handed });
    const subjects = mails
      .filter((mail) => mail.to.includes(buyer.email))
      .map((mail) => mail.subject);
    expect(subjects).toEqual([
      expect.stringContaining('is shipped'),
      expect.stringContaining('is delivered'),
    ]);
  });

  // a parcel that ended stays as it ended: a later "back" or "lost" of a delivered parcel moves
  // nothing (the admin handles a carrier that contradicts itself by hand)
  it('keeps a delivered parcel delivered when the carrier later says it is back or lost', async () => {
    const { orderId, parcels } = await orderWithParcels();
    await event('collected', parcels[0]!);
    await event('delivered', parcels[0]!);
    const delivered = await orderOf(orderId);
    expect(delivered.status).toBe('delivered');

    expect((await event('returned', parcels[0]!)).statusCode).toBe(200);
    expect((await event('lost', parcels[0]!)).statusCode).toBe(200);

    expect((await stateOf(parcels[0]!.id)).state).toBe('delivered');
    expect(await orderOf(orderId)).toEqual(delivered);
  });

  // the carrier of a parcel of the provider is the one its label was made with
  it('refuses another carrier for a parcel of the provider, and takes another number', async () => {
    const { orderId, parcels } = await orderWithParcels();
    await event('collected', parcels[0]!);
    const before = await asAdmin((tx) =>
      tx.orderShipment.findUniqueOrThrow({
        where: { id: parcels[0]!.id },
        select: { carrier: true },
      }),
    );

    const carrier = await asStaff('PATCH', `/api/orders/${orderId}/shipments/${parcels[0]!.id}`, {
      carrier: 'Another carrier',
    });
    const numbered = await asStaff('PATCH', `/api/orders/${orderId}/shipments/${parcels[0]!.id}`, {
      trackingNumber: 'X1',
    });

    expect(carrier.statusCode).toBe(409);
    expect(carrier.json()).toMatchObject({ errorCode: 'SHIPMENT_NOT_EDITABLE' });
    expect(numbered.statusCode).toBe(200);
    const after = await asAdmin((tx) =>
      tx.orderShipment.findUniqueOrThrow({
        where: { id: parcels[0]!.id },
        select: { carrier: true },
      }),
    );
    expect(after.carrier).toBe(before.carrier);
  });

  // the order is shipped once its first parcel went (decision 6 of the final check of the logic),
  // delivered once every parcel is
  it('ships the order with its first parcel taken, and delivers it when both are delivered', async () => {
    const { orderId, parcels } = await orderWithParcels(true);

    await event('collected', parcels[0]!);
    expect((await orderOf(orderId)).status).toBe('shipped');
    await event('collected', parcels[1]!);
    expect((await orderOf(orderId)).status).toBe('shipped');

    await event('delivered', parcels[1]!);
    expect((await orderOf(orderId)).status).toBe('shipped');
    await event('delivered', parcels[0]!);
    expect((await orderOf(orderId)).status).toBe('delivered');
  });

  // the period of withdrawal counts from the last parcel that reached the buyer (decision 16 of the
  // check of the logic), whatever order the events come in
  it('delivers the order at the latest delivery of its parcels, not at the last event', async () => {
    const { orderId, parcels } = await orderWithParcels(true);
    // both moments by the clock of the database, after the payment and before now, more than a
    // second apart: the carrier tells a moment to the second
    await new Promise((resolve) => setTimeout(resolve, 4_500));
    const [{ now }] = await asAdmin(
      (tx) => tx.$queryRaw<{ now: Date }[]>`select (now() at time zone 'UTC') as now`,
    );
    const earlier = new Date(now.getTime() - 3_000);
    const later = new Date(now.getTime() - 1_000);

    await event('delivered', parcels[1]!, later);
    await event('delivered', parcels[0]!, earlier);

    const order = await orderOf(orderId);
    expect(order.status).toBe('delivered');
    expect(Math.abs(order.deliveredAt!.getTime() - later.getTime())).toBeLessThan(1_000);
    expect(order.deliveredAt!.getTime()).toBeGreaterThan(earlier.getTime() + 1_000);
  });

  it('takes a delivery that came without the pickup: both steps at once', async () => {
    const { orderId, parcels } = await orderWithParcels();

    await event('delivered', parcels[0]!);

    expect((await stateOf(parcels[0]!.id)).state).toBe('delivered');
    expect((await orderOf(orderId)).status).toBe('delivered');
  });

  it('takes a delivery whose moment is ahead of the clock of the database, at the moment of the database', async () => {
    const { orderId, parcels } = await orderWithParcels();

    // the clock of the carrier an hour ahead: both steps take the moment of now, never of the future
    const res = await event('delivered', parcels[0]!, new Date(Date.now() + 3_600_000));

    expect(res.statusCode).toBe(200);
    expect((await stateOf(parcels[0]!.id)).state).toBe('delivered');
    const order = await orderOf(orderId);
    expect(order.status).toBe('delivered');
    expect(order.deliveredAt!.getTime()).toBeLessThanOrEqual(Date.now() + 60_000);
  });

  it('changes nothing for an event back, a repeat, an event it drops, or a parcel it does not know', async () => {
    const { orderId, parcels } = await orderWithParcels();
    await event('delivered', parcels[0]!);

    for (const res of [
      await event('collected', parcels[0]!),
      await event('delivered', parcels[0]!),
      await event('dropped', parcels[0]!),
      await event('created', parcels[0]!),
      await event('failed', parcels[0]!),
      await event('collected', { ...parcels[0]!, parcelId: '999999999999' }),
      await event('created', { ...parcels[0]!, parcelId: '999999999998' }),
    ]) {
      expect(res.statusCode).toBe(200);
    }
    expect((await stateOf(parcels[0]!.id)).state).toBe('delivered');
    expect((await orderOf(orderId)).status).toBe('delivered');
  });

  // a voided parcel the carrier took after all keeps its state and moves no order, but is marked
  // once (revivedAt) for the alert parcels_ahead_of_order: it is no silence any more
  it('marks a voided parcel the carrier took after all, and moves nothing else', async () => {
    const { orderId, parcels } = await orderWithParcels();
    const voided = await asStaff('POST', `/api/orders/${orderId}/parcels/void`);
    expect(voided.json().shipments[0]).toMatchObject({ state: 'voided' });

    await event('collected', parcels[0]!);
    const marked = await revivedAtOf(parcels[0]!.id);
    await event('delivered', parcels[0]!);

    expect(await stateOf(parcels[0]!.id)).toEqual({ state: 'voided', shippedAt: null });
    expect(marked).toEqual(expect.any(Date));
    expect(await revivedAtOf(parcels[0]!.id)).toEqual(marked);
    expect((await orderOf(orderId)).status).toBe('paid');
  });

  // the carrier says nothing more of a parcel: an admin marks it delivered, and the order follows
  it('lets an admin deliver a parcel the carrier says nothing more of, the order with it', async () => {
    const { buyer, orderId, parcels } = await orderWithParcels();
    await event('collected', parcels[0]!);
    const mails = watchMail();

    const res = await stepParcel(app, csrf, admin, orderId, parcels[0]!.id, 'delivered');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: 'delivered',
      shipments: [{ id: parcels[0]!.id, state: 'delivered', stateByHand: true }],
    });
    expect(
      mails.filter((mail) => mail.to.includes(buyer.email)).map((mail) => mail.subject),
    ).toEqual([expect.stringContaining('is delivered')]);
  });

  // the carrier knows better than the admin: its later event writes over the state of the admin
  it('writes a delivery of the carrier over the one of the admin: its moment, and no mark', async () => {
    const { orderId, parcels } = await orderWithParcels();
    const paidAt = (
      await asAdmin((tx) =>
        tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { paidAt: true } }),
      )
    ).paidAt!;
    await event('collected', parcels[0]!, paidAt);
    await stepParcel(app, csrf, admin, orderId, parcels[0]!.id, 'delivered');
    const mails = watchMail();

    await event('delivered', parcels[0]!, paidAt);

    const parcel = await asAdmin((tx) =>
      tx.orderShipment.findUniqueOrThrow({
        where: { id: parcels[0]!.id },
        select: { state: true, deliveredAt: true, stateByHand: true },
      }),
    );
    expect(parcel).toEqual({ state: 'delivered', deliveredAt: paidAt, stateByHand: false });
    expect(await orderOf(orderId)).toEqual({ status: 'delivered', deliveredAt: paidAt });
    expect(mails).toEqual([]);
  });

  it('moves a parcel the admin delivered on by a later event of the carrier, the order shipped again', async () => {
    const { buyer, orderId, parcels } = await orderWithParcels();
    await event('collected', parcels[0]!);
    await stepParcel(app, csrf, admin, orderId, parcels[0]!.id, 'delivered');
    const mails = watchMail();

    await event('returning', parcels[0]!, new Date(Date.now() + 1_000));

    expect((await stateOf(parcels[0]!.id)).state).toBe('returning');
    expect((await orderOf(orderId)).status).toBe('shipped');
    expect(
      mails.filter((mail) => mail.to.includes(buyer.email)).map((mail) => mail.subject),
    ).toEqual(expect.arrayContaining([expect.stringContaining('please ignore our last mail')]));
  });

  it('keeps the delivery of the admin when an older event of the carrier comes late', async () => {
    const { orderId, parcels } = await orderWithParcels();
    const paidAt = (
      await asAdmin((tx) =>
        tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { paidAt: true } }),
      )
    ).paidAt!;
    await event('collected', parcels[0]!, paidAt);
    await stepParcel(app, csrf, admin, orderId, parcels[0]!.id, 'delivered');

    await event('collected', parcels[0]!, paidAt);

    expect((await stateOf(parcels[0]!.id)).state).toBe('delivered');
    expect((await orderOf(orderId)).status).toBe('delivered');
  });

  it('does not take a delivery of the carrier back to sent (409 PARCEL_STATE_INVALID)', async () => {
    const { orderId, parcels } = await orderWithParcels();
    await event('collected', parcels[0]!);
    await event('delivered', parcels[0]!);

    const back = await stepParcel(app, csrf, admin, orderId, parcels[0]!.id, 'sent');

    expect(back.statusCode).toBe(409);
    expect(back.json()).toMatchObject({
      errorCode: 'PARCEL_STATE_INVALID',
      details: { shipmentId: parcels[0]!.id, state: 'delivered' },
    });
    expect((await orderOf(orderId)).status).toBe('delivered');
  });

  it('refuses to deliver by hand a parcel the carrier has not taken (409 PARCEL_STATE_INVALID)', async () => {
    const { orderId, parcels } = await orderWithParcels();

    const res = await stepParcel(app, csrf, admin, orderId, parcels[0]!.id, 'delivered');

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      errorCode: 'PARCEL_STATE_INVALID',
      details: { shipmentId: parcels[0]!.id, state: 'created' },
    });
    expect((await orderOf(orderId)).status).toBe('paid');
  });

  // the carrier took a parcel and says nothing of it: an admin marks it sent by hand, as any step of
  // a parcel (decision A2 of the final check of the logic)
  it('lets an admin send a parcel the carrier took and says nothing of: the order shipped, the moment of the database, the buyer mailed', async () => {
    const { buyer, orderId, parcels } = await orderWithParcels(true);
    const mails = watchMail();

    const res = await stepParcel(app, csrf, admin, orderId, parcels[0]!.id, 'sent');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: 'shipped',
      shipments: expect.arrayContaining([
        expect.objectContaining({ id: parcels[0]!.id, state: 'sent', stateByHand: false }),
        expect.objectContaining({ id: parcels[1]!.id, state: 'created' }),
      ]),
    });
    const { shippedAt } = await stateOf(parcels[0]!.id);
    const [clock] = await asAdmin(
      (tx) => tx.$queryRaw<{ now: Date }[]>`select (now() at time zone 'UTC') as now`,
    );
    expect(Math.abs(shippedAt!.getTime() - clock!.now.getTime())).toBeLessThan(60_000);
    expect(
      mails.filter((mail) => mail.to.includes(buyer.email)).map((mail) => mail.subject),
    ).toEqual([`Cartlify — Order #${orderId} is shipped`]);
    const lines = await asAdmin((tx) =>
      tx.adminAuditLog.findMany({
        where: { entityType: 'order', entityId: orderId, event: 'order.parcel_send' },
        select: { actorId: true, meta: true },
      }),
    );
    expect(lines).toEqual([
      {
        actorId: admin.id,
        meta: [
          { field: 'parcelId', old: null, new: parcels[0]!.id },
          { field: 'state', old: 'created', new: 'sent' },
          { field: 'status', old: 'paid', new: 'shipped' },
        ],
      },
    ]);
  });

  it('sends by hand only from the state the page saw, and only a parcel only made', async () => {
    const { orderId, parcels } = await orderWithParcels(true);
    await event('collected', parcels[1]!);
    const mails = watchMail();

    const stale = await stepParcel(app, csrf, admin, orderId, parcels[1]!.id, 'sent', {
      from: 'created',
    });
    const voided = await asStaff('POST', `/api/orders/${orderId}/parcels/void`, {
      shipmentId: parcels[0]!.id,
    });
    expect(voided.statusCode).toBe(200);
    const fromVoided = await stepParcel(app, csrf, admin, orderId, parcels[0]!.id, 'sent');

    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({
      errorCode: 'PARCEL_STATE_CHANGED',
      details: { shipmentId: parcels[1]!.id, state: 'sent' },
    });
    expect(fromVoided.statusCode).toBe(409);
    expect(fromVoided.json()).toMatchObject({
      errorCode: 'PARCEL_STATE_INVALID',
      details: { shipmentId: parcels[0]!.id, state: 'voided' },
    });
    expect(mails).toEqual([]);
  });

  // the carrier knows better than the admin: its later events move the parcel the admin sent on
  it('moves a parcel the admin sent by hand on by the events of the carrier, the order with it', async () => {
    const { orderId, parcels } = await orderWithParcels();
    const sent = await stepParcel(app, csrf, admin, orderId, parcels[0]!.id, 'sent');
    expect(sent.statusCode).toBe(200);

    await event('collected', parcels[0]!);
    const stillSent = (await stateOf(parcels[0]!.id)).state;
    await event('delivered', parcels[0]!);

    expect(stillSent).toBe('sent');
    expect((await stateOf(parcels[0]!.id)).state).toBe('delivered');
    expect((await orderOf(orderId)).status).toBe('delivered');
  });

  it('takes a moment before the payment as the payment: a date of the provider that is none', async () => {
    const { orderId, parcels } = await orderWithParcels();
    const { paidAt } = await asAdmin((tx) =>
      tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { paidAt: true } }),
    );

    const res = await event('collected', parcels[0]!, new Date(0));

    expect(res.statusCode).toBe(200);
    expect(await stateOf(parcels[0]!.id)).toEqual({ state: 'sent', shippedAt: paidAt });
  });

  // what held the order is gone: the parcels the carrier took meanwhile send and deliver it
  it('sends and delivers an order whose parcels the carrier took and delivered while something held it, once nothing holds it', async () => {
    const { orderId, parcels } = await orderWithParcels();
    const reviewId = await holdForReview(orderId);
    await event('delivered', parcels[0]!);
    expect((await orderOf(orderId)).status).toBe('paid');

    await releaseReview(orderId, reviewId);

    expect((await orderOf(orderId)).status).toBe('delivered');
    expect((await stateOf(parcels[0]!.id)).state).toBe('delivered');
  });

  // the mails of the moves of the order go with each move, whatever made it (the coordinator,
  // decision on question 3): root lets a held order go, the parcel the carrier took sends it
  it('mails the buyer the send once root lets the order go, by the parcel the carrier took meanwhile', async () => {
    const { buyer, orderId, parcels } = await orderWithParcels();
    await warnOfFraud(orderId);
    await event('collected', parcels[0]!);
    expect((await orderOf(orderId)).status).toBe('paid');
    const root = await createUser({ role: 'ROOT' });
    userIds.push(root.id);
    const mails = watchMail();

    const decided = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/holds/fraud_warning/decision`,
      headers: withCsrf(csrf, accessCookie(root)),
      payload: { decision: 'ship', note: 'The buyer came with the card of the payment.' },
    });

    expect(decided.statusCode).toBe(200);
    expect((await orderOf(orderId)).status).toBe('shipped');
    expect(
      mails.filter((mail) => mail.to.includes(buyer.email)).map((mail) => mail.subject),
    ).toEqual([expect.stringContaining('is shipped')]);
  });

  // a hold that went in a step of the system no request made: the worker of the money sends the mails
  it('sends the mails of a move no request made with the worker of the money, once', async () => {
    const { buyer, orderId, parcels } = await orderWithParcels();
    const reviewId = await holdForReview(orderId);
    await event('delivered', parcels[0]!);
    await releaseReview(orderId, reviewId);
    expect((await orderOf(orderId)).status).toBe('delivered');
    const mails = watchMail();

    await sendOrderMoveMails(orderId, {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    });
    await sendOrderMoveMails(orderId, {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    });

    expect(
      mails.filter((mail) => mail.to.includes(buyer.email)).map((mail) => mail.subject),
    ).toEqual([expect.stringContaining('is shipped'), expect.stringContaining('is delivered')]);
  });

  // nothing goes to the buyer by an admin while something holds the order (item 1 of the last round
  // of the logic): the parcel is not sent by hand, with the reasons; the event of the carrier is a
  // fact and moves it, the order stays paid until the hold goes
  it('refuses to send by hand a parcel of an order something holds, with the reasons, and takes the event of the carrier', async () => {
    const { orderId, parcels } = await orderWithParcels();
    const reviewId = await holdForReview(orderId);
    const mails = watchMail();

    const held = await stepParcel(app, csrf, admin, orderId, parcels[0]!.id, 'sent');
    const untouched = (await stateOf(parcels[0]!.id)).state;
    await event('collected', parcels[0]!);
    const whileHeld = (await orderOf(orderId)).status;
    const mailed = mails.filter((mail) => mail.subject.includes('shipped'));
    await releaseReview(orderId, reviewId);

    expect(held.statusCode).toBe(409);
    expect(held.json()).toMatchObject({
      errorCode: 'ORDER_ON_HOLD',
      details: { orderId, holds: ['payment_review'] },
    });
    expect(untouched).toBe('created');
    expect((await stateOf(parcels[0]!.id)).state).toBe('sent');
    expect(whileHeld).toBe('paid');
    expect((await orderOf(orderId)).status).toBe('shipped');
    expect(
      await asAdmin((tx) =>
        tx.adminAuditLog.count({
          where: { entityType: 'order', entityId: orderId, event: 'order.parcel_send' },
        }),
      ),
    ).toBe(0);
    expect(mailed).toEqual([]);
  });

  // a parcel on its way back the carrier says nothing more of (item 5 of the last round of the
  // logic): any admin marks it back at the shop or lost, from the state the page saw, in the admin
  // log; the order follows its parcels as after such an event of the carrier
  it('lets any admin mark a parcel on its way back returned or lost, from the state the page saw', async () => {
    const plain = await createUser({ role: 'ADMIN', money: false });
    userIds.push(plain.id);
    const { orderId, parcels } = await orderWithParcels(true);
    for (const parcel of parcels) {
      await event('collected', parcel);
      await event('returning', parcel);
    }

    const back = await stepParcel(app, csrf, plain, orderId, parcels[0]!.id, 'returned');
    const lost = await stepParcel(app, csrf, plain, orderId, parcels[1]!.id, 'lost');
    const stale = await stepParcel(app, csrf, plain, orderId, parcels[1]!.id, 'returned', {
      from: 'returning',
    });

    expect(back.statusCode).toBe(200);
    expect(lost.statusCode).toBe(200);
    expect(lost.json().shipments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: parcels[0]!.id, state: 'returned', stateByHand: true }),
        expect.objectContaining({ id: parcels[1]!.id, state: 'lost', stateByHand: true }),
      ]),
    );
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({
      errorCode: 'PARCEL_STATE_CHANGED',
      details: { shipmentId: parcels[1]!.id, state: 'lost' },
    });
    const lines = await asAdmin((tx) =>
      tx.adminAuditLog.findMany({
        where: {
          entityType: 'order',
          entityId: orderId,
          event: { in: ['order.parcel_return', 'order.parcel_lose'] },
        },
        orderBy: { id: 'asc' },
        select: { actorId: true, event: true, meta: true },
      }),
    );
    expect(lines).toEqual([
      {
        actorId: plain.id,
        event: 'order.parcel_return',
        meta: [
          { field: 'parcelId', old: null, new: parcels[0]!.id },
          { field: 'state', old: 'returning', new: 'returned' },
        ],
      },
      {
        actorId: plain.id,
        event: 'order.parcel_lose',
        meta: [
          { field: 'parcelId', old: null, new: parcels[1]!.id },
          { field: 'state', old: 'returning', new: 'lost' },
        ],
      },
    ]);
  });

  it('marks returned or lost by hand only a parcel on its way back', async () => {
    const { orderId, parcels } = await orderWithParcels(true);
    await event('collected', parcels[0]!);

    const created = await stepParcel(app, csrf, admin, orderId, parcels[1]!.id, 'lost');
    const sent = await stepParcel(app, csrf, admin, orderId, parcels[0]!.id, 'returned');
    await event('returning', parcels[0]!);
    await event('returned', parcels[0]!);
    const ended = await stepParcel(app, csrf, admin, orderId, parcels[0]!.id, 'lost');
    // an end the carrier told is a fact: it does not go back to its way back
    const undone = await stepParcel(app, csrf, admin, orderId, parcels[0]!.id, 'returning');

    for (const [res, state] of [
      [created, 'created'],
      [sent, 'sent'],
      [ended, 'returned'],
      [undone, 'returned'],
    ] as const) {
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ errorCode: 'PARCEL_STATE_INVALID', details: { state } });
    }
  });

  // the carrier knows better than the admin: its later event of a parcel that ended writes over the
  // step of the admin; an event of a parcel still on its way back tells nothing new
  it('moves a parcel the admin marked lost on by a later end the carrier tells, not by its way back', async () => {
    const { orderId, parcels } = await orderWithParcels();
    await event('collected', parcels[0]!);
    await event('returning', parcels[0]!);
    expect((await stepParcel(app, csrf, admin, orderId, parcels[0]!.id, 'lost')).statusCode).toBe(
      200,
    );

    await event('returning', parcels[0]!, new Date(Date.now() + 60_000));
    const stillLost = (await stateOf(parcels[0]!.id)).state;
    await event('returned', parcels[0]!, new Date(Date.now() + 60_000));

    expect(stillLost).toBe('lost');
    const row = await asAdmin((tx) =>
      tx.orderShipment.findUniqueOrThrow({
        where: { id: parcels[0]!.id },
        select: { state: true, stateByHand: true },
      }),
    );
    expect(row).toEqual({ state: 'returned', stateByHand: false });
  });

  // an end the carrier told before the admin set another one, which came late (the webhook waited
  // at the provider): the admin knew better since, the step stands; an end the carrier tells later
  // writes over it (item 3 after the last round of the logic)
  it('keeps an end the admin marked against an older end of the carrier, and takes a later one', async () => {
    const { orderId, parcels } = await orderWithParcels();
    await event('collected', parcels[0]!);
    await event('returning', parcels[0]!, new Date(Date.now() - 120_000));
    expect(
      (await stepParcel(app, csrf, admin, orderId, parcels[0]!.id, 'returned')).statusCode,
    ).toBe(200);
    const markedOf = () =>
      asAdmin((tx) =>
        tx.orderShipment.findUniqueOrThrow({
          where: { id: parcels[0]!.id },
          select: { state: true, stateByHand: true, stateByHandAt: true },
        }),
      );
    const marked = await markedOf();

    await event('lost', parcels[0]!, new Date(Date.now() - 60_000));
    const stale = await markedOf();
    await event('lost', parcels[0]!, new Date(Date.now() + 60_000));

    expect(marked).toEqual({
      state: 'returned',
      stateByHand: true,
      stateByHandAt: expect.any(Date),
    });
    expect(stale).toEqual(marked);
    expect(await markedOf()).toEqual({ state: 'lost', stateByHand: false, stateByHandAt: null });
  });

  // a mark of the admin that was a mistake (item 3 after the last round of the logic): an admin takes
  // an end back or lost back to its way back, from the state the page saw, in the admin log; the
  // order follows its parcels again. Not once a statement has a result on the units of the parcel
  it('takes an end the admin marked back to its way back, never once a statement has a result on its units', async () => {
    const { orderId, parcels } = await orderWithParcels();
    await event('collected', parcels[0]!);
    await event('returning', parcels[0]!);
    await stepParcel(app, csrf, admin, orderId, parcels[0]!.id, 'lost');

    const stale = await stepParcel(app, csrf, admin, orderId, parcels[0]!.id, 'returning', {
      from: 'returned',
    });
    const undone = await stepParcel(app, csrf, admin, orderId, parcels[0]!.id, 'returning');
    const afterUndo = await asAdmin((tx) =>
      tx.orderShipment.findUniqueOrThrow({
        where: { id: parcels[0]!.id },
        select: { state: true, stateByHand: true, stateByHandAt: true },
      }),
    );
    const line = await asAdmin((tx) =>
      tx.adminAuditLog.findFirst({
        where: { entityType: 'order', entityId: orderId, event: 'order.parcel_end_undo' },
        select: { actorId: true, meta: true },
      }),
    );

    // back at the shop by hand, and the goods of the refusal taken on the shelf
    await stepParcel(app, csrf, admin, orderId, parcels[0]!.id, 'returned');
    const statement = await asAdmin((tx) =>
      tx.orderReturn.findFirstOrThrow({
        where: { orderId },
        select: { id: true, items: { select: { id: true, quantity: true } } },
      }),
    );
    await asAdmin(async (tx) => {
      await tx.$executeRaw`select cartlify.set_current_context('ADMIN'::cartlify."Role", ${admin.id}::int, null::uuid)`;
      return tx.$queryRaw`
        select 1 as done from cartlify.receive_return_items(
          ${statement.id}::int,
          ${JSON.stringify(statement.items.map((row) => ({ itemId: row.id, quantity: row.quantity, goods: 'to_stock' })))}::jsonb,
          '{"buyerPaid": 0}'::jsonb
        )`;
    });
    const settled = await stepParcel(app, csrf, admin, orderId, parcels[0]!.id, 'returning');

    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({
      errorCode: 'PARCEL_STATE_CHANGED',
      details: { state: 'lost' },
    });
    expect(undone.statusCode).toBe(200);
    expect(afterUndo).toEqual({ state: 'returning', stateByHand: false, stateByHandAt: null });
    expect(line).toEqual({
      actorId: admin.id,
      meta: [
        { field: 'parcelId', old: null, new: parcels[0]!.id },
        { field: 'state', old: 'lost', new: 'returning' },
      ],
    });
    expect(settled.statusCode).toBe(409);
    expect(settled.json()).toMatchObject({
      errorCode: 'PARCEL_STATEMENT_SETTLED',
      details: { shipmentId: parcels[0]!.id },
    });
    expect((await stateOf(parcels[0]!.id)).state).toBe('returned');
  });

  it('takes a moment of the future the carrier gives as now', async () => {
    const { parcels } = await orderWithParcels();

    await event('collected', parcels[0]!, new Date(Date.now() + 24 * 3600_000));

    const { shippedAt } = await stateOf(parcels[0]!.id);
    expect(shippedAt!.getTime()).toBeLessThanOrEqual(Date.now() + 60_000);
  });

  it('moves the parcel of an order something holds, never the order', async () => {
    const { orderId, parcels } = await orderWithParcels();
    await holdForReview(orderId);

    await event('collected', parcels[0]!);

    expect((await stateOf(parcels[0]!.id)).state).toBe('sent');
    expect((await orderOf(orderId)).status).toBe('paid');
  });

  it('sends a parcel of a cancelled order the carrier took anyway, the order stays cancelled', async () => {
    const { orderId, parcels } = await orderWithParcels();
    await cancelPaidOrder(admin.id, orderId);
    expect((await stateOf(parcels[0]!.id)).state).toBe('void_pending');

    await event('collected', parcels[0]!);

    expect((await stateOf(parcels[0]!.id)).state).toBe('sent');
    expect((await orderOf(orderId)).status).toBe('cancelled');
  });

  it.each([
    ['without a secret', 'none' as const, 401, 'DELIVERY_WEBHOOK_SECRET_MISSING'],
    ['with another secret', 'other' as const, 403, 'DELIVERY_WEBHOOK_SECRET_INVALID'],
  ])('refuses a request %s and takes nothing', async (_case, secret, status, errorCode) => {
    const { orderId, parcels } = await orderWithParcels();

    const res = await post(harness.eventBody('collected', parcels[0]!), secret);

    expect(res.statusCode).toBe(status);
    expect(res.json()).toMatchObject({ errorCode });
    expect((await orderOf(orderId)).status).toBe('paid');
    if (secret === 'other') {
      expect(takeLogs({ msg: 'delivery webhook with another secret' })).toHaveLength(1);
    }
  });

  it('is unavailable while the server has no secret to check with', async () => {
    const { parcels } = await orderWithParcels();

    const res = await harness.withoutWebhookSecret(() =>
      post(harness.eventBody('collected', parcels[0]!)),
    );

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ errorCode: 'DELIVERY_WEBHOOK_UNAVAILABLE' });
    expect(takeLogs({ msg: 'delivery webhook cannot be checked' })).toHaveLength(1);
    expect(takeLogs({ errorCode: 'DELIVERY_WEBHOOK_UNAVAILABLE' })).toHaveLength(1);
  });

  it('leaves a body that is no event alone, answered as taken, and takes the fields it does not know', async () => {
    const { orderId, parcels } = await orderWithParcels();

    // any other answer and the provider posts the body again, every half an hour
    const none = await post({ hello: 'world' });
    expect(none.statusCode).toBe(200);
    expect((await orderOf(orderId)).status).toBe('paid');

    const extra = await post({
      ...(harness.eventBody('collected', parcels[0]!) as Record<string, unknown>),
      SomethingNew: { nested: true },
    });
    expect(extra.statusCode).toBe(200);
    expect((await orderOf(orderId)).status).toBe('shipped');
  });
});

// an event of the carrier the shop has no state for (an exception: held at the customs, damaged, a
// wrong address) is a problem of the parcel: the parcel keeps its state with the code of the carrier
// and the time, a line of the journal of the system says it, the desk and the alert parcels_problem
// show the order until the parcel moves on
describe('a problem of a parcel the carrier reports', () => {
  const problemOf = (parcelId: number) =>
    asAdmin((tx) =>
      tx.orderShipment.findUniqueOrThrow({
        where: { id: parcelId },
        select: { state: true, problemAt: true, problemCode: true },
      }),
    );
  const desk = async () =>
    (
      await app.inject({
        method: 'GET',
        url: '/api/orders?parcels=problem&limit=100&sortBy=updatedAt&sortDir=desc',
        headers: { cookie: accessCookie(admin) },
      })
    )
      .json()
      .items.map((order: { id: number }) => order.id);

  it('is kept on the parcel with the code of the carrier until the parcel moves on', async () => {
    const { orderId, parcels } = await orderWithParcels();
    const [parcel] = parcels;
    await event('collected', parcel!);

    const answer = await event('problem', parcel!);
    const held = await problemOf(parcel!.id);
    const listed = await desk();
    const line = await asAdmin((tx) =>
      tx.systemLog.findFirst({
        where: { entityType: 'order', entityId: orderId, event: 'delivery.parcel_problem' },
        select: { meta: true },
      }),
    );
    await event('delivered', parcel!);
    const after = await problemOf(parcel!.id);

    expect(answer.statusCode).toBe(200);
    expect(held).toEqual({ state: 'sent', problemAt: expect.any(Date), problemCode: '5100' });
    expect(listed).toContain(orderId);
    expect(line?.meta).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'problemCode', new: '5100' })]),
    );
    expect(after).toEqual({ state: 'delivered', problemAt: null, problemCode: null });
    expect(await desk()).not.toContain(orderId);
  });

  const problemLines = (orderId: number) =>
    asAdmin((tx) =>
      tx.systemLog.count({
        where: { entityType: 'order', entityId: orderId, event: 'delivery.parcel_problem' },
      }),
    );

  // a parcel held at the customs goes on in the state it had (on its way): the carrier says so
  // with a later event of the same state, and the mark goes with it, not only at the delivery
  it('is over once the carrier tells later that the parcel is on its way again', async () => {
    const { orderId, parcels } = await orderWithParcels();
    const [parcel] = parcels;
    await event('collected', parcel!);
    await event('problem', parcel!);
    const held = await problemOf(parcel!.id);

    // an event older than the problem tells nothing new
    await event('collected', parcel!, new Date(Date.now() - 3_600_000));
    const stillHeld = await problemOf(parcel!.id);
    await event('collected', parcel!, new Date(Date.now() + 1_000));
    const after = await problemOf(parcel!.id);

    expect(held.problemCode).toBe('5100');
    expect(stillHeld.problemCode).toBe('5100');
    expect(after).toEqual({ state: 'sent', problemAt: null, problemCode: null });
    expect(await desk()).not.toContain(orderId);
  });

  // the provider tells an event long after the carrier saw it: the times of the carrier are compared
  // with each other, never with the moment the webhook came
  it('is over once the carrier tells of a later move, though the problem itself came late', async () => {
    const { parcels } = await orderWithParcels();
    const [parcel] = parcels;
    await event('collected', parcel!, new Date(Date.now() - 3 * 3_600_000));
    // held at 10:00 by the carrier, told at 10:30; on its way at 10:15, told at 10:31
    await event('problem', parcel!, new Date(Date.now() - 30 * 60_000));
    await event('collected', parcel!, new Date(Date.now() - 15 * 60_000));

    expect(await problemOf(parcel!.id)).toEqual({
      state: 'sent',
      problemAt: null,
      problemCode: null,
    });
  });

  // the fourth check: a problem the carrier saw earlier, told later, is not the latest one; and an
  // event of the way the carrier saw before the latest problem does not end it
  it('keeps the latest problem by the clock of the carrier when an older one comes later', async () => {
    const { parcels } = await orderWithParcels();
    const [parcel] = parcels;
    const at = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    await event('collected', parcel!, at(180));
    // held at the customs at 10:00, told first; damaged at 9:00, told after it
    await event('problem', parcel!, at(60));
    await post(harness.eventBody('problem', parcel!, at(120), '5200'));
    // on its way at 9:30: before the latest problem
    await event('collected', parcel!, at(90));

    expect(await problemOf(parcel!.id)).toMatchObject({ state: 'sent', problemCode: '5100' });
  });

  // a problem older than the event that ended the last mark, told after it, is no news: the parcel
  // moved on since (fable-recheck4, 17)
  it('does not mark the parcel again with a problem older than the event that ended the mark', async () => {
    const { parcels } = await orderWithParcels();
    const [parcel] = parcels;
    const at = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    await event('collected', parcel!, at(180));
    // held at 10:00, on its way again at 10:30: the mark is over
    await event('problem', parcel!, at(60));
    await event('collected', parcel!, at(30));
    // damaged at 9:00, told only now
    await post(harness.eventBody('problem', parcel!, at(120), '5200'));

    expect(await problemOf(parcel!.id)).toEqual({
      state: 'sent',
      problemAt: null,
      problemCode: null,
    });
  });

  // the webhook repeats its events: the same problem is one line of the journal
  it('is one line of the system log however often the same event comes', async () => {
    const { orderId, parcels } = await orderWithParcels();
    const [parcel] = parcels;
    await event('collected', parcel!);

    await event('problem', parcel!);
    await event('problem', parcel!);

    expect(await problemLines(orderId)).toBe(1);
  });

  // a problem of a voided parcel means the carrier has it after all: it is marked the way any
  // other event of the carrier marks it (the alert parcels_ahead_of_order)
  it('marks a voided parcel the carrier has after all', async () => {
    const { orderId, parcels } = await orderWithParcels();
    const voided = await asStaff('POST', `/api/orders/${orderId}/parcels/void`);
    expect(voided.json().shipments[0]).toMatchObject({ state: 'voided' });

    await event('problem', parcels[0]!);

    expect(await revivedAtOf(parcels[0]!.id)).toEqual(expect.any(Date));
    expect(await problemOf(parcels[0]!.id)).toMatchObject({ state: 'voided', problemAt: null });
  });
});
