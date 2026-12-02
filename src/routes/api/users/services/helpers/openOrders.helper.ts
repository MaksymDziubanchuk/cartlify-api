import {
  withdrawalEndsOf,
  withdrawalOpenOf,
} from '@routes/api/orders/services/helpers/withdrawal.helper.js';

import type { Prisma } from '@prisma/client';

// the orders of an account that live on after its deletion, or are cancelled by it

export type OpenOrder = {
  id: number;
  status: 'waiting' | 'paid' | 'shipped';
  total: Prisma.Decimal;
  // how it goes to the buyer
  delivery: { method: 'manual' | 'pickup' | 'carrier' } | null;
  items: {
    quantity: number;
    productName: string | null;
    variantId: number;
    product: { name: string };
  }[];
};

// why an order is listed before the account goes: it waits for payment (it is cancelled), it is paid
// or on its way (it lives on), the buyer may still withdraw from it (the delivered one inside its
// period), a statement of withdrawal or return is open for it. A statement and an order live on
// without the account: the buyer reaches them through the mails and the public form of withdrawal
export type OpenOrderReason = 'PAYMENT_WAITING' | 'IN_PROGRESS' | 'WITHDRAWAL_OPEN' | 'RETURN_OPEN';

// the orders the person has to know about before the account goes: the open ones, and all of them
// with their reasons (listed)
export async function readOpenOrders(db: Prisma.TransactionClient, userId: number) {
  const open = (await db.order.findMany({
    where: {
      userId,
      OR: [{ status: 'waiting', confirmed: true }, { status: { in: ['paid', 'shipped'] } }],
    },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      status: true,
      total: true,
      delivery: { select: { method: true } },
      items: {
        orderBy: { id: 'asc' },
        select: {
          quantity: true,
          productName: true,
          variantId: true,
          product: { select: { name: true } },
        },
      },
    },
  })) as OpenOrder[];

  // the orders that are not open but still count: a delivered one the buyer may withdraw from,
  // and any one with a statement open. One query each, in turn
  const delivered = await db.order.findMany({
    where: { userId, status: 'delivered' },
    select: { id: true, deliveredAt: true, withdrawalDays: true },
  });
  const ends = await withdrawalEndsOf(db, delivered);
  const withdrawable = new Set(
    delivered
      .filter((order) => withdrawalOpenOf('delivered', ends.get(order.id), Date.now()))
      .map((order) => order.id),
  );
  const stated = new Set(
    (
      await db.orderReturn.findMany({
        where: { closedAt: null, order: { userId } },
        select: { orderId: true },
      })
    ).map((row) => row.orderId),
  );

  const openIds = new Set(open.map((order) => order.id));
  const alsoIds = [...new Set([...withdrawable, ...stated])].filter((id) => !openIds.has(id));
  const also = alsoIds.length
    ? await db.order.findMany({
        where: { id: { in: alsoIds } },
        select: { id: true, status: true, total: true },
      })
    : [];

  const reasonsOf = (id: number, status: string): OpenOrderReason[] => [
    ...(status === 'waiting' ? (['PAYMENT_WAITING'] as const) : []),
    ...(status === 'paid' || status === 'shipped' ? (['IN_PROGRESS'] as const) : []),
    ...(withdrawable.has(id) ? (['WITHDRAWAL_OPEN'] as const) : []),
    ...(stated.has(id) ? (['RETURN_OPEN'] as const) : []),
  ];

  const listed = [...open, ...also]
    .sort((a, b) => a.id - b.id)
    .map((order) => ({
      orderId: order.id,
      status: order.status,
      total: order.total.toString(),
      reasons: reasonsOf(order.id, order.status),
    }));

  return { open, listed };
}
