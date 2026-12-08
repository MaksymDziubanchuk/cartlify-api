import { seesShopMoney } from '@db/moneyManager.helper.js';
import type { Prisma, ReturnStatus } from '@prisma/client';

import { shopSettings } from '@config/shopSettings.js';
import { sendsToAddress } from '@config/deliveryMethods.js';
import { expiredUnitsOf } from '@db/expiredStock.helper.js';
import { variantNamesOf, type VariantNameInfo } from '@db/variantNames.helper.js';

import { deliveryPriceOf, deliveryQuotesOf } from '@helpers/deliveryPrice.js';
import { holdsOf, type OrderHoldReason } from '@helpers/orderHolds.js';
import { returnCodeOf } from '@helpers/returns.js';
import { decimalToNumber } from '@helpers/safeNormalizer.js';
import { requestText } from '@helpers/texts.js';
import { readProductWithdrawals } from '@db/productWithdrawal.helper.js';
import { withdrawalOf, type WithdrawalRuleName } from '@helpers/withdrawal.js';
import { withdrawalEndsOf, withdrawalOpenOf } from './withdrawal.helper.js';
import {
  isVariantVisible,
  variantShortOf,
} from '@routes/api/products/services/helpers/variant.helper.js';

import type {
  OrderDeliveryDto,
  OrderItemDto,
  OrderTaxDto,
  OrderMoneyLineDto,
  OrderResponseDto,
  OrderShipmentAdminDto,
  UnkeptParcelDto,
  BouncedMailDto,
} from 'types/dto/orders.dto.js';
import type {
  BuyerReturnDto,
  ReturnItemUnitsDto,
  ReturnSummaryDto,
  WithdrawableDto,
} from 'types/dto/returns.dto.js';
import { SHOWN_STATES, type OrderResponseRow } from './orderRead.helper.js';
import { buyerReturnsOf } from './buyerReturns.helper.js';

// what the items of orders need besides their rows: the units of batches that are over of their
// variants, by the day of the shop the transaction carries (the free units of an item leave them
// out), and the names the variants have now, for the items that do not carry a name of the
// confirmation, the rule of withdrawal of the products of the items that are not confirmed yet (a
// confirmed item keeps its own), and the end of the period of withdrawal of each delivered order
export type OrderContext = {
  expired: Map<number, number>;
  names: Map<number, VariantNameInfo>;
  rules: Map<number, WithdrawalRuleName>;
  withdrawalEnds: Map<number, Date>;
  // the end of the period of the contract, without the grace of the shop: the date the buyer is told
  withdrawalDeadlines: Map<number, Date>;
  // the statements of each order that has any, for the view of an admin
  returns: Map<number, ReturnSummaryDto[]>;
  // what the statements did to the items of each order that has any, for the view of an admin:
  // the units of each item and the money that went back, in cents
  returnUnits: Map<number, { items: Map<number, ReturnItemUnitsDto>; refundedCents: number }>;
  // the same statements with their path and money, for the view of the buyer
  withdrawals: Map<number, BuyerReturnDto[]>;
  // the units of each order the buyer can still state
  withdrawable: Map<number, WithdrawableDto[]>;
  // the money of each order the money journal holds, short, the oldest first, for the view of an
  // admin
  money: Map<number, OrderMoneyLineDto[]>;
};

export async function orderContextOf(
  db: Prisma.TransactionClient,
  rows: {
    id: number;
    status: string;
    confirmed: boolean;
    deliveredAt: Date | null;
    withdrawalDays: number | null;
    returnStatus: ReturnStatus;
    items: {
      id: number;
      quantity: number;
      withdrawal: WithdrawalRuleName;
      productId: number;
      variantId: number;
      productName: unknown;
    }[];
  }[],
  // who reads: an admin needs the summaries of the statements, the buyer their path and what they can
  // still state; each view reads only its own
  view: 'buyer' | 'admin' = 'buyer',
): Promise<OrderContext> {
  const expired = await expiredUnitsOf(
    db,
    rows.flatMap((row) => row.items.map((item) => item.variantId)),
  );
  // the name of a confirmed item is its copy; every other item shows the name of now
  const names = await variantNamesOf(
    db,
    rows.flatMap((row) =>
      row.items
        .filter((item) => !(row.confirmed && item.productName))
        .map((item) => item.variantId),
    ),
  );

  // the rule of now for the items of an order that is not confirmed
  const rules = new Map<number, WithdrawalRuleName>();
  const live = await readProductWithdrawals(
    db,
    rows.filter((row) => !row.confirmed).flatMap((row) => row.items.map((item) => item.productId)),
  );
  for (const [productId, row] of live) rules.set(productId, row.rule);

  const withdrawalEnds = await withdrawalEndsOf(db, rows);
  const withdrawalDeadlines = await withdrawalEndsOf(db, rows, 0);

  // the statements of the orders that have any
  const returns = new Map<number, ReturnSummaryDto[]>();
  const returnUnits: OrderContext['returnUnits'] = new Map();
  const withReturns = rows.filter((row) => row.returnStatus !== 'none').map((row) => row.id);
  if (view === 'admin' && withReturns.length) {
    const found = await db.orderReturn.findMany({
      where: { orderId: { in: withReturns } },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        orderId: true,
        number: true,
        statedAt: true,
        source: true,
        basis: true,
        reason: true,
        extendsId: true,
        closedAt: true,
        refundedTotal: true,
      },
    });
    for (const { orderId, number, statedAt, closedAt, refundedTotal, ...rest } of found) {
      // the money the statements gave back, counted by the database from the money journal
      const order = returnUnits.get(orderId) ?? { items: new Map(), refundedCents: 0 };
      order.refundedCents += centsOf(refundedTotal);
      returnUnits.set(orderId, order);
      returns.set(orderId, [
        ...(returns.get(orderId) ?? []),
        {
          ...rest,
          code: returnCodeOf(rest.basis, orderId, number),
          statedAt: statedAt.toISOString(),
          closedAt: closedAt?.toISOString() ?? null,
        },
      ]);
    }

    // the rows of those statements, for what they did to each item (6.3)
    const statementOf = new Map(found.map((statement) => [statement.id, statement.orderId]));
    const lines = await db.orderReturnItem.findMany({
      where: { returnId: { in: found.map((statement) => statement.id) } },
      orderBy: { id: 'asc' },
      select: {
        returnId: true,
        orderItemId: true,
        quantity: true,
        goods: true,
        money: true,
      },
    });
    for (const line of lines) {
      const orderId = statementOf.get(line.returnId)!;
      const order = returnUnits.get(orderId) ?? { items: new Map(), refundedCents: 0 };
      const item = order.items.get(line.orderItemId) ?? {
        orderItemId: line.orderItemId,
        quantity: rows
          .find((row) => row.id === orderId)!
          .items.find((orderItem) => orderItem.id === line.orderItemId)!.quantity,
        refunded: 0,
        refused: 0,
        waiting: 0,
        withShop: 0,
        toShip: 0,
      };
      if (line.money === 'refunded') item.refunded += line.quantity;
      else if (line.money === 'refused') item.refused += line.quantity;
      else item.waiting += line.quantity;
      if (line.goods === 'to_stock' || line.goods === 'written_off' || line.goods === 'lost') {
        item.withShop += line.quantity;
      }
      item.toShip = item.quantity - item.withShop;
      order.items.set(line.orderItemId, item);
      returnUnits.set(orderId, order);
    }
  }

  const { withdrawals, withdrawable } =
    view === 'buyer'
      ? await buyerReturnsOf(db, rows, withdrawalEnds)
      : { withdrawals: new Map(), withdrawable: new Map() };

  const money = view === 'admin' ? await orderMoneyOf(db, rows) : new Map();

  return {
    expired,
    names,
    rules,
    withdrawalEnds,
    withdrawalDeadlines,
    returns,
    returnUnits,
    withdrawals,
    withdrawable,
    money,
  };
}

// the money of the orders, a line of the money journal at a time, the oldest first: every movement
// that names the order (its payment, the refunds, the money of its statements, a late payment, the
// money of a dispute, what the shop paid the carriers), short; the whole lines are the money journal
// of the admins (GET /api/admin/money-log?orderId=)
async function orderMoneyOf(
  db: Prisma.TransactionClient,
  rows: { id: number }[],
): Promise<Map<number, OrderMoneyLineDto[]>> {
  const money = new Map<number, OrderMoneyLineDto[]>();
  if (rows.length === 0) return money;

  const lines = await db.moneyLog.findMany({
    where: { orderId: { in: rows.map((row) => row.id) } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      orderId: true,
      event: true,
      purpose: true,
      part: true,
      amount: true,
      state: true,
      createdAt: true,
    },
  });
  for (const { orderId, amount, createdAt, ...line } of lines) {
    money.set(orderId!, [
      ...(money.get(orderId!) ?? []),
      { ...line, amount: decimalToNumber(amount), createdAt: createdAt.toISOString() },
    ]);
  }

  return money;
}

// the orders the buyer has not paid yet: the price of their variants is still the one of now
const UNPAID_STATUSES = new Set(['pending', 'unconfirmed', 'waiting']);

// what the items of the row cost, to the cent
const itemsTotalOf = (row: OrderResponseRow): number =>
  row.items.reduce((sum, item) => sum + Math.round(decimalToNumber(item.totalPrice) * 100), 0) /
  100;

// where and to whom the row goes. The price is the one fixed at the confirmation; an order that is
// not confirmed has none yet, it shows the price of now. The buyer is given the parcels on their
// way once the carrier has them
function mapDelivery(row: OrderResponseRow, itemsTotal: number): OrderDeliveryDto | null {
  const d = row.delivery;
  if (!d) return null;

  // an order of several parcels shows each from the moment the carrier took it, while the order
  // itself still waits for the others
  const sent = row.status === 'paid' || row.status === 'shipped' || row.status === 'delivered';
  // the parcels on their way, the first one first: the ones the carrier has or had
  const onTheirWay = row.shipments
    .filter((s) => SHOWN_STATES.includes(s.state))
    .sort((a, b) => a.id - b.id);

  return {
    method: d.method,
    // a carrier that is not confirmed has no price yet (null, never 0 nor the price it was last
    // confirmed with): the price of a carrier comes from the delivery provider for the address
    // (POST /api/orders/current/delivery-options), the confirmation asks it again
    price: row.confirmed
      ? decimalToNumber(d.price)
      : d.method === 'carrier'
        ? null
        : deliveryPriceOf(d.method, itemsTotal, d.country),
    recipient: {
      firstName: d.recipientFirstName,
      lastName: d.recipientLastName,
      phone: d.recipientPhone,
    },
    address:
      sendsToAddress(d.method) && d.country && d.city && d.street && d.house
        ? {
            country: d.country,
            postalCode: d.postalCode,
            city: d.city,
            street: d.street,
            house: d.house,
            apartment: d.apartment,
          }
        : null,
    note: d.note,
    pickup:
      d.method === 'pickup'
        ? { address: shopSettings().pickupAddress, hours: shopSettings().pickupHours }
        : null,
    shipments:
      sent && sendsToAddress(d.method)
        ? onTheirWay.map((s) => ({
            carrier: s.carrier,
            trackingNumber: s.trackingNumber,
            trackingUrl: s.trackingUrl,
            // the numbers of its boxes, when the carrier numbers each box
            ...(s.boxes.some((box) => box.trackingNumber)
              ? {
                  boxNumbers: s.boxes.flatMap((box) =>
                    box.trackingNumber ? [box.trackingNumber] : [],
                  ),
                }
              : {}),
            state: s.state,
          }))
        : [],
  };
}

const mapShipments = (row: OrderResponseRow): OrderShipmentAdminDto[] =>
  row.shipments.map((s) => ({
    id: s.id,
    carrier: s.carrier,
    trackingNumber: s.trackingNumber,
    trackingUrl: s.trackingUrl,
    cost: s.cost,
    shippedAt: s.shippedAt,
    deliveredAt: s.deliveredAt,
    stateByHand: s.stateByHand,
    revivedAt: s.revivedAt,
    problemAt: s.problemAt,
    problemCode: s.problemCode,
    state: s.state,
    labelUrl: s.labelUrl,
    customsInvoice: s.customsInvoice,
    boxes: s.boxes,
  }));

// what the order weighs: the variants that have a weight add up to it (the weight of one times the
// units ordered), and it is whole only when every variant has one
const weightOf = (row: OrderResponseRow) => ({
  grams: row.items.reduce((sum, item) => sum + (item.variant.weightGrams ?? 0) * item.quantity, 0),
  complete: row.items.every((item) => item.variant.weightGrams !== null),
});

// a position of the order as the answers show it: the product, and the variant that was bought.
// While the buyer has not paid, the variant shows what it sells at now (the price, the sale while
// it lasts, the name of now until the confirmation fixes it); a position of a paid order shows the
// copies of the confirmation, the name and the price it was bought at, and no sale. A variant a
// buyer does not see any more (taken out of sale, its product removed, its pictures taken away)
// stays in an order that is confirmed and says so with forSale: false
function mapItem(
  row: OrderResponseRow,
  it: OrderResponseRow['items'][number],
  context: OrderContext,
  unpaid: boolean,
): OrderItemDto {
  // an item that keeps its name needs none of now
  const named = context.names.get(it.variantId) ?? {
    name: requestText(it.productName) ?? it.product.name,
    values: [],
  };
  const live = variantShortOf(
    it.variant,
    {
      expired: context.expired,
      names: new Map([[it.variantId, named]]),
      costs: new Map(),
      attributes: new Map(),
    },
    'buyer',
  );
  const forSale = isVariantVisible(it.variant) && it.product.deletedAt === null;

  // the name kept at the confirmation; a cart and an unconfirmed order follow the variant, an item
  // from before the name was kept shows the name of now
  const name = (row.confirmed && requestText(it.productName)) || live.name;
  const unitPrice = decimalToNumber(it.unitPrice);

  return {
    // order item id, cart item routes take it as itemId
    id: it.id,
    product: {
      id: it.product.id as any,
      name: it.product.name,
      categoryId: it.product.categoryId as any,
    },
    variant: unpaid
      ? {
          id: live.id,
          position: live.position,
          name,
          price: live.price,
          ...(live.salePrice !== undefined ? { salePrice: live.salePrice } : {}),
          ...(live.saleEndsAt !== undefined ? { saleEndsAt: live.saleEndsAt } : {}),
          ...(live.salePriorPrice !== undefined ? { salePriorPrice: live.salePriorPrice } : {}),
          stock: live.stock,
          image: live.image,
          forSale,
        }
      : {
          id: live.id,
          position: live.position,
          name,
          price: unitPrice,
          stock: live.stock,
          image: live.image,
          forSale,
        },
    quantity: it.quantity,
    unitPrice,
    totalPrice: decimalToNumber(it.totalPrice),
    // a confirmed item keeps the rule of its confirmation, a cart shows the rule of now
    withdrawal: withdrawalOf(
      row.confirmed ? it.withdrawal : (context.rules.get(it.productId) ?? it.withdrawal),
    ),
    ...(row.confirmed && it.taxRule
      ? {
          tax: {
            rate: it.taxRate === null ? null : decimalToNumber(it.taxRate),
            amount: it.taxAmount === null ? 0 : decimalToNumber(it.taxAmount),
          },
        }
      : {}),
  };
}

// the tax of a confirmed order: the items and the delivery by rate (the part without a tax under
// null); none while it is a cart or for a shop that takes no tax
function taxOf(row: OrderResponseRow): OrderTaxDto | undefined {
  const first = row.items.find((it) => it.taxRule);
  if (!row.confirmed || !first) return undefined;

  const byRate = new Map<number | null, { gross: number; tax: number }>();
  const add = (rate: number | null, gross: number, tax: number) => {
    const sum = byRate.get(rate) ?? { gross: 0, tax: 0 };
    byRate.set(rate, { gross: sum.gross + gross, tax: sum.tax + tax });
  };
  for (const it of row.items) {
    add(
      it.taxRate === null ? null : decimalToNumber(it.taxRate),
      Math.round(decimalToNumber(it.totalPrice) * 100),
      Math.round((it.taxAmount === null ? 0 : decimalToNumber(it.taxAmount)) * 100),
    );
  }
  const delivery = row.delivery;
  const parts = Array.isArray(delivery?.taxLines)
    ? (delivery!.taxLines as { rate: number; gross: number; tax: number }[])
    : [];
  if (parts.length) {
    for (const part of parts)
      add(part.rate, Math.round(part.gross * 100), Math.round(part.tax * 100));
  } else if (delivery && decimalToNumber(delivery.price) > 0) {
    add(null, Math.round(decimalToNumber(delivery.price) * 100), 0);
  }

  return {
    rule: first.taxRule!,
    country: first.taxCountry!,
    totals: [...byRate.entries()]
      .sort(([a], [b]) => (a ?? -1) - (b ?? -1))
      .map(([rate, sum]) => ({
        rate,
        net: (sum.gross - sum.tax) / 100,
        tax: sum.tax / 100,
        gross: sum.gross / 100,
      })),
    payOnReceipt: first.taxRule === 'buyer_at_receipt',
    invoiceRequested: row.invoiceRequested,
  };
}

// cents of a sum without float math
const centsOf = (value: Prisma.Decimal) => Math.round(decimalToNumber(value) * 100);

// what the statements of an order did to its items, the items in the order of the order, and the
// money that went back with what the order is worth after it; none for an order without statements
function returnUnitsOf(row: OrderResponseRow, context: OrderContext) {
  const units = context.returnUnits.get(row.id);
  if (!units) return {};

  const totalCents = centsOf(row.total);
  return {
    returnUnits: {
      items: row.items
        .map((item) => units.items.get(item.id))
        .filter((item): item is ReturnItemUnitsDto => item !== undefined),
      refundedTotal: units.refundedCents / 100,
      netTotal: (totalCents - units.refundedCents) / 100,
    },
  };
}

// the holds the buyer is told of as a check of the payment: an early warning of fraud of the network
// of the card, a review of the payment provider
const PAYMENT_CHECKS: ReadonlySet<OrderHoldReason> = new Set(['fraud_warning', 'payment_review']);

// the admin and the root see the sends of an order with what the shop pays for them and what it
// weighs; the buyer does not
export type OrderView = 'buyer' | 'admin';

export function mapOrderRowToResponse(
  row: OrderResponseRow,
  context: OrderContext,
  view: OrderView = 'buyer',
): OrderResponseDto {
  const unpaid = UNPAID_STATUSES.has(row.status);
  const itemsTotal = itemsTotalOf(row);
  const delivery = mapDelivery(row, itemsTotal);
  // the period starts with the delivery: an order that is not delivered has no end
  // the end the server keeps, with the grace of the shop, opens the button; the buyer is told the end
  // of the contract
  const withdrawalEndsAt = row.deliveredAt ? context.withdrawalEnds.get(row.id) : undefined;
  const withdrawalDeadline = row.deliveredAt ? context.withdrawalDeadlines.get(row.id) : undefined;

  return {
    id: row.id as any,
    userId: row.userId as any,
    status: row.status,
    confirmed: row.confirmed,
    itemsTotal,
    // what the buyer pays: the total the database holds once the order is confirmed (the items and
    // the delivery fixed then), before that the items and the delivery of now (the items alone while
    // the price of a carrier is not known)
    total: row.confirmed
      ? decimalToNumber(row.total)
      : Math.round((itemsTotal + (delivery?.price ?? 0)) * 100) / 100,
    delivery,
    items: row.items.map((it) => mapItem(row, it, context, unpaid)),
    ...(taxOf(row) ? { tax: taxOf(row)! } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    // a field the order does not have yet is left out
    ...(row.reservationExpiresAt ? { reservationExpiresAt: row.reservationExpiresAt } : {}),
    ...(row.paidAt ? { paidAt: row.paidAt } : {}),
    ...(row.cancelledAt ? { cancelledAt: row.cancelledAt } : {}),
    ...(row.deliveredAt ? { deliveredAt: row.deliveredAt } : {}),
    ...(withdrawalDeadline ? { withdrawalEndsAt: withdrawalDeadline } : {}),
    withdrawalOpen: withdrawalOpenOf(row.status, withdrawalEndsAt, Date.now()),
    returnStatus: row.returnStatus,
    // an order that is not confirmed: what each method of the shop would cost now
    // an order that is not confirmed: what each method of the shop would cost now, to the country of
    // its delivery
    ...(row.confirmed
      ? {}
      : { deliveryQuotes: deliveryQuotesOf(itemsTotal, row.delivery?.country ?? null) }),
    ...(view === 'admin'
      ? {
          shipments: mapShipments(row),
          weight: weightOf(row),
          returns: context.returns.get(row.id) ?? [],
          ...returnUnitsOf(row, context),
          // what keeps the order from its sending, the warning of the provider about an order
          // already sent (left out while there is none), and the money of the order
          holds: holdsOf(row.holds),
          unkeptParcels: (row.unkeptParcels ?? []) as unknown as UnkeptParcelDto[],
          bouncedMails: (row.bouncedMails ?? []) as unknown as BouncedMailDto[],
          ...(row.fraudWarnedAt ? { fraudWarnedAt: row.fraudWarnedAt } : {}),
          // a pickup the buyer was reminded to collect: when the system refuses it
          ...(row.status === 'shipped' && row.pickupRemindedAt && row.delivery?.method === 'pickup'
            ? {
                pickupRefusalAt: new Date(
                  row.pickupRemindedAt.getTime() + shopSettings().pickupKeepDays * 86_400_000,
                ),
              }
            : {}),
          money: context.money.get(row.id) ?? [],
        }
      : {
          withdrawals: context.withdrawals.get(row.id) ?? [],
          withdrawable: context.withdrawable.get(row.id) ?? [],
          // the payment is checked: never which check (a warning of fraud can be wrong)
          paymentCheck: holdsOf(row.holds).some((hold) => PAYMENT_CHECKS.has(hold.reason)),
        }),
  };
}

// the card of an order as its reader gets it, every route that answers with it: an admin without
// the right of the money gets the money the buyer sees (the prices, the delivery the buyer pays, the
// money of the statements), not what the shop pays the carriers nor the lines of the money journal
// (CLAUDE.md, the right of the money, 1)
export async function cardFor(
  actor: { actorId: number | string; actorRole: string },
  card: OrderResponseDto,
): Promise<OrderResponseDto> {
  if (actor.actorRole !== 'ADMIN') return card;
  if (await seesShopMoney({ actorId: Number(actor.actorId), actorRole: 'ADMIN' })) return card;
  return {
    ...card,
    ...(card.shipments
      ? { shipments: card.shipments.map((send) => ({ ...send, cost: null })) }
      : {}),
    ...(card.money ? { money: [] } : {}),
  };
}
