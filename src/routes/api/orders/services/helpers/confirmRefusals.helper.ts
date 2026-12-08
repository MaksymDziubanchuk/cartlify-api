import type { DeliveryMethodName } from '@config/deliveryMethods.js';
import { getPgMessage, tx } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { expiredUnitsOf } from '@db/expiredStock.helper.js';
import { carrierPriceFor, deliveryPriceOf } from '@helpers/deliveryPrice.js';
import { amountOfMinor, minorOf } from '@helpers/money.js';
import { currentPrice } from '@helpers/productSale.js';
import { Prisma } from '@prisma/client';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ResourceBusyError,
} from '@utils/errors.js';

import { findUnavailableItems } from './confirmOrder.helper.js';
import { dropHiddenVariantItems } from './unconfirmedOrder.helper.js';
import { quoteOrder, taxLinesOf, type CarrierPrice } from './orderTax.helper.js';

import type { UserId } from 'types/ids.js';

// the items of an unconfirmed order of the user, with what the check of them reads of a variant:
// whether it is for sale, its free units, its prices, and whether it shows a picture (one is enough
// to tell)
export const readItemsToConfirm = (
  db: Prisma.TransactionClient,
  actorId: UserId,
  orderId: number,
) =>
  db.orderItem.findMany({
    where: { orderId, order: { userId: actorId as any, confirmed: false } },
    select: {
      id: true,
      variantId: true,
      quantity: true,
      product: { select: { deletedAt: true } },
      variant: {
        select: {
          deletedAt: true,
          stock: true,
          reservedStock: true,
          price: true,
          salePrice: true,
          saleEndsAt: true,
          images: { select: { imageId: true }, take: 1 },
        },
      },
    },
    orderBy: { id: 'asc' },
  });

export type ItemToConfirm = Awaited<ReturnType<typeof readItemsToConfirm>>[number];

// the items the order cannot be confirmed with now
export const unavailableOf = async (db: Prisma.TransactionClient, items: ItemToConfirm[]) =>
  findUnavailableItems(
    items,
    await expiredUnitsOf(
      db,
      items.map((item) => item.variantId),
    ),
  );

// the same from a fresh read, after the database refused the confirmation
async function unavailableItemsOf(actorId: UserId, orderId: number) {
  return tx(async (db) => {
    await setUserContext(db, { userId: actorId, role: 'USER' });
    return unavailableOf(db, await readItemsToConfirm(db, actorId, orderId));
  });
}

// the items of an unconfirmed order of the user whose price is not the one their variant sells at
// now (the sale price while a sale lasts), from a fresh read: the refusal of a confirmation names them
async function changedPricesOf(actorId: UserId, orderId: number) {
  return tx(async (db) => {
    await setUserContext(db, { userId: actorId, role: 'USER' });
    return changedPricesIn(db, actorId, orderId);
  });
}

// the items whose price is not the one their variant sells at now
async function changedPricesIn(db: Prisma.TransactionClient, actorId: UserId, orderId: number) {
  const items = await db.orderItem.findMany({
    where: { orderId, order: { userId: actorId as any, confirmed: false } },
    select: {
      id: true,
      variantId: true,
      unitPrice: true,
      variant: { select: { price: true, salePrice: true, saleEndsAt: true } },
    },
    orderBy: { id: 'asc' },
  });

  return items.flatMap((item) => {
    const price = currentPrice(item.variant);
    const unitPrice = Number(item.unitPrice);
    return unitPrice === price
      ? []
      : [{ itemId: item.id, variantId: item.variantId, unitPrice, price }];
  });
}

// The cart (or an order that lost its reservation) a confirmation takes, brought to the prices of
// now and without the items a buyer does not see, the way its read (GET, which keeps nothing of
// it) shows it. The page confirms the sum of the items it showed. The same sum: the order goes on
// to its confirmation as it is now. Another sum is refused and nothing is written: with items a
// buyer does not see any more, 409 ORDER_ITEMS_UNAVAILABLE names every item it cannot take (as
// the confirmation does); else 409 ORDER_PRICES_CHANGED with the sum of now and the items whose
// price changed; the page reads the order again. An order that is not an own unconfirmed one is
// left to the confirmation, which refuses it with its own code
export async function confirmItemsTotal(
  actorId: UserId,
  orderId: number,
  expectedItemsTotal: number,
): Promise<void> {
  await tx(async (db) => {
    await setUserContext(db, { userId: actorId, role: 'USER' });
    await db.$executeRawUnsafe(`SET LOCAL lock_timeout = '1500ms'`);
    const own = await db.order.findFirst({
      where: { id: orderId, userId: actorId as any, confirmed: false },
      select: { id: true },
    });
    if (!own) return;

    const unavailable = await unavailableOf(db, await readItemsToConfirm(db, actorId, orderId));
    const changed = await changedPricesIn(db, actorId, orderId);
    await dropHiddenVariantItems(db, Number(actorId), [orderId]);
    await db.$executeRaw`select cartlify.refresh_order_prices(${orderId}::int)`;
    const rows = await db.orderItem.findMany({ where: { orderId }, select: { totalPrice: true } });
    const minor = rows.reduce((sum, row) => sum + minorOf(Number(row.totalPrice)), 0);
    if (minor === minorOf(expectedItemsTotal)) return;

    // thrown inside: the transaction is undone, the order stays as it was
    if (unavailable.some((item) => item.reason === 'deleted')) {
      throw new ConflictError('ORDER_ITEMS_UNAVAILABLE', { items: unavailable });
    }
    throw new ConflictError('ORDER_PRICES_CHANGED', {
      itemsTotal: amountOfMinor(minor),
      items: changed,
    });
  });
}

// what the delivery of an unconfirmed order of the user costs now, by the items it has: the price
// a confirmation that the buyer saw another price for names. The method is the one sent with the
// confirmation, else the one the order has
async function deliveryPriceNowOf(
  actorId: UserId,
  orderId: number,
  method: DeliveryMethodName | undefined,
  country: string | null | undefined,
  carrier: CarrierPrice | null,
): Promise<number> {
  return tx(async (db) => {
    await setUserContext(db, { userId: actorId, role: 'USER' });
    const order = await db.order.findFirst({
      where: { id: orderId, userId: actorId as any, confirmed: false },
      select: {
        delivery: { select: { method: true, country: true } },
        items: { select: { totalPrice: true } },
      },
    });

    const chosen = method ?? order?.delivery?.method;
    if (!order || !chosen) return 0;

    // the price the next confirmation takes: by the tax rule of the country (docs/taxes.md)
    const quote = await quoteOrder(db, {
      lines: await taxLinesOf(db, orderId),
      method: chosen,
      country: country ?? order.delivery?.country ?? null,
      carrier,
    });
    if (quote) return quote.delivery?.price ?? 0;
    const carrierPrice = carrier
      ? carrierPriceFor(
          order.items.reduce((sum, item) => sum + Number(item.totalPrice), 0),
          country ?? order.delivery?.country ?? null,
          carrier.price,
          carrier.cheapest,
        )
      : null;

    const itemsCents = order.items.reduce(
      (sum, item) => sum + Math.round(Number(item.totalPrice) * 100),
      0,
    );
    return deliveryPriceOf(
      chosen,
      itemsCents / 100,
      country ?? order.delivery?.country ?? null,
      carrierPrice,
    );
  });
}

// the refusals of cartlify.confirm_order as the answers of the app; any other error is left to the
// caller. A refusal the buyer can act on names its items or its price from a fresh read
export async function refuseConfirmation(
  err: unknown,
  args: {
    actorId: UserId;
    orderId: number;
    method: DeliveryMethodName | undefined;
    country: string | null | undefined;
    carrier: CarrierPrice | null;
  },
): Promise<void> {
  // db function errors come as P2010
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2010') return;

  const msg = String(getPgMessage(err) ?? err.message);

  if (msg.includes('ORDER_NOT_FOUND')) throw new NotFoundError('ORDER_NOT_FOUND');
  if (msg.includes('ORDER_CONFIRM_FORBIDDEN')) throw new ForbiddenError('ORDER_CONFIRM_FORBIDDEN');
  if (msg.includes('ORDER_ALREADY_CONFIRMED')) throw new ConflictError('ORDER_ALREADY_CONFIRMED');
  if (msg.includes('ORDER_STATUS_NOT_ALLOWED')) throw new ConflictError('ORDER_STATUS_NOT_ALLOWED');
  if (msg.includes('ORDER_ITEMS_REQUIRED')) throw new BadRequestError('ORDER_ITEMS_REQUIRED');

  // the order has no delivery and the request did not bring one
  if (msg.includes('ORDER_DELIVERY_REQUIRED')) throw new BadRequestError('DELIVERY_REQUIRED');

  // a carrier with no price: the cart got its items while the delivery was checked, so the
  // provider was never asked; the buyer confirms again. A manual delivery without the price of its
  // zone never gets here: the zone without one takes no manual delivery (assertDeliveryOfShop)
  if (msg.includes('ORDER_DELIVERY_PRICE_REQUIRED')) {
    throw new ResourceBusyError({ reason: 'CARRIER_PRICE_MISSING_AT_CONFIRM' });
  }

  // the price of the delivery the buyer saw is not the one the shop asks now: the buyer sees
  // the new one and confirms again
  if (msg.includes('ORDER_DELIVERY_PRICE_CHANGED')) {
    throw new ConflictError('DELIVERY_PRICE_CHANGED', {
      price: await deliveryPriceNowOf(
        args.actorId,
        args.orderId,
        args.method,
        args.country,
        args.carrier,
      ),
    });
  }

  // some item price differs from current variant price: nothing is reserved; the items are named
  // (details.items), the client reloads the order to get fresh prices and confirms again
  if (msg.includes('ORDER_PRICES_CHANGED')) {
    throw new ConflictError('ORDER_PRICES_CHANGED', {
      items: await changedPricesOf(args.actorId, args.orderId),
    });
  }
  // another buyer took the last free units between the check and the reserve: the items are
  // named the way the check names them, from a fresh read
  if (msg.includes('INSUFFICIENT_AVAILABLE_STOCK')) {
    throw new ConflictError('ORDER_ITEMS_UNAVAILABLE', {
      items: await unavailableItemsOf(args.actorId, args.orderId),
    });
  }
  // a variant the items hold is gone between the check and the reserve: named like the check does
  if (msg.includes('VARIANT_NOT_FOUND')) {
    throw new ConflictError('ORDER_ITEMS_UNAVAILABLE', {
      items: await unavailableItemsOf(args.actorId, args.orderId),
    });
  }
  if (msg.includes('ORDER_RESERVATION_DURATION_INVALID'))
    throw new BadRequestError('ORDER_RESERVATION_DURATION_INVALID');
}
