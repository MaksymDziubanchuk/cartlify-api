import { askMoneyManager } from '@db/moneyManager.helper.js';
import { returnCodeOf } from '@helpers/returns.js';
import { hiddenText } from '@helpers/rootHidden.js';
import { decimalToNumber } from '@helpers/safeNormalizer.js';
import { itemNameOf } from '@routes/api/orders/services/helpers/itemName.helper.js';

import {
  paidOfRowBy,
  readMoneyLeft,
  readPaymentWaits,
  readUnitsLeft,
} from './returnCardMoney.helper.js';
import {
  deductibleOf,
  lastLineOfRow,
  namesRowOrOrigin,
  readReturnMoneyLines,
  shipmentCostOf,
  type ReturnMoneyLine,
} from './returnMoneyLines.helper.js';

import type { Prisma } from '@prisma/client';
import type { ReturnDto, ReturnPersonDto } from 'types/dto/returns.dto.js';
import type { Role } from 'types/user.js';

type Db = Prisma.TransactionClient;

const iso = (date: Date | null): string | null => (date ? date.toISOString() : null);

// the order the statement stands on, with where it went
const CARD_ORDER_SELECT = {
  id: true,
  total: true,
  status: true,
  returnStatus: true,
  returnShippingPaidBy: true,
  userId: true,
  paymentId: true,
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
    },
  },
} satisfies Prisma.OrderSelect;

type CardOrder = Prisma.OrderGetPayload<{ select: typeof CARD_ORDER_SELECT }>;

type CardPerson = {
  id: number;
  name: string | null;
  email: string;
  role: Role;
  deletedAt: Date | null;
};

// root, as the journals show it to an admin: its id, its name and email hidden
const personAsSeenBy =
  (viewer: Role, people: readonly CardPerson[]) =>
  (id: number | null): ReturnPersonDto | null => {
    if (id === null) return null;
    const person = people.find((one) => one.id === id);
    if (!person) return null;
    if (viewer !== 'ROOT' && person.role === 'ROOT') {
      return { id: person.id, name: hiddenText(person.name), email: hiddenText(person.email)! };
    }
    return { id: person.id, name: person.name, email: person.email };
  };

// the order with its buyer and the recipient
function orderPartOf(
  orderId: number,
  order: CardOrder | null,
  buyer: CardPerson | undefined,
): ReturnDto['order'] {
  return order
    ? {
        id: order.id,
        status: order.status,
        returnStatus: order.returnStatus,
        // the account of the order; a deleted one keeps no address that leads anywhere
        buyer: buyer
          ? {
              id: buyer.id,
              name: buyer.name,
              email: buyer.deletedAt ? null : buyer.email,
              deleted: buyer.deletedAt !== null,
            }
          : null,
        recipient: order.delivery
          ? {
              method: order.delivery.method,
              firstName: order.delivery.recipientFirstName,
              lastName: order.delivery.recipientLastName,
              phone: order.delivery.recipientPhone,
              country: order.delivery.country,
              postalCode: order.delivery.postalCode,
              city: order.delivery.city,
              street: order.delivery.street,
              house: order.delivery.house,
              apartment: order.delivery.apartment,
              note: order.delivery.note,
            }
          : null,
      }
    : {
        id: orderId,
        status: 'unknown',
        returnStatus: 'none',
        buyer: null,
        recipient: null,
      };
}

// the shop paid the parcel of the goods back to the shop; what the buyer paid the carrier for it
// is more than the order cost (a typo to check before money goes)
function warningsOf(
  parcels: readonly { id: number; direction: string; buyerPaid: Prisma.Decimal | null }[],
  lines: ReturnMoneyLine[],
  order: CardOrder | null,
): ReturnDto['warnings'] {
  const back = parcels.filter((parcel) => parcel.direction === 'to_shop');

  return [
    ...(back.some((parcel) => (shipmentCostOf(lines, parcel.id) ?? 0) > 0)
      ? (['shop_paid_parcel'] as const)
      : []),
    ...(order &&
    back.some((parcel) => parcel.buyerPaid !== null && parcel.buyerPaid.greaterThan(order.total))
      ? (['buyer_paid_over_total'] as const)
      : []),
  ];
}

// the card of a statement for an admin (6.2): the statement, its rows, the order it stands on with
// its buyer and recipient, the people it names, its steps (the journal of the statements)
// and what its money did (the money journal: the parts of its transfers, their failures, money sent
// outside the app, the way back paid back, what its parcels cost). Whether a dispute of the payment
// is open at the bank or a refund made by hand waits for root: no transfer goes then. Root, as the
// journals show it, is hidden from an admin. A query of a transaction reads at most two relations
// beside its row, so the parts are read apart, one after the other; null when the statement is not
// there
export async function readReturnCard(
  db: Db,
  returnId: number,
  viewer: Role,
): Promise<ReturnDto | null> {
  const row = await db.orderReturn.findUnique({
    where: { id: returnId },
    select: {
      id: true,
      orderId: true,
      number: true,
      extendsId: true,
      splitFromId: true,
      statedAt: true,
      source: true,
      createdById: true,
      basis: true,
      reason: true,
      description: true,
      contactName: true,
      contactEmail: true,
      ip: true,
      userAgent: true,
      acceptedAt: true,
      acceptedById: true,
      closedAt: true,
      closedById: true,
      closeCode: true,
      closeNote: true,
      refundedTotal: true,
      bouncedMails: true,
      createdAt: true,
      updatedAt: true,
    },
  });
  if (!row) return null;

  const rows = await db.orderReturnItem.findMany({
    where: { returnId },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      orderItemId: true,
      quantity: true,
      goods: true,
      notAcceptedReason: true,
      money: true,
      amount: true,
      amountNote: true,
      paidUnits: true,
      splitFromId: true,
      refusedCode: true,
      goodsSetAt: true,
      goodsSetById: true,
      moneyAwaitsManager: true,
      orderItem: {
        select: {
          productId: true,
          variantId: true,
          productName: true,
          product: { select: { name: true } },
        },
      },
    },
  });

  const order = await db.order.findUnique({
    where: { id: row.orderId },
    select: CARD_ORDER_SELECT,
  });

  // the steps of the statement, whoever took them
  const history = await db.returnLog.findMany({
    where: { returnId },
    orderBy: { id: 'asc' },
    select: { id: true, createdAt: true, event: true, actorId: true, actorRole: true, meta: true },
  });

  // the statements split from this one
  const splits = await db.orderReturn.findMany({
    where: { splitFromId: returnId },
    orderBy: { id: 'asc' },
    select: { id: true },
  });

  // the parcels of the statement, and the rows each parcel to the buyer carried back
  const parcels = await db.orderShipment.findMany({
    where: { returnId },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      direction: true,
      carrier: true,
      trackingNumber: true,
      trackingUrl: true,
      shippedAt: true,
      recordedById: true,
      confirmedAt: true,
      confirmedById: true,
      buyerPaid: true,
      createdAt: true,
    },
  });
  const sentBack = await db.orderReturnItem.findMany({
    where: { returnId, backShipmentId: { not: null } },
    orderBy: { id: 'asc' },
    select: { id: true, backShipmentId: true },
  });

  const lines = (await readReturnMoneyLines(db, [returnId])).get(returnId) ?? [];
  const paymentId = order?.paymentId ?? null;

  const { disputeOpen, handRefundPending, bankMoneyPending } = await readPaymentWaits(
    db,
    paymentId,
  );

  const moneyLeft = await readMoneyLeft(db, returnId);

  const personIds = [
    ...new Set(
      [
        order?.userId ?? null,
        ...history.map((line) => line.actorId),
        row.createdById,
        row.acceptedById,
        row.closedById,
        ...lines.map((line) => line.actorId),
        ...rows.map((item) => item.goodsSetById),
        ...parcels.flatMap((parcel) => [parcel.recordedById, parcel.confirmedById]),
      ].filter((id): id is number => id !== null),
    ),
  ];
  const people = personIds.length
    ? await db.user.findMany({
        where: { id: { in: personIds } },
        select: { id: true, name: true, email: true, role: true, deletedAt: true },
      })
    : [];
  const personOf = personAsSeenBy(viewer, people);
  const buyer = people.find((one) => one.id === order?.userId);

  // the way back the next transfer may still take off: the cost of the parcels less what the
  // transfers took for them (begin_return_refund holds the same bound), while a row waits for its
  // money and the buyer owes the way back of the withdrawal
  const deductible =
    row.basis === 'withdrawal' &&
    order?.returnShippingPaidBy === 'buyer' &&
    rows.some((item) => item.money === 'not_refunded' || item.money === 'failed')
      ? deductibleOf(parcels.find((parcel) => parcel.direction === 'to_shop')?.id ?? null, lines)
      : 0;
  const unitsLeft = await readUnitsLeft(
    db,
    row.orderId,
    rows.map((item) => item.orderItemId),
  );
  const paidOfRow = paidOfRowBy(lines);
  // what the parcels back cost the shop and the lines of the money journal are money of the shop:
  // an admin without the right of the money reads none (the sums of the statement the buyer sees
  // stay). Every caller reads the card in the context of its actor
  const shopMoney = viewer !== 'ADMIN' || (await askMoneyManager(db));

  return {
    id: row.id,
    code: returnCodeOf(row.basis, row.orderId, row.number),
    orderId: row.orderId,
    extendsId: row.extendsId,
    splitFromId: row.splitFromId,
    splitIds: splits.map((one) => one.id),
    statedAt: row.statedAt.toISOString(),
    source: row.source,
    basis: row.basis,
    reason: row.reason,
    description: row.description,
    contact: { name: row.contactName, email: row.contactEmail },
    createdBy: personOf(row.createdById),
    ip: row.ip,
    userAgent: row.userAgent,
    acceptedAt: iso(row.acceptedAt),
    acceptedBy: personOf(row.acceptedById),
    closedAt: iso(row.closedAt),
    closedBy: personOf(row.closedById),
    closeCode: row.closeCode,
    closeNote: row.closeNote,
    refundedTotal: decimalToNumber(row.refundedTotal),
    disputeOpen,
    handRefundPending,
    bouncedMails: row.bouncedMails as unknown as ReturnDto['bouncedMails'],
    bankMoneyPending,
    moneyLeft,
    money: (shopMoney ? lines : []).map((line) => ({
      id: line.id,
      event: line.event,
      purpose: line.purpose,
      part: line.part,
      amount: line.amount,
      currency: line.currency,
      state: line.state,
      stateAt: iso(line.stateAt),
      createdAt: line.createdAt.toISOString(),
      happenedAt: iso(line.happenedAt),
      refundId: line.refundId,
      bankReference: line.bankReference,
      byDashboard: line.byDashboard,
      failure: line.failure,
      failureText: line.failureText,
      method: line.method,
      note: line.note,
      coversId: line.coversId,
      shipmentId: line.orderShipmentId,
      itemIds: rows.filter((item) => namesRowOrOrigin(line, rows, item.id)).map((item) => item.id),
      by: personOf(line.actorId),
    })),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    parcels: parcels.map((parcel) => ({
      id: parcel.id,
      direction: parcel.direction,
      carrier: parcel.carrier,
      trackingNumber: parcel.trackingNumber,
      trackingUrl: parcel.trackingUrl,
      // a parcel of a statement is sent from the start (order_shipments_state_chk)
      shippedAt: parcel.shippedAt!.toISOString(),
      recordedBy: personOf(parcel.recordedById),
      confirmedAt: iso(parcel.confirmedAt),
      confirmedBy: personOf(parcel.confirmedById),
      buyerPaid: parcel.buyerPaid === null ? null : decimalToNumber(parcel.buyerPaid),
      cost: shopMoney ? shipmentCostOf(lines, parcel.id) : null,
      itemIds: sentBack.filter((one) => one.backShipmentId === parcel.id).map((one) => one.id),
      createdAt: parcel.createdAt.toISOString(),
    })),
    deductible,
    warnings: warningsOf(parcels, lines, order),
    order: orderPartOf(row.orderId, order, buyer),
    history: history.map((line) => ({
      id: line.id,
      createdAt: line.createdAt.toISOString(),
      event: line.event,
      actorRole: line.actorRole,
      actor: personOf(line.actorId),
      changes: Array.isArray(line.meta) ? (line.meta as unknown[]) : [],
    })),
    items: rows.map((item) => ({
      id: item.id,
      orderItemId: item.orderItemId,
      productId: item.orderItem.productId,
      variantId: item.orderItem.variantId,
      name: itemNameOf(item.orderItem),
      quantity: item.quantity,
      goods: item.goods,
      notAcceptedReason: item.notAcceptedReason,
      money: item.money,
      amount: decimalToNumber(item.amount),
      paid: paidOfRow(item.id, item.money, decimalToNumber(item.amount)),
      amountNote: item.amountNote,
      goodsSetAt: iso(item.goodsSetAt),
      goodsSetBy: personOf(item.goodsSetById),
      paidUnits: item.paidUnits,
      paidUnitsLeft: unitsLeft.get(item.orderItemId) ?? 0,
      refundFailure: (() => {
        const failed = item.money === 'failed' ? lastLineOfRow(lines, rows, item) : null;
        return failed?.failure ? { code: failed.failure, text: failed.failureText } : null;
      })(),
      refusedCode: item.refusedCode,
      moneyAwaitsManager: item.moneyAwaitsManager,
    })),
  };
}
