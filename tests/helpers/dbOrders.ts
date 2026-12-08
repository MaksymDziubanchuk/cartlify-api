import type { DbSession, Outcome } from './db.js';

// orders made straight in the database for the tests of its rules (tests/integration/db), each one
// inside the rolled-back transaction of inRolledBackTx, the way the app makes them: the user opens
// a cart and adds items (the database takes the prices), writes the shipping data and confirms
// through cartlify.confirm_order; the payment goes through cartlify.pay_order as the webhook does

// the items of an order: the id of a variant and how many of it (the item names its product too,
// addItem looks it up)
export type Items = [variantId: number, quantity: number][];

// where and to whom an order goes, the way a buyer writes it (order_deliveries)
export type DeliveryData = {
  method: 'manual' | 'pickup' | 'carrier';
  recipientFirstName: string;
  recipientLastName: string;
  recipientPhone: string;
  country: string | null;
  postalCode: string | null;
  city: string | null;
  street: string | null;
  house: string | null;
  apartment: string | null;
  note: string | null;
  // the carrier the buyer picked from the prices, for the method carrier only
  carrierName?: string | null;
  carrierService?: string | null;
  carrierConnection?: string | null;
};

export const DELIVERY: DeliveryData = {
  method: 'manual',
  recipientFirstName: 'Anna',
  recipientLastName: 'Koval',
  recipientPhone: '+380501234567',
  country: 'UA',
  postalCode: '01001',
  city: 'Kyiv',
  street: 'Test street',
  house: '1',
  apartment: null,
  note: null,
};

// a pickup has no address
export const PICKUP: DeliveryData = {
  ...DELIVERY,
  method: 'pickup',
  country: null,
  postalCode: null,
  city: null,
  street: null,
  house: null,
};

// a delivery by a carrier of the delivery provider: the address of the manual one and the line of
// the prices the buyer picked
export const CARRIER_DELIVERY: DeliveryData = {
  ...DELIVERY,
  method: 'carrier',
  carrierName: 'MockExpress',
  carrierService: 'Express',
  carrierConnection: '7001',
};

// the price the shop asks for a manual delivery, the sum of the items from which it is free and the
// price the buyer saw: what the server gives confirm_order from its settings
export type DeliveryRule = {
  flat?: number | null;
  freeFrom?: number | null;
  expected?: number | null;
  // the tax the server counted (confirm_order, p_tax) and whether the buyer asked for an invoice
  tax?: Record<string, unknown> | null;
  invoice?: boolean;
};

// a statement the database let through and that touched a row
export const changedRows = (outcome: Outcome) => outcome.ok && outcome.rows.length > 0;

// the buyer writes where the order goes: the row is made or replaced, as the confirmation of an
// order does
export async function writeDelivery(
  db: DbSession,
  userId: number,
  orderId: number,
  data: Partial<DeliveryData> = {},
) {
  const row = { ...DELIVERY, ...data };
  await db.as({ role: 'USER', userId });
  await db.rows(
    `insert into cartlify.order_deliveries
       ("orderId", method, "recipientFirstName", "recipientLastName", "recipientPhone", country,
        "postalCode", city, street, house, apartment, note, "carrierName", "carrierService",
        "carrierConnection")
     values ($1, $2::cartlify."DeliveryMethod", $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
             $15)
     on conflict ("orderId") do update set
       method = excluded.method, "recipientFirstName" = excluded."recipientFirstName",
       "recipientLastName" = excluded."recipientLastName",
       "recipientPhone" = excluded."recipientPhone", country = excluded.country,
       "postalCode" = excluded."postalCode", city = excluded.city, street = excluded.street,
       house = excluded.house, apartment = excluded.apartment, note = excluded.note,
       "carrierName" = excluded."carrierName", "carrierService" = excluded."carrierService",
       "carrierConnection" = excluded."carrierConnection"
     returning "orderId"`,
    orderId,
    row.method,
    row.recipientFirstName,
    row.recipientLastName,
    row.recipientPhone,
    row.country,
    row.postalCode,
    row.city,
    row.street,
    row.house,
    row.apartment,
    row.note,
    row.carrierName ?? null,
    row.carrierService ?? null,
    row.carrierConnection ?? null,
  );
}

export async function addItem(db: DbSession, userId: number, orderId: number, item: Items[number]) {
  await db.as({ role: 'USER', userId });
  const [row] = await db.rows<{ id: number }>(
    `insert into cartlify.order_items ("orderId", "productId", "variantId", quantity, "unitPrice", "totalPrice")
     select $1::int, v."productId", v.id, $3::int, 0, 0 from cartlify.product_variants as v where v.id = $2::int
     returning id`,
    orderId,
    item[0],
    item[1],
  );
  if (!row) throw new Error(`no variant ${item[0]} to put into the order`);
  return row.id;
}

// a cart of the user with the items, with where it goes unless asked not to
export async function cartOf(
  db: DbSession,
  userId: number,
  items: Items,
  opts: { delivery?: false | Partial<DeliveryData> } = {},
): Promise<number> {
  await db.as({ role: 'USER', userId });
  const [order] = await db.rows<{ id: number }>(
    'insert into cartlify.orders ("userId", total) values ($1, 0) returning id',
    userId,
  );

  for (const item of items) await addItem(db, userId, order!.id, item);
  if (opts.delivery !== false) await writeDelivery(db, userId, order!.id, opts.delivery);

  return order!.id;
}

export async function confirm(
  db: DbSession,
  userId: number,
  orderId: number,
  reserveFor = '15 minutes',
  rule: DeliveryRule = {},
) {
  await db.as({ role: 'USER', userId });
  return db.attempt(
    `select 1 as done from cartlify.confirm_order(
       $1::int, $2::interval, $3::numeric, $4::numeric, $5::numeric, $6::jsonb, $7::boolean
     )`,
    orderId,
    reserveFor,
    // the price of the delivery the server gives: 0 unless the test names one (null: none given)
    rule.flat === undefined ? 0 : rule.flat,
    rule.freeFrom ?? null,
    rule.expected ?? null,
    rule.tax ? JSON.stringify(rule.tax) : null,
    rule.invoice ?? false,
  );
}

// an order of the user that waits for its payment, its stock reserved
export async function waitingOrderOf(
  db: DbSession,
  userId: number,
  items: Items,
  rule: DeliveryRule = {},
  delivery: Partial<DeliveryData> = {},
) {
  const orderId = await cartOf(db, userId, items, { delivery });
  const confirmed = await confirm(db, userId, orderId, '15 minutes', rule);
  if (!confirmed.ok) throw new Error(`confirm_order refused: ${confirmed.message}`);
  return orderId;
}

// what the items of the order cost
export async function itemsTotalOf(db: DbSession, adminId: number, orderId: number) {
  await db.as({ role: 'ADMIN', userId: adminId });
  const [row] = await db.rows<{ total: string }>(
    `select coalesce(sum("totalPrice"), 0)::text as total
     from cartlify.order_items where "orderId" = $1`,
    orderId,
  );
  return row!.total;
}

// what a payment of the order brings: the items and the price of the delivery fixed at the
// confirmation
export async function payableOf(db: DbSession, adminId: number, orderId: number) {
  await db.as({ role: 'ADMIN', userId: adminId });
  const [row] = await db.rows<{ total: string }>(
    `select (
       coalesce((select sum("totalPrice") from cartlify.order_items where "orderId" = $1), 0)
       + coalesce((select price from cartlify.order_deliveries where "orderId" = $1), 0)
     )::text as total`,
    orderId,
  );
  return row!.total;
}

// the payment the webhook records, by default the right amount of a stripe payment; the webhook
// acts as the system, the admin context without a user id
export async function pay(
  db: DbSession,
  adminId: number,
  orderId: number,
  opts: {
    provider?: string;
    paymentId?: string;
    amount?: string;
    currency?: string;
    // the mark of the items the page carried, the right one unless given; null: a page without one
    itemsMark?: string | null;
  } = {},
) {
  const amount = opts.amount ?? (await payableOf(db, adminId, orderId));
  const itemsMark =
    opts.itemsMark === undefined ? await itemsMarkOf(db, adminId, orderId) : opts.itemsMark;
  await db.as({ role: 'ADMIN' });
  const outcome = await db.attempt<{ result: string }>(
    `select cartlify.pay_order($1::int, $2::cartlify."PaymentProvider", $3, $4::numeric, $5, $6) as result`,
    orderId,
    opts.provider ?? 'stripe',
    opts.paymentId ?? `pi_db_${orderId}`,
    amount,
    opts.currency ?? null,
    itemsMark,
  );
  return outcome.ok ? outcome.rows[0]!.result : `ERROR ${outcome.message}`;
}

// the mark of the items of an order as a payment page carries it (order_items_mark)
export async function itemsMarkOf(db: DbSession, adminId: number, orderId: number) {
  await db.as({ role: 'ADMIN', userId: adminId });
  const [row] = await db.rows<{ mark: string }>(
    'select cartlify.order_items_mark($1::int) as mark',
    orderId,
  );
  return row!.mark;
}

export async function paidOrderOf(
  db: DbSession,
  userId: number,
  adminId: number,
  items: Items,
  rule: DeliveryRule = {},
  delivery: Partial<DeliveryData> = {},
) {
  const orderId = await waitingOrderOf(db, userId, items, rule, delivery);
  const result = await pay(db, adminId, orderId);
  if (result !== 'PAID') throw new Error(`pay_order answered ${result}`);
  return orderId;
}

export type OrderState = {
  status: string;
  confirmed: boolean;
  reserved: boolean;
  total: number;
  paymentProvider: string | null;
  paymentId: string | null;
};

// the order as an admin reads it
export async function orderStateOf(db: DbSession, adminId: number, orderId: number) {
  await db.as({ role: 'ADMIN', userId: adminId });
  const [row] = await db.rows<OrderState>(
    `select status::text as status, confirmed, "reservationExpiresAt" is not null as reserved,
            total::float8 as total, "paymentProvider"::text as "paymentProvider", "paymentId"
     from cartlify.orders where id = $1`,
    orderId,
  );
  return row;
}

export type OrderDates = { paidAt: string | null; cancelledAt: string | null; now: string };

// when the order was paid and cancelled, as an admin reads it, next to the time of the
// transaction: utc without a zone and to the millisecond, the way the columns hold it
export async function orderDatesOf(db: DbSession, adminId: number, orderId: number) {
  await db.as({ role: 'ADMIN', userId: adminId });
  const [row] = await db.rows<OrderDates>(
    `select "paidAt"::text as "paidAt", "cancelledAt"::text as "cancelledAt",
            (now() at time zone 'UTC')::timestamp(3)::text as now
     from cartlify.orders where id = $1`,
    orderId,
  );
  return row!;
}

// the stock and the reserve of a variant
export async function stockOf(db: DbSession, adminId: number, variantId: number) {
  await db.as({ role: 'ADMIN', userId: adminId });
  const [row] = await db.rows<{ stock: number; reserved: number }>(
    'select stock, "reservedStock" as reserved from cartlify.product_variants where id = $1',
    variantId,
  );
  return row;
}

// the mails of the moves of an order the database wrote with them (orders.statusMails), taken the
// way the app takes them after the commit of its step (orderMoveMails.helper.ts): an order a test
// moves by its parcels leaves no mail for a later step or the worker to send. The session acts as an
// admin or root
async function takeMoveMails(db: DbSession, orderId: number) {
  await db.rows(
    `update cartlify.orders set "statusMails" = '[]'::jsonb
     where id = $1 and "statusMails" <> '[]'::jsonb returning id`,
    orderId,
  );
}

// the one box of a send by hand with every unit that travels, as the app writes it
// (recordSend.service.ts): the units of each item less those statements brought back. $1 the send,
// $2 its order
export const BOX_EVERY_UNIT = `insert into cartlify.shipment_boxes ("shipmentId", number, items)
  select $1::int, 1, jsonb_agg(
    jsonb_build_object('orderItemId', oi.id, 'quantity', oi.quantity - b.back) order by oi.id
  )
  from cartlify.order_items as oi
  cross join lateral (
    select coalesce(sum(i.quantity), 0)::int as back
    from cartlify.return_items as i
    where i."orderItemId" = oi.id and i.goods in ('to_stock', 'written_off', 'lost')
  ) as b
  where oi."orderId" = $2::int and oi.quantity > b.back
  having count(*) > 0
  returning id`;

// an admin records a send by hand of a paid order, the way POST /api/orders/:orderId/shipments does:
// one parcel of one box of every unit, nothing known of it, sent at the moment given (utc without a zone) or now. The order
// follows it to shipped (follow_order_parcels, decision 6 of the final check of the logic) unless
// something holds it; its status is never stepped by a plain update. The session acts as an admin or
// root; the id of the order, none when it was not paid
export async function shipBySend(
  db: DbSession,
  orderId: number,
  shippedAt?: string,
): Promise<{ id: number }[]> {
  const rows = await db.rows<{ id: number; sendId: number }>(
    `insert into cartlify.order_shipments ("orderId", "shippedAt")
     select o.id, coalesce($2::timestamp(3), date_trunc('milliseconds', now() at time zone 'UTC'))
     from cartlify.orders as o
     where o.id = $1 and o.status = 'paid'::cartlify."OrderStatus"
     returning "orderId" as id, id as "sendId"`,
    orderId,
    shippedAt ?? null,
  );
  for (const row of rows) await db.rows(BOX_EVERY_UNIT, row.sendId, orderId);
  await takeMoveMails(db, orderId);
  return rows.map(({ id }) => ({ id }));
}

// an admin marks every send by hand of the order on its way delivered, the way POST
// /api/orders/:orderId/shipments/:shipmentId/state does, at the moment given (utc without a zone, not
// before the send) or now: the order follows its parcels to delivered. The session acts as an admin
// or root; the ids of the parcels delivered
export async function deliverSends(
  db: DbSession,
  orderId: number,
  deliveredAt?: string,
): Promise<{ id: number }[]> {
  const rows = await db.rows<{ id: number }>(
    `update cartlify.order_shipments
     set state = 'delivered'::cartlify."ParcelState", "stateByHand" = true,
       "deliveredAt" = $2::timestamp(3)
     where "orderId" = $1 and "returnId" is null and direction = 'to_buyer'
       and "providerParcelId" is null and state = 'sent'::cartlify."ParcelState"
     returning id`,
    orderId,
    deliveredAt ?? null,
  );
  await takeMoveMails(db, orderId);
  return rows;
}

const isPickup = async (db: DbSession, orderId: number) =>
  (
    await db.rows<{ pickup: boolean }>(
      `select exists (
         select 1 from cartlify.order_deliveries
         where "orderId" = $1 and method = 'pickup'::cartlify."DeliveryMethod"
       ) as pickup`,
      orderId,
    )
  )[0]!.pickup;

// an admin ships a paid order the way the app does: a pickup is made ready by its step (the
// status), any other order is sent by hand (shipBySend) and follows its parcel. The session acts as
// an admin or root; the id of the order, none when it was not paid
export async function shipIn(
  db: DbSession,
  orderId: number,
  shippedAt?: string,
): Promise<{ id: number }[]> {
  if (!(await isPickup(db, orderId))) return shipBySend(db, orderId, shippedAt);
  return db.rows<{ id: number }>(
    `update cartlify.orders set status = 'shipped' where id = $1 and status = 'paid' returning id`,
    orderId,
  );
}

// an admin delivers a shipped order the way the app does: a pickup is collected by its step, any
// other order by its sends on their way marked delivered (deliverSends), at the moment given (utc
// without a zone) or now. The session acts as an admin or root; the rows it moved
export async function deliverIn(
  db: DbSession,
  orderId: number,
  deliveredAt?: string,
): Promise<{ id: number }[]> {
  if (!(await isPickup(db, orderId))) return deliverSends(db, orderId, deliveredAt);
  return db.rows<{ id: number }>(
    `update cartlify.orders set status = 'delivered',
       "deliveredAt" = coalesce($2::timestamp(3), "deliveredAt")
     where id = $1 and status = 'shipped' returning id`,
    orderId,
    deliveredAt ?? null,
  );
}
