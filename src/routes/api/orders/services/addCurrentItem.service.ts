import { hasShippingData, sellsWithoutShippingData } from '@helpers/parcelBox.js';
import { expiredUnitsOf, freeUnits } from '@db/expiredStock.helper.js';
import { Prisma } from '@prisma/client';
import { tx, isRetryableTxError } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import {
  ConflictError,
  ForbiddenError,
  InternalError,
  NotFoundError,
  isAppError,
  ResourceBusyError,
} from '@utils/errors.js';
import {
  dropHiddenVariantItems,
  isOrderNotEditable,
  mapOrderRowToResponse,
  orderContextOf,
  readOrderResponse,
} from './helpers/index.js';

import { visibleVariantWhere } from '@routes/api/products/services/helpers/variant.helper.js';

import type { CurrentAddItemDto, OrderResponseDto } from 'types/dto/orders.dto.js';

// the order the item goes to: the own unconfirmed order named, else the cart, made when there is
// none
async function orderToFill(
  db: Prisma.TransactionClient,
  actorId: CurrentAddItemDto['actorId'],
  unconfirmedOrderId: CurrentAddItemDto['orderId'],
): Promise<number> {
  if (unconfirmedOrderId !== undefined) {
    // an own unconfirmed order, any other is not found
    const order = await db.order.findFirst({
      where: {
        id: Number(unconfirmedOrderId),
        userId: actorId as any,
        confirmed: false,
        status: 'unconfirmed',
      },
      select: { id: true },
    });
    if (!order) throw new NotFoundError('ORDER_NOT_FOUND', { orderId: unconfirmedOrderId });

    return order.id;
  }

  // load or create current open order
  const existingOrder = await db.order.findFirst({
    where: { userId: actorId as any, confirmed: false, status: 'pending' },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  });
  if (existingOrder) return existingOrder.id;

  const created = await db.order.create({
    data: {
      userId: actorId as any,
      total: new Prisma.Decimal(0),
      confirmed: false,
      status: 'pending',
    },
    select: { id: true },
  });
  return created.id;
}

// adds a variant to the cart, or, with orderId, to an own order that lost its reservation
// (unconfirmed): its items can change before it is confirmed again. The same variant again adds the
// units to its position. A variant a buyer does not see (taken out of sale, its product removed,
// no picture) is not found
export async function addCurrentItem({
  actorId,
  actorRole,
  variantId,
  quantity,
  orderId: unconfirmedOrderId,
}: CurrentAddItemDto): Promise<OrderResponseDto> {
  // enforce user-only cart writes
  if (actorRole !== 'USER') throw new ForbiddenError('FORBIDDEN_ROLE');

  try {
    return await tx(
      async (db) => {
        // set rls session context
        await setUserContext(db, { userId: actorId, role: actorRole });

        // bound lock wait
        await db.$executeRawUnsafe(`SET LOCAL lock_timeout = '1500ms'`);

        const orderId = await orderToFill(db, actorId, unconfirmedOrderId);

        // load the variant, its price and availability; the one a buyer does not see is not found
        const variant = await db.productVariant.findFirst({
          where: { id: variantId, ...visibleVariantWhere, product: { deletedAt: null } },
          select: {
            id: true,
            productId: true,
            price: true,
            stock: true,
            reservedStock: true,
            weightGrams: true,
            lengthMm: true,
            widthMm: true,
            heightMm: true,
          },
        });

        if (!variant) throw new NotFoundError('VARIANT_NOT_FOUND', { variantId });

        // a shop that sends by carriers only has nothing to send a variant without its weight or
        // sizes with: it is not for sale (the catalog shows it with no free units)
        if (!hasShippingData(variant) && !sellsWithoutShippingData()) {
          throw new ConflictError('PRODUCT_NOT_DELIVERABLE', { variantId });
        }

        // check availability: the stock less what the waiting orders hold and what is over
        const expired = await expiredUnitsOf(db, [variant.id]);
        const available = freeUnits(
          variant.stock,
          variant.reservedStock,
          expired.get(variant.id) ?? 0,
        );

        // upsert item in open order: one position for a variant
        const existingItem = await db.orderItem.findFirst({
          where: { orderId, variantId: variant.id },
          select: { id: true, quantity: true },
        });

        const nextQty = (existingItem?.quantity ?? 0) + quantity;
        if (nextQty > available) {
          throw new ConflictError('OUT_OF_STOCK', { variantId, available, requested: nextQty });
        }

        // always store latest variant price
        const unitPrice = variant.price;

        if (existingItem) {
          await db.orderItem.update({
            where: { id: existingItem.id },
            data: { quantity: nextQty, unitPrice: unitPrice as any },
            select: { id: true },
          });
        } else {
          // totalPrice is required by prisma model; db trigger overwrites it
          await db.orderItem.create({
            data: {
              orderId,
              productId: variant.productId,
              variantId: variant.id,
              quantity: nextQty,
              unitPrice: unitPrice as any,
              totalPrice: new Prisma.Decimal(0),
            },
            select: { id: true },
          });
        }

        // bring the other items to current variant prices too, the order also loses the items of
        // variants a buyer does not see; confirm refuses an order with outdated prices, so the
        // order must show what will be confirmed
        await dropHiddenVariantItems(db, Number(actorId), [orderId]);
        await db.$executeRaw`select cartlify.refresh_order_prices(${orderId}::int)`;

        // totals are maintained by db triggers; fetch current order
        const order = await readOrderResponse(db, orderId);

        if (!order) throw new InternalError({ reason: 'ORDER_NOT_FOUND_AFTER_UPDATE' });

        return mapOrderRowToResponse(order, await orderContextOf(db, [order]));
      },
      {
        // keep default isolation and retry transient lock/conflict errors; a double click that
        // made the same cart or position (orders_one_cart_uidx, order_items_variant_uidx) goes again
        // and finds it
        maxRetries: 3,
        retryUniqueViolation: true,
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        maxWait: 10_000,
        timeout: 10_000,
      },
    );
  } catch (err) {
    if (isAppError(err)) throw err;

    // map lock/tx contention errors to a stable 409 for clients
    if (isRetryableTxError(err)) {
      throw new ResourceBusyError();
    }

    // another request confirmed the cart while this one changed it
    if (isOrderNotEditable(err)) throw new ConflictError('ORDER_NOT_EDITABLE');

    throw new InternalError({ reason: 'ORDERS_CURRENT_ADD_ITEM_UNEXPECTED' }, err);
  }
}
