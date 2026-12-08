import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';

import { DELIVERY_WEBHOOK_PATH, deliveryProvider } from '@providers/delivery/index.js';
import { asAutomation } from '@db/systemLog.helper.js';
import { applyDeliveryEvents } from '@routes/api/delivery/services/deliveryEvents.service.js';

import { accessCookie } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { CARRIER_SHOP, SIZED, carrierOrder } from '../../../helpers/carrierOrders.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import {
  closeSessions,
  createProduct,
  createUser,
  type TestUser,
} from '../../../helpers/factories.js';
import { watchMail } from '../../../helpers/mail.js';
import { inRoleTx } from '../../../helpers/ownerDb.js';
import { deliveryHarness } from '../../../helpers/providers.js';
import { resetShopSettings, setShopSettings } from '../../../helpers/shopSettings.js';

import type { DeliveryEventKind } from '@providers/delivery/index.js';
import { journalsOf, stepOf } from '../../../helpers/returnLog.js';

// the parcels that do not reach the buyer (decisions 16, 17 and 21 of the delivery, scenarios 31 to
// 35): one going back without a reason, back at the shop or lost waits for the admin, who tells the
// refusal (the units of the parcels coming back only, the moment the admin gives) or opens a
// statement of the lost units on the usual routes; a refusal the carrier tells opens its statement
// itself, with the moment of the event, unless a statement of the buyer holds the units already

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

const box = (orderItemId: number) => ({
  weightGrams: 400,
  lengthMm: 300,
  widthMm: 200,
  heightMm: 50,
  items: [{ orderItemId, quantity: 1 }],
});

type Parcel = { id: number; parcelId: string; reference: string; trackingNumber: string | null };

// an order of a mug and a lamp sent by the carrier: one parcel of both, or two, taken by the carrier
// (all of them, or the ones named: the order is sent once the carrier took them all)
async function sentOrder(two = false, opts: { collect?: number[] } = {}) {
  setShopSettings(CARRIER_SHOP);
  const mug = await createProduct({ price: 10, stock: 5, ...SIZED });
  const lamp = await createProduct({ price: 30, stock: 5, ...SIZED });
  const { buyer, orderId } = await carrierOrder(app, csrf, [
    { variantId: mug.variantId, quantity: 1 },
    { variantId: lamp.variantId, quantity: 1 },
  ]);
  userIds.push(buyer.id);
  const [mugItem, lampItem] = (
    await asAdmin((tx) =>
      tx.orderItem.findMany({ where: { orderId }, orderBy: { id: 'asc' }, select: { id: true } }),
    )
  ).map((one) => one.id);
  const made = await asStaff(`/api/orders/${orderId}/parcels`, {
    ...(two ? { parcels: [{ boxes: [box(mugItem!)] }, { boxes: [box(lampItem!)] }] } : {}),
  });
  expect(made.statusCode).toBe(200);

  const parcels: Parcel[] = (
    await asAdmin((tx) =>
      tx.orderShipment.findMany({
        where: { orderId },
        orderBy: { id: 'asc' },
        select: { id: true, providerParcelId: true, trackingNumber: true },
      }),
    )
  ).map((one) => ({
    id: one.id,
    parcelId: one.providerParcelId!,
    reference: 'x',
    trackingNumber: one.trackingNumber,
  }));
  // a refusal comes neither before the payment nor before the send: the carrier took the parcels
  // at the payment (the provider tells whole seconds), the moments of the refusals are the payment
  const { paidAt } = await asAdmin((tx) =>
    tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { paidAt: true } }),
  );
  const collect = opts.collect ?? parcels.map((_one, index) => index);
  for (const index of collect) await event('collected', parcels[index]!, paidAt!);
  if (collect.length === parcels.length) expect(await statusOf(orderId)).toBe('shipped');
  return { buyer, orderId, mugItem: mugItem!, lampItem: lampItem!, parcels, paidAt: paidAt! };
}

const asStaff = (url: string, payload: Record<string, unknown> = {}) =>
  app.inject({
    method: 'POST',
    url,
    headers: withCsrf(csrf, accessCookie(admin)),
    payload,
  });

async function event(kind: DeliveryEventKind, parcel: Parcel, at?: Date) {
  const res = await app.inject({
    method: 'POST',
    url: DELIVERY_WEBHOOK_PATH,
    headers: harness.webhookHeaders(),
    payload: JSON.stringify(harness.eventBody(kind, parcel, at)),
  });
  expect(res.statusCode).toBe(200);
}

// what another provider tells: the parcel goes back because the buyer refused it; the events of
// a provider are the automation of the delivery, as its webhook runs them
const refusedBy = (parcel: Parcel, at: Date) =>
  asAutomation('delivery.webhook', () =>
    applyDeliveryEvents(
      [
        {
          parcelId: parcel.parcelId,
          reference: parcel.reference,
          kind: 'returning',
          at,
          trackingNumber: parcel.trackingNumber,
          refused: true,
          code: null,
        },
      ],
      { info: jest.fn(), warn: jest.fn(), error: jest.fn() } as never,
    ),
  );

const stateOf = async (shipmentId: number) =>
  (
    await asAdmin((tx) =>
      tx.orderShipment.findUniqueOrThrow({ where: { id: shipmentId }, select: { state: true } }),
    )
  ).state;

const statusOf = async (orderId: number) =>
  (
    await asAdmin((tx) =>
      tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } }),
    )
  ).status;

// the statements of the order with their rows: the item and its units
const statementsOf = (orderId: number) =>
  asAdmin((tx) =>
    tx.orderReturn.findMany({
      where: { orderId },
      orderBy: { id: 'asc' },
      select: {
        source: true,
        basis: true,
        reason: true,
        statedAt: true,
        items: { orderBy: { orderItemId: 'asc' }, select: { orderItemId: true, quantity: true } },
      },
    }),
  );

// the admin tells the refusal of the parcel, at the moment the carrier gives
const tellRefusal = (orderId: number, orderItemId: number, statedAt: Date) =>
  asStaff('/api/returns', {
    orderId,
    items: [{ orderItemId, quantity: 1 }],
    basis: 'withdrawal',
    reason: 'refused',
    statedAt: statedAt.toISOString(),
  });

describe('a parcel that goes back to the shop', () => {
  // decision 13 of the check of the logic: a parcel that goes back, for whatever reason (not
  // collected in time, refused at the door, a wrong address), is a refusal: the system opens the
  // statement of the whole parcel at the moment of the event, and mails the buyer the same way
  it('opens the statement of the system for a parcel that goes back for any reason, at the moment of the event', async () => {
    const { buyer, orderId, mugItem, lampItem, parcels } = await sentOrder();
    const mails = watchMail();

    await event('returning', parcels[0]!);

    expect(await stateOf(parcels[0]!.id)).toBe('returning');
    expect(await statementsOf(orderId)).toEqual([
      {
        source: 'system',
        basis: 'withdrawal',
        reason: 'refused',
        statedAt: expect.any(Date),
        items: [
          { orderItemId: mugItem, quantity: 1 },
          { orderItemId: lampItem, quantity: 1 },
        ],
      },
    ]);
    expect(mails.filter((mail) => mail.to.includes(buyer.email))).toHaveLength(1);
  });

  it('takes only the units of the parcel coming back when another one of the order was delivered', async () => {
    const { orderId, mugItem, lampItem, parcels } = await sentOrder(true);
    await event('delivered', parcels[1]!);

    await event('returning', parcels[0]!);

    expect((await statementsOf(orderId))[0]!.items).toEqual([
      { orderItemId: mugItem, quantity: 1 },
    ]);
    expect(lampItem).not.toBe(mugItem);
  });

  it('lets the admin tell a refusal no event announced: it takes the parcels on their way, not the delivered one', async () => {
    const { orderId, mugItem, lampItem, parcels, paidAt } = await sentOrder(true);
    await event('delivered', parcels[1]!);
    // the provider told nothing of the parcel of the mug: it may skip the state, or never send it
    expect(await stateOf(parcels[0]!.id)).toBe('sent');

    const res = await tellRefusal(orderId, lampItem, paidAt);

    expect(res.statusCode).toBe(201);
    expect((await statementsOf(orderId))[0]!.items).toEqual([
      { orderItemId: mugItem, quantity: 1 },
    ]);
  });

  it('keeps the order shipped when the carrier still delivers a parcel the admin told refused', async () => {
    const { buyer, orderId, mugItem, parcels, paidAt } = await sentOrder();
    expect((await tellRefusal(orderId, mugItem, paidAt)).statusCode).toBe(201);
    const mails = watchMail();

    // answered 200 (event): an error would make the provider post it again for ever
    await event('delivered', parcels[0]!);

    expect(await stateOf(parcels[0]!.id)).toBe('delivered');
    expect(await statusOf(orderId)).toBe('shipped');
    expect(mails.filter((mail) => mail.to.includes(buyer.email))).toEqual([]);
  });

  it('keeps a refusal the carrier tells to the parcels coming back, not the ones still on their way', async () => {
    const { orderId, mugItem, parcels, paidAt } = await sentOrder(true);

    await refusedBy(parcels[0]!, paidAt);

    expect(await statementsOf(orderId)).toEqual([
      expect.objectContaining({
        source: 'system',
        reason: 'refused',
        items: [{ orderItemId: mugItem, quantity: 1 }],
      }),
    ]);
  });

  it('voids no parcel only made for a refusal: its units are the ones of the parcel the carrier took', async () => {
    setShopSettings(CARRIER_SHOP);
    const mug = await createProduct({ price: 10, stock: 5, ...SIZED });
    const { buyer, orderId } = await carrierOrder(app, csrf, [
      { variantId: mug.variantId, quantity: 2 },
    ]);
    userIds.push(buyer.id);
    const { id: item } = await asAdmin((tx) =>
      tx.orderItem.findFirstOrThrow({ where: { orderId }, select: { id: true } }),
    );
    // a mug in each of two parcels: the carrier took the first only
    const made = await asStaff(`/api/orders/${orderId}/parcels`, {
      parcels: [{ boxes: [box(item)] }, { boxes: [box(item)] }],
    });
    expect(made.statusCode).toBe(200);
    const [first, second] = await asAdmin((tx) =>
      tx.orderShipment.findMany({
        where: { orderId },
        orderBy: { id: 'asc' },
        select: { id: true, providerParcelId: true, trackingNumber: true },
      }),
    );
    const { paidAt } = await asAdmin((tx) =>
      tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { paidAt: true } }),
    );
    await event(
      'collected',
      {
        id: first!.id,
        parcelId: first!.providerParcelId!,
        reference: 'x',
        trackingNumber: first!.trackingNumber,
      },
      paidAt!,
    );

    const res = await tellRefusal(orderId, item, paidAt!);

    expect(res.statusCode).toBe(201);
    expect((await statementsOf(orderId))[0]!.items).toEqual([{ orderItemId: item, quantity: 1 }]);
    expect(await stateOf(second!.id)).toBe('created');
  });

  it('opens the statement of a refusal the carrier tells itself, at its moment, and mails the buyer', async () => {
    const { buyer, orderId, mugItem, lampItem, parcels, paidAt } = await sentOrder();
    const mails = watchMail();

    await refusedBy(parcels[0]!, paidAt);

    expect(await stateOf(parcels[0]!.id)).toBe('returning');
    expect(await statementsOf(orderId)).toEqual([
      {
        source: 'system',
        basis: 'withdrawal',
        reason: 'refused',
        statedAt: paidAt,
        items: [
          { orderItemId: mugItem, quantity: 1 },
          { orderItemId: lampItem, quantity: 1 },
        ],
      },
    ]);
    expect(mails.filter((mail) => mail.to.includes(buyer.email))).toHaveLength(1);
    // the statement is the work of the system: a line of the system log, beside the one of the parcel
    const journals = await journalsOf(orderId);
    expect(journals.system).toEqual([
      ['return.system_create', 'delivery.webhook', ['return.create']],
    ]);
    expect(stepOf(journals.steps, 'return.create')).toMatchObject({
      actorId: null,
      said: { source: 'system', reason: 'refused' },
    });

    // the same event again: nothing more
    await refusedBy(parcels[0]!, paidAt);
    expect(await statementsOf(orderId)).toHaveLength(1);
  });

  it('leaves the statement of a buyer who withdrew while it was on its way: the parcel only goes back', async () => {
    const { buyer, orderId, parcels, paidAt } = await sentOrder();
    const withdrawn = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/withdrawal`,
      headers: withCsrf(csrf, accessCookie(buyer)),
      payload: {},
    });
    expect(withdrawn.statusCode).toBe(201);

    await refusedBy(parcels[0]!, paidAt);

    expect(await stateOf(parcels[0]!.id)).toBe('returning');
    expect((await statementsOf(orderId)).map((one) => one.source)).toEqual(['account']);
  });

  // decision 10 of the second check: the provider tells the last state it saw, so a parcel may be
  // back at the shop with no event of its way back: it is the same refusal, the system opens the
  // statement of the whole parcel and mails the buyer
  it('is back at the shop with no event of its way back: the system opens the statement the same way', async () => {
    const { buyer, orderId, mugItem, lampItem, parcels } = await sentOrder();
    const mails = watchMail();

    await event('returned', parcels[0]!);

    expect(await stateOf(parcels[0]!.id)).toBe('returned');
    expect(await statementsOf(orderId)).toEqual([
      {
        source: 'system',
        basis: 'withdrawal',
        reason: 'refused',
        statedAt: expect.any(Date),
        items: [
          { orderItemId: mugItem, quantity: 1 },
          { orderItemId: lampItem, quantity: 1 },
        ],
      },
    ]);
    expect(mails.filter((mail) => mail.to.includes(buyer.email))).toHaveLength(1);
  });

  it('opens one statement for a parcel that goes back and then is back', async () => {
    const { orderId, parcels } = await sentOrder();

    await event('returning', parcels[0]!);
    await event('returned', parcels[0]!);

    expect(await stateOf(parcels[0]!.id)).toBe('returned');
    expect(await statementsOf(orderId)).toHaveLength(1);
  });

  // the contract may say the buyer pays the way back of a withdrawal: a parcel that went back is not
  // such a way back, the shop keeps nothing of the money for it
  it('keeps nothing for the way back of a parcel that went back, whoever the contract says pays it', async () => {
    const { orderId, parcels } = await sentOrder();
    // the contract of the order says the buyer pays the way back (a column only the confirmation writes)
    await inRoleTx(
      'postgres',
      (db) =>
        db.rows(
          `update cartlify.orders
           set "returnShippingPaidBy" = 'buyer', "withdrawalDays" = coalesce("withdrawalDays", 14)
           where id = $1`,
          orderId,
        ),
      { commit: true },
    );
    await event('returning', parcels[0]!);
    await event('returned', parcels[0]!);
    const [made] = await asAdmin((tx) =>
      tx.orderReturn.findMany({
        where: { orderId },
        select: { id: true, items: { select: { id: true, quantity: true } } },
      }),
    );
    // the goods are back on the shelf, their money is the shop's to give
    const received = await asStaff(`/api/returns/${made!.id}/receive`, {
      parcel: { cost: 0 },
      results: made!.items.map((row) => ({
        itemId: row.id,
        quantity: row.quantity,
        goods: 'to_stock',
      })),
    });
    expect(received.statusCode).toBe(200);

    const res = await asStaff(`/api/returns/${made!.id}/refund`, { returnShippingDeduction: 1 });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ errorCode: 'RETURN_DEDUCTION_NOT_ALLOWED' });
  });
});

describe('an order whose parcels end differently', () => {
  // the way back opened the refusal of the system (decision 13 of the check of the logic): the
  // parcel is delivered, the order waits for the admin with the open refusal, as one the admin told
  // (the alert parcels_ahead_of_order)
  it('delivers a parcel that went back and reached the buyer after all, the order waits for the admin', async () => {
    const { orderId, parcels } = await sentOrder();
    await event('returning', parcels[0]!);

    await event('delivered', parcels[0]!);

    expect(await stateOf(parcels[0]!.id)).toBe('delivered');
    expect(await statusOf(orderId)).toBe('shipped');
    expect((await statementsOf(orderId)).map((one) => one.reason)).toEqual(['refused']);
  });

  it('is delivered by the parcel that reached the buyer once a statement holds the units of the lost one', async () => {
    const { orderId, mugItem, parcels } = await sentOrder(true);
    await event('delivered', parcels[1]!);
    await event('lost', parcels[0]!);
    // the lost mug is in no statement yet: the admin has to tell what became of it
    expect(await statusOf(orderId)).toBe('shipped');

    const mails = watchMail();
    const res = await asStaff('/api/returns', {
      orderId,
      items: [{ orderItemId: mugItem, quantity: 1 }],
      basis: 'other',
      reason: 'not_delivered',
    });

    expect(res.statusCode).toBe(201);
    expect(await statusOf(orderId)).toBe('delivered');
    // the delivery is a step of the statement the admin made, in the one line of it
    const journals = await journalsOf(orderId);
    expect(journals.admin).toEqual([
      ['return.create', admin.id, ['return.create', 'return.order_status']],
    ]);
    expect(stepOf(journals.steps, 'return.order_status').said).toEqual({
      status: ['shipped', 'delivered'],
    });

    // the buyer reads that the money of the lost mug comes back, and that the lamp is delivered,
    // the mug in the return, never why
    const code = res.json().code as string;
    const statement = mails.find((mail) => mail.subject.includes('Return of order'))!;
    expect(statement.text).toContain('goes back the way you paid');
    expect(statement.text).not.toContain('Please send the goods back');
    expect(statement.text).not.toContain('Reason:');
    const delivered = mails.find((mail) => mail.subject.includes('is delivered'))!;
    expect(delivered.text.split('\n').filter((line) => / x \d+ = /.test(line))).toHaveLength(1);
    expect(delivered.text).toContain(`The other items of the order are in return ${code}.`);
  });

  // the refusal of the parcel that went back closes with its goods in and its money back: the order
  // follows the parcel that reached the buyer, and the buyer is mailed it is delivered, with the end
  // of the period (decision 6 of the final check of the logic, the mails of the moves of the order)
  it('is delivered by the parcel that reached the buyer once the refusal of the other closes, and mails the buyer', async () => {
    const { buyer, orderId, parcels } = await sentOrder(true);
    await event('delivered', parcels[1]!);
    await event('returning', parcels[0]!);
    await event('returned', parcels[0]!);
    expect(await statusOf(orderId)).toBe('shipped');
    const [refusal] = await asAdmin((tx) =>
      tx.orderReturn.findMany({
        where: { orderId, reason: 'refused' },
        select: { id: true, items: { select: { id: true, quantity: true } } },
      }),
    );
    const received = await asStaff(`/api/returns/${refusal!.id}/receive`, {
      parcel: { buyerPaid: 0 },
      results: refusal!.items.map((item) => ({
        itemId: item.id,
        quantity: item.quantity,
        goods: 'to_stock',
      })),
    });
    expect(received.statusCode).toBe(200);
    expect(await statusOf(orderId)).toBe('shipped');
    const mails = watchMail();

    const root = await createUser({ role: 'ROOT' });
    userIds.push(root.id);
    const back = await app.inject({
      method: 'POST',
      url: `/api/returns/${refusal!.id}/refund/outside`,
      headers: withCsrf(csrf, accessCookie(root)),
      payload: { method: 'bank_transfer', note: 'REFUSED-1', at: new Date().toISOString() },
    });

    expect(back.statusCode).toBe(200);
    expect(await statusOf(orderId)).toBe('delivered');
    const delivered = mails.find(
      (mail) => mail.to.includes(buyer.email) && mail.subject.includes('is delivered'),
    )!;
    expect(delivered.text).toContain(
      'You may withdraw from the contract without giving a reason until',
    );
    expect(
      mails.filter(
        (mail) => mail.to.includes(buyer.email) && mail.subject.includes('is delivered'),
      ),
    ).toHaveLength(1);
  });

  it('keeps an order no parcel of which reached the buyer sent, and cancels it once its money is back', async () => {
    const { orderId, mugItem, lampItem, parcels } = await sentOrder(true);
    await event('lost', parcels[0]!);
    await event('lost', parcels[1]!);

    const res = await asStaff('/api/returns', {
      orderId,
      items: [
        { orderItemId: mugItem, quantity: 1 },
        { orderItemId: lampItem, quantity: 1 },
      ],
      basis: 'other',
      reason: 'not_delivered',
    });
    expect(res.statusCode).toBe(201);
    expect(await statusOf(orderId)).toBe('shipped');

    // nothing comes back from the buyer: the admin confirms the statement in place of a proof of a
    // parcel (the decision is theirs), root gives the money back outside the app, the admin says the
    // goods are lost: the statement closes, the whole order is back, it is cancelled
    const returnId = res.json().id as number;
    const confirmed = await asStaff(`/api/returns/${returnId}/proof/confirm`, { buyerPaid: 0 });
    expect(confirmed.statusCode).toBe(200);
    const root = await createUser({ role: 'ROOT' });
    userIds.push(root.id);
    const back = await app.inject({
      method: 'POST',
      url: `/api/returns/${returnId}/refund/outside`,
      headers: withCsrf(csrf, accessCookie(root)),
      payload: { method: 'bank_transfer', note: 'NOT-DELIVERED-1', at: new Date().toISOString() },
    });
    expect(back.statusCode).toBe(200);
    expect(await statusOf(orderId)).toBe('shipped');
    const lost = await asStaff(`/api/returns/${returnId}/receive`, {
      results: (back.json().items as { id: number; quantity: number }[]).map((item) => ({
        itemId: item.id,
        quantity: item.quantity,
        goods: 'lost',
      })),
    });
    expect(lost.statusCode).toBe(200);
    expect(await statusOf(orderId)).toBe('cancelled');
  });
});

// the carrier took one parcel of two (the order is shipped with it, decision 6 of the final check
// of the logic) and lost it; the statement of its goods closed with them lost while the other parcel
// waited: the order stays shipped, and goes on once the carrier takes the parcel left (the unit of
// the lost parcel travelled, it still counts in its parcel)
describe('a parcel the carrier lost while the other waits', () => {
  it('keeps the order sent until the carrier takes the parcel left', async () => {
    const { orderId, mugItem, parcels } = await sentOrder(true, { collect: [0] });
    expect(await statusOf(orderId)).toBe('shipped');
    await event('lost', parcels[0]!);

    const res = await asStaff('/api/returns', {
      orderId,
      items: [{ orderItemId: mugItem, quantity: 1 }],
      basis: 'other',
      reason: 'not_delivered',
    });
    expect(res.statusCode).toBe(201);
    const returnId = res.json().id as number;
    expect(
      (await asStaff(`/api/returns/${returnId}/proof/confirm`, { buyerPaid: 0 })).statusCode,
    ).toBe(200);
    const root = await createUser({ role: 'ROOT' });
    userIds.push(root.id);
    const back = await app.inject({
      method: 'POST',
      url: `/api/returns/${returnId}/refund/outside`,
      headers: withCsrf(csrf, accessCookie(root)),
      payload: { method: 'bank_transfer', note: 'LOST-PARCEL-1', at: new Date().toISOString() },
    });
    expect(back.statusCode).toBe(200);
    const lost = await asStaff(`/api/returns/${returnId}/receive`, {
      results: (back.json().items as { id: number; quantity: number }[]).map((item) => ({
        itemId: item.id,
        quantity: item.quantity,
        goods: 'lost',
      })),
    });
    expect(lost.statusCode).toBe(200);
    expect(await statusOf(orderId)).toBe('shipped');

    await event('collected', parcels[1]!);

    expect(await statusOf(orderId)).toBe('shipped');
  });
});

describe('a statement of goods that never reached the buyer', () => {
  it('refuses a withdrawal: the shop says it, the buyer withdrew nothing', async () => {
    const { orderId, mugItem } = await sentOrder();

    const res = await asStaff('/api/returns', {
      orderId,
      items: [{ orderItemId: mugItem, quantity: 1 }],
      basis: 'withdrawal',
      reason: 'not_delivered',
    });

    expect([res.statusCode, res.json().errorCode]).toEqual([400, 'RETURN_REASON_INVALID']);
  });

  // the goods of an order not sent are on the shelf: that is a cancel of the shop (shop_cancel)
  it('refuses an order that was not sent', async () => {
    setShopSettings(CARRIER_SHOP);
    const mug = await createProduct({ price: 10, stock: 5, ...SIZED });
    const { buyer, orderId } = await carrierOrder(app, csrf, [
      { variantId: mug.variantId, quantity: 1 },
    ]);
    userIds.push(buyer.id);
    const item = await asAdmin((tx) =>
      tx.orderItem.findFirstOrThrow({ where: { orderId }, select: { id: true } }),
    );

    const res = await asStaff('/api/returns', {
      orderId,
      items: [{ orderItemId: item.id, quantity: 1 }],
      basis: 'other',
      reason: 'not_delivered',
    });

    expect([res.statusCode, res.json().errorCode]).toEqual([409, 'RETURN_ORDER_NOT_RETURNABLE']);
  });
});

describe('a parcel the carrier lost', () => {
  it('waits for the admin, who opens a statement of its units', async () => {
    const { orderId, mugItem, parcels } = await sentOrder();

    await event('lost', parcels[0]!);

    expect(await stateOf(parcels[0]!.id)).toBe('lost');
    expect(await statusOf(orderId)).toBe('shipped');
    const res = await asStaff('/api/returns', {
      orderId,
      items: [{ orderItemId: mugItem, quantity: 1 }],
      basis: 'other',
      reason: 'other',
    });
    expect(res.statusCode).toBe(201);
    expect(await statementsOf(orderId)).toEqual([
      expect.objectContaining({ basis: 'other', reason: 'other' }),
    ]);
  });
});
