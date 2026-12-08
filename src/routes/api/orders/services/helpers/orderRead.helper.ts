import { variantRowSelect } from '@routes/api/products/services/helpers/variant.helper.js';

import { shipmentCostsOf } from './shipment.helper.js';

import type { ParcelState, Prisma } from '@prisma/client';
import type { ShipmentBoxDto } from 'types/dto/orders.dto.js';

// what the answers of the orders read of an order, its delivery and its sends

// what every order answer reads: the cart, the confirmation, one order, the list and the status
// change of an admin. The payment id stays internal and is not read
export const orderResponseSelect = {
  id: true,
  userId: true,
  status: true,
  confirmed: true,
  reservationExpiresAt: true,
  total: true,
  paidAt: true,
  cancelledAt: true,
  deliveredAt: true,
  // the days the order kept from the contract; their end is counted by the database
  withdrawalDays: true,
  // where the order stands as to its statements of withdrawal and return
  returnStatus: true,
  // what keeps the order from its sending, and the warning of the provider about an order already
  // sent, for the view of an admin
  holds: true,
  fraudWarnedAt: true,
  // a pickup the buyer was reminded to collect: the system refuses it as many days later
  pickupRemindedAt: true,
  // the labels the provider made that the shop could not keep, for the view of an admin
  unkeptParcels: true,
  // the mails of the buyer about the order that did not arrive, for the view of an admin
  bouncedMails: true,
  invoiceRequested: true,
  createdAt: true,
  updatedAt: true,
  items: {
    select: {
      id: true,
      productId: true,
      variantId: true,
      quantity: true,
      unitPrice: true,
      totalPrice: true,
      productName: true,
      // the tax the confirmation fixed (db/05, confirm_order)
      taxRule: true,
      taxCountry: true,
      taxRate: true,
      taxAmount: true,
      // the rule of withdrawal kept by the item (db/05); a cart shows the rule of now instead
      withdrawal: true,

      // the product of the position, and its variant as the catalog reads it (the price, the sale,
      // the stock, the weight and the pictures of THIS variant); a query reads at most two
      // relations side by side
      product: { select: { id: true, name: true, categoryId: true, deletedAt: true } },
      variant: { select: variantRowSelect },
    },
    orderBy: { id: 'asc' },
  },
} satisfies Prisma.OrderSelect;

// where an order goes and the sends of it. The relations of one query run at once on the one
// connection of a transaction, and pg warns of a query started while another runs: so the order
// is read with its items only, and its delivery and its sends are read apart and put on it
// (withDeliveryAndSends)
export const orderDeliverySelect = {
  method: true,
  recipientFirstName: true,
  recipientLastName: true,
  recipientPhone: true,
  country: true,
  postalCode: true,
  city: true,
  street: true,
  house: true,
  apartment: true,
  note: true,
  price: true,
  // the tax the price of the delivery holds, as the confirmation fixed it
  taxRule: true,
  taxLines: true,
  taxAmount: true,
} satisfies Prisma.OrderDeliverySelect;

export type OrderDeliveryRow = Prisma.OrderDeliveryGetPayload<{
  select: typeof orderDeliverySelect;
}>;

export const orderShipmentSelect = {
  id: true,
  carrier: true,
  trackingNumber: true,
  trackingUrl: true,
  shippedAt: true,
  deliveredAt: true,
  stateByHand: true,
  revivedAt: true,
  problemAt: true,
  problemCode: true,
  state: true,
  labelUrl: true,
  customsInvoice: true,
} satisfies Prisma.OrderShipmentSelect;

// a send with what the shop paid the carrier for it: the sum of its lines in the money journal
// (the first cost and its corrections), null while none was written; and its boxes, for the staff
// (a buyer reads none, the policy of the boxes)
export type OrderShipmentRow = Prisma.OrderShipmentGetPayload<{
  select: typeof orderShipmentSelect;
}> & { cost: number | null; boxes: ShipmentBoxDto[] };

// the states of a parcel a buyer is shown: the carrier has it, or had it
export const SHOWN_STATES: readonly ParcelState[] = [
  'sent',
  'delivered',
  'returning',
  'returned',
  'lost',
];

type OrderRowWithoutShipments = Prisma.OrderGetPayload<{ select: typeof orderResponseSelect }>;

// the order as the answers read it: the buyer is given the send on its way, without its cost
export type OrderResponseRow = OrderRowWithoutShipments & {
  delivery: OrderDeliveryRow | null;
  shipments: OrderShipmentRow[];
};

// the delivery and the sends of the rows, the latest send of an order first, each send with what it
// cost the shop (from the money journal): one query for each, one after the other, for all the rows
export async function withDeliveryAndSends<T extends { id: number }>(
  db: Prisma.TransactionClient,
  rows: T[],
): Promise<(T & { delivery: OrderDeliveryRow | null; shipments: OrderShipmentRow[] })[]> {
  if (rows.length === 0) return [];

  const orderIds = rows.map((row) => row.id);

  const deliveries = await db.orderDelivery.findMany({
    where: { orderId: { in: orderIds } },
    select: { ...orderDeliverySelect, orderId: true },
  });

  const sends = await db.orderShipment.findMany({
    where: { orderId: { in: orderIds }, returnId: null },
    orderBy: [{ shippedAt: 'desc' }, { id: 'desc' }],
    select: { ...orderShipmentSelect, orderId: true },
  });

  // what the shop paid for each send: its lines (money.shipping_cost, money.correction, and what a
  // carrier gave back for a label voided, money.shipping_refund)
  const costOf = await shipmentCostsOf(
    db,
    sends.map((send) => send.id),
  );

  // the boxes of the sends, in their order (a buyer is shown only their numbers at the carrier)
  const boxes = sends.length
    ? await db.shipmentBox.findMany({
        where: { shipmentId: { in: sends.map((send) => send.id) } },
        orderBy: [{ shipmentId: 'asc' }, { number: 'asc' }],
        select: {
          shipmentId: true,
          number: true,
          weightGrams: true,
          lengthMm: true,
          widthMm: true,
          heightMm: true,
          trackingNumber: true,
          labelUrl: true,
          items: true,
        },
      })
    : [];
  const boxesOf = new Map<number, ShipmentBoxDto[]>();
  for (const { shipmentId, items, ...box } of boxes) {
    boxesOf.set(shipmentId, [
      ...(boxesOf.get(shipmentId) ?? []),
      { ...box, items: items as ShipmentBoxDto['items'] },
    ]);
  }

  const deliveryOf = new Map<number, OrderDeliveryRow>();
  for (const { orderId, ...delivery } of deliveries) deliveryOf.set(orderId, delivery);

  const sendsOf = new Map<number, OrderShipmentRow[]>();
  for (const { orderId, ...send } of sends) {
    sendsOf.set(orderId, [
      ...(sendsOf.get(orderId) ?? []),
      { ...send, cost: costOf.get(send.id) ?? null, boxes: boxesOf.get(send.id) ?? [] },
    ]);
  }

  return rows.map((row) => ({
    ...row,
    delivery: deliveryOf.get(row.id) ?? null,
    shipments: sendsOf.get(row.id) ?? [],
  }));
}

// one order as the answers read it, or null when it is not there or the context may not see it
export async function readOrderResponse(
  db: Prisma.TransactionClient,
  id: number,
): Promise<OrderResponseRow | null> {
  const row = await db.order.findUnique({ where: { id }, select: orderResponseSelect });
  if (!row) return null;

  const [full] = await withDeliveryAndSends(db, [row]);
  return full;
}
