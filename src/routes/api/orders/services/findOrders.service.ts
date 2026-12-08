import type { Prisma } from '@prisma/client';

import { undoneTx, tx } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { seesShopMoney } from '@db/moneyManager.helper.js';
import { toCsv, type CsvColumn } from '@helpers/csv.js';
import { ForbiddenError, InternalError, isAppError } from '@utils/errors.js';

import {
  freshenUnconfirmedOrders,
  mapOrderRowToResponse,
  orderContextOf,
  orderResponseSelect,
  withDeliveryAndSends,
  normalizeFindOrdersInput,
  buildOrdersWhere,
  buildOrdersCursorWhere,
  buildOrdersOrderBy,
  makeNextOrdersCursor,
  makeMissingCostCursor,
  ordersByMissingCost,
  itemNameOf,
  shipmentCostsOf,
} from './helpers/index.js';
import { ordersOfParcelCase } from './helpers/parcelCases.helper.js';
import { pickupsRefusedSoon } from './helpers/pickupRefusal.helper.js';

import type {
  FindOrdersDto,
  GetOrdersResponseDto,
  OrderBuyerDto,
  OrderListItemDto,
  OrderResponseDto,
} from 'types/dto/orders.dto.js';
import type { UserId } from 'types/ids.js';

const ONE_SNAPSHOT = { isolationLevel: 'RepeatableRead' } as const;

// the buyer an admin sees in each row; a deleted account keeps its id and the name Guest
const buyerSelect = { id: true, name: true, email: true, deletedAt: true } as const;

const buyerOf = (user: {
  id: number;
  name: string | null;
  email: string;
  deletedAt: Date | null;
}): OrderBuyerDto => ({
  id: user.id as UserId,
  name: user.name,
  email: user.deletedAt ? null : user.email,
  deleted: user.deletedAt !== null,
});

// the orders of the case of the parcels the list asks, in its transaction; none without the filter
const parcelOrderIdsOf = (
  tx: Prisma.TransactionClient,
  q: ReturnType<typeof normalizeFindOrdersInput>,
) =>
  q.parcels && q.parcels !== 'none'
    ? ordersOfParcelCase(tx, q.parcels, q.parcelsMadeTo)
    : undefined;

// the pickups the system refuses soon the list asks, in its transaction; none without the filter
const pickupOrderIdsOf = (
  tx: Prisma.TransactionClient,
  q: ReturnType<typeof normalizeFindOrdersInput>,
) => (q.pickups === 'refusal_due' ? pickupsRefusedSoon(tx) : undefined);

const whereOf = (
  q: ReturnType<typeof normalizeFindOrdersInput>,
  parcelOrderIds: number[] | undefined,
  pickupOrderIds: number[] | undefined,
) =>
  buildOrdersWhere({
    actorId: q.actorId,
    actorRole: q.actorRole,
    status: q.status,
    statuses: q.statuses,
    returnStatuses: q.returnStatuses,
    confirmed: q.confirmed,
    paidFrom: q.paidFrom,
    paidTo: q.paidTo,
    updatedFrom: q.updatedFrom,
    updatedTo: q.updatedTo,
    userId: q.userId,
    productId: q.productId,
    variantId: q.variantId,
    q: q.q,
    deliveryMethod: q.deliveryMethod,
    country: q.country,
    carrier: q.carrier,
    shippedWithoutNumber: q.shippedWithoutNumber,
    deliveryCharged: q.deliveryCharged,
    withoutWeight: q.withoutWeight,
    shippingCostMissing: q.shippingCostMissing,
    shippedTo: q.shippedTo,
    holds: q.holds,
    fraudWarnedFrom: q.fraudWarnedFrom,
    receipts: q.receipts,
    receiptsMadeTo: q.receiptsMadeTo,
    parcelOrderIds,
    pickupOrderIds,
    withoutParcels: q.parcels === 'none',
    sortBy: q.sortBy,
  });

// an order of the list as its card gives it, or, for an admin without the right of the money
// (decision 21 of the check of the logic), with none of its money: the sums, the prices of the
// items and of the delivery, the tax, what the carriers cost, the lines of the money journal, the
// money the statements gave back. Added up over the list, they are the money of the shop; the card
// of an order keeps them
function withMoneyOf(order: OrderResponseDto, money: boolean): OrderListItemDto {
  if (money) return order;
  const { tax: _tax, ...rest } = order;
  return {
    ...rest,
    itemsTotal: null,
    total: null,
    items: order.items.map(({ tax: _itemTax, ...item }) => ({
      ...item,
      unitPrice: null,
      totalPrice: null,
    })),
    delivery: order.delivery && { ...order.delivery, price: null },
    ...(order.shipments
      ? { shipments: order.shipments.map((send) => ({ ...send, cost: null })) }
      : {}),
    ...(order.money ? { money: [] } : {}),
    ...(order.returnUnits
      ? { returnUnits: { ...order.returnUnits, refundedTotal: null, netTotal: null } }
      : {}),
    ...(order.deliveryQuotes
      ? { deliveryQuotes: order.deliveryQuotes.map((quote) => ({ ...quote, price: null })) }
      : {}),
    ...(order.withdrawals
      ? {
          withdrawals: order.withdrawals.map((statement) => ({
            ...statement,
            refundedTotal: null,
            refunds: statement.refunds.map((refund) => ({
              ...refund,
              amount: null,
              deduction: null,
            })),
            items: statement.items.map((item) => ({ ...item, amount: null })),
            parcels: statement.parcels.map((parcel) => ({ ...parcel, buyerPaid: null })),
          })),
        }
      : {}),
  };
}

export async function findOrders(dto: FindOrdersDto): Promise<GetOrdersResponseDto> {
  const q = normalizeFindOrdersInput(dto);
  const { actorId, actorRole, limit, cursor, sortBy, sortDir } = q;
  const isAdmin = actorRole === 'ADMIN' || actorRole === 'ROOT';
  // the sums of the orders of the shop are money of the shop: an admin without the right of the
  // money sees the money of an order in its card only (decision 13 of the second check), so the
  // list gives them none, and no order by it
  const money = !isAdmin || (await seesShopMoney({ actorId: Number(actorId), actorRole }));
  if (!money && sortBy === 'total') throw new ForbiddenError('MONEY_MANAGER_REQUIRED');

  // the oldest send without a cost is a value of many rows: that sort reads the ids first
  const byMissingCost = sortBy === 'shippingCostMissingSince';
  const cursorWhere = byMissingCost
    ? undefined
    : buildOrdersCursorWhere({ sortBy, sortDir, cursor });
  const orderBy = buildOrdersOrderBy(sortBy, sortDir);

  try {
    // a read: the unconfirmed orders are shown fresh, and the transaction is undone
    return await undoneTx(async (tx) => {
      // set rls session context
      await setUserContext(tx, { userId: actorId, role: actorRole });

      const baseWhere = whereOf(q, await parcelOrderIdsOf(tx, q), await pickupOrderIdsOf(tx, q));
      const where = cursorWhere ? { AND: [baseWhere, cursorWhere] } : baseWhere;

      // unconfirmed orders of the user show current prices and no hidden variants (nothing of it
      // is kept: the confirmation brings an order there itself), paid ones keep the prices they
      // were paid with: a confirmed order never changes its items
      if (actorRole === 'USER') await freshenUnconfirmedOrders(tx, Number(actorId));

      let rows;
      let total: number;
      let since = new Map<number, Date>();
      if (byMissingCost) {
        const sorted = await ordersByMissingCost(tx, baseWhere, sortDir, cursor);
        const pageIds = sorted.ids.slice(0, limit + 1);
        const found = await tx.order.findMany({
          where: { id: { in: pageIds } },
          select: orderResponseSelect,
        });
        rows = pageIds.map((id) => found.find((row) => row.id === id)!);
        total = sorted.total;
        since = sorted.since;
      } else {
        rows = await tx.order.findMany({
          where,
          orderBy,
          take: limit + 1,
          select: orderResponseSelect,
        });
        total = await tx.order.count({ where: baseWhere });
      }

      const hasNext = rows.length > limit;
      const pageRows = await withDeliveryAndSends(tx, hasNext ? rows.slice(0, limit) : rows);

      // an admin sees who bought each order, read apart from the orders
      const buyers = isAdmin
        ? new Map(
            (
              await tx.user.findMany({
                where: { id: { in: [...new Set(pageRows.map((row) => row.userId))] } },
                select: buyerSelect,
              })
            ).map((buyer) => [buyer.id, buyer]),
          )
        : new Map<number, Parameters<typeof buyerOf>[0]>();

      const context = await orderContextOf(tx, pageRows, isAdmin ? 'admin' : 'buyer');

      const last = pageRows[pageRows.length - 1];
      const nextCursor =
        hasNext && last
          ? byMissingCost
            ? makeMissingCostCursor(last.id, since.get(last.id)!, sortDir)
            : makeNextOrdersCursor(sortBy, last, sortDir)
          : null;

      return {
        items: pageRows.map((row) => ({
          ...withMoneyOf(mapOrderRowToResponse(row, context, isAdmin ? 'admin' : 'buyer'), money),
          ...(isAdmin ? { buyer: buyerOf(buyers.get(row.userId)!) } : {}),
        })),
        limit,
        nextCursor,
        total,
      };
      // one snapshot for every read of the page: an order, its buyer and its parts are seen as they
      // were together, never an order whose buyer another request removed in between
    }, ONE_SNAPSHOT);
  } catch (err) {
    if (isAppError(err)) throw err;
    throw new InternalError({ reason: 'ORDERS_LIST_UNEXPECTED' }, err);
  }
}

type CsvOrder = {
  id: number;
  status: string;
  returnStatus: string;
  paidAt: Date | null;
  total: unknown;
  delivery: {
    method: string;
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
    price: unknown;
  } | null;
  // the sends a carrier has or had, the first one first, with what the shop pays the carrier for each (the money journal), none while it is not written
  shipments: { carrier: string | null; trackingNumber: string | null; cost: number | null }[];
  user: { email: string; deletedAt: Date | null };
  items: {
    quantity: number;
    productName: unknown;
    variantId: number;
    product: { name: string };
    variant: { weightGrams: number | null };
  }[];
};

// the weight of the order: what the variants that have a weight add up to (the weight of one times
// the units), and whether every variant has one
// the carriers and the numbers of the sends of an order, each once, in the order of the sends
const listOf = (values: (string | null)[]): string | null =>
  [...new Set(values.filter((value): value is string => Boolean(value)))].join('; ') || null;

// what the shop pays for the sends of an order together, null while no cost of them is written
const costOf = (row: CsvOrder): number | null => {
  const known = row.shipments.flatMap((send) => (send.cost === null ? [] : [send.cost]));
  return known.length ? known.reduce((sum, cost) => sum + Math.round(cost * 100), 0) / 100 : null;
};

const weightOf = (row: CsvOrder) => ({
  grams: row.items.reduce((sum, item) => sum + (item.variant.weightGrams ?? 0) * item.quantity, 0),
  complete: row.items.every((item) => item.variant.weightGrams !== null),
});

// a line for each order to pack and hand to the courier: the buyer, the recipient, where to, how, what
// and how much it weighs, and what the send is
const CSV_COLUMNS: CsvColumn<CsvOrder>[] = [
  { header: 'Order', kind: 'number', value: (row) => row.id },
  { header: 'Status', kind: 'text', value: (row) => row.status },
  // a delivered order may be fully returned: the status alone does not say it
  { header: 'Return status', kind: 'text', value: (row) => row.returnStatus },
  { header: 'Paid at', kind: 'text', value: (row) => row.paidAt?.toISOString() },
  {
    header: 'Buyer email',
    kind: 'text',
    value: (row) => (row.user.deletedAt ? null : row.user.email),
  },
  {
    header: 'Recipient',
    kind: 'text',
    value: (row) =>
      [row.delivery?.recipientFirstName, row.delivery?.recipientLastName].filter(Boolean).join(' '),
  },
  { header: 'Phone', kind: 'text', value: (row) => row.delivery?.recipientPhone },
  { header: 'Method', kind: 'text', value: (row) => row.delivery?.method },
  { header: 'Country', kind: 'text', value: (row) => row.delivery?.country },
  { header: 'Postal code', kind: 'text', value: (row) => row.delivery?.postalCode },
  { header: 'City', kind: 'text', value: (row) => row.delivery?.city },
  { header: 'Street', kind: 'text', value: (row) => row.delivery?.street },
  { header: 'House', kind: 'text', value: (row) => row.delivery?.house },
  { header: 'Apartment', kind: 'text', value: (row) => row.delivery?.apartment },
  { header: 'Note', kind: 'text', value: (row) => row.delivery?.note },
  // the money columns (the delivery price, the total, the shipping cost) are empty for an admin
  // without the right of the money (findOrdersCsv)
  {
    header: 'Delivery price',
    kind: 'money',
    value: (row) =>
      row.delivery && row.delivery.price !== null ? Number(row.delivery.price) : null,
  },
  {
    header: 'Items',
    kind: 'text',
    // the name an item was confirmed with: the name of its variant
    value: (row) => row.items.map((item) => `${itemNameOf(item)} x ${item.quantity}`).join('; '),
  },
  { header: 'Weight g', kind: 'number', value: (row) => weightOf(row).grams },
  {
    header: 'Weight complete',
    kind: 'text',
    value: (row) => (weightOf(row).complete ? 'yes' : 'no'),
  },
  {
    header: 'Total',
    kind: 'money',
    value: (row) => (row.total === null ? null : Number(row.total)),
  },
  // an order in several parcels: every send, the costs added up
  {
    header: 'Carrier',
    kind: 'text',
    value: (row) => listOf(row.shipments.map((send) => send.carrier)),
  },
  {
    header: 'Tracking number',
    kind: 'text',
    value: (row) => listOf(row.shipments.map((send) => send.trackingNumber)),
  },
  { header: 'Shipping cost', kind: 'money', value: costOf },
];

// every order of the filters as a csv file, in the order of the sort, without pages (admin and
// root only: normalizeFindOrdersInput refuses the format to a buyer)
export async function findOrdersCsv(
  dto: FindOrdersDto,
): Promise<{ fileName: string; body: string }> {
  const q = normalizeFindOrdersInput(dto);
  const money = await seesShopMoney({ actorId: Number(q.actorId), actorRole: q.actorRole });
  if (!money && q.sortBy === 'total') throw new ForbiddenError('MONEY_MANAGER_REQUIRED');

  try {
    const rows = await tx(async (tx) => {
      await setUserContext(tx, { userId: q.actorId, role: q.actorRole });

      const where = whereOf(q, await parcelOrderIdsOf(tx, q), await pickupOrderIdsOf(tx, q));
      // the oldest send without a cost is a value of many rows: that sort reads the ids first
      const byMissingCost =
        q.sortBy === 'shippingCostMissingSince'
          ? (await ordersByMissingCost(tx, where, q.sortDir)).ids
          : null;

      // a query reads at most two relations side by side, so the sends and the buyers are read apart
      const found = await tx.order.findMany({
        where: byMissingCost ? { id: { in: byMissingCost } } : where,
        ...(byMissingCost ? {} : { orderBy: buildOrdersOrderBy(q.sortBy, q.sortDir) }),
        select: {
          id: true,
          userId: true,
          status: true,
          returnStatus: true,
          paidAt: true,
          total: true,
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
              quantity: true,
              productName: true,
              variantId: true,
              product: { select: { name: true } },
              variant: { select: { weightGrams: true } },
            },
          },
        },
      });

      const orders = byMissingCost
        ? byMissingCost.map((id) => found.find((order) => order.id === id)!)
        : found;

      // the sends a carrier has or had, the first one first (a parcel only made, or voided, is no
      // send)
      const sends = await tx.orderShipment.findMany({
        where: {
          orderId: { in: orders.map((order) => order.id) },
          returnId: null,
          state: { notIn: ['created', 'void_pending', 'voided'] },
        },
        orderBy: [{ shippedAt: 'asc' }, { id: 'asc' }],
        select: { id: true, orderId: true, carrier: true, trackingNumber: true },
      });
      // what the shop paid for each of them: the lines of the money journal
      const costs = await shipmentCostsOf(
        tx,
        sends.map((send) => send.id),
      );
      const buyers = await tx.user.findMany({
        where: { id: { in: [...new Set(orders.map((order) => order.userId))] } },
        select: { id: true, email: true, deletedAt: true },
      });
      const buyerOf = new Map(buyers.map((buyer) => [buyer.id, buyer]));

      return orders.map((order) => ({
        ...order,
        // none of the money for an admin without the right of it (withMoneyOf)
        total: money ? order.total : null,
        delivery: order.delivery && (money ? order.delivery : { ...order.delivery, price: null }),
        shipments: sends
          .filter((send) => send.orderId === order.id)
          .map((send) => ({
            carrier: send.carrier,
            trackingNumber: send.trackingNumber,
            cost: money ? (costs.get(send.id) ?? null) : null,
          })),
        user: buyerOf.get(order.userId)!,
      }));
    }, ONE_SNAPSHOT);

    return {
      fileName: `cartlify-orders-${new Date().toISOString().slice(0, 10)}.csv`,
      body: toCsv(CSV_COLUMNS, rows),
    };
  } catch (err) {
    if (isAppError(err)) throw err;
    throw new InternalError({ reason: 'ORDERS_CSV_UNEXPECTED' }, err);
  }
}
