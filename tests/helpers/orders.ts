import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { FastifyInstance } from 'fastify';

import { setAdminContext, setUserContext } from '@db/dbContext.service.js';

import { accessCookie } from './actors.js';
import { withCsrf, type Csrf } from './csrf.js';
import { BOX_EVERY_UNIT } from './dbOrders.js';
import { asAdmin } from './db.js';
import {
  createUser,
  variantOf,
  type TestProduct,
  type TestUser,
  type VariantRef,
} from './factories.js';

import type { UserId } from 'types/ids.js';

export type OrderStage = 'cart' | 'waiting' | 'paid' | 'shipped';

// where and to whom an order goes, as a buyer sends it with the confirmation: by hand, to an address
// of a country the tests allow
export const deliveryBody = {
  method: 'manual',
  recipientFirstName: 'Anna',
  recipientLastName: 'Koval',
  recipientPhone: '+380501234567',
  address: {
    country: 'UA',
    postalCode: '01001',
    city: 'Kyiv',
    street: 'Test street',
    house: '1',
  },
};

// what a confirmation needs besides the order id: the delivery and the price of it the page
// showed. The tests set no flat price unless they say so, the delivery costs nothing then; a test
// that sets one sends the price it expects
export const shippingData = { delivery: deliveryBody, expectedDeliveryPrice: 0 };

// the price of the delivery the page shows the buyer for the cart before the confirmation: a
// pickup costs nothing, a delivery to an address costs what POST /api/orders/current/delivery-options
// says for the address (the method, and for a carrier the one of the delivery). A way the list does
// not have is 0: the confirmation refuses it anyway
export async function quotedDeliveryPrice(
  app: FastifyInstance,
  headers: Record<string, string>,
  delivery: Record<string, unknown>,
): Promise<number> {
  if (delivery.method === 'pickup' || !delivery.address) return 0;

  const res = await app.inject({
    method: 'POST',
    url: '/api/orders/current/delivery-options',
    headers,
    payload: { address: delivery.address },
  });
  if (res.statusCode !== 200) return 0;

  const carrier = delivery.carrier as
    { name: string; service: string; connection: string } | undefined;
  const options = res.json().options as {
    method: string;
    price: number;
    carrier: { name: string; service: string; connection: string } | null;
  }[];
  return (
    options.find(
      (option) =>
        option.method === delivery.method &&
        (!carrier ||
          (option.carrier?.name === carrier.name &&
            option.carrier.service === carrier.service &&
            option.carrier.connection === carrier.connection)),
    )?.price ?? 0
  );
}

// the same delivery as an order answers with it, the price and the rest left to the test
export const deliveryAnswer = {
  method: 'manual',
  recipient: { firstName: 'Anna', lastName: 'Koval', phone: '+380501234567' },
  address: {
    country: 'UA',
    postalCode: '01001',
    city: 'Kyiv',
    street: 'Test street',
    house: '1',
    apartment: null,
  },
};

// what a test buys: a product made by createProduct (its first variant, the one it has), a variant by
// its id ({ variantId }, also a second variant of a product), or the id of a product (its first
// variant). The cart takes the id of a variant
export type Buyable = TestProduct | VariantRef | number;

export async function variantIdOf(item: Buyable): Promise<number> {
  if (typeof item === 'number') return (await variantOf(item)).id;
  return item.variantId;
}

// an order of the user taken as far as the stage, the way the app takes it there: the cart and the
// confirmation go through the api, the payment through the database function the stripe webhook
// calls (a made-up payment id), the shipping as an admin. Returns the order id
export const placeOrder = (
  app: FastifyInstance,
  csrf: Csrf,
  user: TestUser,
  product: Buyable,
  stage: OrderStage,
  quantity = 1,
  // where the order goes, when a test needs it other than the usual one
  delivery: Record<string, unknown> = deliveryBody,
): Promise<number> => placeOrderOf(app, csrf, user, [{ item: product, quantity }], stage, delivery);

// the sum of the items an unconfirmed order of the user shows on the page, as its read gives it:
// the page sends it with the confirmation (expectedItemsTotal)
export async function seenItemsTotal(
  app: FastifyInstance,
  user: TestUser,
  orderId: unknown,
): Promise<number> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/orders/${String(orderId)}`,
    headers: { cookie: accessCookie(user) },
  });
  return res.statusCode === 200 ? (res.json().itemsTotal as number) : 0;
}

// what an order holds: a variant (or a product, meaning its first variant) and how many of it
export type OrderLine = { item: Buyable; quantity?: number };

// the same for an order of several lines, the variants of one product among them
export async function placeOrderOf(
  app: FastifyInstance,
  csrf: Csrf,
  user: TestUser,
  lines: OrderLine[],
  stage: OrderStage,
  delivery: Record<string, unknown> = deliveryBody,
): Promise<number> {
  const headers = withCsrf(csrf, accessCookie(user));

  let added;
  for (const line of lines) {
    added = await app.inject({
      method: 'POST',
      url: '/api/orders/current/items',
      headers,
      payload: { variantId: await variantIdOf(line.item), quantity: line.quantity ?? 1 },
    });
    if (added.statusCode !== 200) {
      throw new Error(`adding to the cart answered ${added.statusCode}`);
    }
  }
  if (!added) throw new Error('an order needs at least one line');

  const { id: orderId } = await asAdmin((tx) =>
    tx.order.findFirstOrThrow({
      where: { userId: user.id, confirmed: false },
      orderBy: { id: 'desc' },
      select: { id: true },
    }),
  );
  if (stage === 'cart') return orderId;

  const confirm = async () =>
    app.inject({
      method: 'POST',
      url: '/api/orders/current/confirm',
      headers,
      payload: {
        orderId,
        delivery,
        expectedItemsTotal: await seenItemsTotal(app, user, orderId),
        expectedDeliveryPrice: await quotedDeliveryPrice(app, headers, delivery),
      },
    });
  let confirmed = await confirm();
  // the shop has terms or a contract in force (a file of the whole shop published them): the buyer
  // accepts the versions the answer names and confirms again, as the page does
  if (confirmed.statusCode === 409 && confirmed.json()?.errorCode === 'LEGAL_ACCEPTANCE_REQUIRED') {
    const current = (confirmed.json().details?.current ?? []) as { id: number }[];
    const accepted = await app.inject({
      method: 'POST',
      url: '/api/legal/acceptances',
      headers,
      payload: { documentIds: current.map((document) => document.id) },
    });
    if (accepted.statusCode >= 300) {
      throw new Error(`accepting the terms answered ${accepted.statusCode}`);
    }
    confirmed = await confirm();
  }
  if (confirmed.statusCode !== 200) {
    throw new Error(
      `confirming the order answered ${confirmed.statusCode} ${confirmed.json()?.errorCode ?? ''}`,
    );
  }
  if (stage === 'waiting') return orderId;

  await payOrder(orderId);
  if (stage === 'paid') return orderId;

  await shipOrder(orderId);
  return orderId;
}

// the mails of the moves of an order the database wrote with them (orders.statusMails), taken the
// way the app takes them after the commit of its step (orderMoveMails.helper.ts): an order a test
// moves leaves no mail for a later step or the worker to send
async function takeMoveMails(tx: Prisma.TransactionClient, orderId: number) {
  await tx.$executeRaw`
    update cartlify.orders set "statusMails" = '[]'::jsonb
    where id = ${orderId}::int and "statusMails" <> '[]'::jsonb
  `;
}

const isPickup = async (tx: Prisma.TransactionClient, orderId: number) =>
  (await tx.orderDelivery.findUnique({ where: { orderId }, select: { method: true } }))?.method ===
  'pickup';

// a paid order shipped the way the app ships it, written straight into the database (no mail): a
// pickup made ready by its step, any other order by a send by hand of nothing known that the order
// follows to shipped (follow_order_parcels, decision 6 of the final check of the logic); the status
// of an order sent by parcels is never stepped by itself. In the transaction given (an admin acts in
// it), or in one of its own
export async function shipOrder(orderId: number, tx?: Prisma.TransactionClient): Promise<void> {
  if (!tx) return asAdmin((own) => shipOrder(orderId, own));
  if (await isPickup(tx, orderId)) {
    await tx.order.update({ where: { id: orderId }, data: { status: 'shipped' } });
    return;
  }
  // sent at the moment of the database: a delivery in the same transaction is never before it
  const [send] = await tx.$queryRaw<{ id: number }[]>`
    insert into cartlify.order_shipments ("orderId", "shippedAt")
    values (${orderId}::int, date_trunc('milliseconds', now() at time zone 'UTC'))
    returning id
  `;
  // the one box of every unit a send by hand holds, as the route writes it
  await tx.$queryRawUnsafe(BOX_EVERY_UNIT, send!.id, orderId);
  await takeMoveMails(tx, orderId);
}

// a shipped order delivered the way the app delivers it, written straight into the database (no
// mail): a pickup collected by its step, any other order by its sends on their way marked delivered
// by an admin (at the moment given, now when none), which the order follows to delivered. In the
// transaction given (an admin acts in it), or in one of its own
export async function deliverOrder(
  orderId: number,
  tx?: Prisma.TransactionClient,
  deliveredAt?: Date,
): Promise<void> {
  if (!tx) return asAdmin((own) => deliverOrder(orderId, own, deliveredAt));
  if (await isPickup(tx, orderId)) {
    await tx.order.update({
      where: { id: orderId },
      data: { status: 'delivered', ...(deliveredAt ? { deliveredAt } : {}) },
    });
    return;
  }
  await tx.orderShipment.updateMany({
    where: {
      orderId,
      returnId: null,
      direction: 'to_buyer',
      providerParcelId: null,
      state: 'sent',
    },
    data: { state: 'delivered', stateByHand: true, deliveredAt: deliveredAt ?? null },
  });
  await takeMoveMails(tx, orderId);
}

// the payment the stripe webhook records for an order that waits for it, a made-up payment id in
// the currency of the shop of the tests (the webhook always names one); the confirmation may
// refresh the prices, the payment has to match the items as they are now
export async function payOrder(orderId: number): Promise<void> {
  const paid = await asAdmin(async (tx) => {
    const { total } = await tx.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { total: true },
    });

    return tx.$queryRaw<{ result: string }[]>`
      select cartlify.pay_order(${orderId}::int, 'stripe'::cartlify."PaymentProvider", ${`pi_test_${orderId}`}, ${total}::numeric, 'eur', cartlify.order_items_mark(${orderId}::int)) as result
    `;
  });
  if (paid[0]?.result !== 'PAID') throw new Error(`paying the order answered ${paid[0]?.result}`);
}

// what the reservation timer does when the payment does not come in time: the order waiting for
// its payment becomes unconfirmed, with its items and shipping data
export const loseReservation = (orderId: number) =>
  asAdmin((tx) => tx.$executeRaw`select cartlify.unconfirm_order(${orderId}::int)`);

// an order of the user that lost its reservation
export async function placeUnconfirmedOrder(
  app: FastifyInstance,
  csrf: Csrf,
  user: TestUser,
  product: Buyable,
  quantity = 1,
): Promise<number> {
  const orderId = await placeOrder(app, csrf, user, product, 'waiting', quantity);
  await loseReservation(orderId);
  return orderId;
}

// the admin in whose name the helpers write what the shop pays a carrier when the test names none:
// the money journal keeps the actor of every line, and the system may not write a cost
let costAdmin: Promise<TestUser> | null = null;
const costAdminOf = () => (costAdmin ??= createUser({ role: 'ADMIN' }));

// a send of the order the way an admin records it, written straight into the database: a paid order
// follows it to shipped (the mail of the move taken, as the route sends it). Its cost is a line of
// the money journal, written by the function the routes call (record_order_shipment_cost) in the
// name of an admin (by, or one of the helper); a cost of 0 writes no line
export const addShipment = async (
  orderId: number,
  fields: {
    carrier?: string | null;
    trackingNumber?: string | null;
    trackingUrl?: string | null;
    cost?: number | null;
    // the admin who writes the cost
    by?: number;
  } = {},
) => {
  const by = fields.cost ? (fields.by ?? (await costAdminOf()).id) : null;

  return asAdmin(async (tx) => {
    // the policy takes a send of a shipped order on its way, the flags come after it
    const send = await tx.orderShipment.create({
      data: {
        orderId,
        carrier: fields.carrier ?? null,
        trackingNumber: fields.trackingNumber ?? null,
        trackingUrl: fields.trackingUrl ?? null,
      },
    });
    if (by !== null) {
      await setUserContext(tx, { userId: by as UserId, role: 'ADMIN' });
      await tx.$queryRaw`select cartlify.record_order_shipment_cost(${send.id}::int, ${fields.cost}::numeric) as result`;
      await setAdminContext(tx);
    }
    // the order shipped by its send writes the mail of the move: the route sends it, a test does not
    await takeMoveMails(tx, orderId);
    return send;
  });
};

export const orderRowOf = (orderId: number) =>
  asAdmin((tx) => tx.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } }));

// a send by hand of a paid manual order as an admin records it (POST /api/orders/:orderId/shipments):
// the parcels, each with what is known of it (none given: one parcel of every unit, nothing known);
// the order follows its parcels to shipped
export const recordSend = (
  app: FastifyInstance,
  csrf: Csrf,
  actor: TestUser,
  orderId: number | string,
  shipments?: Record<string, unknown>[],
) =>
  app.inject({
    method: 'POST',
    url: `/api/orders/${orderId}/shipments`,
    headers: withCsrf(csrf, accessCookie(actor)),
    payload: shipments === undefined ? {} : { shipments },
  });

// the state the page of an admin shows for a parcel right now: the `from` of a step of the parcel,
// read just before the step the way the page read the order before its button was pressed. An id of
// no parcel gives sent, so a request for it still reaches the refusal it tests
export async function seenParcelStateOf(shipmentId: number | string): Promise<string> {
  const id = Number(shipmentId);
  if (!Number.isInteger(id) || id < 1 || id > 2_147_483_647) return 'sent';
  const row = await asAdmin((tx) =>
    tx.orderShipment.findUnique({ where: { id }, select: { state: true } }),
  );
  return row?.state ?? 'sent';
}

// a step of a parcel an admin takes (POST /api/orders/:orderId/shipments/:shipmentId/state): sent to
// delivered, or a delivery the admin marked back to sent, from the state the page shows now unless the
// test gives the one an older page saw
export const stepParcel = async (
  app: FastifyInstance,
  csrf: Csrf,
  actor: TestUser,
  orderId: number | string,
  shipmentId: number | string,
  state: string,
  extra: Record<string, unknown> = {},
) =>
  app.inject({
    method: 'POST',
    url: `/api/orders/${orderId}/shipments/${shipmentId}/state`,
    headers: withCsrf(csrf, accessCookie(actor)),
    payload: { state, ...extra, from: extra.from ?? (await seenParcelStateOf(shipmentId)) },
  });

// the parcels of an order as the card of an admin shows them (GET /api/orders/:orderId)
export async function parcelsSeenBy(
  app: FastifyInstance,
  actor: TestUser,
  orderId: number,
): Promise<{ id: number; state: string; stateByHand: boolean }[]> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/orders/${orderId}`,
    headers: { cookie: accessCookie(actor) },
  });
  if (res.statusCode !== 200) throw new Error(`reading the order answered ${res.statusCode}`);
  return res.json().shipments;
}

// an admin marks every parcel of the order the carrier has delivered, one after another, from the
// card of the order, at the moment given (none: now); the order follows its parcels to delivered.
// The answer of the last step
export async function deliverByHand(
  app: FastifyInstance,
  csrf: Csrf,
  actor: TestUser,
  orderId: number,
  deliveredAt?: string,
) {
  const parcels = (await parcelsSeenBy(app, actor, orderId)).filter((one) => one.state === 'sent');
  if (!parcels.length) throw new Error(`order ${orderId} has no parcel on its way`);
  let last;
  for (const parcel of parcels) {
    last = await stepParcel(app, csrf, actor, orderId, parcel.id, 'delivered', {
      from: parcel.state,
      ...(deliveredAt !== undefined ? { deliveredAt } : {}),
    });
    if (last.statusCode !== 200) return last;
  }
  return last!;
}

// the status the page of an admin shows for an order right now: the `from` of a step of a pickup
// (PATCH /api/orders/:orderId/status, each order of POST /api/orders/status), read just before the
// step the way the page read the order before its button was pressed. An id of no order gives paid,
// so a request for it still reaches the refusal it tests (404, 400)
export async function seenStatusOf(orderId: number | string): Promise<string> {
  const id = Number(orderId);
  if (!Number.isInteger(id) || id < 1 || id > 2_147_483_647) return 'paid';
  const row = await asAdmin((tx) =>
    tx.order.findUnique({ where: { id }, select: { status: true } }),
  );
  return row?.status ?? 'paid';
}

// the lines of the money journal of what the shop pays the carrier for a send, the oldest first:
// the first cost, then each correction with the difference
export const shippingLinesOf = (shipmentId: number) =>
  asAdmin(async (tx) =>
    (
      await tx.moneyLog.findMany({
        where: { orderShipmentId: shipmentId, purpose: 'shipping' },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          event: true,
          amount: true,
          coversId: true,
          orderId: true,
          actorId: true,
          actorRole: true,
        },
      })
    ).map((line) => ({ ...line, amount: Number(line.amount) })),
  );

// what the shop pays the carrier for a send: the sum of its lines, none while none is written
export async function shippingCostOf(shipmentId: number): Promise<number | null> {
  const lines = await shippingLinesOf(shipmentId);
  if (lines.length === 0) return null;

  return -lines.reduce((sum, line) => sum + Math.round(line.amount * 100), 0) / 100 || 0;
}

// the payment of an order, as the provider names it (the webhook writes it with the payment)
const paymentIdOf = async (orderId: number) => {
  const { paymentId } = await asAdmin((tx) =>
    tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { paymentId: true } }),
  );
  if (!paymentId) throw new Error(`the order ${orderId} has no payment`);
  return paymentId;
};

// what the system does when the provider reviews the payment of a paid order: it holds the order
// from its sending (db/05 hold_payment_review) until the review is over (release_payment_review);
// the id of the review
export async function holdForReview(orderId: number, reviewId = `prv_${randomUUID()}`) {
  const paymentId = await paymentIdOf(orderId);
  await asAdmin(
    (tx) => tx.$queryRaw`select cartlify.hold_payment_review(${paymentId}, ${reviewId}) as result`,
  );
  return reviewId;
}

export async function releaseReview(orderId: number, reviewId: string) {
  const paymentId = await paymentIdOf(orderId);
  await asAdmin(
    (tx) =>
      tx.$queryRaw`select cartlify.release_payment_review(${paymentId}, ${reviewId}) as result`,
  );
}

// what the system does when the provider warns that the payment of an order may be fraud: a paid
// order is held from its sending, a sent one only marked (fraudWarnedAt, db/05 hold_fraud_warning);
// the id of the warning
export async function warnOfFraud(orderId: number, warningId = `issfr_${randomUUID()}`) {
  const paymentId = await paymentIdOf(orderId);
  await asAdmin(
    (tx) => tx.$queryRaw`select cartlify.hold_fraud_warning(${paymentId}, ${warningId}) as result`,
  );
  return warningId;
}
