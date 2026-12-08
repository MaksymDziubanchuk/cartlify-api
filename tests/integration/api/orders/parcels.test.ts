import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';

import { deliveryProvider } from '@providers/delivery/index.js';

import { deliveryHarness } from '../../../helpers/providers.js';

import { accessCookie } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { cancelPaidOrder } from '../../../helpers/cancel.js';
import {
  CARRIER_SHOP,
  CARRIERS,
  MADRID,
  SENDER,
  SIZED,
  carrierOrder,
} from '../../../helpers/carrierOrders.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import {
  closeSessions,
  createProduct,
  createUser,
  type TestUser,
} from '../../../helpers/factories.js';
import { takeLogs } from '../../../helpers/logs.js';
import {
  holdForReview,
  placeOrder,
  shippingCostOf,
  seenStatusOf,
  stepParcel,
} from '../../../helpers/orders.js';
import { resetShopSettings, setShopSettings } from '../../../helpers/shopSettings.js';
import { resetShopCountries, withCustoms } from '../../../helpers/shopCountries.js';
import {
  MOCK_CARRIERS,
  blankShippyPro,
  breakShippyPro,
  mockParcel,
  refuseNextParcel,
  resetShippyPro,
  useCarriers,
  watchShippyPro,
} from '../../../helpers/shippyPro.js';

// The parcels of an order of a carrier of the delivery provider (decisions 4, 22, 37, 38, 10 of the
// delivery): the draft of one parcel and one box, the parcels an admin makes when the goods are packed
// (the label, the number of the carrier, the price of the provider as the cost of the send), what
// refuses them, a repeat that finds a parcel made before an answer got lost, another carrier when the
// one picked is gone, the parcels of many orders, the void to make them again, and the order of a
// carrier sent and delivered by hand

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

afterEach(() => {
  jest.restoreAllMocks();
  resetShopSettings();
  resetShopCountries();
});

afterAll(async () => {
  try {
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

const asStaff = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) =>
  app.inject({
    method,
    url,
    headers: withCsrf(csrf, accessCookie(admin)),
    // a post with nothing to say sends an empty body
    ...(payload !== undefined
      ? { payload: payload as Record<string, unknown> }
      : method === 'POST'
        ? { payload: {} }
        : {}),
  });

// a paid order of a carrier: two mugs and a lamp, 1.2 kg in one box
async function paidOrder(
  carrier: keyof typeof CARRIERS = 'MockExpress',
  address: typeof MADRID = MADRID,
) {
  setShopSettings(CARRIER_SHOP);
  const mug = await createProduct({ price: 10, stock: 5, ...SIZED });
  const lamp = await createProduct({ price: 30, stock: 5, ...SIZED });
  const { buyer, orderId } = await carrierOrder(
    app,
    csrf,
    [
      { variantId: mug.variantId, quantity: 2 },
      { variantId: lamp.variantId, quantity: 1 },
    ],
    { carrier, address },
  );
  userIds.push(buyer.id);
  const items = await asAdmin((tx) =>
    tx.orderItem.findMany({ where: { orderId }, orderBy: { id: 'asc' }, select: { id: true } }),
  );
  return { buyer, orderId, mugItem: items[0]!.id, lampItem: items[1]!.id };
}

const parcelsOf = (orderId: number) =>
  asAdmin((tx) =>
    tx.orderShipment.findMany({
      where: { orderId, returnId: null },
      orderBy: { id: 'asc' },
      select: { id: true, state: true, providerParcelId: true },
    }),
  );

const statusOf = async (orderId: number) =>
  (
    await asAdmin((tx) =>
      tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } }),
    )
  ).status;

const box = (items: { orderItemId: number; quantity: number }[]) => ({
  weightGrams: 700,
  lengthMm: 300,
  widthMm: 200,
  heightMm: 100,
  items,
});

describe('GET /api/orders/:orderId/parcels/draft', () => {
  it('gives one parcel of one box of every unit with its weight and sizes, and the carrier', async () => {
    const { orderId, mugItem, lampItem } = await paidOrder();

    const res = await asStaff('GET', `/api/orders/${orderId}/parcels/draft`);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      carrier: CARRIERS.MockExpress,
      parcels: [
        {
          boxes: [
            {
              weightGrams: 1200,
              lengthMm: 300,
              widthMm: 200,
              heightMm: 150,
              items: [
                { orderItemId: mugItem, quantity: 2 },
                { orderItemId: lampItem, quantity: 1 },
              ],
            },
          ],
        },
      ],
    });
  });
});

describe('GET /api/orders/:orderId/carriers', () => {
  it('lists the carriers of the provider for the order now, the cheapest first, with their cost', async () => {
    const { orderId } = await paidOrder('MockExpress', { ...MADRID, house: '31' });

    const res = await asStaff('GET', `/api/orders/${orderId}/carriers`);

    expect(res.statusCode).toBe(200);
    expect(res.json().carriers).toEqual([
      { carrier: CARRIERS.Generic, label: expect.any(String), days: expect.any(String), price: 4 },
      {
        carrier: CARRIERS.MockExpress,
        label: expect.any(String),
        days: expect.any(String),
        price: 6.5,
      },
    ]);
  });

  it('is of the staff, of an order there is, and of an order of a carrier', async () => {
    const { buyer, orderId } = await paidOrder();
    const manual = await placeOrder(app, csrf, buyer, await createProduct({ price: 10 }), 'paid');

    const byBuyer = await app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}/carriers`,
      headers: withCsrf(csrf, accessCookie(buyer)),
    });
    expect(byBuyer.statusCode).toBe(403);
    expect((await asStaff('GET', '/api/orders/2000000000/carriers')).statusCode).toBe(404);
    const notCarrier = await asStaff('GET', `/api/orders/${manual}/carriers`);
    expect(notCarrier.statusCode).toBe(409);
    expect(notCarrier.json()).toMatchObject({ errorCode: 'ORDER_NOT_BY_CARRIER' });
  });

  it('is unavailable while the provider does not answer', async () => {
    const { orderId } = await paidOrder();
    breakShippyPro('unreachable');

    const res = await asStaff('GET', `/api/orders/${orderId}/carriers`);

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ errorCode: 'DELIVERY_PROVIDER_UNAVAILABLE' });
    takeLogs({ errorCode: 'DELIVERY_PROVIDER_UNAVAILABLE' });
  });
});

describe('POST /api/orders/:orderId/parcels', () => {
  it('refuses an order of another method (409 ORDER_NOT_BY_CARRIER), whose carrier is not changed either (400 DELIVERY_CARRIER_NOT_ALLOWED)', async () => {
    const buyer = await createUser();
    userIds.push(buyer.id);
    const manual = await placeOrder(app, csrf, buyer, await createProduct({ price: 10 }), 'paid');
    setShopSettings(CARRIER_SHOP);
    const calls = watchShippyPro();

    const res = await asStaff('POST', `/api/orders/${manual}/parcels`);

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ errorCode: 'ORDER_NOT_BY_CARRIER' });
    const carrier = await asStaff('PATCH', `/api/orders/${manual}/delivery`, {
      carrier: CARRIERS.MockExpress,
    });
    expect(carrier.statusCode).toBe(400);
    expect(carrier.json()).toMatchObject({ errorCode: 'DELIVERY_CARRIER_NOT_ALLOWED' });
    expect(calls).toEqual([]);
  });

  it('refuses while the server has no key of the provider (409 DELIVERY_PROVIDER_NOT_CONFIGURED)', async () => {
    const { orderId } = await paidOrder();
    const harness = deliveryHarness[deliveryProvider.name];

    const res = await harness.withoutKey(() => asStaff('POST', `/api/orders/${orderId}/parcels`));

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ errorCode: 'DELIVERY_PROVIDER_NOT_CONFIGURED' });
    expect(await parcelsOf(orderId)).toEqual([]);
  });

  // an order of a carrier follows its parcels: no send by hand, no step of its status
  it('keeps an order of a carrier from being sent by hand: its parcels are made by the provider', async () => {
    const { orderId } = await paidOrder();

    const send = await asStaff('POST', `/api/orders/${orderId}/shipments`);
    const step = await asStaff('PATCH', `/api/orders/${orderId}/status`, {
      from: await seenStatusOf(orderId),
      status: 'shipped',
    });

    expect(send.statusCode).toBe(400);
    expect(send.json()).toMatchObject({ errorCode: 'SHIPMENT_NOT_ALLOWED' });
    expect(step.statusCode).toBe(409);
    expect(step.json()).toMatchObject({ errorCode: 'ORDER_STATUS_FOLLOWS_PARCELS' });
    expect(await statusOf(orderId)).toBe('paid');
  });

  it('makes the parcel of the draft: its label, its numbers, its cost; the order stays paid', async () => {
    const { orderId } = await paidOrder();
    const calls = watchShippyPro();

    const res = await asStaff('POST', `/api/orders/${orderId}/parcels`);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ made: [expect.any(Number)], failed: null });
    const [parcel] = res.json().order.shipments;
    expect(parcel).toMatchObject({
      state: 'created',
      carrier: 'MockExpress',
      trackingNumber: expect.stringMatching(/^MX\d+$/),
      trackingUrl: expect.stringMatching(/^https:\/\//),
      labelUrl: expect.stringMatching(/^https:\/\//),
      shippedAt: null,
    });
    expect(parcel.boxes).toHaveLength(1);
    expect(parcel.boxes[0].trackingNumber).toMatch(/^MX\d+-1$/);
    // what the provider priced it at: MockExpress, 1.2 kg
    expect(await shippingCostOf(parcel.id)).toBe(6.5);
    expect(await statusOf(orderId)).toBe('paid');

    // the provider was asked with the address of the shop and the buyer, by our number
    const ship = calls.find((call) => call.method === 'Ship')!;
    expect(ship.params).toMatchObject({
      TransactionID: `${orderId}-1`,
      CarrierName: 'MockExpress',
      CarrierID: 7001,
      from_address: { city: SENDER.city, phone: '34960000000' },
      to_address: { city: MADRID.city, name: 'Ana Garcia', phone: '34910000000' },
    });

    const lines = await asAdmin((tx) =>
      tx.adminAuditLog.findMany({
        where: { entityType: 'order', entityId: orderId, event: 'order.parcel_create' },
        select: { actorId: true },
      }),
    );
    expect(lines).toEqual([{ actorId: admin.id }]);
  });

  it('makes two parcels the admin laid out, each with its boxes', async () => {
    const { orderId, mugItem, lampItem } = await paidOrder();

    const res = await asStaff('POST', `/api/orders/${orderId}/parcels`, {
      parcels: [
        { boxes: [box([{ orderItemId: mugItem, quantity: 2 }])] },
        { boxes: [box([{ orderItemId: lampItem, quantity: 1 }])] },
      ],
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().made).toHaveLength(2);
    expect((await parcelsOf(orderId)).map((one) => one.state)).toEqual(['created', 'created']);
  });

  it('refuses boxes that do not hold every unit, and makes nothing', async () => {
    const { orderId, mugItem } = await paidOrder();
    const calls = watchShippyPro();

    const res = await asStaff('POST', `/api/orders/${orderId}/parcels`, {
      parcels: [{ boxes: [box([{ orderItemId: mugItem, quantity: 2 }])] }],
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'PARCEL_ITEMS_MISMATCH' });
    expect(calls).toEqual([]);
  });

  it('refuses a box without its weight and sizes: a carrier needs them', async () => {
    const { orderId, mugItem, lampItem } = await paidOrder();

    const res = await asStaff('POST', `/api/orders/${orderId}/parcels`, {
      parcels: [
        {
          boxes: [
            {
              items: [
                { orderItemId: mugItem, quantity: 2 },
                { orderItemId: lampItem, quantity: 1 },
              ],
            },
          ],
        },
      ],
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'PARCEL_BOX_SIZES_REQUIRED' });
  });

  it('tells the reason of a carrier that refuses, makes nothing, and makes it after the fix', async () => {
    const { orderId } = await paidOrder();
    refuseNextParcel('No street found');

    const refused = await asStaff('POST', `/api/orders/${orderId}/parcels`);

    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({
      errorCode: 'DELIVERY_PARCEL_REFUSED',
      details: { message: 'No street found' },
    });
    expect(await parcelsOf(orderId)).toEqual([]);
    expect(await statusOf(orderId)).toBe('paid');

    // the admin corrects the address and makes it again
    const fixed = await asStaff('PATCH', `/api/orders/${orderId}/delivery`, {
      address: { ...MADRID, street: 'Calle de Alcala' },
    });
    expect(fixed.statusCode).toBe(200);
    const again = await asStaff('POST', `/api/orders/${orderId}/parcels`);
    expect(again.statusCode).toBe(200);
  });

  it('takes a parcel the provider made before its answer got lost, and makes no second one', async () => {
    const { orderId, mugItem, lampItem } = await paidOrder();
    // the provider made the parcel of the first try; its answer never came back
    await deliveryProvider.createParcel(
      {
        reference: `${orderId}-1`,
        option: {
          carrierName: 'MockExpress',
          carrierService: 'Express',
          connection: '7001',
        },
        from: { ...SENDER, email: SENDER.email },
        to: { ...MADRID, name: 'Ana Garcia', apartment: null, phone: '+34910000000', email: null },
        boxes: [{ weightGrams: 1200, lengthMm: 300, widthMm: 200, heightMm: 150 }],
        contents: 'Goods',
        declaredValue: 50,
        customs: null,
        taxNumber: null,
      },
      { warn: () => undefined },
    );
    const calls = watchShippyPro();

    const res = await asStaff('POST', `/api/orders/${orderId}/parcels`, {
      parcels: [
        {
          boxes: [
            {
              ...box([
                { orderItemId: mugItem, quantity: 2 },
                { orderItemId: lampItem, quantity: 1 },
              ]),
              weightGrams: 1200,
            },
          ],
        },
      ],
    });

    expect(res.statusCode).toBe(200);
    expect(calls.filter((call) => call.method === 'Ship')).toEqual([]);
    expect((await parcelsOf(orderId)).length).toBe(1);
  });

  // the answer of the first try got lost, then the admin corrected the address: the parcel the
  // provider made carries the old one, so the change voids it and the next try makes a new label
  it('voids a parcel made before its answer got lost once the address changed, and makes a new one', async () => {
    const { orderId, mugItem, lampItem } = await paidOrder();
    await deliveryProvider.createParcel(
      {
        reference: `${orderId}-1`,
        option: {
          carrierName: 'MockExpress',
          carrierService: 'Express',
          connection: '7001',
        },
        from: { ...SENDER, email: SENDER.email },
        to: { ...MADRID, name: 'Ana Garcia', apartment: null, phone: '+34910000000', email: null },
        boxes: [{ weightGrams: 1200, lengthMm: 300, widthMm: 200, heightMm: 150 }],
        contents: 'Goods',
        declaredValue: 50,
        customs: null,
        taxNumber: null,
      },
      { warn: () => undefined },
    );
    const calls = watchShippyPro();

    const changed = await asStaff('PATCH', `/api/orders/${orderId}/delivery`, {
      address: { ...MADRID, apartment: '4B' },
    });
    const res = await asStaff('POST', `/api/orders/${orderId}/parcels`, {
      parcels: [
        {
          boxes: [
            {
              ...box([
                { orderItemId: mugItem, quantity: 2 },
                { orderItemId: lampItem, quantity: 1 },
              ]),
              weightGrams: 1200,
            },
          ],
        },
      ],
    });

    expect(changed.statusCode).toBe(200);
    expect(res.statusCode).toBe(200);
    // the old label is voided, a new one is made
    expect(calls.filter((call) => call.method === 'VoidShipments')).toHaveLength(1);
    expect(calls.filter((call) => call.method === 'Ship')).toHaveLength(1);
    expect((await parcelsOf(orderId)).length).toBe(1);
    expect(takeLogs({ msg: 'a parcel not kept was voided at the provider' })).toHaveLength(1);
  });

  // the provider is likely out of reach at the moment of the change too (its lost answer began the
  // story): the parcel made before is not looked for then, and the next try must not take its label
  // with the old address just because its boxes are the same
  it('voids a parcel made before the address changed also when the provider was out of reach at the change', async () => {
    const { orderId, mugItem, lampItem } = await paidOrder();
    await deliveryProvider.createParcel(
      {
        reference: `${orderId}-1`,
        option: {
          carrierName: 'MockExpress',
          carrierService: 'Express',
          connection: '7001',
        },
        from: { ...SENDER, email: SENDER.email },
        to: { ...MADRID, name: 'Ana Garcia', apartment: null, phone: '+34910000000', email: null },
        boxes: [{ weightGrams: 1200, lengthMm: 300, widthMm: 200, heightMm: 150 }],
        contents: 'Goods',
        declaredValue: 50,
        customs: null,
        taxNumber: null,
      },
      { warn: () => undefined },
    );

    breakShippyPro('unreachable');
    const changed = await asStaff('PATCH', `/api/orders/${orderId}/delivery`, {
      address: { ...MADRID, apartment: '4B' },
    });
    expect(
      takeLogs({ msg: 'a parcel made before the change of the delivery was not looked for' }),
    ).toHaveLength(1);
    resetShippyPro();
    const calls = watchShippyPro();
    const res = await asStaff('POST', `/api/orders/${orderId}/parcels`, {
      parcels: [
        {
          boxes: [
            {
              ...box([
                { orderItemId: mugItem, quantity: 2 },
                { orderItemId: lampItem, quantity: 1 },
              ]),
              weightGrams: 1200,
            },
          ],
        },
      ],
    });

    expect(changed.statusCode).toBe(200);
    expect(res.statusCode).toBe(200);
    // the old label is voided, a new one is made
    expect(calls.filter((call) => call.method === 'VoidShipments')).toHaveLength(1);
    expect(calls.filter((call) => call.method === 'Ship')).toHaveLength(1);
    expect((await parcelsOf(orderId)).length).toBe(1);
    expect(takeLogs({ msg: 'a parcel not kept was voided at the provider' })).toHaveLength(1);
    // the order forgets the number once the parcel under it is dealt with
    const delivery = await asAdmin((tx) =>
      tx.orderDelivery.findUniqueOrThrow({
        where: { orderId },
        select: { staleParcelRef: true },
      }),
    );
    expect(delivery.staleParcelRef).toBeNull();
  });

  // the label made before the change is found at the next try, its carrier cannot void it, and the
  // order cannot keep it among its labels not kept either (here the provider gives a label the
  // database refuses to write): a new parcel under the same number would never match the mark again,
  // so none is made, the answer is the one of a provider out of reach and the mark waits for the next
  // try (fable-recheck4, 16 (1))
  it('makes no parcel while the label made before the change is neither voided nor kept on the order', async () => {
    const { orderId } = await paidOrder();
    const old = await deliveryProvider.createParcel(
      {
        reference: `${orderId}-1`,
        option: {
          carrierName: 'MockExpress',
          carrierService: 'Express',
          connection: '7001',
        },
        from: { ...SENDER, email: SENDER.email },
        to: { ...MADRID, name: 'Ana Garcia', apartment: null, phone: '+34910000000', email: null },
        boxes: [{ weightGrams: 1200, lengthMm: 300, widthMm: 200, heightMm: 150 }],
        contents: 'Goods',
        declaredValue: 50,
        customs: null,
        taxNumber: null,
      },
      { warn: () => undefined },
    );
    breakShippyPro('unreachable');
    const changed = await asStaff('PATCH', `/api/orders/${orderId}/delivery`, {
      address: { ...MADRID, apartment: '4B' },
    });
    expect(changed.statusCode).toBe(200);
    expect(
      takeLogs({ msg: 'a parcel made before the change of the delivery was not looked for' }),
    ).toHaveLength(1);
    resetShippyPro();
    jest.spyOn(deliveryProvider, 'findParcel').mockResolvedValueOnce({ ...old, parcelId: ' ' });
    jest.spyOn(deliveryProvider, 'voidParcel').mockResolvedValueOnce('unsupported');
    const calls = watchShippyPro();

    const res = await asStaff('POST', `/api/orders/${orderId}/parcels`);

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ errorCode: 'DELIVERY_PROVIDER_UNAVAILABLE' });
    expect(takeLogs({ errorCode: 'DELIVERY_PROVIDER_UNAVAILABLE' })).toHaveLength(1);
    expect(
      takeLogs({
        msg: 'a parcel made at the provider was not kept: cancel it in the dashboard of the carrier',
      }),
    ).toHaveLength(1);
    expect(takeLogs({ msg: 'a label not kept was not written on its order' })).toHaveLength(1);
    expect(calls.filter((call) => call.method === 'Ship')).toEqual([]);
    expect(await parcelsOf(orderId)).toEqual([]);
    const delivery = await asAdmin((tx) =>
      tx.orderDelivery.findUniqueOrThrow({
        where: { orderId },
        select: { staleParcelRef: true },
      }),
    );
    expect(delivery.staleParcelRef).toBe(`${orderId}-1`);
  });

  // an order made manual while the provider was out of reach has no try of its parcels that would
  // look for the label made before: the next change of its delivery looks for it, whatever the
  // method now, with the carrier of the mark (fable-recheck4, 16)
  it('voids a parcel made before the order turned manual at the next change of its delivery', async () => {
    const { orderId } = await paidOrder();
    await deliveryProvider.createParcel(
      {
        reference: `${orderId}-1`,
        option: {
          carrierName: 'MockExpress',
          carrierService: 'Express',
          connection: '7001',
        },
        from: { ...SENDER, email: SENDER.email },
        to: { ...MADRID, name: 'Ana Garcia', apartment: null, phone: '+34910000000', email: null },
        boxes: [{ weightGrams: 1200, lengthMm: 300, widthMm: 200, heightMm: 150 }],
        contents: 'Goods',
        declaredValue: 50,
        customs: null,
        taxNumber: null,
      },
      { warn: () => undefined },
    );

    breakShippyPro('unreachable');
    const manual = await asStaff('PATCH', `/api/orders/${orderId}/delivery`, { method: 'manual' });
    expect(manual.statusCode).toBe(200);
    expect(
      takeLogs({ msg: 'a parcel made before the change of the delivery was not looked for' }),
    ).toHaveLength(1);
    resetShippyPro();
    const calls = watchShippyPro();
    const again = await asStaff('PATCH', `/api/orders/${orderId}/delivery`, {
      address: { ...MADRID, apartment: '4C' },
    });

    expect(again.statusCode).toBe(200);
    expect(calls.filter((call) => call.method === 'VoidShipments')).toHaveLength(1);
    expect(takeLogs({ msg: 'a parcel not kept was voided at the provider' })).toHaveLength(1);
    const delivery = await asAdmin((tx) =>
      tx.orderDelivery.findUniqueOrThrow({
        where: { orderId },
        select: { staleParcelRef: true },
      }),
    );
    expect(delivery.staleParcelRef).toBeNull();
  });

  // a parcel made before the address changed whose carrier cannot be asked to void it: the order
  // keeps it among the labels not kept, and the next try never takes that label with the old address
  // (its boxes are the same), it makes a new one
  it('never takes a label not kept, made before the address changed, though its boxes are the same', async () => {
    const { orderId, mugItem, lampItem } = await paidOrder('Generic');
    // the carrier as the order has it (its connection is the one of the account of the provider)
    const option = await asAdmin((tx) =>
      tx.orderDelivery.findUniqueOrThrow({
        where: { orderId },
        select: { carrierName: true, carrierService: true, carrierConnection: true },
      }),
    );
    const old = await deliveryProvider.createParcel(
      {
        reference: `${orderId}-1`,
        option: {
          carrierName: option.carrierName!,
          carrierService: option.carrierService!,
          connection: option.carrierConnection!,
        },
        from: { ...SENDER, email: SENDER.email },
        to: { ...MADRID, name: 'Ana Garcia', apartment: null, phone: '+34910000000', email: null },
        boxes: [{ weightGrams: 1200, lengthMm: 300, widthMm: 200, heightMm: 150 }],
        contents: 'Goods',
        declaredValue: 50,
        customs: null,
        taxNumber: null,
      },
      { warn: () => undefined },
    );

    const changed = await asStaff('PATCH', `/api/orders/${orderId}/delivery`, {
      address: { ...MADRID, apartment: '4B' },
    });
    expect(changed.statusCode).toBe(200);
    expect(
      takeLogs({
        msg: 'a parcel made at the provider was not kept: cancel it in the dashboard of the carrier',
      }),
    ).toHaveLength(1);
    const calls = watchShippyPro();
    const res = await asStaff('POST', `/api/orders/${orderId}/parcels`, {
      parcels: [
        {
          boxes: [
            {
              ...box([
                { orderItemId: mugItem, quantity: 2 },
                { orderItemId: lampItem, quantity: 1 },
              ]),
              weightGrams: 1200,
            },
          ],
        },
      ],
    });

    expect(res.statusCode).toBe(200);
    expect(calls.filter((call) => call.method === 'Ship')).toHaveLength(1);
    const made = await parcelsOf(orderId);
    expect(made).toHaveLength(1);
    expect(made[0]!.providerParcelId).not.toBe(old.parcelId);
    const card = (await asStaff('GET', `/api/orders/${orderId}`)).json();
    expect(card.unkeptParcels).toEqual([
      { parcelId: old.parcelId, carrierName: 'Generic', at: expect.any(String) },
    ]);
  });

  // the fourth check (S1): a label confirmed cancelled stays on the order, so the next parcel of the
  // order, asked under the same number, never takes it from the provider (fable-recheck4, 18)
  it('never takes a label not kept that an admin confirmed cancelled, at the next try of the parcels', async () => {
    const { orderId, mugItem, lampItem } = await paidOrder('Generic');
    // the carrier as the order has it (its connection is the one of the account of the provider)
    const option = await asAdmin((tx) =>
      tx.orderDelivery.findUniqueOrThrow({
        where: { orderId },
        select: { carrierName: true, carrierService: true, carrierConnection: true },
      }),
    );
    const old = await deliveryProvider.createParcel(
      {
        reference: `${orderId}-1`,
        option: {
          carrierName: option.carrierName!,
          carrierService: option.carrierService!,
          connection: option.carrierConnection!,
        },
        from: { ...SENDER, email: SENDER.email },
        to: { ...MADRID, name: 'Ana Garcia', apartment: null, phone: '+34910000000', email: null },
        boxes: [{ weightGrams: 1200, lengthMm: 300, widthMm: 200, heightMm: 150 }],
        contents: 'Goods',
        declaredValue: 50,
        customs: null,
        taxNumber: null,
      },
      { warn: () => undefined },
    );

    const changed = await asStaff('PATCH', `/api/orders/${orderId}/delivery`, {
      address: { ...MADRID, apartment: '4B' },
    });
    expect(changed.statusCode).toBe(200);
    expect(
      takeLogs({
        msg: 'a parcel made at the provider was not kept: cancel it in the dashboard of the carrier',
      }),
    ).toHaveLength(1);
    // the admin cancels it in the dashboard of the carrier and confirms it: the order keeps the label
    // with the moment, the provider still finds it under the number of the next parcel
    const confirmed = await asStaff(
      'POST',
      `/api/orders/${orderId}/unkept-parcels/${old.parcelId}/confirmation`,
    );
    expect(confirmed.statusCode).toBe(200);
    const twice = await asStaff(
      'POST',
      `/api/orders/${orderId}/unkept-parcels/${old.parcelId}/confirmation`,
    );
    expect(twice.json()).toMatchObject({ errorCode: 'ORDER_UNKEPT_PARCEL_NOT_FOUND' });
    const listed = (await asStaff('GET', '/api/orders?parcels=void_pending&limit=100')).json();
    expect(listed.items.map((one: { id: number }) => one.id)).not.toContain(orderId);
    const calls = watchShippyPro();
    const res = await asStaff('POST', `/api/orders/${orderId}/parcels`, {
      parcels: [
        {
          boxes: [
            {
              ...box([
                { orderItemId: mugItem, quantity: 2 },
                { orderItemId: lampItem, quantity: 1 },
              ]),
              weightGrams: 1200,
            },
          ],
        },
      ],
    });

    expect(res.statusCode).toBe(200);
    expect(calls.filter((call) => call.method === 'Ship')).toHaveLength(1);
    const made = await parcelsOf(orderId);
    expect(made).toHaveLength(1);
    expect(made[0]!.providerParcelId).not.toBe(old.parcelId);
    const card = (await asStaff('GET', `/api/orders/${orderId}`)).json();
    expect(card.unkeptParcels).toEqual([
      {
        parcelId: old.parcelId,
        carrierName: 'Generic',
        at: expect.any(String),
        confirmedAt: expect.any(String),
      },
    ]);
  });

  // the carrier changed while the provider did not answer the look for the parcel made before: that
  // parcel is voided with the carrier that made it, not the one picked now
  it('voids a parcel made before the change with the carrier that made it', async () => {
    const { orderId } = await paidOrder();
    await deliveryProvider.createParcel(
      {
        reference: `${orderId}-1`,
        option: { carrierName: 'MockExpress', carrierService: 'Express', connection: '7001' },
        from: { ...SENDER, email: SENDER.email },
        to: { ...MADRID, name: 'Ana Garcia', apartment: null, phone: '+34910000000', email: null },
        boxes: [{ weightGrams: 1200, lengthMm: 300, widthMm: 200, heightMm: 150 }],
        contents: 'Goods',
        declaredValue: 50,
        customs: null,
        taxNumber: null,
      },
      { warn: () => undefined },
    );

    jest
      .spyOn(deliveryProvider, 'findParcel')
      .mockRejectedValueOnce(new Error('the provider did not answer'));
    const changed = await asStaff('PATCH', `/api/orders/${orderId}/delivery`, {
      carrier: CARRIERS.Generic,
    });
    expect(changed.statusCode).toBe(200);
    expect(
      takeLogs({ msg: 'a parcel made before the change of the delivery was not looked for' }),
    ).toHaveLength(1);
    jest.restoreAllMocks();
    const calls = watchShippyPro();
    const res = await asStaff('POST', `/api/orders/${orderId}/parcels`);

    expect(res.statusCode).toBe(200);
    const voids = calls.filter((call) => call.method === 'VoidShipments');
    expect(voids).toHaveLength(1);
    expect(JSON.stringify(voids[0])).toContain('MockExpress');
    expect(takeLogs({ msg: 'a parcel not kept was voided at the provider' })).toHaveLength(1);
  });

  // the fourth check: a second change keeps on the order the carrier the parcel was asked of, and
  // the parcel found then is voided with it
  it('keeps the carrier of the parcel made before through a second change of the delivery', async () => {
    const { orderId } = await paidOrder();
    await deliveryProvider.createParcel(
      {
        reference: `${orderId}-1`,
        option: { carrierName: 'MockExpress', carrierService: 'Express', connection: '7001' },
        from: { ...SENDER, email: SENDER.email },
        to: { ...MADRID, name: 'Ana Garcia', apartment: null, phone: '+34910000000', email: null },
        boxes: [{ weightGrams: 1200, lengthMm: 300, widthMm: 200, heightMm: 150 }],
        contents: 'Goods',
        declaredValue: 50,
        customs: null,
        taxNumber: null,
      },
      { warn: () => undefined },
    );
    jest
      .spyOn(deliveryProvider, 'findParcel')
      .mockRejectedValueOnce(new Error('the provider did not answer'));
    const carrier = await asStaff('PATCH', `/api/orders/${orderId}/delivery`, {
      carrier: CARRIERS.Generic,
    });
    expect(carrier.statusCode).toBe(200);
    expect(
      takeLogs({ msg: 'a parcel made before the change of the delivery was not looked for' }),
    ).toHaveLength(1);
    jest.restoreAllMocks();
    const calls = watchShippyPro();

    const address = await asStaff('PATCH', `/api/orders/${orderId}/delivery`, {
      address: { ...MADRID, apartment: '4B' },
    });

    expect(address.statusCode).toBe(200);
    const voids = calls.filter((call) => call.method === 'VoidShipments');
    expect(voids).toHaveLength(1);
    expect(JSON.stringify(voids[0])).toContain('MockExpress');
    expect(takeLogs({ msg: 'a parcel not kept was voided at the provider' })).toHaveLength(1);
  });

  // the fourth check: the parcel made before the change is looked for by the next try to make the
  // parcels too, and an order older than the days the provider is asked about is named there
  it('warns when the next try finds no parcel made before the change of an order older than the look', async () => {
    const { orderId } = await paidOrder();
    jest
      .spyOn(deliveryProvider, 'findParcel')
      .mockRejectedValueOnce(new Error('the provider did not answer'));
    const changed = await asStaff('PATCH', `/api/orders/${orderId}/delivery`, {
      address: { ...MADRID, apartment: '4B' },
    });
    expect(changed.statusCode).toBe(200);
    takeLogs({ msg: 'a parcel made before the change of the delivery was not looked for' });
    jest.restoreAllMocks();
    jest.replaceProperty(deliveryProvider, 'findParcelDays', 0);

    const res = await asStaff('POST', `/api/orders/${orderId}/parcels`);

    expect(res.statusCode).toBe(200);
    expect(
      takeLogs({
        msg: 'a parcel made before the change of the delivery may be older than the provider is asked about: check the dashboard of the carrier',
      }),
    ).toEqual([expect.objectContaining({ level: 40, orderId })]);
  });

  // the provider is asked about the parcels of the last days only: a parcel of an order older than
  // that may lie there unseen, and the change of the delivery says so for the dashboard of the carrier
  it('warns when the parcel made before the change may be older than the provider is asked about', async () => {
    const { orderId } = await paidOrder();
    jest.replaceProperty(deliveryProvider, 'findParcelDays', 0);

    const changed = await asStaff('PATCH', `/api/orders/${orderId}/delivery`, {
      address: { ...MADRID, apartment: '4B' },
    });

    expect(changed.statusCode).toBe(200);
    expect(
      takeLogs({
        msg: 'a parcel made before the change of the delivery may be older than the provider is asked about: check the dashboard of the carrier',
      }),
    ).toEqual([expect.objectContaining({ level: 40, orderId })]);
  });

  // the provider made the parcel and no longer tells its cost: the send has none written, which the
  // alert shipped_without_cost asks the admin for (answer 54 of the check of the logic)
  it('takes a parcel found again without the cost the provider does not tell, writing no cost', async () => {
    const { orderId, mugItem, lampItem } = await paidOrder();
    await deliveryProvider.createParcel(
      {
        reference: `${orderId}-1`,
        option: {
          carrierName: 'MockExpress',
          carrierService: 'Express',
          connection: '7001',
        },
        from: { ...SENDER, email: SENDER.email },
        to: { ...MADRID, name: 'Ana Garcia', apartment: null, phone: '+34910000000', email: null },
        boxes: [{ weightGrams: 1200, lengthMm: 300, widthMm: 200, heightMm: 150 }],
        contents: 'Goods',
        declaredValue: 50,
        customs: null,
        taxNumber: null,
      },
      { warn: () => undefined },
    );
    blankShippyPro('shipment_cost');

    const res = await asStaff('POST', `/api/orders/${orderId}/parcels`, {
      parcels: [
        {
          boxes: [
            {
              ...box([
                { orderItemId: mugItem, quantity: 2 },
                { orderItemId: lampItem, quantity: 1 },
              ]),
              weightGrams: 1200,
            },
          ],
        },
      ],
    });

    expect(res.statusCode).toBe(200);
    const [parcel] = await parcelsOf(orderId);
    expect(await shippingCostOf(parcel!.id)).toBeNull();
    expect(takeLogs({ msg: 'the delivery provider told no cost of the parcel' })).toHaveLength(1);

    // the cost waits for the admin; a voided parcel is owed nothing, so it waits no more
    const missing = async () =>
      (await asStaff('GET', `/api/orders?shippingCostMissing=true&q=${orderId}&limit=100`))
        .json()
        .items.map((one: { id: number }) => one.id);
    // q finds the orders whose id holds the digits: the list of this order is whether it is there
    expect(await missing()).toContain(orderId);
    expect((await asStaff('POST', `/api/orders/${orderId}/parcels/void`)).statusCode).toBe(200);
    expect(await missing()).not.toContain(orderId);
  });

  it('gives up a parcel the provider made before for another layout, and makes the one asked for', async () => {
    const { orderId, mugItem, lampItem } = await paidOrder();
    // the parcel of a first try, 1.2 kg in one box; its answer never came back
    const old = await deliveryProvider.createParcel(
      {
        reference: `${orderId}-1`,
        option: {
          carrierName: 'MockExpress',
          carrierService: 'Express',
          connection: '7001',
        },
        from: { ...SENDER, email: SENDER.email },
        to: { ...MADRID, name: 'Ana Garcia', apartment: null, phone: '+34910000000', email: null },
        boxes: [{ weightGrams: 1200, lengthMm: 300, widthMm: 200, heightMm: 150 }],
        contents: 'Goods',
        declaredValue: 50,
        customs: null,
        taxNumber: null,
      },
      { warn: () => undefined },
    );
    const calls = watchShippyPro();

    // the admin lays the order out again: two parcels, the label of the old one is of neither
    const res = await asStaff('POST', `/api/orders/${orderId}/parcels`, {
      parcels: [
        { boxes: [box([{ orderItemId: mugItem, quantity: 2 }])] },
        { boxes: [box([{ orderItemId: lampItem, quantity: 1 }])] },
      ],
    });

    expect(res.statusCode).toBe(200);
    expect(calls.filter((call) => call.method === 'Ship')).toHaveLength(2);
    expect(mockParcel(old.parcelId)?.voided).toBe(true);
    const kept = await parcelsOf(orderId);
    expect(kept).toHaveLength(2);
    expect(kept.map((one) => one.providerParcelId)).not.toContain(old.parcelId);
    expect(takeLogs({ msg: 'a parcel not kept was voided at the provider' })).toHaveLength(1);
  });

  it('is unavailable while the provider does not answer, and makes nothing', async () => {
    const { orderId } = await paidOrder();
    breakShippyPro('unreachable');

    const res = await asStaff('POST', `/api/orders/${orderId}/parcels`);

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ errorCode: 'DELIVERY_PROVIDER_UNAVAILABLE' });
    expect(takeLogs({ errorCode: 'DELIVERY_PROVIDER_UNAVAILABLE' })).toHaveLength(1);
    expect(await parcelsOf(orderId)).toEqual([]);
  });

  it('keeps the first of two parcels when the second is refused, and makes the rest after', async () => {
    const { orderId, mugItem, lampItem } = await paidOrder();
    refuseNextParcel(null, 'Weight over the limit');
    const parcels = {
      parcels: [
        { boxes: [box([{ orderItemId: mugItem, quantity: 2 }])] },
        { boxes: [box([{ orderItemId: lampItem, quantity: 1 }])] },
      ],
    };

    const res = await asStaff('POST', `/api/orders/${orderId}/parcels`, parcels);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      made: [expect.any(Number)],
      failed: { parcel: 2, errorCode: 'DELIVERY_PARCEL_REFUSED', message: 'Weight over the limit' },
    });
    expect(takeLogs({ msg: 'a parcel of the order was not made' })).toHaveLength(1);

    // the rest: the lamp, which no live parcel holds
    const draft = await asStaff('GET', `/api/orders/${orderId}/parcels/draft`);
    expect(draft.json().parcels[0].boxes[0].items).toEqual([
      { orderItemId: lampItem, quantity: 1 },
    ]);
    const rest = await asStaff('POST', `/api/orders/${orderId}/parcels`);
    expect(rest.json()).toMatchObject({ made: [expect.any(Number)], failed: null });
    expect((await parcelsOf(orderId)).map((one) => one.providerParcelId)).toHaveLength(2);
  });

  // the buyer withdrew while the provider made the parcel: the order is cancelled, the parcel is not
  // kept and its label is voided at the provider
  it('voids at the provider a parcel made for an order cancelled meanwhile, and keeps nothing', async () => {
    const { orderId } = await paidOrder('MockExpress');
    const make = deliveryProvider.createParcel;
    let madeId = '';
    jest.spyOn(deliveryProvider, 'createParcel').mockImplementationOnce(async (request, log) => {
      const made = await make(request, log);
      madeId = made.parcelId;
      await cancelPaidOrder(admin.id, orderId);
      return made;
    });

    const res = await asStaff('POST', `/api/orders/${orderId}/parcels`);

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      errorCode: 'ORDER_STATUS_NOT_ALLOWED',
      details: { status: 'cancelled' },
    });
    expect(await parcelsOf(orderId)).toEqual([]);
    expect(mockParcel(madeId)?.voided).toBe(true);
    expect(takeLogs({ msg: 'a parcel not kept was voided at the provider' })).toHaveLength(1);
  });

  // a carrier the provider cannot ask to void: the label lives only in its dashboard. The order keeps
  // it (unkeptParcels), the alert parcels_void_pending holds the order before the admin until the
  // admin confirms it is cancelled there
  it('keeps on the order a label not kept that its carrier cannot void, until the admin confirms it is cancelled', async () => {
    const { orderId } = await paidOrder('Generic');
    const make = deliveryProvider.createParcel;
    let madeId = '';
    jest.spyOn(deliveryProvider, 'createParcel').mockImplementationOnce(async (request, log) => {
      const made = await make(request, log);
      madeId = made.parcelId;
      await cancelPaidOrder(admin.id, orderId);
      return made;
    });

    const res = await asStaff('POST', `/api/orders/${orderId}/parcels`);
    const card = (await asStaff('GET', `/api/orders/${orderId}`)).json();
    const listed = (await asStaff('GET', '/api/orders?parcels=void_pending&limit=100')).json();
    const confirmed = await asStaff(
      'POST',
      `/api/orders/${orderId}/unkept-parcels/${madeId}/confirmation`,
    );
    const after = (await asStaff('GET', `/api/orders/${orderId}`)).json();

    expect(res.statusCode).toBe(409);
    expect(card.unkeptParcels).toEqual([
      { parcelId: madeId, carrierName: 'Generic', at: expect.any(String) },
    ]);
    expect(listed.items.map((one: { id: number }) => one.id)).toContain(orderId);
    expect(confirmed.statusCode).toBe(200);
    expect(after.unkeptParcels).toEqual([
      expect.objectContaining({ parcelId: madeId, confirmedAt: expect.any(String) }),
    ]);
    expect(
      takeLogs({
        msg: 'a parcel made at the provider was not kept: cancel it in the dashboard of the carrier',
      }),
    ).toHaveLength(1);
  });

  // the buyer withdrew from a mug while the provider made the parcel: its unit is back, and the
  // parcel that still holds it is not kept
  it('keeps no parcel that holds a unit a statement took back meanwhile, and voids it at the provider', async () => {
    const { buyer, orderId, mugItem } = await paidOrder('MockExpress');
    const make = deliveryProvider.createParcel;
    let madeId = '';
    jest.spyOn(deliveryProvider, 'createParcel').mockImplementationOnce(async (request, log) => {
      const made = await make(request, log);
      madeId = made.parcelId;
      const withdrawn = await app.inject({
        method: 'POST',
        url: `/api/orders/${orderId}/withdrawal`,
        headers: withCsrf(csrf, accessCookie(buyer)),
        payload: { items: [{ orderItemId: mugItem, quantity: 1 }] },
      });
      expect(withdrawn.statusCode).toBe(201);
      return made;
    });

    const res = await asStaff('POST', `/api/orders/${orderId}/parcels`);

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      errorCode: 'PARCEL_ITEMS_MISMATCH',
      details: { items: [{ orderItemId: mugItem, units: 1, packed: 2 }] },
    });
    expect(await parcelsOf(orderId)).toEqual([]);
    expect(mockParcel(madeId)?.voided).toBe(true);
    expect(takeLogs({ msg: 'a parcel not kept was voided at the provider' })).toHaveLength(1);

    // again: the parcel of what is left
    const again = await asStaff('POST', `/api/orders/${orderId}/parcels`);
    expect(again.statusCode).toBe(200);
    expect(again.json().made).toHaveLength(1);
  });

  it('asks for a parcel to a country with customs with a line of the declaration for each item', async () => {
    setShopSettings(CARRIER_SHOP);
    const shirt = await createProduct({
      name: 'Cotton shirt',
      price: 25,
      stock: 5,
      ...SIZED,
      hsCode: '610510',
      originCountry: 'PT',
    });
    const { buyer, orderId } = await carrierOrder(
      app,
      csrf,
      [{ variantId: shirt.variantId, quantity: 2 }],
      { carrier: 'MockExpress' },
    );
    userIds.push(buyer.id);
    // the records of the countries changed after the order was paid: Spain has customs now
    setShopSettings(CARRIER_SHOP);
    withCustoms('ES', 'PL', 'DE', 'GB');
    const calls = watchShippyPro();

    const res = await asStaff('POST', `/api/orders/${orderId}/parcels`);

    expect(res.statusCode).toBe(200);
    const ship = calls.find((call) => call.method === 'Ship');
    // the weight of one unit, the price the buyer paid for it
    expect(ship?.params.CN22Info).toMatchObject([
      {
        Description: expect.stringContaining('Cotton shirt'),
        Weight: 0.4,
        Quantity: 2,
        UnitValue: 25,
        OriginCountry: 'PT',
        HSCode: '610510',
      },
    ]);
  });

  // the weight of a unit goes into the declaration of customs: a variant whose weight the admin
  // cleared after the payment is a product customs cannot take, not one of 0 grams (answer 56 of the
  // check of the logic)
  it('refuses a parcel to a country with customs for a product whose weight was cleared, naming it', async () => {
    setShopSettings(CARRIER_SHOP);
    const shirt = await createProduct({
      name: 'Cotton shirt',
      price: 25,
      stock: 5,
      ...SIZED,
      hsCode: '610510',
      originCountry: 'PT',
    });
    const { buyer, orderId } = await carrierOrder(
      app,
      csrf,
      [{ variantId: shirt.variantId, quantity: 1 }],
      { carrier: 'MockExpress' },
    );
    userIds.push(buyer.id);
    setShopSettings(CARRIER_SHOP);
    withCustoms('ES', 'PL', 'DE', 'GB');
    await asAdmin((tx) =>
      tx.productVariant.update({ where: { id: shirt.variantId }, data: { weightGrams: null } }),
    );
    const [item] = await asAdmin((tx) =>
      tx.orderItem.findMany({ where: { orderId }, select: { id: true } }),
    );

    const res = await asStaff('POST', `/api/orders/${orderId}/parcels`, {
      parcels: [{ boxes: [box([{ orderItemId: item!.id, quantity: 1 }])] }],
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      errorCode: 'DELIVERY_CUSTOMS_DATA_MISSING',
      details: { products: [{ productId: shirt.id }] },
    });
    expect(await parcelsOf(orderId)).toEqual([]);
  });

  it('refuses a parcel to a country with customs while a product has no customs data, naming it', async () => {
    const { orderId } = await paidOrder('MockExpress');
    // the records of the countries changed after the order was paid
    setShopSettings(CARRIER_SHOP);
    withCustoms('ES', 'PL', 'DE', 'GB');

    const res = await asStaff('POST', `/api/orders/${orderId}/parcels`);

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'DELIVERY_CUSTOMS_DATA_MISSING' });
    expect(res.json().details.products).toHaveLength(2);
    expect(await parcelsOf(orderId)).toEqual([]);
  });

  // the order is shipped with its first parcel taken (decision 6 of the final check of the logic):
  // the units left get their parcel all the same
  it('makes the parcel of the units left once the carrier took another parcel of the order', async () => {
    const { orderId, mugItem, lampItem } = await paidOrder();
    const first = await asStaff('POST', `/api/orders/${orderId}/parcels`, {
      parcels: [
        { boxes: [box([{ orderItemId: mugItem, quantity: 2 }])] },
        { boxes: [box([{ orderItemId: lampItem, quantity: 1 }])] },
      ],
    });
    expect(first.statusCode).toBe(200);
    // the second is voided to be made again, and the carrier takes the first meanwhile
    const [taken, wrong] = await parcelsOf(orderId);
    await asAdmin(
      (tx) =>
        tx.$executeRaw`update cartlify.order_shipments set state = 'void_pending' where id = ${wrong!.id}`,
    );
    await asAdmin(
      (tx) =>
        tx.$executeRaw`update cartlify.order_shipments set state = 'sent', "shippedAt" = (now() at time zone 'UTC') where id = ${taken!.id}`,
    );

    const res = await asStaff('POST', `/api/orders/${orderId}/parcels`);

    expect(res.statusCode).toBe(200);
    expect(res.json().made).toHaveLength(1);
    expect(await statusOf(orderId)).toBe('shipped');
    // the lamp only: the mugs are with the carrier
    const [, , rest] = await parcelsOf(orderId);
    const boxes = await asAdmin((tx) =>
      tx.shipmentBox.findMany({ where: { shipmentId: rest!.id }, select: { items: true } }),
    );
    expect(boxes).toEqual([{ items: [{ orderItemId: lampItem, quantity: 1 }] }]);
  });

  it('voids the one parcel named and leaves the other made', async () => {
    const { orderId, mugItem, lampItem } = await paidOrder();
    await asStaff('POST', `/api/orders/${orderId}/parcels`, {
      parcels: [
        { boxes: [box([{ orderItemId: mugItem, quantity: 2 }])] },
        { boxes: [box([{ orderItemId: lampItem, quantity: 1 }])] },
      ],
    });
    const [kept, wrong] = await parcelsOf(orderId);

    const res = await asStaff('POST', `/api/orders/${orderId}/parcels/void`, {
      shipmentId: wrong!.id,
    });

    expect(res.statusCode).toBe(200);
    expect((await parcelsOf(orderId)).map((one) => [one.id, one.state])).toEqual([
      [kept!.id, 'created'],
      [wrong!.id, 'voided'],
    ]);
    const other = await asStaff('POST', `/api/orders/${orderId}/parcels/void`, {
      shipmentId: wrong!.id,
    });
    expect(other.statusCode).toBe(409);
    expect(other.json()).toMatchObject({ errorCode: 'PARCELS_NOT_VOIDABLE' });
  });

  it('refuses a carrier no longer connected; the admin picks another and makes it', async () => {
    // an address of its own: the prices without MockExpress are kept for it five minutes
    const { orderId } = await paidOrder('MockExpress', { ...MADRID, house: '17' });
    useCarriers(MOCK_CARRIERS.filter((one) => one.name !== 'MockExpress'));

    const refused = await asStaff('POST', `/api/orders/${orderId}/parcels`);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ errorCode: 'DELIVERY_PARCEL_REFUSED' });

    const gone = await asStaff('PATCH', `/api/orders/${orderId}/delivery`, {
      carrier: CARRIERS.MockExpress,
    });
    expect(gone.statusCode).toBe(409);
    expect(gone.json()).toMatchObject({ errorCode: 'DELIVERY_SERVICE_UNAVAILABLE' });

    const picked = await asStaff('PATCH', `/api/orders/${orderId}/delivery`, {
      carrier: CARRIERS.Generic,
    });
    expect(picked.statusCode).toBe(200);
    // the price of the buyer stays what was paid
    expect(picked.json().delivery).toMatchObject({ method: 'carrier', price: 6.5 });

    const made = await asStaff('POST', `/api/orders/${orderId}/parcels`);
    expect(made.statusCode).toBe(200);
    expect(made.json().order.shipments[0]).toMatchObject({ carrier: 'Generic' });
  });

  it('changes only the carrier of the units left once no parcel is only made; the parcels taken keep theirs', async () => {
    // an address of its own: the prices without MockExpress are kept for it five minutes
    const { orderId, mugItem, lampItem } = await paidOrder('MockExpress', {
      ...MADRID,
      house: '18',
    });
    await asStaff('POST', `/api/orders/${orderId}/parcels`, {
      parcels: [
        { boxes: [box([{ orderItemId: mugItem, quantity: 2 }])] },
        { boxes: [box([{ orderItemId: lampItem, quantity: 1 }])] },
      ],
    });
    const [taken, left] = await parcelsOf(orderId);
    await asAdmin(
      (tx) =>
        tx.$executeRaw`update cartlify.order_shipments set state = 'sent', "shippedAt" = (now() at time zone 'UTC') where id = ${taken!.id}`,
    );

    // a parcel only made still carries the label of the carrier
    const whileMade = await asStaff('PATCH', `/api/orders/${orderId}/delivery`, {
      carrier: CARRIERS.Generic,
    });
    expect(whileMade.statusCode).toBe(409);
    expect(whileMade.json()).toMatchObject({ errorCode: 'PARCELS_EXIST' });

    // the carrier is gone: the parcel of the lamp is voided, the carrier of the rest changes
    expect(
      (await asStaff('POST', `/api/orders/${orderId}/parcels/void`, { shipmentId: left!.id }))
        .statusCode,
    ).toBe(200);
    useCarriers(MOCK_CARRIERS.filter((one) => one.name !== 'MockExpress'));
    for (const change of [
      { method: 'manual' },
      { address: { ...MADRID, house: '19' } },
      { recipientFirstName: 'Eva' },
    ]) {
      const res = await asStaff('PATCH', `/api/orders/${orderId}/delivery`, change);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ errorCode: 'PARCELS_EXIST' });
    }
    const picked = await asStaff('PATCH', `/api/orders/${orderId}/delivery`, {
      carrier: CARRIERS.Generic,
    });
    expect(picked.statusCode).toBe(200);

    const rest = await asStaff('POST', `/api/orders/${orderId}/parcels`);
    expect(rest.statusCode).toBe(200);
    expect(rest.json().made).toHaveLength(1);
    const carriers = await asAdmin((tx) =>
      tx.orderShipment.findMany({
        where: { orderId, returnId: null, state: { notIn: ['voided'] } },
        orderBy: { id: 'asc' },
        select: { carrier: true },
      }),
    );
    expect(carriers.map((one) => one.carrier)).toEqual(['MockExpress', 'Generic']);
  });

  it.each([
    ['an order something holds', 'held', 'ORDER_ON_HOLD'],
    ['an order not paid', 'waiting', 'ORDER_STATUS_NOT_ALLOWED'],
    ['an order sent by hand', 'manual', 'ORDER_NOT_BY_CARRIER'],
    ['an order whose parcels are made', 'made', 'PARCELS_ALREADY_MADE'],
  ])('refuses %s', async (_case, kind, errorCode) => {
    let orderId: number;
    if (kind === 'manual') {
      const buyer = await createUser();
      userIds.push(buyer.id);
      orderId = await placeOrder(app, csrf, buyer, await createProduct({ price: 10 }), 'paid');
    } else if (kind === 'waiting') {
      setShopSettings(CARRIER_SHOP);
      const mug = await createProduct({ price: 10, stock: 5, ...SIZED });
      orderId = (
        await carrierOrder(app, csrf, [{ variantId: mug.variantId, quantity: 1 }], {
          stage: 'waiting',
        })
      ).orderId;
    } else {
      orderId = (await paidOrder()).orderId;
      if (kind === 'held') await holdForReview(orderId);
      if (kind === 'made') await asStaff('POST', `/api/orders/${orderId}/parcels`);
    }

    const res = await asStaff('POST', `/api/orders/${orderId}/parcels`);

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ errorCode });
  });
});

describe('POST /api/orders/parcels', () => {
  it('takes 20 orders at most in one request (400 VALIDATION_ERROR)', async () => {
    const calls = watchShippyPro();

    const res = await asStaff('POST', '/api/orders/parcels', {
      orderIds: Array.from({ length: 21 }, (_, i) => i + 1),
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    expect(calls).toEqual([]);
  });

  it('makes the parcels of each order by its draft, and answers each on its own', async () => {
    const first = await paidOrder();
    const second = await paidOrder();
    const buyer = await createUser();
    userIds.push(buyer.id);
    const manual = await placeOrder(app, csrf, buyer, await createProduct({ price: 10 }), 'paid');
    setShopSettings(CARRIER_SHOP);

    const res = await asStaff('POST', '/api/orders/parcels', {
      orderIds: [first.orderId, manual, second.orderId],
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().results).toEqual([
      { orderId: first.orderId, ok: true, made: [expect.any(Number)] },
      { orderId: manual, ok: false, made: [], errorCode: 'ORDER_NOT_BY_CARRIER', message: null },
      { orderId: second.orderId, ok: true, made: [expect.any(Number)] },
    ]);
    const lines = await asAdmin((tx) =>
      tx.adminAuditLog.count({
        where: {
          entityId: { in: [first.orderId, second.orderId] },
          event: 'order.parcel_create_bulk',
        },
      }),
    );
    expect(lines).toBe(2);
  });
});

describe('the void of the parcels to make them again', () => {
  it('voids at once the parcel of a carrier that voids, its cost taken back', async () => {
    const { orderId } = await paidOrder('MockExpress');
    const made = (await asStaff('POST', `/api/orders/${orderId}/parcels`)).json();
    const [parcel] = made.order.shipments;

    const res = await asStaff('POST', `/api/orders/${orderId}/parcels/void`);

    expect(res.statusCode).toBe(200);
    expect(res.json().shipments[0]).toMatchObject({ id: parcel.id, state: 'voided' });
    expect(await shippingCostOf(parcel.id)).toBe(0);
    // voided at the provider too
    expect(mockParcel((await parcelsOf(orderId))[0]!.providerParcelId!)?.voided).toBe(true);

    // made again, with a number of its own
    const again = await asStaff('POST', `/api/orders/${orderId}/parcels`);
    expect(again.statusCode).toBe(200);
    expect((await parcelsOf(orderId)).map((one) => one.state)).toEqual(['voided', 'created']);
  });

  it('leaves the parcel of a carrier that does not void waiting, until the admin confirms', async () => {
    const { orderId } = await paidOrder('Generic');
    await asStaff('POST', `/api/orders/${orderId}/parcels`);
    const [parcel] = await parcelsOf(orderId);

    const res = await asStaff('POST', `/api/orders/${orderId}/parcels/void`);

    expect(res.json().shipments[0]).toMatchObject({ state: 'void_pending' });

    const confirmed = await asStaff(
      'POST',
      `/api/orders/${orderId}/shipments/${parcel!.id}/void-confirmation`,
    );
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json().shipments[0]).toMatchObject({ state: 'voided' });
    // the shop owes the carrier nothing for it: its cost is not written again
    const cost = await asStaff('PATCH', `/api/orders/${orderId}/shipments/${parcel!.id}`, {
      cost: 3,
    });
    expect(cost.statusCode).toBe(409);
    expect(cost.json()).toMatchObject({ errorCode: 'SHIPMENT_COST_NOT_OWED' });

    const twice = await asStaff(
      'POST',
      `/api/orders/${orderId}/shipments/${parcel!.id}/void-confirmation`,
    );
    expect(twice.statusCode).toBe(409);
    expect(twice.json()).toMatchObject({
      errorCode: 'PARCEL_STATE_INVALID',
      details: { state: 'voided' },
    });
  });

  it('confirms a void once when two admins confirm it at the same time', async () => {
    const { orderId } = await paidOrder('Generic');
    await asStaff('POST', `/api/orders/${orderId}/parcels`);
    const [parcel] = await parcelsOf(orderId);
    await asStaff('POST', `/api/orders/${orderId}/parcels/void`);
    const url = `/api/orders/${orderId}/shipments/${parcel!.id}/void-confirmation`;

    const answers = await Promise.all([asStaff('POST', url), asStaff('POST', url)]);

    expect(answers.map((one) => one.statusCode).sort()).toEqual([200, 409]);
    expect(answers.find((one) => one.statusCode === 409)!.json()).toMatchObject({
      errorCode: 'PARCEL_STATE_INVALID',
    });
    expect(await shippingCostOf(parcel!.id)).toBe(0);
  });

  it('refuses an order with no parcel only made', async () => {
    const { orderId } = await paidOrder();

    const res = await asStaff('POST', `/api/orders/${orderId}/parcels/void`);

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ errorCode: 'PARCELS_NOT_VOIDABLE' });
  });
});

describe('an order of a carrier delivered by hand', () => {
  // the parcels of the order as the carrier took them: the order follows them to shipped
  const takenByCarrier = async (orderId: number) => {
    await asAdmin(
      (tx) =>
        tx.$executeRaw`update cartlify.order_shipments set state = 'sent', "shippedAt" = (now() at time zone 'UTC') where "orderId" = ${orderId}::int and state = 'created'`,
    );
  };

  it.each(['returning', 'returned', 'lost'])(
    'is not delivered while a parcel is %s with units no statement holds, nor is that parcel',
    async (state) => {
      const { orderId, mugItem, lampItem } = await paidOrder();
      await asStaff('POST', `/api/orders/${orderId}/parcels`, {
        parcels: [
          { boxes: [box([{ orderItemId: mugItem, quantity: 2 }])] },
          { boxes: [box([{ orderItemId: lampItem, quantity: 1 }])] },
        ],
      });
      await takenByCarrier(orderId);
      expect(await statusOf(orderId)).toBe('shipped');
      const [sent, back] = await parcelsOf(orderId);
      await asAdmin(
        (tx) =>
          tx.$executeRaw`update cartlify.order_shipments set state = ${state}::cartlify."ParcelState" where id = ${back!.id}`,
      );

      const delivered = await stepParcel(app, csrf, admin, orderId, sent!.id, 'delivered');
      const other = await stepParcel(app, csrf, admin, orderId, back!.id, 'delivered');

      expect(delivered.statusCode).toBe(200);
      expect(delivered.json().status).toBe('shipped');
      expect(other.statusCode).toBe(409);
      expect(other.json()).toMatchObject({
        errorCode: 'PARCEL_STATE_INVALID',
        details: { shipmentId: back!.id, state },
      });
      expect(await statusOf(orderId)).toBe('shipped');
      expect((await parcelsOf(orderId)).map((one) => one.state)).toEqual(['delivered', state]);
    },
  );

  it('is delivered by its parcels the admin marks, once the carrier took them', async () => {
    const { orderId } = await paidOrder();
    await asStaff('POST', `/api/orders/${orderId}/parcels`);
    await takenByCarrier(orderId);
    const [parcel] = await parcelsOf(orderId);

    const delivered = await stepParcel(app, csrf, admin, orderId, parcel!.id, 'delivered');

    expect(delivered.statusCode).toBe(200);
    expect(delivered.json()).toMatchObject({
      status: 'delivered',
      shipments: [expect.objectContaining({ state: 'delivered', stateByHand: true })],
    });
  });

  // the carrier took one parcel: the order is shipped; the other was voided to be made again, its
  // units wait for theirs
  it('is not delivered while units wait for a parcel still to make', async () => {
    const { orderId, mugItem, lampItem } = await paidOrder();
    await asStaff('POST', `/api/orders/${orderId}/parcels`, {
      parcels: [
        { boxes: [box([{ orderItemId: mugItem, quantity: 2 }])] },
        { boxes: [box([{ orderItemId: lampItem, quantity: 1 }])] },
      ],
    });
    const [mugs, lamp] = await parcelsOf(orderId);
    expect(
      (await asStaff('POST', `/api/orders/${orderId}/parcels/void`, { shipmentId: lamp!.id }))
        .statusCode,
    ).toBe(200);
    await takenByCarrier(orderId);

    const delivered = await stepParcel(app, csrf, admin, orderId, mugs!.id, 'delivered');

    expect(delivered.statusCode).toBe(200);
    expect(delivered.json().status).toBe('shipped');
  });

  // made manual while its parcels waited for their void, and the carrier took one after all (item
  // 3 of the last round of the logic): the units no live parcel holds are sent by hand, once, and
  // the order is not delivered while they wait
  it('sends by hand the units left of an order made manual after the carrier took a parcel, and delivers it only with them', async () => {
    const { orderId, mugItem, lampItem } = await paidOrder();
    await asStaff('POST', `/api/orders/${orderId}/parcels`, {
      parcels: [
        { boxes: [box([{ orderItemId: mugItem, quantity: 2 }])] },
        { boxes: [box([{ orderItemId: lampItem, quantity: 1 }])] },
      ],
    });
    const [mugs] = await parcelsOf(orderId);
    await asAdmin(
      (tx) =>
        tx.$executeRaw`update cartlify.order_shipments set state = 'void_pending' where "orderId" = ${orderId}::int`,
    );
    const manual = await asStaff('PATCH', `/api/orders/${orderId}/delivery`, { method: 'manual' });
    expect(manual.statusCode).toBe(200);
    await asAdmin(
      (tx) =>
        tx.$executeRaw`update cartlify.order_shipments set state = 'sent', "shippedAt" = (now() at time zone 'UTC') where id = ${mugs!.id}`,
    );
    expect(await statusOf(orderId)).toBe('shipped');

    const mugsDelivered = await stepParcel(app, csrf, admin, orderId, mugs!.id, 'delivered');
    const rest = await asStaff('POST', `/api/orders/${orderId}/shipments`, {
      shipments: [{ carrier: 'DHL', trackingNumber: 'D2' }],
    });
    const again = await asStaff('POST', `/api/orders/${orderId}/shipments`, {
      shipments: [{ carrier: 'DHL', trackingNumber: 'D3' }],
    });

    expect(mugsDelivered.json().status).toBe('shipped');
    expect(rest.statusCode).toBe(200);
    expect(rest.json().status).toBe('shipped');
    const send = (await parcelsOf(orderId)).find((one) => one.providerParcelId === null);
    const boxes = await asAdmin((tx) =>
      tx.shipmentBox.findMany({ where: { shipmentId: send!.id }, select: { items: true } }),
    );
    expect(boxes).toEqual([{ items: [{ orderItemId: lampItem, quantity: 1 }] }]);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({
      errorCode: 'ORDER_STATUS_NOT_ALLOWED',
      details: { status: 'shipped' },
    });
    const lampDelivered = await stepParcel(app, csrf, admin, orderId, send!.id, 'delivered');
    expect(lampDelivered.json().status).toBe('delivered');
  });

  it('goes by hand outside the provider once the method is manual, at the price paid', async () => {
    const { orderId } = await paidOrder();

    const manual = await asStaff('PATCH', `/api/orders/${orderId}/delivery`, { method: 'manual' });
    expect(manual.statusCode).toBe(200);
    expect(manual.json().delivery).toMatchObject({ method: 'manual', price: 6.5 });

    const shipped = await asStaff('POST', `/api/orders/${orderId}/shipments`, {
      shipments: [{ carrier: 'DHL', trackingNumber: 'D1' }],
    });
    expect(shipped.statusCode).toBe(200);
  });

  it('changes only the note once its parcels are made: the label carries the person, the address and the carrier', async () => {
    const { orderId } = await paidOrder();
    await asStaff('POST', `/api/orders/${orderId}/parcels`);

    for (const change of [
      { method: 'manual' },
      { address: { ...MADRID, house: '99' } },
      { recipientFirstName: 'Eva' },
    ]) {
      const res = await asStaff('PATCH', `/api/orders/${orderId}/delivery`, change);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ errorCode: 'PARCELS_EXIST' });
    }

    const note = await asStaff('PATCH', `/api/orders/${orderId}/delivery`, {
      note: 'Ring twice',
    });
    expect(note.statusCode).toBe(200);
  });

  it('refuses an address in a country with customs while a product has no customs data', async () => {
    const { orderId } = await paidOrder();
    // the countries without customs: Spain only
    setShopSettings(CARRIER_SHOP);
    withCustoms('UA', 'PL', 'DE', 'GB');

    const res = await asStaff('PATCH', `/api/orders/${orderId}/delivery`, {
      address: {
        country: 'PL',
        postalCode: '00-001',
        city: 'Warszawa',
        street: 'Marszalkowska',
        house: '1',
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'DELIVERY_CUSTOMS_DATA_MISSING' });
  });
});
