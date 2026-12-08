import { Prisma } from '@prisma/client';
import { undoneTx, isRetryableTxError } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { InternalError, NotFoundError, ResourceBusyError, isAppError } from '@utils/errors.js';
import {
  dropHiddenVariantItems,
  cardFor,
  mapOrderRowToResponse,
  orderContextOf,
  readOrderResponse,
} from './helpers/index.js';

import type { FindOrderByIdDto, OrderResponseDto } from 'types/dto/orders.dto.js';

export async function findById({
  actorId,
  actorRole,
  orderId,
}: FindOrderByIdDto): Promise<OrderResponseDto> {
  const view = actorRole === 'ADMIN' || actorRole === 'ROOT' ? 'admin' : 'buyer';
  try {
    const card = await undoneTx(
      async (db) => {
        // set rls session context
        await setUserContext(db, { userId: actorId, role: actorRole });

        // bound lock wait
        await db.$executeRawUnsafe(`SET LOCAL lock_timeout = '1500ms'`);

        // show an own order that is not confirmed (the cart or an order that lost its reservation)
        // at current variant prices and without the items of variants a buyer does not see; the
        // read is undone, nothing of it is kept (the confirmation brings the order there itself).
        // Rls lets the owner touch only own orders that are not confirmed, for any other order
        // nothing changes
        if (actorRole === 'USER') {
          await dropHiddenVariantItems(db, Number(actorId), [Number(orderId)]);
          await db.$executeRaw`select cartlify.refresh_order_prices(${Number(orderId)}::int)`;
        }

        const order = await readOrderResponse(db, Number(orderId));

        // if rls denies access, it will look like "not found"
        if (!order) throw new NotFoundError('ORDER_NOT_FOUND', { orderId });

        return mapOrderRowToResponse(order, await orderContextOf(db, [order], view), view);
      },
      {
        // keep default isolation and retry only transient lock/conflict errors
        maxRetries: 3,
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        maxWait: 1500,
        timeout: 10_000,
      },
    );
    // the card of an admin without the right of the money (cardFor)
    return await cardFor({ actorId, actorRole }, card);
  } catch (err) {
    if (isAppError(err)) throw err;

    // map lock/tx contention errors to a stable 409 for clients
    if (isRetryableTxError(err)) {
      throw new ResourceBusyError();
    }

    throw new InternalError({ reason: 'ORDERS_GET_BY_ID_UNEXPECTED' }, err);
  }
}
