import { itemNameOf } from '@routes/api/orders/services/helpers/itemName.helper.js';

import { readExportReturns } from './exportReturns.helper.js';

import type { Prisma } from '@prisma/client';
import type { OrderStatus } from 'types/dto/orders.dto.js';

// an order not confirmed yet: its items are named and priced as the catalog has them now
export const isCart = (status: OrderStatus): boolean =>
  status === 'pending' || status === 'unconfirmed';

// the orders of the person: what they held, where they went, what the buyer was told of their sends
// and the statements of return made on them
export async function readExportOrders(
  tx: Prisma.TransactionClient,
  userId: number,
  email: string,
) {
  const orderRows = await tx.order.findMany({
    where: { userId },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      status: true,
      total: true,
      createdAt: true,
      paidAt: true,
      cancelledAt: true,
      delivery: {
        select: {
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
        },
      },
      items: {
        orderBy: { id: 'asc' },
        select: {
          productId: true,
          variantId: true,
          quantity: true,
          unitPrice: true,
          totalPrice: true,
          productName: true,
          product: { select: { name: true } },
        },
      },
    },
  });

  // what the buyer is told of a send; what it cost the shop is no data of the person. A query
  // reads at most two relations side by side, so the sends are read apart
  const sends = await tx.orderShipment.findMany({
    where: { orderId: { in: orderRows.map((order) => order.id) }, returnId: null },
    orderBy: { id: 'asc' },
    select: {
      orderId: true,
      carrier: true,
      trackingNumber: true,
      trackingUrl: true,
      shippedAt: true,
      rolledBackAt: true,
    },
  });

  const returnsOf = await readExportReturns(
    tx,
    orderRows.map((order) => order.id),
    email,
  );

  return orderRows.map((order) => ({
    ...order,
    shipments: sends
      .filter((send) => send.orderId === order.id)
      .map(({ orderId: _orderId, ...send }) => send),
    returns: returnsOf(order.id),
  }));
}

// an order as the export gives it, with the names the variants have now
export function exportedOrderOf(
  { total, items, delivery, ...order }: Awaited<ReturnType<typeof readExportOrders>>[number],
  liveNames: ReadonlyMap<number, { name: string }>,
) {
  return {
    ...order,
    total: total.toString(),
    delivery: delivery && { ...delivery, price: delivery.price.toString() },
    // a position is a variant of a product: both ids, the name of the variant and the prices
    // the confirmation kept (the name and the price of now for a cart)
    items: items.map(({ product, productName, unitPrice, totalPrice, ...item }) => ({
      ...item,
      name: isCart(order.status)
        ? (liveNames.get(item.variantId)?.name ?? product.name)
        : itemNameOf({ productName, variantId: item.variantId, product }),
      unitPrice: unitPrice.toString(),
      totalPrice: totalPrice.toString(),
    })),
  };
}
